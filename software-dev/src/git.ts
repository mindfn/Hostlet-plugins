import { execFile, spawnSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export interface Repository {
  dir: string;
  key: string;
}

export const main = 'refs/heads/main';
export const oid = /^[0-9a-f]{40}$/;
const zero = '0'.repeat(40);

export function git(dir: string, args: string[], { timeout = 15_000 }: { timeout?: number } = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0' };
  // Git sets these in hooks. Each command below names its own checkout explicitly.
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE'] as const) delete env[key];
  return spawnSync('git', ['-C', dir, ...args], { env, encoding: 'utf8', timeout });
}

function result(dir: string, ...args: string[]) {
  const output = git(dir, args);
  if (output.error) throw output.error;
  if (output.status !== 0) throw new Error(output.stderr?.trim() || 'Git 查询失败');
  return output.stdout.trimEnd();
}

export function repository(dir: string): Repository {
  const inDir = realpathSync.native(dir);
  const common = result(inDir, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  const [first] = result(inDir, 'worktree', 'list', '--porcelain', '-z').split('\0');
  if (!first?.startsWith('worktree ')) throw new Error('找不到仓库的主工作区');
  return { dir: realpathSync.native(first.slice('worktree '.length)), key: realpathSync.native(common) };
}

export function within(root: string, path: string) {
  const from = relative(root, path);
  return from !== '..' && !from.startsWith('..' + sep) && !isAbsolute(from);
}

export function branchRef(dir: string, branch: string) {
  const ref = 'refs/heads/' + branch;
  if (!branch || git(dir, ['check-ref-format', ref]).status !== 0) throw new Error('目标分支名无效');
  return ref;
}

export function commitOf(dir: string, name: string) {
  const output = git(dir, ['rev-parse', '--verify', '--end-of-options', name + '^{commit}']);
  const commit = output.stdout?.trim();
  return output.status === 0 && commit && oid.test(commit) ? commit : undefined;
}

export function ancestor(dir: string, old: string, next: string) {
  return git(dir, ['merge-base', '--is-ancestor', old, next]).status === 0;
}

export function fromOrigin(dir: string, next: string) {
  if (!oid.test(next) || next === zero) return false;
  const remote = commitOf(dir, 'refs/remotes/origin/main');
  return !!remote && ancestor(dir, next, remote);
}

/** The exact signed commits that could authorize a local main update, in policy order. */
export function candidates(dir: string, old: string, next: string): string[] {
  if (!oid.test(old) || !oid.test(next) || old === zero || next === zero || old === next
      || commitOf(dir, next) !== next || !ancestor(dir, old, next)) return [];
  const commits = [next];
  const parents = result(dir, 'show', '-s', '--format=%P', next).split(' ');
  if (parents.length !== 2 || parents[0] !== old) return commits;
  const candidate = parents[1]!;
  const merge = git(dir, ['merge-tree', '--write-tree', old, candidate]);
  if (merge.status === 0 && merge.stdout.trim() === result(dir, 'show', '-s', '--format=%T', next)) commits.push(candidate);
  return commits;
}

const gitPath = (dir: string, path: string) => result(dir, 'rev-parse', '--path-format=absolute', '--git-path', path);

export function refLogSize(dir: string) {
  return statSync(gitPath(dir, 'logs/' + main), { throwIfNoEntry: false })?.size;
}

export function refLocked(dir: string) {
  return statSync(gitPath(dir, main + '.lock'), { throwIfNoEntry: false }) !== undefined;
}

/** A committed ref update must also appear after the prepared transaction's reflog position. */
export function sawUpdate(dir: string, old: string, next: string, offset: number, action?: string) {
  const path = gitPath(dir, 'logs/' + main);
  if (statSync(path, { throwIfNoEntry: false }) === undefined) return false;
  const log = readFileSync(path);
  const prefix = old + ' ' + next + ' ';
  return log.subarray(offset).toString().split('\n').some((line) => line.startsWith(prefix)
    && (action === undefined || line.slice(line.indexOf('\t') + 1).startsWith(action + ':')));
}

// ── Asynchronous Git, for code running inside the host. The synchronous `git()` above is for the merge helper and the
// hook, which are separate processes. Inside the host, nothing here blocks the event loop.

const gitEnv = () => {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0' };
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE'] as const) delete env[key];
  return env;
};

export interface Ran { status: number | null; stdout: string; stderr: string; error?: Error }

/** Run a command without blocking; resolves with its exit status and output, never rejects. */
export function run(command: string, args: string[], cwd?: string): Promise<Ran> {
  return new Promise((resolve) => {
    execFile(command, args, { env: gitEnv(), encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...(cwd ? { cwd } : {}) },
      (error, stdout, stderr) => {
        const code = (error as { code?: unknown } | null)?.code;
        const status = !error ? 0 : typeof code === 'number' ? code : null;
        resolve({ status, stdout: stdout ?? '', stderr: stderr ?? '', ...(status === null && error ? { error } : {}) });
      });
  });
}

export const gitAsync = (dir: string, args: string[]) => run('git', ['-C', dir, ...args]);

async function resultAsync(dir: string, ...args: string[]) {
  const output = await gitAsync(dir, args);
  if (output.error) throw output.error;
  if (output.status !== 0) throw new Error(output.stderr.trim() || 'Git 查询失败');
  return output.stdout.trimEnd();
}

export async function repositoryAsync(dir: string): Promise<Repository> {
  const inDir = await realpath(dir);
  const common = await resultAsync(inDir, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  const [first] = (await resultAsync(inDir, 'worktree', 'list', '--porcelain', '-z')).split('\0');
  if (!first?.startsWith('worktree ')) throw new Error('找不到仓库的主工作区');
  return { dir: await realpath(first.slice('worktree '.length)), key: await realpath(common) };
}

export async function commitOfAsync(dir: string, name: string) {
  const output = await gitAsync(dir, ['rev-parse', '--verify', '--end-of-options', name + '^{commit}']);
  const commit = output.stdout.trim();
  return output.status === 0 && oid.test(commit) ? commit : undefined;
}

export async function ancestorAsync(dir: string, old: string, next: string) {
  return (await gitAsync(dir, ['merge-base', '--is-ancestor', old, next])).status === 0;
}

export async function branchRefAsync(dir: string, branch: string) {
  const ref = 'refs/heads/' + branch;
  if (!branch || (await gitAsync(dir, ['check-ref-format', ref])).status !== 0) throw new Error('目标分支名无效');
  return ref;
}

export async function fromOriginAsync(dir: string, next: string) {
  if (!oid.test(next) || next === zero) return false;
  const remote = await commitOfAsync(dir, 'refs/remotes/origin/main');
  return !!remote && await ancestorAsync(dir, next, remote);
}

// ── Reading a repository's own files, for checks that must not yield: no child process at all.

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

/** The worktree's admin folder and the repository's common folder, read from the `.git` file at its root. */
export function gitDirs(worktree: string): { gitdir: string; common: string } | undefined {
  const pointer = readText(join(worktree, '.git'))?.match(/^gitdir: (.+)$/m)?.[1]?.trim();
  if (!pointer) return undefined;
  try {
    const gitdir = realpathSync.native(resolve(worktree, pointer));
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

/** HEAD of one worktree read from its admin folder: a detached commit, or its branch resolved in the common folder. */
export function headAt(gitdir: string, common: string): { head: string; branch?: string } | undefined {
  const head = readText(join(gitdir, 'HEAD'))?.trim();
  if (!head) return undefined;
  if (oid.test(head)) return { head };
  const ref = head.match(/^ref: (refs\/heads\/.+)$/)?.[1];
  const commit = ref ? refAt(common, ref) : undefined;
  return commit ? { head: commit, branch: ref!.slice('refs/heads/'.length) } : undefined;
}
