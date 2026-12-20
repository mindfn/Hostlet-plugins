import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { RankedDoc } from 'hostlet/sdk';

export type ConsumptionEvent = {
  action: 'search' | 'get' | 'cite';
  actor: string;
  at: number;
  items: Record<string, number | null>; // document ID → cited note version, if any
  source?: string;
};
type Consumption = { search: number; get: number; cite: number };

// Store.begin replaces index.db. Keep only the append log alongside it, so rebuilding
// the corpus neither drops consumption history nor replays old messages as new usage.
export function attachConsumption(db: DatabaseSync, filename: string, writable: boolean) {
  db.prepare('ATTACH DATABASE ? AS usage').run(join(dirname(filename), 'consumption.db'));
  if (writable) db.exec(`
    PRAGMA usage.journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS usage.consumption (
      item TEXT NOT NULL, action TEXT NOT NULL, at INTEGER NOT NULL,
      source TEXT, version INTEGER, actor TEXT, UNIQUE(item, source)
    );
  `);
}

// A NULL source allows independent reads. A citation counts once per message,
// against the exact note revision that was live when the member posted it.
export function appendConsumption(db: DatabaseSync, { action, actor, items, at, source }: ConsumptionEvent) {
  db.prepare(`
    INSERT INTO usage.consumption(item,action,at,source,version,actor)
    SELECT j.key,?,?,?,j.value,?
    FROM json_each(?) j LEFT JOIN items m ON m.id=j.key
    WHERE ? IS NULL OR (m.family='corpus' AND m.state='active')
    ON CONFLICT(item,source) DO NOTHING
  `).run(action, at, source ?? null, actor, JSON.stringify(items), source ?? null);
}

export function consumption(db: DatabaseSync, id: string, version?: number) {
  const counts = db.prepare(`
    SELECT count(*) FILTER (WHERE action='search') AS search,
           count(*) FILTER (WHERE action='get') AS get,
           count(*) FILTER (WHERE action='cite') AS cite
    FROM usage.consumption WHERE item=?
  `).get(id) as Consumption;
  const citations = version === undefined ? [] : db.prepare(`
    SELECT source FROM usage.consumption
    WHERE item=? AND version=? AND action='cite' ORDER BY at DESC, rowid DESC
  `).all(id, version).map(row => String(row.source));
  return { ...counts, citations };
}

// Preserve the existing relevance order and protected slots. Only fetch usage
// for genuinely tied, movable documents. Search exposure never rewards itself.
export function breakTies(db: DatabaseSync, docs: RankedDoc[]) {
  for (let start = 0, end; start < docs.length; start = end) {
    end = start + 1;
    while (end < docs.length && docs[end]!.score === docs[start]!.score) end++;
    if (end === start + 1) continue;
    const slots: number[] = [];
    for (let i = start; i < end; i++) {
      if (!docs[i]!.tags.some(tag => tag === '宪法' || tag === '准则')) slots.push(i);
    }
    if (slots.length < 2) continue;
    const sorted = slots.map(i => ({ doc: docs[i]!, ...consumption(db, docs[i]!.id) }))
      .sort((a, b) => b.cite - a.cite || b.get - a.get);
    slots.forEach((slot, i) => { docs[slot] = sorted[i]!.doc; });
  }
}
