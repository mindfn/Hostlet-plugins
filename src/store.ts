import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

interface Pending { id: string; floor: string | null }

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
    return this.db.prepare('SELECT id, floor FROM outbox WHERE done = 0 ORDER BY rowid LIMIT 1').get() as Pending | undefined;
  }

  settle(id: string, providerId?: string) {
    this.db.prepare(`
      UPDATE outbox SET done = 1, floor = NULL, provider_id = ?,
        credential = CASE WHEN ? IS NULL THEN NULL ELSE credential END WHERE id = ?
    `).run(providerId ?? null, providerId ?? null, id);
  }

  quoted(providerId: string) {
    return this.db.prepare('SELECT id, credential FROM outbox WHERE provider_id = ?').get(providerId) as
      { id: string; credential: string | null } | undefined;
  }

  close() { this.db.close(); }
}
