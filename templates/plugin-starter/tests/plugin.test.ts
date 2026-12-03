// Installs this package into a throwaway host exactly as "Install from directory" does, then drives it.
// Requires the Hostlet source checkout next to this repository (../../hostlet from the plugin directory).
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { test } from 'node:test';
import { testHost } from '../../../hostlet/tests/helpers.ts';

const pkg = realpathSync(new URL('..', import.meta.url));
const id = 'starter';
const group = id.replace(/[^a-z0-9_]/g, '_');

async function installed() {
  const t = await testHost();
  const entry = t.host.runtime.get('entry');
  await entry.invoke('host.plugin_install', { source: { kind: 'local-directory', path: pkg } });
  const plugins = await entry.invoke('host.plugins', {}) as { name: string; state: string }[];
  assert.equal(plugins.find((one) => one.name === id)?.state, 'started');
  return { t, entry };
}

test('the owner and members read and write notes in their own topic', async (ctx) => {
  const { t, entry } = await installed();
  ctx.after(() => t.close());
  const topic = t.topics.create({ title: 'notes' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });

  await entry.invoke(`${group}.add`, { topicId: topic.id, text: 'from the owner' });
  // A member's topic argument is taken from the topic it is in.
  await entry.invoke(`${group}.add`, { text: 'from a member' }, { member: ann, topicId: topic.id });
  const { notes } = await entry.invoke(`${group}.notes`, { topicId: topic.id }) as { notes: { text: string; by: string }[] };
  assert.deepEqual(notes.map((n) => [n.text, n.by]), [['from a member', ann.id], ['from the owner', 'owner']]);

  await assert.rejects(entry.invoke(`${group}.add`, { topicId: topic.id, text: '  ' }), /不能为空/);
});

test('settings apply on the next call and the oldest notes are dropped', async (ctx) => {
  const { t, entry } = await installed();
  ctx.after(() => t.close());
  const topic = t.topics.create({ title: 'notes' });
  // The same operation the settings form uses.
  await entry.invoke('host.config_set', { scope: `plugin:${id}`, updates: { maxNotes: 2 } });
  for (const text of ['a', 'b', 'c']) await entry.invoke(`${group}.add`, { topicId: topic.id, text });
  const { notes } = await entry.invoke(`${group}.notes`, { topicId: topic.id }) as { notes: { text: string }[] };
  assert.deepEqual(notes.map((n) => n.text), ['c', 'b']);
});

test('removing a note is an owner operation; members must ask for approval', async (ctx) => {
  const { t, entry } = await installed();
  ctx.after(() => t.close());
  const topic = t.topics.create({ title: 'notes' });
  const note = await entry.invoke(`${group}.add`, { topicId: topic.id, text: 'temp' }) as { id: string };
  const declared = entry.ops().ops.find((op) => op.name === `${group}.remove`);
  assert.equal(declared?.agent, 'approve');
  await entry.invoke(`${group}.remove`, { topicId: topic.id, id: note.id });
  const { notes } = await entry.invoke(`${group}.notes`, { topicId: topic.id }) as { notes: unknown[] };
  assert.equal(notes.length, 0);
});

test('the console fragment and the bundled skill are registered', async (ctx) => {
  const { t } = await installed();
  ctx.after(() => t.close());
  const index = await (await fetch(`${t.host.url}/api/console/pdl`)).json() as Record<string, { topicViews?: { id: string }[] }>;
  assert.deepEqual(index[id]?.topicViews?.map((v) => v.id), ['starter.notes']);
  const fragment = await (await fetch(`${t.host.url}/api/console/pdl/${id}`)).json() as { components?: { module?: string } };
  assert.match(fragment.components?.module ?? '', /VM\.plugin\('starter'/);
  const { skills } = await t.host.runtime.get('entry').invoke('skills.list', {}) as { skills: { name: string }[] };
  const names = skills.map((s) => s.name);
  assert.ok(names.includes('starter-notes'), names.join(', '));
});
