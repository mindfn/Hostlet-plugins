import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Card, LiveTurn, Member } from 'hostlet/sdk';
import { mention, pauseTurnInput, testDirectory, until } from '../../../hostlet/tests/helpers.ts';
import { dependencyLayout, linkDependencies, mergedBy, unsaved, worktrees } from '../src/worktree.ts';
import { devHost } from './dev-host.ts';

/** A repository with installed dependencies, including a `file:` package with a command, as Hostlet has. */
function fixtureRepo() {
  const root = realpathSync(testDirectory('worktree-'));
  const dir = join(root, 'repo');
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

test('unsaved work is found even when Git is told to hide it', () => {
  const r = fixtureRepo();
  const wt = join(r.root, 'wt');
  r.git('worktree', 'add', '-b', 'wt', wt, 'main');
  linkDependencies(r.dir, wt);
  assert.deepEqual(unsaved(wt, r.dir, false), []);
  r.at(wt, 'config', 'status.showUntrackedFiles', 'no');
  writeFileSync(join(wt, 'draft.md'), 'draft\n');
  assert.match(unsaved(wt, r.dir, false).join(), /未提交或未跟踪/);
  r.at(wt, 'config', '--unset', 'status.showUntrackedFiles');
  execFileSync('rm', [join(wt, 'draft.md')]);
  writeFileSync(join(wt, 'debug.log'), 'log\n');
  assert.match(unsaved(wt, r.dir, false).join(), /被忽略的内容：debug.log/);
  execFileSync('rm', [join(wt, 'debug.log')]);
  for (const flag of ['--skip-worktree', '--assume-unchanged']) {
    r.at(wt, 'update-index', flag, 'tracked.txt');
    writeFileSync(join(wt, 'tracked.txt'), 'hidden change\n');
    assert.deepEqual(unsaved(wt, r.dir, false), ['有 skip-worktree 或 assume-unchanged 标记的文件'], flag);
    r.at(wt, 'update-index', flag.replace('--', '--no-'), 'tracked.txt');
    r.at(wt, 'checkout', '--', 'tracked.txt');
  }
  assert.deepEqual(unsaved(wt, r.dir, true), ['已用 git worktree lock 锁定']);
});

test('the merge helper names only worktrees the update brought into main', () => {
  const r = fixtureRepo();
  const old = r.git('rev-parse', 'main');
  r.git('worktree', 'add', '-b', 'stale', join(r.root, 'stale'), 'main');
  r.git('worktree', 'add', '-b', 'done', join(r.root, 'done'), 'main');
  writeFileSync(join(r.root, 'done', 'a.txt'), 'a\n');
  r.at(join(r.root, 'done'), 'add', 'a.txt');
  r.at(join(r.root, 'done'), 'commit', '-m', 'a');
  r.git('merge', '--ff-only', 'done');
  assert.deepEqual(mergedBy(r.dir, old, r.git('rev-parse', 'main')).map((tree) => tree.branch), ['done']);
});

async function fixtureHost() {
  const r = fixtureRepo();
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
  const id = await t.ask([made.path]);
  const outcome = await t.approve(id);
  assert.equal(outcome.ok, true, outcome.text);
  assert.equal(existsSync(made.path), false);
  assert.equal(worktrees(t.r.dir).length, 1);
  assert.equal(t.r.git('rev-parse', '--verify', 'refs/heads/task-a').length, 40, 'the branch is kept');
  const receipt = t.messages.page(t.topic.id, { limit: 200 }).find((m) => m.replyTo === id && m.from.kind === 'system');
  assert.match(receipt!.content, /已回收 1 个 worktree[\s\S]*branch -d task-a/);
  const log = readFileSync(join(t.home, 'data', 'software-dev', 'sweeps.jsonl'), 'utf8');
  assert.match(log, /task-a/);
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
