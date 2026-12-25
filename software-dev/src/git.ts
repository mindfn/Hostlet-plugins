// Git for this plugin, for the host and for the merge helper alike. Two halves: questions answered from the repository's
// own files (synchronous, no process), and questions only Git can answer (always asynchronous). Nothing here blocks on a
// process. The merge helper installs a copy of this one file next to the hook, so it imports nothing of ours.
import { execFile } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export interface Repository {
  /** The main working tree, or the repository itself when it is bare. */
  dir: string;
  /** The real common Git folder: what tells one repository from another, whichever of its worktrees asks. */
  key: string;
}

export const main = 'refs/heads/main';
export const originMain = 'refs/remotes/origin/main';
export const oid = /^[0-9a-f]{40}$/;
const zero = '0'.repeat(40);

export function within(root: string, path: string) {
  const from = relative(root, path);
  return from !== '..' && !from.startsWith('..' + sep) && !isAbsolute(from);
}

// ── Asking Git: about commits and working trees, never blocking the event loop.

export const gitEnv = () => {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0' };
  // Git sets these in hooks. Each command below names its own checkout explicitly.
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE'] as const) delete env[key];
  return env;
};

/** `status` is null when the command never ran or a signal ended it. */
export interface Ran { status: number | null; stdout: string; stderr: string; error?: Error }

/** Run a command without blocking; resolves with its exit status and output, never rejects. */
export function run(command: string, args: string[]): Promise<Ran> {
  return new Promise((resolve) => {
    const child = execFile(command, args, { env: gitEnv(), encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const code = (error as { code?: unknown } | null)?.code;
        const status = !error ? 0 : typeof code === 'number' ? code : null;
        resolve({ status, stdout: stdout ?? '', stderr: stderr ?? '', ...(status === null && error ? { error } : {}) });
      });
    // Nothing is ever typed to it: whatever reads its input finds the end at once instead of waiting.
    child.stdin?.end();
  });
}

export const git = (dir: string, args: string[]) => run('git', ['-C', dir, ...args]);

async function result(dir: string, ...args: string[]) {
  const output = await git(dir, args);
  if (output.error) throw output.error;
  if (output.status !== 0) throw new Error(output.stderr.trim() || 'Git 查询失败');
  return output.stdout.trimEnd();
}

export async function branchRef(dir: string, branch: string) {
  const ref = 'refs/heads/' + branch;
  if (!branch || (await git(dir, ['check-ref-format', ref])).status !== 0) throw new Error('目标分支名无效');
  return ref;
}

export async function commitOf(dir: string, name: string) {
  const output = await git(dir, ['rev-parse', '--verify', '--end-of-options', name + '^{commit}']);
  const commit = output.stdout.trim();
  return output.status === 0 && oid.test(commit) ? commit : undefined;
}

export async function ancestor(dir: string, old: string, next: string) {
  return (await git(dir, ['merge-base', '--is-ancestor', old, next])).status === 0;
}

/** The exact signed commits that could authorize a local main update, in policy order. */
export async function candidates(dir: string, old: string, next: string): Promise<string[]> {
  if (!oid.test(old) || !oid.test(next) || old === zero || next === zero || old === next
      || await commitOf(dir, next) !== next || !await ancestor(dir, old, next)) return [];
  const commits = [next];
  const [parents, tree] = (await result(dir, 'show', '-s', '--format=%P%n%T', next)).split('\n') as [string, string];
  const [first, candidate, ...more] = parents.split(' ');
  if (first !== old || !candidate || more.length) return commits;
  const merge = await git(dir, ['merge-tree', '--write-tree', old, candidate]);
  if (merge.status === 0 && merge.stdout.trim() === tree) commits.push(candidate);
  return commits;
}

/** origin/main as it stands, if it already has this commit. */
export async function publishedAt({ dir, key }: Repository, commit: string) {
  const tip = refAt(key, originMain);
  return tip && await ancestor(dir, commit, tip) ? tip : undefined;
}

/** The commits an update old → next brought in. */
export async function broughtIn(dir: string, old: string, next: string): Promise<Set<string>> {
  return new Set((await result(dir, 'rev-list', next, '^' + old)).split('\n'));
}

// ── Reading a repository's own files: what a synchronous check may rely on without yielding.

const readText = (path: string) => { try { return readFileSync(path, 'utf8'); } catch { return undefined; } };
/** A file's text, `null` when it is certainly not there, `undefined` when it cannot be read. */
const readOrAbsent = (path: string): string | null | undefined => {
  // Judged by the entry itself: only a missing entry is absent. A symlink (dangling or not) or anything but a regular
  // file is something Git would not read the way we do, so it cannot be judged here.
  let entry;
  try { entry = lstatSync(path, { throwIfNoEntry: false }); } catch { return undefined; }
  if (!entry) return null;
  if (!entry.isFile()) return undefined;
  try { return readFileSync(path, 'utf8'); } catch { return undefined; }
};

/** Where the `.git` file at a worktree's root points, whether or not anything is there. */
export const pointerOf = (worktree: string) => {
  const pointer = readText(join(worktree, '.git'))?.match(/^gitdir: (.+)$/m)?.[1]?.trim();
  return pointer && resolve(worktree, pointer);
};
/** The worktree's admin folder and the repository's common folder, read from the `.git` file at its root. */
export function gitDirs(worktree: string): { gitdir: string; common: string } | undefined {
  const pointer = pointerOf(worktree);
  if (!pointer) return undefined;
  try {
    const gitdir = realpathSync.native(pointer);
    const commondir = readOrAbsent(join(gitdir, 'commondir'));
    if (commondir === undefined) return undefined;
    const common = realpathSync.native(resolve(gitdir, (commondir ?? '.').trim()));
    return { gitdir, common };
  } catch { return undefined; }
}

/** The repository key (real common folder) for any path inside a checkout, found by walking up to its `.git`. */
export function repoKeyOf(path: string): string | undefined {
  for (let dir = path; ; dir = dirname(dir)) {
    const marker = join(dir, '.git');
    const stat = statSync(marker, { throwIfNoEntry: false });
    if (stat?.isDirectory()) { try { return realpathSync.native(marker); } catch { return undefined; } }
    if (stat?.isFile()) return gitDirs(dir)?.common;
    // A bare repository is its own Git folder.
    if (statSync(join(dir, 'HEAD'), { throwIfNoEntry: false })?.isFile() && statSync(join(dir, 'objects'), { throwIfNoEntry: false })?.isDirectory()
        && statSync(join(dir, 'refs'), { throwIfNoEntry: false })?.isDirectory()) {
      try { return realpathSync.native(dir); } catch { return undefined; }
    }
    if (dirname(dir) === dir) return undefined;
  }
}

/**
 * A ref's commit from loose and packed refs. `null`: the ref is certainly not there. `undefined`: it cannot be read
 * here (an unreadable file, reftable, a symbolic chain), so callers keep what they cannot judge. Packed refs are
 * consulted only once the loose file is known to be absent: a packed tip may be older than an unreadable loose one.
 */
export function refAt(common: string, ref: string): string | null | undefined {
  try { if (statSync(join(common, 'reftable'), { throwIfNoEntry: false })) return undefined; } catch { return undefined; }
  const loose = readOrAbsent(join(common, ref));
  if (loose === undefined) return undefined;
  if (loose !== null) return oid.test(loose.trim()) ? loose.trim() : undefined;
  const packed = readOrAbsent(join(common, 'packed-refs'));
  if (packed === undefined) return undefined;
  for (const line of (packed ?? '').split('\n')) {
    if (line.endsWith(' ' + ref)) {
      const commit = line.slice(0, 40);
      return oid.test(commit) ? commit : undefined;
    }
  }
  return null;
}

/**
 * The repository a folder belongs to. Its main working tree is the common folder without a trailing `/.git`, the rule
 * Git itself lists worktrees by, so bare repositories, submodules and `--separate-git-dir` come out as Git names them.
 */
export function repository(dir: string): Repository {
  const key = repoKeyOf(realpathSync.native(dir));
  if (!key) throw new Error('找不到这个目录所属的 Git 仓库');
  return { dir: basename(key) === '.git' ? dirname(key) : key, key };
}

const reflog = (key: string) => join(key, 'logs', main);

export function refLogSize(key: string) {
  return statSync(reflog(key), { throwIfNoEntry: false })?.size;
}

export function refLocked(key: string) {
  return statSync(join(key, main + '.lock'), { throwIfNoEntry: false }) !== undefined;
}

/** A committed ref update must also appear after the prepared transaction's reflog position. */
export function sawUpdate(key: string, old: string, next: string, offset: number, action?: string) {
  if (refLogSize(key) === undefined) return false;
  const prefix = old + ' ' + next + ' ';
  return readFileSync(reflog(key)).subarray(offset).toString().split('\n').some((line) => line.startsWith(prefix)
    && (action === undefined || line.slice(line.indexOf('\t') + 1).startsWith(action + ':')));
}

/** HEAD of one worktree read from its admin folder: a detached commit, or its branch resolved in the common folder. */
export function headAt(gitdir: string, common: string): { head: string; branch?: string } | undefined {
  const head = readText(join(gitdir, 'HEAD'))?.trim();
  if (!head) return undefined;
  if (oid.test(head)) return { head };
  const ref = head.match(/^ref: (refs\/heads\/.+)$/)?.[1];
  const commit = ref ? refAt(common, ref) : undefined;
  return commit ? { head: commit, branch: ref!.slice('refs/heads/'.length) } : undefined;
}
