import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { GitHubStore } from '../src/store.ts';

test('upgrades v0.2.3 cached items and derives state from GitHub data', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hostlet-gh-item-schema-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'github.db');
  const before = new GitHubStore(path);
  const key = 'pr:acme/demo#12';
  const item = before.upsertItem({
    subjectKey: key, repo: 'acme/demo', number: 12, kind: 'pr', title: 'Cached PR', body: 'Saved description',
    url: 'https://github.com/acme/demo/pull/12', author: 'alice', state: 'open', draft: true, labels: [],
    headSha: 'abc', mergeableState: 'DIRTY', ciStatus: 'fail', ciBlockers: 2, reviewDecision: 'CHANGES_REQUESTED',
    unresolvedThreads: 1, commentCount: 4, detailSyncedAt: 1300, createdAt: 1000, updatedAt: 1200, syncedAt: 1300,
  });
  before.close();

  const legacy = new DatabaseSync(path);
  try {
    legacy.exec(`
      ALTER TABLE items DROP COLUMN detail_synced_at;
      ALTER TABLE items ADD COLUMN board_state TEXT NOT NULL DEFAULT 'needs_review';
      ALTER TABLE items ADD COLUMN manual_board_state TEXT;
      UPDATE items SET manual_board_state = 'awaiting_external';
      CREATE INDEX idx_items_board_state ON items(kind, board_state, updated_at DESC);
    `);
  } finally {
    legacy.close();
  }

  const store = new GitHubStore(path);
  try {
    assert.deepEqual(store.getItem(key), { ...item, detailSyncedAt: null });
    assert.equal(store.listItems({ state: 'open' }).total, 0);
    assert.equal(store.listItems({ state: 'draft' }).total, 1);
    store.upsertItem({ ...item, state: 'merged', draft: false, updatedAt: 1400 });
    assert.equal(store.listItems({ state: 'merged' }).total, 1);
  } finally {
    store.close();
  }
});

test('upgrades the v0.2.0 repos table and can save new and existing repositories', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hostlet-gh-legacy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'github.db');
  const legacy = new DatabaseSync(path);
  try {
    legacy.exec(`
      CREATE TABLE repos (
        repo TEXT PRIMARY KEY,
        topic_id TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        issue_rule_json TEXT NOT NULL DEFAULT '{}',
        pr_rule_json TEXT NOT NULL DEFAULT '{}',
        ignore_json TEXT NOT NULL DEFAULT '{}',
        last_synced_at INTEGER,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      ALTER TABLE repos ADD COLUMN last_issue_number INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE repos ADD COLUMN last_pr_number INTEGER NOT NULL DEFAULT 0;
      INSERT INTO repos VALUES (
        'Acme/Demo', 'top_shared', 0,
        '{"enabled":true,"notifyMode":"digest","digestMaxItems":17}',
        '{"enabled":true,"topicId":"top_pr","autoReply":true}',
        '{"ignoreBots":false,"onlyMentioned":true,"mentionAccounts":["alice"]}',
        1200, 'last sync failed', 1000, 1300, 34, 35
      ), (
        'acme/unlinked', 'top_old', 1, '{"topicId":null}', '{}', '{}',
        NULL, NULL, 1000, 1100, 0, 0
      );
    `);
  } finally {
    legacy.close();
  }

  const store = new GitHubStore(path);
  try {
    const repo = store.getRepo('acme/demo')!;
    assert.equal(repo.repo, 'Acme/Demo');
    assert.equal(repo.enabled, false);
    assert.equal(repo.issueRule.topicId, 'top_shared');
    assert.equal(repo.issueRule.notifyMode, 'digest');
    assert.equal(repo.issueRule.digestMaxItems, 17);
    assert.equal(repo.prRule.topicId, 'top_pr');
    assert.equal(repo.prRule.autoReply, true);
    assert.deepEqual(repo.ignore, { ignoreBots: false, onlyMentioned: true, mentionAccounts: ['alice'] });
    assert.deepEqual(
      [repo.lastIssueNumber, repo.lastPrNumber, repo.lastSyncedAt, repo.lastError, repo.createdAt, repo.updatedAt],
      [34, 35, 1200, 'last sync failed', 1000, 1300],
    );
    assert.equal(store.getRepo('acme/unlinked')!.issueRule.topicId, null);
    assert.equal(store.getRepo('acme/unlinked')!.prRule.topicId, 'top_old');

    const updated = store.upsertRepo({ repo: 'acme/demo', enabled: true });
    assert.equal(updated.repo, 'Acme/Demo');
    assert.equal(updated.issueRule.topicId, 'top_shared');
    assert.equal(updated.lastIssueNumber, 34);
    assert.equal(store.upsertRepo({ repo: 'acme/new' }).repo, 'acme/new');
  } finally {
    store.close();
  }

  const reopened = new GitHubStore(path);
  try {
    assert.deepEqual(reopened.listRepos().map((repo) => repo.repo), ['Acme/Demo', 'acme/new', 'acme/unlinked']);
    assert.equal(reopened.getRepo('acme/demo')!.enabled, true);
  } finally {
    reopened.close();
  }
  const migrated = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(migrated.prepare("SELECT 1 FROM pragma_table_info('repos') WHERE name = 'topic_id'").get(), undefined);
  } finally {
    migrated.close();
  }
});

test('persists per-topic inbox notice overrides', () => {
  const store = new GitHubStore(':memory:');
  try {
    assert.equal(store.getTopicInboxNotice('top_a'), null);
    assert.deepEqual(store.listTopicInboxNotices(), []);

    store.setTopicInboxNotice('top_a', false);
    store.setTopicInboxNotice('top_b', true);
    assert.equal(store.getTopicInboxNotice('top_a'), false);
    assert.equal(store.getTopicInboxNotice('top_b'), true);
    assert.deepEqual(
      store.listTopicInboxNotices().map(({ topicId, enabled }) => ({ topicId, enabled })),
      [
        { topicId: 'top_a', enabled: false },
        { topicId: 'top_b', enabled: true },
      ],
    );

    store.setTopicInboxNotice('top_a', null);
    assert.equal(store.getTopicInboxNotice('top_a'), null);
    assert.deepEqual(
      store.listTopicInboxNotices().map(({ topicId, enabled }) => ({ topicId, enabled })),
      [{ topicId: 'top_b', enabled: true }],
    );
  } finally {
    store.close();
  }
});

test('persists per-item sendInboxNotices overrides in tracking_inbox_notices without altering tracking table', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hostlet-github-alpha3-upgrade-'));
  const path = join(dir, 'github.db');
  const now = Date.now();
  // Create an alpha.3 tracking table (no send_inbox_notices column) with an existing binding.
  const seed = new DatabaseSync(path);
  try {
    seed.exec(`
      CREATE TABLE tracking (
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
    `);
    seed.prepare(`
      INSERT INTO tracking(
        subject_key, repo, kind, number, topic_id, member_id, note, only_mentioned, mention_accounts_json, auto_reply,
        status, coalesce_head_with_ci, baseline_json, next_poll_at, consecutive_failures, last_polled_at, last_error_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, 0, 'active', 1, '{}', ?, 0, NULL, NULL, ?, ?)
    `).run('pr:acme/demo#42', 'acme/demo', 'pr', 42, 'top_a', now, now, now);
  } finally {
    seed.close();
  }

  const store = new GitHubStore(path);
  try {
    const existing = store.getTracking('pr:acme/demo#42')!;
    assert.ok(existing);
    assert.equal(existing.sendInboxNotices, null);

    assert.equal(store.saveTracking({ ...existing, sendInboxNotices: true }).sendInboxNotices, true);
    assert.equal(store.listTrackingByKeys(['pr:acme/demo#42']).get('pr:acme/demo#42')?.sendInboxNotices, true);
    assert.equal(store.listDueTracking(now + 1000)[0]?.sendInboxNotices, true);
    assert.equal(store.saveTracking({ ...existing, sendInboxNotices: false }).sendInboxNotices, false);

    // Stale expectedCreatedAt delete must leave both tracking and override intact.
    assert.equal(store.deleteTracking('pr:acme/demo#42', now - 1), false);
    assert.equal(store.getTracking('pr:acme/demo#42')?.sendInboxNotices, false);

    // Clearing to null removes the override row cleanly.
    assert.equal(store.saveTracking({ ...existing, sendInboxNotices: null }).sendInboxNotices, null);
    assert.equal(store.saveTracking({ ...existing, sendInboxNotices: true }).sendInboxNotices, true);

    // Deleting the tracking binding cascades and cleans up tracking_inbox_notices.
    assert.equal(store.deleteTracking('pr:acme/demo#42', now), true);
    assert.equal(store.getTracking('pr:acme/demo#42'), null);
  } finally {
    store.close();
  }

  const inspect = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(inspect.prepare("SELECT 1 FROM pragma_table_info('tracking') WHERE name = 'send_inbox_notices'").get(), undefined);
    assert.equal(inspect.prepare('SELECT COUNT(*) AS c FROM tracking_inbox_notices').get()?.c, 0);
  } finally {
    inspect.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
