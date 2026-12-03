import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';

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
