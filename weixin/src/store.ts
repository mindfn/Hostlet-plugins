import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { RouteStore } from '../../shared/im-routing.mts';
import type { ConversationRoute } from '../../shared/im-routing.mts';

interface Pending { id: string; floor: string | null; control: string | null; retryScheduled: number }
type SendResult = { state: 'sent'; providerId?: string } | { state: 'failed'; reason: string };
const OUTBOX_CLOSED = 1;
const OUTBOX_SENT = 2;
const OUTBOX_SIGNING = 3;

export class Store {
  private readonly db: DatabaseSync;
  readonly route: ConversationRoute;

  constructor(directory: string, sessionId: string, initialTopicId?: string) {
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
        CREATE TABLE IF NOT EXISTS last_pushed (
          slot INTEGER PRIMARY KEY CHECK (slot = 1), topic TEXT NOT NULL, message TEXT NOT NULL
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
        CREATE TABLE IF NOT EXISTS outbox_control (
          id TEXT PRIMARY KEY REFERENCES outbox (id) ON DELETE CASCADE,
          text TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS outbox_parts (
          id TEXT NOT NULL REFERENCES outbox (id) ON DELETE CASCADE,
          part INTEGER NOT NULL,
          provider_id TEXT,
          PRIMARY KEY (id, part)
        );
        CREATE INDEX IF NOT EXISTS outbox_parts_provider ON outbox_parts (provider_id) WHERE provider_id IS NOT NULL;
      `);
      if (this.db.prepare('SELECT session FROM state WHERE slot = 1').get()?.session !== sessionId) {
        this.transaction(() => {
          this.db.exec('DELETE FROM inbound; DELETE FROM outbox_parts; DELETE FROM outbox; DELETE FROM last_pushed; DELETE FROM state');
          this.db.prepare('INSERT INTO state (slot, session) VALUES (1, ?)').run(sessionId);
        });
      }
      this.route = new RouteStore(this.db).open(sessionId, initialTopicId);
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

  /** The latest Hostlet message sent to this chat in its current topic: what an unquoted reply there answers. */
  lastPushed(topicId: string): string | undefined {
    const row = this.db.prepare('SELECT topic, message FROM last_pushed WHERE slot = 1').get() as { topic: string; message: string } | undefined;
    return row?.topic === topicId ? row.message : undefined;
  }

  pushed(topicId: string, messageId: string) {
    this.db.prepare('INSERT INTO last_pushed (slot, topic, message) VALUES (1, ?, ?) ON CONFLICT(slot) DO UPDATE SET topic = excluded.topic, message = excluded.message').run(topicId, messageId);
  }

  forgetPushed() {
    this.db.prepare('DELETE FROM last_pushed').run();
  }

  advance(cursor: string) {
    this.db.prepare('UPDATE state SET cursor = ? WHERE slot = 1 AND cursor <> ?').run(cursor, cursor);
  }

  seen(id: string): boolean {
    return this.db.prepare('SELECT 1 FROM inbound WHERE provider_id = ?').get(id) !== undefined;
  }

  remember(id: string, floor: string, context: string, answered?: string) {
    this.transaction(() => {
      this.recordInbound(id, floor, context);
      if (answered) this.db.prepare('UPDATE outbox SET credential = NULL WHERE id = ?').run(answered);
    });
  }

  private recordInbound(id: string, floor: string, context: string) {
    this.db.prepare('INSERT INTO inbound (provider_id, floor) VALUES (?, ?)').run(id, floor);
    this.db.prepare('UPDATE state SET context_token = ? WHERE slot = 1').run(context);
  }

  respond(id: string, context: string, text: string) {
    this.transaction(() => {
      this.recordInbound(id, '', context);
      this.queueControl('im-' + id, text);
    });
  }

  hasFloor(floor: string): boolean {
    return this.db.prepare('SELECT 1 FROM inbound WHERE floor = ? LIMIT 1').get(floor) !== undefined;
  }

  queue(id: string, floor: string | null, credential?: string) {
    this.db.prepare('INSERT INTO outbox (id, floor, credential) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET done = 0 WHERE done = ?')
      .run(id, floor, credential ?? null, OUTBOX_SIGNING);
  }

  /** Keep retry history until the same card comes back for the owner to decide. */
  holdForSigners(id: string) {
    this.db.prepare('UPDATE outbox SET done = ? WHERE id = ? AND done = 0').run(OUTBOX_SIGNING, id);
  }

  /** Enqueue a direct WeChat response inside the caller's route or inbound transaction. */
  queueControl(id: string, text: string) {
    this.queue(id, null);
    this.db.prepare('INSERT INTO outbox_control (id, text) VALUES (?, ?)').run(id, text);
  }

  discardPending(): number {
    const { changes } = this.db.prepare(`
      UPDATE outbox SET done = ?, floor = NULL, credential = NULL
      WHERE done = 0 AND id NOT IN (SELECT id FROM outbox_control)
    `).run(OUTBOX_CLOSED);
    this.db.exec('DELETE FROM outbox_failures WHERE reason IS NULL AND id IN (SELECT id FROM outbox WHERE done <> 0)');
    return Number(changes);
  }

  pending(hasActiveTopic: boolean): Pending | undefined {
    return this.db.prepare(`
      SELECT outbox.id, floor, control.text AS control,
        EXISTS (SELECT 1 FROM outbox_failures WHERE id = outbox.id) AS retryScheduled
      FROM outbox LEFT JOIN outbox_control AS control ON control.id = outbox.id
      WHERE done = 0 AND (? OR control.id IS NOT NULL)
      ORDER BY control.id IS NULL, outbox.rowid LIMIT 1
    `).get(Number(hasActiveTopic)) as Pending | undefined;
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
      this.db.prepare('DELETE FROM outbox_control WHERE id = ?').run(id);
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

  sentParts(id: string): number {
    return Number(this.db.prepare('SELECT COUNT(*) AS n FROM outbox_parts WHERE id = ?').get(id)?.n ?? 0);
  }

  recordPart(id: string, part: number, providerId?: string) {
    this.db.prepare('INSERT OR REPLACE INTO outbox_parts (id, part, provider_id) VALUES (?, ?, ?)').run(id, part, providerId ?? null);
  }

  firstProviderId(id: string): string | undefined {
    const row = this.db.prepare('SELECT provider_id FROM outbox_parts WHERE id = ? AND provider_id IS NOT NULL ORDER BY part LIMIT 1')
      .get(id) as { provider_id: string } | undefined;
    return row?.provider_id;
  }

  quoted(providerId: string) {
    return (this.db.prepare('SELECT id, credential FROM outbox WHERE provider_id = ?').get(providerId)
      ?? this.db.prepare('SELECT outbox.id, outbox.credential FROM outbox_parts JOIN outbox ON outbox.id = outbox_parts.id WHERE outbox_parts.provider_id = ? LIMIT 1')
        .get(providerId)) as { id: string; credential: string | null } | undefined;
  }

  close() { this.db.close(); }
}
