import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

interface Pending { id: string; floor: string | null; retryScheduled: number }
type SendResult = { state: 'sent'; providerId?: string } | { state: 'failed'; reason: string };
const OUTBOX_CLOSED = 1;
const OUTBOX_SENT = 2;

export class Store {
  private readonly db: DatabaseSync;

  constructor(directory: string, sessionId: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(directory, 'relay.db'));
    try {
      this.db.exec(`
        PRAGMA secure_delete = ON;
        CREATE TABLE IF NOT EXISTS state (
          slot INTEGER PRIMARY KEY CHECK (slot = 1),
          session TEXT NOT NULL,
          cursor TEXT NOT NULL DEFAULT '',
          context_token TEXT
        );
        CREATE TABLE IF NOT EXISTS inbound (
          provider_id TEXT PRIMARY KEY, floor TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS inbound_floor ON inbound (floor);
        CREATE TABLE IF NOT EXISTS outbox (
          id TEXT PRIMARY KEY, floor TEXT, credential TEXT,
          provider_id TEXT UNIQUE, done INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS outbox_pending ON outbox (done);
        CREATE TABLE IF NOT EXISTS outbox_failures (
          id TEXT PRIMARY KEY REFERENCES outbox (id) ON DELETE CASCADE,
          reason TEXT
        );
      `);
      if (this.db.prepare('SELECT session FROM state WHERE slot = 1').get()?.session !== sessionId) {
        this.transaction(() => {
          this.db.exec('DELETE FROM inbound; DELETE FROM outbox; DELETE FROM state');
          this.db.prepare('INSERT INTO state (slot, session) VALUES (1, ?)').run(sessionId);
        });
      }
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private transaction(action: () => void) {
    this.db.exec('BEGIN');
    try {
      action();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  session() {
    return this.db.prepare('SELECT cursor, context_token AS context FROM state WHERE slot = 1').get() as
      { cursor: string; context: string | null };
  }

  advance(cursor: string) {
    this.db.prepare('UPDATE state SET cursor = ? WHERE slot = 1 AND cursor <> ?').run(cursor, cursor);
  }

  seen(id: string): boolean {
    return this.db.prepare('SELECT 1 FROM inbound WHERE provider_id = ?').get(id) !== undefined;
  }

  remember(id: string, floor: string, context: string, answered?: string) {
    this.transaction(() => {
      this.db.prepare('INSERT INTO inbound (provider_id, floor) VALUES (?, ?)').run(id, floor);
      this.db.prepare('UPDATE state SET context_token = ? WHERE slot = 1').run(context);
      if (answered) this.db.prepare('UPDATE outbox SET credential = NULL WHERE id = ?').run(answered);
    });
  }

  hasFloor(floor: string): boolean {
    return this.db.prepare('SELECT 1 FROM inbound WHERE floor = ? LIMIT 1').get(floor) !== undefined;
  }

  queue(id: string, floor: string | null, credential?: string) {
    this.db.prepare('INSERT INTO outbox (id, floor, credential) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING')
      .run(id, floor, credential ?? null);
  }

  pending(): Pending | undefined {
    return this.db.prepare(`
      SELECT id, floor, EXISTS (SELECT 1 FROM outbox_failures WHERE id = outbox.id) AS retryScheduled
      FROM outbox WHERE done = 0 ORDER BY rowid LIMIT 1
    `).get() as Pending | undefined;
  }

  scheduleRetry(id: string) {
    this.db.prepare('INSERT INTO outbox_failures (id) VALUES (?)').run(id);
  }

  settle(id: string, result?: SendResult) {
    const done = result?.state === 'sent' ? OUTBOX_SENT : OUTBOX_CLOSED;
    const providerId = result?.state === 'sent' ? result.providerId ?? null : null;
    this.transaction(() => {
      this.db.prepare(`
        UPDATE outbox SET done = ?, floor = NULL, provider_id = ?,
          credential = CASE WHEN ? IS NULL THEN NULL ELSE credential END WHERE id = ?
      `).run(done, providerId, providerId, id);
      this.db.prepare('DELETE FROM outbox_failures WHERE id = ?').run(id);
      if (result?.state === 'failed') {
        this.db.prepare('INSERT INTO outbox_failures (id, reason) VALUES (?, ?)').run(id, result.reason);
      }
    });
  }

  lastFailure(): string | undefined {
    // Later sends dismiss earlier errors in the status without deleting the failed delivery records.
    return this.db.prepare(`
      SELECT failure.reason
      FROM outbox_failures AS failure JOIN outbox ON outbox.id = failure.id
      WHERE failure.reason IS NOT NULL
        AND outbox.rowid > COALESCE((SELECT MAX(rowid) FROM outbox WHERE done = ?), 0)
      ORDER BY outbox.rowid DESC LIMIT 1
    `).get(OUTBOX_SENT)?.reason as string | undefined;
  }

  quoted(providerId: string) {
    return this.db.prepare('SELECT id, credential FROM outbox WHERE provider_id = ?').get(providerId) as
      { id: string; credential: string | null } | undefined;
  }

  close() { this.db.close(); }
}
