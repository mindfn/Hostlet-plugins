// The last synchronous Git calls in the plugin: `review.request` resolves its commits in `normalize`, which the host
// calls synchronously. This file goes once the host lets an operation resolve its input first (RFC 7.15, `Op.resolve`).
import { spawnSync } from 'node:child_process';
import { gitEnv, oid } from './git.ts';

const git = (dir: string, args: string[]) => spawnSync('git', ['-C', dir, ...args], { env: gitEnv(), encoding: 'utf8', timeout: 10_000 });

export function branchRef(dir: string, branch: string) {
  const ref = 'refs/heads/' + branch;
  if (!branch || git(dir, ['check-ref-format', ref]).status !== 0) throw new Error('目标分支名无效');
  return ref;
}
export function commitOf(dir: string, name: string) {
  const output = git(dir, ['rev-parse', '--verify', '--end-of-options', name + '^{commit}']);
  const commit = output.stdout?.trim() ?? '';
  return output.status === 0 && oid.test(commit) ? commit : undefined;
}
export const ancestor = (dir: string, old: string, next: string) => git(dir, ['merge-base', '--is-ancestor', old, next]).status === 0;
