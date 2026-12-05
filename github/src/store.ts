import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  defaultIssueRule,
  defaultPrRule,
  emptyBaseline,
  normalizeAutoTrackRule,
  normalizeRepo,
  type AutoTrackRule,
  type AutoTrackRulePatch,
  type CachedComment,
  type CiStatus,
  type CommentSurface,
  type EventKind,
  type IgnoreRulePatch,
  type ItemKind,
  type ItemState,
  type ObservationEvent,
  type PendingDigestEntry,
  type ProviderState,
  type RepoConfig,
  type TopicInboxNoticeOverride,
  type TrackedItem,
  type TrackingBaseline,
  type TrackingBinding,
  type TrackingError,
  type TrackingStatus,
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
  boardScope?: { reposByKind: Record<ItemKind, readonly string[]>; topicIds?: readonly string[] };
  kind?: ItemKind;
  state?: ItemState;
  tracked?: 'tracked' | 'untracked' | 'all';
  q?: string;
  limit?: number;
  cursor?: string;
  page?: number;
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
    try {
      this.db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;
        BEGIN IMMEDIATE;
      `);
      this.initSchema();
      this.db.exec('COMMIT');
    } catch (error) {
      // Closing rolls back an unfinished SQLite transaction and releases the write lock.
      this.db.close();
      throw error;
    }
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS repos (
        repo TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 1,
        issue_rule_json TEXT NOT NULL DEFAULT '{}',
        pr_rule_json TEXT NOT NULL DEFAULT '{}',
        ignore_json TEXT NOT NULL DEFAULT '{}',
        last_issue_number INTEGER NOT NULL DEFAULT 0,
        last_pr_number INTEGER NOT NULL DEFAULT 0,
        last_synced_at INTEGER,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS topic_settings (
        topic_id TEXT PRIMARY KEY,
        send_inbox_notices INTEGER,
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
        detail_synced_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        synced_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_items_repo_kind_updated ON items(repo, kind, updated_at DESC, number DESC);

      -- Canonical single tracking binding per PR/Issue.
      CREATE TABLE IF NOT EXISTS tracking (
        subject_key TEXT PRIMARY KEY,
        repo TEXT NOT NULL,
        kind TEXT NOT NULL,
        number INTEGER NOT NULL,
        topic_id TEXT NOT NULL,
        member_id TEXT,
        note TEXT,
        only_mentioned INTEGER,
        mention_accounts_json TEXT,
        auto_reply INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active',
        coalesce_head_with_ci INTEGER NOT NULL DEFAULT 1,
        baseline_json TEXT NOT NULL,
        next_poll_at INTEGER NOT NULL,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        last_polled_at INTEGER,
        last_error_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tracking_due ON tracking(status, next_poll_at ASC);
      CREATE INDEX IF NOT EXISTS idx_tracking_repo ON tracking(repo);
      CREATE INDEX IF NOT EXISTS idx_tracking_topic ON tracking(topic_id);

      CREATE TABLE IF NOT EXISTS tracking_inbox_notices (
        subject_key TEXT PRIMARY KEY REFERENCES tracking(subject_key) ON DELETE CASCADE,
        send_inbox_notices INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pending_digests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        repo TEXT NOT NULL,
        kind TEXT NOT NULL,
        topic_id TEXT NOT NULL,
        member_id TEXT,
        subject_key TEXT NOT NULL,
        title TEXT NOT NULL,
        url TEXT NOT NULL,
        summary TEXT NOT NULL,
        excerpt TEXT,
        actor TEXT NOT NULL,
        auto_reply INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_digests_group ON pending_digests(repo, kind, topic_id, created_at ASC);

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

      CREATE TABLE IF NOT EXISTS http_cache (
        cache_key TEXT PRIMARY KEY,
        etag TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);

    // Smooth column upgrades for existing DB files.
    this.ensureColumn('repos', 'issue_rule_json', "TEXT NOT NULL DEFAULT '{}'");
    this.ensureColumn('repos', 'pr_rule_json', "TEXT NOT NULL DEFAULT '{}'");
    this.ensureColumn('repos', 'last_issue_number', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('repos', 'last_pr_number', 'INTEGER NOT NULL DEFAULT 0');
    if (this.db.prepare("SELECT 1 FROM pragma_table_info('repos') WHERE name = 'topic_id'").get()) {
      // Preserve the former fallback route without overriding either rule's explicit topic.
      this.db.exec(`
        UPDATE repos
        SET issue_rule_json = json_insert(issue_rule_json, '$.topicId', topic_id),
            pr_rule_json = json_insert(pr_rule_json, '$.topicId', topic_id)
        WHERE topic_id <> '';
        ALTER TABLE repos DROP COLUMN topic_id;
      `);
    }
    if (this.db.prepare("SELECT 1 FROM pragma_table_info('items') WHERE name = 'board_state'").get()) {
      this.db.exec(`
        DROP INDEX IF EXISTS idx_items_board_state;
        ALTER TABLE items DROP COLUMN board_state;
        ALTER TABLE items DROP COLUMN manual_board_state;
      `);
    }
    this.ensureColumn('items', 'detail_synced_at', 'INTEGER');
    this.ensureColumn('tracking', 'only_mentioned', 'INTEGER');
    this.ensureColumn('tracking', 'mention_accounts_json', 'TEXT');
    this.ensureColumn('tracking', 'auto_reply', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('pending_digests', 'auto_reply', 'INTEGER NOT NULL DEFAULT 0');
  }

  private ensureColumn(table: string, column: string, def: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`);
    }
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
    const rawIssue = parseJson<AutoTrackRulePatch>(row.issue_rule_json, {});
    const rawPr = parseJson<AutoTrackRulePatch>(row.pr_rule_json, {});
    return {
      repo: String(row.repo),
      enabled: Number(row.enabled ?? 1) === 1,
      issueRule: normalizeAutoTrackRule(defaultIssueRule(), rawIssue),
      prRule: normalizeAutoTrackRule(defaultPrRule(), rawPr),
      ignore: parseJson<IgnoreRulePatch>(row.ignore_json, {}),
      lastIssueNumber: Number(row.last_issue_number ?? 0),
      lastPrNumber: Number(row.last_pr_number ?? 0),
      lastSyncedAt: row.last_synced_at != null ? Number(row.last_synced_at) : null,
      lastError: row.last_error ? String(row.last_error) : null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  listRepos(opts: { topicIds?: readonly string[]; enabledOnly?: boolean } = {}): RepoConfig[] {
    const where = opts.enabledOnly ? 'WHERE enabled = 1' : '';
    const rows = this.db.prepare(`SELECT * FROM repos ${where} ORDER BY repo ASC`).all() as Record<string, unknown>[];
    const all = rows.map((r) => this.mapRepo(r));
    if (!opts.topicIds) return all;
    const topicIds = new Set<string | null>(opts.topicIds);
    const trackedRepos = new Set(this.listTrackedRepoNames(opts.topicIds).map((repo) => repo.toLowerCase()));
    return all.filter((r) =>
      topicIds.has(r.issueRule.topicId) ||
      topicIds.has(r.prRule.topicId) ||
      trackedRepos.has(r.repo.toLowerCase()),
    );
  }

  getRepo(repo: string): RepoConfig | null {
    const canonical = normalizeRepo(repo).toLowerCase();
    const row = this.db.prepare('SELECT * FROM repos WHERE lower(repo) = ?').get(canonical) as Record<string, unknown> | undefined;
    return row ? this.mapRepo(row) : null;
  }

  upsertRepo(input: {
    repo: string;
    enabled?: boolean;
    issueRule?: AutoTrackRulePatch;
    prRule?: AutoTrackRulePatch;
    ignore?: IgnoreRulePatch;
    defaultIgnore?: IgnoreRulePatch;
    selfLogin?: string | null;
    defaultTopicId?: string | null;
  }): RepoConfig {
    const repo = normalizeRepo(input.repo);
    const existing = this.getRepo(repo);
    const now = Date.now();
    const issueBase: AutoTrackRule = existing?.issueRule ?? defaultIssueRule(input.selfLogin, input.defaultTopicId);
    const prBase: AutoTrackRule = existing?.prRule ?? defaultPrRule(input.selfLogin, input.defaultTopicId);
    const record: RepoConfig = {
      repo: existing?.repo ?? repo,
      enabled: input.enabled ?? existing?.enabled ?? true,
      issueRule: normalizeAutoTrackRule(issueBase, input.issueRule),
      prRule: normalizeAutoTrackRule(prBase, input.prRule),
      ignore: input.ignore ?? existing?.ignore ?? input.defaultIgnore ?? {},
      lastIssueNumber: existing?.lastIssueNumber ?? 0,
      lastPrNumber: existing?.lastPrNumber ?? 0,
      lastSyncedAt: existing?.lastSyncedAt ?? null,
      lastError: existing?.lastError ?? null,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.db.prepare(`
      INSERT INTO repos(repo, enabled, issue_rule_json, pr_rule_json, ignore_json, last_issue_number, last_pr_number, last_synced_at, last_error, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(repo) DO UPDATE SET
        enabled = excluded.enabled,
        issue_rule_json = excluded.issue_rule_json,
        pr_rule_json = excluded.pr_rule_json,
        ignore_json = excluded.ignore_json,
        updated_at = excluded.updated_at
    `).run(
      record.repo,
      record.enabled ? 1 : 0,
      JSON.stringify(record.issueRule),
      JSON.stringify(record.prRule),
      JSON.stringify(record.ignore),
      record.lastIssueNumber,
      record.lastPrNumber,
      record.lastSyncedAt,
      record.lastError,
      record.createdAt,
      record.updatedAt,
    );
    return record;
  }

  // ---- Per-topic settings ----

  getTopicInboxNotice(topicId: string): boolean | null {
    const row = this.db.prepare('SELECT send_inbox_notices FROM topic_settings WHERE topic_id = ?').get(topicId) as { send_inbox_notices?: number | null } | undefined;
    return row?.send_inbox_notices == null ? null : Number(row.send_inbox_notices) === 1;
  }

  setTopicInboxNotice(topicId: string, enabled: boolean | null): void {
    if (enabled === null) {
      this.db.prepare('DELETE FROM topic_settings WHERE topic_id = ?').run(topicId);
      return;
    }
    this.db.prepare(`
      INSERT INTO topic_settings(topic_id, send_inbox_notices, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(topic_id) DO UPDATE SET
        send_inbox_notices = excluded.send_inbox_notices,
        updated_at = excluded.updated_at
    `).run(topicId, enabled ? 1 : 0, Date.now());
  }

  listTopicInboxNotices(): TopicInboxNoticeOverride[] {
    const rows = this.db.prepare(`
      SELECT topic_id, send_inbox_notices, updated_at
      FROM topic_settings
      WHERE send_inbox_notices IS NOT NULL
      ORDER BY topic_id ASC
    `).all() as Array<{ topic_id: string; send_inbox_notices: number; updated_at: number }>;
    return rows.map((row) => ({
      topicId: String(row.topic_id),
      enabled: Number(row.send_inbox_notices) === 1,
      updatedAt: Number(row.updated_at),
    }));
  }

  updateRepoSync(
    repo: string,
    result: { syncedAt?: number; error?: string | null; lastIssueNumber?: number; lastPrNumber?: number },
  ): void {
    const existing = this.getRepo(repo);
    if (!existing) return;
    this.db.prepare(`
      UPDATE repos
      SET last_synced_at = ?, last_error = ?, last_issue_number = ?, last_pr_number = ?, updated_at = ?
      WHERE repo = ?
    `).run(
      result.syncedAt ?? existing.lastSyncedAt,
      result.error !== undefined ? result.error : existing.lastError,
      Math.max(existing.lastIssueNumber, result.lastIssueNumber ?? 0),
      Math.max(existing.lastPrNumber, result.lastPrNumber ?? 0),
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

  // ---- Items ----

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
      detailSyncedAt: row.detail_synced_at == null ? null : Number(row.detail_synced_at),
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
    const subjectKey = item.subjectKey.toLowerCase();
    this.db.prepare(`
      INSERT INTO items(
        subject_key, repo, kind, number, title, body, url, author, state, draft, labels_json,
        head_sha, mergeable_state, ci_status, ci_blockers, review_decision, unresolved_threads, comment_count,
        detail_synced_at, created_at, updated_at, synced_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(subject_key) DO UPDATE SET
        title = excluded.title,
        body = excluded.body,
        url = excluded.url,
        author = excluded.author,
        state = excluded.state,
        draft = excluded.draft,
        labels_json = excluded.labels_json,
        head_sha = excluded.head_sha,
        mergeable_state = excluded.mergeable_state,
        ci_status = excluded.ci_status,
        ci_blockers = excluded.ci_blockers,
        review_decision = excluded.review_decision,
        unresolved_threads = excluded.unresolved_threads,
        comment_count = excluded.comment_count,
        detail_synced_at = excluded.detail_synced_at,
        updated_at = excluded.updated_at,
        synced_at = excluded.synced_at
      WHERE excluded.updated_at >= items.updated_at
    `).run(
      subjectKey,
      item.repo,
      item.kind,
      item.number,
      item.title,
      item.body,
      item.url,
      item.author,
      item.state,
      item.draft ? 1 : 0,
      JSON.stringify(item.labels),
      item.headSha,
      item.mergeableState,
      item.ciStatus,
      item.ciBlockers,
      item.reviewDecision,
      item.unresolvedThreads,
      item.commentCount,
      item.detailSyncedAt,
      item.createdAt,
      item.updatedAt,
      item.syncedAt,
    );
    return this.getItem(subjectKey)!;
  }

  listItems(filter: ListItemsFilter = {}): PageResult<TrackedItem> & { page: number } {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filter.repo) {
      clauses.push('lower(i.repo) = ?');
      params.push(filter.repo.toLowerCase());
    }
    if (filter.boardScope) {
      const { reposByKind, topicIds } = filter.boardScope;
      const visible = [];
      for (const kind of ['issue', 'pr'] as const) {
        const repos = reposByKind[kind];
        if (repos.length) {
          visible.push(`(i.kind = ? AND lower(i.repo) IN (${repos.map(() => '?').join(',')}))`);
          params.push(kind, ...repos.map((repo) => repo.toLowerCase()));
        }
      }
      if (!topicIds) {
        visible.push('t.subject_key IS NOT NULL');
      } else if (topicIds.length) {
        visible.push(`t.topic_id IN (${topicIds.map(() => '?').join(',')})`);
        params.push(...topicIds);
      }
      clauses.push(visible.length ? `(${visible.join(' OR ')})` : '0');
    }
    if (filter.kind) {
      clauses.push('i.kind = ?');
      params.push(filter.kind);
    }
    if (filter.state) {
      clauses.push("(CASE WHEN i.kind = 'pr' AND i.state = 'open' AND i.draft = 1 THEN 'draft' ELSE i.state END) = ?");
      params.push(filter.state);
    }
    if (filter.tracked === 'tracked') {
      clauses.push('t.subject_key IS NOT NULL');
    } else if (filter.tracked === 'untracked') {
      clauses.push('t.subject_key IS NULL');
    }
    if (filter.q?.trim()) {
      const q = filter.q.trim();
      const like = `%${q.toLowerCase()}%`;
      clauses.push('(lower(i.title) LIKE ? OR lower(i.author) LIKE ? OR CAST(i.number AS TEXT) = ? OR lower(i.repo) LIKE ?)');
      params.push(like, like, q.replace(/^#/, ''), like);
    }

    const from = 'FROM items i LEFT JOIN tracking t ON t.subject_key = i.subject_key';
    const baseWhere = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const totalRow = this.db.prepare(`SELECT COUNT(*) AS n ${from} ${baseWhere}`).get(...params) as { n?: number };
    const total = Number(totalRow?.n ?? 0);

    const pageClauses = [...clauses];
    const pageParams = [...params];
    if (filter.cursor) {
      const [tsRaw, key] = filter.cursor.split('|');
      const ts = Number(tsRaw);
      if (Number.isFinite(ts) && key) {
        pageClauses.push('(i.updated_at < ? OR (i.updated_at = ? AND i.subject_key < ?))');
        pageParams.push(ts, ts, key);
      }
    }
    const pageWhere = pageClauses.length ? `WHERE ${pageClauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(100, filter.limit ?? 50));
    const page = Math.max(1, Math.min(filter.page ?? 1, Math.ceil(total / limit)));
    const rows = this.db.prepare(
      `SELECT i.* ${from} ${pageWhere} ORDER BY i.updated_at DESC, i.subject_key DESC LIMIT ? OFFSET ?`,
    ).all(...pageParams, limit + 1, (page - 1) * limit) as Record<string, unknown>[];

    const hasMore = rows.length > limit;
    const sliced = hasMore ? rows.slice(0, limit) : rows;
    const items = sliced.map((r) => this.mapItem(r));
    const last = items.at(-1);
    return {
      items,
      nextCursor: hasMore && last ? `${last.updatedAt}|${last.subjectKey}` : null,
      page,
      total,
    };
  }

  // ---- Canonical Single Tracking Binding per PR/Issue ----

  listTrackedRepoNames(topicIds?: readonly string[]): string[] {
    if (topicIds?.length === 0) return [];
    const where = topicIds ? `WHERE topic_id IN (${topicIds.map(() => '?').join(',')})` : '';
    const rows = this.db.prepare(`SELECT MIN(repo) AS repo FROM tracking ${where} GROUP BY lower(repo)`)
      .all(...(topicIds ?? [])) as Array<{ repo: string }>;
    return rows.map((r) => r.repo);
  }

  private mapTracking(row: Record<string, unknown>): TrackingBinding {
    return {
      subjectKey: String(row.subject_key),
      repo: String(row.repo),
      kind: (row.kind === 'pr' ? 'pr' : 'issue') as ItemKind,
      number: Number(row.number),
      topicId: String(row.topic_id),
      memberId: row.member_id ? String(row.member_id) : null,
      note: row.note ? String(row.note) : null,
      onlyMentioned: row.only_mentioned == null ? null : Number(row.only_mentioned) === 1,
      mentionAccounts: row.mention_accounts_json ? parseJson<string[] | null>(row.mention_accounts_json, null) : null,
      autoReply: Number(row.auto_reply ?? 0) === 1,
      sendInboxNotices: row.send_inbox_notices == null ? null : Number(row.send_inbox_notices) === 1,
      status: String(row.status) as TrackingStatus,
      coalesceHeadWithCi: Number(row.coalesce_head_with_ci ?? 1) === 1,
      baseline: parseJson<TrackingBaseline>(row.baseline_json, emptyBaseline()),
      nextPollAt: Number(row.next_poll_at),
      consecutiveFailures: Number(row.consecutive_failures ?? 0),
      lastPolledAt: row.last_polled_at != null ? Number(row.last_polled_at) : null,
      lastError: parseJson<TrackingError | null>(row.last_error_json, null),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  getTracking(subjectKey: string): TrackingBinding | null {
    const row = this.db.prepare(`
      SELECT t.*, n.send_inbox_notices
      FROM tracking t
      LEFT JOIN tracking_inbox_notices n ON n.subject_key = t.subject_key
      WHERE t.subject_key = ?
    `).get(subjectKey.toLowerCase()) as Record<string, unknown> | undefined;
    return row ? this.mapTracking(row) : null;
  }

  saveTracking(binding: TrackingBinding): TrackingBinding {
    const key = binding.subjectKey.toLowerCase();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`
        INSERT INTO tracking(
          subject_key, repo, kind, number, topic_id, member_id, note, only_mentioned, mention_accounts_json, auto_reply,
          status, coalesce_head_with_ci, baseline_json, next_poll_at, consecutive_failures, last_polled_at, last_error_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(subject_key) DO UPDATE SET
          topic_id = excluded.topic_id,
          member_id = excluded.member_id,
          note = excluded.note,
          only_mentioned = excluded.only_mentioned,
          mention_accounts_json = excluded.mention_accounts_json,
          auto_reply = excluded.auto_reply,
          status = excluded.status,
          coalesce_head_with_ci = excluded.coalesce_head_with_ci,
          baseline_json = excluded.baseline_json,
          next_poll_at = excluded.next_poll_at,
          consecutive_failures = excluded.consecutive_failures,
          last_polled_at = excluded.last_polled_at,
          last_error_json = excluded.last_error_json,
          updated_at = excluded.updated_at
      `).run(
        key,
        binding.repo,
        binding.kind,
        binding.number,
        binding.topicId,
        binding.memberId,
        binding.note,
        binding.onlyMentioned === null ? null : (binding.onlyMentioned ? 1 : 0),
        binding.mentionAccounts === null ? null : JSON.stringify(binding.mentionAccounts),
        binding.autoReply ? 1 : 0,
        binding.status,
        binding.coalesceHeadWithCi ? 1 : 0,
        JSON.stringify(binding.baseline),
        binding.nextPollAt,
        binding.consecutiveFailures,
        binding.lastPolledAt,
        binding.lastError ? JSON.stringify(binding.lastError) : null,
        binding.createdAt,
        binding.updatedAt,
      );
      if (binding.sendInboxNotices === null) {
        this.db.prepare('DELETE FROM tracking_inbox_notices WHERE subject_key = ?').run(key);
      } else {
        this.db.prepare(`
          INSERT INTO tracking_inbox_notices(subject_key, send_inbox_notices, updated_at) VALUES (?, ?, ?)
          ON CONFLICT(subject_key) DO UPDATE SET
            send_inbox_notices = excluded.send_inbox_notices,
            updated_at = excluded.updated_at
        `).run(key, binding.sendInboxNotices ? 1 : 0, binding.updatedAt);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return this.getTracking(key)!;
  }

  deleteTracking(subjectKey: string, expectedCreatedAt?: number): boolean {
    const key = subjectKey.toLowerCase();
    const res = expectedCreatedAt !== undefined
      ? this.db.prepare('DELETE FROM tracking WHERE subject_key = ? AND created_at = ?').run(key, expectedCreatedAt)
      : this.db.prepare('DELETE FROM tracking WHERE subject_key = ?').run(key);
    return Number(res.changes) > 0;
  }

  listTrackingByKeys(keys: readonly string[]): Map<string, TrackingBinding> {
    const map = new Map<string, TrackingBinding>();
    if (!keys.length) return map;
    const lowered = keys.map((k) => k.toLowerCase());
    const rows = this.db.prepare(`
      SELECT t.*, n.send_inbox_notices
      FROM tracking t
      LEFT JOIN tracking_inbox_notices n ON n.subject_key = t.subject_key
      WHERE t.subject_key IN (${lowered.map(() => '?').join(',')})
    `).all(...lowered) as Record<string, unknown>[];
    for (const r of rows) {
      const b = this.mapTracking(r);
      map.set(b.subjectKey, b);
    }
    return map;
  }

  listDueTracking(now: number, limit = 25): TrackingBinding[] {
    const rows = this.db.prepare(`
      SELECT t.*, n.send_inbox_notices
      FROM tracking t
      LEFT JOIN tracking_inbox_notices n ON n.subject_key = t.subject_key
      WHERE t.status IN ('active', 'backing_off') AND t.next_poll_at <= ?
      ORDER BY t.next_poll_at ASC, t.subject_key ASC
      LIMIT ?
    `).all(now, Math.max(1, Math.min(50, limit))) as Record<string, unknown>[];
    return rows.map((r) => this.mapTracking(r));
  }

  // ---- Pending Digests ----

  private mapDigest(row: Record<string, unknown>): PendingDigestEntry {
    return {
      id: Number(row.id),
      repo: String(row.repo),
      kind: (row.kind === 'pr' ? 'pr' : 'issue') as ItemKind,
      topicId: String(row.topic_id),
      memberId: row.member_id ? String(row.member_id) : null,
      subjectKey: String(row.subject_key),
      title: String(row.title),
      url: String(row.url),
      summary: String(row.summary),
      excerpt: row.excerpt ? String(row.excerpt) : null,
      actor: String(row.actor),
      autoReply: Number(row.auto_reply ?? 0) === 1,
      createdAt: Number(row.created_at),
    };
  }

  enqueueDigest(entry: Omit<PendingDigestEntry, 'id'>): PendingDigestEntry {
    const res = this.db.prepare(`
      INSERT INTO pending_digests(repo, kind, topic_id, member_id, subject_key, title, url, summary, excerpt, actor, auto_reply, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      entry.repo,
      entry.kind,
      entry.topicId,
      entry.memberId,
      entry.subjectKey.toLowerCase(),
      entry.title,
      entry.url,
      entry.summary,
      entry.excerpt,
      entry.actor,
      entry.autoReply ? 1 : 0,
      entry.createdAt,
    );
    return { ...entry, id: Number(res.lastInsertRowid) };
  }

  listPendingDigests(): PendingDigestEntry[] {
    const rows = this.db.prepare('SELECT * FROM pending_digests ORDER BY created_at ASC, id ASC').all() as Record<string, unknown>[];
    return rows.map((r) => this.mapDigest(r));
  }

  listPendingDigestsBySubject(subjectKey: string): PendingDigestEntry[] {
    const rows = this.db.prepare('SELECT * FROM pending_digests WHERE subject_key = ? ORDER BY created_at ASC, id ASC')
      .all(subjectKey.toLowerCase()) as Record<string, unknown>[];
    return rows.map((r) => this.mapDigest(r));
  }

  deletePendingDigests(ids: readonly number[]): void {
    if (!ids.length) return;
    this.db.prepare(`DELETE FROM pending_digests WHERE id IN (${ids.map(() => '?').join(',')})`).run(...ids);
  }

  // ---- Comments ----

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
        if (oldest) pageClauses.push('(created_at > ? OR (created_at = ? AND id > ?))');
        else pageClauses.push('(created_at < ? OR (created_at = ? AND id < ?))');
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
