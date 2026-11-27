import {
  ISSUE_BOARD_STATES,
  PR_BOARD_STATES,
  normalizeRepo,
  redactErrorMessage,
  type BoardState,
  type CommentSurface,
  type IssueBoardState,
  type ItemKind,
  type PrBoardState,
  type RepoConfig,
  type TrackedItem,
} from './model.ts';
import type { GitHubApiClient } from './github-api.ts';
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

  // Issue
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

export class GitHubBoardService {
  private readonly store: GitHubStore;
  private readonly api: GitHubApiClient;
  private readonly tracker: GitHubTracker;
  private readonly onChanged?: () => void;
  private syncingRepos = new Set<string>();

  constructor(opts: {
    store: GitHubStore;
    api: GitHubApiClient;
    tracker: GitHubTracker;
    onChanged?: () => void;
  }) {
    this.store = opts.store;
    this.api = opts.api;
    this.tracker = opts.tracker;
    this.onChanged = opts.onChanged;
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
      const now = Date.now();
      let autoTracked = 0;

      for (const summary of items) {
        const existing = this.store.getItem(summary.subjectKey);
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
          linkedTopicId: existing?.linkedTopicId ?? null,
          assigneeMember: existing?.assigneeMember ?? config.defaultMember,
          createdAt: summary.createdAt,
          updatedAt: summary.updatedAt,
          syncedAt: now,
        };
        draft.boardState = deriveBoardState(draft);
        this.store.upsertItem(draft);

        // Auto-track only newly discovered open items after initial baseline sync.
        if (
          !firstSync &&
          !existing &&
          config.autoTrack === 'new_items' &&
          summary.state === 'open' &&
          autoTracked < 5
        ) {
          try {
            await this.tracker.register({
              repo: config.repo,
              kind: summary.kind,
              number: summary.number,
              topicId: config.topicId,
              memberId: config.defaultMember,
              signal,
            });
            autoTracked++;
          } catch {
            // Do not fail entire repo sync if one auto-track fails.
          }
        }
      }

      this.store.updateRepoSync(config.repo, { syncedAt: now, error: null });
      this.onChanged?.();
      return { repo: config.repo, synced: items.length, notModified, autoTracked };
    } catch (error) {
      this.store.updateRepoSync(config.repo, { error: redactErrorMessage(error) });
      this.onChanged?.();
      throw error;
    } finally {
      this.syncingRepos.delete(lockKey);
    }
  }

  async syncDueRepos(signal?: AbortSignal): Promise<{ syncedRepos: number; items: number }> {
    const repos = this.store.listRepos({ enabledOnly: true });
    const now = Date.now();
    let syncedRepos = 0;
    let items = 0;
    for (const repo of repos) {
      if (signal?.aborted) break;
      const dueAt = (repo.lastSyncedAt ?? 0) + repo.pollIntervalSec * 1000;
      if (now < dueAt) continue;
      try {
        const res = await this.syncRepo(repo.repo, signal);
        syncedRepos++;
        items += res.synced;
      } catch {
        // Error persisted on repo record; continue syncing other repos.
      }
    }
    return { syncedRepos, items };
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
    const reviewComments = snapshot.reviews
      .filter((r) => r.body.trim().length > 0)
      .map((r) => ({
        id: r.id,
        subjectKey: snapshot.subjectKey,
        repo: snapshot.repo,
        kind: snapshot.kind,
        number: snapshot.number,
        surface: 'review' as const,
        author: r.author,
        actorType: r.actorType,
        body: r.body,
        url: r.url,
        path: null,
        line: null,
        diffHunk: null,
        inReplyToId: null,
        reviewId: r.id,
        reviewState: r.state,
        createdAt: r.submittedAt,
        updatedAt: r.submittedAt,
      }));
    this.store.upsertComments([
      ...snapshot.conversationComments,
      ...snapshot.inlineComments,
      ...reviewComments,
    ]);
    const existing = this.store.getItem(snapshot.subjectKey);
    const next: TrackedItem = {
      subjectKey: snapshot.subjectKey,
      repo: snapshot.repo,
      kind: snapshot.kind,
      number: snapshot.number,
      title: snapshot.title,
      body: snapshot.body,
      url: snapshot.url,
      author: snapshot.author,
      state: snapshot.state,
      draft: snapshot.draft,
      labels: snapshot.labels,
      headSha: snapshot.headSha,
      mergeableState: snapshot.mergeableState,
      ciStatus: snapshot.ciStatus,
      ciBlockers: snapshot.ciBlockers,
      reviewDecision: snapshot.reviewDecision,
      unresolvedThreads: snapshot.unresolvedThreads,
      commentCount: snapshot.commentCount,
      boardState: existing?.boardState ?? (kind === 'pr' ? 'in_review' : 'unreplied'),
      manualBoardState: existing?.manualBoardState ?? null,
      linkedTopicId: existing?.linkedTopicId ?? null,
      assigneeMember: existing?.assigneeMember ?? null,
      createdAt: snapshot.createdAt,
      updatedAt: snapshot.updatedAt,
      syncedAt: snapshot.observedAt,
    };
    next.boardState = deriveBoardState(next);
    const saved = this.store.upsertItem(next);
    this.onChanged?.();
    return saved;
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
    const updated = this.store.patchItemMeta(subjectKey, {
      boardState: derived,
      manualBoardState: state,
    })!;
    this.onChanged?.();
    return updated;
  }

  reposForScope(topicId: string, hubTopicId: string, scope: string): RepoConfig[] {
    if (scope === 'all' || topicId === hubTopicId) return this.store.listRepos();
    return this.store.listRepos({ topicId });
  }

  groupItemsByBoardState(kind: ItemKind, items: readonly TrackedItem[]): Array<{ state: BoardState; items: TrackedItem[] }> {
    const order: readonly BoardState[] = kind === 'pr' ? (PR_BOARD_STATES as readonly PrBoardState[]) : (ISSUE_BOARD_STATES as readonly IssueBoardState[]);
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
