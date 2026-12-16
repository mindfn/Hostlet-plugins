import type { Part } from 'hostlet/sdk';

type Approval = Extract<Part, { type: 'card' }>;

export function isApproval(part: Part): part is Approval {
  return part.type === 'card' && typeof part.kind === 'string' && (part.kind === 'approval' || part.kind.startsWith('approval.'));
}

export function awaitingSigners(part: Part): boolean {
  return isApproval(part) && part.state === 'pending' && !!part.quorum?.who.length && !part.quorum.blocked;
}

export function isOwnerApproval(part: Part): part is Approval & { by: string } {
  return isApproval(part) && part.ask === undefined && part.state === 'pending' && typeof part.by === 'string' && !!part.by && !awaitingSigners(part);
}

function brief(value: string, limit: number): string {
  const line = value.trim().replace(/\s+/g, ' ');
  // A requester may have pasted a payload or signing instructions into a display field.
  if (/\{|\[\s*["\d\[]|```|cards\.answer|\bvalues\b|host_invoke/i.test(line)) return '详见 Hostlet';
  const chars = Array.from(line);
  return chars.length <= limit ? line : chars.slice(0, limit - 1).join('') + '…';
}

/** Only display fields belong on the phone. The original card message remains the reply target. */
export function approvalSummary(card: Approval, requester: string): string {
  const lines = [`【审批】${brief(requester, 24)} 提请：${brief(card.title, 64)}`];
  if (card.body) lines.push('理由：' + brief(card.body, 80));
  const options = card.options ?? [];
  const items = card.items ?? [];
  for (const [i, option] of options.entries()) lines.push(`${i + 1}. ${brief(option.label, 36)}`);
  for (const [i, item] of items.entries()) {
    const option = options.findIndex((one) => one.id === item.option);
    const prefix = option >= 0 ? `方案 ${option + 1} · ` : items.length > 1 ? `${i + 1}. ` : '';
    if (item.title || prefix) lines.push(prefix + (item.title ? brief(item.title, 48) : '操作'));
    for (const { label, value } of item.fields ?? []) {
      if (label === '理由' || label === '目标') lines.push(label + '：' + brief(value, 80));
    }
  }
  const detail = Array.from(lines.join('\n'));
  const truncated = detail.length > 400;
  const status = card.quorum?.blocked ? '会签已停止，待你裁决。' : '待你确认。';
  const hint = truncated ? '请在 Hostlet 查看完整内容并答复。'
    : items.some((item) => item.inputs?.length) ? '请在 Hostlet 查看补填项并答复。'
    : options.length ? '回复方案序号或名称批准，回复「不行」拒绝。'
    : '回复「可以」批准，「不行」拒绝。';
  return `${detail.slice(0, 400).join('')}${truncated ? '…' : ''}\n${status}${hint}`;
}
