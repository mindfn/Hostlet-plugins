import assert from 'node:assert/strict';
import { test } from 'node:test';
import { approvalSummary, isOwnerApproval } from './im-cards.mts';

const card = { type: 'card', kind: 'approval', by: 'member-id', state: 'pending', title: '覆盖安装微信' };

test('only pending owner approvals are eligible, including a blocked member vote', () => {
  assert.equal(isOwnerApproval(card), true);
  const quorum = { who: ['reviewer'], need: 1 };
  assert.equal(isOwnerApproval({ ...card, quorum: { ...quorum, who: [] } }), true);
  assert.equal(isOwnerApproval({ ...card, quorum }), false);
  assert.equal(isOwnerApproval({ ...card, quorum: { ...quorum, blocked: '' } }), false);
  assert.equal(isOwnerApproval({ ...card, kind: 'approval.review', quorum: { ...quorum, blocked: '分歧' } }), true);
  for (const change of [{ type: 'text' }, { kind: 'choice' }, { by: undefined }, { ask: 'turn' },
    { state: 'answered' }, { state: 'closed' }]) assert.equal(isOwnerApproval({ ...card, ...change }), false);
});

test('approval preview only includes the requester, action, reason, target, status and reply hint', () => {
  const item = {
    fields: [{ label: '理由', value: '更新\n回执' }, { label: '目标', value: '微信' }, { label: '会签', value: 'values.result' }],
    code: { label: 'JSON', text: '{"args":true}' }, detail: 'cards.answer',
  };
  const summary = approvalSummary({ ...card, items: [item], data: { key: 'hidden' },
    quorum: { who: ['reviewer'], blocked: 'cards.answer' }, signs: [{ values: { result: 'hidden' } }] }, 'Dex');
  assert.equal(summary, '【审批】Dex 提请：覆盖安装微信\n理由：更新 回执\n目标：微信\n会签已停止，待你裁决。回复「可以」批准，「不行」拒绝。');
});

test('options stay associated with their steps, including the option to do nothing', () => {
  const text = approvalSummary({ ...card, body: '修正推送',
    options: [{ id: 'yes', label: '升级' }, { id: 'no', label: '暂缓' }],
    items: ['微信', '飞书'].map((name) => ({ title: '安装' + name, option: 'yes', fields: [{ label: '目标', value: name }] })),
  }, 'Dex');
  assert.match(text, /理由：修正推送\n1\. 升级\n2\. 暂缓\n方案 1 · 安装微信\n目标：微信\n方案 1 · 安装飞书\n目标：飞书/);
  assert.match(text, /回复方案序号或名称批准/);
  assert.doesNotMatch(text, /可以/);
});

test('long fields and large plans are bounded, pasted payloads and fill instructions stay off the phone', () => {
  const item = { title: '安装', fields: [{ label: '目标', value: '📦'.repeat(200) }, { label: '理由', value: '{"secret":true}' }] };
  const short = approvalSummary({ ...card, items: [item] }, 'Dex');
  assert.match(short, /📦…\n理由：详见 Hostlet/);
  assert.doesNotMatch(short, /secret|�/);
  const long = approvalSummary({ ...card, items: Array(20).fill(item) }, 'Dex');
  assert.ok(Array.from(long).length < 450);
  assert.match(long, /查看完整内容并答复/);
  const fill = approvalSummary({ ...card, items: [{ inputs: [{ required: false, label: 'key' }] }] }, 'Dex');
  assert.match(fill, /在 Hostlet 查看补填项并答复/);
  assert.doesNotMatch(fill, /可以|key/);
});
