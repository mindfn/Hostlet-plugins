import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { testDirectory, until } from '../../../hostlet/tests/helpers.ts';
import { fixtureHost, fixtureRepo } from './review-host.ts';
import { holding, realTool, withTool } from './worktree-host.ts';

const main = 'refs/heads/main';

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
    assert.deepEqual(asked(), [of('candidate'), of(short), 'check-ref-format refs/heads/main', `merge-base --is-ancestor ${t.r.base} ${main}`]);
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
