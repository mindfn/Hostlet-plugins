import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { Member } from 'hostlet/sdk';
import { testDirectory, until } from '../../../hostlet/tests/helpers.ts';
import { gitDirs } from '../src/git.ts';
import { asideFor, setAside } from '../src/isolate.ts';
import type { Aside } from '../src/isolate.ts';
import { linkDependencies } from '../src/worktree.ts';
import { devHost, installDev } from './dev-host.ts';
import { a2a, fixtureHost, fixtureRepo, holding, hook, realTool, withLsof, withTool } from './worktree-host.ts';

const ASIDE = '.reclaiming-';
type Left = Aside & { repo: string; topic: string };
type Host = Awaited<ReturnType<typeof fixtureHost>>;
const tmpOf = (t: Host) => join(realpathSync.native(t.topic.dir), 'tmp');
/** Where a worktree is while it is set aside. */
const asideOf = (path: string) => {
  const parent = join(path, '..');
  const found = readdirSync(parent).filter((name) => join(parent, name).startsWith(path + ASIDE));
  assert.equal(found.length, 1, 'set aside once: ' + found.join());
  return join(parent, found[0]!);
};
const quiet = async (suite: { after(fn: () => unknown): void }) => {
  const t = await fixtureHost();
  suite.after(() => t.stop());
  a2a(t).live = () => [];
  return t;
};
/** Nothing of a removal is left: the worktree is at its own path, registered there, and works. */
const atHome = (t: Host, path: string) => {
  assert.deepEqual(readdirSync(join(path, '..')).filter((name) => name.includes(ASIDE)), []);
  assert.equal(readFileSync(join(gitDirs(path)!.gitdir, 'gitdir'), 'utf8').trim(), join(path, '.git'));
  t.r.at(path, 'status', '--porcelain');
};

test('while a worktree is checked and removed nothing on the host can reach it by its path', { timeout: 90_000 }, async (suite) => {
  const t = await quiet(suite);
  const made = await t.create('away');
  t.commitAndMerge(made.path, 'a.txt');
  const resource = `res:topic/${t.topic.id}/tmp/away`;
  const again = () => t.entry.invoke('worktree.create', { dir: t.r.dir, name: 'away', branch: 'away-2' }, t.caller) as Promise<{ path: string }>;
  await assert.rejects(holding('git', ASIDE, async (ready, release) => {
    const pending = t.sweep([made.path]);
    await ready();
    const aside = asideOf(made.path);
    assert.throws(() => writeFileSync(join(made.path, 'draft.log'), 'draft\n'), /ENOENT/);
    // It still goes by the name people know, as being reclaimed; nobody else can take it, or that name.
    for (const items of [await t.list([made.path]), (await t.entry.invoke('worktree.list', {}, t.caller) as { items: { path: string }[] }).items]) {
      assert.deepEqual(items.map((one) => ({ ...one, idleHours: undefined })), [{ path: made.path, topic: t.topic.id, repo: t.r.dir, branch: 'away',
        head: t.r.git('rev-parse', 'away'), action: 'kept', reasons: ['正在回收'], idleHours: undefined }]);
    }
    // Members elsewhere learn nothing about it.
    const elsewhere = { member: t.ann, topicId: t.topics.create({ title: '别的主题', refs: [{ path: t.r.dir }] }).id };
    const seen = (await t.entry.invoke('worktree.list', { paths: [made.path] }, elsewhere) as { items: { topic: string | null; reasons: string[] }[] }).items;
    assert.deepEqual(seen.map((one) => [one.topic, one.reasons]), [[null, ['不是本主题引用仓库里的 worktree']]]);
    await assert.rejects(t.sweep([made.path], elsewhere), /只能回收所在主题 tmp\/ 下/);
    await assert.rejects(t.sweep([made.path]), /正在回收/);
    await assert.rejects(again(), /tmp\/away 正在回收/);
    await assert.rejects(t.entry.invoke('files.retain', { id: t.topic.id, resource, on: true }));
    // Someone who had already found their way in: what they leave is seen, and comes back with the worktree.
    writeFileSync(join(aside, 'draft.log'), 'draft\n');
    release();
    return pending;
  }), /away 停止：有被忽略的内容：draft.log/);
  assert.equal(readFileSync(join(made.path, 'draft.log'), 'utf8'), 'draft\n');
  atHome(t, made.path);
  // With the draft gone the same worktree goes, and its name is free again.
  rmSync(join(made.path, 'draft.log'));
  assert.deepEqual((await t.sweep([made.path])).removed, [made.path]);
  assert.deepEqual(readdirSync(tmpOf(t)), []);
  assert.equal((await again()).path, made.path);
});

test('a process that got in before the worktree was set aside is found there', { timeout: 60_000 }, async (suite) => {
  const t = await quiet(suite);
  const made = await t.create('occupied');
  const files = realpathSync(testDirectory('scan-'));
  const pid = join(files, 'pid');
  suite.after(() => { try { process.kill(Number(readFileSync(pid, 'utf8'))); } catch { /* already gone */ } });
  // The second scan is the last by the old path: the process enters right after it, and keeps its folder open.
  await assert.rejects(withLsof('echo x >> "$SCAN"\nif test "$(wc -l < "$SCAN")" -ne 2; then exec "$REAL" "$@"; fi\n'
    + 's=0; "$REAL" "$@" || s=$?\n(cd "$TREE" && exec /bin/sleep 60) </dev/null >/dev/null 2>&1 &\necho $! > "$PID_FILE"; sleep 0.2; exit $s',
    { SCAN: join(files, 'scan'), TREE: made.path, PID_FILE: pid, REAL: realTool('lsof') }, () => t.sweep([made.path])),
    /occupied 停止：有进程正在使用/);
  assert.ok(existsSync(pid), 'the process entered during the checks');
  atHome(t, made.path);
});

test('whatever stops a removal, the worktree gets its own name back', { timeout: 90_000 }, async (suite) => {
  const t = await quiet(suite);
  const made = await t.create('returns');
  t.commitAndMerge(made.path, 'r.txt');
  const service = t.host.runtime.get('storage.topicResources');
  const { marks } = service;
  suite.after(() => { service.marks = marks; });

  // A check that throws.
  service.marks = (...args) => {
    if (readdirSync(tmpOf(t)).some((name) => name.includes(ASIDE))) throw new Error('marks unavailable');
    return marks.apply(service, args);
  };
  await assert.rejects(t.sweep([made.path]), /returns 停止：marks unavailable/);
  service.marks = marks;
  atHome(t, made.path);

  // A keep mark on the folder above, put there while the content is checked.
  const parent = `res:topic/${t.topic.id}/tmp`;
  await assert.rejects(holding('git', ASIDE, async (ready, release) => {
    const pending = t.sweep([made.path]);
    await ready();
    await t.entry.invoke('files.retain', { id: t.topic.id, resource: parent, on: true });
    release();
    return pending;
  }), /returns 停止：有人保留或置顶了它/);
  await t.entry.invoke('files.retain', { id: t.topic.id, resource: parent, on: false });
  atHome(t, made.path);

  // A keep mark on the name it has for the moment, which it is about to lose.
  await assert.rejects(holding('git', ASIDE, async (ready, release) => {
    const pending = t.sweep([made.path]);
    await ready();
    const name = asideOf(made.path).slice(tmpOf(t).length + 1);
    await t.entry.invoke('files.retain', { id: t.topic.id, resource: `res:topic/${t.topic.id}/tmp/${name}`, on: true });
    release();
    return pending;
  }), /returns 停止：回收期间有人保留了临时目录 returns\.reclaiming-[0-9a-f]{12}，要继续保留请对原目录操作/);
  atHome(t, made.path);

  // A commit made where it is now, by someone who had it open.
  await assert.rejects(holding('git', ASIDE, async (ready, release) => {
    const pending = t.sweep([made.path]);
    await ready();
    t.r.at(asideOf(made.path), 'commit', '-q', '--allow-empty', '-m', 'late');
    release();
    return pending;
  }), /returns 停止：核对期间 worktree 已变/);
  atHome(t, made.path);
  t.r.at(made.path, 'reset', '-q', '--hard', 'HEAD~1');

  // Git refusing, before it deletes anything: something appeared after the last check.
  await assert.rejects(holding('git', 'worktree remove', async (ready, release) => {
    const pending = t.sweep([made.path]);
    await ready();
    writeFileSync(join(asideOf(made.path), 'late.md'), 'late\n');
    release();
    return pending;
  }), /returns 停止：[\s\S]*contains modified or untracked files/);
  assert.equal(readFileSync(join(made.path, 'late.md'), 'utf8'), 'late\n');
  atHome(t, made.path);
  rmSync(join(made.path, 'late.md'));

  // Git killed before it got to anything.
  await assert.rejects(withTool('git', 'case " $* " in *" worktree remove "*) kill -9 $$;; esac\nexec "$REAL" "$@"', { REAL: realTool('git') },
    () => t.sweep([made.path])), /returns 停止：git worktree remove 失败/);
  atHome(t, made.path);
  assert.deepEqual((await t.sweep([made.path])).removed, [made.path]);
});

test('a worktree Git has begun to delete, or whose name was taken, stays where it is and says so', { timeout: 90_000 }, async (suite) => {
  const t = await quiet(suite);
  const cut = await t.create('cut');
  await assert.rejects(withTool('git', 'case " $* " in *" worktree remove "*) for last; do :; done; /bin/rm "$last/tracked.txt"; kill -9 $$;; esac\nexec "$REAL" "$@"',
    { REAL: realTool('git') }, () => t.sweep([cut.path])), /cut 停止：[\s\S]*可能已删除一部分[\s\S]*请检查后处理：\S+\/cut\.reclaiming-[0-9a-f]{12}/);
  assert.equal(existsSync(cut.path), false);
  const cutAside = asideOf(cut.path);

  const taken = await t.create('taken');
  await assert.rejects(holding('git', ASIDE, async (ready, release) => {
    const pending = t.sweep([taken.path]);
    await ready();
    mkdirSync(taken.path);
    writeFileSync(join(taken.path, 'theirs.txt'), 'theirs\n');
    writeFileSync(join(asideOf(taken.path), 'draft.log'), 'draft\n');
    release();
    return pending;
  }), /taken 停止：有被忽略的内容：draft.log；回收中断，没能恢复原名（原路径已被占用），请检查后处理：\S+\/taken\.reclaiming-[0-9a-f]{12}/);
  assert.equal(readFileSync(join(taken.path, 'theirs.txt'), 'utf8'), 'theirs\n');
  const takenAside = asideOf(taken.path);
  assert.equal(t.r.at(takenAside, 'rev-parse', '--abbrev-ref', 'HEAD'), 'taken');

  // Git told, during the checks, that it is somewhere else: not removed, not moved, and the registration left alone.
  const strayed = await t.create('strayed');
  const away = realpathSync(testDirectory('away-'));
  await assert.rejects(holding('git', ASIDE, async (ready, release) => {
    const pending = t.sweep([strayed.path]);
    await ready();
    const aside = asideOf(strayed.path);
    writeFileSync(join(gitDirs(aside)!.gitdir, 'gitdir'), join(away, basename(aside), '.git') + '\n');
    release();
    return pending;
  }), /strayed 停止：核对期间 worktree 已变；回收中断，没能恢复原名（Git 登记指向 \S+\/away-/);
  const strayedAside = asideOf(strayed.path), strayedGit = join(gitDirs(strayedAside)!.gitdir, 'gitdir');
  assert.equal(readFileSync(strayedGit, 'utf8').trim(), join(away, basename(strayedAside), '.git'));
  assert.equal(t.r.at(strayedAside, 'status', '--porcelain'), '');
  writeFileSync(strayedGit, join(strayedAside, '.git') + '\n');

  // Told at once, and out of reach until someone has seen to it: neither they nor the name one is to have back.
  const notice = (aside: string) => t.host.runtime.get('notices').list().find((one) => one.key === `software-dev:worktrees:left:${aside}`);
  assert.match(notice(cutAside)!.text, /可能已删除一部分/);
  assert.match(notice(takenAside)!.text, /原路径已被占用/);
  for (const aside of [cutAside, takenAside]) {
    const [seen] = await t.list([aside]);
    assert.deepEqual([seen!.action, seen!.reasons.length, seen!.path], ['kept', 1, aside]);
    assert.match(seen!.reasons[0]!, /没能恢复原名/);
    await assert.rejects(t.sweep([aside]), /没有回收任何 worktree：[\s\S]*没能恢复原名/);
  }
  await assert.rejects(t.entry.invoke('worktree.create', { dir: t.r.dir, name: 'cut', branch: 'cut-2' }, t.caller), /tmp\/cut 原来的 worktree 回收中断/);

  // Reloading the plugin looks again: the one whose name is free and whole goes home, the other is reported.
  rmSync(taken.path, { recursive: true });
  await t.entry.invoke('host.plugin_reload', { name: 'software-dev' });
  await until(() => existsSync(taken.path), 'the worktree to come home');
  await until(() => !existsSync(takenAside), 'the set-aside name to go');
  assert.equal(readFileSync(join(taken.path, 'draft.log'), 'utf8'), 'draft\n');
  assert.equal(readFileSync(join(gitDirs(taken.path)!.gitdir, 'gitdir'), 'utf8').trim(), join(taken.path, '.git'));
  await until(() => !notice(takenAside), 'its notice to be withdrawn');
  await until(() => existsSync(strayed.path) && !notice(strayedAside), 'the one registered right again to come home');
  await until(() => !!notice(cutAside), 'the other to stay reported');
  assert.equal(existsSync(cutAside), true);
  const records = JSON.parse(readFileSync(join(t.home, 'data/software-dev/reclaiming.json'), 'utf8')) as { aside: string }[];
  assert.deepEqual(records.map((one) => one.aside), [cutAside]);
});

test('stopping the plugin waits for the removal under way, up to its receipt, and starts no more', { timeout: 60_000 }, async (suite) => {
  const t = await quiet(suite);
  const first = await t.create('first'), second = await t.create('second');
  const swept = await holding('git', 'worktree remove', async (ready, release) => {
    const pending = t.sweep([first.path, second.path]).then(() => 'done', (error: Error) => error.message);
    await ready();
    let reloaded = false;
    const reload = t.entry.invoke('host.plugin_reload', { name: 'software-dev' }).then(() => { reloaded = true; });
    await fetch(t.host.url + '/api/plugins');
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(reloaded, false, 'the new code does not start while the old one is removing');
    release();
    await reload;
    return pending;
  });
  assert.match(swept, /已回收 1 个：\S+\/first；\S+\/second 停止：插件正在停止/);
  assert.equal(existsSync(first.path), false);
  atHome(t, second.path);
  const last = JSON.parse(readFileSync(join(t.home, 'data', 'software-dev', 'sweeps.jsonl'), 'utf8').trim().split('\n').at(-1)!);
  assert.deepEqual(last.removed, [first.path]);
  assert.deepEqual((await t.sweep([second.path])).removed, [second.path], 'the reloaded plugin works');
});

/** A host whose last run ended with these worktrees set aside, not yet running the plugin again. */
async function interrupted(suite: TestContext, names: string[]) {
  const r = fixtureRepo();
  const t = await devHost({ install: false });
  suite.after(() => t.close());
  const topic = t.topics.create({ title: '中断恢复', refs: [{ path: r.dir }] });
  const tmp = join(realpathSync.native(topic.dir), 'tmp');
  mkdirSync(tmp, { recursive: true });
  const cut = (path: string) => {
    r.git('worktree', 'add', '-q', '--detach', path, 'main');
    linkDependencies(r.dir, path);
    const one = asideFor(path, gitDirs(path)!.gitdir);
    setAside(one);
    return { ...one, repo: realpathSync.native(join(r.dir, '.git')), topic: topic.id };
  };
  const left = names.map((name) => cut(join(tmp, name)));
  const file = join(t.home, 'data/software-dev/reclaiming.json');
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, JSON.stringify(left));
  const allHome = () => until(() => left.every((one) => existsSync(one.path) && !existsSync(one.aside)) && readFileSync(file, 'utf8').trim() === '[]', 'the worktrees to come home');
  return { ...t, r, topic, tmp, cut, left, file, allHome };
}

test('a starting host gives back what the last run had set aside, and nothing else', { timeout: 60_000 }, async (suite) => {
  const t = await interrupted(suite, ['mine']);
  // Another host sharing the repository may be removing this one right now.
  const theirs = t.cut(join(t.r.root, 'theirs'));
  // While it is looked at, it is being reclaimed: nothing else may touch it or take its name. The host does not wait.
  await holding('git', 'ls-files -d', async (ready, release) => {
    await installDev(t);
    await ready();
    const entry = t.host.runtime.get('entry'), [mine] = t.left;
    const who = { member: t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' }) as Member, topicId: t.topic.id };
    const { items } = await entry.invoke('worktree.list', {}, who) as { items: { path: string; reasons: string[] }[] };
    assert.deepEqual(items.map((one) => [one.path, one.reasons]), [[mine!.path, ['正在回收']]]);
    await assert.rejects(entry.invoke('worktree.create', { dir: t.r.dir, name: 'mine' }, who), /tmp\/mine 正在回收/);
    await assert.rejects(entry.invoke('worktree.sweep', { paths: [mine!.path] }, who), /正在回收/);
    assert.deepEqual(await entry.invoke('worktree.reclaim', {}), { removed: [], branches: [], failures: [] });
    release();
  });
  await t.allHome();
  const { path } = t.left[0]!;
  assert.equal(execFileSync(join(path, 'node_modules/.bin/local-cli'), { encoding: 'utf8' }).trim(), 'main checkout');
  const items = (await t.host.runtime.get('entry').invoke('worktree.list', { scope: 'all', paths: [path] }) as { items: { action: string; reasons: string[] }[] }).items;
  assert.equal(items[0]!.action, 'removable', items[0]!.reasons.join());
  assert.equal(existsSync(theirs.aside), true);
  assert.equal(existsSync(theirs.path), false);
});

test('what a starting host cannot give back stays recorded and untouched until it is settled', { timeout: 90_000 }, async (suite) => {
  const t = await interrupted(suite, ['cut', 'taken', 'lost', 'drifted', 'fine']);
  const [cut, taken, lost, drifted, fine] = t.left as [Left, Left, Left, Left, Left];
  rmSync(join(cut.aside, 'tracked.txt'));
  t.r.git('worktree', 'add', '-q', '--detach', taken.path, 'main');
  rmSync(lost.aside, { recursive: true });
  // Git is told of a folder that is there, in the topic's own tmp/, and is no worktree.
  const astray = join(t.tmp, 'astray');
  mkdirSync(astray);
  const register = (one: Left, at: string) => writeFileSync(join(one.gitdir, 'gitdir'), join(at, '.git') + '\n');
  register(drifted, astray);
  const recorded = () => (JSON.parse(readFileSync(t.file, 'utf8')) as Left[]).map((one) => one.aside);
  const notices = () => t.host.runtime.get('notices').list().filter((one) => one.key?.startsWith('software-dev:worktrees:left:'));

  await installDev(t);
  // One that cannot be given back does not keep the others from it.
  await until(() => existsSync(fine.path) && recorded().length === 4, 'the last to come home');
  const stay = [cut, taken, lost, drifted];
  assert.deepEqual(recorded(), stay.map((one) => one.aside));
  for (const [one, why] of [[cut, /可能已删除一部分/], [taken, /原路径已被占用/], [lost, /目录已不在，Git 登记还在/], [drifted, /Git 登记指向 /]] as const) {
    assert.match(notices().find((notice) => notice.key!.endsWith(one.aside))!.text, why);
  }

  // The same run of the host leaves them alone, however it is asked.
  const entry = t.host.runtime.get('entry');
  const who = { member: t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' }) as Member, topicId: t.topic.id };
  const files = () => [cut, taken, drifted].map((one) => [readdirSync(one.aside).sort().join(), readFileSync(join(one.gitdir, 'gitdir'), 'utf8')]);
  const before = files();
  // Each is listed where it was left, wherever Git has it registered: with its topic, by name, and for the owner.
  const head = t.r.git('rev-parse', 'main'), repo = t.r.dir;
  type Listed = { path: string; topic: string | null; repo: string; branch: string | null; head: string | null; action: string; reasons: string[] };
  const list = async (args: object, from: object = who) => (await entry.invoke('worktree.list', args, from) as { items: Listed[] }).items;
  const byPath = (a: { path: string }, b: { path: string }) => a.path < b.path ? -1 : 1;
  const left = stay.map((one) => ({ path: one.aside, topic: t.topic.id, repo, branch: null, head, action: 'kept' })).sort(byPath);
  for (const [args, from] of [[{}, who], [{ paths: stay.map((one) => one.aside) }, who], [{ scope: 'all' }, {}]] as const) {
    const items = await list(args, from);
    const seen = items.filter((item) => stay.some((one) => one.aside === item.path)).sort(byPath);
    assert.deepEqual(seen.map(({ path, topic, repo, branch, head, action }) => ({ path, topic, repo, branch, head, action })), left);
    for (const item of seen) assert.match(item.reasons.join(), /^回收中断，没能恢复原名[^；]+$/);
    assert.equal(items.some((item) => item.path === astray), false, 'and not where Git thinks it is');
  }
  const elsewhere = { ...who, topicId: t.topics.create({ title: '别的主题', refs: [{ path: t.r.dir }] }).id };
  assert.deepEqual(await list({}, elsewhere), []);
  assert.deepEqual((await list({ paths: [drifted.aside] }, elsewhere)).map((item) => [item.topic, item.reasons]), [[null, ['不是本主题引用仓库里的 worktree']]]);
  for (const one of stay) await assert.rejects(entry.invoke('worktree.sweep', { paths: [one.aside] }, who), /没能恢复原名/);
  const create = (name: string) => entry.invoke('worktree.create', { dir: t.r.dir, name }, who) as Promise<{ path: string }>;
  for (const name of ['cut', 'drifted']) await assert.rejects(create(name), new RegExp(`tmp/${name} 原来的 worktree 回收中断`));
  // A name nothing can come home to is free, and what is at `taken` now is a worktree like any other.
  assert.equal((await create('lost')).path, lost.path);
  // Even when Git has the lost one registered there too: the new one is listed as what it is.
  t.r.at(lost.path, 'commit', '-q', '--allow-empty', '-m', 'new');
  register(lost, lost.path);
  const [fresh] = await list({ paths: [lost.path] });
  assert.deepEqual([fresh!.branch, fresh!.head], ['lost', t.r.at(lost.path, 'rev-parse', 'HEAD')]);
  assert.doesNotMatch(fresh!.reasons.join(), /回收中断/);
  assert.match((await list({ paths: [lost.aside] }))[0]!.reasons.join(), /^回收中断/);
  register(lost, lost.aside);
  const old = (Date.now() - 48 * 3_600_000) / 1000;
  for (const gitdir of [...stay.map((one) => one.gitdir), ...[taken, fine].map((one) => gitDirs(one.path)!.gitdir)]) {
    for (const file of ['index', 'logs/HEAD']) utimesSync(join(gitdir, file), old, old);
  }
  const { removed, failures } = await entry.invoke('worktree.reclaim', {}) as { removed: string[]; failures: string[] };
  assert.deepEqual([removed.sort(), failures], [[fine.path, taken.path], []]);
  assert.deepEqual(files(), before);
  assert.deepEqual(recorded(), stay.map((one) => one.aside));

  // Seen to by hand, the next start finds them settled, forgets them and takes its notices back.
  t.r.at(cut.aside, 'checkout', '-q', '--', 'tracked.txt');
  register(drifted, drifted.aside);
  t.r.git('worktree', 'prune');
  await entry.invoke('host.plugin_reload', { name: 'software-dev' });
  await until(() => !recorded().length && !notices().length, 'everything to be settled');
  for (const one of [cut, taken, drifted]) assert.equal(t.r.at(one.path, 'status', '--porcelain'), '', one.path);
});

test('what was set aside comes home whatever has become of its topic and references', { timeout: 60_000 }, async (suite) => {
  const t = await interrupted(suite, ['unreferenced', 'also.reclaiming-0123456789ab']);
  t.topics.update(t.topic.id, { refs: [] }, 'owner');
  t.topics.archive(t.topic.id);
  assert.ok(t.topics.get(t.topic.id)!.archivedAt);
  await installDev(t);
  await t.allHome();
});

test('a worktree named like one set aside is a worktree like any other', { timeout: 60_000 }, async (suite) => {
  const t = await quiet(suite);
  const made = await t.create('plain.reclaiming-0123456789ab');
  t.commitAndMerge(made.path, 'p.txt');
  await assert.rejects(holding('git', ASIDE + '0123456789ab' + ASIDE, async (ready, release) => {
    const pending = t.sweep([made.path]);
    await ready();
    writeFileSync(join(asideOf(made.path), 'draft.log'), 'draft\n');
    release();
    return pending;
  }), /停止：有被忽略的内容：draft.log/);
  assert.equal(readFileSync(join(made.path, 'draft.log'), 'utf8'), 'draft\n');
  await t.entry.invoke('host.plugin_reload', { name: 'software-dev' });
  assert.equal((await t.list([made.path]))[0]!.reasons.join(), '有被忽略的内容：draft.log');
  rmSync(join(made.path, 'draft.log'));
  assert.deepEqual((await t.sweep([made.path])).removed, [made.path]);
  assert.deepEqual(JSON.parse(readFileSync(join(t.home, 'data/software-dev/reclaiming.json'), 'utf8')), []);
});

test('a create that cannot link dependencies is undone the same way', { timeout: 60_000 }, async (suite) => {
  const t = await quiet(suite);
  // Linking stops half-way: `.bin` is there as a folder of our own making, and nothing else is.
  hook(t.r.dir, 'mkdir -p node_modules');
  await assert.rejects(t.create('undone'), /接入依赖失败[\s\S]*已撤销新建的 worktree；分支 undone 保留（仍在起点提交）/);
  assert.deepEqual(readdirSync(tmpOf(t)), []);
  assert.deepEqual(t.r.git('worktree', 'list').split('\n').length, 1);
  assert.ok(t.r.git('rev-parse', '--verify', 'refs/heads/undone'));
});

test('the host answers while a sweep or the daily run waits on Git or lsof, before and after setting aside', { timeout: 120_000 }, async (suite) => {
  const t = await quiet(suite);
  const slowest: Record<string, number> = {};
  for (const [tool, match] of [['lsof', 'tmp/'], ['lsof', ASIDE], ['git', 'worktree list'], ['git', ASIDE], ['git', 'worktree remove']] as const) {
    for (const how of ['sweep', 'reclaim'] as const) {
      const name = `${how}-${tool}-${match.replace(/\W/g, '')}`;
      const made = await t.create(name);
      const old = (Date.now() - 48 * 3_600_000) / 1000;
      for (const file of ['index', 'logs/HEAD']) utimesSync(join(gitDirs(made.path)!.gitdir, file), old, old);
      const { removed } = await holding(tool, match, async (ready, release) => {
        const pending = how === 'sweep' ? t.sweep([made.path]) : t.entry.invoke('worktree.reclaim', {}) as Promise<{ removed: string[] }>;
        await ready();
        const started = performance.now();
        assert.equal((await fetch(t.host.url + '/api/plugins')).status, 200);
        slowest[name] = Math.round(performance.now() - started);
        release();
        return pending;
      });
      assert.deepEqual(removed, [made.path], name);
    }
  }
  assert.ok(Object.values(slowest).every((ms) => ms < 1000), JSON.stringify(slowest));
});
