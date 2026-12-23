// Installs this package into a throwaway host exactly as "Install from directory" does, then drives it.
// Requires the Hostlet source checkout next to this repository (../../hostlet from the plugin directory).
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { test } from 'node:test';
import { runSessionMcp, testHost } from '../../../hostlet/tests/helpers.ts';

async function until(check: () => Promise<boolean>, what: string, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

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

test('the console view is pushed per query: read once, then every change brings the whole view again', async (ctx) => {
  const { t, entry } = await installed();
  ctx.after(() => t.close());
  const topic = t.topics.create({ title: 'pushed' });
  const pushed: { op: string; scope?: string; items?: { notes: { text: string }[] }[] }[] = [];
  ctx.after(t.watchPush(`${id}.notes`, (change) => pushed.push(change as (typeof pushed)[number])));
  // The console reads the view once (its request is `pushed`), as GET notes?topicId=…
  await entry.invoke(`${group}.notes`, { topicId: topic.id });
  await entry.invoke(`${group}.add`, { topicId: topic.id, text: 'pushed note' });
  await until(async () => pushed.some((change) => change.items?.[0]?.notes.some((n) => n.text === 'pushed note')), 'the pushed view');
  const last = pushed.at(-1)!;
  assert.equal(last.op, 'replace');
  assert.equal(last.scope, `topicId=${topic.id}`, 'the scope is the query the console reads, as queryScope writes it');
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

test('members add directly, ask the owner to remove, and cannot clear', async (ctx) => {
  const { t, entry } = await installed();
  ctx.after(() => t.close());
  const topic = t.topics.create({ title: 'notes' });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const note = await entry.invoke(`${group}.add`, { topicId: topic.id, text: 'temp' }) as { id: string };
  const count = async () => (await entry.invoke(`${group}.notes`, { topicId: topic.id }) as { notes: unknown[] }).notes.length;

  // A member calls operations through the host's own MCP tools, as a running agent does.
  const servers = await runSessionMcp(t.host.runtime, { topicId: topic.id, member: ann });
  const { url, headers } = servers.find((one) => one.name === 'hostlet')!;
  const hostInvoke = async (name: string, args: object) => {
    const res = await fetch(url!, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'host_invoke', arguments: { name, args, why: 'test' } } }),
    });
    const { result } = await res.json() as { result: { content: { text: string }[]; isError?: boolean } };
    return { text: result.content[0]!.text, isError: result.isError === true };
  };

  // agent: true runs at once.
  assert.equal((await hostInvoke(`${group}.add`, { text: 'from Ann' })).isError, false);
  assert.equal(await count(), 2);

  // agent: 'approve' sends an approval card; nothing runs until the owner approves it.
  const asked = await hostInvoke(`${group}.remove`, { id: note.id });
  const cards = t.host.runtime.get('cards');
  const card = cards.pending({ topicId: topic.id }).find((one) => asked.text.includes(one.id));
  assert.ok(card, asked.text);
  assert.equal(await count(), 2);
  const rev = (cards.get(card.id)!.parts[0] as { rev: number }).rev;
  const answered = await fetch(`${t.host.url}/api/cards/${card.id}/answer`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: t.host.url }, body: JSON.stringify({ rev, approved: true }),
  });
  assert.equal(answered.status, 200, await answered.text());
  await until(async () => (await count()) === 1, 'the approved removal to run');

  // No `agent`: members cannot call it at all; the owner can.
  assert.equal((await hostInvoke(`${group}.clear`, {})).isError, true);
  assert.equal(await count(), 1);
  await entry.invoke(`${group}.clear`, { topicId: topic.id });
  assert.equal(await count(), 0);
});

test('the console fragment and the bundled skill are registered', async (ctx) => {
  const { t } = await installed();
  ctx.after(() => t.close());
  const index = await (await fetch(`${t.host.url}/api/console/pdl`)).json() as { plugin: string; topicViews?: { id: string }[] }[];
  assert.deepEqual(index.find((row) => row.plugin === id)?.topicViews?.map((v) => v.id), ['starter.notes']);
  const fragment = await (await fetch(`${t.host.url}/api/console/pdl/${id}`)).json() as { components?: { module?: string } };
  assert.match(fragment.components?.module ?? '', /VM\.plugin\('starter'/);
  const { skills } = await t.host.runtime.get('entry').invoke('skills.list', {}) as { skills: { name: string }[] };
  const names = skills.map((s) => s.name);
  assert.ok(names.includes('starter-notes'), names.join(', '));
});
