import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { LiveTurn, Member } from 'hostlet/sdk';
import { testDirectory } from '../../../hostlet/tests/helpers.ts';
import { fixtureHost, fixtureRepo } from './review-host.ts';
import { a2a, holding, realTool, withTool } from './worktree-host.ts';

const main = 'refs/heads/main', originMain = 'refs/remotes/origin/main';

/** main at `old`, and `next`: a commit on top of it that Bob has signed. */
async function gate(suite: TestContext) {
  const r = fixtureRepo();
  r.git('switch', '-q', '-c', 'candidate');
  const next = r.add('feature', 'reviewed\n');
  r.git('switch', '-q', 'main');
  const t = await fixtureHost(r.dir);
  suite.after(() => t.stop());
  await t.request(next);
  const card = t.latest();
  await t.approve(card);
  const update = { dir: r.dir, old: r.base, new: next };
  const as = (member?: Member) => member ? t.caller(member) : {};
  const check = (who?: Member) => t.entry.invoke('review.check', { dir: r.dir, branch: 'main', commit: next, old: r.base }, as(who)) as Promise<{ ok: boolean; kind?: string }>;
  const intent = () => t.entry.invoke('review.intent', update, as(t.bob)) as Promise<{ token: string; id: string }>;
  const phase = (name: string, extra: object = {}) => t.entry.invoke('review.updated', { ...update, phase: name, transaction: '41', ...extra }) as Promise<{ ok: boolean }>;
  const lock = join(r.dir, '.git', main + '.lock');
  /** Call it, and while it waits for Git see that the host answers, then change something. */
  const meanwhile = <T>(call: () => Promise<T>, change: () => unknown) => holding('git', 'merge-base --is-ancestor', async (ready, release) => {
    const pending = call();
    await ready();
    const started = performance.now();
    assert.equal((await fetch(t.host.url + '/api/plugins')).status, 200);
    assert.ok(performance.now() - started < 1000, 'the host answers while Git is asked');
    await change();
    release();
    return pending;
  });
  const ledger = () => JSON.parse(readFileSync(join(t.home, 'data/software-dev/reviews.json'), 'utf8')) as { prepared: unknown[]; intents: { id: string }[]; updates: unknown[] };
  return { ...t, r, next, reviewed: card, check, intent, phase, lock, meanwhile, ledger };
}

test('what changes while a check waits for Git decides it', { timeout: 120_000 }, async (suite) => {
  const t = await gate(suite);
  assert.equal((await t.check()).ok, true);
  // origin/main has the commit when asked, and no longer when answered: only the signature is left to allow it.
  t.r.git('update-ref', originMain, t.next);
  assert.equal((await t.check()).kind, 'remote');
  assert.equal((await t.meanwhile(() => t.check(), () => t.r.git('update-ref', originMain, t.r.base))).kind, 'review');
  // The topic drops the repository.
  await assert.rejects(t.meanwhile(() => t.check(t.ann), () => t.topics.update(t.topic.id, { refs: [] }, 'owner')), /仓库不在当前主题的引用目录范围内/);
  t.topics.update(t.topic.id, { refs: [{ path: t.r.dir }] }, 'owner');
  // The signature is withdrawn.
  assert.equal((await t.meanwhile(() => t.check(), () => t.entry.invoke('review.revoke', { card: t.reviewed, text: '撤销' }, t.caller(t.bob)))).ok, false);
  t.r.git('update-ref', originMain, t.next);
  assert.equal((await t.meanwhile(() => t.check(), () => t.r.git('update-ref', originMain, t.r.base))).ok, false, 'nothing left to allow it');
});

test('what changes while an intent waits for Git refuses it', { timeout: 120_000 }, async (suite) => {
  const t = await gate(suite);
  const other = t.r.git('commit-tree', t.r.git('rev-parse', 'main^{tree}'), '-p', t.r.base, '-m', 'elsewhere');
  await assert.rejects(t.meanwhile(t.intent, () => t.r.git('update-ref', main, other)), /主干已变化/);
  t.r.git('update-ref', main, t.r.base);
  const live = a2a(t).live;
  await assert.rejects(t.meanwhile(t.intent, () => {
    a2a(t).live = (topic) => live.call(t.a2a, topic).map((turn) => ({ ...turn, turnId: turn.turnId + '-next' }) as LiveTurn);
  }), /回合已结束/);
  a2a(t).live = live;
  // A main nobody can read is not the old commit.
  const loose = join(t.r.dir, '.git', main);
  try { await assert.rejects(t.meanwhile(t.intent, () => chmodSync(loose, 0)), /主干已变化/); } finally { chmodSync(loose, 0o600); }
  await assert.rejects(t.meanwhile(t.intent, () => t.entry.invoke('review.revoke', { card: t.reviewed, text: '撤销' }, t.caller(t.bob))), /没有有效的复核签名/);
  assert.deepEqual(t.ledger().intents, []);
});

test('only one update of main is prepared at a time, and never one whose transaction has ended', { timeout: 120_000 }, async (suite) => {
  const t = await gate(suite);
  // Git gave up waiting for the hook and reported it before the answer came.
  writeFileSync(t.lock, '');
  await assert.rejects(t.meanwhile(() => t.phase('prepared'), async () => {
    rmSync(t.lock);
    await t.phase('aborted');
  }), /事务已经结束/);
  assert.deepEqual(t.ledger().prepared, []);

  // Two at once: whichever is recorded first keeps the other out.
  writeFileSync(t.lock, '');
  const both = await t.meanwhile(() => Promise.allSettled([t.phase('prepared'), t.phase('prepared', { transaction: '42' })]), () => {});
  assert.deepEqual(both.map((one) => one.status).sort(), ['fulfilled', 'rejected']);
  assert.match(String((both.find((one) => one.status === 'rejected') as PromiseRejectedResult).reason), /正在确认/);
  assert.equal(t.ledger().prepared.length, 1);
  rmSync(t.lock);
  await t.phase('aborted');
  assert.deepEqual(t.ledger().prepared, []);

  // A credential that runs out while Git is asked.
  const { token } = await t.intent();
  writeFileSync(t.lock, '');
  const now = Date.now.bind(Date);
  let later: { mock: { restore(): void } } | undefined;
  await assert.rejects(t.meanwhile(() => t.phase('prepared', { token }), () => { later = suite.mock.method(Date, 'now', () => now() + 11 * 60_000); }), /合入凭据过期/);
  later!.mock.restore();
  assert.deepEqual([t.ledger().prepared, t.ledger().intents], [[], []]);
});

test('confirming, retrieving and revoking an update read files only', { timeout: 120_000 }, async (suite) => {
  const t = await gate(suite);
  const { token } = await t.intent();
  writeFileSync(t.lock, '');
  await t.phase('prepared', { token });
  rmSync(t.lock);
  const calls = join(realpathSync(testDirectory('calls-')), 'git');
  await withTool('git', 'echo "$*" >> "$CALLS"\nexec "$REAL" "$@"', { CALLS: calls, REAL: realTool('git') }, async () => {
    await assert.rejects(t.phase('committed'), /引用日志尚未确认/);
    // What Git writes when it moves main: the ref, and a line of its log.
    const log = join(t.r.dir, '.git/logs', main);
    const action = 'hostlet-review:' + t.ledger().intents[0]!.id;
    writeFileSync(join(t.r.dir, '.git', main), t.next + '\n');
    writeFileSync(log, readFileSync(log, 'utf8') + `${t.r.base} ${t.next} F <f@example.invalid> 0 +0000\t${action}: Fast-forward\n`);
    await t.phase('aborted');
    assert.equal(t.ledger().prepared.length, 1, 'an update that was seen is not dropped');
    assert.equal((await t.phase('committed')).ok, true);
    await t.entry.invoke('review.merged', { dir: t.r.dir, old: t.r.base, new: t.next }, t.caller(t.bob));
    await assert.rejects(t.entry.invoke('review.revoke', { card: t.reviewed, text: '撤销' }, t.caller(t.bob)), /只有已批准且尚未进入合入/);
    assert.equal((await t.entry.invoke('review.check', { dir: t.r.dir, branch: 'main', commit: t.next }, t.caller(t.ann)) as { ok: boolean }).ok, true);
  });
  assert.equal(existsSync(calls), false, existsSync(calls) ? readFileSync(calls, 'utf8') : '');
});
