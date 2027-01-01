import { realpathSync, statSync } from 'node:fs';
import { ArgsError, HttpError } from 'hostlet/sdk';
import type { Caller, Services } from 'hostlet/sdk';
import { repository, within } from './git.ts';
import type { Repository } from './git.ts';

export function realDirectory(path: string) {
  try {
    const dir = realpathSync.native(path);
    if (statSync(dir).isDirectory()) return dir;
  } catch { /* A removed or unavailable reference no longer grants access. */ }
}

export function repositoryScope(topics: Services['topics']) {
  const refs = ({ topicId }: Caller) => topicId ? topics.refsOf(topicId).flatMap(({ path }) => realDirectory(path) ?? []) : [];
  const subject = (dir: string | undefined, caller: Caller) => {
    const topic = 'topic:' + caller.topicId;
    if ((!dir || dir === topic) && caller.topicId) return { key: topic, dir: topic, git: false };
    const input = dir && realDirectory(dir);
    if (!input) throw new ArgsError('找不到工作目录');
    const roots = caller.member ? refs(caller) : [input];
    if (!roots.some((root) => within(root, input))) throw new HttpError(403, '仓库不在当前主题的引用目录范围内');
    let repo;
    try { repo = repository(input); }
    catch { return { key: input, dir: input, git: false }; }
    if (caller.member && !roots.some((root) => within(root, repo.dir))) {
      throw new HttpError(403, '仓库主目录不在当前主题的引用范围内');
    }
    return { ...repo, git: true };
  };
  const scoped = (dir: string, caller: Caller) => {
    const repo = subject(dir, caller);
    if (!repo.git) throw new ArgsError('worktree 仅适用于 Git 仓库');
    return repo;
  };
  return { refs, scoped, subject };
}

export function unmoved(before: Repository, now: Repository): Repository {
  if (now.key !== before.key || now.dir !== before.dir) throw new HttpError(409, '仓库在核对期间变了，请重试');
  return now;
}
