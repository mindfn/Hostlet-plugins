import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { GitHubStore } from '../src/store.ts';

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
