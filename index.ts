import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Caller, ConsoleFragment, Disposer, ExternalPluginContext, Home, Op, Plugin, Schema, Services, Topic } from 'hostlet/sdk';
import {
  ALL_EVENT_KINDS,
  ISSUE_BOARD_STATES,
  PR_BOARD_STATES,
  fitByteBudget,
  normalizeRepo,
  parseSubjectKey,
  redactErrorMessage,
  splitPatterns,
  splitTokens,
  subjectKeyOf,
  type AutoTrackMode,
  type BoardState,
  type CommentSurface,
  type EventKind,
  type IgnoreRulePatch,
  type ItemKind,
  type SubscriptionStatus,
} from './src/model.ts';
import { defaultGlobalIgnoreRules, parseEventKinds } from './src/ignore.ts';
import { GitHubApiClient } from './src/github-api.ts';
import { GitHubStore } from './src/store.ts';
import { GitHubTracker } from './src/tracker.ts';
import { GitHubBoardService } from './src/board.ts';

const API = '/api/plugins/github';
const BOARD_VIEW = 'github.board';
const string = { type: 'string' } as const;
const integer = { type: 'integer' } as const;
const boolean = { type: 'boolean' } as const;
const strings = { type: 'array', items: string } as const;
const enumeration = (values: readonly string[]): Schema => ({ type: 'string', enum: [...values] });
const object = (properties: Record<string, Schema>, required: string[] = []): Schema => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

const ignorePatchSchema: Schema = object({
  ignoreAuthors: strings,
  allowAuthors: strings,
  ignoreBots: boolean,
  botAllowlist: strings,
  ignoreSelf: boolean,
  ignorePatterns: strings,
  ignoreEventKinds: { type: 'array', items: enumeration(ALL_EVENT_KINDS) },
});

function parseIgnorePatch(raw: Record<string, unknown> | undefined): IgnoreRulePatch | undefined {
  if (!raw) return undefined;
  const patch: IgnoreRulePatch = {};
  if (raw.ignoreAuthors !== undefined) patch.ignoreAuthors = splitTokens(raw.ignoreAuthors as string | string[]);
  if (raw.allowAuthors !== undefined) patch.allowAuthors = splitTokens(raw.allowAuthors as string | string[]);
  if (typeof raw.ignoreBots === 'boolean') patch.ignoreBots = raw.ignoreBots;
  if (raw.botAllowlist !== undefined) patch.botAllowlist = splitTokens(raw.botAllowlist as string | string[]);
  if (typeof raw.ignoreSelf === 'boolean') patch.ignoreSelf = raw.ignoreSelf;
  if (raw.ignorePatterns !== undefined) patch.ignorePatterns = splitPatterns(raw.ignorePatterns as string | string[]);
  if (raw.ignoreEventKinds !== undefined) patch.ignoreEventKinds = parseEventKinds(raw.ignoreEventKinds as string | string[]);
  return patch;
}

export interface GitHubPluginOptions {
  apiClient?: GitHubApiClient;
  disableTimers?: boolean;
  dbPath?: string;
}

export default function githubPlugin(home: Home, ext?: ExternalPluginContext, testOpts: GitHubPluginOptions = {}): Plugin {
  return {
    name: 'github',
    title: 'GitHub 协作',
    about: '跟踪 GitHub PR 与 Issue（含行内评论、CI、冲突与多层 Ignore），提供多仓社区看板与分页评论阅读。',
    group: '主题页',
    needs: ['entry', 'topics', 'members', 'a2a', 'push', 'notices', 'tools', 'works'],
    start(ctx) {
      const entry = ctx.get('entry');
      const topics = ctx.get('topics');
      const members = ctx.get('members');
      const a2a = ctx.get('a2a');
      const push = ctx.get('push');
      const notices = ctx.get('notices');
      const works = ctx.get('works');
      const by = 'plugin:' + ctx.name;
      const sender = { kind: 'plugin', id: 'GitHub' } as const;

      const dataDir = home.path('plugins', 'github');
      mkdirSync(dataDir, { recursive: true });
      const store = new GitHubStore(testOpts.dbPath ?? home.path('plugins', 'github', 'github.db'));
      ctx.effect(() => store.close());

      // Ensure a pinned top-level hub topic (matching the signals plugin pattern).
      const hubFile = home.path('plugins', 'github', 'topic.json');
      const savedHubId = existsSync(hubFile)
        ? ((JSON.parse(readFileSync(hubFile, 'utf8')) as { id?: string }).id ?? '')
        : '';
      let hubTopic = savedHubId ? topics.get(savedHubId) : undefined;
      if (!hubTopic || hubTopic.deletedAt !== null) {
        hubTopic = topics.create({
          title: 'GitHub',
          summary: '集中管理跟踪的 GitHub 仓库、PR / Issue 社区看板与活跃跟踪订阅。',
        }, by);
        topics.update(hubTopic.id, {
          pinned: true,
          view: { main: BOARD_VIEW, panel: 'chat', args: { defaultScope: 'all' } },
        }, by);
        mkdirSync(dirname(hubFile), { recursive: true });
        writeFileSync(hubFile, `${JSON.stringify({ id: hubTopic.id }, null, 2)}\n`);
      }
      const hubId = hubTopic.id;

      const publish = () => push.send('github.changed', {});
      const ownerId = () => members.people()[0]?.id ?? 'owner';
      const readConfigAll = (): Record<string, unknown> => (ext?.config?.all?.() ?? {}) as Record<string, unknown>;
      const readGlobalIgnore = () => defaultGlobalIgnoreRules(readConfigAll());
      const readTrackingPollSec = () => {
        const val = Number(ext?.config?.get?.('trackingPollSec') ?? 60);
        return Number.isFinite(val) && val >= 30 ? val : 60;
      };
      const readRepoSyncSec = () => {
        const val = Number(ext?.config?.get?.('repoSyncSec') ?? 300);
        return Number.isFinite(val) && val >= 60 ? val : 300;
      };

      const api = testOpts.apiClient ?? new GitHubApiClient({
        store,
        getConfigToken: () => ext?.secrets?.get?.('token'),
      });

      const activeTopic = (topic?: Topic) => !!topic && topic.deletedAt === null && topic.archivedAt === null;
      const needTopic = (id: string, writable = false): Topic => {
        const topic = topics.get(id);
        if (!topic || topic.deletedAt !== null) throw new Error(`没有这个主题：${id}`);
        if (writable && topic.archivedAt !== null) throw new Error('主题已归档');
        return topic;
      };

      const pickMember = (id: string | null | undefined, topicId: string): string | null => {
        if (!id) return null;
        const who = members.get(id);
        return who?.enabled && who.kind === 'agent' && a2a.worksIn(topicId, who.id) ? who.id : null;
      };

      const tracker = new GitHubTracker({
        store,
        api,
        getGlobalIgnore: readGlobalIgnore,
        getPollIntervalSec: readTrackingPollSec,
        delivery: {
          notify({ subscription, noticeText, message }) {
            const topic = topics.get(subscription.topicId);
            if (!activeTopic(topic)) return;
            notices.add({
              from: sender,
              key: `github:${subscription.subjectKey}`,
              open: `chat-${subscription.topicId}`,
              text: noticeText,
            });
            const repoCfg = store.getRepo(subscription.repo);
            const target = pickMember(subscription.memberId, subscription.topicId)
              ?? pickMember(repoCfg?.defaultMember, subscription.topicId);
            // Always pass explicit `targets` so external text never triggers @mention routing.
            a2a.send({
              topicId: subscription.topicId,
              from: sender,
              targets: target ? [target] : [],
              content: message,
            });
          },
          notifyPaused({ subscription, error }) {
            const topic = topics.get(subscription.topicId);
            if (!activeTopic(topic)) return;
            notices.add({
              from: sender,
              key: `github:paused:${subscription.id}`,
              open: `chat-${subscription.topicId}`,
              text: `GitHub 跟踪已暂停（${subscription.repo}#${subscription.number}）：${error.message}`,
            });
          },
          onChanged: publish,
        },
      });

      const board = new GitHubBoardService({
        store,
        api,
        tracker,
        onChanged: publish,
      });

      // Register console PDL + view module
      const loadConsoleFragment = (): ConsoleFragment => {
        const pdl = JSON.parse(readFileSync(new URL('./console/pdl.json', import.meta.url), 'utf8')) as ConsoleFragment;
        const viewModule = readFileSync(new URL('./console/view.mjs', import.meta.url), 'utf8');
        return { ...pdl, components: { module: viewModule } };
      };
      let registeredConsole: Services['console'] | undefined;
      let unregisterConsole: Disposer | undefined;
      const bindConsole = () => {
        const registry = ctx.runtime.has('console') ? ctx.get('console') : undefined;
        if (registry === registeredConsole) return;
        unregisterConsole?.();
        registeredConsole = registry;
        unregisterConsole = registry?.register(ctx.name, loadConsoleFragment());
      };
      ctx.on('plugin.changed', bindConsole);
      bindConsole();
      ctx.effect(() => unregisterConsole?.());

      // Register bundled skill
      ctx.hook('skills.dirs', () => fileURLToPath(new URL('./skills', import.meta.url)));

      // Controlled background polling with AbortController & clean teardown
      if (!testOpts.disableTimers) {
        const abort = new AbortController();
        const timer = setInterval(() => {
          void tracker.pollDueBatch({ maxItems: 20, budgetMs: 45_000, signal: abort.signal }).catch(() => {});
          void board.syncDueRepos(abort.signal).catch(() => {});
        }, 30_000);
        timer.unref?.();
        ctx.effect(() => {
          abort.abort();
          clearInterval(timer);
        });
      }

      ctx.effect(entry.group('github', 'GitHub PR/Issue 跟踪、多仓配置与社区看板'));

      const op = (
        name: string,
        route: Op['http'],
        about: string,
        input: Schema,
        run: (args: any, caller: Caller) => unknown,
        opts: { agent?: boolean; toolName?: string } = {},
      ) => ctx.effect(entry.op({
        name: `github.${name}`,
        http: route,
        about,
        input,
        run,
        ...(opts.agent ? { agent: true } : {}),
        ...(opts.toolName ? { tool: { name: opts.toolName, server: ctx.name, plugin: ctx.name } } : {}),
      }));

      // ---- Connection test ----
      op('connection_test', ['POST', `${API}/connection-test`], '检测当前 GitHub 认证账号与凭据来源。', object({}), async () => {
        const { login, source } = await api.getSelfLogin();
        return { ok: true, login, source };
      });

      // ---- Console Board Read Model ----
      op('board_view', ['GET', `${API}/board`], '读取控制台 GitHub 看板、详情、活跃跟踪与仓库配置。', object({
        topicId: string,
        scope: string,
        tab: string,
        repo: string,
        state: string,
        days: string,
        q: string,
        selected: string,
        surface: string,
        commentLimit: string,
      }), (args: Record<string, string | undefined>) => {
        const topicId = args.topicId || hubId;
        const scope = args.scope || (topicId === hubId ? 'all' : 'topic');
        const tab = args.tab || 'prs';
        const repos = board.reposForScope(topicId, hubId, scope);
        const allRepos = store.listRepos();
        const repoNames = repos.map((r) => r.repo);
        const selectedRepo = args.repo && args.repo !== 'all' ? args.repo : undefined;
        const days = args.days && /^\d+$/.test(args.days) ? Number(args.days) : undefined;
        const activeSubjects = store.activeSubscriptionSubjects();

        const prPage = selectedRepo || repoNames.length
          ? store.listItems({
              repo: selectedRepo,
              repos: selectedRepo ? undefined : repoNames,
              kind: 'pr',
              boardState: args.state && args.state !== 'all' ? (args.state as BoardState) : undefined,
              sinceDays: days,
              q: args.q,
              limit: 100,
            })
          : { items: [], nextCursor: null, total: 0 };

        const issuePage = selectedRepo || repoNames.length
          ? store.listItems({
              repo: selectedRepo,
              repos: selectedRepo ? undefined : repoNames,
              kind: 'issue',
              boardState: args.state && args.state !== 'all' ? (args.state as BoardState) : undefined,
              sinceDays: days,
              q: args.q,
              limit: 100,
            })
          : { items: [], nextCursor: null, total: 0 };

        const decorateItem = (item: typeof prPage.items[number]) => ({
          ...item,
          tracking: activeSubjects.has(item.subjectKey),
          linkedTopicTitle: item.linkedTopicId ? topics.get(item.linkedTopicId)?.title ?? null : null,
        });

        const prGroups = board.groupItemsByBoardState('pr', prPage.items).map((g) => ({
          state: g.state,
          items: g.items.map(decorateItem),
        }));
        const issueGroups = board.groupItemsByBoardState('issue', issuePage.items).map((g) => ({
          state: g.state,
          items: g.items.map(decorateItem),
        }));

        const subsPage = store.listSubscriptions({
          repo: selectedRepo,
          topicId: scope === 'all' ? undefined : topicId,
          limit: 50,
        });
        const subscriptions = subsPage.items.map((sub) => {
          const item = store.getItem(sub.subjectKey);
          return {
            ...sub,
            title: item?.title ?? `${sub.repo}#${sub.number}`,
            url: item?.url ?? `https://github.com/${sub.repo}/${sub.kind === 'pr' ? 'pull' : 'issues'}/${sub.number}`,
            topicTitle: topics.get(sub.topicId)?.title ?? sub.topicId,
          };
        });

        let detail = null;
        if (args.selected) {
          const item = store.getItem(args.selected);
          if (item) {
            const commentLimit = Math.max(10, Math.min(50, Number(args.commentLimit ?? 20) || 20));
            const surface = (args.surface as CommentSurface | 'all' | undefined) ?? 'all';
            const commentsPage = store.listComments(item.subjectKey, { surface, limit: commentLimit, order: 'newest' });
            const itemSubs = store.listSubscriptions({ subjectKey: item.subjectKey, limit: 20 }).items;
            const itemEvents = store.listEvents(item.subjectKey, { limit: 20 }).items;
            detail = {
              ...decorateItem(item),
              comments: commentsPage.items,
              commentsTotal: commentsPage.total,
              commentsNextCursor: commentsPage.nextCursor,
              subscriptions: itemSubs,
              events: itemEvents,
            };
          }
        }

        return {
          hubId,
          topicId,
          scope,
          tab,
          repos: allRepos.map((r) => ({
            ...r,
            topicTitle: r.topicId === hubId ? 'GitHub（全局）' : (topics.get(r.topicId)?.title ?? r.topicId),
          })),
          scopedRepos: repos.map((r) => r.repo),
          counts: {
            prs: prPage.total,
            issues: issuePage.total,
            activeSubscriptions: subscriptions.filter((s) => s.status === 'active' || s.status === 'backing_off').length,
            pausedSubscriptions: subscriptions.filter((s) => s.status === 'paused').length,
          },
          prGroups,
          issueGroups,
          subscriptions,
          detail,
          globalIgnore: readGlobalIgnore(),
        };
      });

      // ---- Paginated Comments Endpoint (Console + MCP) ----
      op(
        'item_comments',
        ['GET', `${API}/comments`],
        '分页读取指定 PR 或 Issue 的评论（支持 conversation / inline / review 筛选、游标翻页与 64KB 预算）。',
        object({
          subjectKey: string,
          surface: enumeration(['all', 'conversation', 'inline', 'review']),
          limit: integer,
          cursor: string,
          order: enumeration(['newest', 'oldest']),
          refresh: boolean,
        }, ['subjectKey']),
        async (args: {
          subjectKey: string;
          surface?: CommentSurface | 'all';
          limit?: number;
          cursor?: string;
          order?: 'newest' | 'oldest';
          refresh?: boolean;
        }) => {
          const parsed = parseSubjectKey(args.subjectKey);
          const key = subjectKeyOf(parsed.kind, parsed.repo, parsed.number);
          if (!store.getItem(key) && args.refresh !== false) {
            await board.refreshItemDetail(parsed.repo, parsed.kind, parsed.number);
          }
          const page = await board.getCommentsPage(key, {
            surface: args.surface ?? 'all',
            limit: Math.max(1, Math.min(50, args.limit ?? 20)),
            cursor: args.cursor,
            order: args.order ?? 'newest',
            refresh: args.refresh === true,
          });
          const budgeted = fitByteBudget(page.items, (c) => `${c.createdAt}|${c.id}`);
          return {
            subjectKey: key,
            total: page.total,
            items: budgeted.items,
            nextCursor: budgeted.budgetHit ? budgeted.nextCursor : page.nextCursor,
            budgetTruncated: budgeted.budgetHit,
          };
        },
        { agent: true, toolName: 'github_item_comments' },
      );

      // ---- Repo Management (Console + MCP) ----
      op(
        'repo_list',
        ['GET', `${API}/repos`],
        '列出所有已配置跟踪的 GitHub 仓库及其同步状态与 Ignore 规则。',
        object({ topicId: string }),
        (args: { topicId?: string }) => ({
          hubId,
          repos: store.listRepos({ topicId: args.topicId }),
        }),
        { agent: true, toolName: 'github_repo_list' },
      );

      op(
        'repo_add',
        ['POST', `${API}/repos`],
        '添加或更新一个需要跟踪的 GitHub 仓库（owner/repo），可绑定归属主题、默认负责成员、自动跟踪模式和仓库级 Ignore 规则。',
        object({
          repo: string,
          topicId: string,
          defaultMember: string,
          autoTrack: enumeration(['manual', 'new_items']),
          pollIntervalSec: integer,
          enabled: boolean,
          ignore: ignorePatchSchema,
          syncNow: boolean,
        }, ['repo']),
        async (args: {
          repo: string;
          topicId?: string;
          defaultMember?: string;
          autoTrack?: AutoTrackMode;
          pollIntervalSec?: number;
          enabled?: boolean;
          ignore?: Record<string, unknown>;
          syncNow?: boolean;
        }, caller) => {
          const targetTopicId = args.topicId?.trim() || caller.topicId || hubId;
          needTopic(targetTopicId, true);
          const saved = store.upsertRepo({
            repo: args.repo,
            topicId: targetTopicId,
            defaultMember: args.defaultMember !== undefined ? (args.defaultMember.trim() || null) : undefined,
            autoTrack: args.autoTrack,
            pollIntervalSec: args.pollIntervalSec ?? readRepoSyncSec(),
            enabled: args.enabled,
            ignore: parseIgnorePatch(args.ignore),
          });
          let syncResult: { synced: number; notModified: boolean; autoTracked: number } | null = null;
          let syncError: string | null = null;
          if (args.syncNow !== false) {
            try {
              syncResult = await board.syncRepo(saved.repo);
            } catch (error) {
              syncError = redactErrorMessage(error);
            }
          }
          publish();
          return { repo: store.getRepo(saved.repo) ?? saved, syncResult, syncError };
        },
        { agent: true, toolName: 'github_repo_add' },
      );

      op(
        'repo_remove',
        ['POST', `${API}/repos/remove`],
        '移除一个已登记的仓库配置（保留历史观察记录）。',
        object({ repo: string }, ['repo']),
        (args: { repo: string }) => {
          const removed = store.removeRepo(args.repo);
          publish();
          return { removed, repo: normalizeRepo(args.repo) };
        },
        { agent: true, toolName: 'github_repo_remove' },
      );

      op(
        'repo_sync',
        ['POST', `${API}/repos/sync`],
        '立即同步指定仓库（或全部已启用仓库）的 PR 与 Issue 看板状态。',
        object({ repo: string }),
        async (args: { repo?: string }) => {
          if (args.repo?.trim()) {
            return await board.syncRepo(args.repo);
          }
          const repos = store.listRepos({ enabledOnly: true });
          const results = [];
          for (const r of repos) {
            try {
              results.push({ ok: true, ...(await board.syncRepo(r.repo)) });
            } catch (error) {
              results.push({ ok: false, repo: r.repo, error: redactErrorMessage(error) });
            }
          }
          return { results };
        },
        { agent: true, toolName: 'github_repo_sync' },
      );

      // ---- PR & Issue Tracking (Console + MCP) ----
      op(
        'track_pr',
        ['POST', `${API}/track/pr`],
        '登记跟踪一个 GitHub PR（覆盖普通评论、行内代码审查评论 inline comment、Review 决定、Review Thread、HEAD 变更、CI 终态与冲突）。首次仅建基线不刷屏。',
        object({
          repo: string,
          number: integer,
          topicId: string,
          memberId: string,
          autoRenew: boolean,
          coalesceHeadWithCi: boolean,
          ignore: ignorePatchSchema,
          nextStep: string,
        }, ['repo', 'number']),
        async (args: {
          repo: string;
          number: number;
          topicId?: string;
          memberId?: string;
          autoRenew?: boolean;
          coalesceHeadWithCi?: boolean;
          ignore?: Record<string, unknown>;
          nextStep?: string;
        }, caller) => {
          const topicId = args.topicId?.trim() || caller.topicId || hubId;
          needTopic(topicId, true);
          const memberId = args.memberId !== undefined ? (args.memberId.trim() || null) : (caller.member?.id ?? null);
          const { subscription, snapshot, replaced } = await tracker.register({
            repo: args.repo,
            kind: 'pr',
            number: args.number,
            topicId,
            memberId,
            autoRenew: args.autoRenew,
            coalesceHeadWithCi: args.coalesceHeadWithCi,
            ignore: parseIgnorePatch(args.ignore),
            nextStep: args.nextStep,
          });
          return {
            replaced,
            subscription,
            summary: {
              title: snapshot.title,
              state: snapshot.state,
              headSha: snapshot.headSha,
              ciStatus: snapshot.ciStatus,
              reviewDecision: snapshot.reviewDecision,
              mergeableState: snapshot.mergeableState,
              unresolvedThreads: snapshot.unresolvedThreads,
            },
          };
        },
        { agent: true, toolName: 'github_track_pr' },
      );

      op(
        'track_issue',
        ['POST', `${API}/track/issue`],
        '登记跟踪一个 GitHub Issue（覆盖新评论与状态变化）。首次仅建基线不刷屏。',
        object({
          repo: string,
          number: integer,
          topicId: string,
          memberId: string,
          autoRenew: boolean,
          ignore: ignorePatchSchema,
          nextStep: string,
        }, ['repo', 'number']),
        async (args: {
          repo: string;
          number: number;
          topicId?: string;
          memberId?: string;
          autoRenew?: boolean;
          ignore?: Record<string, unknown>;
          nextStep?: string;
        }, caller) => {
          const topicId = args.topicId?.trim() || caller.topicId || hubId;
          needTopic(topicId, true);
          const memberId = args.memberId !== undefined ? (args.memberId.trim() || null) : (caller.member?.id ?? null);
          const { subscription, snapshot, replaced } = await tracker.register({
            repo: args.repo,
            kind: 'issue',
            number: args.number,
            topicId,
            memberId,
            autoRenew: args.autoRenew,
            ignore: parseIgnorePatch(args.ignore),
            nextStep: args.nextStep,
          });
          return {
            replaced,
            subscription,
            summary: { title: snapshot.title, state: snapshot.state, commentCount: snapshot.commentCount },
          };
        },
        { agent: true, toolName: 'github_track_issue' },
      );

      op(
        'untrack',
        ['POST', `${API}/untrack`],
        '取消一条 PR / Issue 跟踪订阅（按 id 或 subjectKey，仅取消匹配订阅并保留历史）。',
        object({ id: string, subjectKey: string, topicId: string, memberId: string }),
        (args: { id?: string; subjectKey?: string; topicId?: string; memberId?: string }, caller) => {
          const updated = tracker.unregister({
            id: args.id,
            subjectKey: args.subjectKey,
            topicId: args.topicId || caller.topicId || hubId,
            memberId: args.memberId !== undefined ? (args.memberId || null) : (caller.member?.id ?? null),
          });
          if (!updated) throw new Error('未找到匹配的跟踪订阅');
          return { subscription: updated };
        },
        { agent: true, toolName: 'github_untrack' },
      );

      op(
        'list_tracking',
        ['GET', `${API}/tracking`],
        '分页查看当前 PR / Issue 跟踪订阅、游标与错误恢复状态（默认 20 条，严格 64KB 预算）。',
        object({
          repo: string,
          topicId: string,
          memberId: string,
          subjectKey: string,
          status: enumeration(['active', 'backing_off', 'paused', 'completed', 'canceled', 'open_only']),
          limit: integer,
          cursor: string,
        }),
        (args: {
          repo?: string;
          topicId?: string;
          memberId?: string;
          subjectKey?: string;
          status?: SubscriptionStatus | 'open_only';
          limit?: number;
          cursor?: string;
        }) => {
          const page = store.listSubscriptions(args);
          const budgeted = fitByteBudget(page.items, (s) => `${s.updatedAt}|${s.id}`);
          return {
            total: page.total,
            items: budgeted.items,
            nextCursor: budgeted.budgetHit ? budgeted.nextCursor : page.nextCursor,
            budgetTruncated: budgeted.budgetHit,
          };
        },
        { agent: true, toolName: 'github_list_tracking' },
      );

      op(
        'retry_tracking',
        ['POST', `${API}/retry`],
        '恢复一条因错误暂停或退避中的订阅，保留原游标与基线并立即安排检查。',
        object({ id: string, pollNow: boolean }, ['id']),
        async (args: { id: string; pollNow?: boolean }) => {
          const sub = tracker.retry(args.id);
          if (args.pollNow) {
            return await tracker.pollOne(sub);
          }
          return { subscription: sub };
        },
        { agent: true, toolName: 'github_retry_tracking' },
      );

      op(
        'poll_now',
        ['POST', `${API}/poll`],
        '立即执行一轮到期跟踪检查（默认最多 20 条，45 秒预算）。',
        object({ id: string }),
        async (args: { id?: string }) => {
          if (args.id) {
            const sub = store.getSubscriptionById(args.id);
            if (!sub) throw new Error(`找不到订阅：${args.id}`);
            return await tracker.pollOne(sub);
          }
          return await tracker.pollDueBatch({ maxItems: 20, budgetMs: 45_000 });
        },
      );

      // ---- Board Query & Actions (Console + MCP) ----
      op(
        'board_list',
        ['GET', `${API}/items`],
        '分页查询社区看板中的 PR / Issue 列表（支持按仓库、类型、看板状态、关键字和时间范围筛选）。',
        object({
          repo: string,
          kind: enumeration(['pr', 'issue']),
          boardState: enumeration([...PR_BOARD_STATES, ...ISSUE_BOARD_STATES]),
          state: enumeration(['open', 'closed', 'merged']),
          q: string,
          sinceDays: integer,
          limit: integer,
          cursor: string,
        }),
        (args: {
          repo?: string;
          kind?: ItemKind;
          boardState?: BoardState;
          state?: 'open' | 'closed' | 'merged';
          q?: string;
          sinceDays?: number;
          limit?: number;
          cursor?: string;
        }) => {
          const page = store.listItems(args);
          const compact = page.items.map(({ body: _body, ...rest }) => rest);
          const budgeted = fitByteBudget(compact, (i) => `${i.updatedAt}|${i.subjectKey}`);
          return {
            total: page.total,
            items: budgeted.items,
            nextCursor: budgeted.budgetHit ? budgeted.nextCursor : page.nextCursor,
            budgetTruncated: budgeted.budgetHit,
          };
        },
        { agent: true, toolName: 'github_board_list' },
      );

      op(
        'item_detail',
        ['GET', `${API}/item`],
        '读取单个 PR / Issue 的详细状态（CI、Review、合并状态、未解决讨论串与跟踪情况），可选实时刷新。',
        object({ subjectKey: string, refresh: boolean }, ['subjectKey']),
        async (args: { subjectKey: string; refresh?: boolean }) => {
          const parsed = parseSubjectKey(args.subjectKey);
          const key = subjectKeyOf(parsed.kind, parsed.repo, parsed.number);
          const item = args.refresh || !store.getItem(key)
            ? await board.refreshItemDetail(parsed.repo, parsed.kind, parsed.number)
            : store.getItem(key)!;
          const subscriptions = store.listSubscriptions({ subjectKey: key, limit: 10 }).items;
          return { item, subscriptions };
        },
        { agent: true, toolName: 'github_item_detail' },
      );

      op(
        'item_events',
        ['GET', `${API}/events`],
        '分页查看单个 PR / Issue 的观察事件流水（含已投递和被 Ignore 规则过滤的原因）。',
        object({ subjectKey: string, limit: integer, cursor: string }, ['subjectKey']),
        (args: { subjectKey: string; limit?: number; cursor?: string }) => {
          const parsed = parseSubjectKey(args.subjectKey);
          const key = subjectKeyOf(parsed.kind, parsed.repo, parsed.number);
          const page = store.listEvents(key, { limit: args.limit, cursor: args.cursor });
          const budgeted = fitByteBudget(page.items, (e) => String(e.id));
          return {
            subjectKey: key,
            total: page.total,
            items: budgeted.items,
            nextCursor: budgeted.budgetHit ? budgeted.nextCursor : page.nextCursor,
            budgetTruncated: budgeted.budgetHit,
          };
        },
        { agent: true, toolName: 'github_item_events' },
      );

      op(
        'item_set_state',
        ['POST', `${API}/item-state`],
        '更新 PR / Issue 在社区看板中的状态（传 null 恢复自动派生状态）。',
        object({
          subjectKey: string,
          boardState: { type: ['string', 'null'], enum: [...PR_BOARD_STATES, ...ISSUE_BOARD_STATES, null] },
        }, ['subjectKey', 'boardState']),
        (args: { subjectKey: string; boardState: BoardState | null }) => {
          const updated = board.setBoardState(args.subjectKey, args.boardState);
          return { item: updated };
        },
        { agent: true, toolName: 'github_item_set_state' },
      );

      op(
        'discuss',
        ['POST', `${API}/discuss`],
        '为指定 PR / Issue 创建专属讨论子主题，关联原链接，并可选自动建立跟踪订阅。',
        object({
          subjectKey: string,
          parentTopicId: string,
          memberId: string,
          autoTrack: boolean,
        }, ['subjectKey']),
        async (args: { subjectKey: string; parentTopicId?: string; memberId?: string; autoTrack?: boolean }, caller) => {
          const parsed = parseSubjectKey(args.subjectKey);
          const key = subjectKeyOf(parsed.kind, parsed.repo, parsed.number);
          const item = store.getItem(key) ?? await board.refreshItemDetail(parsed.repo, parsed.kind, parsed.number);
          if (item.linkedTopicId && activeTopic(topics.get(item.linkedTopicId))) {
            return { item, topicId: item.linkedTopicId, act: 'openTopic', args: { id: item.linkedTopicId } };
          }
          const repoCfg = store.getRepo(item.repo);
          const parentId = args.parentTopicId?.trim() || (repoCfg && repoCfg.topicId !== hubId ? repoCfg.topicId : undefined);
          if (parentId) needTopic(parentId, true);
          const assignee = args.memberId?.trim() || item.assigneeMember || repoCfg?.defaultMember || undefined;
          const actor = caller.member?.id ?? ownerId();
          const kindLabel = item.kind === 'pr' ? 'PR' : 'Issue';
          const created = topics.create({
            title: `${item.repo.split('/')[1]}#${item.number} ${item.title}`.slice(0, 64),
            summary: `跟进 GitHub ${kindLabel} [${item.repo}#${item.number}](${item.url})（作者 @${item.author}）。`,
            ...(parentId ? { parentId } : {}),
            ...(assignee ? { defaultMember: assignee } : {}),
          }, actor);
          works.link(created, { title: `${item.repo}#${item.number} ${item.title}`, url: item.url }, actor);
          const updated = store.patchItemMeta(key, {
            linkedTopicId: created.id,
            ...(assignee ? { assigneeMember: assignee } : {}),
          })!;
          if (args.autoTrack !== false && item.state === 'open') {
            await tracker.register({
              repo: item.repo,
              kind: item.kind,
              number: item.number,
              topicId: created.id,
              memberId: assignee ?? null,
            }).catch(() => {});
          }
          publish();
          return { item: updated, topicId: created.id, act: 'openTopic', args: { id: created.id } };
        },
      );

      op(
        'link_topic',
        ['POST', `${API}/link-topic`],
        '把指定 PR / Issue 关联到已有 Hostlet 主题。',
        object({ subjectKey: string, topicId: string }, ['subjectKey', 'topicId']),
        (args: { subjectKey: string; topicId: string }, caller) => {
          const topic = needTopic(args.topicId, true);
          const parsed = parseSubjectKey(args.subjectKey);
          const key = subjectKeyOf(parsed.kind, parsed.repo, parsed.number);
          const item = store.getItem(key);
          if (!item) throw new Error(`找不到条目：${key}`);
          works.link(topic, { title: `${item.repo}#${item.number} ${item.title}`, url: item.url }, caller.member?.id ?? ownerId());
          const updated = store.patchItemMeta(key, { linkedTopicId: topic.id })!;
          publish();
          return { item: updated, topicId: topic.id };
        },
      );

      publish();
    },
  };
}
