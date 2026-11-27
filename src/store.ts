import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  emptyBaseline,
  normalizeRepo,
  type AutoTrackMode,
  type BoardState,
  type CachedComment,
  type CiStatus,
  type CommentSurface,
  type EventKind,
  type IgnoreRulePatch,
  type ItemKind,
  type ObservationEvent,
  type ProviderState,
  type RepoConfig,
  type Subscription,
  type SubscriptionStatus,
  type TrackedItem,
  type TrackingBaseline,
  type TrackingError,
} from './model.ts';

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export interface ListItemsFilter {
  repo?: string;
  repos?: string[];
  kind?: ItemKind;
  boardState?: BoardState;
  state?: ProviderState;
  assigneeMember?: string;
  q?: string;
  sinceDays?: number;
  limit?: number;
  cursor?: string;
}

export interface PageResult<T> {
  items: T[];
  nextCursor: string | null;
  total: number;
}

export class GitHubStore {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS repos (
        repo TEXT PRIMARY KEY,
        topic_id TEXT NOT NULL,
        default_member TEXT,
        auto_track TEXT NOT NULL DEFAULT 'manual',
        poll_interval_sec INTEGER NOT NULL DEFAULT 300,
        enabled INTEGER NOT NULL DEFAULT 1,
        ignore_json TEXT NOT NULL DEFAULT '{}',
        last_synced_at INTEGER,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS items (
        subject_key TEXT PRIMARY KEY,
        repo TEXT NOT NULL,
        kind TEXT NOT NULL,
        number INTEGER NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL DEFAULT '',
        url TEXT NOT NULL,
        author TEXT NOT NULL,
        state TEXT NOT NULL,
        draft INTEGER NOT NULL DEFAULT 0,
        labels_json TEXT NOT NULL DEFAULT '[]',
        head_sha TEXT,
        mergeable_state TEXT,
        ci_status TEXT NOT NULL DEFAULT 'unknown',
        ci_blockers INTEGER NOT NULL DEFAULT 0,
        review_decision TEXT,
        unresolved_threads INTEGER NOT NULL DEFAULT 0,
        comment_count INTEGER NOT NULL DEFAULT 0,
        board_state TEXT NOT NULL,
        manual_board_state TEXT,
        linked_topic_id TEXT,
        assignee_member TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        synced_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_items_repo_kind_updated ON items(repo, kind, updated_at DESC, number DESC);
      CREATE INDEX IF NOT EXISTS idx_items_board_state ON items(kind, board_state, updated_at DESC);

      CREATE TABLE IF NOT EXISTS subscriptions (
        id TEXT PRIMARY KEY,
        subject_key TEXT NOT NULL,
        repo TEXT NOT NULL,
        kind TEXT NOT NULL,
        number INTEGER NOT NULL,
        topic_id TEXT NOT NULL,
        member_id TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        auto_renew INTEGER NOT NULL DEFAULT 1,
        coalesce_head_with_ci INTEGER NOT NULL DEFAULT 1,
        ignore_json TEXT NOT NULL DEFAULT '{}',
        next_step TEXT,
        baseline_json TEXT NOT NULL,
        next_poll_at INTEGER NOT NULL,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        last_polled_at INTEGER,
        last_error_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(subject_key, topic_id, member_id)
      );
      CREATE INDEX IF NOT EXISTS idx_subs_due ON subscriptions(status, next_poll_at ASC);
      CREATE INDEX IF NOT EXISTS idx_subs_subject ON subscriptions(subject_key);
      CREATE INDEX IF NOT EXISTS idx_subs_repo ON subscriptions(repo);

      CREATE TABLE IF NOT EXISTS comments (
        id INTEGER NOT NULL,
        surface TEXT NOT NULL,
        subject_key TEXT NOT NULL,
        repo TEXT NOT NULL,
        kind TEXT NOT NULL,
        number INTEGER NOT NULL,
        author TEXT NOT NULL,
        actor_type TEXT NOT NULL DEFAULT 'User',
        body TEXT NOT NULL DEFAULT '',
        url TEXT NOT NULL DEFAULT '',
        path TEXT,
        line INTEGER,
        diff_hunk TEXT,
        in_reply_to_id INTEGER,
        review_id INTEGER,
        review_state TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (surface, id)
      );
      CREATE INDEX IF NOT EXISTS idx_comments_subject_time ON comments(subject_key, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_comments_subject_surface_time ON comments(subject_key, surface, created_at DESC, id DESC);

      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        subject_key TEXT NOT NULL,
        repo TEXT NOT NULL,
        kind TEXT NOT NULL,
        number INTEGER NOT NULL,
        event_type TEXT NOT NULL,
        actor TEXT NOT NULL,
        summary TEXT NOT NULL,
        excerpt TEXT,
        url TEXT,
        path TEXT,
        line INTEGER,
        source_ref TEXT NOT NULL,
        delivered INTEGER NOT NULL DEFAULT 0,
        ignored_reason TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_events_subject_id ON events(subject_key, id DESC);
      CREATE INDEX IF NOT EXISTS idx_events_source_ref ON events(subject_key, source_ref);

      CREATE TABLE IF NOT EXISTS http_cache (
        cache_key TEXT PRIMARY KEY,
        etag TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  // ---- HTTP ETag cache ----

  getEtag(cacheKey: string): string | null {
    const row = this.db.prepare('SELECT etag FROM http_cache WHERE cache_key = ?').get(cacheKey) as { etag?: string } | undefined;
    return row?.etag ?? null;
  }

  setEtag(cacheKey: string, etag: string): void {
    this.db.prepare(`
      INSERT INTO http_cache(cache_key, etag, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(cache_key) DO UPDATE SET etag = excluded.etag, updated_at = excluded.updated_at
    `).run(cacheKey, etag, Date.now());
  }

  // ---- Repos ----

  private mapRepo(row: Record<string, unknown>): RepoConfig {
    return {
      repo: String(row.repo),
      topicId: String(row.topic_id),
      defaultMember: row.default_member ? String(row.default_member) : null,
      autoTrack: (row.auto_track === 'new_items' ? 'new_items' : 'manual') as AutoTrackMode,
      pollIntervalSec: Number(row.poll_interval_sec ?? 300),
      enabled: Number(row.enabled ?? 1) === 1,
      ignore: parseJson<IgnoreRulePatch>(row.ignore_json, {}),
      lastSyncedAt: row.last_synced_at != null ? Number(row.last_synced_at) : null,
      lastError: row.last_error ? String(row.last_error) : null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  listRepos(opts: { topicId?: string; enabledOnly?: boolean } = {}): RepoConfig[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (opts.topicId) {
      clauses.push('topic_id = ?');
      params.push(opts.topicId);
    }
    if (opts.enabledOnly) clauses.push('enabled = 1');
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.prepare(`SELECT * FROM repos ${where} ORDER BY repo ASC`).all(...params) as Record<string, unknown>[];
    return rows.map((r) => this.mapRepo(r));
  }

  getRepo(repo: string): RepoConfig | null {
    const canonical = normalizeRepo(repo).toLowerCase();
    const row = this.db.prepare('SELECT * FROM repos WHERE lower(repo) = ?').get(canonical) as Record<string, unknown> | undefined;
    return row ? this.mapRepo(row) : null;
  }

  upsertRepo(input: {
    repo: string;
    topicId: string;
    defaultMember?: string | null;
    autoTrack?: AutoTrackMode;
    pollIntervalSec?: number;
    enabled?: boolean;
    ignore?: IgnoreRulePatch;
  }): RepoConfig {
    const repo = normalizeRepo(input.repo);
    const existing = this.getRepo(repo);
    const now = Date.now();
    const record: RepoConfig = {
      repo: existing?.repo ?? repo,
      topicId: input.topicId,
      defaultMember: input.defaultMember !== undefined ? (input.defaultMember || null) : (existing?.defaultMember ?? null),
      autoTrack: input.autoTrack ?? existing?.autoTrack ?? 'manual',
      pollIntervalSec: Math.max(60, Math.min(86400, input.pollIntervalSec ?? existing?.pollIntervalSec ?? 300)),
      enabled: input.enabled ?? existing?.enabled ?? true,
      ignore: input.ignore ?? existing?.ignore ?? {},
      lastSyncedAt: existing?.lastSyncedAt ?? null,
      lastError: existing?.lastError ?? null,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.db.prepare(`
      INSERT INTO repos(repo, topic_id, default_member, auto_track, poll_interval_sec, enabled, ignore_json, last_synced_at, last_error, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(repo) DO UPDATE SET
        topic_id = excluded.topic_id,
        default_member = excluded.default_member,
        auto_track = excluded.auto_track,
        poll_interval_sec = excluded.poll_interval_sec,
        enabled = excluded.enabled,
        ignore_json = excluded.ignore_json,
        updated_at = excluded.updated_at
    `).run(
      record.repo,
      record.topicId,
      record.defaultMember,
      record.autoTrack,
      record.pollIntervalSec,
      record.enabled ? 1 : 0,
      JSON.stringify(record.ignore),
      record.lastSyncedAt,
      record.lastError,
      record.createdAt,
      record.updatedAt,
    );
    return record;
  }

  updateRepoSync(repo: string, result: { syncedAt?: number; error?: string | null }): void {
    const existing = this.getRepo(repo);
    if (!existing) return;
    this.db.prepare(`
      UPDATE repos SET last_synced_at = ?, last_error = ?, updated_at = ? WHERE repo = ?
    `).run(
      result.syncedAt ?? existing.lastSyncedAt,
      result.error !== undefined ? result.error : existing.lastError,
      Date.now(),
      existing.repo,
    );
  }

  removeRepo(repo: string): boolean {
    const existing = this.getRepo(repo);
    if (!existing) return false;
    const res = this.db.prepare('DELETE FROM repos WHERE repo = ?').run(existing.repo);
    return Number(res.changes) > 0;
  }

  // ---- Items (PR / Issue board snapshots) ----

  private mapItem(row: Record<string, unknown>): TrackedItem {
    return {
      subjectKey: String(row.subject_key),
      repo: String(row.repo),
      kind: (row.kind === 'pr' ? 'pr' : 'issue') as ItemKind,
      number: Number(row.number),
      title: String(row.title),
      body: String(row.body ?? ''),
      url: String(row.url),
      author: String(row.author),
      state: String(row.state) as ProviderState,
      draft: Number(row.draft ?? 0) === 1,
      labels: parseJson<string[]>(row.labels_json, []),
      headSha: row.head_sha ? String(row.head_sha) : null,
      mergeableState: row.mergeable_state ? String(row.mergeable_state) : null,
      ciStatus: String(row.ci_status ?? 'unknown') as CiStatus,
      ciBlockers: Number(row.ci_blockers ?? 0),
      reviewDecision: row.review_decision ? String(row.review_decision) : null,
      unresolvedThreads: Number(row.unresolved_threads ?? 0),
      commentCount: Number(row.comment_count ?? 0),
      boardState: String(row.board_state) as BoardState,
      manualBoardState: row.manual_board_state ? (String(row.manual_board_state) as BoardState) : null,
      linkedTopicId: row.linked_topic_id ? String(row.linked_topic_id) : null,
      assigneeMember: row.assignee_member ? String(row.assignee_member) : null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      syncedAt: Number(row.synced_at),
    };
  }

  getItem(subjectKey: string): TrackedItem | null {
    const row = this.db.prepare('SELECT * FROM items WHERE subject_key = ?').get(subjectKey.toLowerCase()) as Record<string, unknown> | undefined;
    return row ? this.mapItem(row) : null;
  }

  upsertItem(item: TrackedItem): TrackedItem {
    const existing = this.getItem(item.subjectKey);
    const merged: TrackedItem = {
      ...item,
      subjectKey: item.subjectKey.toLowerCase(),
      manualBoardState: item.manualBoardState ?? existing?.manualBoardState ?? null,
      linkedTopicId: item.linkedTopicId ?? existing?.linkedTopicId ?? null,
      assigneeMember: item.assigneeMember ?? existing?.assigneeMember ?? null,
    };
    this.db.prepare(`
      INSERT INTO items(
        subject_key, repo, kind, number, title, body, url, author, state, draft, labels_json,
        head_sha, mergeable_state, ci_status, ci_blockers, review_decision, unresolved_threads, comment_count,
        board_state, manual_board_state, linked_topic_id, assignee_member, created_at, updated_at, synced_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(subject_key) DO UPDATE SET
        title = excluded.title,
        body = excluded.body,
        url = excluded.url,
        author = excluded.author,
        state = excluded.state,
        draft = excluded.draft,
        labels_json = excluded.labels_json,
        head_sha = COALESCE(excluded.head_sha, items.head_sha),
        mergeable_state = COALESCE(excluded.mergeable_state, items.mergeable_state),
        ci_status = CASE WHEN excluded.ci_status != 'unknown' THEN excluded.ci_status ELSE items.ci_status END,
        ci_blockers = CASE WHEN excluded.ci_status != 'unknown' THEN excluded.ci_blockers ELSE items.ci_blockers END,
        review_decision = COALESCE(excluded.review_decision, items.review_decision),
        unresolved_threads = excluded.unresolved_threads,
        comment_count = excluded.comment_count,
        board_state = excluded.board_state,
        manual_board_state = excluded.manual_board_state,
        linked_topic_id = excluded.linked_topic_id,
        assignee_member = excluded.assignee_member,
        updated_at = excluded.updated_at,
        synced_at = excluded.synced_at
    `).run(
      merged.subjectKey,
      merged.repo,
      merged.kind,
      merged.number,
      merged.title,
      merged.body,
      merged.url,
      merged.author,
      merged.state,
      merged.draft ? 1 : 0,
      JSON.stringify(merged.labels),
      merged.headSha,
      merged.mergeableState,
      merged.ciStatus,
      merged.ciBlockers,
      merged.reviewDecision,
      merged.unresolvedThreads,
      merged.commentCount,
      merged.boardState,
      merged.manualBoardState,
      merged.linkedTopicId,
      merged.assigneeMember,
      merged.createdAt,
      merged.updatedAt,
      merged.syncedAt,
    );
    return this.getItem(merged.subjectKey)!;
  }

  patchItemMeta(subjectKey: string, patch: {
    boardState?: BoardState;
    manualBoardState?: BoardState | null;
    linkedTopicId?: string | null;
    assigneeMember?: string | null;
  }): TrackedItem | null {
    const existing = this.getItem(subjectKey);
    if (!existing) return null;
    const nextBoard = patch.boardState ?? (patch.manualBoardState ?? existing.boardState);
    const nextManual = patch.manualBoardState !== undefined ? patch.manualBoardState : existing.manualBoardState;
    const nextTopic = patch.linkedTopicId !== undefined ? patch.linkedTopicId : existing.linkedTopicId;
    const nextMember = patch.assigneeMember !== undefined ? patch.assigneeMember : existing.assigneeMember;
    this.db.prepare(`
      UPDATE items SET board_state = ?, manual_board_state = ?, linked_topic_id = ?, assignee_member = ? WHERE subject_key = ?
    `).run(nextBoard, nextManual, nextTopic, nextMember, existing.subjectKey);
    return this.getItem(existing.subjectKey);
  }

  listItems(filter: ListItemsFilter = {}): PageResult<TrackedItem> {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filter.repo) {
      clauses.push('lower(repo) = ?');
      params.push(filter.repo.toLowerCase());
    }
    if (filter.repos?.length) {
      clauses.push(`lower(repo) IN (${filter.repos.map(() => '?').join(',')})`);
      params.push(...filter.repos.map((r) => r.toLowerCase()));
    }
    if (filter.kind) {
      clauses.push('kind = ?');
      params.push(filter.kind);
    }
    if (filter.boardState) {
      clauses.push('board_state = ?');
      params.push(filter.boardState);
    }
    if (filter.state) {
      clauses.push('state = ?');
      params.push(filter.state);
    }
    if (filter.assigneeMember) {
      clauses.push('assignee_member = ?');
      params.push(filter.assigneeMember);
    }
    if (filter.sinceDays && filter.sinceDays > 0) {
      clauses.push('updated_at >= ?');
      params.push(Date.now() - filter.sinceDays * 86_400_000);
    }
    if (filter.q?.trim()) {
      const like = `%${filter.q.trim().toLowerCase()}%`;
      clauses.push('(lower(title) LIKE ? OR lower(author) LIKE ? OR CAST(number AS TEXT) = ? OR lower(repo) LIKE ?)');
      params.push(like, like, filter.q.trim().replace(/^#/, ''), like);
    }

    const baseWhere = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const totalRow = this.db.prepare(`SELECT COUNT(*) AS n FROM items ${baseWhere}`).get(...params) as { n?: number };
    const total = Number(totalRow?.n ?? 0);

    const pageClauses = [...clauses];
    const pageParams = [...params];
    if (filter.cursor) {
      const [tsRaw, key] = filter.cursor.split('|');
      const ts = Number(tsRaw);
      if (Number.isFinite(ts) && key) {
        pageClauses.push('(updated_at < ? OR (updated_at = ? AND subject_key < ?))');
        pageParams.push(ts, ts, key);
      }
    }
    const pageWhere = pageClauses.length ? `WHERE ${pageClauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(100, filter.limit ?? 50));
    const rows = this.db.prepare(
      `SELECT * FROM items ${pageWhere} ORDER BY updated_at DESC, subject_key DESC LIMIT ?`,
    ).all(...pageParams, limit + 1) as Record<string, unknown>[];

    const hasMore = rows.length > limit;
    const sliced = hasMore ? rows.slice(0, limit) : rows;
    const items = sliced.map((r) => this.mapItem(r));
    const last = items.at(-1);
    return {
      items,
      nextCursor: hasMore && last ? `${last.updatedAt}|${last.subjectKey}` : null,
      total,
    };
  }

  // ---- Subscriptions ----

  private mapSubscription(row: Record<string, unknown>): Subscription {
    return {
      id: String(row.id),
      subjectKey: String(row.subject_key),
      repo: String(row.repo),
      kind: (row.kind === 'pr' ? 'pr' : 'issue') as ItemKind,
      number: Number(row.number),
      topicId: String(row.topic_id),
      memberId: row.member_id ? String(row.member_id) : null,
      status: String(row.status) as SubscriptionStatus,
      autoRenew: Number(row.auto_renew ?? 1) === 1,
      coalesceHeadWithCi: Number(row.coalesce_head_with_ci ?? 1) === 1,
      ignore: parseJson<IgnoreRulePatch>(row.ignore_json, {}),
      nextStep: row.next_step ? String(row.next_step) : null,
      baseline: parseJson<TrackingBaseline>(row.baseline_json, emptyBaseline()),
      nextPollAt: Number(row.next_poll_at),
      consecutiveFailures: Number(row.consecutive_failures ?? 0),
      lastPolledAt: row.last_polled_at != null ? Number(row.last_polled_at) : null,
      lastError: parseJson<TrackingError | null>(row.last_error_json, null),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  getSubscriptionById(id: string): Subscription | null {
    const row = this.db.prepare('SELECT * FROM subscriptions WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapSubscription(row) : null;
  }

  findSubscription(subjectKey: string, topicId: string, memberId: string | null): Subscription | null {
    const key = subjectKey.toLowerCase();
    const row = memberId === null
      ? (this.db.prepare('SELECT * FROM subscriptions WHERE subject_key = ? AND topic_id = ? AND member_id IS NULL').get(key, topicId) as Record<string, unknown> | undefined)
      : (this.db.prepare('SELECT * FROM subscriptions WHERE subject_key = ? AND topic_id = ? AND member_id = ?').get(key, topicId, memberId) as Record<string, unknown> | undefined);
    return row ? this.mapSubscription(row) : null;
  }

  saveSubscription(sub: Subscription): Subscription {
    const key = sub.subjectKey.toLowerCase();
    this.db.prepare(`
      INSERT INTO subscriptions(
        id, subject_key, repo, kind, number, topic_id, member_id, status, auto_renew, coalesce_head_with_ci,
        ignore_json, next_step, baseline_json, next_poll_at, consecutive_failures, last_polled_at, last_error_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status,
        auto_renew = excluded.auto_renew,
        coalesce_head_with_ci = excluded.coalesce_head_with_ci,
        ignore_json = excluded.ignore_json,
        next_step = excluded.next_step,
        baseline_json = excluded.baseline_json,
        next_poll_at = excluded.next_poll_at,
        consecutive_failures = excluded.consecutive_failures,
        last_polled_at = excluded.last_polled_at,
        last_error_json = excluded.last_error_json,
        updated_at = excluded.updated_at
    `).run(
      sub.id,
      key,
      sub.repo,
      sub.kind,
      sub.number,
      sub.topicId,
      sub.memberId,
      sub.status,
      sub.autoRenew ? 1 : 0,
      sub.coalesceHeadWithCi ? 1 : 0,
      JSON.stringify(sub.ignore),
      sub.nextStep,
      JSON.stringify(sub.baseline),
      sub.nextPollAt,
      sub.consecutiveFailures,
      sub.lastPolledAt,
      sub.lastError ? JSON.stringify(sub.lastError) : null,
      sub.createdAt,
      sub.updatedAt,
    );
    return this.getSubscriptionById(sub.id)!;
  }

  listSubscriptions(filter: {
    repo?: string;
    topicId?: string;
    memberId?: string;
    subjectKey?: string;
    status?: SubscriptionStatus | 'open_only';
    limit?: number;
    cursor?: string;
  } = {}): PageResult<Subscription> {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filter.repo) {
      clauses.push('lower(repo) = ?');
      params.push(filter.repo.toLowerCase());
    }
    if (filter.topicId) {
      clauses.push('topic_id = ?');
      params.push(filter.topicId);
    }
    if (filter.memberId) {
      clauses.push('member_id = ?');
      params.push(filter.memberId);
    }
    if (filter.subjectKey) {
      clauses.push('subject_key = ?');
      params.push(filter.subjectKey.toLowerCase());
    }
    if (filter.status === 'open_only') {
      clauses.push("status IN ('active', 'backing_off', 'paused')");
    } else if (filter.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }

    const baseWhere = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const totalRow = this.db.prepare(`SELECT COUNT(*) AS n FROM subscriptions ${baseWhere}`).get(...params) as { n?: number };
    const total = Number(totalRow?.n ?? 0);

    const pageClauses = [...clauses];
    const pageParams = [...params];
    if (filter.cursor) {
      const [tsRaw, id] = filter.cursor.split('|');
      const ts = Number(tsRaw);
      if (Number.isFinite(ts) && id) {
        pageClauses.push('(updated_at < ? OR (updated_at = ? AND id < ?))');
        pageParams.push(ts, ts, id);
      }
    }
    const pageWhere = pageClauses.length ? `WHERE ${pageClauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(50, filter.limit ?? 20));
    const rows = this.db.prepare(
      `SELECT * FROM subscriptions ${pageWhere} ORDER BY updated_at DESC, id DESC LIMIT ?`,
    ).all(...pageParams, limit + 1) as Record<string, unknown>[];

    const hasMore = rows.length > limit;
    const sliced = hasMore ? rows.slice(0, limit) : rows;
    const items = sliced.map((r) => this.mapSubscription(r));
    const last = items.at(-1);
    return {
      items,
      nextCursor: hasMore && last ? `${last.updatedAt}|${last.id}` : null,
      total,
    };
  }

  listDueSubscriptions(now: number, limit = 20): Subscription[] {
    const rows = this.db.prepare(`
      SELECT * FROM subscriptions
      WHERE status IN ('active', 'backing_off') AND next_poll_at <= ?
      ORDER BY next_poll_at ASC, id ASC
      LIMIT ?
    `).all(now, Math.max(1, Math.min(50, limit))) as Record<string, unknown>[];
    return rows.map((r) => this.mapSubscription(r));
  }

  activeSubscriptionSubjects(): Set<string> {
    const rows = this.db.prepare(`
      SELECT DISTINCT subject_key FROM subscriptions WHERE status IN ('active', 'backing_off', 'paused')
    `).all() as { subject_key: string }[];
    return new Set(rows.map((r) => r.subject_key));
  }

  // ---- Comments (true cursor pagination) ----

  private mapComment(row: Record<string, unknown>): CachedComment {
    return {
      id: Number(row.id),
      subjectKey: String(row.subject_key),
      repo: String(row.repo),
      kind: (row.kind === 'pr' ? 'pr' : 'issue') as ItemKind,
      number: Number(row.number),
      surface: String(row.surface) as CommentSurface,
      author: String(row.author),
      actorType: String(row.actor_type ?? 'User'),
      body: String(row.body ?? ''),
      url: String(row.url ?? ''),
      path: row.path ? String(row.path) : null,
      line: row.line != null ? Number(row.line) : null,
      diffHunk: row.diff_hunk ? String(row.diff_hunk) : null,
      inReplyToId: row.in_reply_to_id != null ? Number(row.in_reply_to_id) : null,
      reviewId: row.review_id != null ? Number(row.review_id) : null,
      reviewState: row.review_state ? String(row.review_state) : null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  upsertComments(comments: readonly CachedComment[]): number {
    if (!comments.length) return 0;
    const stmt = this.db.prepare(`
      INSERT INTO comments(
        id, surface, subject_key, repo, kind, number, author, actor_type, body, url,
        path, line, diff_hunk, in_reply_to_id, review_id, review_state, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(surface, id) DO UPDATE SET
        body = excluded.body,
        review_state = COALESCE(excluded.review_state, comments.review_state),
        updated_at = excluded.updated_at
    `);
    this.db.exec('BEGIN');
    try {
      for (const c of comments) {
        stmt.run(
          c.id,
          c.surface,
          c.subjectKey.toLowerCase(),
          c.repo,
          c.kind,
          c.number,
          c.author,
          c.actorType,
          c.body,
          c.url,
          c.path,
          c.line,
          c.diffHunk,
          c.inReplyToId,
          c.reviewId,
          c.reviewState,
          c.createdAt,
          c.updatedAt,
        );
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return comments.length;
  }

  listComments(subjectKey: string, opts: {
    surface?: CommentSurface | 'all';
    limit?: number;
    cursor?: string;
    order?: 'newest' | 'oldest';
  } = {}): PageResult<CachedComment> {
    const key = subjectKey.toLowerCase();
    const clauses = ['subject_key = ?'];
    const params: (string | number)[] = [key];
    if (opts.surface && opts.surface !== 'all') {
      clauses.push('surface = ?');
      params.push(opts.surface);
    }
    const baseWhere = `WHERE ${clauses.join(' AND ')}`;
    const totalRow = this.db.prepare(`SELECT COUNT(*) AS n FROM comments ${baseWhere}`).get(...params) as { n?: number };
    const total = Number(totalRow?.n ?? 0);

    const oldest = opts.order === 'oldest';
    const pageClauses = [...clauses];
    const pageParams = [...params];
    if (opts.cursor) {
      const [tsRaw, idRaw] = opts.cursor.split('|');
      const ts = Number(tsRaw);
      const id = Number(idRaw);
      if (Number.isFinite(ts) && Number.isFinite(id)) {
        if (oldest) {
          pageClauses.push('(created_at > ? OR (created_at = ? AND id > ?))');
        } else {
          pageClauses.push('(created_at < ? OR (created_at = ? AND id < ?))');
        }
        pageParams.push(ts, ts, id);
      }
    }
    const pageWhere = `WHERE ${pageClauses.join(' AND ')}`;
    const limit = Math.max(1, Math.min(50, opts.limit ?? 20));
    const dir = oldest ? 'ASC' : 'DESC';
    const rows = this.db.prepare(
      `SELECT * FROM comments ${pageWhere} ORDER BY created_at ${dir}, id ${dir} LIMIT ?`,
    ).all(...pageParams, limit + 1) as Record<string, unknown>[];

    const hasMore = rows.length > limit;
    const sliced = hasMore ? rows.slice(0, limit) : rows;
    const items = sliced.map((r) => this.mapComment(r));
    const last = items.at(-1);
    return {
      items,
      nextCursor: hasMore && last ? `${last.createdAt}|${last.id}` : null,
      total,
    };
  }

  latestCommentCursor(subjectKey: string, surface: CommentSurface): { id: number; createdAt: number | null } {
    const row = this.db.prepare(`
      SELECT id, created_at FROM comments
      WHERE subject_key = ? AND surface = ?
      ORDER BY id DESC LIMIT 1
    `).get(subjectKey.toLowerCase(), surface) as { id?: number; created_at?: number } | undefined;
    return { id: Number(row?.id ?? 0), createdAt: row?.created_at != null ? Number(row.created_at) : null };
  }

  // ---- Events ----

  private mapEvent(row: Record<string, unknown>): ObservationEvent {
    return {
      id: Number(row.id),
      subjectKey: String(row.subject_key),
      repo: String(row.repo),
      kind: (row.kind === 'pr' ? 'pr' : 'issue') as ItemKind,
      number: Number(row.number),
      eventType: String(row.event_type) as EventKind,
      actor: String(row.actor),
      summary: String(row.summary),
      excerpt: row.excerpt ? String(row.excerpt) : null,
      url: row.url ? String(row.url) : null,
      path: row.path ? String(row.path) : null,
      line: row.line != null ? Number(row.line) : null,
      sourceRef: String(row.source_ref),
      delivered: Number(row.delivered ?? 0) === 1,
      ignoredReason: row.ignored_reason ? String(row.ignored_reason) : null,
      createdAt: Number(row.created_at),
    };
  }

  recordEvent(input: Omit<ObservationEvent, 'id'>): ObservationEvent {
    const res = this.db.prepare(`
      INSERT INTO events(
        subject_key, repo, kind, number, event_type, actor, summary, excerpt, url, path, line, source_ref, delivered, ignored_reason, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.subjectKey.toLowerCase(),
      input.repo,
      input.kind,
      input.number,
      input.eventType,
      input.actor,
      input.summary,
      input.excerpt,
      input.url,
      input.path,
      input.line,
      input.sourceRef,
      input.delivered ? 1 : 0,
      input.ignoredReason,
      input.createdAt,
    );
    return { ...input, id: Number(res.lastInsertRowid) };
  }

  listEvents(subjectKey: string, opts: { limit?: number; cursor?: string } = {}): PageResult<ObservationEvent> {
    const key = subjectKey.toLowerCase();
    const totalRow = this.db.prepare('SELECT COUNT(*) AS n FROM events WHERE subject_key = ?').get(key) as { n?: number };
    const total = Number(totalRow?.n ?? 0);
    const limit = Math.max(1, Math.min(50, opts.limit ?? 20));
    const cursorId = opts.cursor ? Number(opts.cursor) : null;
    const rows = cursorId && Number.isFinite(cursorId)
      ? (this.db.prepare('SELECT * FROM events WHERE subject_key = ? AND id < ? ORDER BY id DESC LIMIT ?').all(key, cursorId, limit + 1) as Record<string, unknown>[])
      : (this.db.prepare('SELECT * FROM events WHERE subject_key = ? ORDER BY id DESC LIMIT ?').all(key, limit + 1) as Record<string, unknown>[]);
    const hasMore = rows.length > limit;
    const sliced = hasMore ? rows.slice(0, limit) : rows;
    const items = sliced.map((r) => this.mapEvent(r));
    const last = items.at(-1);
    return {
      items,
      nextCursor: hasMore && last ? String(last.id) : null,
      total,
    };
  }
}
