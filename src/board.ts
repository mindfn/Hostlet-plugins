import {
  ISSUE_BOARD_STATES,
  PR_BOARD_STATES,
  mentionsAnyAccount,
  normalizeRepo,
  redactErrorMessage,
  type AutoTrackRule,
  type BoardState,
  type CommentSurface,
  type IssueBoardState,
  type ItemKind,
  type PrBoardState,
  type RepoConfig,
  type TrackedItem,
} from './model.ts';
import type { GitHubApiClient, RepoItemSummary } from './github-api.ts';
import type { GitHubStore } from './store.ts';
import type { GitHubTracker } from './tracker.ts';

export function deriveBoardState(item: Pick<
  TrackedItem,
  'kind' | 'state' | 'mergeableState' | 'reviewDecision' | 'unresolvedThreads' | 'commentCount' | 'manualBoardState'
>): BoardState {
  if (item.kind === 'pr') {
    if (item.state === 'merged') return 'merged';
    if (item.state === 'closed') return 'closed';
    if (item.manualBoardState && (PR_BOARD_STATES as readonly string[]).includes(item.manualBoardState)) {
      return item.manualBoardState;
    }
    if (item.mergeableState === 'DIRTY' || item.mergeableState === 'CONFLICTING') return 'has_conflict';
    if (!item.reviewDecision || item.reviewDecision === 'CHANGES_REQUESTED' || item.unresolvedThreads > 0) {
      return 'needs_review';
    }
    return 'in_review';
  }

  if (item.state === 'closed') return 'closed';
  if (item.manualBoardState && (ISSUE_BOARD_STATES as readonly string[]).includes(item.manualBoardState)) {
    return item.manualBoardState;
  }
  return item.commentCount > 0 ? 'discussing' : 'unreplied';
}

export function isValidBoardState(kind: ItemKind, state: string): state is BoardState {
  return kind === 'pr'
    ? (PR_BOARD_STATES as readonly string[]).includes(state)
    : (ISSUE_BOARD_STATES as readonly string[]).includes(state);
}

export interface BoardCallbacks {
  fallbackTopicId(): string;
  createTopicForItem(input: {
    repo: RepoConfig;
    item: RepoItemSummary;
    parentTopicId: string | null;
    memberId: string | null;
  }): string;
  sendNewItemNotification(input: {
    topicId: string;
    memberId: string | null;
    item: RepoItemSummary;
    autoReply: boolean;
  }): void;
  onChanged?(): void;
}

export class GitHubBoardService {
  private readonly store: GitHubStore;
  private readonly api: GitHubApiClient;
  private readonly tracker: GitHubTracker;
  private readonly callbacks: BoardCallbacks;
  private syncingRepos = new Set<string>();

  constructor(opts: {
    store: GitHubStore;
    api: GitHubApiClient;
    tracker: GitHubTracker;
    callbacks: BoardCallbacks;
  }) {
    this.store = opts.store;
    this.api = opts.api;
    this.tracker = opts.tracker;
    this.callbacks = opts.callbacks;
  }

  private async handleAutoTrackNewItem(
    config: RepoConfig,
    summary: RepoItemSummary,
    rule: AutoTrackRule,
    selfLogin: string | null,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (!rule.enabled || summary.state !== 'open') return false;
    if (this.store.getTracking(summary.subjectKey)) return false;

    if (rule.mentionMode === 'mention_only') {
      const accounts = rule.mentionAccounts.length ? rule.mentionAccounts : (selfLogin ? [selfLogin] : []);
      if (accounts.length && !mentionsAnyAccount(`${summary.title}\n${summary.body}`, accounts)) {
        return false;
      }
    }

    const topicId = rule.topicMode === 'new_topic'
      ? this.callbacks.createTopicForItem({
          repo: config,
          item: summary,
          parentTopicId: rule.topicId,
          memberId: rule.defaultMember,
        })
      : (rule.topicId || this.callbacks.fallbackTopicId());

    await this.tracker.bind({
      repo: config.repo,
      kind: summary.kind,
      number: summary.number,
      topicId,
      memberId: rule.defaultMember,
      autoReply: rule.autoReply,
      signal,
    });

    if (rule.notifyMode === 'digest') {
      this.store.enqueueDigest({
        repo: config.repo,
        kind: summary.kind,
        topicId,
        memberId: rule.defaultMember,
        subjectKey: summary.subjectKey,
        title: `${config.repo}#${summary.number} ${summary.title}`,
        url: summary.url,
        summary: `新增 ${summary.kind.toUpperCase()}（由 @${summary.author} 创建）`,
        excerpt: summary.body || null,
        actor: summary.author,
        autoReply: rule.autoReply,
        createdAt: Date.now(),
      });
    } else {
      this.callbacks.sendNewItemNotification({
        topicId,
        memberId: rule.defaultMember,
        item: summary,
        autoReply: rule.autoReply,
      });
    }
    return true;
  }

  async syncRepo(repoName: string, signal?: AbortSignal): Promise<{
    repo: string;
    synced: number;
    notModified: boolean;
    autoTracked: number;
  }> {
    const repo = normalizeRepo(repoName);
    const config = this.store.getRepo(repo);
    if (!config) throw new Error(`仓库未登记：${repo}`);
    const lockKey = repo.toLowerCase();
    if (this.syncingRepos.has(lockKey)) {
      return { repo: config.repo, synced: 0, notModified: true, autoTracked: 0 };
    }
    this.syncingRepos.add(lockKey);
    const firstSync = config.lastSyncedAt === null;
    try {
      const { items, notModified } = await this.api.fetchRepoBoardItems(config.repo, { signal });
      const selfLogin = !firstSync && (config.issueRule.enabled || config.prRule.enabled)
        ? await this.api.getSelfLogin(signal).then((r) => r.login).catch(() => null)
        : null;
      const now = Date.now();
      let autoTracked = 0;
      let maxIssueNumber = config.lastIssueNumber;
      let maxPrNumber = config.lastPrNumber;

      for (const summary of items) {
        if (summary.kind === 'issue' && summary.number > maxIssueNumber) maxIssueNumber = summary.number;
        if (summary.kind === 'pr' && summary.number > maxPrNumber) maxPrNumber = summary.number;

        const existing = this.store.getItem(summary.subjectKey);
        const isBrandNewByCursor = summary.kind === 'issue'
          ? summary.number > config.lastIssueNumber
          : summary.number > config.lastPrNumber;

        const draft: TrackedItem = {
          subjectKey: summary.subjectKey,
          repo: config.repo,
          kind: summary.kind,
          number: summary.number,
          title: summary.title,
          body: summary.body,
          url: summary.url,
          author: summary.author,
          state: summary.state,
          draft: summary.draft,
          labels: summary.labels,
          headSha: summary.headSha ?? existing?.headSha ?? null,
          mergeableState: existing?.mergeableState ?? null,
          ciStatus: existing?.ciStatus ?? 'unknown',
          ciBlockers: existing?.ciBlockers ?? 0,
          reviewDecision: existing?.reviewDecision ?? null,
          unresolvedThreads: existing?.unresolvedThreads ?? 0,
          commentCount: summary.commentCount,
          boardState: existing?.boardState ?? (summary.kind === 'pr' ? 'in_review' : 'unreplied'),
          manualBoardState: existing?.manualBoardState ?? null,
          createdAt: summary.createdAt,
          updatedAt: summary.updatedAt,
          syncedAt: now,
        };
        draft.boardState = deriveBoardState(draft);
        this.store.upsertItem(draft);

        // Detect newly created Issue/PR cleanly via per-repo Issue/PR number cursors after baseline sync.
        if (!firstSync && isBrandNewByCursor && !existing && autoTracked < 10) {
          const rule = summary.kind === 'issue' ? config.issueRule : config.prRule;
          try {
            if (await this.handleAutoTrackNewItem(config, summary, rule, selfLogin, signal)) {
              autoTracked++;
            }
          } catch {
            // Keep syncing remaining items if one auto-track fails.
          }
        }
      }

      this.store.updateRepoSync(config.repo, {
        syncedAt: now,
        error: null,
        lastIssueNumber: maxIssueNumber,
        lastPrNumber: maxPrNumber,
      });
      this.callbacks.onChanged?.();
      return { repo: config.repo, synced: items.length, notModified, autoTracked };
    } catch (error) {
      this.store.updateRepoSync(config.repo, { error: redactErrorMessage(error) });
      this.callbacks.onChanged?.();
      throw error;
    } finally {
      this.syncingRepos.delete(lockKey);
    }
  }

  async syncAllEnabledRepos(signal?: AbortSignal): Promise<{ syncedRepos: number; items: number; autoTracked: number }> {
    const repos = this.store.listRepos({ enabledOnly: true });
    let syncedRepos = 0;
    let items = 0;
    let autoTracked = 0;
    for (const repo of repos) {
      if (signal?.aborted) break;
      try {
        const res = await this.syncRepo(repo.repo, signal);
        syncedRepos++;
        items += res.synced;
        autoTracked += res.autoTracked;
      } catch {
        // Error recorded on repo; continue syncing remaining repos.
      }
    }
    return { syncedRepos, items, autoTracked };
  }

  async refreshItemDetail(
    repo: string,
    kind: ItemKind,
    number: number,
    signal?: AbortSignal,
  ): Promise<TrackedItem> {
    const canonical = normalizeRepo(repo);
    const snapshot = await this.api.fetchSubjectSnapshot(canonical, kind, number, {
      tailOnly: true,
      signal,
    });
    this.tracker.persistSnapshotToBoard(snapshot);
    this.callbacks.onChanged?.();
    return this.store.getItem(snapshot.subjectKey)!;
  }

  async getCommentsPage(
    subjectKey: string,
    opts: {
      surface?: CommentSurface | 'all';
      limit?: number;
      cursor?: string;
      order?: 'newest' | 'oldest';
      refresh?: boolean;
      signal?: AbortSignal;
    } = {},
  ) {
    const existing = this.store.getItem(subjectKey);
    const page = this.store.listComments(subjectKey, opts);
    if ((opts.refresh || (page.total === 0 && !opts.cursor)) && existing) {
      await this.refreshItemDetail(existing.repo, existing.kind, existing.number, opts.signal);
      return this.store.listComments(subjectKey, opts);
    }
    return page;
  }

  setBoardState(subjectKey: string, state: BoardState | null): TrackedItem {
    const existing = this.store.getItem(subjectKey);
    if (!existing) throw new Error(`找不到条目：${subjectKey}`);
    if (state !== null && !isValidBoardState(existing.kind, state)) {
      throw new Error(`${existing.kind} 不支持看板状态：${state}`);
    }
    const derived = state ?? deriveBoardState({ ...existing, manualBoardState: null });
    const updated = this.store.patchItemBoardState(subjectKey, derived, state)!;
    this.callbacks.onChanged?.();
    return updated;
  }

  reposForScope(topicId: string, hubTopicId: string, scope: string): RepoConfig[] {
    if (scope === 'all' || topicId === hubTopicId) return this.store.listRepos();
    return this.store.listRepos({ topicId });
  }

  groupItemsByBoardState(items: readonly TrackedItem[]): Array<{ state: BoardState; items: TrackedItem[] }> {
    const order: readonly BoardState[] = [
      'has_conflict',
      'needs_review',
      'unreplied',
      'in_review',
      'discussing',
      'awaiting_external',
      'accepted',
      'merged',
      'closed',
    ];
    const buckets = new Map<BoardState, TrackedItem[]>(order.map((s) => [s, []]));
    for (const item of items) {
      const bucket = buckets.get(item.boardState);
      if (bucket) bucket.push(item);
      else buckets.set(item.boardState, [item]);
    }
    return [...buckets.entries()]
      .filter(([, rows]) => rows.length > 0)
      .map(([state, rows]) => ({ state, items: rows }));
  }
}
