import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { testDirectory } from '../../../hostlet/tests/helpers.ts';
import { gitDirs, publishedAt, refAt, repository } from '../src/git.ts';
import { asideFor, putBack, setAside, settle } from '../src/isolate.ts';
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
  setAside(one, path);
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
    putBack(one);
    assert.equal(r.registered(gitdir), before);
    // And Git removes it there as it would at home.
    r.git('worktree', 'remove', moveAside({ path, gitdir }).aside);
    assert.equal(existsSync(gitdir), false);
  }
  assert.deepEqual(await r.listed(), []);
});

test('a worktree that cannot be moved, or whose registration names something else, stays registered as it was', () => {
  const r = fixture();
  const { path, gitdir } = r.add('stays');
  const before = r.registered(gitdir);
  chmodSync(r.root, 0o500);
  try { assert.throws(() => moveAside({ path, gitdir }), /EACCES|EPERM/); } finally { chmodSync(r.root, 0o700); }
  assert.equal(r.registered(gitdir), before);
  assert.equal(r.at(path, 'status', '--porcelain'), '');
  writeFileSync(join(gitdir, 'gitdir'), join(r.root, 'elsewhere', '.git') + '\n');
  assert.throws(() => moveAside({ path, gitdir }), /对不上/);
  assert.equal(existsSync(path), true);
});

test('a worktree is never put back over what has taken its name', () => {
  const r = fixture();
  // A name that looks like ours is a name like any other.
  const { path, gitdir } = r.add('taken.reclaiming-0123456789ab');
  const one = moveAside({ path, gitdir });
  mkdirSync(path);
  assert.throws(() => putBack(one), /原路径已被占用/);
  assert.equal(r.at(one.aside, 'status', '--porcelain'), '', 'still a working worktree where it is');
  rmSync(path, { recursive: true });
  // Reclaimed again from there, it still goes home by its own name.
  const again = asideFor(path, gitdir);
  setAside(again, one.aside);
  putBack(again);
  assert.equal(r.registered(gitdir), join(path, '.git'));
});

test('whenever the process dies, the next start finds the worktree and gives it its name back', async () => {
  const r = fixture();
  const at = async (name: string, stop: (one: Aside) => void) => {
    const { path, gitdir } = r.add(name);
    writeFileSync(join(path, 'draft.md'), 'draft\n');
    const one = moveAside({ path, gitdir });
    assert.equal(r.registered(gitdir), join(one.aside, '.git'), name);
    stop(one);
    await settle(one);
    assert.equal(readFileSync(join(path, 'draft.md'), 'utf8'), 'draft\n', name);
    assert.equal(r.registered(gitdir), join(path, '.git'), name);
    await settle(one);
    assert.equal(r.at(path, 'status', '--porcelain'), '?? draft.md', name + ', and again');
  };
  // Not even the registration was written.
  await at('noted', (one) => putBack(one));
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
  // Its own pointer already gone: nothing says this folder is that worktree.
  r.at(aside, 'checkout', '-q', '--', 'tracked.txt');
  rmSync(join(aside, '.git'));
  await assert.rejects(settle(one), /可能已删除一部分/);
  // The whole folder gone, and a new worktree at the old path: that one has a registration of its own.
  rmSync(aside, { recursive: true });
  const fresh = join(r.root, 'begun');
  r.git('worktree', 'add', '-q', '--detach', fresh, 'main');
  const own = gitDirs(fresh)!.gitdir;
  assert.notEqual(own, begun.gitdir);
  await settle(one);
  assert.equal(r.registered(own), join(fresh, '.git'));
  assert.equal(r.registered(begun.gitdir), join(aside, '.git'));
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
