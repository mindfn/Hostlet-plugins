// Adapted from Clowder AI's VectorStore.ts and Hostlet memory-embed. See THIRD_PARTY_NOTICES.md.
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { MemoryDoc } from 'hostlet/sdk';

export type VectorBatchItem = { id: string; fingerprint: string; text: string };
export type VectorEntry = { id: string; fingerprint: string; vector: Float32Array };
export type VectorHit = { id: string; score: number };
export type VectorRecall = { main: VectorHit[]; notes: VectorHit[] };
export type VectorScope = { sql: string; args: SQLInputValue[] };

export const MIN_SIMILARITY = 0.35;

export function normalizeVector(values: ArrayLike<number>): Float32Array {
  const out = new Float32Array(values.length);
  let squared = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i]!;
    out[i] = v;
    squared += v * v;
  }
  const norm = Math.sqrt(squared);
  if (norm > 0) {
    const inv = 1 / norm;
    for (let i = 0; i < out.length; i++) out[i] = out[i]! * inv;
  }
  return out;
}

export function pendingVectors(db: DatabaseSync, model: string, limit: number): VectorBatchItem[] {
  const rows = db.prepare(`
    SELECT m.id, m.fingerprint, m.doc
    FROM items m
    LEFT JOIN item_vectors v ON v.item = m.id AND v.model = ?
    WHERE m.family = 'corpus' AND m.state = 'active' AND v.item IS NULL
    ORDER BY m.created_at DESC, m.id
    LIMIT ?
  `).all(model, limit) as { id: string; fingerprint: string; doc: string }[];
  return rows.map(({ id, fingerprint, doc }) => ({
    id,
    fingerprint,
    text: (JSON.parse(doc) as MemoryDoc).text.slice(0, 2000),
  }));
}

export function saveVectors(db: DatabaseSync, model: string, entries: VectorEntry[]): number {
  if (!entries.length) return 0;
  const upsert = db.prepare(`
    INSERT INTO item_vectors (item, model, fingerprint, dim, vector)
    SELECT id, ?, fingerprint, ?, ? FROM items
    WHERE id = ? AND fingerprint = ? AND family = 'corpus' AND state = 'active'
    ON CONFLICT(item) DO UPDATE SET
      model = excluded.model, fingerprint = excluded.fingerprint,
      dim = excluded.dim, vector = excluded.vector
  `);
  let saved = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const entry of entries) {
      const normalized = normalizeVector(entry.vector);
      const bytes = new Uint8Array(normalized.buffer, normalized.byteOffset, normalized.byteLength);
      const res = upsert.run(model, normalized.length, bytes, entry.id, entry.fingerprint);
      if (res.changes > 0) saved++;
    }
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
  return saved;
}

export function countVectors(db: DatabaseSync, model: string): number {
  const row = db.prepare(`
    SELECT count(*) AS n FROM item_vectors v
    JOIN items m ON m.id = v.item
    WHERE v.model = ? AND m.family = 'corpus' AND m.state = 'active'
  `).get(model) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

/** Read-only streaming cosine NN search over unit-normalized Float32Array vectors. */
export function searchVectors(
  db: DatabaseSync,
  model: string,
  queryVector: Float32Array,
  scope: VectorScope,
  k: number,
  minSimilarity = MIN_SIMILARITY,
): VectorHit[] {
  return searchVectorsWithNotes(db, model, queryVector, scope, k, false, minSimilarity).main;
}

type TopK = { items: VectorHit[]; minIdx: number; minScore: number };

function pushTopK(bucket: TopK, hit: VectorHit, k: number) {
  const { items } = bucket;
  if (items.length < k) {
    items.push(hit);
    if (hit.score < bucket.minScore) {
      bucket.minScore = hit.score;
      bucket.minIdx = items.length - 1;
    }
    return;
  }
  if (hit.score <= bucket.minScore) return;
  items[bucket.minIdx] = hit;
  let minIdx = 0;
  let minScore = items[0]!.score;
  for (let i = 1; i < items.length; i++) {
    if (items[i]!.score < minScore) {
      minScore = items[i]!.score;
      minIdx = i;
    }
  }
  bucket.minIdx = minIdx;
  bucket.minScore = minScore;
}

/** Single-pass streaming cosine NN search, optionally also tracking top-K active notes separately. */
export function searchVectorsWithNotes(
  db: DatabaseSync,
  model: string,
  queryVector: Float32Array,
  scope: VectorScope,
  k: number,
  separateNotes: boolean,
  minSimilarity = MIN_SIMILARITY,
): VectorRecall {
  if (k <= 0 || queryVector.length === 0) return { main: [], notes: [] };
  const q = normalizeVector(queryVector);
  const dim = q.length;
  const main: TopK = { items: [], minIdx: -1, minScore: Infinity };
  const notes: TopK = { items: [], minIdx: -1, minScore: Infinity };

  const stmt = db.prepare(
    `SELECT m.id, m.kind, m.state, v.vector FROM item_vectors v JOIN items m ON m.id = v.item WHERE v.model = ? AND v.dim = ?${scope.sql}`,
  );
  for (const row of stmt.iterate(model, dim, ...scope.args) as Iterable<{ id: string; kind: string; state: string; vector: Uint8Array }>) {
    const raw = row.vector;
    if (raw.byteLength !== dim * 4) continue;
    const vec = new Float32Array(raw.buffer, raw.byteOffset, dim);
    let dot = 0;
    for (let i = 0; i < dim; i++) dot += vec[i]! * q[i]!;
    if (dot < minSimilarity) continue;
    const hit = { id: row.id, score: dot };
    pushTopK(main, hit, k);
    if (separateNotes && row.kind === 'note' && row.state === 'active') {
      pushTopK(notes, hit, k);
    }
  }
  const sortHits = (list: VectorHit[]) => list.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return {
    main: sortHits(main.items),
    notes: separateNotes ? sortHits(notes.items) : [],
  };
}
