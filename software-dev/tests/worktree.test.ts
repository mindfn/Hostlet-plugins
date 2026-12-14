import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Card, LiveTurn, Member } from 'hostlet/sdk';
import { mention, pauseTurnInput, testDirectory, until } from '../../../hostlet/tests/helpers.ts';
import { dependencyLayout, inUse, linkDependencies, mergedBy, nestedGit, unsaved, worktrees } from '../src/worktree.ts';
import { devHost, installDev } from './dev-host.ts';

const a2a = (t: { a2a: unknown }) => t.a2a as { live: (topicId: string) => LiveTurn[] };

/** A repository with installed dependencies, including a `file:` package with a command, as Hostlet has. */
function fixtureRepo(name = 'repo') {
  const root = realpathSync(testDirectory('worktree-'));
  const dir = join(root, name);
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  mkdirSync(join(dir, 'packages/local'), { recursive: true });
  git(root, 'init', '--initial-branch=main', dir);
  git(dir, 'config', 'user.name', 'Fixture');
  git(dir, 'config', 'user.email', 'fixture@example.invalid');
  writeFileSync(join(dir, '.gitignore'), 'node_modules/\n*.log\n');
  writeFileSync(join(dir, 'packages/local/cli.js'), "#!/usr/bin/env node\nconsole.log('main checkout')\n", { mode: 0o755 });
  writeFileSync(join(dir, 'tracked.txt'), 'tracked\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'base');
  const modules = join(dir, 'node_modules');
  mkdirSync(join(modules, 'dep'), { recursive: true });
  writeFileSync(join(modules, 'dep/index.js'), 'module.exports = 1;\n');
  mkdirSync(join(modules, '@scope'));
  symlinkSync('../../packages/local', join(modules, '@scope/local'));
  mkdirSync(join(modules, '@other/pkg'), { recursive: true });
  mkdirSync(join(modules, '.bin'));
  symlinkSync('../@scope/local/cli.js', join(modules, '.bin/local-cli'));
  writeFileSync(join(modules, '.package-lock.json'), '{}\n');
  return { root, dir, git: (...args: string[]) => git(dir, ...args), at: git };
}

test('linked dependencies point local packages and their commands at the new checkout and pass the layout check', () => {
  const r = fixtureRepo();
  const wt = join(r.root, 'wt');
  r.git('worktree', 'add', '-b', 'wt', wt, 'main');
  writeFileSync(join(wt, 'packages/local/cli.js'), "#!/usr/bin/env node\nconsole.log('candidate checkout')\n", { mode: 0o755 });
  linkDependencies(r.dir, wt);
  assert.equal(realpathSync.native(join(wt, 'node_modules/@scope/local')), realpathSync.native(join(wt, 'packages/local')));
  assert.equal(execFileSync(join(wt, 'node_modules/.bin/local-cli'), { encoding: 'utf8' }).trim(), 'candidate checkout');
  assert.equal(realpathSync.native(join(wt, 'node_modules/@other')), realpathSync.native(join(r.dir, 'node_modules/@other')));
  assert.equal(dependencyLayout(wt, r.dir), undefined);
  mkdirSync(join(wt, 'node_modules/.bin/real-dir'));
  assert.equal(dependencyLayout(wt, r.dir), 'node_modules/.bin/real-dir');
});

test('unsaved work is found even when Git is told to hide it', async () => {
  const r = fixtureRepo();
  const wt = join(r.root, 'wt');
  r.git('worktree', 'add', '-b', 'wt', wt, 'main');
  linkDependencies(r.dir, wt);
  assert.deepEqual(await unsaved(wt, r.dir, false), []);
  r.at(wt, 'config', 'status.showUntrackedFiles', 'no');
  writeFileSync(join(wt, 'draft.md'), 'draft\n');
  assert.match((await unsaved(wt, r.dir, false)).join(), /未提交或未跟踪/);
  r.at(wt, 'config', '--unset', 'status.showUntrackedFiles');
  execFileSync('rm', [join(wt, 'draft.md')]);
  writeFileSync(join(wt, 'debug.log'), 'log\n');
  assert.match((await unsaved(wt, r.dir, false)).join(), /被忽略的内容：debug.log/);
  execFileSync('rm', [join(wt, 'debug.log')]);
  for (const flag of ['--skip-worktree', '--assume-unchanged']) {
    r.at(wt, 'update-index', flag, 'tracked.txt');
    writeFileSync(join(wt, 'tracked.txt'), 'hidden change\n');
    assert.deepEqual(await unsaved(wt, r.dir, false), ['有 skip-worktree 或 assume-unchanged 标记的文件'], flag);
    r.at(wt, 'update-index', flag.replace('--', '--no-'), 'tracked.txt');
    r.at(wt, 'checkout', '--', 'tracked.txt');
  }
  assert.deepEqual(await unsaved(wt, r.dir, true), ['已用 git worktree lock 锁定']);
});

test('the merge helper names only worktrees the update brought into main', async () => {
  const r = fixtureRepo();
  const old = r.git('rev-parse', 'main');
  r.git('worktree', 'add', '-b', 'stale', join(r.root, 'stale'), 'main');
  r.git('worktree', 'add', '-b', 'done', join(r.root, 'done'), 'main');
  writeFileSync(join(r.root, 'done', 'a.txt'), 'a\n');
  r.at(join(r.root, 'done'), 'add', 'a.txt');
  r.at(join(r.root, 'done'), 'commit', '-m', 'a');
  r.git('merge', '--ff-only', 'done');
  assert.deepEqual((await mergedBy(r.dir, old, r.git('rev-parse', 'main'))).map((tree) => tree.branch), ['done']);
});

async function fixtureHost(repoName?: string) {
  const r = fixtureRepo(repoName);
  const t = await devHost();
  const topic = t.topics.create({ title: '协作开发', refs: [{ path: r.dir }] });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' }) as Member;
  const entry = t.host.runtime.get('entry'), cards = t.host.runtime.get('cards');
  const resume = pauseTurnInput(t);
  t.say(topic.id, `${mention('ann')} 开工`);
  await until(() => t.a2a.live(topic.id).length === 1, 'a live turn');
  const caller = { member: ann, topicId: topic.id, why: '任务已合入' };
  const card = (id: string) => cards.get(id)!.parts[0] as Card;
  const create = (name: string) => entry.invoke('worktree.create', { dir: r.dir, name }, caller) as Promise<{ path: string; branch: string }>;
  const commitAndMerge = (path: string, file: string) => {
    writeFileSync(join(path, file), file + '\n');
    r.at(path, 'add', file);
    r.at(path, 'commit', '-m', file);
    r.git('merge', '--ff-only', r.at(path, 'rev-parse', 'HEAD'));
  };
  const list = async (paths: string[]) => (await entry.invoke('worktree.list', { paths }, caller) as { items: { path: string; action: string; reasons: string[] }[] }).items;
  const ask = async (paths: string[]) => {
    await entry.say('worktree.sweep', { paths }, caller);
    return cards.pending({ topicId: topic.id }).at(-1)!.id;
  };
  const approve = async (id: string) => {
    await entry.invoke('cards.answer', { id, rev: card(id).rev, approved: true, text: '可以' }, {});
    await until(() => card(id).outcome !== undefined, 'the approval to run');
    return card(id).outcome!;
  };
  return { ...t, r, topic, ann, entry, cards, caller, create, commitAndMerge, list, ask, approve,
    async stop() { resume(); await t.close(); } };
}

test('a worktree created in a topic is merged and then removed through a real approval, keeping its branch', { timeout: 120_000 }, async (suite) => {
  const t = await fixtureHost();
  suite.after(() => t.stop());
  const made = await t.create('task-a');
  assert.equal(made.path, join(realpathSync.native(t.topic.dir), 'tmp', 'task-a'));
  await assert.rejects(t.create('task-a'), /已存在/);
  assert.equal(dependencyLayout(made.path, t.r.dir), undefined);
  // A fresh worktree is still on main: only the idle rule keeps it out of an unnamed inventory.
  const fresh = (await t.entry.invoke('worktree.list', {}, t.caller) as { items: { path: string; reasons: string[] }[] }).items;
  assert.deepEqual(fresh.map((one) => [one.path, one.reasons]), [[made.path, ['最近 24 小时内还在用']]]);
  writeFileSync(join(made.path, 'a.txt'), 'a\n');
  t.r.at(made.path, 'add', 'a.txt');
  t.r.at(made.path, 'commit', '-m', 'a');
  assert.equal((await t.list([made.path]))[0]!.reasons.join(), '提交还没有合入 main');
  t.r.git('merge', '--ff-only', 'task-a');
  assert.deepEqual(await t.list([made.path]), [{ ...(await t.list([made.path]))[0]!, action: 'removable', reasons: [] }]);
  await assert.rejects(t.entry.invoke('worktree.list', { scope: 'all' }, t.caller), /成员只能盘点所在主题/);
  // The main checkout is on another branch, as hostlet-plugins was in the first 4170 run: the hint must judge against main.
  t.r.git('switch', '-q', '-c', 'elsewhere', 'HEAD~1');
  const id = await t.ask([made.path]);
  const outcome = await t.approve(id);
  assert.equal(outcome.ok, true, outcome.text);
  assert.equal(existsSync(made.path), false);
  assert.equal((await worktrees(t.r.dir)).length, 1);
  assert.equal(t.r.git('rev-parse', '--verify', 'refs/heads/task-a').length, 40, 'the branch is kept');
  const receipt = t.messages.page(t.topic.id, { limit: 200 }).find((m) => m.replyTo === id && m.from.kind === 'system');
  // No checkout has main: the hint says where to run it, rather than a command that would compare with `elsewhere`.
  const hinted = /task-a 已合入 main，不再需要时在检出 main 的工作区里执行 `(git merge-base --is-ancestor refs\/heads\/task-a refs\/heads\/main && git branch -d -- task-a)`/.exec(receipt!.content);
  assert.ok(hinted, receipt!.content);
  t.r.git('switch', '-q', 'main');
  // With an upstream that has a commit main lacks, branch -d alone would compare with the upstream and delete it.
  const upstream = t.r.git('commit-tree', t.r.git('rev-parse', 'main^{tree}'), '-p', 'task-a', '-m', 'upstream only');
  t.r.git('branch', 'task-a-upstream', upstream);
  t.r.git('update-ref', 'refs/heads/task-a', upstream);
  t.r.git('branch', '--set-upstream-to=task-a-upstream', 'task-a');
  // What Dex saw: branch -d alone deletes it here even though main does not have it.
  assert.equal(t.r.at(t.r.dir, 'merge-base', '--is-ancestor', 'task-a', 'task-a-upstream'), '');
  assert.throws(() => execFileSync('/bin/sh', ['-c', hinted[1]!], { cwd: t.r.dir, stdio: 'pipe' }));
  assert.equal(t.r.git('rev-parse', 'refs/heads/task-a'), upstream, 'the combined command keeps a branch main lacks');
  t.r.git('update-ref', 'refs/heads/task-a', t.r.git('rev-parse', 'main'));
  execFileSync('/bin/sh', ['-c', hinted[1]!], { cwd: t.r.dir, stdio: 'pipe' });
  assert.throws(() => t.r.git('rev-parse', '--verify', 'refs/heads/task-a'));
  const log = readFileSync(join(t.home, 'data', 'software-dev', 'sweeps.jsonl'), 'utf8');
  assert.match(log, /task-a/);
  assert.equal(JSON.parse(log.trim()).card, id);
});

test('removal is refused for protection, nested repositories, processes, other turns and a recreated worktree', { timeout: 180_000 }, async (suite) => {
  const t = await fixtureHost();
  suite.after(() => t.stop());
  const reasons = async (path: string) => (await t.list([path]))[0]!.reasons.join('；');

  const kept = await t.create('kept');
  t.commitAndMerge(kept.path, 'k.txt');
  await t.entry.invoke('files.retain', { id: t.topic.id, resource: `res:topic/${t.topic.id}/tmp/kept`, on: true });
  assert.match(await reasons(kept.path), /有人保留或置顶/);

  const nested = await t.create('nested');
  t.commitAndMerge(nested.path, 'n.txt');
  mkdirSync(join(nested.path, 'inner'));
  t.r.at(t.r.root, 'init', join(nested.path, 'inner'));
  assert.match(await reasons(nested.path), /里面还有别的 Git 仓库/);

  const busy = await t.create('busy');
  t.commitAndMerge(busy.path, 'b.txt');
  const child = spawn('sleep', ['30'], { cwd: busy.path, stdio: 'ignore' });
  suite.after(() => { child.kill(); });
  await until(async () => /有进程正在使用/.test(await reasons(busy.path)), 'lsof to see the process');
  child.kill();
  await once(child, 'exit');

  const turns = await t.create('turns');
  t.commitAndMerge(turns.path, 't.txt');
  const id = await t.ask([turns.path]);
  const asked = (t.cards.get(id)!.parts[0] as Card).data!.turnId as string;
  const a2a = t.a2a as { live: (topicId: string) => LiveTurn[] };
  const live = a2a.live.bind(a2a);
  // The requesting turn ended and the same member opened another: approval no longer covers that new turn.
  a2a.live = (topicId) => live(topicId).map((turn) => ({ ...turn, turnId: turn.turnId === asked ? 'turn_new' : turn.turnId }));
  try {
    const refused = await t.approve(id);
    assert.equal(refused.ok, false);
    assert.match(refused.text!, /归属主题有进行中的回合/);
    assert.equal(existsSync(turns.path), true);
    // With the requesting turn ended and nothing else live, the same request goes through.
    const again = await t.ask([turns.path]);
    a2a.live = () => [];
    const done = await t.approve(again);
    assert.equal(done.ok, true, done.text);
    assert.equal(existsSync(turns.path), false);
  } finally {
    a2a.live = live;
  }

  const swapped = await t.create('swapped');
  t.commitAndMerge(swapped.path, 's.txt');
  const card = await t.ask([swapped.path]);
  t.r.git('worktree', 'remove', swapped.path);
  t.r.git('worktree', 'add', swapped.path, 'swapped');
  execFileSync('ln', ['-s', join(t.r.dir, 'node_modules'), join(swapped.path, 'node_modules')]);
  const stale = await t.approve(card);
  assert.equal(stale.ok, false, 'a worktree recreated at the same path is not what was approved');
  assert.equal(existsSync(swapped.path), true);
});

test('a worktree is not created through a tmp/ that leads out of the topic', { timeout: 60_000 }, async (suite) => {
  const t = await fixtureHost();
  suite.after(() => t.stop());
  const outside = realpathSync(testDirectory('outside-'));
  rmSync(join(t.topic.dir, 'tmp'), { recursive: true, force: true });
  symlinkSync(outside, join(t.topic.dir, 'tmp'));
  await assert.rejects(t.create('escape'), /主题目录以外/);
  assert.equal(existsSync(join(outside, 'escape')), false);
  assert.throws(() => t.r.git('rev-parse', '--verify', 'refs/heads/escape'));
});

test('occupancy is scoped to the folder: inside counts, outside does not, and an escaped name cannot tell', async (suite) => {
  const dir = realpathSync(testDirectory('scope-'));
  const inside = join(dir, 'inside'), outside = realpathSync(testDirectory('outside-'));
  mkdirSync(inside);
  const odd = join(dir, 'line\nbreak');
  mkdirSync(odd);
  assert.equal(await inUse(odd), undefined);
  assert.equal(await inUse(inside), false);
  const away = spawn('/bin/sleep', ['30'], { cwd: outside, stdio: 'ignore' });
  suite.after(() => { away.kill(); });
  await once(away, 'spawn');
  assert.equal(await inUse(inside), false, 'a process elsewhere does not count');
  const here = spawn('/bin/sleep', ['30'], { cwd: inside, stdio: 'ignore' });
  suite.after(() => { here.kill(); });
  await once(here, 'spawn');
  assert.equal(await inUse(inside), true, 'a working directory inside counts');
  here.kill();
  await once(here, 'exit');
  writeFileSync(join(inside, 'open.txt'), 'x');
  const holder = spawn('/bin/sh', ['-c', 'exec 3<"$1"; sleep 30', 'sh', join(inside, 'open.txt')], { cwd: outside, stdio: 'ignore' });
  suite.after(() => { holder.kill(); });
  await once(holder, 'spawn');
  await until(async () => await inUse(inside) === true, 'an open file inside to count');
});

test('removal needs a card that bound the worktree, and only the card turn is exempt', { timeout: 120_000 }, async (suite) => {
  const t = await fixtureHost();
  suite.after(() => t.stop());
  const one = await t.create('path-only');
  await assert.rejects(t.entry.invoke('worktree.sweep', { paths: [one.path] }), /绑定了具体 worktree 的审批卡/);
  const task = await t.entry.invoke('schedule.create', { when: { kind: 'once', at: Date.now() + 60_000 }, op: 'worktree.sweep', args: { paths: [one.path] } }) as { id: string };
  await t.entry.invoke('schedule.run', { id: task.id }).catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(existsSync(one.path), true, 'a schedule with only a path removes nothing');

  const missing = await t.ask([one.path]);
  const op = t.entry.ops().ops.find((one) => one.name === 'worktree.sweep')!;
  const run = op.run.bind(op);
  const noSource = suite.mock.method(op, 'run', (args, { approvalCard, ...caller }) => run(args, caller));
  const denied = await t.approve(missing);
  noSource.mock.restore();
  assert.equal(denied.ok, false);
  assert.match(denied.text!, /绑定了具体 worktree 的审批卡/);
  assert.equal(existsSync(one.path), true, 'without the card there is no removal or turn exemption');

  // A member asking outside a turn: the card records no turn, so any live turn at approval keeps the worktree.
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' }) as Member;
  await t.entry.say('worktree.sweep', { paths: [one.path] }, { member: bob, topicId: t.topic.id, why: '收尾' });
  const id = t.cards.pending({ topicId: t.topic.id }).at(-1)!.id;
  assert.equal((t.cards.get(id)!.parts[0] as Card).data!.turnId, undefined);
  const outcome = await t.approve(id);
  assert.equal(outcome.ok, false);
  assert.match(outcome.text!, /归属主题有进行中的回合/);
  assert.equal(existsSync(one.path), true);
});

test('a card is not sent for a worktree of a repository the topic does not reference', { timeout: 60_000 }, async (suite) => {
  const t = await fixtureHost();
  suite.after(() => t.stop());
  const other = fixtureRepo();
  const path = join(t.topic.dir, 'tmp', 'foreign');
  other.git('worktree', 'add', '-b', 'foreign', path, 'main');
  await assert.rejects(t.entry.say('worktree.sweep', { paths: [path] }, t.caller), /来自本主题引用仓库/);
  assert.equal(t.cards.pending({ topicId: t.topic.id }).length, 0);
});

test('the last look before each removal sees what arrived during the checks, and a partial run is logged', { timeout: 120_000 }, async (suite) => {
  const t = await fixtureHost();
  suite.after(() => t.stop());
  const first = await t.create('first'), second = await t.create('second');
  const id = await t.ask([first.path, second.path]);
  const service = t.host.runtime.get('storage.topicResources');
  const original = service.protection.bind(service);
  let checks = 0;
  service.protection = async (topicId, resource) => {
    const result = await original(topicId, resource);
    // The second worktree's own per-path check: write an ignored log while the protection query is in flight.
    if (resource.endsWith('/tmp/second') && ++checks === 2) writeFileSync(join(second.path, 'late.log'), 'late\n');
    return result;
  };
  suite.after(() => { service.protection = original; });
  a2a(t).live = () => [];
  const outcome = await t.approve(id);
  assert.equal(outcome.ok, false);
  assert.match(outcome.text!, /已回收 1 个[\s\S]*second 停止：有被忽略的内容：late.log/);
  assert.equal(existsSync(first.path), false);
  assert.equal(existsSync(join(second.path, 'late.log')), true);
  const entries = readFileSync(join(t.home, 'data', 'software-dev', 'sweeps.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(entries.at(-1).removed, [first.path]);
  assert.match(entries.at(-1).failure, /late.log/);
});

test('a base that tracks node_modules gets no links', { timeout: 60_000 }, async (suite) => {
  const t = await fixtureHost();
  suite.after(() => t.stop());
  mkdirSync(join(t.r.dir, 'vendored'), { recursive: true });
  writeFileSync(join(t.r.dir, '.gitignore'), '*.log\n');
  t.r.git('add', '-f', '.gitignore', 'node_modules/dep/index.js');
  t.r.git('commit', '-m', 'vendor');
  const made = await t.entry.invoke('worktree.create', { dir: t.r.dir, name: 'vendored' }, t.caller) as { path: string; dependencies: string };
  assert.equal(made.dependencies, 'tracked');
  assert.equal(readFileSync(join(made.path, 'node_modules/dep/index.js'), 'utf8'), 'module.exports = 1;\n');
});

/** Run `check` with a fake command first on PATH. */
const withLsof = <T>(script: string, env: Record<string, string>, check: () => T | Promise<T>) => withTool('lsof', script, env, check);
async function withTool<T>(tool: string, script: string, env: Record<string, string>, check: () => T | Promise<T>): Promise<T> {
  const bin = realpathSync(testDirectory('tool-'));
  writeFileSync(join(bin, tool), '#!/bin/sh\nset -eu\n' + script + '\n', { mode: 0o755 });
  const patch: Record<string, string> = { ...env, PATH: bin + ':' + process.env.PATH };
  const before = Object.fromEntries(Object.keys(patch).map((key) => [key, process.env[key]]));
  Object.assign(process.env, patch);
  try { return await check(); } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const hook = (repo: string, body: string) => {
  mkdirSync(join(repo, '.git', 'hooks'), { recursive: true });
  writeFileSync(join(repo, '.git', 'hooks', 'post-checkout'), '#!/bin/sh\nset -eu\n' + body + '\n', { mode: 0o755 });
};

test('a failed create undoes only what Git lets it, and says what is left', { timeout: 60_000 }, async (suite) => {
  const t = await fixtureHost();
  suite.after(() => t.stop());
  // The checkout hook makes node_modules and locks the worktree: linking fails, and the lock keeps folder and branch.
  hook(t.r.dir, 'mkdir node_modules\nprintf data > node_modules/local.txt\ngit worktree lock "$PWD"');
  const locked = join(realpathSync.native(t.topic.dir), 'tmp', 'locked');
  await assert.rejects(t.create('locked'), /接入依赖失败[\s\S]*未撤销（已用 git worktree lock 锁定[\s\S]*目录和分支都保留/);
  assert.equal(readFileSync(join(locked, 'node_modules/local.txt'), 'utf8'), 'data');
  assert.equal(t.r.at(locked, 'rev-parse', 'HEAD'), t.r.git('rev-parse', 'refs/heads/locked'));
  // A failing hook: Git made the worktree and branch, then reported failure.
  hook(t.r.dir, 'echo hook-failed >&2\nexit 7');
  const failed = join(realpathSync.native(t.topic.dir), 'tmp', 'failed');
  // Git reported failure: nothing is undone, only what is there is reported.
  await assert.rejects(t.create('failed'), /hook-failed[\s\S]*未做任何撤销，现有：tmp\/failed 有 worktree 登记、分支 failed 存在/);
  assert.equal(existsSync(failed), true);
  assert.ok(t.r.git('rev-parse', '--verify', 'refs/heads/failed'));
});

test('the last look reads HEAD, merge state and turns after the slow checks', { timeout: 120_000 }, async (suite) => {
  const t = await fixtureHost();
  suite.after(() => t.stop());
  a2a(t).live = () => [];
  // A detached commit made while lsof runs for the last look.
  const detached = join(realpathSync.native(t.topic.dir), 'tmp', 'detached');
  t.r.git('worktree', 'add', '--detach', detached, 'main');
  const id = await t.ask([detached]);
  const mark = join(realpathSync(testDirectory('scan-')), 'scan');
  const outcome = await withLsof(
    'if test -f "$SCAN"; then git -C "$TREE" commit -q --allow-empty -m late; else : > "$SCAN"; fi\nexec /usr/sbin/lsof "$@"',
    { SCAN: mark, TREE: detached }, () => t.approve(id));
  assert.equal(outcome.ok, false);
  assert.match(outcome.text!, /detached 停止：和批准时不是同一个 worktree 或提交已变/);
  assert.equal(existsSync(detached), true);

  // A turn that starts while protection is being checked.
  const busy = await t.create('busy-turn');
  const card = await t.ask([busy.path]);
  const service = t.host.runtime.get('storage.topicResources');
  const original = service.protection.bind(service);
  let checks = 0, live = false;
  a2a(t).live = () => live ? [{ turnId: 'turn_late' } as LiveTurn] : [];
  service.protection = async (topicId, resource) => {
    const result = await original(topicId, resource);
    if (resource.endsWith('/tmp/busy-turn') && ++checks === 2) live = true;
    return result;
  };
  suite.after(() => { service.protection = original; });
  const refused = await t.approve(card);
  assert.equal(refused.ok, false);
  assert.match(refused.text!, /busy-turn 停止：归属主题有进行中的回合/);
  assert.equal(existsSync(busy.path), true);
});

test('an lsof that exits nonzero counts as cannot tell', async () => {
  const dir = realpathSync(testDirectory('occupancy-'));
  await withLsof('exit 2', {}, async () => assert.equal(await inUse(dir), undefined));
  // Partial output with a failing status still names a file: counted as in use, so the worktree is kept either way.
  await withLsof('printf "p42\\nn/partial\\n"\nexit 2', {}, async () => assert.equal(await inUse(dir), true));
  // A warning (for example an unreadable subfolder) with exit 1 and no findings still cannot tell.
  await withLsof('echo "lsof: WARNING: can\'t stat()" >&2\nexit 1', {}, async () => assert.equal(await inUse(dir), undefined));
});

test('create leaves an older registration, and anything a checkout hook brought in, untouched', { timeout: 60_000 }, async (suite) => {
  const t = await fixtureHost();
  suite.after(() => t.stop());
  // An older detached worktree whose folder was moved away still has its registration and local commit.
  const tmp = join(realpathSync.native(t.topic.dir), 'tmp');
  const stale = join(tmp, 'stale');
  t.r.git('worktree', 'add', '--detach', stale, 'main');
  t.r.at(stale, 'commit', '-q', '--allow-empty', '-m', 'local only');
  const admin = t.r.at(stale, 'rev-parse', '--absolute-git-dir');
  const moved = join(realpathSync(testDirectory('moved-')), 'checkout');
  renameSync(stale, moved);
  await assert.rejects(t.create('stale'), /已有一条 worktree 登记/);
  assert.equal(existsSync(admin), true);
  assert.match(t.r.git('worktree', 'list', '--porcelain'), new RegExp('worktree ' + stale));
  // A failing hook that moved the only copy of a draft into the new checkout: nothing is undone and the draft stays.
  const holding = join(realpathSync(testDirectory('draft-')), 'only-copy.txt');
  writeFileSync(holding, 'draft\n');
  hook(t.r.dir, `mv "${holding}" ./draft.txt\necho hook-failed >&2\nexit 7`);
  await assert.rejects(t.create('draft'), /hook-failed[\s\S]*未做任何撤销/);
  assert.equal(readFileSync(join(tmp, 'draft', 'draft.txt'), 'utf8'), 'draft\n');
  assert.ok(t.r.git('rev-parse', '--verify', 'refs/heads/draft'));
});

test('a repository that appears inside during the last process scan stops the removal', { timeout: 60_000 }, async (suite) => {
  const t = await fixtureHost();
  suite.after(() => t.stop());
  a2a(t).live = () => [];
  const made = await t.create('nested-late');
  const id = await t.ask([made.path]);
  const mark = join(realpathSync(testDirectory('scan-')), 'scan');
  const inner = join(made.path, 'packages');
  const outcome = await withLsof('if test -f "$SCAN"; then\n'
    + '  git -C "$INNER" init -q\n  git -C "$INNER" add -A\n'
    + '  git -C "$INNER" -c user.name=F -c user.email=f@example.invalid commit -q -m nested\n'
    + 'else : > "$SCAN"; fi\nexec /usr/sbin/lsof "$@"', { SCAN: mark, INNER: inner }, () => t.approve(id));
  assert.equal(outcome.ok, false);
  assert.match(outcome.text!, /nested-late 停止：里面还有别的 Git 仓库/);
  assert.equal(existsSync(join(inner, '.git')), true);
});

test('a create that Git refuses undoes nothing, even what a competing process made', { timeout: 60_000 }, async (suite) => {
  const t = await fixtureHost();
  suite.after(() => t.stop());
  const realGit = execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim();
  // Another process creates the branch, or the whole worktree, between our checks and our `git worktree add`.
  const shim = 'if test "$#" -ge 8 && test "$1" = -C && test "$3" = worktree && test "$4" = add && test "$5" = -b; then\n'
    + '  if test "$MODE" = branch; then "$REAL" -C "$2" branch "$6" "$8"; else "$REAL" "$@"; fi\nfi\nexec "$REAL" "$@"';
  for (const mode of ['branch', 'worktree']) {
    const name = 'race-' + mode;
    await withTool('git', shim, { MODE: mode, REAL: realGit }, () => assert.rejects(t.create(name), /already exists[\s\S]*未做任何撤销/));
    assert.ok(t.r.git('rev-parse', '--verify', 'refs/heads/' + name), mode);
    if (mode === 'worktree') assert.equal(existsSync(join(t.topic.dir, 'tmp', name)), true);
  }
});

test('a process that enters during the last protection query stops the removal', { timeout: 60_000 }, async (suite) => {
  const t = await fixtureHost();
  suite.after(() => t.stop());
  a2a(t).live = () => [];
  const made = await t.create('late-occupant');
  const id = await t.ask([made.path]);
  const service = t.host.runtime.get('storage.topicResources');
  const original = service.protection.bind(service);
  let checks = 0;
  let child: ReturnType<typeof spawn> | undefined;
  service.protection = async (topicId, resource) => {
    const result = await original(topicId, resource);
    if (resource.endsWith('/tmp/late-occupant') && ++checks === 3) {
      child = spawn('/bin/sleep', ['30'], { cwd: made.path, stdio: 'ignore' });
      await once(child, 'spawn');
    }
    return result;
  };
  suite.after(() => { service.protection = original; child?.kill(); });
  const outcome = await t.approve(id);
  assert.equal(checks, 3);
  assert.equal(outcome.ok, false);
  assert.match(outcome.text!, /late-occupant 停止：有进程正在使用/);
  assert.equal(existsSync(made.path), true);
});

test('a nested repository named .GIT counts', async () => {
  const dir = realpathSync(testDirectory('upper-'));
  mkdirSync(join(dir, 'sub', '.GIT'), { recursive: true });
  assert.match((await nestedGit(dir)).join(), /里面还有别的 Git 仓库或检出：sub/);
});

test('content written during the asynchronous recheck is seen, and the host keeps answering while it runs', { timeout: 60_000 }, async (suite) => {
  const t = await fixtureHost();
  suite.after(() => t.stop());
  a2a(t).live = () => [];
  const made = await t.create('final-await');
  t.commitAndMerge(made.path, 'f.txt');
  const id = await t.ask([made.path]);
  const service = t.host.runtime.get('storage.topicResources');
  const original = service.protection.bind(service);
  let checks = 0;
  service.protection = async (topicId, resource) => {
    const result = await original(topicId, resource);
    // A draft written while the last recheck is under way, before its content checks.
    if (resource.endsWith('/tmp/final-await') && ++checks === 3) writeFileSync(join(made.path, 'arrived.log'), 'draft\n');
    return result;
  };
  suite.after(() => { service.protection = original; });
  const outcome = await t.approve(id);
  assert.equal(outcome.ok, false);
  assert.match(outcome.text!, /final-await 停止：有被忽略的内容：arrived.log/);
  assert.equal(readFileSync(join(made.path, 'arrived.log'), 'utf8'), 'draft\n');
});

test('after a pushed reviewed merge, the finished worktrees are reclaimed and changed ones kept', { timeout: 90_000 }, async (suite) => {
  const r = fixtureRepo();
  const remote = join(r.root, 'origin.git');
  execFileSync('git', ['init', '--bare', '--initial-branch=main', remote], { stdio: 'ignore' });
  r.git('remote', 'add', 'origin', remote);
  r.git('push', '-q', 'origin', 'main');
  const t = await devHost({ install: false });
  suite.after(() => t.close());
  const topic = t.topics.create({ title: '合入回收', refs: [{ path: r.dir }] });
  const tmp = join(realpathSync.native(topic.dir), 'tmp');
  mkdirSync(tmp, { recursive: true });
  const commitIn = (name: string) => {
    const path = join(tmp, name);
    r.git('worktree', 'add', '-q', '--detach', path, 'main');
    writeFileSync(join(path, name + '.txt'), name + '\n');
    r.at(path, 'add', name + '.txt');
    r.at(path, 'commit', '-q', '-m', name);
    return { path, head: r.at(path, 'rev-parse', 'HEAD') };
  };
  const done = commitIn('done'), moved = commitIn('moved'), dirty = commitIn('dirty');
  const old = r.git('rev-parse', 'main');
  r.git('merge', '-q', '--no-edit', done.head, moved.head, dirty.head);
  const next = r.git('rev-parse', 'main');
  // dirty keeps a draft; moved goes back to the old main (merged, but not by this update) once the checks have begun.
  writeFileSync(join(dirty.path, 'draft.md'), 'draft\n');
  const key = realpathSync.native(join(r.dir, '.git'));
  mkdirSync(join(t.home, 'data', 'software-dev'), { recursive: true });
  writeFileSync(join(t.home, 'data', 'software-dev', 'reviews.json'), JSON.stringify({ reviews: [], intents: [], prepared: [],
    updates: [{ dir: r.dir, repo: key, old, new: next, card: 'card', plan: 'plan', commit: next, at: Date.now(), transaction: '1', turnId: 'turn_merging' }] }));
  await installDev(t);
  const entry = t.host.runtime.get('entry');
  await assert.rejects(entry.invoke('worktree.merged', { dir: r.dir, old, new: next }), /origin\/main 还没有这次合入/);
  assert.equal(existsSync(done.path), true, 'nothing before the push');
  r.git('push', '-q', 'origin', 'main');
  const service = t.host.runtime.get('storage.topicResources');
  const original = service.protection.bind(service);
  service.protection = async (topicId, resource) => {
    if (resource.endsWith('/tmp/moved') && r.at(moved.path, 'rev-parse', 'HEAD') === moved.head) r.at(moved.path, 'checkout', '-q', '--detach', old);
    return original(topicId, resource);
  };
  suite.after(() => { service.protection = original; });
  const result = await entry.invoke('worktree.merged', { dir: r.dir, old, new: next }) as { removed: string[] };
  assert.deepEqual(result.removed, [done.path]);
  assert.equal(existsSync(moved.path), true);
  assert.equal(existsSync(dirty.path), true);
  const notice = t.host.runtime.get('notices').list().find((one) => one.key === `software-dev:worktrees:merge:${topic.id}`);
  assert.match(notice!.text, /已回收 1 个[\s\S]*done[\s\S]*dirty：有未提交或未跟踪的改动[\s\S]*最后核对时保留[\s\S]*moved 停止：(和批准时不是同一个 worktree 或)?提交已变/);
  assert.match(readFileSync(join(t.home, 'data', 'software-dev', 'sweeps.jsonl'), 'utf8'), /"origin":"merge"/);
});

test('the daily run reclaims only idle, merged, clean worktrees and is not for members', { timeout: 60_000 }, async (suite) => {
  const t = await fixtureHost();
  suite.after(() => t.stop());
  a2a(t).live = () => [];
  const idle = await t.create('idle');
  t.commitAndMerge(idle.path, 'i.txt');
  const fresh = await t.create('fresh');
  t.commitAndMerge(fresh.path, 'f.txt');
  const day = (Date.now() - 48 * 3_600_000) / 1000;
  const gitdir = t.r.at(idle.path, 'rev-parse', '--absolute-git-dir');
  for (const file of ['index', 'logs/HEAD']) utimesSync(join(gitdir, file), day, day);
  await assert.rejects(t.entry.invoke('worktree.reclaim', {}, t.caller), /不给成员|只给日程和机主/);
  const result = await t.entry.invoke('worktree.reclaim', {}) as { removed: string[] };
  assert.deepEqual(result.removed, [idle.path]);
  assert.equal(existsSync(fresh.path), true);
  const tasks = await t.entry.invoke('schedule.tasks', {}) as { key?: string; op: string }[];
  assert.equal(tasks.find((one) => one.key === 'software-dev:worktree-inventory')?.op, 'worktree.reclaim');
});

test('the daily run checks idle time from the timestamps, again right before removing', { timeout: 60_000 }, async (suite) => {
  const t = await fixtureHost();
  suite.after(() => t.stop());
  a2a(t).live = () => [];
  const age = (path: string, hours: number) => {
    const gitdir = t.r.at(path, 'rev-parse', '--absolute-git-dir');
    const at = (Date.now() - hours * 3_600_000) / 1000;
    for (const file of ['index', 'logs/HEAD']) utimesSync(join(gitdir, file), at, at);
  };
  const almost = await t.create('almost');
  t.commitAndMerge(almost.path, 'a.txt');
  age(almost.path, 23.75);
  const touched = await t.create('touched');
  t.commitAndMerge(touched.path, 't.txt');
  age(touched.path, 30);
  const service = t.host.runtime.get('storage.topicResources');
  const original = service.protection.bind(service);
  service.protection = async (topicId, resource) => {
    const result = await original(topicId, resource);
    if (resource.endsWith('/tmp/touched')) age(touched.path, 0);
    return result;
  };
  suite.after(() => { service.protection = original; });
  const result = await t.entry.invoke('worktree.reclaim', {}) as { removed: string[]; failures: string[] };
  assert.deepEqual(result.removed, []);
  assert.equal(existsSync(almost.path), true);
  assert.equal(existsSync(touched.path), true);
  assert.match(result.failures.join(), /touched 停止：最近 24 小时内还在用/);
  const notice = t.host.runtime.get('notices').list().find((one) => one.key === `software-dev:worktrees:daily:${t.topic.id}`);
  assert.match(notice!.text, /最后核对时保留[\s\S]*touched/);
});

test('a keep mark saved while the last protection query runs, on the worktree or its parent, stops the removal', { timeout: 60_000 }, async (suite) => {
  const t = await fixtureHost();
  suite.after(() => t.stop());
  a2a(t).live = () => [];
  const service = t.host.runtime.get('storage.topicResources');
  const original = service.protection.bind(service);
  suite.after(() => { service.protection = original; });
  for (const [name, target] of [['self', 'tmp/self'], ['parent', 'tmp']] as const) {
    const made = await t.create(name);
    t.commitAndMerge(made.path, name + '.txt');
    let calls = 0, saved = false;
    service.protection = async (topicId, resource) => {
      const pending = original(topicId, resource);
      // The mark lands while the real query is still running: the answer it gives is already out of date.
      if (resource.endsWith('/tmp/' + name) && ++calls === 3) {
        await t.entry.invoke('files.retain', { id: t.topic.id, resource: `res:topic/${t.topic.id}/${target}`, on: true });
        saved = true;
      }
      return pending;
    };
    const outcome = await t.approve(await t.ask([made.path]));
    assert.equal(saved, true);
    assert.equal(outcome.ok, false, name);
    assert.match(outcome.text!, new RegExp(name + ' 停止：有人保留或置顶了它'));
    assert.equal(existsSync(made.path), true, name);
    await t.entry.invoke('files.retain', { id: t.topic.id, resource: `res:topic/${t.topic.id}/${target}`, on: false });
  }
});

test('a manual sweep that fails on its second worktree still records and reports the first', { timeout: 60_000 }, async (suite) => {
  const t = await fixtureHost();
  suite.after(() => t.stop());
  a2a(t).live = () => [];
  const one = await t.create('one');
  t.commitAndMerge(one.path, '1.txt');
  const two = await t.create('two');
  t.commitAndMerge(two.path, '2.txt');
  const id = await t.ask([one.path, two.path]);
  const service = t.host.runtime.get('storage.topicResources');
  const original = service.protection.bind(service);
  let calls = 0;
  service.protection = async (topicId, resource) => {
    if (resource.endsWith('/tmp/two') && ++calls === 3) throw new Error('storage unavailable');
    return original(topicId, resource);
  };
  suite.after(() => { service.protection = original; });
  const outcome = await t.approve(id);
  assert.equal(outcome.ok, false);
  assert.match(outcome.text!, /已回收 1 个[\s\S]*two 停止：[\s\S]*storage unavailable/);
  const entries = readFileSync(join(t.home, 'data', 'software-dev', 'sweeps.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(entries.at(-1).removed, [one.path]);
  assert.equal(existsSync(two.path), true);
  const receipt = t.messages.page(t.topic.id, { limit: 200 }).find((m) => m.replyTo === id && m.from.kind === 'system');
  assert.match(receipt!.content, /已回收 1 个 worktree[\s\S]*其余未回收/);
});

test('a topic that stops referencing the repository during the last protection query keeps its worktree', { timeout: 60_000 }, async (suite) => {
  const t = await fixtureHost();
  suite.after(() => t.stop());
  a2a(t).live = () => [];
  const made = await t.create('unref');
  t.commitAndMerge(made.path, 'u.txt');
  const age = (Date.now() - 48 * 3_600_000) / 1000;
  const gitdir = t.r.at(made.path, 'rev-parse', '--absolute-git-dir');
  for (const file of ['index', 'logs/HEAD']) utimesSync(join(gitdir, file), age, age);
  const service = t.host.runtime.get('storage.topicResources');
  const original = service.protection.bind(service);
  let calls = 0;
  service.protection = async (topicId, resource) => {
    const pending = original(topicId, resource);
    if (resource.endsWith('/tmp/unref') && ++calls === 3) t.topics.update(t.topic.id, { refs: [] }, 'owner');
    return pending;
  };
  suite.after(() => { service.protection = original; });
  const result = await t.entry.invoke('worktree.reclaim', {}) as { removed: string[]; failures: string[] };
  assert.deepEqual(result.removed, []);
  assert.match(result.failures.join(), /unref 停止：归属主题已不再引用这个仓库/);
  assert.equal(existsSync(made.path), true);
});


test('the branch hint runs from the main checkout, quotes paths with spaces, and never hides the removal', { timeout: 60_000 }, async (suite) => {
  const t = await fixtureHost('my repo');
  suite.after(() => t.stop());
  a2a(t).live = () => [];
  const made = await t.create('spaced');
  t.commitAndMerge(made.path, 's.txt');
  const id = await t.ask([made.path]);
  assert.equal((await t.approve(id)).ok, true);
  const receipt = t.messages.page(t.topic.id, { limit: 200 }).find((m) => m.replyTo === id && m.from.kind === 'system');
  const command = /`(git -C .+ branch -d -- spaced)`/.exec(receipt!.content)?.[1];
  assert.match(command!, /'.*my repo'/);
  execFileSync('/bin/sh', ['-c', command!]);
  assert.throws(() => t.r.git('rev-parse', '--verify', 'refs/heads/spaced'));

  // Git cannot list worktrees right after the removal: the removal is still reported, the branch state as unknown.
  const flaky = await t.create('flaky');
  t.commitAndMerge(flaky.path, 'f.txt');
  const card = await t.ask([flaky.path]);
  const realGit = execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim();
  const mark = join(realpathSync(testDirectory('flaky-')), 'removed');
  const outcome = await withTool('git', 'case " $* " in *" worktree remove "*) "$REAL" "$@"; s=$?; : > "$MARK"; exit $s;; esac\n'
    + 'if test -f "$MARK"; then case " $* " in *" worktree list "*) exit 1;; esac; fi\nexec "$REAL" "$@"', { REAL: realGit, MARK: mark }, () => t.approve(card));
  assert.equal(outcome.ok, true, outcome.text);
  assert.equal(existsSync(flaky.path), false);
  const flakyReceipt = t.messages.page(t.topic.id, { limit: 200 }).find((m) => m.replyTo === card && m.from.kind === 'system');
  assert.match(flakyReceipt!.content, /已回收 1 个 worktree[\s\S]*分支 flaky 保留，状态未能确认/);
});

/** A shim that, for calls whose arguments contain `match`, signals READY and waits for RELEASE before running the tool. */
const holdingShim = (tool: string, match: string) =>
  `case " $* " in *"${match}"*) echo x >> "$COUNT"; if test "$(wc -l < "$COUNT")" -eq "$AT"; then : > "$READY"; while ! test -f "$RELEASE"; do sleep 0.02; done; fi;; esac\nexec "$REAL" "$@"`;
/** Hold the `at`-th matching call of `tool` until released. */
async function holding<T>(tool: string, match: string, during: (ready: () => Promise<void>, release: () => void) => Promise<T>, at = 1) {
  const dir = realpathSync(testDirectory('hold-'));
  const ready = join(dir, 'ready'), release = join(dir, 'release');
  const real = execFileSync('/usr/bin/which', [tool === 'lsof' ? 'lsof' : 'git'], { encoding: 'utf8' }).trim();
  return withTool(tool, holdingShim(tool, match), { COUNT: join(dir, 'count'), AT: String(at), READY: ready, RELEASE: release, REAL: tool === 'lsof' ? '/usr/sbin/lsof' : real },
    () => during(() => until(() => existsSync(ready), tool + ' to be reached'), () => writeFileSync(release, '')));
}

test('the host answers light requests while list and merged each wait on lsof', { timeout: 90_000 }, async (suite) => {
  const r = fixtureRepo();
  const remote = join(r.root, 'origin.git');
  execFileSync('git', ['init', '--bare', '--initial-branch=main', remote], { stdio: 'ignore' });
  r.git('remote', 'add', 'origin', remote);
  const t = await devHost({ install: false });
  suite.after(() => t.close());
  const topic = t.topics.create({ title: '并发', refs: [{ path: r.dir }] });
  const tmp = join(realpathSync.native(topic.dir), 'tmp');
  mkdirSync(tmp, { recursive: true });
  const path = join(tmp, 'busy');
  r.git('worktree', 'add', '-q', '--detach', path, 'main');
  writeFileSync(join(path, 'b.txt'), 'b\n');
  r.at(path, 'add', 'b.txt');
  r.at(path, 'commit', '-q', '-m', 'b');
  const old = r.git('rev-parse', 'main');
  r.git('merge', '-q', '--ff-only', r.at(path, 'rev-parse', 'HEAD'));
  const next = r.git('rev-parse', 'main');
  r.git('push', '-q', 'origin', 'main');
  mkdirSync(join(t.home, 'data', 'software-dev'), { recursive: true });
  writeFileSync(join(t.home, 'data', 'software-dev', 'reviews.json'), JSON.stringify({ reviews: [], intents: [], prepared: [],
    updates: [{ dir: r.dir, repo: realpathSync.native(join(r.dir, '.git')), old, new: next, card: 'c', plan: 'p', commit: next, at: Date.now(), transaction: '1' }] }));
  await installDev(t);
  const entry = t.host.runtime.get('entry');
  for (const [name, call] of [
    ['list', () => entry.invoke('worktree.list', { scope: 'all', paths: [path] })],
    ['merged', () => entry.invoke('worktree.merged', { dir: r.dir, old, new: next })],
  ] as const) {
    await holding('lsof', '+D', async (ready, release) => {
      const pending = call();
      await ready();
      const started = performance.now();
      const response = await fetch(t.host.url + '/api/plugins');
      const answered = performance.now() - started;
      assert.equal(response.status, 200);
      release();
      await pending;
      assert.ok(answered < 500, `${name}: a light request took ${Math.round(answered)} ms while lsof was held`);
    });
  }
});

test('an ignored draft written while the last content check runs keeps the worktree', { timeout: 60_000 }, async (suite) => {
  const t = await fixtureHost();
  suite.after(() => t.stop());
  a2a(t).live = () => [];
  const made = await t.create('late-draft');
  t.commitAndMerge(made.path, 'l.txt');
  const id = await t.ask([made.path]);
  const outcome = await holding('git', 'ls-files -v', async (ready, release) => {
    const pending = t.approve(id);
    await ready();
    // What a host job would do: write an ignored file and finish, all before the check resumes.
    writeFileSync(join(made.path, 'draft.log'), 'draft\n');
    release();
    return pending;
  }, 3); // The approval's inventory, the per-path inventory, then the asynchronous precheck; the synchronous last look sees it.
  assert.equal(outcome.ok, false);
  assert.match(outcome.text!, /late-draft 停止：有被忽略的内容：draft.log/);
  assert.equal(readFileSync(join(made.path, 'draft.log'), 'utf8'), 'draft\n');
});

test('create stops if the topic drops the repository while Git is asked', { timeout: 60_000 }, async (suite) => {
  const t = await fixtureHost();
  suite.after(() => t.stop());
  await assert.rejects(holding('git', 'ls-tree', async (ready, release) => {
    const pending = t.create('dropped');
    await ready();
    t.topics.update(t.topic.id, { refs: [] }, 'owner');
    release();
    return pending;
  }), /仓库不在当前主题的引用目录范围内，没有建 worktree/);
  assert.equal(existsSync(join(t.topic.dir, 'tmp', 'dropped')), false);
  assert.throws(() => t.r.git('rev-parse', '--verify', 'refs/heads/dropped'));
});

test('a worktree of a bare repository the topic references belongs to it', { timeout: 60_000 }, async (suite) => {
  const r = fixtureRepo();
  const bare = join(r.root, 'bare.git');
  execFileSync('git', ['clone', '-q', '--bare', r.dir, bare]);
  const t = await devHost();
  suite.after(() => t.close());
  const topic = t.topics.create({ title: '裸仓', refs: [{ path: bare }] });
  const tmp = join(realpathSync.native(topic.dir), 'tmp');
  mkdirSync(tmp, { recursive: true });
  const path = join(tmp, 'from-bare');
  r.at(bare, 'worktree', 'add', '-q', '--detach', path, 'main');
  const items = (await t.host.runtime.get('entry').invoke('worktree.list', { scope: 'all', paths: [path] }) as { items: { reasons: string[] }[] }).items;
  assert.doesNotMatch(items[0]!.reasons.join(), /没有引用这个仓库|不在任何主题/);
});

test('a tracked change hidden by assume-unchanged after the asynchronous precheck is still seen', { timeout: 60_000 }, async (suite) => {
  const t = await fixtureHost();
  suite.after(() => t.stop());
  a2a(t).live = () => [];
  const made = await t.create('hidden');
  t.commitAndMerge(made.path, 'h.txt');
  const id = await t.ask([made.path]);
  const outcome = await holding('git', 'ls-files -v', async (ready, release) => {
    const pending = t.approve(id);
    await ready();
    t.r.at(made.path, 'update-index', '--assume-unchanged', 'h.txt');
    writeFileSync(join(made.path, 'h.txt'), 'changed\n');
    release();
    return pending;
  }, 3);
  assert.equal(outcome.ok, false);
  assert.match(outcome.text!, /hidden 停止：有 skip-worktree 或 assume-unchanged 标记的文件/);
  assert.equal(readFileSync(join(made.path, 'h.txt'), 'utf8'), 'changed\n');
});

test('a failed create does not undo a worktree someone kept while the undo was checking', { timeout: 60_000 }, async (suite) => {
  const t = await fixtureHost();
  suite.after(() => t.stop());
  hook(t.r.dir, 'mkdir node_modules');
  const path = join(realpathSync.native(t.topic.dir), 'tmp', 'kept-undo');
  await assert.rejects(holding('git', 'ls-files -v', async (ready, release) => {
    const pending = t.create('kept-undo');
    await ready();
    await t.entry.invoke('files.retain', { id: t.topic.id, resource: `res:topic/${t.topic.id}/tmp/kept-undo`, on: true });
    release();
    return pending;
  }), /接入依赖失败[\s\S]*未撤销（有人保留或置顶了它/);
  assert.equal(existsSync(path), true);
});

test('create stops if the reference shrinks to a folder inside the repository while Git is asked', { timeout: 60_000 }, async (suite) => {
  const t = await fixtureHost();
  suite.after(() => t.stop());
  await assert.rejects(holding('git', 'ls-tree', async (ready, release) => {
    const pending = t.create('shrunk');
    await ready();
    t.topics.update(t.topic.id, { refs: [{ path: join(t.r.dir, 'packages') }] }, 'owner');
    release();
    return pending;
  }), /仓库主目录不在当前主题的引用范围内|仓库不在当前主题的引用目录范围内/);
  assert.equal(existsSync(join(t.topic.dir, 'tmp', 'shrunk')), false);
  assert.throws(() => t.r.git('rev-parse', '--verify', 'refs/heads/shrunk'));
});
test('an unreadable directory reference in another topic does not fail inventory', { timeout: 30_000 }, async (suite) => {
  const t = await fixtureHost();
  suite.after(() => t.stop());
  const made = await t.create('normal');
  const unrelated = realpathSync(testDirectory('unrelated-ref-'));
  t.topics.create({ title: 'Unrelated with a temporarily inaccessible reference', refs: [{ path: unrelated }] });
  chmodSync(unrelated, 0);
  try {
    const items = await t.list([made.path]);

    assert.equal(items[0]?.action, 'removable', items[0]?.reasons.join('；'));
  } finally {
    chmodSync(unrelated, 0o700);
  }
});

test('an unreadable loose main ref does not authorize reclamation using an earlier packed tip', { timeout: 30_000 }, async (suite) => {
  const t = await fixtureHost();
  suite.after(() => t.stop());
  a2a(t).live = () => [];
  const old = t.r.git('rev-parse', 'main');
  const made = await t.create('unmerged-now');
  t.commitAndMerge(made.path, 'feature.txt');
  const packed = t.r.git('rev-parse', 'main');
  assert.notEqual(old, packed);
  t.r.git('pack-refs', '--all', '--prune');
  t.r.git('reset', '--hard', old);
  const loose = join(t.r.dir, '.git/refs/heads/main');
  assert.equal(readFileSync(loose, 'utf8').trim(), old);
  chmodSync(loose, 0);
  try {
    assert.throws(() => t.r.git('rev-parse', '--verify', 'refs/heads/main'));
    const items = await t.list([made.path]);
    const id = await t.ask([made.path]);
    const outcome = await t.approve(id);

    assert.equal(items[0]?.action, 'kept');
    assert.equal(outcome.ok, false);
    assert.equal(existsSync(made.path), true);
  } finally {
    chmodSync(loose, 0o600);
  }
});

test('a dangling loose main symbolic ref does not authorize reclamation using an earlier packed tip', { timeout: 30_000 }, async (suite) => {
  const t = await fixtureHost();
  suite.after(() => t.stop());
  a2a(t).live = () => [];
  const old = t.r.git('rev-parse', 'main');
  const made = await t.create('unmerged-now');
  t.commitAndMerge(made.path, 'feature.txt');
  const packed = t.r.git('rev-parse', 'main');
  assert.notEqual(old, packed);
  t.r.git('pack-refs', '--all', '--prune');
  t.r.git('reset', '--hard', old);
  const loose = join(t.r.dir, '.git/refs/heads/main');
  assert.equal(readFileSync(loose, 'utf8').trim(), old);
  const saved = join(t.r.dir, '.git/main-fixture-backup');
  renameSync(loose, saved);
  symlinkSync('refs/heads/fixture-missing', loose);
  try {
    assert.throws(() => t.r.git('rev-parse', '--verify', 'refs/heads/main'));
    const items = await t.list([made.path]);
    const id = await t.ask([made.path]);
    const outcome = await t.approve(id);
    assert.equal(items[0]?.action, 'kept');
    assert.equal(outcome.ok, false);
    assert.equal(existsSync(made.path), true);
  } finally {
    rmSync(loose);
    renameSync(saved, loose);
  }
});
