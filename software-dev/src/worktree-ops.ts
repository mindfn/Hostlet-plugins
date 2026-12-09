// worktree.create / worktree.list / worktree.sweep: isolated worktrees under a topic's tmp/, and their safe removal.
import { appendFileSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { join, relative } from 'node:path';
import { address, ArgsError, HttpError, object, topicPathResource } from 'hostlet/sdk';
import type { Caller, Card, Ctx, ExternalPluginContext, Home, Topic } from 'hostlet/sdk';
import { branchRef, commitOf, git, within } from './git.ts';
import type { Repository } from './git.ts';
import { holders, idleHours, instanceOf, linkDependencies, merged, unsaved, worktrees } from './worktree.ts';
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
}

const real = (path: string) => { try { return realpathSync.native(path); } catch { return undefined; } };
const text = { type: 'string', minLength: 1 } as const;
const paths = { type: 'array', items: text, minItems: 1, maxItems: 50 } as const;

export function worktreeOps(ctx: Ctx, { home, ext, scoped, locate, roundOf }: Deps) {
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

  /**
   * Inspect worktrees. `topicId` limits to worktrees under that topic's tmp/; `paths` to those worktrees (idle time is
   * then not required); `exempt` is the one turn that may still be live in the owning topic (the requester's).
   */
  async function inventory({ topicId, only, exempt }: { topicId?: string; only?: string[]; exempt?: string }): Promise<Found[]> {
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
          idleHours: instance ? Math.round(idleHours(instance.gitdir)) : null, instance,
        });
        if (!instance) { reasons.push('读不到 worktree 的 Git 目录'); continue; }
        if (!merged(repo.dir, tree.head)) reasons.push('提交还没有合入 main');
        reasons.push(...unsaved(path, repo.dir, tree.locked));
        if (!only && (found.at(-1)!.idleHours ?? 0) < STALE_HOURS) reasons.push(`最近 ${STALE_HOURS} 小时内还在用`);
        if (owner) {
          const others = a2a.live(owner.topic.id).filter((turn) => turn.turnId !== exempt);
          if (others.length) reasons.push('归属主题有进行中的回合');
          if (ctx.runtime.has('background') && ctx.get('background').running(owner.topic.id).length) reasons.push('归属主题有在跑的后台作业');
          if (!ctx.runtime.has('storage.topicResources')) reasons.push('无法确认保留状态（存储服务未启用）');
          else {
            const guard = await ctx.get('storage.topicResources').protection(owner.topic.id, topicPathResource(owner.topic.id, relative(owner.dir, path)));
            if (!guard) reasons.push('无法确认保留状态');
            else {
              if (guard.retained || guard.pinned) reasons.push('有人保留或置顶了它');
              if (guard.mounted) reasons.push('被其他主题挂载为引用');
              if (guard.protectedDescendant) reasons.push('里面有被保留、置顶或挂载的内容');
              if (guard.gitDescendant) reasons.push('里面还有别的 Git 仓库或检出');
            }
          }
        }
      }
    }
    const open = found.filter((one) => !one.reasons.length);
    if (open.length) {
      const held = holders(open.map((one) => one.path));
      for (const one of open) {
        if (!held) one.reasons.push('无法确认是否有进程占用');
        else if (held.get(one.path)) one.reasons.push('有进程正在使用其中的目录或文件');
      }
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

  const shown = ({ mainDir: _m, repoKey: _k, instance: _i, ...item }: Found): Item => item;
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
      const ref = branchRef(repo.dir, branch);
      if (commitOf(repo.dir, ref)) throw new HttpError(409, `分支 ${branch} 已存在`);
      const commit = commitOf(repo.dir, base);
      if (!commit) throw new ArgsError(`无法把 ${base} 解析成提交`);
      const added = git(repo.dir, ['worktree', 'add', '-b', branch, path, commit], { timeout: 300_000 });
      if (added.status !== 0) throw new HttpError(409, added.stderr?.trim() || 'git worktree add 失败');
      linkDependencies(repo.dir, path);
      return { path, branch, base, commit };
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
      if (notify) report(found);
      return { items: found.map(shown) };
    },
  }));

  const report = (found: Found[]) => {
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
    about: '回收已合入、干净、无人占用且未被保留的 worktree（不带 --force），之后列出原分支，建议用 git branch -d 删除。',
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
        const outside = list.filter((path) => !place || !within(place.tmp, real(path)!) || real(path) === place.tmp);
        if (outside.length) throw new HttpError(403, '只能回收所在主题 tmp/ 下的 worktree：' + outside.join('、'));
      }
    },
    bind: ({ paths: list }) => keyOf(list),
    approval: ({ paths: list }) => ({
      title: '回收隔离 worktree',
      target: list.join('\n'),
      impact: '用 git worktree remove（不带 --force）删除这些目录；本地分支保留，之后列出供 git branch -d 删除',
    }),
    async run({ paths: list }, caller) {
      if (caller.member && !caller.approved) throw new HttpError(403, '回收须经机主批准');
      let bound: Snapshot[] | undefined;
      if (caller.approved) {
        if (!caller.grant) throw new HttpError(409, '审批卡没有绑定要删除的 worktree，请重新提请');
        bound = JSON.parse(caller.grant) as Snapshot[];
      }
      const card = caller.approvalCard ? cards.get(caller.approvalCard)?.parts.find((part): part is Card & { type: 'card' } => part.type === 'card') : undefined;
      const exempt = (card?.data as { turnId?: string } | undefined)?.turnId ?? roundOf(caller);
      const scope = caller.member ? caller.topicId : undefined;
      const check = async (path: string) => (await inventory({ topicId: scope, only: [path], exempt }))[0]!;
      const first = await Promise.all(list.map(check));
      const blocked = first.filter((one, i) => one.action === 'kept' || (bound && !same(snapshot(one), bound[i])));
      if (blocked.length) {
        throw new HttpError(409, '没有回收任何 worktree，这些不满足条件或已变化：\n'
          + blocked.map((one) => `- ${one.path}：${one.reasons.join('；') || '和批准时不是同一个 worktree 或提交已变'}`).join('\n'));
      }
      const removed: Item[] = [];
      const stop = (one: Found, why: string) => new HttpError(409, `已回收 ${removed.length} 个：${removed.map((r) => r.path).join('、') || '无'}；`
        + `${one.path} 停止：${why}`);
      for (const [i, path] of list.entries()) {
        const one = await check(path);
        if (one.action === 'kept') throw stop(one, one.reasons.join('；'));
        if (bound && !same(snapshot(one), bound[i])) throw stop(one, '和批准时不是同一个 worktree 或提交已变');
        const out = git(one.mainDir, ['worktree', 'remove', one.path], { timeout: 120_000 });
        if (out.status !== 0) throw stop(one, out.stderr?.trim() || 'git worktree remove 失败');
        removed.push(shown(one));
      }
      const branches = removed.flatMap((one) => one.branch ? [{ repo: one.repo, branch: one.branch, head: one.head }] : []);
      const result = { removed: removed.map((one) => one.path), branches };
      if (!home.checkOnly) {
        mkdirSync(join(log, '..'), { recursive: true });
        appendFileSync(log, JSON.stringify({ at: Date.now(), by: caller.member?.id ?? 'owner', card: caller.approvalCard ?? null, ...result }) + '\n');
      }
      deliver(result, caller, removed);
      return result;
    },
  }));

  /** The host's approval replay keeps only "done": hand the details back in the card's thread. */
  const deliver = (result: { removed: string[]; branches: { repo: string; branch: string }[] }, caller: Caller, removed: Item[]) => {
    const topicId = caller.topicId ?? removed[0]?.topic;
    if (!topicId) return;
    const lines = [`已回收 ${result.removed.length} 个 worktree：`, ...result.removed.map((path) => `- ${path}`)];
    if (result.branches.length) {
      lines.push('', '本地分支已保留。确认不再需要后，可在主仓删除（Git 会拒绝删除未合入或仍在使用的分支）：',
        ...result.branches.map(({ repo, branch }) => `- \`git -C ${repo} branch -d ${branch}\``));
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
      key: SCHEDULE_KEY, when: { kind: 'daily', time: '04:00' }, op: 'worktree.list', args: { scope: 'all', notify: true },
      about: '盘点主题 tmp/ 下可回收的 worktree（只发知会，不删除）',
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
