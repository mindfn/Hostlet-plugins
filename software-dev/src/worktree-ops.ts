// worktree.create / worktree.list / worktree.sweep: isolated worktrees under a topic's tmp/, and their safe removal.
import { appendFileSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { join, relative } from 'node:path';
import { address, ArgsError, HttpError, object, topicPathResource } from 'hostlet/sdk';
import type { Caller, Card, Ctx, ExternalPluginContext, Home, Topic } from 'hostlet/sdk';
import { ancestor, branchRef, commitOf, fromOrigin, git, within } from './git.ts';
import type { Repository } from './git.ts';
import { holders, idleHours, instanceOf, linkDependencies, merged, mergedBy, nestedGit, unsaved, worktrees } from './worktree.ts';
import type { Instance } from './worktree.ts';

const STALE_HOURS = 24;
const NAG_HOURS = 7 * 24;
const SCHEDULE_KEY = 'software-dev:worktree-inventory';

export interface Item {
  path: string;
  topic: string | null;
  repo: string;
  branch: string | null;
  head: string | null;
  action: 'removable' | 'kept';
  reasons: string[];
  idleHours: number | null;
}

interface Found extends Item {
  mainDir: string;
  repoKey: string;
  instance?: Instance;
}

interface Snapshot { path: string; repo: string; head: string | null; gitdir: string; ino: number; birth: number }

interface Deps {
  home: Home;
  ext: ExternalPluginContext;
  scoped(dir: string, caller: Caller): Repository;
  locate(dir: string): Repository;
  roundOf(caller: Caller): string | undefined;
  /** The reviewed-merge receipt for this update, if the gate recorded one. */
  mergedReceipt(repo: string, old: string, next: string): { turnId?: string } | undefined;
}

const real = (path: string) => { try { return realpathSync.native(path); } catch { return undefined; } };
const text = { type: 'string', minLength: 1 } as const;
const paths = { type: 'array', items: text, minItems: 1, maxItems: 50 } as const;

export function worktreeOps(ctx: Ctx, { home, ext, scoped, locate, roundOf, mergedReceipt }: Deps) {
  const entry = ctx.get('entry'), topics = ctx.get('topics'), a2a = ctx.get('a2a'), cards = ctx.get('cards');
  const log = home.path('data', ext.id, 'sweeps.jsonl');

  /** Live topics with their real tmp/ folders and the repositories they reference (own and inherited). */
  const places = () => topics.list().flatMap((topic) => {
    if (topic.archivedAt !== null || topic.deletedAt !== null) return [];
    const dir = real(topic.dir);
    if (!dir) return [];
    const repos = new Map<string, Repository>();
    for (const { path } of topics.refsOf(topic.id)) {
      try { const repo = locate(path); repos.set(repo.key, repo); } catch { /* not a repository */ }
    }
    return [{ topic, dir, tmp: join(dir, 'tmp'), repos }];
  });

  /** Reasons the host's storage rules protect this path (kept, pinned, mounted, or holding another checkout). */
  const guarded = async (topicId: string, topicDir: string, path: string): Promise<string[]> => {
    if (!ctx.runtime.has('storage.topicResources')) return ['无法确认保留状态（存储服务未启用）'];
    const guard = await ctx.get('storage.topicResources').protection(topicId, topicPathResource(topicId, relative(topicDir, path)));
    if (!guard) return ['无法确认保留状态'];
    const reasons: string[] = [];
    if (guard.retained || guard.pinned) reasons.push('有人保留或置顶了它');
    if (guard.mounted) reasons.push('被其他主题挂载为引用');
    if (guard.protectedDescendant) reasons.push('里面有被保留、置顶或挂载的内容');
    if (guard.gitDescendant) reasons.push('里面还有别的 Git 仓库或检出');
    return reasons;
  };

  /**
   * Inspect worktrees. `topicId` limits to worktrees under that topic's tmp/; `paths` to those worktrees (idle time is
   * then not required); `exempt` is the one turn that may still be live in the owning topic (the requester's).
   */
  async function inventory({ topicId, only, exempt, processes = true }: { topicId?: string; only?: string[]; exempt?: string; processes?: boolean }): Promise<Found[]> {
    const all = places();
    const scope = topicId ? all.filter((place) => place.topic.id === topicId) : all;
    if (topicId && !scope.length) throw new HttpError(404, '找不到这个主题，或它已归档');
    const repos = new Map<string, Repository>();
    for (const place of scope) for (const [key, repo] of place.repos) repos.set(key, repo);
    const wanted = only && new Set(only.map((path) => real(path) ?? path));
    const found: Found[] = [];
    for (const repo of repos.values()) {
      let trees;
      try { trees = worktrees(repo.dir); } catch { continue; }
      for (const tree of trees) {
        if (tree.main || tree.bare) continue;
        const path = real(tree.path);
        if (!path || (wanted && !wanted.has(path))) continue;
        const owner = all.find((place) => within(place.tmp, path) && path !== place.tmp);
        if (topicId && owner?.topic.id !== topicId) continue;
        if (found.some((one) => one.path === path)) continue;
        const reasons: string[] = [];
        if (!owner) reasons.push('不在任何主题的 tmp/ 下（位置不合规，不会自动回收）');
        else if (!owner.repos.has(repo.key)) reasons.push('归属主题没有引用这个仓库');
        const instance = instanceOf(path);
        found.push({
          path, topic: owner?.topic.id ?? null, repo: repo.dir, mainDir: repo.dir, repoKey: repo.key,
          branch: tree.branch ?? null, head: tree.head ?? null, action: 'kept', reasons,
          idleHours: instance ? idleHours(instance.gitdir) : null, instance,
        });
        if (!instance) { reasons.push('读不到 worktree 的 Git 目录'); continue; }
        if (!merged(repo.dir, tree.head)) reasons.push('提交还没有合入 main');
        reasons.push(...unsaved(path, repo.dir, tree.locked));
        if (!only && (found.at(-1)!.idleHours ?? 0) < STALE_HOURS) reasons.push(`最近 ${STALE_HOURS} 小时内还在用`);
        if (owner) {
          const others = a2a.live(owner.topic.id).filter((turn) => turn.turnId !== exempt);
          if (others.length) reasons.push('归属主题有进行中的回合');
          if (ctx.runtime.has('background') && ctx.get('background').running(owner.topic.id).length) reasons.push('归属主题有在跑的后台作业');
          reasons.push(...await guarded(owner.topic.id, owner.dir, path));
        }
      }
    }
    const open = found.filter((one) => !one.reasons.length);
    if (processes && open.length) {
      const held = holders(open.map((one) => one.path));
      for (const one of open) one.reasons.push(...occupied(held, one.path));
    }
    for (const one of found) one.action = one.reasons.length ? 'kept' : 'removable';
    if (wanted) {
      for (const path of wanted) {
        if (!found.some((one) => one.path === path)) {
          found.push({ path, topic: null, repo: '', mainDir: '', repoKey: '', branch: null, head: null, action: 'kept',
            reasons: ['不是本主题引用仓库里的 worktree'], idleHours: null });
        }
      }
    }
    return found;
  }

  const occupied = (held: ReturnType<typeof holders>, path: string) => {
    const count = held?.get(path);
    return count === undefined ? ['无法确认是否有进程占用'] : count ? ['有进程正在使用其中的目录或文件'] : [];
  };

  /**
   * The last check before one removal, synchronous so nothing can change between it and `git worktree remove`:
   * the same worktree instance and commit as approved, nothing unsaved, merged, and no process inside.
   */
  /** What the worktree is now, read synchronously: everything but the host's protection. */
  const stillFree = (one: Found, at: string, bound: Snapshot, exempt: string | undefined, minIdle?: number): string | undefined => {
    const busy = occupied(holders([at]), at);
    if (busy.length) return busy.join('；');
    if (!same(identify(at), bound)) return '和批准时不是同一个 worktree 或提交已变';
    const tree = worktrees(one.mainDir).find((item) => !item.main && real(item.path) === at);
    if (!tree) return 'worktree 已不在';
    if (tree.head !== bound.head) return '提交已变';
    if (!merged(one.mainDir, tree.head)) return '提交还没有合入 main';
    if (minIdle !== undefined) {
      const instance = instanceOf(at);
      if (!instance || idleHours(instance.gitdir) < minIdle) return `最近 ${minIdle} 小时内还在用`;
    }
    // Ownership as the inventory judges it, read again now: still under a live topic's tmp/ that references this repository.
    const place = places().find((item) => item.topic.id === one.topic);
    if (!place || !within(place.tmp, at) || at === place.tmp) return '归属主题已不在或位置已变';
    if (!place.repos.has(one.repoKey)) return '归属主题已不再引用这个仓库';
    if (one.topic) {
      if (a2a.live(one.topic).some((turn) => turn.turnId !== exempt)) return '归属主题有进行中的回合';
      if (ctx.runtime.has('background') && ctx.get('background').running(one.topic).length) return '归属主题有在跑的后台作业';
    }
    const reasons = [...unsaved(at, one.mainDir, tree.locked), ...nestedGit(at)];
    return reasons.length ? reasons.join('；') : undefined;
  };

  /**
   * The last look and the removal. The host's full protection query (which also walks for Git checkouts) is the last
   * await; after it, everything runs synchronously at the worktree's own path up to `git worktree remove`: the
   * recorded keep marks as they are now, processes, the approved instance and commit, merge state, turns and jobs,
   * unsaved work and nested repositories.
   */
  const lookAndRemove = async (one: Found, bound: Snapshot, exempt: string | undefined, minIdle?: number): Promise<string | undefined> => {
    const owner = one.topic ? topics.get(one.topic) : undefined;
    const topicDir = owner && real(owner.dir);
    if (!owner || !topicDir) return '归属主题已不在';
    const first = await guarded(owner.id, topicDir, one.path);
    if (first.length) return first.join('；');
    const marks = markedNow(owner.id, topicDir, one.path);
    if (marks.length) return marks.join('；');
    const why = stillFree(one, one.path, bound, exempt, minIdle);
    if (why) return why;
    const out = git(one.mainDir, ['worktree', 'remove', one.path], { timeout: 120_000 });
    return out.status === 0 ? undefined : (out.stderr?.trim() || 'git worktree remove 失败');
  };

  /** The keep marks recorded right now, read synchronously from the host's storage rules. */
  const markedNow = (topicId: string, topicDir: string, path: string): string[] => {
    const service = ctx.runtime.has('storage.topicResources') ? ctx.get('storage.topicResources') : undefined;
    if (!service || typeof service.marks !== 'function') return ['无法确认保留状态（宿主不提供同步保留查询）'];
    const marks = service.marks(topicId, topicPathResource(topicId, relative(topicDir, path)));
    if (!marks) return ['无法确认保留状态'];
    const reasons: string[] = [];
    if (marks.retained || marks.pinned) reasons.push('有人保留或置顶了它');
    if (marks.mounted) reasons.push('被其他主题挂载为引用');
    if (marks.protectedDescendant) reasons.push('里面有被保留、置顶或挂载的内容');
    return reasons;
  };

  const shown = ({ mainDir: _m, repoKey: _k, instance: _i, ...item }: Found): Item => ({ ...item, idleHours: item.idleHours === null ? null : Math.floor(item.idleHours) });
  const snapshot = (one: Found): Snapshot | undefined => one.instance && {
    path: one.path, repo: one.repoKey, head: one.head, gitdir: one.instance.gitdir, ino: one.instance.ino, birth: one.instance.birth,
  };
  /** Synchronous identity check for approval binding: Git and the file system only. */
  const identify = (path: string): Snapshot | undefined => {
    const at = real(path);
    const instance = at && instanceOf(at);
    if (!at || !instance) return undefined;
    let repo: Repository;
    try { repo = locate(at); } catch { return undefined; }
    const tree = worktrees(repo.dir).find((one) => !one.main && real(one.path) === at);
    return tree && { path: at, repo: repo.key, head: tree.head ?? null, gitdir: instance.gitdir, ino: instance.ino, birth: instance.birth };
  };
  const keyOf = (list: string[]) => {
    const snaps = list.map(identify);
    return snaps.every(Boolean) ? JSON.stringify(snaps) : undefined;
  };
  const same = (a: Snapshot | undefined, b: Snapshot | undefined) => !!a && !!b && JSON.stringify(a) === JSON.stringify(b);
  const listed = (items: Found[]) => items.map((one) => `- ${one.path}：${one.reasons.join('；') || '可回收'}`).join('\n');

  ctx.effect(entry.group('worktree', '在主题 tmp/ 下建隔离 worktree，盘点并回收已合入的 worktree'));

  /**
   * Undo what a failed create left, as far as Git allows, and say what actually happened. The folder goes only with
   * a single --force (Git still refuses a locked worktree); the branch only if the folder went, the branch still points
   * at the commit it was made at, and Git agrees it is checked out nowhere.
   */
  const undo = (repo: Repository, path: string, ref: string, commit: string, made: Instance | undefined) => {
    const now = instanceOf(path);
    const tree = worktrees(repo.dir).find((one) => !one.main && (one.path === path || real(one.path) === path));
    if (!made || !now || !tree || JSON.stringify(now) !== JSON.stringify(made)) {
      return '无法确认现在的 worktree 就是本次建立的那个，目录和分支都保留，请检查后处理';
    }
    // Only what this call made, still on the commit it started from, with nothing anyone put in it.
    const left = [...unsaved(path, repo.dir, tree.locked), ...nestedGit(path)];
    if (tree.head !== commit) left.push('HEAD 已不是起点提交');
    if (left.length) return `新建的 worktree 未撤销（${left.join('；')}），目录和分支都保留，请检查后处理`;
    const removed = git(repo.dir, ['worktree', 'remove', path], { timeout: 120_000 });
    if (removed.status !== 0) return `新建的 worktree 未能撤销（${removed.stderr?.trim() || 'git worktree remove 失败'}），目录和分支都保留，请检查后处理`;
    // Branches are never deleted here (another process may already have moved it); say where it stands.
    const branch = ref.slice('refs/heads/'.length);
    const tip = commitOf(repo.dir, ref);
    return `已撤销新建的 worktree；分支 ${branch} 保留（${tip === commit ? '仍在起点提交' : tip ? '已指向 ' + tip.slice(0, 12) : '已不在'}），${branchHint(repo.dir, branch)}`;
  };

  ctx.effect(entry.op({
    name: 'worktree.create',
    about: '在当前主题的 tmp/ 下从主题引用的仓库建一个隔离 worktree 和新分支，并链接主仓已安装的依赖（仓内本地包指向新检出）。',
    input: object({
      dir: { ...text, description: '主题引用范围内的仓库目录' },
      name: { type: 'string', pattern: '^[a-z0-9][a-z0-9._-]{0,63}$', description: 'tmp/ 下的目录名' },
      branch: { ...text, description: '新分支名，省略时等于 name' },
      base: { ...text, description: '从哪个提交或分支开出，默认 main' },
    }, ['dir', 'name']),
    http: ['POST', '/api/plugins/software-dev/worktree/create'], agent: true,
    run({ dir, name, branch = name, base = 'main' }, caller) {
      if (!caller.topicId) throw new ArgsError('请从主题里建 worktree');
      const topic = topics.get(caller.topicId);
      if (!topic || topic.archivedAt !== null || topic.deletedAt !== null) throw new HttpError(409, '主题不可写');
      const repo = scoped(dir, caller);
      const topicDir = realpathSync.native(topic.dir);
      const expected = join(topicDir, 'tmp');
      mkdirSync(expected, { recursive: true });
      if (realpathSync.native(expected) !== expected) throw new HttpError(409, '主题的 tmp/ 指向主题目录以外，拒绝在那里建 worktree');
      const path = join(expected, name);
      if (lstatSync(path, { throwIfNoEntry: false })) throw new HttpError(409, `tmp/${name} 已存在`);
      // Git keeps registrations whose folder went missing; one at this path is someone's, not ours to replace.
      if (worktrees(repo.dir).some((one) => one.path === path || real(one.path) === path)) {
        throw new HttpError(409, `tmp/${name} 已有一条 worktree 登记（目录可能已移走），请先处理那条登记`);
      }

      const ref = branchRef(repo.dir, branch);
      if (commitOf(repo.dir, ref)) throw new HttpError(409, `分支 ${branch} 已存在`);
      const commit = commitOf(repo.dir, base);
      if (!commit) throw new ArgsError(`无法把 ${base} 解析成提交`);
      // A base that tracks node_modules brings its own; only an untracked one is linked from the main checkout.
      const tracked = git(repo.dir, ['ls-tree', '--name-only', commit, '--', 'node_modules']).stdout?.trim();
      const added = git(repo.dir, ['worktree', 'add', '-b', branch, path, commit], { timeout: 300_000 });
      if (added.status !== 0) {
        // Git said no: what is there now may be another process's work, so nothing is undone, only reported.
        const left = [
          ...(worktrees(repo.dir).some((one) => !one.main && (one.path === path || real(one.path) === path)) ? [`tmp/${name} 有 worktree 登记`] : []),
          ...(commitOf(repo.dir, ref) ? [`分支 ${branch} 存在`] : []),
        ];
        throw new HttpError(409, (added.stderr?.trim() || 'git worktree add 失败') + '；未做任何撤销' + (left.length ? `，现有：${left.join('、')}，请检查后处理` : ''));
      }
      // Git made it: remember exactly which registration, so an undo can only touch this one.
      const made = instanceOf(path);
      if (!tracked) {
        try { linkDependencies(repo.dir, path); } catch (error) {
          throw new HttpError(409, '接入依赖失败：' + (error as Error).message + '；' + undo(repo, path, ref, commit, made));
        }
      }
      return { path, branch, base, commit, dependencies: tracked ? 'tracked' : 'linked' };
    },
  }));

  ctx.effect(entry.op({
    name: 'worktree.list',
    about: '只读盘点主题 tmp/ 下的 worktree，逐个说明能否回收；不删除任何东西。',
    input: object({
      scope: { type: 'string', enum: ['topic', 'all'], description: '成员只能看所在主题（topic）' },
      paths: { ...paths, description: '只看这几个 worktree（此时不要求闲置 24 小时）' },
      notify: { type: 'boolean', description: '按主题发知会（仅日程与机主）' },
    }),
    http: ['POST', '/api/plugins/software-dev/worktree/list'], agent: true,
    async run({ scope, paths: only, notify }, caller) {
      if (caller.member && (scope === 'all' || notify)) throw new HttpError(403, '成员只能盘点所在主题，且不能发知会');
      const all = (scope ?? (caller.member ? 'topic' : 'all')) === 'all';
      if (!all && !caller.topicId) throw new ArgsError('请从主题里盘点，或传 scope: all');
      const found = await inventory({ topicId: all ? undefined : caller.topicId, only, exempt: roundOf(caller) });
      if (notify) inventoryNotice(found);
      return { items: found.map(shown) };
    },
  }));

  ctx.effect(entry.op({
    name: 'worktree.reclaim',
    about: '自动回收所有主题 tmp/ 下已合入、闲置超过 24 小时并通过全部检查的 worktree，按主题发知会。供日程和机主调用。',
    input: object({}),
    http: ['POST', '/api/plugins/software-dev/worktree/reclaim'],
    async run(_args, caller) {
      if (caller.member) throw new HttpError(403, 'worktree.reclaim 只给日程和机主');
      return autoReclaim('daily', await inventory({}));
    },
  }));

  // Called by the merge helper once `--apply` has pushed: the worktrees whose commits that update brought into main.
  // The update must be a recorded reviewed merge that origin already has; the merging turn is the one live turn allowed.
  ctx.effect(entry.op({
    name: 'worktree.merged',
    about: '复核合入推送成功后，回收这次更新带进 main、并通过全部检查的 worktree。由合入脚本调用。',
    input: object({ dir: text, old: text, new: text }, ['dir', 'old', 'new']),
    http: ['POST', '/api/plugins/software-dev/worktree/merged'],
    async run({ dir, old, new: next }, caller) {
      if (caller.member) throw new HttpError(403, 'worktree.merged 只给合入脚本');
      const repo = locate(dir);
      const receipt = mergedReceipt(repo.key, old, next);
      if (!receipt) throw new HttpError(404, '没有这次复核合入的回执');
      if (!fromOrigin(repo.dir, next)) throw new HttpError(409, 'origin/main 还没有这次合入，推送成功后再回收');
      const heads = new Map(mergedBy(repo.dir, old, next).flatMap((tree) => {
        const path = real(tree.path);
        return path && tree.head ? [[path, tree.head] as const] : [];
      }));
      if (!heads.size) return { removed: [], branches: [], failures: [] };
      const found = await inventory({ only: [...heads.keys()], exempt: receipt.turnId });
      for (const one of found) {
        // Still the commit this update merged, in this repository; anything else is not this merge's to reclaim.
        if (one.repoKey !== repo.key || one.head !== heads.get(one.path)) {
          one.action = 'kept';
          one.reasons.push('提交已变，不属于这次合入');
        }
      }
      return autoReclaim('merge', found, receipt.turnId);
    },
  }));

  const report = (origin: 'merge' | 'daily', done: Item[], kept: Found[], failures: { topic: string | null; text: string }[]) => {
    const byTopic = new Map<string, { done: Item[]; kept: Found[]; failed: string[] }>();
    const slot = (topic: string) => byTopic.get(topic) ?? byTopic.set(topic, { done: [], kept: [], failed: [] }).get(topic)!;
    for (const one of failures) if (one.topic) slot(one.topic).failed.push(one.text);
    for (const one of done) if (one.topic) slot(one.topic).done.push(one);
    // Only what someone should look at: merged-but-kept after a merge, long-idle on the daily run.
    for (const one of kept) {
      if (!one.topic) continue;
      if (origin === 'merge' || (one.idleHours ?? 0) >= NAG_HOURS) slot(one.topic).kept.push(one);
    }
    const notices = ctx.get('notices');
    for (const [topicId, { done: removed, kept: left, failed }] of byTopic) {
      if (!removed.length && !left.length && !failed.length) continue;
      const title = topics.get(topicId)?.title ?? topicId;
      const lines = [`「${title}」${origin === 'merge' ? '合入后' : '每日'}自动回收 worktree：`];
      if (removed.length) {
        lines.push(`已回收 ${removed.length} 个：`, ...removed.map((one) => `- ${one.path}${one.branch ? `；${branchHint(one.repo, one.branch)}` : ''}`));
      }
      if (left.length) lines.push(`${left.length} 个保留：`, listed(left));
      if (failed.length) lines.push('最后核对时保留：', ...failed.map((line) => '- ' + line));
      notices.add({ from: { kind: 'system', id: '协作开发' }, key: `software-dev:worktrees:${origin}:${topicId}`, open: address.topic(topicId), text: lines.join('\n') });
    }
  };

  const inventoryNotice = (found: Found[]) => {
    const notices = ctx.get('notices');
    const byTopic = new Map<string, Found[]>();
    for (const one of found) {
      if (!one.topic) continue;
      if (one.action === 'removable' || (one.idleHours ?? 0) >= NAG_HOURS) byTopic.set(one.topic, [...(byTopic.get(one.topic) ?? []), one]);
    }
    for (const [topicId, items] of byTopic) {
      const title = topics.get(topicId)?.title ?? topicId;
      const removable = items.filter((one) => one.action === 'removable').length;
      notices.add({
        from: { kind: 'system', id: '协作开发' }, key: `software-dev:worktrees:${topicId}`, open: address.topic(topicId),
        text: `「${title}」有 ${removable} 个 worktree 可回收，${items.length - removable} 个闲置超过 7 天但不能自动回收：\n${listed(items)}`,
      });
    }
  };

  ctx.effect(entry.op({
    name: 'worktree.sweep',
    about: '回收已合入、干净、无人占用且未被保留的 worktree（不带 --force）；本地分支保留，回执按是否已合入 main 给出处理建议。',
    input: object({ paths: { ...paths, description: '要回收的 worktree 路径' } }, ['paths']),
    http: ['POST', '/api/plugins/software-dev/worktree/sweep'], agent: 'approve', loosen: 'owner',
    normalize: ({ paths: list }) => ({ paths: [...new Set(list.map((path) => real(path) ?? path))].sort() }),
    validate({ paths: list }, caller) {
      // The host drops a failing bind, so refuse here, before a card is sent and again before it runs. Validation is
      // synchronous: identity and place only. The full check (protection, turns, processes) runs in run().
      const missing = list.filter((path) => !identify(path));
      if (missing.length) throw new HttpError(409, '这些不是可识别的 worktree：' + missing.join('、'));
      if (caller.member) {
        const place = places().find((one) => one.topic.id === caller.topicId);
        const outside = list.filter((path) => !place || !within(place.tmp, real(path)!) || real(path) === place.tmp
          || !place.repos.has(identify(path)!.repo));
        if (outside.length) throw new HttpError(403, '只能回收所在主题 tmp/ 下、来自本主题引用仓库的 worktree：' + outside.join('、'));
      }
    },
    bind: ({ paths: list }) => keyOf(list),
    approval: ({ paths: list }) => ({
      title: '回收隔离 worktree',
      target: list.join('\n'),
      impact: '用 git worktree remove（不带 --force）删除这些目录；本地分支保留，回执里说明能否删除',
    }),
    async run({ paths: list }, caller) {
      // Every removal needs an approval card that froze these exact worktrees: no path-only calls (schedules, console).
      if (!caller.approved || !caller.grant) throw new HttpError(409, '回收须经过绑定了具体 worktree 的审批卡，请由成员用 worktree.sweep 提请');
      const bound = JSON.parse(caller.grant) as Snapshot[];
      if (bound.length !== list.length || bound.some((one, i) => one?.path !== list[i])) throw new HttpError(409, '审批卡绑定的 worktree 与这次参数不一致');
      // Only the turn the card recorded may still be live; without one, every live turn counts.
      const card = caller.approvalCard ? cards.get(caller.approvalCard)?.parts.find((part): part is Card & { type: 'card' } => part.type === 'card') : undefined;
      const exempt = (card?.data as { turnId?: string } | undefined)?.turnId;
      const scope = caller.member ? caller.topicId : undefined;
      const first = await inventory({ topicId: scope, only: list, exempt });
      const at = (path: string) => first.find((one) => one.path === path)!;
      const blocked = list.map(at).filter((one, i) => one.action === 'kept' || !same(snapshot(one), bound[i]));
      if (blocked.length) {
        throw new HttpError(409, '没有回收任何 worktree，这些不满足条件或已变化：\n'
          + blocked.map((one) => `- ${one.path}：${one.reasons.join('；') || '和批准时不是同一个 worktree 或提交已变'}`).join('\n'));
      }
      const { removed, failure } = await reclaim(list.map((path, i) => ({ path, bound: bound[i]! })), { scope, exempt });
      const result = summary(removed);
      record({ by: caller.member?.id ?? 'owner', card: caller.approvalCard ?? null, origin: 'approval' }, result, failure);
      if (removed.length) deliver(result, caller, removed, failure);
      if (failure) throw new HttpError(409, `已回收 ${removed.length} 个：${result.removed.join('、') || '无'}；${failure}`);
      return result;
    },
  }));

  /**
   * Remove these worktrees one by one, each right after its own last look. Stops at the first that does not pass and
   * returns what was removed so far. `bound` is the instance that was checked or approved; a different one is kept.
   */
  async function reclaim(list: { path: string; bound: Snapshot }[], { scope, exempt, minIdle }: { scope?: string; exempt?: string; minIdle?: number }) {
    const removed: Item[] = [];
    for (const { path, bound } of list) {
      let one: Found | undefined;
      try {
        one = (await inventory({ topicId: scope, only: [path], exempt, processes: false }))[0]!;
        const why = one.action === 'kept' ? one.reasons.join('；') : await lookAndRemove(one, bound, exempt, minIdle);
        if (why) return { removed, failure: `${path} 停止：${why}`, stopped: one };
        removed.push(shown(one));
      } catch (error) {
        return { removed, failure: `${path} 停止：${(error as Error).message}`, stopped: one };
      }
    }
    return { removed, failure: undefined as string | undefined, stopped: undefined as Found | undefined };
  }
  const summary = (removed: Item[]) => ({
    removed: removed.map((one) => one.path),
    branches: removed.flatMap((one) => one.branch ? [{ repo: one.repo, branch: one.branch, head: one.head }] : []),
  });
  const record = (who: Record<string, unknown>, result: ReturnType<typeof summary>, failure?: string) => {
    if (home.checkOnly) return;
    mkdirSync(join(log, '..'), { recursive: true });
    appendFileSync(log, JSON.stringify({ at: Date.now(), ...who, ...result, ...(failure ? { failure } : {}) }) + '\n');
  };

  /**
   * Reclaim without a card: every candidate that passes every check right now, as it is now. Nothing is named ahead,
   * so there is no older approval to outlive; what does not pass is kept and, for the daily run, reported.
   */
  async function autoReclaim(origin: 'merge' | 'daily', candidates: Found[], exempt?: string) {
    const done: Item[] = [];
    const kept = candidates.filter((one) => one.action === 'kept');
    const failures: { topic: string | null; text: string }[] = [];
    for (const one of candidates.filter((item) => item.action === 'removable')) {
      const bound = snapshot(one);
      if (!bound) continue;
      const { removed, failure } = await reclaim([{ path: one.path, bound }], { exempt, minIdle: origin === 'daily' ? STALE_HOURS : undefined });
      done.push(...removed);
      if (failure) failures.push({ topic: one.topic, text: failure });
    }
    if (done.length || failures.length) record({ by: 'plugin:' + ext.id, origin }, summary(done), failures.map((one) => one.text).join('\n') || undefined);
    report(origin, done, kept, failures);
    return { ...summary(done), failures: failures.map((one) => one.text) };
  }

  /**
   * What to do with a kept branch, judged against main. The suggested command checks main again when run (`git branch
   * -d` compares with the branch's upstream when it has one, else HEAD) and leaves the deletion to `git branch -d`,
   * which also refuses a branch in use (checked out elsewhere, mid-rebase). Never throws: the removal it follows is done.
   */
  const branchHint = (repo: string, branch: string) => {
    try {
      const ref = 'refs/heads/' + branch;
      const tip = commitOf(repo, ref);
      if (!tip) return `分支 ${branch} 已不在`;
      const trees = worktrees(repo);
      const user = trees.find((one) => one.branch === branch);
      if (user) return `分支 ${branch} 仍在 ${user.path} 检出，保留`;
      if (!ancestor(repo, tip, 'refs/heads/main')) return `分支 ${branch} 有未合入 main 的提交，保留`;
      // Checked again against main when run (branch -d prefers an upstream when one is set), then branch -d for "in use".
      const onMain = trees.find((one) => one.branch === 'main');
      const at = onMain ? `git -C ${quote(onMain.path)}` : 'git';
      const command = `${at} merge-base --is-ancestor ${quote(ref)} refs/heads/main && ${at} branch -d -- ${quote(branch)}`;
      return onMain
        ? `分支 ${branch} 已合入 main，不再需要时可删：\`${command}\``
        : `分支 ${branch} 已合入 main，不再需要时在检出 main 的工作区里执行 \`${command}\``;
    } catch {
      return `分支 ${branch} 保留，状态未能确认`;
    }
  };
  const quote = (value: string) => /^[\w./@:+-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;

  /** The host's approval replay keeps only "done": hand the details back in the card's thread. */
  const deliver = (result: { removed: string[]; branches: { repo: string; branch: string }[] }, caller: Caller, removed: Item[], failure?: string) => {
    const topicId = caller.topicId ?? removed[0]?.topic;
    if (!topicId) return;
    const lines = [`已回收 ${result.removed.length} 个 worktree：`, ...result.removed.map((path) => `- ${path}`)];
    if (failure) lines.push('', `其余未回收：${failure}`);
    if (result.branches.length) {
      lines.push('', '本地分支已保留：', ...result.branches.map(({ repo, branch }) => '- ' + branchHint(repo, branch)));
    }
    ctx.get('messages').publish({
      topicId, from: { kind: 'system', id: '协作开发' }, content: lines.join('\n'),
      ...(caller.member ? { to: [caller.member.id] } : {}), ...(caller.approvalCard ? { replyTo: caller.approvalCard } : {}),
    });
  };

  // Daily inventory, registered on every start under the same key: the schedule keeps its own time and switch.
  let unschedule: (() => void) | undefined;
  const arm = () => {
    if (unschedule || home.checkOnly || !ctx.runtime.has('schedule')) return;
    unschedule = ctx.get('schedule').register({
      key: SCHEDULE_KEY, when: { kind: 'daily', time: '04:00' }, op: 'worktree.reclaim', args: {},
      about: '自动回收主题 tmp/ 下已合入、闲置超过 24 小时且通过全部检查的 worktree（分支保留，按主题发知会）',
    }, 'plugin:' + ext.id);
  };
  ctx.on('plugin.changed', ({ name }) => {
    if (name !== 'schedule') return;
    unschedule = undefined;
    arm();
  });
  if (ctx.runtime.ready) arm();
  else ctx.hook('host.ready', arm);
  ctx.effect(() => unschedule?.());
}

export type { Topic };
