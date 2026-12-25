// Which repositories a caller may name: those their topic references.
import { realpathSync } from 'node:fs';
import { ArgsError, HttpError } from 'hostlet/sdk';
import type { Caller, Services } from 'hostlet/sdk';
import { repository, within } from './git.ts';
import type { Repository } from './git.ts';

export const locate = (dir: string): Repository => {
  try { return repository(dir); }
  catch { throw new ArgsError('dir 必须指向可读取的 Git 仓库'); }
};

/** Reads files only, so a check that has waited for Git can ask again without yielding. */
export function repositoryScope(topics: Services['topics']) {
  /** The real folders the caller's topic references. */
  const refs = ({ topicId }: Caller) => topicId ? topics.refsOf(topicId).flatMap(({ path }) => {
    try { return [realpathSync.native(path)]; } catch { return []; }
  }) : [];
  /** The repository at `dir`. For a member, the folder and the main working tree must both be inside the references. */
  const scoped = (dir: string, caller: Caller): Repository => {
    if (!caller.member) return locate(dir);
    const roots = refs(caller);
    let input: string;
    try { input = realpathSync.native(dir); } catch { throw new ArgsError('找不到仓库目录'); }
    if (!roots.some((root) => within(root, input))) throw new HttpError(403, '仓库不在当前主题的引用目录范围内');
    const repo = locate(input);
    if (!roots.some((root) => within(root, repo.dir))) throw new HttpError(403, '仓库主目录不在当前主题的引用范围内');
    return repo;
  };
  return { refs, scoped };
}

/** The same repository as before an asynchronous step, or an error: `dir` may have come to name another one. */
export function unmoved(before: Repository, now: Repository): Repository {
  if (now.key !== before.key || now.dir !== before.dir) throw new HttpError(409, '仓库在核对期间变了，请重试');
  return now;
}
