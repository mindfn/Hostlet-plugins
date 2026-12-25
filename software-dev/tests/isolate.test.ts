import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { test } from 'node:test';
import { testDirectory } from '../../../hostlet/tests/helpers.ts';
import { gitDirs, publishedAt, refAt, repository } from '../src/git.ts';
import { asideFor, setAside, settle } from '../src/isolate.ts';
import type { Aside } from '../src/isolate.ts';
import { dependencyLayout, linkDependencies, unsaved, worktrees } from '../src/worktree.ts';
import { fixtureRepo } from './worktree-host.ts';

function fixture() {
  const r = fixtureRepo();
  const key = realpathSync.native(join(r.dir, '.git'));
  const add = (name: string, ...extra: string[]) => {
    const path = join(r.root, name);
    r.git(...extra, 'worktree', 'add', '-q', '-b', name, path, 'main');
    return { path, gitdir: gitDirs(path)!.gitdir };
  };
  const listed = async () => (await worktrees(r.dir)).slice(1).map((one) => one.path);
  const registered = (gitdir: string) => readFileSync(join(gitdir, 'gitdir'), 'utf8').trim();
  return { ...r, key, add, listed, registered };
}
const moveAside = ({ path, gitdir }: { path: string; gitdir: string }) => {
  const one = asideFor(path, gitdir);
  setAside(one);
  return one;
};

test('a worktree set aside is still the same worktree to Git, whether registered by an absolute or a relative path', async () => {
  const r = fixture();
  for (const [name, ...config] of [['absolute'], ['relative', '-c', 'worktree.useRelativePaths=true']] as [string, ...string[]][]) {
    const { path, gitdir } = r.add(name, ...config);
    if (name === 'relative') assert.match(r.registered(gitdir), /^\.\./, 'this Git writes relative registrations');
    const before = r.registered(gitdir);
    const one = moveAside({ path, gitdir });
    assert.equal(existsSync(path), false);
    assert.ok((await r.listed()).includes(one.aside), 'Git lists it where it is now');
    assert.equal(r.at(one.aside, 'status', '--porcelain'), '');
    assert.equal(await settle(one), 'home');
    assert.equal(r.registered(gitdir), before);
    // And Git removes it there as it would at home.
    const gone = moveAside({ path, gitdir });
    r.git('worktree', 'remove', gone.aside);
    assert.equal(await settle(gone), 'removed');
  }
  assert.deepEqual(await r.listed(), []);
});

test('a worktree that cannot be moved stays as it was', async () => {
  const r = fixture();
  const { path, gitdir } = r.add('stays');
  const before = r.registered(gitdir), one = asideFor(path, gitdir);
  chmodSync(r.root, 0o500);
  try { assert.throws(() => setAside(one), /EACCES|EPERM/); } finally { chmodSync(r.root, 0o700); }
  assert.equal(await settle(one), 'home');
  assert.equal(r.registered(gitdir), before);
  assert.equal(r.at(path, 'status', '--porcelain'), '');
  // Back in its place but not in Git's books: not done yet, and the next try has only that to do.
  setAside(one);
  chmodSync(gitdir, 0o500);
  try { await assert.rejects(settle(one), /目录已在原处，Git 登记没能改回：EACCES/); } finally { chmodSync(gitdir, 0o700); }
  assert.deepEqual([existsSync(path), r.registered(gitdir)], [true, join(one.aside, '.git')]);
  assert.equal(await settle(one), 'home');
  assert.equal(r.registered(gitdir), before);
});

test('a worktree Git has registered anywhere else is neither moved away nor back, and its registration is left alone', async () => {
  const r = fixture();
  const away = realpathSync(testDirectory('away-'));
  for (const [name, ...config] of [['absolute'], ['relative', '-c', 'worktree.useRelativePaths=true']] as [string, ...string[]][]) {
    const { path, gitdir } = r.add(name, ...config);
    const drift = (to: string) => writeFileSync(join(gitdir, 'gitdir'), (name === 'relative' ? relative(gitdir, to) : to) + '\n');
    const refused = async (folder: string, what: () => unknown) => {
      // Another name, and the same name under another parent.
      for (const to of [join(r.root, 'elsewhere', '.git'), join(away, basename(folder), '.git')]) {
        drift(to);
        const written = r.registered(gitdir);
        await assert.rejects(async () => what(), (error: Error) => error.message === 'Git 登记指向 ' + join(to, '..'));
        assert.equal(r.registered(gitdir), written);
        assert.equal(r.at(folder, 'rev-parse', '--abbrev-ref', 'HEAD'), name, 'the folder is where it was');
      }
      drift(join(folder, '.git'));
    };
    await refused(path, () => moveAside({ path, gitdir }));
    const one = moveAside({ path, gitdir });
    await refused(one.aside, () => settle(one));
    await refused(one.aside, () => settle(one, true));
    assert.equal(await settle(one), 'home');
    assert.equal(r.at(path, 'status', '--porcelain'), '');
  }
});

test('a registration written through a link to the same folder is the same registration', async () => {
  const r = fixture();
  const { path, gitdir } = r.add('through');
  const link = join(realpathSync(testDirectory('link-')), 'root');
  symlinkSync(r.root, link);
  writeFileSync(join(gitdir, 'gitdir'), join(link, 'through', '.git') + '\n');
  const one = moveAside({ path, gitdir });
  assert.equal(r.registered(gitdir), join(link, basename(one.aside), '.git'));
  assert.equal(await settle(one), 'home');
  assert.equal(r.registered(gitdir), join(link, 'through', '.git'));
});

test('a worktree is never put back over what has taken its name', async () => {
  const r = fixture();
  // A name that looks like ours is a name like any other.
  const { path, gitdir } = r.add('taken.reclaiming-0123456789ab');
  const one = moveAside({ path, gitdir });
  mkdirSync(path);
  await assert.rejects(settle(one), /原路径已被占用/);
  assert.equal(r.at(one.aside, 'status', '--porcelain'), '', 'still a working worktree where it is');
  rmSync(path, { recursive: true });
  assert.equal(await settle(one), 'home');
  assert.equal(r.registered(gitdir), join(path, '.git'));
});

test('whenever the process dies, the next start finds the worktree and gives it its name back', async () => {
  const r = fixture();
  const at = async (name: string, stop: (one: Aside) => unknown) => {
    const { path, gitdir } = r.add(name);
    writeFileSync(join(path, 'draft.md'), 'draft\n');
    const one = moveAside({ path, gitdir });
    assert.equal(r.registered(gitdir), join(one.aside, '.git'), name);
    await stop(one);
    assert.equal(await settle(one), 'home', name);
    assert.equal(readFileSync(join(path, 'draft.md'), 'utf8'), 'draft\n', name);
    assert.equal(r.registered(gitdir), join(path, '.git'), name);
    assert.equal(await settle(one), 'home', name);
    assert.equal(r.at(path, 'status', '--porcelain'), '?? draft.md', name + ', and again');
  };
  // Not even the registration was written.
  await at('noted', (one) => settle(one));
  // The registration was written, the folder not yet moved; or the folder was back, the registration not yet.
  await at('named', ({ path, aside }) => renameSync(aside, path));
  await at('moved', () => {});
});

test('what an interrupted removal had begun to delete stays where it is', async () => {
  const r = fixture();
  const begun = r.add('begun');
  const one = moveAside(begun), { aside } = one;
  rmSync(join(aside, 'tracked.txt'));
  await assert.rejects(settle(one), /可能已删除一部分/);
  assert.equal(existsSync(begun.path), false);
  // Its own pointer already gone: nothing says this folder is that worktree, whoever thinks it was not touched.
  r.at(aside, 'checkout', '-q', '--', 'tracked.txt');
  rmSync(join(aside, '.git'));
  for (const intact of [false, true]) await assert.rejects(settle(one, intact), /可能已删除一部分/);
  assert.equal(existsSync(begun.path), false);
});

test('a worktree is given up as done only when it is certainly home or certainly gone', async () => {
  const r = fixture();
  // The folder gone and the registration not: Git was cut short, or someone else deleted it.
  const lost = r.add('lost'), one = moveAside(lost);
  rmSync(one.aside, { recursive: true });
  await assert.rejects(settle(one), /目录已不在，Git 登记还在，指向 \S+\/lost\.reclaiming-/);
  // Nor is a new worktree at the old path that one: it has a registration of its own.
  r.git('worktree', 'add', '-q', '--detach', lost.path, 'main');
  const own = gitDirs(lost.path)!.gitdir;
  assert.notEqual(own, lost.gitdir);
  await assert.rejects(settle(one), /目录已不在，Git 登记还在/);
  assert.equal(r.registered(own), join(lost.path, '.git'));
  assert.equal(r.registered(lost.gitdir), join(one.aside, '.git'));
  // Nor when the registration names the new one too.
  writeFileSync(join(lost.gitdir, 'gitdir'), join(lost.path, '.git') + '\n');
  await assert.rejects(settle(one), /目录已不在，Git 登记还在，指向 \S+\/lost$/);
  writeFileSync(join(lost.gitdir, 'gitdir'), join(one.aside, '.git') + '\n');
  r.git('worktree', 'prune');
  assert.equal(await settle(one), 'removed');

  // The registration gone and the folder not, under either name.
  const orphan = r.add('orphan'), two = moveAside(orphan);
  rmSync(orphan.gitdir, { recursive: true });
  await assert.rejects(settle(two), /Git 登记已不在，目录还留着/);
  renameSync(two.aside, orphan.path);
  await assert.rejects(settle(two), /Git 登记已不在，目录还留着/);
  // Something else at that path is not it.
  rmSync(orphan.path, { recursive: true });
  mkdirSync(orphan.path);
  assert.equal(await settle(two), 'removed');

  // A registration nobody can read says nothing.
  const dark = r.add('dark'), three = moveAside(dark);
  rmSync(join(dark.gitdir, 'gitdir'));
  mkdirSync(join(dark.gitdir, 'gitdir'));
  await assert.rejects(settle(three), /EISDIR/);
  assert.equal(existsSync(three.aside), true);
  assert.equal(existsSync(dark.path), false);

  // Moved by hand since, with Git: the worktree and its registration agree, so there is nothing left to do.
  const moved = r.add('moved'), four = moveAside(moved);
  const chosen = join(r.root, 'chosen');
  r.git('worktree', 'move', four.aside, chosen);
  assert.equal(await settle(four), 'home');
  assert.equal(r.registered(moved.gitdir), join(chosen, '.git'));
});

test('links to the worktree\'s own packages are judged where it is now, and may not lead out of it', async () => {
  const r = fixture();
  const { path, gitdir } = r.add('linked');
  linkDependencies(r.dir, path);
  const { aside } = moveAside({ path, gitdir });
  assert.equal(existsSync(join(aside, 'node_modules/@scope/local')), false, 'the link names the old path');
  assert.deepEqual(await unsaved(aside, r.dir, false, path), []);
  // Whatever takes the old name meanwhile makes no difference.
  mkdirSync(path);
  assert.equal(dependencyLayout(aside, r.dir, path), undefined);
  rmSync(path, { recursive: true });
  const outside = realpathSync(testDirectory('outside-'));
  symlinkSync(join(path, 'packages/local'), join(aside, 'node_modules/through'));
  assert.equal(dependencyLayout(aside, r.dir, path), undefined);
  rmSync(join(aside, 'packages/local'), { recursive: true });
  symlinkSync(outside, join(aside, 'packages/local'));
  assert.match(dependencyLayout(aside, r.dir, path)!, /node_modules\//);
});

test('a repository is identified from its files exactly as Git identifies it', () => {
  const r = fixture();
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'protocol.file.allow=always', '-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const at = (name: string) => join(r.root, name);
  r.add('linked');
  git(r.root, 'clone', '-q', '--bare', r.dir, at('bare.git'));
  git(at('bare.git'), 'worktree', 'add', '-q', '--detach', at('from-bare'), 'main');
  git(r.root, 'clone', '-q', '--separate-git-dir', at('apart.git'), r.dir, at('apart'));
  git(at('apart'), 'worktree', 'add', '-q', '--detach', at('from-apart'), 'main');
  git(r.root, 'clone', '-q', r.dir, at('super'));
  git(at('super'), 'submodule', '--quiet', 'add', r.dir, 'sub');
  mkdirSync(at('tree'));
  git(r.root, 'clone', '-q', r.dir, at('moved'));
  git(at('moved'), 'config', 'core.worktree', at('tree'));
  symlinkSync(r.dir, at('by-link'));
  for (const dir of [r.dir, join(r.dir, 'packages/local'), at('linked'), at('bare.git'), at('from-bare'), at('apart'), at('from-apart'),
    join(at('super'), 'sub'), at('moved'), at('by-link')]) {
    const [first] = git(dir, 'worktree', 'list', '--porcelain', '-z').split('\0');
    assert.deepEqual(repository(dir), {
      dir: realpathSync.native(first!.slice('worktree '.length)),
      key: realpathSync.native(git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir')),
    }, basename(dir));
  }
  assert.throws(() => repository(realpathSync(testDirectory('plain-'))), /找不到/);
});

test('origin/main vouches for a commit only while it can be read', async () => {
  const r = fixture();
  const repo = repository(r.dir);
  const head = r.git('rev-parse', 'main');
  assert.equal(await publishedAt(repo, head), undefined, 'no origin/main');
  r.git('update-ref', 'refs/remotes/origin/main', head);
  assert.equal(await publishedAt(repo, head), head);
  r.git('commit', '-q', '--allow-empty', '-m', 'local');
  assert.equal(await publishedAt(repo, r.git('rev-parse', 'main')), undefined, 'not pushed');
  r.git('pack-refs', '--all');
  assert.equal(await publishedAt(repo, head), head, 'packed');
  // A loose file nobody can read hides which tip is current: the packed one, perhaps older, must not answer for it.
  r.git('update-ref', 'refs/remotes/origin/main', r.git('rev-parse', 'main'));
  const loose = join(repo.key, 'refs/remotes/origin/main');
  chmodSync(loose, 0);
  try {
    assert.equal(refAt(repo.key, 'refs/remotes/origin/main'), undefined);
    assert.equal(await publishedAt(repo, head), undefined);
  } finally { chmodSync(loose, 0o600); }
});
