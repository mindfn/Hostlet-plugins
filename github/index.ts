import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Phase, queryScope, type Caller, type ExternalPluginContext, type Home, type Op, type Plugin, type Schema, type Topic } from 'hostlet/sdk';
import {
  ALL_EVENT_KINDS,
  ITEM_STATES,
  fitByteBudget,
  itemState,
  normalizeRepo,
  parseSubjectKey,
  parseSubjectUrl,
  redactErrorMessage,
  singleLine,
  splitPatterns,
  splitTokens,
  subjectKeyOf,
  type AutoTrackRule,
  type AutoTrackRulePatch,
  type CommentSurface,
  type IgnoreRulePatch,
  type ItemKind,
  type ItemState,
} from './src/model.ts';
import { defaultGlobalIgnoreRules, parseEventKinds } from './src/ignore.ts';
import { GitHubApiClient, type SubjectSnapshot } from './src/github-api.ts';
import { GitHubStore } from './src/store.ts';
import { GitHubTracker, type TrackerDelivery } from './src/tracker.ts';
import { GitHubBoardService } from './src/board.ts';

const API = '/api/plugins/github';
const BOARD_PAGE_SIZE = 20;
const REPOSITORY_SCAN_KEY = 'plugin:github:sync';
const TRACKING_POLL_KEY = 'plugin:github:tracking';
/** The tool group that carries host_invoke. Another group may register a tool of the same name. */
const HOST_INVOKE_SERVER = 'hostlet';

const string = { type: 'string' } as const;
const nullableString = { type: ['string', 'null'] } as const;
const nullableBoolean = { type: ['boolean', 'null'] } as const;
const integer = { type: 'integer' } as const;
const boolean = { type: 'boolean' } as const;
const strings = { type: 'array', items: string } as const;
const nullableStrings = { type: ['array', 'null'], items: string } as const;
const enumeration = (values: readonly string[]): Schema => ({ type: 'string', enum: [...values] });
const describe = (schema: Schema, description: string): Schema => ({ ...schema, description });
const object = (properties: Record<string, Schema>, required: string[] = []): Schema => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

const repoInput = describe(string, '仓库地址，如 owner/repo 或 https://github.com/owner/repo.git。');
const keyInput = describe(string, '条目标识，如 pr:owner/repo#123 或 issue:owner/repo#456。');
const urlInput = describe(string, '完整 GitHub PR 或 Issue 链接，可用来替代 subjectKey。');
const kindInput = describe(enumeration(['pr', 'issue']), '条目类型。');
const stateInput = describe(enumeration(ITEM_STATES), 'GitHub 主状态。draft 和 merged 适用于 PR。');
const trackedInput = describe(enumeration(['all', 'tracked', 'untracked']), '按跟踪状态筛选，默认为 all。');
const cursorInput = describe(string, '下一页游标，传上一页返回的 nextCursor。');

const ignorePatchSchema: Schema = object({
  ignoreAuthors: describe(strings, '不通知这些 GitHub 作者，优先于 allowAuthors。'),
  allowAuthors: describe(strings, '只通知这些 GitHub 作者，空数组表示不限作者。'),
  ignoreBots: describe(boolean, '是否忽略 Bot 的评论与审查。'),
  botAllowlist: describe(strings, '即使忽略 Bot 也保留通知的 GitHub 账号。'),
  ignoreSelf: describe(boolean, '是否忽略当前认证账号自己的评论、审查和 PR 提交推送（CI、冲突与终态仍通知）。'),
  ignorePatterns: describe(strings, '匹配评论正文时忽略的正则表达式。'),
  ignoreEventKinds: describe({ type: 'array', items: enumeration(ALL_EVENT_KINDS) }, '不发送通知的事件种类。'),
  onlyMentioned: describe(boolean, '单条跟踪的默认评论过滤是否仅接收指定账号被 @ 的评论。'),
  mentionAccounts: describe(strings, '默认关注的 GitHub 账号。留空使用当前认证账号。'),
});

const autoTrackRuleSchema: Schema = object({
  enabled: describe(boolean, '是否跟踪新出现的开放条目并发送通知。'),
  topicMode: describe(enumeration(['linked_topic', 'new_topic']), '使用关联主题，或为每个条目新建主题。'),
  topicId: describe(nullableString, '关联主题 ID，或新主题的父主题 ID。传 null 清除关联。'),
  defaultMember: describe(nullableString, '默认负责成员的 ID。传 null 清除。'),
  mentionMode: describe(enumeration(['all', 'mention_only']), '接收所有新条目，或仅接收正文或标题 @ 了指定账号的条目。'),
  mentionAccounts: describe(strings, '指定 GitHub 账号。留空使用当前认证账号。'),
  notifyMode: describe(enumeration(['immediate', 'digest']), '立即通知，或将新条目合并为定期摘要。'),
  digestMinutes: describe(integer, '摘要等待分钟数，默认为 30。'),
  digestMaxItems: describe(integer, '达到该条数立即发送摘要，默认为 10。'),
  autoReply: describe(boolean, '在通知中提示负责成员评估是否在 GitHub 回复。'),
  sendInboxNotices: describe(nullableBoolean, '该仓库此类型规则的常规动态是否默认发送到机主收件箱（仅规则启用时生效）：true 启用通知，false 禁用通知，null 跟随全局默认。'),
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
  if (typeof raw.onlyMentioned === 'boolean') patch.onlyMentioned = raw.onlyMentioned;
  if (raw.mentionAccounts !== undefined) patch.mentionAccounts = splitTokens(raw.mentionAccounts as string | string[]);
  return patch;
}

export interface GitHubPluginOptions {
  apiClient?: GitHubApiClient;
  dbPath?: string;
  disableAutoBoardRefresh?: boolean;
}

interface CreateIssueInput {
  repo: string;
  title: string;
  body?: string;
  tracking?: boolean;
  topicId?: string;
}

interface CreatePrInput {
  repo: string;
  head: string;
  base: string;
  title: string;
  body?: string;
  draft?: boolean;
  tracking?: boolean;
  topicId?: string;
}

type BoardQuery = {
  topicId?: string;
  scope?: 'topic' | 'lineage' | 'all';
  tab?: 'board' | 'repos';
  repo?: string;
  kind?: ItemKind;
  state?: ItemState;
  tracked?: 'all' | 'tracked' | 'untracked';
  q?: string;
  selected?: string;
  page?: number;
};

export default function githubPlugin(home: Home, ext: ExternalPluginContext, testOpts: GitHubPluginOptions = {}): Plugin {
  return {
    name: 'github',
    title: 'GitHub 协作',
    about: '跟踪 GitHub 仓库的 PR 与 Issue（单归属路由、行内审查评论、延迟聚合通知与分页评论）。',
    group: '主题页',
    start(ctx) {
      const entry = ctx.get('entry');
      const topics = ctx.get('topics');
      // Released alpha.9 and alpha.10 use defaultMember; the routing API arrived in alpha.11.
      const hasTopicRouting = typeof ctx.get('a2a').handoffRecipient === 'function';
      const members = ctx.get('members');
      const push = ctx.get('push');
      const notices = ctx.get('notices');
      const by = 'plugin:' + ctx.name;
      const publisher = members.register(ctx, { name: 'GitHub', handle: 'github', needsHandling: true });

      // Persistent data lives under `~/.hostlet/data/github/` (preserved across plugin upgrades).
      const dataDir = home.path('data', 'github');
      mkdirSync(dataDir, { recursive: true });
      const store = new GitHubStore(testOpts.dbPath ?? home.path('data', 'github', 'github.db'));
      ctx.effect(() => store.close());

      const hubTopic = ext.topic();
      const hubId = hubTopic.id;

      /* The console's board is pushed per query (one row: the whole view). Anything that changes what a board shows
         syncs every query a console holds; the console reads only on (re)connect and never re-reads after a write. */
      const boardViews = push.scoped('github.board', {
        list: async (scope) => {
          const { page, ...rest } = Object.fromEntries(new URLSearchParams(scope));
          return [await boardView({ ...rest, ...(page ? { page: Number(page) } : {}) } as BoardQuery)];
        },
      });
      const publish = () => boardViews.sync();
      /* The board's topic scope follows the tree, and the repos tab shows the scan and polling tasks. */
      ctx.on('topic.updated', ({ tree, trashChanged }) => { if (tree || trashChanged?.length) publish(); });
      ctx.on('schedule.changed', publish);
      const ownerId = () => members.people()[0]?.id ?? 'owner';
      const readConfigAll = (): Record<string, unknown> => (ext?.config?.all?.() ?? {}) as Record<string, unknown>;
      const readDefaultIgnore = () => defaultGlobalIgnoreRules(readConfigAll());
      const readGlobalInboxNotices = (): boolean => ext?.config?.get?.('sendInboxNotices') !== false;
      ctx.on('config.changed', ({ scope }) => {
        if (scope === 'plugin:github') publish();
      });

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
      const resolveRepoRuleInboxNotice = (repo?: string, kind?: ItemKind): boolean | null => {
        if (!repo || !kind) return null;
        const repoCfg = store.getRepo(repo);
        if (!repoCfg) return null;
        const rule = kind === 'issue' ? repoCfg.issueRule : repoCfg.prRule;
        return rule.enabled ? (rule.sendInboxNotices ?? null) : null;
      };
      const resolveItemDefaultInboxNotice = (repo?: string, kind?: ItemKind): {
        enabled: boolean;
        source: 'repo_rule' | 'global';
      } => {
        const repoOverride = resolveRepoRuleInboxNotice(repo, kind);
        if (repoOverride !== null) {
          return { enabled: repoOverride, source: 'repo_rule' };
        }
        return { enabled: readGlobalInboxNotices(), source: 'global' };
      };
      const shouldSendInboxNotice = (opts?: {
        repo?: string;
        kind?: ItemKind;
        itemOverrides?: readonly (boolean | null)[];
      }): boolean => {
        const defaultEnabled = resolveItemDefaultInboxNotice(opts?.repo, opts?.kind).enabled;
        if (!opts?.itemOverrides?.length) return defaultEnabled;
        return opts.itemOverrides.some((override) => (override !== null ? override : defaultEnabled));
      };
      const sendTopicMessage: TrackerDelivery['sendTopicMessage'] = ({ topicId, memberId, noticeKey, noticeText, repo, kind, inboxOverrides, content, parts }) => {
        const topic = topics.get(topicId);
        if (!activeTopic(topic)) return;
        if (shouldSendInboxNotice({ repo, kind, itemOverrides: inboxOverrides })) {
          notices.add({
            from: publisher.sender,
            key: noticeKey,
            open: `chat-${topicId}`,
            text: noticeText,
          });
        }
        publisher.send({ topicId, content, parts, ...(memberId && { targets: [memberId] }) });
      };

      const tracker = new GitHubTracker({
        store,
        api,
        getDefaultIgnore: readDefaultIgnore,
        delivery: {
          sendTopicMessage,
          // Permanent failure pause alerts require owner attention and do not post a topic message,
          // so they always deliver to the inbox regardless of regular activity inbox-notice toggles.
          notifyPaused({ binding, error }) {
            const topic = topics.get(binding.topicId);
            if (!activeTopic(topic)) return;
            notices.add({
              from: publisher.sender,
              key: `github:paused:${binding.subjectKey}`,
              open: `chat-${binding.topicId}`,
              text: `GitHub 跟踪已暂停（${binding.repo}#${binding.number}）：${error.message}`,
            });
          },
          onChanged: publish,
        },
      });

      const createDiscussionTopic = (input: {
        repo: string;
        kind: ItemKind;
        number: number;
        title: string;
        url: string;
        author: string;
        parentTopicId?: string | null;
        memberId?: string | null;
        actor: string;
      }): Topic => {
        const parentId = input.parentTopicId && input.parentTopicId !== hubId ? input.parentTopicId : undefined;
        if (parentId) needTopic(parentId, true);
        const kindLabel = input.kind === 'pr' ? 'PR' : 'Issue';
        const shortRepo = input.repo.split('/')[1] ?? input.repo;
        const target = input.memberId;
        const route = target ? (hasTopicRouting ? { routing: { mode: 'fix' as const, target } } : { defaultMember: target }) : {};
        const created = topics.create({
          title: `${shortRepo}#${input.number} ${input.title}`.slice(0, 64),
          summary: `跟进 GitHub ${kindLabel} [${input.repo}#${input.number}](${input.url})（作者 @${input.author}）。`,
          ...(parentId ? { parentId } : {}),
          ...route,
        }, input.actor);
        ctx.when('works')?.link(created, { title: `${input.repo}#${input.number} ${input.title}`, url: input.url }, input.actor);
        return created;
      };

      const board = new GitHubBoardService({
        store,
        api,
        tracker,
        callbacks: {
          fallbackTopicId: () => hubId,
          createTopicForItem({ repo, item, parentTopicId, memberId }) {
            return createDiscussionTopic({
              repo: repo.repo,
              kind: item.kind,
              number: item.number,
              title: item.title,
              url: item.url,
              author: item.author,
              parentTopicId,
              memberId,
              actor: by,
            }).id;
          },
          sendNewItemNotification({ topicId, memberId, item, autoReply }) {
            const label = item.kind === 'pr' ? 'PR' : 'Issue';
            const lines = [
              `GitHub 新增 ${label}：[${item.repo}#${item.number} ${singleLine(item.title)}](${singleLine(item.url)})（作者 @${singleLine(item.author)}）`,
            ];
            if (autoReply) {
              lines.push('', '已开启自动回复：请阅读内容并评估是否需要直接在 GitHub 做出回复，完成后汇报结果。');
            }
            sendTopicMessage({
              topicId,
              memberId,
              noticeKey: `github:new:${item.subjectKey}`,
              noticeText: `${item.repo}#${item.number} 新增 ${label}：${item.title}`,
              repo: item.repo,
              kind: item.kind,
              content: lines.join('\n'),
              parts: item.body ? [{ type: 'excerpt', author: item.author, text: item.body, url: item.url }] : [],
            });
          },
          onChanged: publish,
        },
      });

      ctx.when('skills', (skills) => skills.registerDir(fileURLToPath(new URL('./skills', import.meta.url))));
      const githubSessionHint = (lang: string | undefined) => lang === 'en'
        ? '- Prefer host_invoke github.issue_create / github.pr_create when opening GitHub issues or PRs (handles approval and auto-tracking); if created via gh, register tracking with github.item_update.'
        : '- 提 GitHub Issue / PR 优先经 host_invoke 调 github.issue_create / github.pr_create（自带审批与自动 tracking）；如经 gh 创建，创建后用 github.item_update 补登记。';
      // Only when plugin:github is enabled and the member can actually call host_invoke in the hostlet tool group.
      const hostInvokeHere = (topicId: string) => !!ctx.when('tools')?.servers(topicId)
        .some(({ server, tools }) => server === HOST_INVOKE_SERVER && topics.uses(topicId, `tools:${server}`, true) && tools.some((tool) => tool.name === 'host_invoke'));
      ctx.use({
        phase: Phase.SESSION_INIT,
        handle(sessionCtx) {
          if (topics.uses?.(sessionCtx.topicId, 'plugin:github', true) === false || !hostInvokeHere(sessionCtx.topicId)) return;
          sessionCtx.systemPrompt.append(githubSessionHint(sessionCtx.lang));
        },
        get: () => ({
          title: '提 GitHub Issue / PR 优先用插件接口以自动开启跟踪',
          when: '每段会话开头',
          content: githubSessionHint(ctx.runtime?.has?.('i18n') ? ctx.get('i18n').lang() : undefined),
        }),
      });
      ctx.effect(entry.group('github', 'GitHub PR/Issue 看板、创建 Issue / PR、单归属跟踪与仓库配置'));

      const op = (
        name: string,
        route: Op['http'],
        about: string,
        input: Schema,
        run: (args: any, caller: Caller) => unknown,
        opts: { agent?: boolean } = {},
      ) => ctx.effect(entry.op({
        name: `github.${name}`,
        http: route,
        about,
        input,
        run,
        ...(opts.agent ? { agent: true } : {}),
      }));

      const scheduleTasks = async () => {
        const tasks = (ctx.when('schedule') ? await entry.invoke('schedule.tasks', {}).catch(() => []) : []) as Array<{ key?: string; rule: string; enabled: boolean; next: number }>;
        return {
          task: tasks.find(({ key }) => key === REPOSITORY_SCAN_KEY) ?? null,
          trackingTask: tasks.find(({ key }) => key === TRACKING_POLL_KEY) ?? null,
        };
      };

      const decorateItem = (
        item: ReturnType<GitHubStore['listItems']>['items'][number],
        bindingMap: ReadonlyMap<string, NonNullable<ReturnType<GitHubStore['getTracking']>>>,
      ) => {
        const tracking = bindingMap.get(item.subjectKey) ?? null;
        const inheritedInbox = tracking ? resolveItemDefaultInboxNotice(item.repo, item.kind) : null;
        return {
          ...item,
          state: itemState(item),
          tracking: tracking ? {
            topicId: tracking.topicId,
            memberId: tracking.memberId,
            note: tracking.note,
            onlyMentioned: tracking.onlyMentioned,
            mentionAccounts: tracking.mentionAccounts,
            autoReply: tracking.autoReply,
            sendInboxNotices: tracking.sendInboxNotices,
            effectiveInboxNotices: tracking.sendInboxNotices ?? inheritedInbox!.enabled,
            inheritedInboxNotices: inheritedInbox,
            status: tracking.status,
            lastError: tracking.lastError,
            baseline: tracking.baseline,
            updatedAt: tracking.updatedAt,
          } : null,
        };
      };

      const repoDefaultsFor = (repo: string) => {
        const ignore = store.getRepo(repo)?.ignore;
        return { onlyMentioned: Boolean(ignore?.onlyMentioned), mentionAccounts: ignore?.mentionAccounts ?? [] };
      };

      // Non-blocking auto-refresh when opening or searching the board (at most once per 60s).
      let lastAutoRefreshAt = 0;
      const maybeAutoRefreshBoard = (repoName?: string) => {
        if (testOpts.disableAutoBoardRefresh) return;
        const now = Date.now();
        if (now - lastAutoRefreshAt < 60_000) return;
        const enabledRepos = store.listRepos({ enabledOnly: true });
        if (!enabledRepos.length) return;
        lastAutoRefreshAt = now;
        const promise = repoName && enabledRepos.some((r) => r.repo.toLowerCase() === repoName.toLowerCase())
          ? board.syncRepo(repoName)
          : board.syncAllEnabledRepos();
        void promise.catch(() => {});
      };

      // ---- 1. Console Read Model & Connection Test ----
      op('connection_test', ['POST', `${API}/connection-test`], '校验当前 GitHub 凭据及可选仓库可达性。', object({
        repo: string,
      }), async (args: { repo?: string }) => {
        const { login, source } = await api.getSelfLogin();
        let repoInfo: { fullName: string; private: boolean } | null = null;
        if (args.repo?.trim()) {
          const canonical = normalizeRepo(args.repo);
          const { data } = await api.getJson<{ full_name?: string; private?: boolean }>(`/repos/${canonical}`);
          repoInfo = { fullName: data?.full_name ?? canonical, private: data?.private === true };
        }
        return { ok: true, login, source, repo: repoInfo };
      });

      op('board_view', ['GET', `${API}/board`], '读取控制台两层 GitHub 视图（看板 / 仓库）与选中详情。', object({
        topicId: string,
        scope: enumeration(['topic', 'lineage', 'all']),
        tab: enumeration(['board', 'repos']),
        repo: string,
        kind: kindInput,
        state: stateInput,
        tracked: trackedInput,
        q: string,
        selected: string,
        page: integer,
      }), async (args: BoardQuery) => {
        if ((args.tab ?? 'board') === 'board' && !args.selected) maybeAutoRefreshBoard(args.repo);
        return (await boardViews.read(queryScope(args)))[0];
      });

      async function boardView(args: BoardQuery) {
        const topicId = args.topicId || hubId;
        const scope = args.scope ?? 'topic';
        const tab = args.tab === 'repos' ? 'repos' : 'board';
        const allRepos = store.listRepos();
        const topicIds = scope === 'all' ? undefined : topics.scopeIds(topicId, scope);
        const linkedHere = (rule: AutoTrackRule) => !topicIds || (
          rule.enabled && rule.topicMode === 'linked_topic' && rule.topicId !== null && topicIds.includes(rule.topicId)
        );
        const reposByKind = {
          issue: allRepos.filter((r) => linkedHere(r.issueRule)).map((r) => r.repo),
          pr: allRepos.filter((r) => linkedHere(r.prRule)).map((r) => r.repo),
        };
        const repoOptions = new Map(store.listTrackedRepoNames(topicIds).map((repo) => [repo.toLowerCase(), repo]));
        for (const repo of [...reposByKind.issue, ...reposByKind.pr]) repoOptions.set(repo.toLowerCase(), repo);
        const page = store.listItems({
          repo: args.repo,
          boardScope: { reposByKind, topicIds },
          kind: args.kind,
          state: args.state,
          tracked: args.tracked,
          q: args.q,
          limit: BOARD_PAGE_SIZE,
          page: args.page,
        });

        const bindings = store.listTrackingByKeys(page.items.map((i) => i.subjectKey));
        const byState = Object.groupBy(
          page.items.map((item) => decorateItem({ ...item, body: '' }, bindings)),
          (item) => item.state,
        );
        const groups = ITEM_STATES.flatMap((state) => byState[state] ? [{ state, items: byState[state] }] : []);

        let detail = null;
        if (args.selected) {
          const item = store.getItem(args.selected);
          if (item) {
            const binding = store.getTracking(item.subjectKey);
            const map = new Map(binding ? [[item.subjectKey, binding]] : []);
            detail = {
              ...decorateItem(item, map),
              repoDefaults: repoDefaultsFor(item.repo),
              events: store.listEvents(item.subjectKey, { limit: 20 }).items,
            };
          }
        }

        const inboxNotices = {
          global: readGlobalInboxNotices(),
        };
        const selfLogin = await api.getSelfLogin().then((r) => r.login).catch(() => null);
        const management = tab === 'repos'
          ? { ...await scheduleTasks(), inbox: inboxNotices, pendingDigests: store.listPendingDigests().length }
          : undefined;

        return {
          hubId,
          topicId,
          scope,
          tab,
          selfLogin,
          defaultIgnore: readDefaultIgnore(),
          inboxNotices,
          repos: allRepos,
          repoOptions: [...repoOptions.values()].sort((a, b) => a.localeCompare(b)),
          totalItems: page.total,
          page: page.page,
          totalPages: Math.ceil(page.total / BOARD_PAGE_SIZE),
          groups,
          detail,
          management,
        };
      }

      // ---- 2. Unified Public / MCP Operations (8 orthogonal tools) ----

      op(
        'items_query',
        ['GET', `${API}/items`],
        '统一分页查询看板中的 PR / Issue 列表（支持按仓库、类型、状态、是否 Tracking 与关键字筛选，附唯一 Tracking 归属，严格 64KB 预算）。',
        object({
          repo: describe(string, '按仓库筛选，使用 owner/repo。'),
          kind: kindInput,
          state: stateInput,
          tracked: trackedInput,
          q: describe(string, '搜索标题、编号、作者或仓库。'),
          limit: describe(integer, '每页最多返回的条目数，默认为 50，上限 100。'),
          cursor: cursorInput,
        }),
        (args: {
          repo?: string;
          kind?: ItemKind;
          state?: ItemState;
          tracked?: 'all' | 'tracked' | 'untracked';
          q?: string;
          limit?: number;
          cursor?: string;
        }) => {
          const page = store.listItems(args);
          const bindings = store.listTrackingByKeys(page.items.map((i) => i.subjectKey));
          const compact = page.items.map(({ body: _body, ...rest }) => decorateItem({ ...rest, body: '' }, bindings));
          const budgeted = fitByteBudget(compact, (i) => `${i.updatedAt}|${i.subjectKey}`);
          return {
            total: page.total,
            items: budgeted.items,
            nextCursor: budgeted.budgetHit ? budgeted.nextCursor : page.nextCursor,
            budgetTruncated: budgeted.budgetHit,
          };
        },
        { agent: true },
      );

      op(
        'item_get',
        ['GET', `${API}/item`],
        '以 subjectKey 或完整 GitHub URL 读取 PR / Issue 的详情、唯一 Tracking 归属与近期事件，可选实时刷新。',
        object({
          subjectKey: keyInput,
          url: urlInput,
          refresh: describe(boolean, '传 true 强制向 GitHub 获取最新快照。缺少详情缓存时自动获取。'),
        }),
        async (args: { subjectKey?: string; url?: string; refresh?: boolean }) => {
          if (args.subjectKey === undefined && args.url === undefined) throw new Error('请提供 subjectKey 或完整的 GitHub PR / Issue 链接');
          const parsed = args.subjectKey !== undefined ? parseSubjectKey(args.subjectKey) : parseSubjectUrl(args.url!);
          const key = subjectKeyOf(parsed.kind, parsed.repo, parsed.number);
          const cached = store.getItem(key);
          const item = args.refresh || cached?.detailSyncedAt == null
            ? await board.refreshItemDetail(parsed.repo, parsed.kind, parsed.number)
            : cached;
          const binding = store.getTracking(key);
          const map = new Map(binding ? [[key, binding]] : []);
          const events = store.listEvents(key, { limit: 20 }).items;
          return { item: { ...decorateItem(item, map), repoDefaults: repoDefaultsFor(item.repo) }, events };
        },
        { agent: true },
      );

      op(
        'item_comments',
        ['GET', `${API}/comments`],
        '分页读取指定 PR / Issue 的评论与行内代码审查评论（支持 surface 筛选、游标翻页与 64KB 预算）。',
        object({
          subjectKey: keyInput,
          surface: describe(enumeration(['all', 'conversation', 'inline', 'review']), '评论来源。可选全部、普通讨论、行内评论或审查正文。'),
          limit: describe(integer, '每页最多返回的评论数，默认为 20，上限 50。'),
          cursor: cursorInput,
          order: describe(enumeration(['newest', 'oldest']), '按时间分页，默认为 newest。翻页时沿用同一顺序。'),
          refresh: describe(boolean, '传 true 先按需刷新 GitHub 评论缓存。'),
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
        { agent: true },
      );

      const finalizeCreatedItem = async (
        snapshot: SubjectSnapshot,
        topicId: string | null,
        caller: Caller,
      ) => {
        const { subjectKey, repo, kind, number, title, url } = snapshot;
        const label = kind === 'pr' ? 'PR' : 'Issue';
        const created = { subjectKey, repo, number, title, url, ...(kind === 'pr' ? { draft: snapshot.draft } : {}) };
        try {
          const topic = topicId ? topics.get(topicId) : undefined;
          if (topic && activeTopic(topic)) {
            const route = topic.routing;
            let memberId = caller.member?.id;
            if (memberId === undefined) {
              if (route?.mode === 'fix' && route.target !== 'topic') memberId = route.target;
              if (!hasTopicRouting && 'defaultMember' in topic && typeof topic.defaultMember === 'string') {
                memberId = topic.defaultMember;
              }
            }
            const { binding } = await tracker.bind({
              repo, kind, number, topicId: topic.id, snapshot,
              memberId: memberId ?? null,
              onlyMentioned: false,
            });
            return { ...created, tracking: { topicId: binding.topicId, memberId: binding.memberId } };
          }
          tracker.persistSnapshotToBoard(snapshot);
          publish();
          return {
            ...created, tracking: null,
            ...(topicId ? { localError: `关联主题已不可用，请用 ${label} 链接重新登记跟踪。` } : {}),
          };
        } catch (error) {
          // The GitHub write succeeded. Return the link so a local failure can be retried via item_update.
          return { ...created, tracking: null, localError: redactErrorMessage(error) };
        }
      };

      ctx.effect(entry.op({
        name: 'github.issue_create',
        http: ['POST', `${API}/issues`],
        about: '在 GitHub 创建 Issue，默认关联当前主题并开启跟踪。',
        agent: 'approve',
        workload: 'external',
        topic: 'topicId',
        input: object({
          repo: repoInput,
          title: describe(string, 'Issue 标题。'),
          body: describe(string, 'Issue 正文（支持 Markdown）。'),
          tracking: describe(boolean, '默认开启跟踪。传 false 仅创建 Issue。'),
          topicId: describe(string, '开启跟踪时的关联主题。'),
        }, ['repo', 'title']),
        normalize(args: CreateIssueInput) {
          const title = args.title.trim();
          if (!title) throw new Error('请填写 Issue 标题');
          return { ...args, repo: normalizeRepo(args.repo), title };
        },
        validate(args: CreateIssueInput, caller) {
          if (args.tracking !== false) needTopic(args.topicId ?? caller.topicId ?? hubId, true);
        },
        approval(args: CreateIssueInput) {
          return {
            title: '在 GitHub 创建 Issue',
            target: args.repo,
            impact: `使用当前 GitHub 凭据发布「${singleLine(args.title)}」。${args.tracking === false ? '' : '创建后开启跟踪。'}`,
            risk: '仓库有访问权限的人可见，GitHub 可能通知订阅者。',
          };
        },
        async run(args: CreateIssueInput, caller) {
          const topicId = args.tracking === false ? null : (args.topicId ?? caller.topicId ?? hubId);
          const snapshot = await api.createIssue(args.repo, { title: args.title, body: args.body });
          return finalizeCreatedItem(snapshot, topicId, caller);
        },
      }));

      ctx.effect(entry.op({
        name: 'github.pr_create',
        http: ['POST', `${API}/pulls`],
        about: '在 GitHub 创建 PR，默认关联当前主题并开启跟踪。',
        agent: 'approve',
        workload: 'external',
        topic: 'topicId',
        input: object({
          repo: repoInput,
          head: describe(string, '源分支名；跨 fork 提 PR 时写 owner:branch。'),
          base: describe(string, '目标分支名，例如 main。'),
          title: describe(string, 'PR 标题。'),
          body: describe(string, 'PR 正文（支持 Markdown）。'),
          draft: describe(boolean, '传 true 创建为草稿 PR（Draft）。'),
          tracking: describe(boolean, '默认开启跟踪。传 false 仅创建 PR。'),
          topicId: describe(string, '开启跟踪时的关联主题，省略时默认当前主题。'),
        }, ['repo', 'head', 'base', 'title']),
        normalize(args: CreatePrInput) {
          const head = args.head.trim();
          const base = args.base.trim();
          const title = args.title.trim();
          if (!head) throw new Error('请填写源分支 head');
          if (!base) throw new Error('请填写目标分支 base');
          if (!title) throw new Error('请填写 PR 标题');
          return { ...args, repo: normalizeRepo(args.repo), head, base, title };
        },
        validate(args: CreatePrInput, caller) {
          if (args.tracking !== false) needTopic(args.topicId ?? caller.topicId ?? hubId, true);
        },
        approval(args: CreatePrInput) {
          return {
            title: args.draft ? '在 GitHub 创建草稿 PR' : '在 GitHub 创建 PR',
            target: args.repo,
            impact: `使用当前 GitHub 凭据将 ${singleLine(args.head)} 合入 ${singleLine(args.base)}，发布「${singleLine(args.title)}」。${args.tracking === false ? '' : '创建后开启跟踪。'}`,
            risk: '仓库有访问权限的人可见，GitHub 可能触发 CI 并通知订阅者。',
          };
        },
        async run(args: CreatePrInput, caller) {
          const topicId = args.tracking === false ? null : (args.topicId ?? caller.topicId ?? hubId);
          const snapshot = await api.createPullRequest(args.repo, {
            title: args.title,
            head: args.head,
            base: args.base,
            body: args.body,
            draft: args.draft,
          });
          return finalizeCreatedItem(snapshot, topicId, caller);
        },
      }));

      op(
        'item_update',
        ['POST', `${API}/item`],
        '用 subjectKey、完整 GitHub URL 或 repo/kind/number 登记、修改、重试或取消 PR / Issue 的唯一跟踪归属。',
        object({
          subjectKey: keyInput,
          url: urlInput,
          repo: repoInput,
          kind: kindInput,
          number: describe(integer, 'GitHub PR 或 Issue 编号，与 repo、kind 一起使用。'),
          tracking: describe(boolean, 'true 开启跟踪，false 取消跟踪。'),
          topicId: describe(nullableString, '跟踪归属的主题 ID。省略或传 null 时沿用已有归属或默认路由。'),
          createTopic: describe(boolean, '传 true 为此条目新建跟踪主题。'),
          memberId: describe(nullableString, '负责成员的 ID。传 null 清除，省略沿用已有设置或调用成员。'),
          note: describe(nullableString, '跟踪备注。传 null 清除。'),
          onlyMentioned: describe(nullableBoolean, '是否只通知 @ 指定账号的评论，null 表示沿用仓库默认值。'),
          mentionAccounts: describe(nullableStrings, '此条目关注的 GitHub 账号。传 null 使用默认账号。'),
          autoReply: describe(boolean, '是否在通知中提示负责成员评估是否在 GitHub 回复。'),
          sendInboxNotices: describe(nullableBoolean, '是否将该条目的常规动态同步发送到机主收件箱：true 启用通知，false 禁用通知，null 继承当前默认策略（启用的仓库 Issue / PR 规则 > 全局默认）。'),
          retry: describe(boolean, '重试暂停或退避中的跟踪，并立即检查一次。'),
        }),
        async (args: {
          subjectKey?: string;
          url?: string;
          repo?: string;
          kind?: ItemKind;
          number?: number;
          tracking?: boolean;
          topicId?: string | null;
          createTopic?: boolean;
          memberId?: string | null;
          note?: string | null;
          onlyMentioned?: boolean | null;
          mentionAccounts?: string[] | null;
          autoReply?: boolean;
          sendInboxNotices?: boolean | null;
          retry?: boolean;
        }, caller) => {
          const parsed = args.subjectKey !== undefined
            ? parseSubjectKey(args.subjectKey)
            : args.url !== undefined
              ? parseSubjectUrl(args.url)
              : args.repo && args.kind && args.number !== undefined
                ? { kind: args.kind, repo: normalizeRepo(args.repo), number: args.number }
                : (() => { throw new Error('请提供 subjectKey、完整的 GitHub PR / Issue 链接，或同时提供 repo、kind 和 number'); })();
          const key = subjectKeyOf(parsed.kind, parsed.repo, parsed.number);
          const wantsBind =
            args.tracking === true ||
            args.topicId !== undefined ||
            args.createTopic === true ||
            args.memberId !== undefined ||
            args.note !== undefined ||
            args.onlyMentioned !== undefined ||
            args.mentionAccounts !== undefined ||
            args.autoReply !== undefined ||
            args.sendInboxNotices !== undefined;
          const existing = store.getTracking(key);
          const freshSnapshot = args.tracking !== false && wantsBind && !existing
            ? await tracker.prepareSnapshot(parsed.repo, parsed.kind, parsed.number)
            : null;
          const item = store.getItem(key) ?? await board.refreshItemDetail(parsed.repo, parsed.kind, parsed.number);

          if (args.tracking === false) {
            tracker.unbind(key);
          } else if (wantsBind) {
            const repoCfg = store.getRepo(item.repo);
            const defaultRuleTopic = item.kind === 'issue' ? repoCfg?.issueRule.topicId : repoCfg?.prRule.topicId;
            let targetTopicId = args.topicId?.trim() || existing?.topicId || defaultRuleTopic || caller.topicId || hubId;
            const resolvedMember = args.memberId !== undefined
              ? (args.memberId ? args.memberId.trim() : null)
              : (existing?.memberId ?? caller.member?.id ?? null);
            if (args.createTopic) {
              const created = createDiscussionTopic({
                repo: item.repo,
                kind: item.kind,
                number: item.number,
                title: item.title,
                url: item.url,
                author: item.author,
                parentTopicId: defaultRuleTopic ?? caller.topicId,
                memberId: resolvedMember,
                actor: caller.member?.id ?? ownerId(),
              });
              targetTopicId = created.id;
            } else {
              needTopic(targetTopicId, true);
            }
            await tracker.bind({
              repo: item.repo,
              kind: item.kind,
              number: item.number,
              topicId: targetTopicId,
              memberId: resolvedMember,
              note: args.note !== undefined ? (args.note ? args.note.trim() : null) : existing?.note,
              onlyMentioned: args.onlyMentioned !== undefined ? args.onlyMentioned : existing?.onlyMentioned,
              mentionAccounts: args.mentionAccounts !== undefined
                ? (args.mentionAccounts === null ? null : splitTokens(args.mentionAccounts))
                : existing?.mentionAccounts,
              autoReply: args.autoReply !== undefined ? args.autoReply : existing?.autoReply,
              sendInboxNotices: args.sendInboxNotices !== undefined ? args.sendInboxNotices : existing?.sendInboxNotices,
              ...(freshSnapshot ? { snapshot: freshSnapshot } : {}),
            });
          }

          if (args.retry) {
            const resumed = tracker.retry(key);
            await tracker.pollOne(resumed);
          }

          const latestItem = store.getItem(key) ?? item;
          const binding = store.getTracking(key);
          const map = new Map(binding ? [[key, binding]] : []);
          publish();
          return { item: decorateItem(latestItem, map) };
        },
        { agent: true },
      );

      op(
        'repos_list',
        ['GET', `${API}/repos`],
        '查询 GitHub 仓库、Issue / PR 通知规则、过滤规则，以及仓库扫描和跟踪轮询的定时任务。',
        object({ topicId: describe(string, '只查与指定 Hostlet 主题关联的仓库。省略时列出所有配置。') }),
        async (args: { topicId?: string }) => {
          const { task, trackingTask } = await scheduleTasks();
          return {
            hubId,
            repos: store.listRepos({ topicIds: args.topicId ? [args.topicId] : undefined }),
            schedule: task,
            trackingSchedule: trackingTask,
            inboxNotices: {
              global: readGlobalInboxNotices(),
            },
            pendingDigests: store.listPendingDigests().length,
          };
        },
        { agent: true },
      );

      op(
        'inbox_notices_set',
        ['POST', `${API}/inbox-notices`],
        '更新 GitHub 常规动态的全局收件箱通知开关。',
        object({
          global: describe(nullableBoolean, '是否默认将常规动态同步发送到机主收件箱；传 null 恢复默认开启。'),
        }, ['global']),
        (args: { global: boolean | null }) => {
          ext.config.set('sendInboxNotices', args.global);
          publish();
          return { inbox: { global: readGlobalInboxNotices() } };
        },
      );

      op(
        'repo_update',
        ['POST', `${API}/repos`],
        '新增或修改一个 GitHub 仓库配置（支持暂停/启用、独立的 Issue 通知 / PR 通知规则与关联主题、延迟聚合策略、自动回复以及仓库级过滤规则）。',
        object({
          repo: repoInput,
          enabled: describe(boolean, '是否启用这个仓库的定时同步。'),
          issueRule: describe(autoTrackRuleSchema, '新 Issue 的通知与跟踪规则。'),
          prRule: describe(autoTrackRuleSchema, '新 PR 的通知与跟踪规则。'),
          ignore: describe(ignorePatchSchema, '仓库的通知过滤配置。提供时保存为该仓库的整份过滤设置。'),
          syncNow: describe(boolean, '是否立即同步。新启用仓库默认同步一次。'),
        }, ['repo']),
        async (args: {
          repo: string;
          enabled?: boolean;
          issueRule?: AutoTrackRulePatch;
          prRule?: AutoTrackRulePatch;
          ignore?: Record<string, unknown>;
          syncNow?: boolean;
        }) => {
          const existing = store.getRepo(args.repo);
          if (args.issueRule?.topicId) needTopic(args.issueRule.topicId, true);
          if (args.prRule?.topicId) needTopic(args.prRule.topicId, true);
          const selfLogin = !existing ? await api.getSelfLogin().then((r) => r.login).catch(() => null) : null;
          const saved = store.upsertRepo({
            repo: args.repo,
            enabled: args.enabled,
            issueRule: args.issueRule,
            prRule: args.prRule,
            ignore: parseIgnorePatch(args.ignore),
            defaultIgnore: readDefaultIgnore(),
            selfLogin,
          });
          let syncResult: { synced: number; notModified: boolean; autoTracked: number } | null = null;
          let syncError: string | null = null;
          if ((args.syncNow !== false && !existing && saved.enabled) || (args.syncNow === true && saved.enabled)) {
            try {
              syncResult = await board.syncRepo(saved.repo);
            } catch (error) {
              syncError = redactErrorMessage(error);
            }
          }
          publish();
          return { repo: store.getRepo(saved.repo) ?? saved, syncResult, syncError };
        },
        { agent: true },
      );

      op(
        'repo_delete',
        ['POST', `${API}/repos/delete`],
        '删除一个已配置的 GitHub 仓库（保留历史缓存记录）。',
        object({ repo: repoInput }, ['repo']),
        (args: { repo: string }) => {
          const deleted = store.removeRepo(args.repo);
          publish();
          return { deleted, repo: normalizeRepo(args.repo) };
        },
        { agent: true },
      );

      op(
        'sync',
        ['POST', `${API}/sync`],
        '执行 GitHub 仓库扫描、已跟踪条目轮询及到期摘要发送。可指定只运行其中一项。',
        object({
          scope: describe(enumeration(['repos', 'tracking']), 'repos 扫描仓库，tracking 轮询已跟踪条目。省略时执行两项。'),
          repo: describe(repoInput, '要扫描的仓库，使用 owner/repo 或 GitHub 仓库链接。'),
          forceFlushDigests: describe(boolean, '传 true 立即发送已积累的摘要。'),
        }),
        async (args: { scope?: 'repos' | 'tracking'; repo?: string; forceFlushDigests?: boolean }) => {
          let repoSummary = null;
          if (args.scope !== 'tracking') {
            repoSummary = args.repo?.trim()
              ? { syncedRepos: 1, ...(await board.syncRepo(args.repo)) }
              : await board.syncAllEnabledRepos();
          }
          const pollSummary = args.scope === 'repos' ? null : await tracker.pollDueBatch({ maxItems: 25, budgetMs: 45_000 });
          const extraFlush = args.scope === 'repos' || args.forceFlushDigests
            ? tracker.flushDigests({ force: args.forceFlushDigests }).flushedEntries
            : 0;
          return {
            repos: repoSummary,
            tracking: pollSummary,
            flushedDigests: (pollSummary?.flushedDigests ?? 0) + extraFlush,
          };
        },
        { agent: true },
      );

      // Reuse the repository scan key so schedule keeps the owner's saved rule and switch.
      ctx.when('schedule', (schedule) => schedule.register({
        key: REPOSITORY_SCAN_KEY,
        when: { kind: 'every', minutes: 30 },
        op: 'github.sync',
        args: { scope: 'repos' },
        about: '定时扫描 GitHub 仓库，刷新看板并发现新 PR / Issue',
        ref: `chat-${hubId}`,
      }, by));
      ctx.when('schedule', (schedule) => schedule.register({
        key: TRACKING_POLL_KEY,
        when: { kind: 'every', minutes: 5 },
        op: 'github.sync',
        args: { scope: 'tracking' },
        about: '定时轮询已跟踪的 GitHub PR / Issue',
        ref: `chat-${hubId}`,
      }, by));

      publish();
    },
  };
}
