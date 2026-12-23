import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, unlink } from 'node:fs/promises';
import { release } from 'node:os';
import { join } from 'node:path';
import { OWNER_ID, requireTopic, topicPathResource } from 'hostlet/sdk';
import type { ExternalPluginContext, Home, Part, Plugin } from 'hostlet/sdk';
import {
  batchInput, batchWaitBudgetMs, clipText, describeAction, describeAfter, inspectInput, screenshotInput,
  validateBatch, validateInspect, validateScreenshot,
} from './actions.ts';
import type { Batch } from './actions.ts';

type Bounds = { x: number; y: number; width: number; height: number };
type WindowInfo = { pid: number; windowId: number; app: string; title?: string; bounds?: Bounds };
type Windows = { windows: WindowInfo[] };
type FocusedElement = { role: string; subrole?: string; label?: string; identifier?: string; editable?: boolean; bounds?: Bounds };
type AxElement = {
  id: number; role: string; subrole?: string; label?: string; identifier?: string;
  value?: string; states?: string[]; actions?: string[]; bounds: Bounds;
};
type AxTree = { elements: AxElement[]; truncated: boolean; query?: string };
type Inspection = { app?: string; pid?: number; frontmost?: boolean; window?: WindowInfo | null; focused?: FocusedElement; tree?: AxTree; notice?: string };
type Screenshot = { origin: { x: number; y: number }; width: number; height: number; format: 'jpeg' | 'png'; bytes: number };
type ScreenshotResult = Screenshot & { path: string; resource: string };
type AfterResult = Inspection & { ok: boolean; screenshot?: ScreenshotResult; screenshotNotice?: string; currentFrontmost?: Inspection };
type ActResult = { completed: number; after?: AfterResult };

const MAX_FIELD_CHARS = 160;
const MAX_EXCERPT_CHARS = 3500;
const MAX_EXCERPT_BYTES = 8000;

function fitText(text: string, maxChars: number, maxBytes: number): { text: string; capped: boolean } {
  let out = text;
  let capped = false;
  const points = [...out];
  if (points.length > maxChars) {
    out = points.slice(0, maxChars).join('');
    capped = true;
  }
  const buf = Buffer.from(out, 'utf8');
  if (buf.length > maxBytes) {
    let end = maxBytes;
    while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
    out = buf.toString('utf8', 0, end);
    capped = true;
  }
  return { text: out, capped };
}

function cleanField(value: string | undefined, limit = MAX_FIELD_CHARS): string {
  return value ? clipText(value, limit) : '';
}

function formatElementLine(el: AxElement): string {
  const role = el.subrole && el.subrole !== el.role ? `${el.role}/${cleanField(el.subrole, 40)}` : cleanField(el.role, 48);
  const label = cleanField(el.label);
  const ident = cleanField(el.identifier);
  const val = cleanField(el.value);
  const parts = [`[${el.id}]`, role];
  if (label) parts.push(`"${label}"`);
  if (ident) parts.push(`id=${ident}`);
  if (val) parts.push(`val="${val}"`);
  parts.push(`(${el.bounds.x},${el.bounds.y} ${el.bounds.width}×${el.bounds.height})`);
  if (el.states?.length) parts.push(`{${el.states.join(',')}}`);
  if (el.actions?.length) parts.push(`[${el.actions.join(',')}]`);
  return parts.join(' ');
}

function formatAfterMessage(args: Batch, result: ActResult): { content: string; parts: Part[] } {
  const after = result.after!;
  const total = args.actions.length;
  const lines: string[] = [];

  // Keep only plugin-verified facts in the system message body; all app-originated text goes into the excerpt part.
  if (after.ok) {
    const front = typeof after.frontmost === 'boolean' ? `，前台：${after.frontmost ? '是' : '否'}` : '';
    lines.push(`已完成 ${result.completed}/${total} 步（PID ${args.pid} / 窗口 ${args.windowId}${front}）。`);
  } else {
    lines.push(`已完成 ${result.completed}/${total} 步（PID ${args.pid} / 窗口 ${args.windowId}）；动作后未能读取目标窗口：${cleanField(after.notice, 200) || '目标窗口已不可见'}。`);
  }
  if (after.tree) {
    const qNote = after.tree.query ? `，已按 query 过滤` : '';
    lines.push(`控件树：返回 ${after.tree.elements.length} 个可见控件${after.tree.truncated ? '（已截断）' : ''}${qNote}。`);
  }
  if (after.screenshot) {
    const kb = Math.max(1, Math.round(after.screenshot.bytes / 1024));
    lines.push(`截屏：${after.screenshot.resource}（${after.screenshot.width}×${after.screenshot.height} ${after.screenshot.format.toUpperCase()}，约 ${kb} KB）。`);
  } else if (after.screenshotNotice) {
    lines.push(`截屏未取得：${cleanField(after.screenshotNotice, 200)}`);
  }
  if (after.ok && after.notice) {
    lines.push(`提示：${cleanField(after.notice, 200)}`);
  }

  const excerptLines: string[] = [];
  const winApp = cleanField(after.window?.app ?? after.app);
  const winTitle = cleanField(after.window?.title);
  if (winApp || winTitle) {
    excerptLines.push(`窗口：${[winApp, winTitle ? `"${winTitle}"` : ''].filter(Boolean).join(' · ')}`);
  }
  if (after.focused) {
    const fRole = cleanField(after.focused.role, 48);
    const fLabel = cleanField(after.focused.label);
    const fIdent = cleanField(after.focused.identifier);
    const fParts = [fRole];
    if (fLabel) fParts.push(`"${fLabel}"`);
    if (fIdent) fParts.push(`id=${fIdent}`);
    if (after.focused.editable) fParts.push('{editable}');
    excerptLines.push(`焦点控件：${fParts.join(' ')}`);
  }
  if (!after.ok && after.currentFrontmost) {
    const fmApp = cleanField(after.currentFrontmost.app);
    const fmTitle = cleanField(after.currentFrontmost.window?.title);
    const fmPid = after.currentFrontmost.pid;
    const fmWin = after.currentFrontmost.window?.windowId;
    if (fmApp || fmTitle) {
      const meta = [fmPid ? `PID ${fmPid}` : '', fmWin ? `窗口 ${fmWin}` : ''].filter(Boolean).join(' / ');
      excerptLines.push(`当前前台：${[fmApp, fmTitle ? `"${fmTitle}"` : '', meta ? `(${meta})` : ''].filter(Boolean).join(' ')}`);
    }
  }
  if (after.tree) {
    if (after.tree.elements.length === 0) {
      excerptLines.push('控件列表：（无匹配可见控件）');
    } else {
      excerptLines.push('控件列表：');
      for (const el of after.tree.elements) excerptLines.push(formatElementLine(el));
    }
  }

  const parts: Part[] = [];
  if (excerptLines.length > 0) {
    const suffix = '\n…（已按长度上限截断，请用 inspect 配合 query 细查）';
    const raw = excerptLines.join('\n');
    const fitted = fitText(raw, MAX_EXCERPT_CHARS - suffix.length, MAX_EXCERPT_BYTES - Buffer.byteLength(suffix, 'utf8'));
    parts.push({
      type: 'excerpt',
      title: `桌面控制动作后观测（PID ${args.pid} / 窗口 ${args.windowId}）`,
      text: fitted.capped ? fitted.text.trimEnd() + suffix : fitted.text,
    });
  }
  return { content: lines.join('\n'), parts };
}

function native<T>(binary: string, command: string, args: object, signal: AbortSignal, timeoutMs = 15_000): Promise<T> {
  if (process.platform !== 'darwin' || parseInt(release(), 10) < 23) throw new Error('桌面控制需要 macOS 14 或更新版本');
  return new Promise((resolve, reject) => {
    const child = execFile(binary, [command], { signal, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        const reason = error.code === 'ENOENT' ? '安装包缺少预编译的 bin/desktop，请安装发布包' : '桌面程序被中断或无法启动';
        if (command !== 'act') return reject(new Error(reason));
        const total = (args as { actions: unknown[] }).actions.length;
        const done = Number([...stderr.matchAll(/^completed=(\d+)$/gm)].at(-1)?.[1] ?? 0);
        const pending = done < total ? `，第 ${done + 1} 步结果待确认` : '';
        return reject(new Error(`已确认完成 ${done}/${total} 步${pending}：${reason}，请重新观察目标。`));
      }
      try {
        const result = JSON.parse(stdout);
        if (typeof result.error === 'string') throw new Error(result.error);
        resolve(result as T);
      } catch (e) { reject(e); }
    });
    // An abort can close the pipe before the JSON has been written. The exit callback reports the failure.
    child.stdin!.on('error', () => {});
    child.stdin!.end(JSON.stringify(args));
  });
}

export default function computerUse(_home: Home, ext: ExternalPluginContext): Plugin {
  return {
    name: 'computer-use', group: '给成员的工具',
    start(ctx) {
      const entry = ctx.get('entry');
      const topics = ctx.get('topics');
      const messages = ctx.get('messages');
      const stop = new AbortController();
      ctx.effect(() => stop.abort());
      const invoke = <T>(command: string, args: object = {}, timeoutMs = 15_000) =>
        native<T>(join(ext.dir, 'bin', 'desktop'), command, args, stop.signal, timeoutMs);
      // Labels describe the last observation in this topic. Native input verifies the live window independently.
      const labels = new Map<string, WindowInfo[]>();
      function remember(topic: string | undefined, windows: WindowInfo[]) {
        if (!topic) return;
        labels.delete(topic);
        labels.set(topic, windows);
        if (labels.size > 32) labels.delete(labels.keys().next().value!);
      }
      async function prepareTmpFile(topicId: string, extension: 'jpg' | 'png') {
        const tmp = join(requireTopic(topics, topicId).dir, 'tmp');
        await mkdir(tmp, { recursive: true });
        if (!(await lstat(tmp)).isDirectory()) throw new Error('主题 tmp 必须是本地目录');
        const name = `desktop-${randomUUID()}.${extension}`;
        return { name, relPath: 'tmp/' + name, absPath: join(tmp, name) };
      }

      ctx.when('skills', (skills) => skills.registerDir(join(ext.dir, 'skills')));
      ctx.effect(entry.group('computer_use', '查看 macOS 桌面，与机主审批后操作目标窗口'));

      ctx.effect(entry.op({
        name: 'computer_use.windows', about: '列出显示器与当前可见的普通窗口，返回应用、PID、编号和逻辑边界。', agent: true,
        http: ['POST', '/api/plugins/computer-use/windows'],
        async run(_args, caller) {
          const result = await invoke<Windows>('windows');
          remember(caller.topicId, result.windows);
          return result;
        },
      }));

      ctx.effect(entry.op({
        name: 'computer_use.inspect',
        about: '读当前前台或指定窗口（同时传 pid 与 windowId，后台只读不抢焦点）的信息与焦点控件；可选 tree: true 或 query 读精简可见 AX 控件表。',
        agent: true,
        http: ['POST', '/api/plugins/computer-use/inspect'],
        input: inspectInput,
        validate(args) { validateInspect(args); },
        async run(args, caller) {
          validateInspect(args);
          const query = args.query?.trim() || undefined;
          const result = await invoke<Inspection>('inspect', {
            ...(args.pid !== undefined ? { pid: args.pid, windowId: args.windowId } : {}),
            tree: args.tree === true || query !== undefined,
            ...(query ? { query } : {}),
          });
          if (result.window) remember(caller.topicId, [result.window]);
          return result;
        },
      }));

      ctx.effect(entry.op({
        name: 'computer_use.screenshot',
        about: '截取主屏、所选显示器或一个窗口的逻辑点图像（默认轻量化 JPEG，可选 PNG），返回主题 tmp 文件。',
        agent: true,
        http: ['POST', '/api/topics/:topicId/computer-use/screenshot'],
        topic: 'topicId',
        input: screenshotInput,
        validate(args) { validateScreenshot(args); },
        async run({ topicId, displayId, windowId, format, quality }) {
          validateScreenshot({ displayId, windowId, format, quality });
          const effectiveFormat = format ?? 'jpeg';
          const file = await prepareTmpFile(topicId, effectiveFormat === 'png' ? 'png' : 'jpg');
          try {
            const snapshot = await invoke<Screenshot>('screenshot', {
              displayId, windowId, output: file.absPath, format: effectiveFormat,
              ...(effectiveFormat === 'jpeg' ? { quality: quality ?? 80 } : {}),
            });
            return { ...snapshot, path: file.relPath, resource: topicPathResource(topicId, file.relPath) };
          } catch (e) {
            await unlink(file.absPath).catch((err: NodeJS.ErrnoException) => { if (err.code !== 'ENOENT') throw err; });
            throw e;
          }
        },
      }));

      ctx.effect(entry.op({
        name: 'computer_use.act',
        about: '请求机主批准后，对一个指定窗口依次执行 1–8 步真实键鼠/等待动作（支持语义 target 与动作后回传状态 after）。',
        agent: 'approve',
        loosen: 'owner',
        input: batchInput,
        http: ['POST', '/api/plugins/computer-use/act'],
        validate(args, caller) {
          validateBatch(args);
          if (args.after?.screenshot && !caller.topicId) throw new Error('动作后附带截屏需要在主题内调用');
        },
        approval(args, _asked, caller) {
          validateBatch(args);
          const match = labels.get(caller.topicId ?? '')?.find(w => w.pid === args.pid && w.windowId === args.windowId);
          const appLabel = cleanField(match?.app, 48);
          const titleLabel = cleanField(match?.title, 64);
          return {
            title: '操作 macOS 桌面窗口',
            target: [appLabel, titleLabel, `PID ${args.pid} / 窗口 ${args.windowId}`].filter(Boolean).join(' · '),
            impact: args.actions.map((a, i) => `${i + 1}. ${describeAction(a)}`).join(' → ') + describeAfter(args.after),
            risk: '批准后立即使用真实桌面。请核对下方每步参数。部分执行时，回执会给出已完成步数。',
          };
        },
        async run(args, caller) {
          if (!caller.member || caller.approved !== OWNER_ID) throw new Error('桌面输入需要机主在当前主题的审批卡上确认');
          validateBatch(args);
          if (args.after?.screenshot && !caller.topicId) throw new Error('动作后附带截屏需要在主题内调用');

          const afterFile = args.after?.screenshot && caller.topicId
            ? await prepareTmpFile(caller.topicId, 'jpg')
            : undefined;
          const nativeAfter = args.after
            ? {
                tree: args.after.tree === true || Boolean(args.after.query?.trim()),
                ...(args.after.query?.trim() ? { query: args.after.query.trim() } : {}),
                ...(args.after.screenshot ? { screenshot: true, output: afterFile!.absPath } : {}),
              }
            : undefined;
          const timeoutMs = Math.min(45_000, 15_000 + batchWaitBudgetMs(args));

          let result: ActResult;
          try {
            result = await invoke<ActResult>('act', {
              pid: args.pid, windowId: args.windowId, actions: args.actions,
              ...(nativeAfter ? { after: nativeAfter } : {}),
            }, timeoutMs);
          } catch (e) {
            if (afterFile) await unlink(afterFile.absPath).catch((err: NodeJS.ErrnoException) => { if (err.code !== 'ENOENT') throw err; });
            throw e;
          }

          if (afterFile) {
            if (result.after?.screenshot) {
              result.after.screenshot = {
                ...result.after.screenshot,
                path: afterFile.relPath,
                resource: topicPathResource(caller.topicId!, afterFile.relPath),
              };
            } else {
              await unlink(afterFile.absPath).catch((err: NodeJS.ErrnoException) => { if (err.code !== 'ENOENT') throw err; });
            }
          }

          if (result.after?.window) remember(caller.topicId, [result.after.window]);

          if (caller.approvalCard && caller.topicId && caller.member && result.after) {
            try {
              const receipt = formatAfterMessage(args, result);
              messages.publish({
                topicId: caller.topicId,
                from: { kind: 'system', id: '桌面控制' },
                content: receipt.content,
                parts: receipt.parts,
                to: [caller.member.id],
                replyTo: caller.approvalCard,
              });
            } catch {
              // The approved desktop batch already completed; do not turn a post-hoc message error into action failure.
            }
          }
          return result;
        },
      }));
    },
  };
}
