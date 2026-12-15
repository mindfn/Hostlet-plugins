import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { testDirectory, testHost, until } from '../../../hostlet/tests/helpers.ts';
import { validateBatch } from '../actions.ts';

test('all actions must fit the stated batch before any input starts', () => {
  const batch = (actions: Parameters<typeof validateBatch>[0]['actions']) => validateBatch({ pid: 42, windowId: 73, actions });
  batch([{ kind: 'focus_window' }, { kind: 'click', x: 4, y: 10 }, { kind: 'double_click', x: 3, y: 7 },
    { kind: 'move', x: 8, y: 9 }, { kind: 'scroll', x: 5, y: 4, dx: 0, dy: -90 },
    { kind: 'type', text: '你好 👋' }, { kind: 'key', key: 'a', modifiers: ['cmd'] }]);
  assert.throws(() => batch([]));
  assert.throws(() => batch(Array(9).fill({ kind: 'focus_window' })));
  assert.throws(() => batch([{ kind: 'focus_window' }, { kind: 'click', y: 9 }]), /第 2 步/);
  assert.throws(() => batch([{ kind: 'key', key: 'escape', text: 'unused' }]));
  assert.throws(() => batch([{ kind: 'scroll', x: 1, y: 1, dx: 0, dy: 1001 }]));
});

test('installed entry operations obey topic isolation, owner approval and plugin lifecycle', { skip: process.platform !== 'darwin' }, async t => {
  const dir = testDirectory('computer-use-fixture-');
  for (const file of ['index.ts', 'actions.ts', 'package.json', 'plugin.yaml', 'skills']) cpSync(file, join(dir, file), { recursive: true });
  mkdirSync(join(dir, 'bin'));
  cpSync('tests/fixture-desktop.mjs', join(dir, 'bin/desktop'));
  chmodSync(join(dir, 'bin/desktop'), 0o755);
  const host = await testHost();
  t.after(() => host.close());
  const entry = host.host.runtime.get('entry');
  await entry.invoke('host.plugin_install', { source: { kind: 'local-directory', path: dir } });
  const parent = host.topics.create({ title: 'Desk' });
  const child = host.topics.create({ title: 'Child', parentId: parent.id });
  const other = host.topics.create({ title: 'Other' });
  const member = host.members.save({ name: 'Fixture', handle: 'fixture', adapter: 'plain' });
  const caller = { topicId: child.id, member, why: 'exercise isolated fixture' };
  const calls = join(host.home, 'plugins/computer-use/bin/calls');
  const names = (id: string) => entry.ops(id).ops.filter((op: { name: string }) => op.name.startsWith('computer_use.'));
  const skills = async (id: string) => (await entry.invoke('skills.list', {}, { ...caller, topicId: id }) as { skills: { name: string }[] }).skills.some(s => s.name === 'computer-use');
  const batch = { pid: 42, windowId: 73, actions: [{ kind: 'focus_window' }] };
  const ask = async (actions = batch.actions) => {
    const receipt = String(await entry.say('computer_use.act', { ...batch, actions }, caller));
    return /msg_[a-z0-9]+/.exec(receipt)![0];
  };
  const cards = host.host.runtime.get('cards');
  const card = (id: string) => cards.get(id)!.parts[0];
  const answer = async (id: string, approved: boolean) => {
    const res = await fetch(host.host.url + '/api/cards/' + id + '/answer', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ approved, rev: card(id).rev }) });
    assert.equal(res.status, 200, await res.text());
  };

  assert.equal(names(child.id).length, 4);
  assert.equal(await skills(child.id), true);
  await entry.invoke('computer_use.windows', {}, caller);
  const shot = await entry.invoke('computer_use.screenshot', { windowId: 73 }, caller) as { resource: string; path: string; width: number };
  assert.equal(shot.resource, 'res:topic/' + child.id + '/' + shot.path);
  assert.equal(readFileSync(join(child.dir, shot.path)).readUInt32BE(16), shot.width);
  await assert.rejects(entry.invoke('computer_use.screenshot', { topicId: other.id }, caller));
  await assert.rejects(entry.invoke('computer_use.act', batch), /审批卡/);
  const rejected = await ask();
  assert.match(JSON.stringify(card(rejected).items), /Scratch/);
  assert.equal(existsSync(calls), false);
  await answer(rejected, false);
  assert.equal(existsSync(calls), false);

  const stale = await ask();
  host.topics.update(parent.id, { caps: { 'plugin:computer-use': false } });
  assert.equal(names(child.id).length, 0);
  assert.equal(await skills(child.id), false);
  assert.equal(await skills(other.id), true);
  await assert.rejects(entry.invoke('computer_use.windows', {}, caller), /本主题未启用.*topics\.cap_set/);
  await answer(stale, true);
  await until(() => !!card(stale).outcome, 'closed topic refusal');
  assert.equal(card(stale).outcome.ok, false);
  assert.equal(existsSync(calls), false);
  host.topics.update(child.id, { caps: { 'plugin:computer-use': true } });
  const good = await ask();
  await answer(good, true);
  await until(() => !!card(good).outcome, 'successful approval');
  assert.equal(card(good).outcome.ok, true);
  const partial = await ask([{ kind: 'focus_window' }, { kind: 'focus_window' }]);
  await answer(partial, true);
  await until(() => !!card(partial).outcome, 'failure receipt');
  assert.equal(card(partial).outcome.ok, false);
  assert.match(card(partial).outcome.text, /已完成 1\/2 步，第 2 步未完成/);
  assert.equal(readFileSync(calls, 'utf8'), 'act\nact\n');

  await entry.invoke('host.plugin_switch', { name: 'computer-use', action: 'disable' });
  assert.equal(names(other.id).length, 0);
  await entry.invoke('host.plugin_switch', { name: 'computer-use', action: 'enable' });
  assert.equal(names(other.id).length, 4);
  await entry.invoke('host.plugin_uninstall', { name: 'computer-use' });
  assert.equal(names(other.id).length, 0);
  assert.equal(await skills(other.id), false);
});
