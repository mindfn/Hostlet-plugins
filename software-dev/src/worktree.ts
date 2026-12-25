// Worktree inspection shared by the plugin and the merge helper. Plain Node and Git: no host imports.
import { lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, statSync, symlinkSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { ancestor, broughtIn, git, gitDirs, headAt, main, originMain, refAt, run, within } from './git.ts';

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
export async function worktrees(dir: string): Promise<Worktree[]> {
  const output = await git(dir, ['worktree', 'list', '--porcelain', '-z']);
  if (output.status !== 0) throw new Error(output.stderr.trim() || '无法列出 worktree');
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
 * `home` is the worktree's own path, when it is somewhere else for now.
 */
export function dependencyLayout(worktree: string, mainDir: string, home = worktree): string | undefined {
  const root = join(worktree, 'node_modules');
  const top = lstatSync(root, { throwIfNoEntry: false });
  if (!top) return undefined;
  // Links into the worktree itself name its own path: follow them to where it is now.
  const linked = (path: string) => {
    const text = resolve(dirname(path), readlinkSync(path));
    const target = real(home !== worktree && within(home, text) ? join(worktree, relative(home, text)) : path);
    return !!target && (within(mainDir, target) || within(worktree, target));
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

const IGNORED_EXAMPLES = 3;

/** Reasons the worktree holds work that removing it would lose, from `git status --ignored` and `git ls-files -v`. */
export async function unsaved(worktree: string, mainDir: string, locked: boolean, home?: string): Promise<string[]> {
  const status = await git(worktree, ['status', '--porcelain', '-z', '--untracked-files=all', '--ignored']);
  const flags = await git(worktree, ['ls-files', '-v', '-z']);
  const reasons: string[] = [];
  if (locked) reasons.push('已用 git worktree lock 锁定');
  if (status.status !== 0) return [...reasons, '无法读取工作区状态'];
  let changed = false, dependencies = false, ignored = 0;
  const examples: string[] = [];
  for (const entry of status.stdout.split('\0')) {
    if (!entry) continue;
    if (!entry.startsWith('!! ')) { changed = true; continue; }
    const path = entry.slice(3).replace(/\/$/, '');
    // Ignored entries inside node_modules are judged together by the layout rule.
    if (path === 'node_modules' || path.startsWith('node_modules/')) dependencies = true;
    else if (++ignored <= IGNORED_EXAMPLES) examples.push(path);
  }
  // One reason however many files: a large checkout lists hundreds of thousands of ignored files.
  if (ignored) reasons.push('有被忽略的内容：' + examples.join('、') + (ignored > examples.length ? ` 等 ${ignored} 项` : ''));
  const bad = dependencies ? dependencyLayout(worktree, mainDir, home) : undefined;
  if (bad) reasons.push('依赖目录不是生成的链接布局：' + bad);
  if (changed) reasons.push('有未提交或未跟踪的改动');
  if (flags.status !== 0) reasons.push('无法读取索引标记');
  else if (flags.stdout.split('\0').some((entry) => entry && (entry[0] === 'S' || entry[0] !== entry[0]!.toUpperCase()))) {
    reasons.push('有 skip-worktree 或 assume-unchanged 标记的文件');
  }
  return reasons;
}

/** Any repository nested inside. */
export async function nestedGit(worktree: string): Promise<string[]> {
  const stack = [worktree];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return ['无法读取目录：' + relative(worktree, dir)]; }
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

/** The tips that decide "merged": local and remote main, read from the repository's files. */
export const mainTips = (common: string) => ({ main: refAt(common, main), origin: refAt(common, originMain) });
/** Both tips readable (each a commit or certainly absent): only then can "merged" be judged or confirmed. */
export const tipsReadable = (tips: ReturnType<typeof mainTips>) => tips.main !== undefined && tips.origin !== undefined;

/**
 * Merged: the worktree's commit is already in the local or remote main. Judged against tips read first from files,
 * so a later synchronous check can confirm main has not moved since.
 */
export async function merged(mainDir: string, common: string, head: string | undefined) {
  const tips = mainTips(common);
  // An unreadable side cannot vouch for "merged", and might hide a newer tip than the other one shows.
  if (!tipsReadable(tips)) return { merged: false, tips, unreadable: true };
  let yes = false;
  if (head) for (const tip of [tips.main, tips.origin]) if (tip && !yes) yes = await ancestor(mainDir, head, tip);
  return { merged: yes, tips, unreadable: false };
}

export interface Instance {
  gitdir: string;
  ino: number;
  birth: number;
}

/**
 * What tells this worktree apart from one later recreated at the same path (Git reuses the gitdir name), read from
 * files only: the `.git` pointer at its root, the admin folder's inode and birth time, and its HEAD.
 */
export function instanceOf(worktree: string): (Instance & { common: string; head: string | null }) | undefined {
  const dirs = gitDirs(worktree);
  const stat = dirs && statSync(dirs.gitdir, { throwIfNoEntry: false });
  if (!dirs || !stat) return undefined;
  return { gitdir: dirs.gitdir, ino: stat.ino, birth: stat.birthtimeMs, common: dirs.common, head: headAt(dirs.gitdir, dirs.common)?.head ?? null };
}

/** Hours since Git last touched the worktree's index or HEAD. */
export function idleHours(gitdir: string, now = Date.now()) {
  const times = ['index', join('logs', 'HEAD')].map((name) => statSync(join(gitdir, name), { throwIfNoEntry: false })?.mtimeMs ?? 0);
  return (now - Math.max(...times)) / 3_600_000;
}

/**
 * Whether any process has its working directory or an open file inside this folder, from `lsof +D` scoped to it
 * (not following links). True: it reported a file. False: lsof found nothing and said nothing (exit 1, both streams empty).
 * Undefined: cannot tell (a warning such as an unreadable subfolder, another status, no lsof, a path lsof would
 * escape). Callers keep what they cannot check.
 */
export async function inUse(folder: string): Promise<boolean | undefined> {
  if (process.platform === 'win32' || !/^[\x20-\x5b\x5d-\x7e]+$/.test(folder)) return undefined;
  // `-x f`: also descend into file systems mounted below the folder (+D skips them by default); links still are not followed.
  const { status, stdout, stderr } = await run('lsof', ['-n', '+w', '-Fn', '-x', 'f', '+D', folder]);
  // Any reported file is a use, whatever the status (lsof exits 1 with findings when the folder holds symlinks).
  if (stdout.split('\n').some((line) => line[0] === 'n')) return true;
  return status === 1 && !stdout && !stderr ? false : undefined;
}

/** Worktrees of this repository whose commit arrived with the update old → next: merged now, not before. */
export async function mergedBy(dir: string, old: string, next: string): Promise<Worktree[]> {
  const arrived = await broughtIn(dir, old, next);
  return (await worktrees(dir)).filter((tree) => !tree.main && !tree.bare && tree.head && arrived.has(tree.head));
}
