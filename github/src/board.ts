import {
  mentionsAnyAccount,
  normalizeRepo,
  redactErrorMessage,
  subjectKeyOf,
  type AutoTrackRule,
  type CommentSurface,
  type ItemKind,
  type RepoConfig,
  type TrackedItem,
} from './model.ts';
import type { GitHubApiClient, RepoItemSummary } from './github-api.ts';
import type { GitHubStore } from './store.ts';
import type { GitHubTracker } from './tracker.ts';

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
  private readonly refreshingItems = new Map<string, Promise<TrackedItem>>();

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

    const snapshot = await this.tracker.prepareSnapshot(config.repo, summary.kind, summary.number, signal);
    if (snapshot.state !== 'open') return false;
    if (this.store.getTracking(summary.subjectKey)) return false;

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
      snapshot,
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

        const detail = existing?.detailSyncedAt != null && existing.updatedAt === summary.updatedAt
          && existing.state === summary.state && existing.draft === summary.draft ? existing : null;
        this.store.upsertItem({
          ...summary,
          repo: config.repo,
          headSha: detail?.headSha ?? null,
          mergeableState: detail?.mergeableState ?? null,
          ciStatus: detail?.ciStatus ?? 'unknown',
          ciBlockers: detail?.ciBlockers ?? 0,
          reviewDecision: detail?.reviewDecision ?? null,
          unresolvedThreads: detail?.unresolvedThreads ?? 0,
          commentCount: detail?.commentCount ?? summary.commentCount,
          detailSyncedAt: detail?.detailSyncedAt ?? null,
          syncedAt: now,
        });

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

  refreshItemDetail(
    repo: string,
    kind: ItemKind,
    number: number,
    signal?: AbortSignal,
  ): Promise<TrackedItem> {
    const canonical = normalizeRepo(repo);
    const key = subjectKeyOf(kind, canonical, number);
    const existing = this.refreshingItems.get(key);
    if (existing) return existing;
    const request = this.api.fetchSubjectSnapshot(canonical, kind, number, { tailOnly: true, signal })
      .then((snapshot) => {
        this.tracker.persistSnapshotToBoard(snapshot);
        this.callbacks.onChanged?.();
        return this.store.getItem(key)!;
      })
      .finally(() => this.refreshingItems.delete(key));
    this.refreshingItems.set(key, request);
    return request;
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

}
