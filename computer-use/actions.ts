import { array, check, object } from 'hostlet/sdk';
import type { FromSchema } from 'hostlet/sdk';

const number = { type: 'integer' } as const;
export const identifier = { ...number, minimum: 1 };
const point = { x: number, y: number };
const key = { type: 'string' as const, description: 'a–z、0–9、return、tab、escape、space、backspace、delete 或 left/right/up/down',
  enum: [...'abcdefghijklmnopqrstuvwxyz0123456789', 'return', 'tab', 'escape', 'space', 'backspace', 'delete', 'left', 'right', 'up', 'down'] };
const modifiers = array({ type: 'string' as const, enum: ['cmd', 'shift', 'option', 'ctrl'] });
const typeText = { type: 'string', minLength: 1, maxLength: 512 } as const;
const kind = (name: string) => ({ type: 'string' as const, enum: [name] });
const variants = {
  focus_window: object({ kind: kind('focus_window') }, ['kind']),
  move: object({ kind: kind('move'), ...point }, ['kind', 'x', 'y']),
  click: object({ kind: kind('click'), ...point }, ['kind', 'x', 'y']),
  double_click: object({ kind: kind('double_click'), ...point }, ['kind', 'x', 'y']),
  scroll: object({ kind: kind('scroll'), ...point, dx: number, dy: number }, ['kind', 'x', 'y', 'dx', 'dy']),
  type: object({ kind: kind('type'), text: typeText }, ['kind', 'text']),
  key: object({ kind: kind('key'), key, modifiers }, ['kind', 'key']),
};
const action = object({
  kind: { type: 'string', enum: Object.keys(variants) as (keyof typeof variants)[] },
  ...point, dx: number, dy: number, text: typeText, key, modifiers,
}, ['kind']);
export const batchInput = object({
  pid: identifier, windowId: identifier,
  actions: { ...array({ ...action, description: 'move/click/double_click 要 x/y，scroll 再加 dx/dy（正值向左/上滚），type 要 text，key 要 key 和可选 modifiers。' }), minItems: 1, maxItems: 8 },
}, ['pid', 'windowId', 'actions']);
type Batch = FromSchema<typeof batchInput>;

export function validateId(value: number, maximum = 0xffff_ffff) {
  if (!Number.isInteger(value) || value < 1 || value > maximum) throw new Error('窗口、显示器和 PID 必须是有效的正整数');
}

export function validateBatch(batch: Batch) {
  validateId(batch.pid, 0x7fff_ffff);
  validateId(batch.windowId);
  if (batch.actions.length < 1 || batch.actions.length > 8) throw new Error('一批需要 1–8 步动作');
  for (const [index, step] of batch.actions.entries()) {
    const problem = check(variants[step.kind], step);
    const invalidPoint = [step.x, step.y].some(value => value !== undefined && (!Number.isSafeInteger(value) || value < 0));
    const invalidText = step.kind === 'type' && (!step.text?.length || step.text.length > 512);
    const invalidScroll = step.kind === 'scroll' && [step.dx!, step.dy!].some(delta => Math.abs(delta) > 1000);
    const invalidModifiers = step.modifiers && new Set(step.modifiers).size !== step.modifiers.length;
    const reason = problem || (invalidPoint && '窗口坐标必须是非负安全整数') || (invalidText && '文本限 1–512 个 UTF-16 单元')
      || (invalidScroll && '滚动量每轴限 1000 像素') || (invalidModifiers && '修饰键不能重复');
    if (reason) throw new Error(`第 ${index + 1} 步：${reason}`);
  }
}
