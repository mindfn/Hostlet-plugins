// Worktree inspection shared by the plugin and the merge helper. Plain Node and Git: no host imports.
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, statSync, symlinkSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { ancestor, git, within } from './git.ts';

export interface Worktree {
  /** As Git records it. */
  path: string;
  head?: string;
  branch?: string;
  locked: boolean;
  /** The repository's main working tree (the first record). */
  main: boolean;
  bare: boolean;
}

/** Every worktree Git lists for the repository at `dir`, main working tree first. */
export function worktrees(dir: string): Worktree[] {
  const output = git(dir, ['worktree', 'list', '--porcelain', '-z']);
  if (output.status !== 0) throw new Error(output.stderr?.trim() || '无法列出 worktree');
  const out: Worktree[] = [];
  let current: Worktree | undefined;
  for (const line of output.stdout.split('\0')) {
    if (!line) { current = undefined; continue; }
    if (line.startsWith('worktree ')) {
      current = { path: line.slice('worktree '.length), locked: false, main: out.length === 0, bare: false };
      out.push(current);
    } else if (current) {
      if (line.startsWith('HEAD ')) current.head = line.slice(5);
      else if (line.startsWith('branch refs/heads/')) current.branch = line.slice('branch refs/heads/'.length);
      else if (line === 'locked' || line.startsWith('locked ')) current.locked = true;
      else if (line === 'bare') current.bare = true;
    }
  }
  return out;
}

const real = (path: string) => { try { return realpathSync.native(path); } catch { return undefined; } };

/**
 * Whether `node_modules` at the worktree root is the layout `linkDependencies` makes: at the top only `.bin` and `@*`
 * may be real folders, everything inside them and everything else is a link, and every link resolves into the main
 * working tree or this worktree. Returns the first offending entry, or undefined when the layout is acceptable.
 */
export function dependencyLayout(worktree: string, mainDir: string, movedFrom?: string): string | undefined {
  const root = join(worktree, 'node_modules');
  const top = lstatSync(root, { throwIfNoEntry: false });
  if (!top) return undefined;
  const linked = (path: string) => {
    const target = real(path);
    if (target) return within(mainDir, target) || within(worktree, target);
    // Set aside before removal: links into the worktree still name where it was.
    if (!movedFrom) return false;
    const named = resolve(dirname(path), readlinkSync(path));
    return within(movedFrom, named);
  };
  if (top.isSymbolicLink()) return linked(root) ? undefined : 'node_modules';
  if (!top.isDirectory()) return 'node_modules';
  for (const name of readdirSync(root)) {
    const path = join(root, name);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) {
      if (!linked(path)) return 'node_modules/' + name;
      continue;
    }
    if (!stat.isDirectory() || !(name === '.bin' || name.startsWith('@'))) return 'node_modules/' + name;
    for (const child of readdirSync(path)) {
      const inner = join(path, child);
      if (!lstatSync(inner).isSymbolicLink() || !linked(inner)) return `node_modules/${name}/${child}`;
    }
  }
  return undefined;
}

/**
 * Give a new worktree the main working tree's installed dependencies without copying them. Packages that resolve
 * into the main working tree itself (`file:` packages such as `@hostlet/adapter-kit`), and `.bin` commands that run
 * them, point at the same place in the new worktree so the candidate's own code is what runs.
 */
export function linkDependencies(mainDir: string, worktree: string) {
  const source = join(mainDir, 'node_modules');
  if (!statSync(source, { throwIfNoEntry: false })?.isDirectory()) return;
  const installed = realpathSync.native(source);
  const local = (path: string) => {
    const target = real(path);
    return target && within(mainDir, target) && !within(installed, target) ? join(worktree, relative(mainDir, target)) : undefined;
  };
  const link = (target: string, path: string) => {
    const isDir = statSync(target, { throwIfNoEntry: false })?.isDirectory() ?? false;
    if (!isDir && process.platform === 'win32') return;
    symlinkSync(target, path, isDir ? 'junction' : 'file');
  };
  const destination = join(worktree, 'node_modules');
  mkdirSync(destination);
  for (const name of readdirSync(source)) {
    const path = join(source, name);
    const stat = lstatSync(path);
    const container = stat.isDirectory() && (name === '.bin' || name.startsWith('@'));
    const children = container ? readdirSync(path) : [];
    if (container && (name === '.bin' || children.some((child) => local(join(path, child))))) {
      mkdirSync(join(destination, name));
      for (const child of children) link(local(join(path, child)) ?? join(path, child), join(destination, name, child));
      continue;
    }
    link(local(path) ?? path, join(destination, name));
  }
}

/** Reasons the worktree holds work that removing it would lose. Every Git call avoids optional locks. */
export function unsaved(worktree: string, mainDir: string, locked: boolean, movedFrom?: string): string[] {
  const reasons: string[] = [];
  if (locked) reasons.push('已用 git worktree lock 锁定');
  const status = git(worktree, ['status', '--porcelain', '-z', '--untracked-files=all', '--ignored']);
  if (status.status !== 0) return [...reasons, '无法读取工作区状态'];
  let changed = false, dependencies = false;
  for (const entry of status.stdout.split('\0')) {
    if (!entry) continue;
    if (!entry.startsWith('!! ')) { changed = true; continue; }
    const path = entry.slice(3).replace(/\/$/, '');
    // Ignored entries inside node_modules are judged together by the layout rule.
    if (path === 'node_modules' || path.startsWith('node_modules/')) dependencies = true;
    else reasons.push('有被忽略的内容：' + path);
  }
  const bad = dependencies ? dependencyLayout(worktree, mainDir, movedFrom) : undefined;
  if (bad) reasons.push('依赖目录不是生成的链接布局：' + bad);
  if (changed) reasons.push('有未提交或未跟踪的改动');
  const flags = git(worktree, ['ls-files', '-v', '-z']);
  if (flags.status !== 0) reasons.push('无法读取索引标记');
  else if (flags.stdout.split('\0').some((entry) => entry && (entry[0] === 'S' || entry[0] !== entry[0]!.toUpperCase()))) {
    reasons.push('有 skip-worktree 或 assume-unchanged 标记的文件');
  }
  return reasons;
}

/** Any other repository or checkout inside the worktree (a `.git` below its root), found without following links. */
export function nestedGit(worktree: string): string[] {
  const stack = [worktree];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return ['无法读取目录：' + relative(worktree, dir)]; }
    for (const entry of entries) {
      // Case-folded: on case-insensitive file systems Git also takes `.GIT` for a repository.
      if (entry.name.toLowerCase() === '.git') {
        if (dir !== worktree) return ['里面还有别的 Git 仓库或检出：' + relative(worktree, dir)];
        continue;
      }
      if (entry.isDirectory()) stack.push(join(dir, entry.name));
    }
  }
  return [];
}

/** Merged: the worktree's commit is already in the local or remote main. */
export function merged(mainDir: string, head: string | undefined) {
  return !!head && (ancestor(mainDir, head, 'refs/heads/main') || ancestor(mainDir, head, 'refs/remotes/origin/main'));
}

export interface Instance {
  gitdir: string;
  ino: number;
  birth: number;
}

/** What tells this worktree apart from one later recreated at the same path (Git reuses the gitdir name). */
export function instanceOf(worktree: string): Instance | undefined {
  const output = git(worktree, ['rev-parse', '--absolute-git-dir']);
  const gitdir = output.status === 0 ? output.stdout.trim() : '';
  const stat = gitdir ? statSync(gitdir, { throwIfNoEntry: false }) : undefined;
  return stat ? { gitdir, ino: stat.ino, birth: stat.birthtimeMs } : undefined;
}

/** Hours since Git last touched the worktree's index or HEAD. */
export function idleHours(gitdir: string, now = Date.now()) {
  const times = ['index', join('logs', 'HEAD')].map((name) => statSync(join(gitdir, name), { throwIfNoEntry: false })?.mtimeMs ?? 0);
  return (now - Math.max(...times)) / 3_600_000;
}

/**
 * How many open paths (working directories and files) of any process fall in each folder, from one `lsof` scan.
 * A folder maps to `undefined` when its path cannot be matched reliably against `lsof` output (lsof escapes control
 * characters, backslashes and, depending on locale, non-ASCII bytes); the whole result is `undefined` when this
 * platform cannot tell. Callers keep what they cannot check.
 */
export function holders(folders: string[]): Map<string, number | undefined> | undefined {
  if (process.platform === 'win32') return undefined;
  const output = spawnSync('lsof', ['-n', '-w', '-Fn'], { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, timeout: 60_000 });
  // Anything but a clean, complete scan is "cannot tell".
  if (output.error || output.signal || output.status !== 0 || !output.stdout) return undefined;
  const plain = (path: string) => /^[\x20-\x5b\x5d-\x7e]+$/.test(path);
  const counts = new Map<string, number | undefined>(folders.map((folder) => [folder, plain(folder) ? 0 : undefined]));
  for (const line of output.stdout.split('\n')) {
    if (line[0] !== 'n') continue;
    const name = line.slice(1);
    for (const folder of folders) {
      const count = counts.get(folder);
      if (count !== undefined && (name === folder || name.startsWith(folder + sep))) counts.set(folder, count + 1);
    }
  }
  return counts;
}

/** Worktrees of this repository whose commit arrived with the update old → next: merged now, not before. */
export function mergedBy(dir: string, old: string, next: string): Worktree[] {
  return worktrees(dir).filter((tree) => !tree.main && !tree.bare && tree.head
    && ancestor(dir, tree.head, next) && !ancestor(dir, tree.head, old));
}
