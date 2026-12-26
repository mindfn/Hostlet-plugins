// Installs this package into a throwaway host exactly as "Install from directory" does, then drives it with
// a fixture adapter and fake keys only: no real accounts, logins or traffic.
import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runSessionMcp, testHost, until } from '../../../hostlet/tests/helpers.ts';
import type { Instance, InstanceContext } from '../../../hostlet/src/core/types.ts';

const pkg = realpathSync(new URL('..', import.meta.url));
const owner = { kind: 'member', id: 'owner' } as const;
type T = Awaited<ReturnType<typeof testHost>>;

// A no-network fixture client: a turn carrying `!fail` fails once, everything else answers OK. `options` is
// overridden because echo's would look outward; append is refused. Its local login has two pools: A (fixture-x,
// and any member without a model) is used up, B (fixture-y) is free. A credential's own account is free.
let failuresLeft = 1;
const fixtureQuota = async (ctx?: { key?: unknown }) => ctx?.key ? [] : [
  { label: 'A', usedPercent: 100, models: ['fixture-x'] },
  { label: 'B', usedPercent: 10, models: ['fixture-y'] },
];
const fixtureOpen = (ctx: InstanceContext): Instance => ({
  async start() { return 'session-' + Math.random().toString(36).slice(2); },
  send(input) {
    const fail = failuresLeft > 0 && input.text.includes('!fail');
    if (fail) failuresLeft -= 1;
    const pace = input.text.includes('!slow') ? 800 : 10;
    setTimeout(() => {
      if (!fail) ctx.emit({ type: 'text', turn: input.turnId, delta: 'OK' });
      ctx.emit({
        type: 'turn_end', turn: input.turnId, outcome: fail ? 'failed' : 'completed',
        ...(fail ? { error: 'fixture call failed' } : {}),
      });
    }, pace);
  },
  async interrupt() {},
  answer() {},
  async stop() {},
});

async function installed() {
  failuresLeft = 1;
  const t = await testHost();
  const entry = t.host.runtime.get('entry');
  const echo = t.instances.adapters().find((one) => one.name === 'echo')!.adapter;
  t.registerAdapter('fixture', {
    ...echo,
    title: 'Fixture client',
    protocols: ['openai'],
    append: false,
    options: async () => [{ key: 'model', kind: 'string', label: 'Model', options: [{ value: 'fixture-x', label: 'Fixture X' }] }],
    open: fixtureOpen,
    quota: fixtureQuota,
  } as never);
  await entry.invoke('host.plugin_install', { source: { kind: 'local-directory', path: pkg } });
  const plugins = await entry.invoke('host.plugins', {}) as { name: string; state: string }[];
  assert.equal(plugins.find((one) => one.name === 'member-relay')?.state, 'started');
  return { t, entry };
}

type Entry = Awaited<ReturnType<typeof installed>>['entry'];
const setup = async (t: T, entry: Entry) => {
  const key = await entry.invoke('keys.save', { name: 'Fake key', protocol: 'openai', apiKey: 'fake-secret' }) as { id: string };
  const ann = t.members.save({ name: 'Ann', handle: 'annrelay', adapter: 'fixture' });
  const bob = t.members.save({ name: 'Bob', handle: 'bobrelay', adapter: 'fixture' });
  const topic = t.topics.create({ title: 'relay work' });
  return { key, ann, bob, topic };
};
type Piece = { ann: { id: string }; topic: { id: string } };

const bundle = (memberId: string, keyId: string, actions: object[], enabled = true, dryRun = false) => ({
  policies: [{
    id: 'p1', enabled, dryRun,
    when: { path: 'issue.quotaFull', equals: true },
    actions,
    guard: { memberIds: [memberId], maxAttemptsPerReply: 2, cooldownSeconds: 1 },
  }],
  grants: keyId ? [{ memberId, keyId, workload: '该成员在全部主题的所有工作', providerPermitted: true }] : [],
});

const sendFailing = async (t: T, piece: Piece, watchHealth = true) => {
  t.a2a.send({ topicId: piece.topic.id, from: owner, content: '!fail do the work', targets: [piece.ann.id] });
  await until(() => t.a2a.turns(piece.topic.id, { memberId: piece.ann.id })[0]?.status === 'failed', 'fixture failure');
  // Automatic policies consume the failure within milliseconds; only manual scenarios wait for the card.
  if (watchHealth)
    await until(() => t.host.runtime.get('memberHealth').status(piece.ann.id, 'owner').failures.length > 0, 'failure on the health card');
  return t.a2a.turns(piece.topic.id, { memberId: piece.ann.id })[0]!;
};
const settled = async (t: T, piece: Piece, memberId: string) => {
  await until(() => t.host.runtime.get('memberHealth').status(memberId, 'owner').state === 'ok'
    && t.a2a.turns(piece.topic.id, { memberId }).every((one) => one.status !== 'running'), 'member idle and healthy');
};

test('manual approved switch rotates the key, keeps the model, retries, never reverts', async (ctx) => {
  const { t, entry } = await installed();
  ctx.after(() => t.close());
  const { key, ann, topic } = await setup(t, entry);
  t.members.save({ id: ann.id, options: { model: 'fixture-x' } });
  const piece = { ann, topic };
  const turn = await sendFailing(t, piece);
  await entry.invoke('relay.policy_save', { ...bundle(ann.id, key.id, [{ kind: 'notify' }], false) });
  const found = await entry.invoke('relay.candidates', { memberId: ann.id, topicId: topic.id, replyId: turn.replyId, turnId: turn.id }) as { credentials: { keyId: string }[] };
  assert.deepEqual(found.credentials.map((one) => one.keyId), [key.id]);

  const result = await entry.invoke('relay.switch_credential', {
    memberId: ann.id, topicId: topic.id, replyId: turn.replyId, turnId: turn.id, keyId: key.id, retry: true,
  }) as { keyId: string; outcome: string };
  assert.equal(result.keyId, key.id);
  assert.match(result.outcome, /重试/);
  const after = t.members.get(ann.id)!;
  assert.equal(after.key, key.id, 'the key rotates globally through members.save');
  assert.equal(after.options?.model, 'fixture-x', 'a compatible model survives the switch');
  await until(() => t.a2a.turns(topic.id, { memberId: ann.id }).some((one) => one.status === 'completed'), 'retry completes');
  assert.equal(t.members.get(ann.id)!.key, key.id, 'nothing switches back');
});

test('a switch with retry also retries the member\'s other pending failures from before it', async (ctx) => {
  const { t, entry } = await installed();
  ctx.after(() => t.close());
  const { key, ann, topic } = await setup(t, entry);
  const other = t.topics.create({ title: 'another topic' });
  failuresLeft = 2;
  const turn = await sendFailing(t, { ann, topic });
  await sendFailing(t, { ann, topic: other });
  assert.equal(t.host.runtime.get('memberHealth').status(ann.id, 'owner').failures.length, 2, 'one used-up pool, two topics');
  await entry.invoke('relay.policy_save', { ...bundle(ann.id, key.id, [{ kind: 'notify' }], false) });
  const result = await entry.invoke('relay.switch_credential', {
    memberId: ann.id, topicId: topic.id, replyId: turn.replyId, turnId: turn.id, keyId: key.id, retry: true,
  }) as { outcome: string };
  assert.match(result.outcome, /另重试 1 条/);
  for (const one of [topic, other])
    await until(() => t.a2a.turns(one.id, { memberId: ann.id }).some((item) => item.status === 'completed'), 'retry completes in ' + one.title);
  await until(() => t.host.runtime.get('memberHealth').status(ann.id, 'owner').failures.length === 0, 'no failure left behind');
});

test('a switch clears a model the new credential cannot confirm instead of keeping it', async (ctx) => {
  const { t, entry } = await installed();
  ctx.after(() => t.close());
  const { key, ann, topic } = await setup(t, entry);
  t.members.save({ id: ann.id, options: { model: 'incompatible-model', effort: 'high' } });
  const turn = await sendFailing(t, { ann, topic });
  await entry.invoke('relay.policy_save', { ...bundle(ann.id, key.id, [{ kind: 'notify' }], false) });
  await entry.invoke('relay.switch_credential', { memberId: ann.id, topicId: topic.id, replyId: turn.replyId, turnId: turn.id, keyId: key.id });
  const after = t.members.get(ann.id)!;
  assert.equal(after.key, key.id);
  assert.equal(after.options?.model, undefined, 'members.save merges options: the unconfirmed model is cleared with null');
  assert.equal(after.options?.effort, 'high', 'sibling options survive the switch');
});

test('a member call goes to an approval card and runs only after the owner approves', async (ctx) => {
  const { t, entry } = await installed();
  ctx.after(() => t.close());
  const { key, ann, topic } = await setup(t, entry);
  const piece = { ann, topic };
  const turn = await sendFailing(t, piece);
  await entry.invoke('relay.policy_save', { ...bundle(ann.id, key.id, [{ kind: 'notify' }], false) });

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

  const asked = await hostInvoke('relay.switch_credential', { memberId: ann.id, topicId: topic.id, replyId: turn.replyId, turnId: turn.id, keyId: key.id });
  const cards = t.host.runtime.get('cards');
  const card = cards.pending({ topicId: topic.id }).find((one) => asked.text.includes(one.id));
  assert.ok(card, 'an approval card is sent: ' + asked.text);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.notEqual(t.members.get(ann.id)!.key, key.id, 'nothing runs before approval');
  const rev = (cards.get(card!.id)!.parts[0] as { rev: number }).rev;
  const answered = await fetch(`${t.host.url}/api/cards/${card!.id}/answer`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: t.host.url }, body: JSON.stringify({ rev, approved: true }),
  });
  assert.equal(answered.status, 200, await answered.text());
  await until(() => t.members.get(ann.id)!.key === key.id, 'approved switch to execute');
});

test('a stale approval card cannot execute after the member configuration changed', async (ctx) => {
  const { t, entry } = await installed();
  ctx.after(() => t.close());
  const { key, ann, topic } = await setup(t, entry);
  const piece = { ann, topic };
  const turn = await sendFailing(t, piece);
  await entry.invoke('relay.policy_save', { ...bundle(ann.id, key.id, [{ kind: 'notify' }], false) });
  const servers = await runSessionMcp(t.host.runtime, { topicId: topic.id, member: ann });
  const { url, headers } = servers.find((one) => one.name === 'hostlet')!;
  const res = await fetch(url!, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'host_invoke', arguments: { name: 'relay.switch_credential', args: { memberId: ann.id, topicId: topic.id, replyId: turn.replyId, turnId: turn.id, keyId: key.id }, why: 'test' } } }),
  });
  const { result } = await res.json() as { result: { content: { text: string }[] } };
  const cards = t.host.runtime.get('cards');
  const card = cards.pending({ topicId: topic.id }).find((one) => result.content[0]!.text.includes(one.id));
  assert.ok(card, result.content[0]!.text);
  // The member is reconfigured while the card waits: the frozen snapshot no longer matches.
  t.members.save({ id: ann.id, options: { model: 'fixture-x' } });
  const rev = (cards.get(card!.id)!.parts[0] as { rev: number }).rev;
  await fetch(`${t.host.url}/api/cards/${card!.id}/answer`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: t.host.url }, body: JSON.stringify({ rev, approved: true }),
  });
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.notEqual(t.members.get(ann.id)!.key, key.id, 'a stale card never rotates the key');
});

test('automatic policy: switch then handoff fallthrough lands on the only healthy member exactly once', async (ctx) => {
  const { t, entry } = await installed();
  ctx.after(() => t.close());
  const { ann, bob, topic } = await setup(t, entry);
  // Bob runs on the free pool of the same login: Ann's used-up pool does not rule him out.
  t.members.save({ id: bob.id, options: { model: 'fixture-y' } });
  // No grants at all: the switch action has nothing authorized and must fall through to handoff.
  await entry.invoke('relay.policy_save', {
    policies: [{
      id: 'p1', enabled: true, dryRun: false,
      when: { path: 'issue.quotaFull', equals: true },
      actions: [{ kind: 'switch_credential' }, { kind: 'handoff' }],
      guard: { memberIds: [ann.id], maxAttemptsPerReply: 2, cooldownSeconds: 1 },
    }],
    grants: [],
  });
  // Bob already works in the topic, so he is the only eligible receiver.
  t.a2a.send({ topicId: topic.id, from: owner, content: 'warmup', targets: [bob.id] });
  await until(() => t.a2a.turns(topic.id, { memberId: bob.id })[0]?.status === 'completed', 'bob settles');
  const piece = { ann, topic };
  const turn = await sendFailing(t, piece, false);
  await until(() => t.a2a.turns(topic.id, { memberId: bob.id }).length >= 2, 'the handoff reaches bob');
  await until(() => t.a2a.turns(topic.id, { memberId: bob.id }).every((one) => one.status === 'completed'), 'bob completes');
  await new Promise((resolve) => setTimeout(resolve, 300));
  const bobs = t.a2a.turns(topic.id, { memberId: bob.id });
  assert.equal(bobs.length, 2, 'warmup plus exactly one handed-off turn, no duplicate');
  assert.equal(t.members.get(ann.id)!.key, undefined, 'ann never had a key and stays exactly as configured');
  const health = t.host.runtime.get('memberHealth').status(ann.id, 'owner');
  assert.equal(health.failures.some((one) => one.replyId === turn.replyId), false, 'the failure is consumed by the handoff');

  // Records survive a plugin reload and the consumed failure never triggers again.
  const before = (await entry.invoke('relay.runs', {}) as { runs: unknown[] }).runs.length;
  assert.ok(before >= 2, 'switch failure and handoff are both recorded');
  await entry.invoke('host.plugin_reload', { name: 'member-relay' });
  const after = (await entry.invoke('relay.runs', {}) as { runs: { kind: string }[] }).runs;
  assert.equal(after.length, before, 'runs.json persists across reload');
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(t.a2a.turns(topic.id, { memberId: bob.id }).length, 2, 'no mutation on duplicate refresh');
});

test('dryRun records suggestions without mutating; disabled policy stays inert', async (ctx) => {
  const { t, entry } = await installed();
  ctx.after(() => t.close());
  const { key, ann, topic } = await setup(t, entry);
  await entry.invoke('relay.policy_save', { ...bundle(ann.id, key.id, [{ kind: 'switch_credential' }, { kind: 'handoff' }], true, true) });
  await sendFailing(t, { ann, topic }, false);
  await new Promise((resolve) => setTimeout(resolve, 400));
  const dry = (await readRuns(entry)).filter((one) => one.kind === 'dryrun');
  assert.deepEqual(dry.map((one) => one.action), ['switch_credential', 'handoff'], 'both actions are previewed in order');
  assert.equal(dry[0]!.target, key.id, 'the switch preview names the granted credential');
  assert.notEqual(t.members.get(ann.id)!.key, key.id, 'dryRun never rotates');

  failuresLeft = 1;
  const ann2 = t.members.save({ name: 'Ann2', handle: 'ann2relay', adapter: 'fixture' });
  const topic2 = t.topics.create({ title: 'disabled policy' });
  const key2 = await entry.invoke('keys.save', { name: 'Fake key 2', protocol: 'openai', apiKey: 'fake-secret-2' }) as { id: string };
  await entry.invoke('relay.policy_save', { ...bundle(ann2.id, key2.id, [{ kind: 'switch_credential' }], false) });
  await sendFailing(t, { ann: ann2, topic: topic2 }, false);
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.notEqual(t.members.get(ann2.id)!.key, key2.id, 'a disabled policy stays inert');
});
test('a failure while the member\'s own pool is free is left for people, whatever another pool shows', async (ctx) => {
  const { t, entry } = await installed();
  ctx.after(() => t.close());
  const { key, ann, topic } = await setup(t, entry);
  t.members.save({ id: ann.id, options: { model: 'fixture-y' } });
  await entry.invoke('relay.policy_save', { ...bundle(ann.id, key.id, [{ kind: 'switch_credential' }, { kind: 'handoff' }], true, true) });
  const turn = await sendFailing(t, { ann, topic });
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.deepEqual((await readRuns(entry)).filter((one) => one.kind === 'dryrun'), [], 'pool A being full does not match quotaFull');
  const health = t.host.runtime.get('memberHealth').status(ann.id, 'owner');
  assert.ok(health.failures.some((one) => one.replyId === turn.replyId), 'the failure stays for the owner');
});
test('no quota reading is unknown: a policy on quotaFull == false does not fire', async (ctx) => {
  const { t, entry } = await installed();
  ctx.after(() => t.close());
  const { key, ann, topic } = await setup(t, entry);
  // On its credential the fixture reports no windows at all.
  t.members.save({ id: ann.id, key: key.id });
  await entry.invoke('relay.policy_save', {
    policies: [{
      id: 'p1', enabled: true, dryRun: true, when: { path: 'issue.quotaFull', equals: false },
      actions: [{ kind: 'handoff' }], guard: { memberIds: [ann.id], maxAttemptsPerReply: 2, cooldownSeconds: 1 },
    }],
    grants: [],
  });
  await sendFailing(t, { ann, topic });
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.deepEqual((await readRuns(entry)).filter((one) => one.kind === 'dryrun'), [], 'null is neither full nor free');
});

const readRuns = async (entry: Entry) =>
  ((await entry.invoke('relay.runs', {})) as { runs: { kind: string; action?: string; target?: string; outcome?: string; dryRun?: boolean }[] }).runs;

test('a policy outside the guard scope never fires', async (ctx) => {
  const { t, entry } = await installed();
  ctx.after(() => t.close());
  const { key, ann, topic } = await setup(t, entry);
  await entry.invoke('relay.policy_save', { ...bundle('someone-else', key.id, [{ kind: 'switch_credential' }]) });
  await sendFailing(t, { ann, topic });
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.notEqual(t.members.get(ann.id)!.key, key.id, 'guard memberIds binds the policy');
});

test('a busy member is never switched mid-turn, and a consumed failure is no longer valid input', async (ctx) => {
  const { t, entry } = await installed();
  ctx.after(() => t.close());
  const { key, ann, topic } = await setup(t, entry);
  await entry.invoke('relay.policy_save', { ...bundle(ann.id, key.id, [{ kind: 'notify' }], false) });
  const piece = { ann, topic };
  const turn = await sendFailing(t, piece);
  // A slow turn in flight, in this same topic: the global switch must be refused rather than interrupt it.
  failuresLeft = 0;
  t.a2a.send({ topicId: topic.id, from: owner, content: '!slow more work', targets: [ann.id] });
  await until(() => t.a2a.live(topic.id).some((one) => one.memberId === ann.id), 'slow turn running');
  await assert.rejects(
    entry.invoke('relay.switch_credential', { memberId: ann.id, topicId: topic.id, replyId: turn.replyId, turnId: turn.id, keyId: key.id }),
    /打断/,
    'never switch a member mid-turn',
  );
  await until(() => !t.a2a.live(topic.id).length, 'slow turn settles');
  // Once the failure is consumed (here: retried away), the same reference is rejected everywhere.
  await entry.invoke('member_health.retry', { memberId: ann.id, attempts: [{ replyId: turn.replyId, turnId: turn.id }] });
  await until(() => t.host.runtime.get('memberHealth').status(ann.id, 'owner').failures.length === 0, 'failure consumed');
  await assert.rejects(
    entry.invoke('relay.candidates', { memberId: ann.id, topicId: topic.id, replyId: turn.replyId, turnId: turn.id }),
    /失败不存在或已处理/,
    'a consumed failure is no longer valid input',
  );
});

test('an archived topic\'s work view goes quiet instead of failing every sync', async (ctx) => {
  const { t, entry } = await installed();
  ctx.after(() => t.close());
  const { ann, topic } = await setup(t, entry);
  await entry.invoke('relay.work', { topicId: topic.id });
  t.topics.archive(topic.id);
  t.members.save({ id: ann.id, name: 'Ann renamed' });
  await new Promise((resolve) => setTimeout(resolve, 200));
  const log = readFileSync(join(t.home, 'logs', 'host.log'), 'utf8');
  assert.equal(log.includes('member-relay.work 同步失败'), false, 'the held scope syncs to an empty view');
  await assert.rejects(entry.invoke('relay.work', { topicId: topic.id }), /已归档/, 'the read itself still refuses an archived topic');
});

test('relay.work lists visible failures for one topic only', async (ctx) => {
  const { t, entry } = await installed();
  ctx.after(() => t.close());
  const { ann, topic } = await setup(t, entry);
  const turn = await sendFailing(t, { ann, topic });
  const work = await entry.invoke('relay.work', { topicId: topic.id }) as { members: { memberId: string; failures: { replyId: string }[] }[] };
  assert.deepEqual(work.members.map((one) => [one.memberId, one.failures[0]!.replyId]), [[ann.id, turn.replyId]]);
  const other = t.topics.create({ title: 'empty' });
  assert.deepEqual((await entry.invoke('relay.work', { topicId: other.id }) as { members: unknown[] }).members, []);
});

test('automatic policy: authorized switch plus retry completes on the same reply exactly once', async (ctx) => {
  const { t, entry } = await installed();
  ctx.after(() => t.close());
  const { key, ann, bob, topic } = await setup(t, entry);
  await entry.invoke('relay.policy_save', {
    ...bundle(ann.id, key.id, [{ kind: 'switch_credential', retry: true }, { kind: 'handoff' }], true),
  });
  t.a2a.send({ topicId: topic.id, from: owner, content: '!fail do the work', targets: [ann.id] });
  const history = () => t.a2a.turns(topic.id, { memberId: ann.id });
  await until(() => history().some((one) => one.status === 'failed'), 'original failed turn in history');
  const turn = history().find((one) => one.status === 'failed')!;
  await until(() => t.members.get(ann.id)!.key === key.id, 'policy rotates the credential');
  await until(() => t.a2a.turns(topic.id, { memberId: ann.id }).some((one) => one.status === 'completed' && one.replyId === turn.replyId), 'retry completes on the same reply');
  await new Promise((resolve) => setTimeout(resolve, 300));
  const retries = t.a2a.turns(topic.id, { memberId: ann.id }).filter((one) => one.replyId === turn.replyId && one.status === 'completed');
  assert.equal(retries.length, 1, 'exactly one successful retry on the same reply');
  assert.equal(t.a2a.turns(topic.id, { memberId: bob.id }).length, 0, 'the handoff never fires after a committed switch');
  const runs = (await readRuns(entry)).filter((one) => one.kind === 'switch_credential');
  assert.equal(runs.length, 1);
  assert.equal(runs[0]!.target, key.id);
  assert.match(runs[0]!.outcome ?? '', /重试/);
});

test('revoking the grant withdraws every credential candidate and blocks the switch', async (ctx) => {
  const { t, entry } = await installed();
  ctx.after(() => t.close());
  const { key, ann, topic } = await setup(t, entry);
  const piece = { ann, topic };
  const turn = await sendFailing(t, piece);
  await entry.invoke('relay.policy_save', { ...bundle(ann.id, key.id, [{ kind: 'notify' }], false) });
  const before = await entry.invoke('relay.candidates', { memberId: ann.id, topicId: topic.id, replyId: turn.replyId, turnId: turn.id }) as { credentials: unknown[] };
  assert.equal(before.credentials.length, 1);
  // Replacement is a whole new bundle: the old grant is gone, and with it every credential candidate.
  await entry.invoke('relay.policy_save', { policies: [], grants: [] });
  const after = await entry.invoke('relay.candidates', { memberId: ann.id, topicId: topic.id, replyId: turn.replyId, turnId: turn.id }) as { credentials: unknown[] };
  assert.equal(after.credentials.length, 0, 'revocation withdraws candidates at once');
  await assert.rejects(
    entry.invoke('relay.switch_credential', { memberId: ann.id, topicId: topic.id, replyId: turn.replyId, turnId: turn.id, keyId: key.id }),
    /没有可换的授权凭证|不在当前授权/,
    'no switch executes without a live grant',
  );
});

test('a doing plan moves by relay.handoff; the wrong topic is refused', async (ctx) => {
  const { t, entry } = await installed();
  ctx.after(() => t.close());
  const { ann, bob, topic } = await setup(t, entry);
  t.a2a.send({ topicId: topic.id, from: owner, content: 'warmup', targets: [bob.id] });
  await until(() => t.a2a.turns(topic.id, { memberId: bob.id })[0]?.status === 'completed', 'bob settles');
  const asked = t.a2a.send({ topicId: topic.id, from: owner, content: 'task for the plan', targets: [ann.id] });
  await until(() => t.a2a.turns(topic.id, { memberId: ann.id })[0]?.status === 'completed', 'ann settles');
  // The owner names who does it: with two members in the topic and no default, the plan has no one to go to otherwise.
  const noted = await entry.invoke('plans.note', {
    title: '在做的事', topic: topic.id, state: 'doing', message: asked.message.id,
    dispatch: { mode: 'existing', topic: topic.id, member: ann.id },
  }, {}) as { id: string };
  assert.equal((await entry.invoke('plans.get', { id: noted.id }, {}) as { assignee?: string }).assignee, ann.id);
  const wrong = t.topics.create({ title: 'wrong topic' });
  await assert.rejects(
    entry.invoke('relay.handoff', { memberId: ann.id, topicId: wrong.id, planId: noted.id, to: bob.id }),
    undefined,
    'a plan reference in the wrong topic is refused',
  );
  const result = await entry.invoke('relay.handoff', { memberId: ann.id, topicId: topic.id, planId: noted.id, to: bob.id }) as { handed: string[]; to: string };
  assert.deepEqual(result.handed, [noted.id]);
  const plan = await entry.invoke('plans.get', { id: noted.id }, {}) as { assignee?: string };
  assert.equal(plan.assignee, bob.id, 'the plan now belongs to Bob');
});

test('a private source the receiver cannot see excludes them from candidates', async (ctx) => {
  const { t, entry } = await installed();
  ctx.after(() => t.close());
  const { key, ann, bob, topic } = await setup(t, entry);
  t.a2a.send({ topicId: topic.id, from: owner, content: 'warmup', targets: [bob.id] });
  await until(() => t.a2a.turns(topic.id, { memberId: bob.id })[0]?.status === 'completed', 'bob settles');
  // The failing work is visible to the owner and Ann only: Bob never enters the handoff candidates.
  t.a2a.send({ topicId: topic.id, from: owner, content: '!fail secret work', targets: [ann.id], visibility: [owner.id, ann.id] });
  await until(() => t.a2a.turns(topic.id, { memberId: ann.id })[0]?.status === 'failed', 'private failure');
  const turn = t.a2a.turns(topic.id, { memberId: ann.id })[0]!;
  await entry.invoke('relay.policy_save', { ...bundle(ann.id, key.id, [{ kind: 'notify' }], false) });
  const found = await entry.invoke('relay.candidates', { memberId: ann.id, topicId: topic.id, replyId: turn.replyId, turnId: turn.id }) as { members: { memberId: string }[] };
  assert.equal(found.members.some((one) => one.memberId === bob.id), false, 'Bob cannot take work whose source he cannot see');
});

test('family ordering: same family first; explicit review excludes the author family and the unknown', async (ctx) => {
  const { t, entry } = await installed();
  ctx.after(() => t.close());
  const { key, ann, bob, topic } = await setup(t, entry);
  const carol = t.members.save({ name: 'Carol', handle: 'carolrelay', adapter: 'fixture' });
  // Real profile families: fixture-a is one family, fixture-b another. Bob shares Ann's, Carol does not.
  await entry.invoke('profiles.write', { model: 'fixture-a', baseVersion: 0, families: ['one'] }, {});
  await entry.invoke('profiles.write', { model: 'fixture-b', baseVersion: 0, families: ['two'] }, {});
  t.members.save({ id: ann.id, options: { model: 'fixture-a' } });
  t.members.save({ id: bob.id, options: { model: 'fixture-a' } });
  t.members.save({ id: carol.id, options: { model: 'fixture-b' } });
  for (const member of [bob, carol]) {
    t.a2a.send({ topicId: topic.id, from: owner, content: 'warmup', targets: [member.id] });
    await until(() => t.a2a.turns(topic.id, { memberId: member.id })[0]?.status === 'completed', member.name + ' settles');
  }
  const piece = { ann, topic };
  const turn = await sendFailing(t, piece);
  await entry.invoke('relay.policy_save', { ...bundle(ann.id, key.id, [{ kind: 'notify' }], false) });
  const args = { memberId: ann.id, topicId: topic.id, replyId: turn.replyId, turnId: turn.id };
  const found = await entry.invoke('relay.candidates', args) as { members: { memberId: string }[] };
  assert.equal(found.members[0]?.memberId, bob.id, 'same family ranks first regardless of id order');
  assert.ok(found.members.some((one) => one.memberId === carol.id), 'other families stay available for ordinary work');

  // An explicit review of Ann's own family: Bob overlaps and is excluded; Carol is not the author family.
  const review = await entry.invoke('relay.candidates', { ...args, review: true, authorId: ann.id }) as { members: { memberId: string }[] };
  assert.equal(review.members.some((one) => one.memberId === bob.id), false, 'never review with the author family');
  assert.equal(review.members.some((one) => one.memberId === ann.id), false, 'never the author');
  assert.ok(review.members.some((one) => one.memberId === carol.id), 'a different family can review');

  // Unknown author: no automatic picks at all.
  const unknown = await entry.invoke('relay.candidates', { ...args, review: true }) as { members: unknown[] };
  assert.equal(unknown.members.length, 0, 'unknown author fails closed');
});

test('the console fragment and the bundled skill are registered', async (ctx) => {
  const { t, entry } = await installed();
  ctx.after(() => t.close());
  const index = await (await fetch(`${t.host.url}/api/console/pdl`)).json() as { plugin: string; topicViews?: { id: string }[] }[];
  assert.deepEqual(index.find((row) => row.plugin === 'member-relay')?.topicViews?.map((view) => view.id), ['member-relay.work']);
  const { skills } = await entry.invoke('skills.list', {}) as { skills: { name: string }[] };
  assert.ok(skills.map((one) => one.name).includes('member-relay'), 'the bundled skill is registered');
});
