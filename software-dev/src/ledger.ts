import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { ReviewMergedEvent, ReviewRecord } from 'hostlet/sdk';

export type Review = Omit<ReviewRecord, 'status' | 'signatures'>;

export function transaction<T>(db: DatabaseSync, run: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = run();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function openLedger(dir?: string) {
  if (dir) mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(dir ? join(dir, 'reviews.sqlite') : ':memory:');
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS reviews (
        data TEXT NOT NULL,
        card TEXT AS (json_extract(data,'$.card')) NOT NULL UNIQUE,
        at INTEGER AS (json_extract(data,'$.at')) NOT NULL,
        repo TEXT AS (json_extract(data,'$.repo')) NOT NULL,
        subject TEXT AS (json_extract(data,'$.commit')) NOT NULL,
        fixes TEXT AS (json_extract(data,'$.fixes.commit'))
      );
      CREATE INDEX IF NOT EXISTS timeline ON reviews(at,card);
      CREATE INDEX IF NOT EXISTS by_folder ON reviews(json_extract(data,'$.dir'),at,card);
      CREATE INDEX IF NOT EXISTS by_subject ON reviews(repo,subject);
      CREATE INDEX IF NOT EXISTS by_fix ON reviews(repo,fixes);
      CREATE TABLE IF NOT EXISTS imported (id INTEGER PRIMARY KEY, stamp TEXT NOT NULL);
    `);
    if (dir) importHistory(db, join(dir, 'reviews.json'));
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function reviewLedger(db: DatabaseSync) {
  const one = db.prepare('SELECT data FROM reviews WHERE card=?');
  const put = db.prepare('INSERT INTO reviews(data) VALUES (?) ON CONFLICT(card) DO UPDATE SET data=excluded.data');
  const matching = db.prepare('SELECT data FROM reviews WHERE repo=? AND subject=? ORDER BY at DESC, card DESC');
  const fixed = db.prepare('SELECT 1 FROM reviews WHERE repo=? AND fixes=? AND card<>? AND at>=? LIMIT 1');
  const page = db.prepare('SELECT data FROM reviews WHERE (at, card) > (?, ?) ORDER BY at, card');
  // Check distinct roots against the topic once. Do not deserialize other topics' histories to fill a page.
  const folders = db.prepare("SELECT DISTINCT json_extract(data,'$.dir') AS dir FROM reviews");
  const scoped = db.prepare(`SELECT data FROM reviews WHERE (at, card) > (?, ?)
    AND json_extract(data,'$.dir') IN (SELECT value FROM json_each(?)) ORDER BY at, card LIMIT ?`);
  return {
    get(card: string): Review | undefined {
      const row = one.get(card);
      if (row) return JSON.parse(String(row.data));
    },
    put(row: Review) { put.run(JSON.stringify(row)); },
    same(repo: string, subject: string): Review[] {
      return matching.all(repo, subject).map((row) => JSON.parse(String(row.data)));
    },
    hasFix(row: Review) { return !!fixed.get(row.repo, row.commit, row.card, row.at); },
    *after(cursor?: Review, scope?: { visible(dir: string): boolean; limit: number }): Generator<Review> {
      const at = cursor?.at ?? -1, card = cursor?.card ?? '';
      const rows = scope ? scoped.iterate(at, card,
        JSON.stringify(folders.all().map(({ dir }) => String(dir)).filter(scope.visible)), scope.limit)
        : page.iterate(at, card);
      for (const row of rows) yield JSON.parse(String(row.data));
    },
  };
}

// The previous release may have been used again during a rollback. Never replace newer facts with its older copy.
function importHistory(db: DatabaseSync, file: string) {
  const stat = statSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  const stamp = [stat.ino, stat.mtimeMs, stat.size].join('/');
  if (db.prepare('SELECT stamp FROM imported WHERE id=1').get()?.stamp === stamp) return;
  const history = JSON.parse(readFileSync(file, 'utf8')) as {
    reviews: Omit<Review, 'updates'>[]; updates: ReviewMergedEvent[];
  };
  const ledger = reviewLedger(db);
  const receipts = Map.groupBy(history.updates, (update) => update.card);
  transaction(db, () => {
    for (const record of history.reviews) {
      const previous = ledger.get(record.card);
      const updates = receipts.get(record.card) ?? [];
      receipts.delete(record.card);
      if (!previous) { ledger.put({ ...record, updates }); continue; }
      const { decision, revoked, ...identity } = record;
      const { decision: prior, revoked: withdrawal, updates: seen, ...saved } = previous;
      const n = Math.min(updates.length, seen.length);
      if (!isDeepStrictEqual(identity, saved) || (decision && prior && !isDeepStrictEqual(decision, prior))
        || (revoked && withdrawal && !isDeepStrictEqual(revoked, withdrawal))
        || !isDeepStrictEqual(seen.slice(0, n), updates.slice(0, n))) {
        throw new Error('旧账与现行复核记录冲突，请核对 ' + record.card);
      }
      if ((decision && !prior) || (revoked && !withdrawal) || updates.length > seen.length) {
        ledger.put({ ...record, ...previous, updates: updates.length > seen.length ? updates : seen });
      }
    }
    if (receipts.size) throw new Error('旧账中有找不到复核卡的合入回执');
    db.prepare('INSERT OR REPLACE INTO imported VALUES(1, ?)').run(stamp);
  });
}
