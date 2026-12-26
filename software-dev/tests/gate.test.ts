import assert from 'node:assert/strict';
import { chmodSync, existsSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { LiveTurn, Member } from 'hostlet/sdk';
import { testDirectory, until } from '../../../hostlet/tests/helpers.ts';
import { fixtureHost, fixtureRepo } from './review-host.ts';
import { a2a, holding, realTool, withTool } from './worktree-host.ts';

const main = 'refs/heads/main', originMain = 'refs/remotes/origin/main';

/** Call it, and while Git is held at `query` see that the host answers, then change something. */
const whileAsking = <T>(url: string, query: string, call: () => Promise<T>, change: () => unknown) => holding('git', query, async (ready, release) => {
  const pending = call();
  await ready();
  const started = performance.now();
  assert.equal((await fetch(url + '/api/plugins')).status, 200);
  assert.ok(performance.now() - started < 1000, 'the host answers while Git is asked');
  await change();
  release();
  return pending;
});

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
  const meanwhile = <T>(call: () => Promise<T>, change: () => unknown) => whileAsking(t.host.url, 'merge-base --is-ancestor', call, change);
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

/** main, a branch `candidate` one commit ahead of it, and a host that has been asked nothing yet. */
async function unasked(suite: TestContext) {
  const r = fixtureRepo();
  r.git('switch', '-q', '-c', 'candidate');
  const commit = r.add('feature', 'reviewed\n');
  r.git('switch', '-q', 'main');
  const t = await fixtureHost(r.dir);
  suite.after(() => t.stop());
  const waiting = () => t.cards.pending({ topicId: t.topic.id }).length;
  const args = (id: string) => (t.card(id).data!.steps as { args: Record<string, unknown> }[])[0]!.args;
  const answer = (id: string) => t.entry.invoke('cards.answer', { id, rev: t.card(id).rev, approved: true,
    text: '独立复核', values: { tests: 'passed', highlight: '范围明确' } }, t.caller(t.bob));
  const ended = async (id: string) => { await until(() => !!t.card(id).outcome, 'the approved request to end'); return t.card(id).outcome!; };
  return { ...t, r, commit, waiting, args, answer, ended };
}

test('a review names its commits in full, and Git is asked once for them and once more when it is approved', { timeout: 120_000 }, async (suite) => {
  const t = await unasked(suite);
  const calls = join(realpathSync(testDirectory('calls-')), 'git');
  /** What Git has been asked since the last time. */
  const asked = () => {
    const lines = existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [];
    rmSync(calls, { force: true });
    return lines.map((line) => line.replace(`-C ${t.r.dir} `, ''));
  };
  const of = (name: string) => `rev-parse --verify --end-of-options ${name}^{commit}`;
  await withTool('git', 'echo "$*" >> "$CALLS"\nexec "$REAL" "$@"', { CALLS: calls, REAL: realTool('git') }, async () => {
    const short = t.r.base.slice(0, 12);
    await t.request('candidate', { fixes: { commit: short, stage: '实现', missed: true } });
    const card = t.latest();
    assert.deepEqual(asked(), ['check-ref-format refs/heads/main', of('candidate'), of(short), `merge-base --is-ancestor ${t.r.base} ${main}`]);
    assert.equal(t.args(card).commit, t.commit);
    assert.equal((t.args(card).fixes as { commit: string }).commit, t.r.base);
    // The signature checks the request again, and the approval replays it: neither asks what the names mean.
    t.r.git('branch', '-f', 'candidate', t.r.base);
    asked();
    await t.answer(card);
    assert.equal((await t.ended(card)).ok, true, t.card(card).outcome?.text);
    assert.deepEqual(asked(), [of(t.commit)]);
    assert.equal((await t.check(t.commit)).ok, true);
  });
  // What is replayed is never a name.
  assert.throws(() => t.entry.prepare('review.request', { dir: t.r.dir, branch: 'main', commit: 'candidate', plan: t.plan.id, reviewer: t.bob.id },
    t.caller(t.ann), { resolved: true }), /完整提交号/);
});

test('a request is refused by what changes while Git is asked, and leaves no card', { timeout: 120_000 }, async (suite) => {
  const t = await unasked(suite);
  const before = t.waiting();
  const meanwhile = (call: () => Promise<unknown>, change: () => unknown) => whileAsking(t.host.url, 'rev-parse --verify', call, change);
  await assert.rejects(meanwhile(() => t.request('candidate'), () => t.topics.update(t.topic.id, { refs: [] }, 'owner')), /仓库不在当前主题的引用目录范围内/);
  // The folder it named comes to be another repository.
  const other = fixtureRepo();
  t.topics.update(t.topic.id, { refs: [{ path: t.r.dir }, { path: other.dir }] }, 'owner');
  const link = join(t.r.root, 'link');
  symlinkSync(t.r.dir, link);
  await assert.rejects(meanwhile(() => t.request('candidate', { dir: link }), () => {
    symlinkSync(other.dir, link + '.next');
    renameSync(link + '.next', link);
  }), /仓库在核对期间变了/);
  await assert.rejects(t.request('nowhere'), /无法把 nowhere 解析成完整的 Git 提交号/);
  await assert.rejects(t.request('candidate', { branch: 'a..b' }), /目标分支名无效/);
  await assert.rejects(t.request('candidate', { fixes: { commit: t.commit, stage: '实现', missed: true } }), /fixes.commit 必须已合入目标分支/);
  assert.equal(t.waiting(), before);
  // Asked twice at once: one card.
  const both = await meanwhile(() => Promise.all([t.request('candidate'), t.request(t.commit)]), () => {}) as string[];
  assert.equal(t.waiting(), before + 1, both.join('\n'));
});

test('a signature does not settle a review of a repository the topic has dropped', { timeout: 120_000 }, async (suite) => {
  const t = await unasked(suite);
  await t.request(t.commit);
  const card = t.latest();
  t.topics.update(t.topic.id, { refs: [] }, 'owner');
  await t.answer(card);
  assert.match(t.card(card).quorum!.blocked!, /仓库不在当前主题的引用目录范围内/);
  assert.deepEqual([t.card(card).state, t.card(card).outcome], ['pending', undefined]);
  t.topics.update(t.topic.id, { refs: [{ path: t.r.dir }] }, 'owner');
  assert.equal((await t.check(t.commit)).ok, false);
});

test('a commit whose approval is being confirmed is not asked about again', { timeout: 120_000 }, async (suite) => {
  const t = await unasked(suite);
  await t.request(t.commit);
  const card = t.latest();
  const others = t.waiting() - 1;
  await whileAsking(t.host.url, 'rev-parse --verify', () => t.answer(card), async () => {
    assert.deepEqual([t.card(card).state, t.card(card).outcome], ['answered', undefined]);
    await assert.rejects(t.request(t.commit), /正在确认/);
    await assert.rejects(t.request(t.commit, { reviewer: '@eve' }), /正在确认/);
  });
  assert.equal((await t.ended(card)).ok, true, t.card(card).outcome?.text);
  assert.equal(t.waiting(), others, 'no second card');
  await assert.rejects(t.request(t.commit), /已通过复核/);
});

test('an approved review whose commit is gone fails, and allows nothing', { timeout: 120_000 }, async (suite) => {
  const t = await unasked(suite);
  await t.request(t.commit);
  const card = t.latest();
  const object = join(t.r.dir, '.git/objects', t.commit.slice(0, 2), t.commit.slice(2));
  await whileAsking(t.host.url, 'rev-parse --verify', () => t.answer(card), () => {
    assert.equal(t.card(card).outcome, undefined, 'not reported before Git answers');
    renameSync(object, object + '.gone');
  });
  const outcome = await t.ended(card);
  assert.equal(outcome.ok, false);
  assert.match(outcome.text!, /候选提交已经不在仓库里/);
  renameSync(object + '.gone', object);
  assert.equal((await t.check(t.commit)).ok, false, 'the commit coming back does not revive the approval');
  await t.request(t.commit, { supersedes: card });
  await t.approve(t.latest());
  assert.equal((await t.check(t.commit)).ok, true);
});

test('nothing the host loads can wait for a process', () => {
  const root = join(import.meta.dirname, '..');
  const files = ['index.ts', ...readdirSync(join(root, 'src'), { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.ts')).map((name) => join('src', name))];
  assert.ok(files.length > 5, files.join(' '));
  for (const name of files) assert.doesNotMatch(readFileSync(join(root, name), 'utf8'), /\b(spawnSync|execSync|execFileSync)\b/, name);
});
