// Adapted from Clowder AI's SqliteEvidenceStore.ts, retrieval-fts.ts, and mmr.ts.
// See THIRD_PARTY_NOTICES.md.
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { MemoryDoc, MemorySearchFilters, MemorySearchResult, RankedDoc } from 'hostlet/sdk';
import type { Catalog } from './catalog.ts';
import { words } from './model.ts';
import type { Family } from './model.ts';
import { searchVectors } from './vector-store.ts';

export type IndexRow = { id: string; family: Family; doc: string; createdAt: number };
type MatchRow = IndexRow & { body?: string; heading?: string; line?: number; endLine?: number; rank?: number };
type Candidate = MatchRow & { score: number; focus?: string[]; exact?: boolean };

export type SearchVectorQuery = { model: string; vector: Float32Array };

const quote = (term: string) => '"' + term.replace(/"/g, '""') + '"';
const list = (values: string[]) => JSON.stringify(values);
const ORDER = 'm.created_at DESC, m.id';
const MAX_SEEDS = 16;

// Clowder RRF & CJK NN weighting constants (F102 KD-44 / F200 DF-8)
export const RRF_K = 60;
export const CJK_NN_WEIGHT = 1.5;
const MMR_LAMBDA = 0.7;
const RECENCY_HALF_LIFE_DAYS = 30;
const RECENCY_GAMMA = 0.002;
const DAY_MS = 86_400_000;

export function hasCJKCharacters(text: string): boolean {
  return /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(text);
}

// Clowder F200 HW-6: FTS Progressive Relaxation (AND-all -> Strong-AND + Weak-OR -> OR-all).
function isStrongToken(token: string): boolean {
  if (/^(?:F|ADR|LL|KD|TD|AC|HW)-?\d+[a-zA-Z]?$/i.test(token)) return true;
  if (/^(?:top|msg|plan|note|atlas_event|atlas_profile)_[\w-]+$/i.test(token)) return true;
  if (/^Phase[A-Z]$/i.test(token)) return true;
  if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(token)) return true;
  return token.length >= 4;
}

export function buildProgressiveFtsQueries(tokens: string[]): string[] {
  const unique = [...new Set(tokens)];
  if (!unique.length) return [];
  if (unique.length === 1) return [quote(unique[0]!)];

  const escaped = unique.map(quote);
  const queries: string[] = [];
  // Level 1: AND-all (strictest)
  queries.push(escaped.join(' '));
  // Level 2: Strong-AND + Weak-OR
  if (unique.length > 3) {
    const strong: string[] = [];
    const weak: string[] = [];
    for (let i = 0; i < unique.length; i++) {
      if (isStrongToken(unique[i]!)) strong.push(escaped[i]!);
      else weak.push(escaped[i]!);
    }
    if (strong.length > 0 && weak.length > 0) {
      const strongPart = strong.join(' AND ');
      const weakPart = weak.length === 1 ? weak[0]! : `(${weak.join(' OR ')})`;
      queries.push(`${strongPart} AND ${weakPart}`);
    }
  }
  // Level 3: OR-all (loosest fallback)
  queries.push(escaped.join(' OR '));
  return queries;
}

function filters(opts: MemorySearchFilters) {
  const where: string[] = [];
  const args: SQLInputValue[] = [];
  if (!opts.includeRetired) where.push("m.state = 'active'");
  if (opts.topicIds) { where.push('m.topic_id IN (SELECT value FROM json_each(?))'); args.push(list(opts.topicIds)); }
  if (opts.kinds) { where.push('m.kind IN (SELECT value FROM json_each(?))'); args.push(list(opts.kinds)); }
  if (opts.since !== undefined) { where.push('m.created_at >= ?'); args.push(opts.since); }
  if (opts.until !== undefined) { where.push('m.created_at <= ?'); args.push(opts.until); }
  return { sql: where.map((test) => ' AND ' + test).join(''), args };
}

function excerpt(text: string, tokens: string[]) {
  if (text.length <= 300) return text;
  const at = tokens.map((word) => text.toLowerCase().indexOf(word.toLowerCase())).find((position) => position >= 0) ?? 0;
  const start = Math.max(0, at - 55);
  return (start ? '…' : '') + text.slice(start);
}

function hit(row: Candidate, tokens: string[]): RankedDoc {
  const doc = JSON.parse(row.doc) as MemoryDoc;
  const text = row.body ?? doc.text;
  return { ...doc, score: row.score, match: {
    text: excerpt(text, row.focus ?? tokens),
    ...(row.family === 'corpus' && doc.kind === 'file' && row.line !== undefined
      ? { heading: row.heading || undefined, line: row.line, endLine: row.endLine } : {}),
  } };
}

// Clowder F200 Phase C: Maximal Marginal Relevance dedup (lambda=0.7, triggers at >= 3 * limit).
// Uses tokenized candidate sets directly without extra DB vocabulary scans.
export function applyMMR(ranked: RankedDoc[], limit: number, lambda = MMR_LAMBDA): RankedDoc[] {
  if (ranked.length < 3 * limit || limit <= 1) return ranked.slice(0, limit);
  const pool = ranked.slice(0, Math.min(ranked.length, Math.max(40, limit * 4)));
  const tokenSets = pool.map((doc) => new Set(words((doc.match?.text ?? doc.text).slice(0, 1500))));
  const maxScore = Math.max(...pool.map((d) => d.score ?? 1), 1e-9);
  const rel = pool.map((d) => (d.score ?? 0) / maxScore);

  const jaccard = (a: Set<string>, b: Set<string>) => {
    if (!a.size && !b.size) return 0;
    let inter = 0;
    const [small, large] = a.size <= b.size ? [a, b] : [b, a];
    for (const token of small) if (large.has(token)) inter++;
    const union = a.size + b.size - inter;
    return union ? inter / union : 0;
  };

  const selected: number[] = [];
  const chosen = new Uint8Array(pool.length);
  while (selected.length < Math.min(limit, pool.length)) {
    let bestIdx = -1;
    let bestScore = -Infinity;
    for (let i = 0; i < pool.length; i++) {
      if (chosen[i]) continue;
      let maxSim = 0;
      for (const s of selected) {
        const sim = jaccard(tokenSets[i]!, tokenSets[s]!);
        if (sim > maxSim) maxSim = sim;
      }
      const mmr = lambda * rel[i]! - (1 - lambda) * maxSim;
      if (mmr > bestScore) { bestScore = mmr; bestIdx = i; }
    }
    if (bestIdx < 0) break;
    chosen[bestIdx] = 1;
    selected.push(bestIdx);
  }
  return selected.map((i) => pool[i]!);
}

// Clowder operations/search.#resolveEntityHits and SqliteEvidenceStore.hydrateEntityMentionDocs:
// limit filtered anchors before hydrating full evidence. The view only exposes published heads.
function hydrateEntityMentionDocs(db: DatabaseSync, ids: string[], scope: ReturnType<typeof filters>) {
  if (!ids.length) return [];
  const find = db.prepare(`WITH bindings AS (
      SELECT source AS item,NULL AS passage,'about' AS kind FROM relations WHERE target=? AND kind='about' AND visible=1
      UNION ALL
      SELECT item,passage,'mentions' FROM entity_mentions WHERE entity=? AND first_hit=1
    ) SELECT b.item,b.passage,b.kind FROM bindings b JOIN items m ON m.id=b.item WHERE 1` +
    scope.sql + ' ORDER BY b.kind, ' + ORDER + ' LIMIT 32');
  const read = db.prepare(`SELECT m.id,m.family,m.doc,m.created_at AS createdAt,
      p.body,p.heading,p.start_line AS line,p.end_line AS endLine
    FROM items m LEFT JOIN passages p ON p.item=m.id AND p.id=? WHERE m.id=?`);
  const results: (MatchRow & { entityId: string; kind: string })[] = [];
  for (const id of ids) {
    for (const binding of find.all(id, id, ...scope.args)) {
      const row = read.get(binding.passage ?? null, String(binding.item)) as MatchRow | undefined;
      if (row) results.push({ ...row, entityId: id, kind: String(binding.kind) });
    }
  }
  return results;
}

function lexicalSearch(
  db: DatabaseSync,
  queryTokens: string[],
  scope: ReturnType<typeof filters>,
  poolLimit: number,
): MatchRow[] {
  const ftsQueries = buildProgressiveFtsQueries(queryTokens);
  if (!ftsQueries.length) return [];
  const statement = db.prepare(
    `SELECT m.id, m.family, m.doc, m.created_at AS createdAt,
      p.body, p.heading, p.start_line AS line, p.end_line AS endLine,
      bm25(words, 3.0, 2.0, 1.5, 1.0) AS rank
    FROM words JOIN passages p ON p.id = words.rowid JOIN items m ON m.id = p.item
    WHERE words MATCH ?` + scope.sql + ' ORDER BY rank, ' + ORDER + ', p.start_line LIMIT ?',
  );
  for (const ftsQuery of ftsQueries) {
    const seen = new Set<string>();
    const rows: MatchRow[] = [];
    for (const value of statement.iterate(ftsQuery, ...scope.args, poolLimit * 3) as Iterable<MatchRow>) {
      if (seen.has(value.id)) continue;
      seen.add(value.id);
      rows.push(value);
      if (rows.length >= poolLimit) break;
    }
    if (rows.length) return rows;
  }
  return [];
}

function recencyBonus(row: IndexRow, now: number): number {
  // Timeless cognitive facts, notes, and files never decay (T = infinity).
  if (row.family !== 'corpus') return 0;
  const doc = JSON.parse(row.doc) as MemoryDoc;
  if (doc.kind !== 'message') return 0;
  const ageDays = Math.max(0, (now - row.createdAt) / DAY_MS);
  const decay = RECENCY_HALF_LIFE_DAYS / (RECENCY_HALF_LIFE_DAYS + ageDays);
  return RECENCY_GAMMA * (decay - 0.5);
}

export function search(
  db: DatabaseSync,
  catalog: Catalog,
  query: string,
  opts: MemorySearchFilters,
  vectorQuery?: SearchVectorQuery,
): MemorySearchResult<RankedDoc> {
  const scope = filters(opts);
  const requestedMode = opts.mode ?? 'atlas';
  // Degrade semantic mode cleanly to lexical if embedding model is unavailable.
  const mode = requestedMode === 'semantic' && !vectorQuery ? 'lexical' : requestedMode;
  const queryTokens = words(query).slice(0, 16);
  const cols = 'm.id, m.family, m.doc, m.created_at AS createdAt';
  const poolSize = Math.min(Math.max(opts.limit * 4, 20), 100);

  if (/^atlas_(?:event|profile)_[\w-]+$/.test(query)) {
    const rows = db.prepare('SELECT ' + cols + ' FROM items m WHERE m.id = ?' + scope.sql + ' ORDER BY ' + ORDER)
      .all(query, ...scope.args) as IndexRow[];
    return { by: 'exact', total: rows.length, hits: rows.slice(0, opts.limit).map((row) => hit({ ...row, score: 1 }, queryTokens)) };
  }

  // Layer 13: pure semantic NN ordering (Clowder mode=semantic)
  if (mode === 'semantic' && vectorQuery) {
    const nnHits = searchVectors(db, vectorQuery.model, vectorQuery.vector, scope, poolSize);
    const read = db.prepare('SELECT ' + cols + ' FROM items m WHERE m.id = ?');
    const hits: RankedDoc[] = [];
    for (const item of nnHits.slice(0, opts.limit)) {
      const row = read.get(item.id) as IndexRow | undefined;
      if (row) hits.push(hit({ ...row, score: item.score }, queryTokens));
    }
    return { by: 'semantic', total: nnHits.length, hits };
  }

  const candidates = new Map<string, Candidate>();
  const addScore = (row: MatchRow, delta: number, focus?: string[]) => {
    const current = candidates.get(row.id);
    if (!current) {
      candidates.set(row.id, { ...row, score: delta, focus });
    } else {
      current.score += delta;
      if (current.body === undefined && row.body !== undefined) {
        current.body = row.body;
        current.heading = row.heading;
        current.line = row.line;
        current.endLine = row.endLine;
      }
      if (!current.focus && focus) current.focus = focus;
    }
  };
  const setMaxScore = (row: MatchRow, score: number, focus?: string[]) => {
    const current = candidates.get(row.id);
    if (!current || current.score < score) {
      candidates.set(row.id, {
        ...row,
        score,
        focus: focus ?? current?.focus,
        ...(current?.body !== undefined ? { body: current.body, heading: current.heading, line: current.line, endLine: current.endLine } : {}),
      });
    }
  };

  // Leg 1: BM25 (FTS5 + Progressive Relaxation)
  const bm25Rows = queryTokens.length && mode !== 'entity'
    ? lexicalSearch(db, queryTokens, scope, mode === 'atlas' ? poolSize : Math.max(poolSize, opts.limit))
    : [];

  if (mode === 'atlas') {
    const useRrf = true;
    const nnWeight = hasCJKCharacters(query) ? CJK_NN_WEIGHT : 1.0;

    // BM25 RRF contribution
    for (const [rank, row] of bm25Rows.entries()) {
      addScore(row, 1.0 / (RRF_K + rank));
    }

    // Leg 2: Vector NN RRF contribution (when model is running)
    const nnHits = vectorQuery ? searchVectors(db, vectorQuery.model, vectorQuery.vector, scope, poolSize) : [];
    if (nnHits.length) {
      const read = db.prepare('SELECT ' + cols + ' FROM items m WHERE m.id = ?');
      for (const [rank, item] of nnHits.entries()) {
        const row = read.get(item.id) as IndexRow | undefined;
        if (row) addScore(row, nnWeight / (RRF_K + rank));
      }
    }

    // Leg 3: Entity / Alias resolution (hydrateEntityMentionDocs)
    const resolved = catalog.resolve(query);
    const entityIds = [...new Set([...(resolved ? [resolved.id] : []), ...catalog.matches(words(query, false))])].slice(0, MAX_SEEDS);
    const entityRows = hydrateEntityMentionDocs(db, entityIds, scope);
    let aboutRank = 0;
    let mentionRank = 0;
    for (const row of entityRows) {
      const focus = words(catalog.get(row.entityId)!.name);
      if (row.kind === 'about') {
        // Curated cognitive facts (profiles/events) for matched entities surface strongly
        addScore(row, 1.35 / (RRF_K + aboutRank++), focus);
      } else {
        addScore(row, 0.9 / (RRF_K + mentionRank++), focus);
      }
    }

    // Leg 4: 1-hop Graph expansion from top lexical + NN seeds
    const seedIds = [...new Set([
      ...bm25Rows.slice(0, MAX_SEEDS).map((r) => r.id),
      ...nnHits.slice(0, MAX_SEEDS).map((r) => r.id),
    ])].slice(0, MAX_SEEDS);
    if (seedIds.length && useRrf) {
      const related = db.prepare('SELECT ' + cols + `
        FROM (SELECT target AS node FROM edges WHERE source=? UNION SELECT source AS node FROM edges WHERE target=?) near
        JOIN items m ON m.id = near.node WHERE 1` + scope.sql + ' ORDER BY ' + ORDER + ' LIMIT 8');
      for (const [seedRank, seedId] of seedIds.entries()) {
        for (const row of related.all(seedId, seedId, ...scope.args) as IndexRow[]) {
          addScore(row, 0.55 / (RRF_K + seedRank));
        }
      }
    }

    // Gentle recency adjustment on ephemeral messages only
    const now = Date.now();
    for (const candidate of candidates.values()) {
      candidate.score += recencyBonus(candidate, now);
    }
  } else {
    // lexical / entity / timeline modes
    let best = 0;
    for (const row of bm25Rows) {
      best ||= -row.rank!;
      setMaxScore(row, 0.9 * (-row.rank! / best));
    }
    if (mode !== 'lexical') {
      const resolved = catalog.resolve(query);
      const entityIds = [...new Set([...(resolved ? [resolved.id] : []), ...catalog.matches(words(query, false))])].slice(0, MAX_SEEDS);
      for (const row of hydrateEntityMentionDocs(db, entityIds, scope)) {
        const focus = words(catalog.get(row.entityId)!.name);
        setMaxScore(row, row.kind === 'about' ? 1 : 0.78, focus);
      }
      if (mode === 'timeline' && query === '*') {
        for (const row of db.prepare('SELECT ' + cols + " FROM items m WHERE m.family IS NOT 'profile'" + scope.sql + ' ORDER BY ' + ORDER)
          .all(...scope.args) as IndexRow[]) setMaxScore(row, 1);
      }
    }
  }

  const eventSources = new Set([...candidates.values()].filter(({ family }) => family === 'event').map(({ doc }) => (JSON.parse(doc) as MemoryDoc).id));
  const order = [...candidates.values()].filter((row) => mode !== 'timeline' || (
    row.family !== 'profile' && (row.family === 'event' || !eventSources.has(row.id))
  )).sort((a, b) =>
    mode === 'timeline'
      ? b.createdAt - a.createdAt || Number(b.family === 'event') - Number(a.family === 'event') || a.id.localeCompare(b.id)
      : b.score - a.score || b.createdAt - a.createdAt || a.id.localeCompare(b.id));

  const anchored = new Map<string, RankedDoc>();
  for (const row of order) {
    const doc = hit(row, queryTokens);
    const previous = anchored.get(doc.id);
    if (!previous) anchored.set(doc.id, doc);
    else if (row.family !== 'corpus' && mode !== 'timeline' && previous.match?.text && previous.match.text.length < 220) {
      previous.match.text += '\n' + doc.match!.text;
    }
  }
  const ranked = [...anchored.values()];
  return {
    by: mode,
    total: ranked.length,
    hits: mode === 'atlas' ? applyMMR(ranked, opts.limit) : ranked.slice(0, opts.limit),
  };
}
