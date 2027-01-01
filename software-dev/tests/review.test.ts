import assert from 'node:assert/strict';
import { test } from 'node:test';
import { until } from '../../../hostlet/tests/helpers.ts';
import { fixtureHost, fixtureRepo } from './review-host.ts';

test('a failed approval stays ineligible and only an identical resubmission can link it and earn a fresh signature', async (suite) => {
  const r = fixtureRepo();
  r.git('switch', '-c', 'candidate');
  const commit = r.add('feature', 'reviewed\n');
  r.git('switch', 'main');
  const t = await fixtureHost(r.dir);
  suite.after(() => t.stop());
  const op = t.entry.ops().ops.find((one) => one.name === 'review.request')!;
  const run = op.run.bind(op);
  await t.request(commit);
  const failed = t.latest();
  const retry = { supersedes: failed };
  await assert.rejects(t.request(commit, retry), /supersedes/);
  // Sign normally. Only the explicit replay source is wrong, despite a genuine quorum credential.
  const conflict = suite.mock.method(op, 'run', (args, caller) => run(args, { ...caller, approvalCard: 'another-card' }));
  await t.entry.invoke('cards.answer', { id: failed, rev: t.card(failed).rev, approved: true,
    text: '独立复核', values: { tests: 'passed' } }, t.caller(t.bob));
  await until(() => !!t.card(failed).outcome, 'failed replay');
  conflict.mock.restore();
  const original = structuredClone(t.card(failed));
  assert.equal(original.answer?.via, 'quorum');
  assert.equal(original.outcome?.ok, false);
  assert.match(original.outcome!.text!, /原审批卡/);
  const history = async () => (await t.entry.invoke('review.list', {}) as {
    items: { card: string; status: string; outcome?: { ok: boolean }; supersedes?: string }[];
  }).items;
  const [first] = await history();
  assert.equal(first!.status, 'approved');
  assert.equal(first!.outcome?.ok, false);
  // A missing report or an interrupted operation is not a confirmed failure.
  for (const outcome of [undefined, { ok: false, unconfirmed: true }]) {
    const get = t.cards.get.bind(t.cards);
    const incomplete = suite.mock.method(t.cards, 'get', (id) => id === failed
      ? { ...get(id)!, parts: [{ ...original, outcome }] } : get(id));
    await assert.rejects(t.request(commit, retry), /supersedes/);
    incomplete.mock.restore();
  }
  assert.equal((await t.check(commit)).ok, false);
  await assert.rejects(t.entry.invoke('review.revoke', { card: failed, text: '失败' }, t.caller(t.bob)), /只有已批准/);
  await assert.rejects(t.request(r.base, retry), /supersedes/);
  await assert.rejects(t.request(commit, { ...retry, branch: 'other' }), /supersedes/);
  await assert.rejects(t.request(commit, { ...retry, plan: (await t.note('另一项')).id }), /supersedes/);
  await assert.rejects(t.request(commit, { ...retry, reviewer: '@eve' }), /supersedes/);
  await assert.rejects(t.entry.say('review.request', { dir: r.dir, branch: 'main', commit, plan: t.plan.id,
    reviewer: '@bob', ...retry }, t.caller(t.eve)), /supersedes/);
  await t.request(commit, retry);
  const fresh = t.latest();
  assert.notEqual(fresh, failed);
  assert.equal((await t.check(commit)).ok, false);
  assert.equal(t.card(fresh).signs?.length ?? 0, 0);
  // A host without approvalCard still identifies THIS quorum in approved.
  const legacy = suite.mock.method(op, 'run', (args, { approvalCard, ...caller }) => run(args, caller));
  await t.approve(fresh);
  legacy.mock.restore();
  assert.deepEqual(t.card(failed), original);
  assert.deepEqual((await history())[0], first);
  assert.equal((await history())[1]!.supersedes, failed);
  assert.equal((await t.check(commit)).card, fresh);
  await assert.rejects(t.request(commit, { supersedes: fresh }), /supersedes/);
  await t.entry.invoke('review.revoke', { card: fresh, text: '合入前撤销' }, t.caller(t.bob));
  assert.equal((await t.check(commit)).ok, false, 'no fallback to the failed card');
});

test('owner identity alone does not identify the original approval', async (suite) => {
  const r = fixtureRepo();
  const t = await fixtureHost(r.dir);
  suite.after(() => t.stop());
  const op = t.entry.ops().ops.find((one) => one.name === 'review.request')!;
  const run = op.run.bind(op);
  await t.request(r.base);
  const id = t.latest();
  suite.mock.method(op, 'run', (args, { approvalCard, ...caller }) => run(args, caller));
  await t.entry.invoke('cards.answer', { id, rev: t.card(id).rev, approved: true });
  await until(() => !!t.card(id).outcome, 'owner replay without a source');
  assert.equal(t.card(id).answer?.via, 'owner');
  assert.equal(t.card(id).outcome?.ok, false);
  assert.match(t.card(id).outcome!.text!, /原审批卡/);
  assert.equal((await t.check(r.base)).ok, false);
});

test('review keeps refusals, withdrawals, owner approvals and revocations on the same paged history', async (suite) => {
  const r = fixtureRepo();
  r.git('switch', '-c', 'candidate');
  const first = r.add('a', 'first'), second = r.add('b', 'second'), third = r.add('c', 'third'), fourth = r.add('d', 'fourth');
  const t = await fixtureHost(r.dir);
  suite.after(() => t.stop());
  await t.request(first);
  const refused = t.latest();
  await t.approve(refused, false, false);
  assert.equal((await t.check(first)).ok, false);
  await assert.rejects(t.request(first), /已被打回/);
  const other = await t.note('另一个计划');
  await assert.rejects(t.request(second, { supersedes: refused, plan: other.id }), /同范围同规划/);
  await t.request(second, { supersedes: refused, fixes: { commit: r.base, stage: '实现', missed: true } });
  const withdrawn = t.latest();
  await t.entry.invoke('cards.withdraw', { id: withdrawn }, t.caller(t.ann));
  await t.request(third);
  const approved = t.latest();
  await t.approve(approved, true);
  assert.equal((await t.check(third)).card, approved);
  await assert.rejects(t.entry.invoke('review.revoke', { card: approved, text: '原因' }, t.caller(t.bob)), /只有签名人或机主/);
  await t.entry.invoke('review.revoke', { card: approved, text: '状态已变' });
  assert.equal((await t.check(third)).ok, false);
  await t.request(fourth);
  const expired = t.latest();
  const now = suite.mock.method(Date, 'now', () => t.card(expired).expiresAt! + 1);
  try {
    assert.throws(() => t.cards.answer(expired, 'owner', { rev: t.card(expired).rev, approved: true }), /过期/);
  } finally {
    now.mock.restore();
  }
  const firstPage = await t.entry.invoke('review.list', { limit: 2 }) as {
    items: { card: string; status: string; source: { message: string } }[]; next: string | null;
  };
  assert.deepEqual(t.host.runtime.get('review').list({ limit: 2 }).items.map((row) => row.card), firstPage.items.map((row) => row.card));
  assert.deepEqual(firstPage.items.map((row) => [row.card, row.status]), [[refused, 'rejected'], [withdrawn, 'withdrawn']]);
  assert.equal(firstPage.items[0]!.source.message, 'chat-' + t.topic.id + '/' + t.source.id);
  const last = await t.entry.invoke('review.list', { after: firstPage.next }) as typeof firstPage;
  assert.deepEqual(last.items.map((row) => [row.card, row.status]), [[approved, 'revoked'], [expired, 'expired']]);
  assert.equal(last.next, null);
});

test('review.list resolves configured and recent models mid-turn, catches post-turn reroutes, and allows distinct members when families are unknown', async (suite) => {
  const r = fixtureRepo();
  r.git('switch', '-c', 'candidate');
  const first = r.add('m1', 'first\n');
  const second = r.add('m2', 'second\n');
  const t = await fixtureHost(r.dir);
  suite.after(() => t.stop());

  const models = t.host.runtime.get('models');
  const reportedByTurn: Record<string, string | null> = {};
  const lastByMember: Record<string, string | null> = {};
  Object.assign(models, {
    turnModel: (turnId: string) => reportedByTurn[turnId] ?? null,
    memberModel: (id: string) => (lastByMember[id] ? { model: lastByMember[id]!, turnId: 'prev', at: Date.now() } : null),
  });

  // 1. Mid-turn (turnModel is null): Ann uses configured model (claude-x -> anthropic), Bob uses latest reported (gpt-x -> openai).
  t.members.save({ ...t.ann, options: { model: 'claude-x' } });
  lastByMember[t.bob.id] = 'gpt-x';
  await t.request(first);
  const card1 = t.latest();
  await t.approve(card1);
  assert.equal((await t.check(first)).ok, true, 'review.list passes via configured + recent model fallback');

  // 2. If Bob's signing turn later reports a rerouted same-family model, review.list catches it.
  const bobSignTurn = t.card(card1).answer!.signs![0]!.turnId!;
  reportedByTurn[bobSignTurn] = 'claude-y';
  assert.equal((await t.check(first)).ok, false, 'reported reroute to same family invalidates review.list');
  delete reportedByTurn[bobSignTurn];
  assert.equal((await t.check(first)).ok, true);

  // 3. When a participant has an untagged model (families []), distinct reviewer still passes review.list.
  t.members.save({ ...t.ann, options: { model: 'brand-new-untagged' } });
  delete lastByMember[t.bob.id];
  await t.request(second);
  const card2 = t.latest();
  await t.approve(card2);
  assert.equal((await t.check(second)).ok, true, 'unknown family downgrades to distinct-member approval in review.list');
});
