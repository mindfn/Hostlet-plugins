import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Member } from 'hostlet/sdk';
import { runSessionInit } from '../../../hostlet/tests/helpers.ts';
import { principles } from '../src/principles.ts';
import { devHost } from './dev-host.ts';

test('session.init principles follow the plugin:software-dev topic switch and the host language', async () => {
  const t = await devHost();
  const member = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' }) as Member;
  const on = t.topics.create({ title: '协作开发' });
  const off = t.topics.create({ title: '非开发' });
  t.topics.update(off.id, { caps: { 'plugin:software-dev': false } });
  const child = t.topics.create({ title: '子主题', parentId: off.id });
  const ours = async (topicId: string) => (await runSessionInit(t.host.runtime, { topicId, member }))
    .systemPrompt.parts.filter((p) => p.source === 'software-dev').map((p) => p.content);
  const preview = () => t.host.runtime.injections()
    .find((p) => p.name === 'session.init')!
    .by.find((b) => b.plugin === 'software-dev')?.content;

  assert.deepEqual(await ours(on.id), [principles.zh]);
  assert.equal(preview(), principles.zh);
  assert.deepEqual(await ours(off.id), []);
  assert.deepEqual(await ours(child.id), [], 'a switch-off above reaches the subtree');
  t.host.runtime.get('i18n').setLang('en');
  assert.deepEqual(await ours(on.id), [principles.en]);
  assert.equal(preview(), principles.en);
  assert.equal(principles.zh.split('\n').length, 6);
  assert.equal(principles.en.split('\n').length, 6);
});
