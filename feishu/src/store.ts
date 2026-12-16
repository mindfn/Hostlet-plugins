import { DatabaseSync } from 'node:sqlite';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { RouteStore } from '../../shared/im-routing.mts';

export type IncomingRow = {
  member: string; external: string; topic: string; host: string | null; seq: number; hash: string;
};
export type OutgoingRow = {
  member: string; host: string; topic: string; text: string; credential: string | null; used: string | null;
  state: string; attempts: number; firstTry: number | null; due: number; error: string | null;
};
export type Anchor = { topic: string; host: string; credential: string | null; used: string | null };

const imControl = "(host GLOB 'im:*' OR host GLOB 'settings:*')";

export class BridgeStore {
  private readonly db: DatabaseSync;
  readonly routes: RouteStore;

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, 'messages.sqlite');
    this.db = new DatabaseSync(path);
    chmodSync(path, 0o600);
    this.routes = new RouteStore(this.db);
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS inbound(member TEXT, external TEXT, topic TEXT NOT NULL, host TEXT, seq INTEGER, hash TEXT, PRIMARY KEY(member,external));' +
      'CREATE INDEX IF NOT EXISTS inbound_host ON inbound(member,host);' +
      'CREATE INDEX IF NOT EXISTS inbound_external ON inbound(external);' +
      'CREATE TABLE IF NOT EXISTS outbound(member TEXT, host TEXT, topic TEXT NOT NULL, text TEXT NOT NULL, credential TEXT, used TEXT,' +
      "state TEXT DEFAULT 'queued', attempts INTEGER DEFAULT 0, firstTry INTEGER, due INTEGER DEFAULT 0, error TEXT, PRIMARY KEY(member,host));" +
      'CREATE INDEX IF NOT EXISTS outbound_due ON outbound(state,due);' +
      'CREATE TABLE IF NOT EXISTS sent(member TEXT, host TEXT, part INTEGER, external TEXT NOT NULL, PRIMARY KEY(member,host,part), UNIQUE(member,external));' +
      'CREATE INDEX IF NOT EXISTS sent_external ON sent(external);' +
      'CREATE TABLE IF NOT EXISTS binding_settings(member TEXT PRIMARY KEY, topic TEXT NOT NULL);' +
      'CREATE TABLE IF NOT EXISTS last_pushed(member TEXT PRIMARY KEY, topic TEXT NOT NULL, message TEXT NOT NULL);'
    );
  }
  /** The latest Hostlet message sent to this chat in its current topic: what an unquoted reply there answers. */
  lastPushed(member: string, topic: string) {
    const row = this.db.prepare('SELECT topic, message FROM last_pushed WHERE member=?').get(member) as { topic: string; message: string } | undefined;
    return row?.topic === topic ? row.message : undefined;
  }
  pushed(member: string, topic: string, message: string) {
    this.db.prepare('INSERT INTO last_pushed(member,topic,message) VALUES(?,?,?) ON CONFLICT(member) DO UPDATE SET topic=excluded.topic, message=excluded.message').run(member, topic, message);
  }
  forgetPushed(member: string) { this.db.prepare('DELETE FROM last_pushed WHERE member=?').run(member); }
  close() { this.db.close(); }

  // Only the binding table authorizes a manual conversation to receive from a topic.
  syncTableTopic(member: string, topicId: string, active: string | null, change: (previousWasConfigured: boolean) => void) {
    const row = this.db.prepare('SELECT topic FROM binding_settings WHERE member=?').get(member);
    if (row?.topic === topicId && active === topicId) return;
    this.db.exec('SAVEPOINT feishu_table');
    try {
      if (active !== topicId) change(row?.topic === active);
      this.db.prepare('INSERT OR REPLACE INTO binding_settings(member,topic) VALUES(?,?)').run(member, topicId);
      this.db.exec('RELEASE feishu_table');
    } catch (error) {
      this.db.exec('ROLLBACK TO feishu_table; RELEASE feishu_table');
      throw error;
    }
  }

  discard(member: string, topicId: string) {
    const skip = "UPDATE outbound SET state='skipped', text='', error=NULL WHERE member=? AND topic=? AND state='queued'";
    this.db.prepare(skip + ' AND ' + imControl).run(member, topicId);
    return Number(this.db.prepare(skip).run(member, topicId).changes);
  }

  hasControl(member: string, eventId: string) {
    return Boolean(this.db.prepare('SELECT 1 FROM outbound WHERE member=? AND host=?').get(member, 'im:' + eventId));
  }

  queued(row: OutgoingRow) {
    return Boolean(this.db.prepare("SELECT 1 FROM outbound WHERE member=? AND host=? AND state='queued'").get(row.member, row.host));
  }

  inbound(member: string, external: string) {
    return this.db.prepare('SELECT * FROM inbound WHERE member=? AND external=?').get(member, external) as IncomingRow | undefined;
  }
  unsettled(member: string) {
    return this.db.prepare('SELECT * FROM inbound WHERE member=? AND host IS NULL').all(member) as IncomingRow[];
  }
  reserve(member: string, external: string, topic: string, seq: number, hash: string) {
    this.db.prepare('INSERT INTO inbound(member,external,topic,seq,hash) VALUES(?,?,?,?,?)').run(member, external, topic, seq, hash);
  }
  release(member: string, external: string) {
    this.db.prepare('DELETE FROM inbound WHERE member=? AND external=? AND host IS NULL').run(member, external);
  }
  received(member: string, external: string, host: string) {
    this.db.prepare('UPDATE inbound SET host=? WHERE member=? AND external=?').run(host, member, external);
  }
  anchor(member: string, external: string): Anchor | undefined {
    return (this.db.prepare('SELECT o.topic,o.host,o.credential,o.used FROM sent s JOIN outbound o USING(member,host) WHERE s.member=? AND s.external=? AND NOT ' + imControl)
      .get(member, external) ?? this.db.prepare('SELECT topic,host,NULL AS credential,NULL AS used FROM inbound WHERE member=? AND external=? AND host IS NOT NULL')
      .get(member, external)) as Anchor | undefined;
  }
  knowsExternal(external: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM inbound WHERE external=? UNION ALL SELECT 1 FROM sent JOIN outbound USING(member,host) WHERE external=? AND NOT ' + imControl + ' LIMIT 1')
      .get(external, external);
  }
  useGrant(member: string, host: string, external: string) {
    this.db.prepare('UPDATE outbound SET used=? WHERE member=? AND host=? AND used IS NULL').run(external, member, host);
  }
  external(member: string, host: string) {
    const row = this.db.prepare('SELECT external FROM inbound WHERE member=? AND host=? LIMIT 1').get(member, host)
      ?? this.db.prepare('SELECT external FROM sent WHERE member=? AND host=? ORDER BY part LIMIT 1').get(member, host);
    return row?.external as string | undefined;
  }

  enqueue(member: string, topic: string, host: string, text: string, credential?: string) {
    this.db.prepare('INSERT INTO outbound(member,topic,host,text,credential) VALUES(?,?,?,?,?) ' +
      'ON CONFLICT(member,host) DO UPDATE SET credential=COALESCE(outbound.credential,excluded.credential), ' +
      "state=CASE WHEN outbound.state='signing' THEN 'queued' ELSE outbound.state END").run(member, topic, host, text, credential ?? null);
  }
  /** Keep firstTry and the provider's deduplication deadline if a retry resumes after signing. */
  holdForSigners(row: OutgoingRow) {
    this.db.prepare("UPDATE outbound SET state='signing', text='', error=NULL WHERE member=? AND host=? AND state='queued'").run(row.member, row.host);
  }
  next(now: number) {
    return this.db.prepare("SELECT * FROM outbound WHERE state='queued' AND due<=? ORDER BY rowid LIMIT 1").get(now) as OutgoingRow | undefined;
  }
  nextTime() {
    return this.db.prepare("SELECT min(due) AS time FROM outbound WHERE state='queued'").get()!.time as number | null;
  }
  started(row: OutgoingRow, now: number) {
    this.db.prepare('UPDATE outbound SET firstTry=COALESCE(firstTry,?), attempts=attempts+1 WHERE member=? AND host=?').run(now, row.member, row.host);
  }
  partCount(row: OutgoingRow) {
    return this.db.prepare('SELECT count(*) AS n FROM sent WHERE member=? AND host=?').get(row.member, row.host)!.n as number;
  }
  savePart(row: OutgoingRow, part: number, external: string) {
    this.db.prepare('INSERT INTO sent VALUES(?,?,?,?)').run(row.member, row.host, part, external);
  }
  finish(row: OutgoingRow, state: 'sent' | 'skipped' | 'failed', error?: string) {
    this.db.prepare("UPDATE outbound SET state=?, text='', error=? WHERE member=? AND host=?").run(state, error ?? null, row.member, row.host);
  }
  retry(row: OutgoingRow, due: number, error: string) {
    this.db.prepare('UPDATE outbound SET due=?, error=? WHERE member=? AND host=?').run(due, error, row.member, row.host);
  }
  stats(member: string, topic: string | null) {
    const where = ' WHERE member=? AND topic=?';
    const sentMessages = where + ' AND NOT ' + imControl;
    return {
      inbound: this.db.prepare('SELECT count(*) AS n FROM inbound' + where + ' AND host IS NOT NULL').get(member, topic)!.n,
      uncertain: this.db.prepare('SELECT count(*) AS n FROM inbound' + where + ' AND host IS NULL').get(member, topic)!.n,
      outbound: this.db.prepare('SELECT state,count(*) AS count FROM outbound' + sentMessages + ' GROUP BY state').all(member, topic),
      lastError: this.db.prepare('SELECT error FROM outbound' + sentMessages + ' AND error IS NOT NULL ORDER BY rowid DESC LIMIT 1').get(member, topic)?.error ?? null,
    };
  }
}
