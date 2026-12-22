import { array, check, cleanExternalText, object } from 'hostlet/sdk';
import type { FromSchema } from 'hostlet/sdk';

const number = { type: 'integer' } as const;
export const identifier = { ...number, minimum: 1 };
const point = { x: number, y: number };
const key = {
  type: 'string' as const,
  description: 'a–z、0–9、return、tab、escape、space、backspace、delete 或 left/right/up/down',
  enum: [...'abcdefghijklmnopqrstuvwxyz0123456789', 'return', 'tab', 'escape', 'space', 'backspace', 'delete', 'left', 'right', 'up', 'down'],
};
const modifiers = array({ type: 'string' as const, enum: ['cmd', 'shift', 'option', 'ctrl'] });
const typeText = { type: 'string', minLength: 1, maxLength: 512 } as const;
const queryText = { type: 'string', minLength: 1, maxLength: 120, description: '大小写不敏感子串过滤控件（传此项自动开启 tree）' } as const;
const titleText = { type: 'string', minLength: 1, maxLength: 160, description: '窗口标题的大小写不敏感子串' } as const;
const waitMs = { type: 'integer', minimum: 50, maximum: 5000 } as const;
const waitTimeoutMs = { type: 'integer', minimum: 100, maximum: 5000 } as const;
const waitState = { type: 'string', enum: ['present', 'absent'] } as const;
const imageFormat = { type: 'string', enum: ['jpeg', 'png'], description: '默认 jpeg（轻量），需要无损像素细节时选 png' } as const;
const jpegQuality = { type: 'integer', minimum: 40, maximum: 95, description: 'JPEG 压缩质量（40–95，默认 80，仅 jpeg 支持）' } as const;

export const axTarget = object({
  role: { type: 'string', minLength: 1, maxLength: 64, description: 'AX 角色名，如 AXButton、AXTextField' },
  label: { type: 'string', minLength: 1, maxLength: 160, description: '控件标签文本' },
  identifier: { type: 'string', minLength: 1, maxLength: 160, description: '控件 AXIdentifier' },
  match: { type: 'string', enum: ['exact', 'contains'], description: 'label 匹配方式：exact（默认，去首尾空白精确匹配）或 contains（大小写不敏感子串）' },
  index: { type: 'integer', minimum: 0, maximum: 79, description: '按 BFS 顺序的 0 起序号；省略时要求唯一命中' },
});
export type AxTarget = FromSchema<typeof axTarget>;

export const inspectInput = object({
  pid: identifier,
  windowId: identifier,
  tree: { type: 'boolean', description: '读取目标窗口的精简可见 AX 控件列表' },
  query: queryText,
});
export type InspectInput = FromSchema<typeof inspectInput>;

export const screenshotInput = object({
  topicId: { type: 'string' },
  displayId: identifier,
  windowId: identifier,
  format: imageFormat,
  quality: jpegQuality,
}, ['topicId']);
export type ScreenshotInput = FromSchema<typeof screenshotInput>;

export const afterInput = object({
  tree: { type: 'boolean', description: '附带目标窗口精简 AX 控件列表' },
  query: queryText,
  screenshot: { type: 'boolean', description: '附带目标窗口轻量化 JPEG 截屏（写入当前主题 tmp/）' },
});
export type AfterInput = FromSchema<typeof afterInput>;

const kind = (name: string) => ({ type: 'string' as const, enum: [name] });
const variants = {
  focus_window: object({ kind: kind('focus_window') }, ['kind']),
  move: object({ kind: kind('move'), ...point, target: axTarget }, ['kind']),
  click: object({ kind: kind('click'), ...point, target: axTarget }, ['kind']),
  double_click: object({ kind: kind('double_click'), ...point, target: axTarget }, ['kind']),
  scroll: object({ kind: kind('scroll'), ...point, target: axTarget, dx: number, dy: number }, ['kind', 'dx', 'dy']),
  type: object({ kind: kind('type'), text: typeText }, ['kind', 'text']),
  key: object({ kind: kind('key'), key, modifiers }, ['kind', 'key']),
  wait: object({ kind: kind('wait'), ms: waitMs }, ['kind', 'ms']),
  wait_for: object({ kind: kind('wait_for'), target: axTarget, title: titleText, state: waitState, timeoutMs: waitTimeoutMs }, ['kind']),
};

const action = object({
  kind: { type: 'string', enum: Object.keys(variants) as (keyof typeof variants)[] },
  ...point, target: axTarget, dx: number, dy: number, text: typeText, key, modifiers,
  ms: waitMs, title: titleText, state: waitState, timeoutMs: waitTimeoutMs,
}, ['kind']);

export const batchInput = object({
  pid: identifier,
  windowId: identifier,
  actions: {
    ...array({
      ...action,
      description: 'move/click/double_click 传 x/y 或语义 target（二选一），scroll 再加 dx/dy（正值向左/上滚），type 要 text，key 要 key 和可选 modifiers，wait 要 ms（50–5000），wait_for 要 target 和/或 title。',
    }),
    minItems: 1,
    maxItems: 8,
  },
  after: { ...afterInput, description: '可选：全批成功后顺带回传目标窗口最新状态（支持 tree、query、screenshot）。' },
}, ['pid', 'windowId', 'actions']);
export type Batch = FromSchema<typeof batchInput>;
export type BatchAction = Batch['actions'][number];

export const MAX_BATCH_WAIT_MS = 15_000;

export function validateId(value: number, maximum = 0xffff_ffff) {
  if (!Number.isInteger(value) || value < 1 || value > maximum) throw new Error('窗口、显示器和 PID 必须是有效的正整数');
}

function validateSelector(selector: AxTarget): string | undefined {
  const problem = check(axTarget, selector);
  if (problem) return problem;
  const hasRole = typeof selector.role === 'string' && selector.role.trim().length > 0;
  const hasLabel = typeof selector.label === 'string' && selector.label.trim().length > 0;
  const hasIdentifier = typeof selector.identifier === 'string' && selector.identifier.trim().length > 0;
  if (!hasRole && !hasLabel && !hasIdentifier) return 'target 至少需要提供非空的 role、label 或 identifier 之一';
  if (selector.match !== undefined && !hasLabel) return 'target.match 仅在与 label 配合时有效';
  return undefined;
}

export function validateInspect(args: InspectInput) {
  if ((args.pid !== undefined) !== (args.windowId !== undefined)) {
    throw new Error('指定目标窗口时必须同时提供 pid 和 windowId');
  }
  if (args.pid !== undefined) validateId(args.pid, 0x7fff_ffff);
  if (args.windowId !== undefined) validateId(args.windowId);
  if (args.query !== undefined) {
    if (args.tree === false) throw new Error('传 query 过滤控件树时不能同时设 tree: false');
    if (!args.query.trim()) throw new Error('query 不能为空白字符');
  }
}

export function validateScreenshot(args: Omit<ScreenshotInput, 'topicId'>) {
  if (args.displayId !== undefined && args.windowId !== undefined) throw new Error('请选择一个显示器或一个窗口');
  if (args.displayId !== undefined) validateId(args.displayId);
  if (args.windowId !== undefined) validateId(args.windowId);
  const format = args.format ?? 'jpeg';
  if (format !== 'jpeg' && format !== 'png') throw new Error('format 仅支持 jpeg 或 png');
  if (format === 'png' && args.quality !== undefined) throw new Error('PNG 截图不支持 quality 参数');
  if (args.quality !== undefined && (!Number.isInteger(args.quality) || args.quality < 40 || args.quality > 95)) {
    throw new Error('JPEG 质量须在 40–95 之间');
  }
}

export function batchWaitBudgetMs(batch: Batch): number {
  let total = 0;
  for (const step of batch.actions) {
    if (step.kind === 'wait') total += step.ms ?? 0;
    else if (step.kind === 'wait_for') total += step.timeoutMs ?? 3000;
  }
  return total;
}

export function validateBatch(batch: Batch) {
  validateId(batch.pid, 0x7fff_ffff);
  validateId(batch.windowId);
  if (batch.actions.length < 1 || batch.actions.length > 8) throw new Error('一批需要 1–8 步动作');
  if (batch.after !== undefined) {
    const afterProblem = check(afterInput, batch.after);
    if (afterProblem) throw new Error(`after：${afterProblem}`);
    if (batch.after.query !== undefined) {
      if (batch.after.tree === false) throw new Error('after：传 query 过滤控件树时不能同时设 tree: false');
      if (!batch.after.query.trim()) throw new Error('after：query 不能为空白字符');
    }
  }
  let waitBudget = 0;
  for (const [index, step] of batch.actions.entries()) {
    const problem = check(variants[step.kind], step);
    let reason: string | undefined = problem || undefined;

    if (!reason && (step.kind === 'move' || step.kind === 'click' || step.kind === 'double_click' || step.kind === 'scroll')) {
      const hasX = step.x !== undefined;
      const hasY = step.y !== undefined;
      const hasPoint = hasX || hasY;
      const hasTarget = step.target !== undefined;
      if (hasTarget && hasPoint) {
        reason = 'x/y 坐标与语义 target 不能同时提供';
      } else if (hasTarget) {
        reason = validateSelector(step.target!);
      } else if (!hasX || !hasY) {
        reason = '需要同时提供 x/y 坐标，或提供语义 target';
      } else if (!Number.isSafeInteger(step.x) || step.x! < 0 || !Number.isSafeInteger(step.y) || step.y! < 0) {
        reason = '窗口坐标必须是非负安全整数';
      }
    }
    if (!reason && step.kind === 'type' && (!step.text?.length || step.text.length > 512)) {
      reason = '文本限 1–512 个 UTF-16 单元';
    }
    if (!reason && step.kind === 'scroll' && [step.dx!, step.dy!].some(delta => Math.abs(delta) > 1000)) {
      reason = '滚动量每轴限 1000 像素';
    }
    if (!reason && step.modifiers && new Set(step.modifiers).size !== step.modifiers.length) {
      reason = '修饰键不能重复';
    }
    if (!reason && step.kind === 'wait') {
      if (!Number.isInteger(step.ms) || step.ms! < 50 || step.ms! > 5000) reason = 'wait 的 ms 须在 50–5000 之间';
      else waitBudget += step.ms!;
    }
    if (!reason && step.kind === 'wait_for') {
      const hasTitle = typeof step.title === 'string' && step.title.trim().length > 0;
      if (step.title !== undefined && !hasTitle) reason = 'wait_for 的 title 不能为空白字符';
      else if (step.target === undefined && !hasTitle) reason = 'wait_for 至少需要提供 target 或 title';
      else if (step.target !== undefined) reason = validateSelector(step.target);
      if (!reason && step.timeoutMs !== undefined && (!Number.isInteger(step.timeoutMs) || step.timeoutMs < 100 || step.timeoutMs > 5000)) {
        reason = 'wait_for 的 timeoutMs 须在 100–5000 之间';
      }
      if (!reason) waitBudget += step.timeoutMs ?? 3000;
    }

    if (reason) throw new Error(`第 ${index + 1} 步：${reason}`);
  }
  if (waitBudget > MAX_BATCH_WAIT_MS) {
    throw new Error(`单批等待上限总和超过 ${MAX_BATCH_WAIT_MS}ms（当前 ${waitBudget}ms），请拆分批次或缩减超时`);
  }
}

export function clipText(text: string, limit = 160): string {
  const cleaned = cleanExternalText(text).replace(/\s+/gu, ' ').trim();
  const points = [...cleaned.slice(0, limit * 2 + 1)];
  return points.length <= limit ? cleaned : points.slice(0, limit - 1).join('') + '…';
}

function compactText(text: string, limit = 40): string {
  return clipText(text, limit);
}

export function describeSelector(selector: AxTarget): string {
  const parts: string[] = [];
  if (selector.role?.trim()) parts.push(compactText(selector.role, 32));
  if (selector.label?.trim()) {
    const prefix = selector.match === 'contains' ? '~' : '';
    parts.push(`${prefix}"${compactText(selector.label, 36)}"`);
  }
  if (selector.identifier?.trim()) parts.push(`id=${compactText(selector.identifier, 36)}`);
  if (selector.index !== undefined) parts.push(`第 ${selector.index + 1} 个`);
  return `[${parts.join(' ')}]`;
}

export function describeAction(step: BatchAction): string {
  switch (step.kind) {
    case 'focus_window':
      return 'focus_window';
    case 'move':
    case 'click':
    case 'double_click':
      return step.target ? `${step.kind} ${describeSelector(step.target)}` : `${step.kind} (${step.x}, ${step.y})`;
    case 'scroll': {
      const where = step.target ? describeSelector(step.target) : `(${step.x}, ${step.y})`;
      return `scroll ${where} (${step.dx}, ${step.dy})`;
    }
    case 'type':
      return `type (${step.text?.length ?? 0}字)`;
    case 'key':
      return `key ${[...(step.modifiers ?? []), step.key ?? ''].filter(Boolean).join('+')}`;
    case 'wait':
      return `wait ${step.ms}ms`;
    case 'wait_for': {
      const mode = step.state === 'absent' ? '消失' : '出现';
      const conds: string[] = [];
      if (step.target) conds.push(describeSelector(step.target));
      if (step.title?.trim()) conds.push(`标题~"${compactText(step.title, 30)}"`);
      return `wait_for ${mode} ${conds.join(' 且 ')} (≤${step.timeoutMs ?? 3000}ms)`;
    }
  }
}

export function describeAfter(after: AfterInput | undefined): string {
  if (!after) return '';
  const items: string[] = [];
  if (after.tree || after.query?.trim()) {
    items.push(after.query?.trim() ? `控件树(query="${compactText(after.query, 24)}")` : '控件树');
  } else if (!after.screenshot) {
    items.push('窗口状态');
  }
  if (after.screenshot) items.push('窗口截屏(JPEG)');
  return `；执行后附带回报：${items.join('、')}`;
}
