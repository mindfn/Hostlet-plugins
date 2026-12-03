import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, unlink } from 'node:fs/promises';
import { release } from 'node:os';
import { join } from 'node:path';
import { object, OWNER_ID, requireTopic, topicPathResource } from 'hostlet/sdk';
import type { ExternalPluginContext, Home, Plugin } from 'hostlet/sdk';
import { batchInput, identifier, validateBatch, validateId } from './actions.ts';

type WindowInfo = { pid: number; windowId: number; app: string; title?: string };
type Windows = { windows: WindowInfo[] };
type Inspection = { window?: WindowInfo | null };
type Screenshot = { origin: { x: number; y: number }; width: number; height: number };

function native<T>(binary: string, command: string, args: object, signal: AbortSignal): Promise<T> {
  if (process.platform !== 'darwin' || parseInt(release(), 10) < 23) throw new Error('桌面控制需要 macOS 14 或更新版本');
  return new Promise((resolve, reject) => {
    const child = execFile(binary, [command], { signal, timeout: 15_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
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
    name: 'computer-use', group: '给成员的工具', needs: ['entry', 'topics'],
    start(ctx) {
      const entry = ctx.get('entry');
      const topics = ctx.get('topics');
      const stop = new AbortController();
      ctx.effect(() => stop.abort());
      const invoke = <T>(command: string, args: object = {}) => native<T>(join(ext.dir, 'bin', 'desktop'), command, args, stop.signal);
      // Labels describe the last observation in this topic. Native input verifies the live window independently.
      const labels = new Map<string, WindowInfo[]>();
      function remember(topic: string | undefined, windows: WindowInfo[]) {
        if (!topic) return;
        labels.delete(topic);
        labels.set(topic, windows);
        if (labels.size > 32) labels.delete(labels.keys().next().value!);
      }
      ctx.hook('skills.dirs', () => join(ext.dir, 'skills'));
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
        name: 'computer_use.inspect', about: '读前台应用与窗口，可选读取有限的辅助功能角色与标签。', agent: true,
        http: ['POST', '/api/plugins/computer-use/inspect'],
        input: object({ tree: { type: 'boolean' } }),
        async run(args, caller) {
          const result = await invoke<Inspection>('inspect', args);
          if (result.window) remember(caller.topicId, [result.window]);
          return result;
        },
      }));
      ctx.effect(entry.op({
        name: 'computer_use.screenshot', about: '截取主屏、所选显示器或一个窗口的逻辑点 PNG，返回主题 tmp 文件。', agent: true,
        http: ['POST', '/api/topics/:topicId/computer-use/screenshot'],
        topic: 'topicId', input: object({ topicId: { type: 'string' }, displayId: identifier, windowId: identifier }, ['topicId']),
        async run({ topicId, displayId, windowId }) {
          if (displayId !== undefined && windowId !== undefined) throw new Error('请选择一个显示器或一个窗口');
          if (displayId !== undefined) validateId(displayId);
          if (windowId !== undefined) validateId(windowId);
          const tmp = join(requireTopic(topics, topicId).dir, 'tmp');
          await mkdir(tmp, { recursive: true });
          if (!(await lstat(tmp)).isDirectory()) throw new Error('主题 tmp 必须是本地目录');
          const name = `desktop-${randomUUID()}.png`;
          const output = join(tmp, name);
          try {
            const snapshot = await invoke<Screenshot>('screenshot', { displayId, windowId, output });
            return { ...snapshot, path: 'tmp/' + name, resource: topicPathResource(topicId, 'tmp/' + name) };
          } catch (e) {
            await unlink(output).catch((err: NodeJS.ErrnoException) => { if (err.code !== 'ENOENT') throw err; });
            throw e;
          }
        },
      }));
      ctx.effect(entry.op({
        name: 'computer_use.act', about: '请求机主批准后，对一个指定窗口依次执行 1–8 步真实键鼠动作。', agent: 'approve', input: batchInput,
        http: ['POST', '/api/plugins/computer-use/act'],
        approval(args, _asked, caller) {
          validateBatch(args);
          const match = labels.get(caller.topicId ?? '')?.find(w => w.pid === args.pid && w.windowId === args.windowId);
          return {
            title: '操作 macOS 桌面窗口',
            target: [match?.app, match?.title, `PID ${args.pid} / 窗口 ${args.windowId}`].filter(Boolean).join(' · '),
            impact: args.actions.map((a, i) => `${i + 1}. ${a.kind}`).join(' → '),
            risk: '批准后立即使用真实桌面。请核对下方每步参数。部分执行时，回执会给出已完成步数。',
          };
        },
        run(args, caller) {
          if (!caller.member || caller.approved !== OWNER_ID) throw new Error('桌面输入需要机主在当前主题的审批卡上确认');
          validateBatch(args);
          return invoke<{ completed: number }>('act', args);
        },
      }));
    },
  };
}
