// Adapted from Clowder AI's SqliteEvidenceStore.ts, KnowledgeResolver.ts, retrieval-fts.ts,
// consumption-prior.ts (KIND_HALF_LIVES), and mmr.ts. See THIRD_PARTY_NOTICES.md.
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { MemoryDoc, MemorySearchFilters, MemorySearchResult, RankedDoc } from 'hostlet/sdk';
import type { Catalog } from './catalog.ts';
import { words } from './model.ts';
import { breakTies } from './consumption.ts';
import type { Family } from './model.ts';
import { searchVectorsWithNotes } from './vector-store.ts';

export type IndexRow = { id: string; family: Family; kind?: string; doc: string; createdAt: number };
type MatchRow = IndexRow & { body?: string; heading?: string; line?: number; endLine?: number; rank?: number };
type Candidate = MatchRow & { score: number; focus?: string[] };

export type SearchVectorQuery = { model: string; vector: Float32Array };

const quote = (term: string) => '"' + term.replace(/"/g, '""') + '"';
const list = (values: string[]) => JSON.stringify(values);
const ORDER = 'm.created_at DESC, m.id';
const MAX_SEEDS = 16;

// Clowder RRF & CJK NN weighting constants (F102 KD-44 / F200 DF-8)
export const RRF_K = 60;
export const CJK_NN_WEIGHT = 1.5;
const MMR_LAMBDA = 0.7;
const DAY_MS = 86_400_000;
const NOTE_MIN_REL_COVERAGE = 0.6;
const NOTE_NN_MIN_REL_SIM = 0.85;

// Clowder consumption-prior.ts KIND_HALF_LIVES:
// chat messages decay with T=14d (thread), notes & Atlas facts never decay (null), others T=45d.
export const KIND_HALF_LIVES: Record<string, number | null> = {
  message: 14,
  note: null,
  file: 45,
  page: 45,
  topic: 45,
};
export const DEFAULT_HALF_LIFE_DAYS = 45;

export function recencyFactor(family: Family, kind: string | undefined, createdAt: number, now = Date.now()): number {
  if (family !== 'corpus') return 1.0;
  const halfLife = kind && Object.hasOwn(KIND_HALF_LIVES, kind) ? KIND_HALF_LIVES[kind]! : DEFAULT_HALF_LIFE_DAYS;
  if (halfLife === null) return 1.0;
  const ageDays = Math.max(0, (now - createdAt) / DAY_MS);
  return halfLife / (halfLife + ageDays);
}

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

function shouldRecallNotesSeparately(kinds?: string[]): boolean {
  if (!kinds || !kinds.length) return true;
  return kinds.includes('note') && kinds.some((kind) => kind !== 'note');
}

function filters(opts: MemorySearchFilters) {
  const where: string[] = [];
  const args: SQLInputValue[] = [];
  if (!opts.includeRetired) where.push("m.state = 'active'");
  if (opts.authorId !== undefined) {
    where.push("json_extract(m.doc, '$.meta.authorId') = ?");
    args.push(opts.authorId);
  }
  if (opts.topicIds) { where.push('m.topic_id IN (SELECT value FROM json_each(?))'); args.push(list(opts.topicIds)); }
  if (opts.kinds) { where.push('m.kind IN (SELECT value FROM json_each(?))'); args.push(list(opts.kinds)); }
  if (opts.since !== undefined) { where.push('m.created_at >= ?'); args.push(opts.since); }
  if (opts.until !== undefined) { where.push('m.created_at <= ?'); args.push(opts.until); }
  return { sql: where.map((test) => ' AND ' + test).join(''), args };
}

function docTokenSet(doc: MemoryDoc): Set<string> {
  const raw = [doc.title, doc.text, ...doc.topicPath, ...doc.tags, doc.who].join(' ');
  const tokens = new Set<string>();
  for (const token of words(raw)) {
    tokens.add(token);
    if (/[._/-]/.test(token)) {
      for (const part of token.split(/[._/-]+/)) {
        if (part) tokens.add(part);
      }
    }
  }
  return tokens;
}

export function queryTokenMatchCount(doc: MemoryDoc, uniqueQueryTokens: string[]): number {
  if (!uniqueQueryTokens.length) return 0;
  const tokens = docTokenSet(doc);
  let matched = 0;
  for (const token of uniqueQueryTokens) {
    if (tokens.has(token)) matched++;
  }
  return matched;
}

function excerpt(text: string, tokens: string[], budget = 300) {
  if (text.length <= budget) return text;
  const at = tokens.map((word) => text.toLowerCase().indexOf(word.toLowerCase())).find((position) => position >= 0) ?? 0;
  let start = Math.max(0, at - 55);
  if (/[\uDC00-\uDFFF]/.test(text.charAt(start))) start--;
  return (start ? '…' : '') + text.slice(start);
}

function hit(row: Candidate, tokens: string[], parsedDocs: Map<string, MemoryDoc>): RankedDoc {
  let doc = parsedDocs.get(row.id);
  if (!doc) {
    doc = JSON.parse(row.doc) as MemoryDoc;
    parsedDocs.set(row.id, doc);
  }
  const text = row.body ?? doc.text;
  return { ...doc, score: row.score, match: {
    text: excerpt(text, row.focus ?? tokens),
    ...(row.family === 'corpus' && doc.kind === 'file' && row.line !== undefined
      ? { heading: row.heading || undefined, line: row.line, endLine: row.endLine } : {}),
  } };
}

// Clowder F200 Phase C: Maximal Marginal Relevance dedup (lambda=0.7, triggers at >= 3 * limit).
// Uses tokenized candidate sets directly without extra DB vocabulary scans.
const shouldDiversify = (size: number, limit: number) => limit > 1 && size >= 3 * limit;
export function applyMMR(ranked: RankedDoc[], limit: number, lambda = MMR_LAMBDA): RankedDoc[] {
  if (!shouldDiversify(ranked.length, limit)) return ranked.slice(0, limit);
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
// When searching across kinds, active notes are also hydrated separately so high-volume chat
// mentions cannot push relevant notes past the per-entity LIMIT 32 window.
function hydrateEntityMentionDocs(
  db: DatabaseSync,
  ids: string[],
  scope: ReturnType<typeof filters>,
  separateNotes = false,
) {
  type EntityHit = MatchRow & { entityId: string; kindTag: string };
  if (!ids.length) return { main: [] as EntityHit[], notes: [] as EntityHit[] };
  const find = db.prepare(`WITH bindings AS (
      SELECT source AS item,NULL AS passage,'about' AS kind FROM relations WHERE target=? AND kind='about' AND visible=1
      UNION ALL
      SELECT item,passage,'mentions' FROM entity_mentions WHERE entity=? AND first_hit=1
    ) SELECT b.item,b.passage,b.kind FROM bindings b JOIN items m ON m.id=b.item WHERE 1` +
    scope.sql + ' ORDER BY b.kind, ' + ORDER + ' LIMIT 32');
  const findNotes = separateNotes ? db.prepare(
    `SELECT em.item, em.passage, 'mentions' AS kind
     FROM entity_mentions em JOIN items m ON m.id = em.item
     WHERE em.entity = ? AND em.first_hit = 1 AND m.family = 'corpus' AND m.kind = 'note' AND m.state = 'active'` +
    scope.sql + ' ORDER BY ' + ORDER + ' LIMIT 32',
  ) : undefined;
  const read = db.prepare(`SELECT m.id,m.family,m.kind,m.doc,m.created_at AS createdAt,
      p.body,p.heading,p.start_line AS line,p.end_line AS endLine
    FROM items m LEFT JOIN passages p ON p.item=m.id AND p.id=? WHERE m.id=?`);
  const main: EntityHit[] = [];
  const notes: EntityHit[] = [];
  for (const id of ids) {
    for (const binding of find.all(id, id, ...scope.args)) {
      const row = read.get(binding.passage ?? null, String(binding.item)) as MatchRow | undefined;
      if (row) main.push({ ...row, entityId: id, kindTag: String(binding.kind) });
    }
    if (findNotes) {
      for (const binding of findNotes.all(id, ...scope.args)) {
        const row = read.get(binding.passage ?? null, String(binding.item)) as MatchRow | undefined;
        if (row) notes.push({ ...row, entityId: id, kindTag: String(binding.kind) });
      }
    }
  }
  return { main, notes };
}

function lexicalSearch(
  db: DatabaseSync,
  queryTokens: string[],
  scope: ReturnType<typeof filters>,
  poolLimit: number,
  extraWhere = '',
): MatchRow[] {
  const ftsQueries = buildProgressiveFtsQueries(queryTokens);
  if (!ftsQueries.length) return [];
  const statement = db.prepare(
    `SELECT m.id, m.family, m.kind, m.doc, m.created_at AS createdAt,
      p.body, p.heading, p.start_line AS line, p.end_line AS endLine,
      bm25(words, 3.0, 2.0, 1.5, 1.0) AS rank
    FROM words JOIN passages p ON p.id = words.rowid JOIN items m ON m.id = p.item
    WHERE words MATCH ?` + scope.sql + extraWhere + ' ORDER BY rank, ' + ORDER + ', p.start_line LIMIT ?',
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

// Active-note separate recall + coverage-gated RRF fusion:
// Active notes relax independently so high-volume messages or files matching all terms never
// prevent relevant notes from entering the candidate pool, while low-coverage notes (e.g. matching
// only 1 anchor token in a multi-term query) are filtered out rather than unconditionally boosted.
function recallLexicalWithActiveNotes(
  db: DatabaseSync,
  queryTokens: string[],
  uniqueTokens: string[],
  scope: ReturnType<typeof filters>,
  poolLimit: number,
  separateNotes: boolean,
  parseDoc: (row: IndexRow) => MemoryDoc,
) {
  const mainRows = lexicalSearch(db, queryTokens, scope, poolLimit);
  const noteRows = separateNotes
    ? lexicalSearch(db, queryTokens, scope, poolLimit, " AND m.family = 'corpus' AND m.kind = 'note' AND m.state = 'active'")
    : [];

  const mainTopMatched = mainRows.length
    ? Math.max(...mainRows.slice(0, 5).map((row) => queryTokenMatchCount(parseDoc(row), uniqueTokens)))
    : 0;

  const qualifiedNotes: { row: MatchRow; score: number }[] = [];
  for (const [noteRank, row] of noteRows.entries()) {
    const matched = queryTokenMatchCount(parseDoc(row), uniqueTokens);
    if (mainTopMatched > 0 && uniqueTokens.length > 1) {
      const rel = matched / mainTopMatched;
      if (matched < mainTopMatched && (matched < 2 || rel < NOTE_MIN_REL_COVERAGE)) continue;
    }
    const missing = Math.max(0, mainTopMatched - matched);
    qualifiedNotes.push({ row, score: 1.0 / (RRF_K + noteRank + missing) });
  }
  return { mainRows, qualifiedNotes, mainTopMatched };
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
  const uniqueTokens = [...new Set(queryTokens)];
  const cols = 'm.id, m.family, m.kind, m.doc, m.created_at AS createdAt';
  const poolSize = Math.min(Math.max(opts.limit * 4, 20), 100);
  const separateNotes = shouldRecallNotesSeparately(opts.kinds);
  const now = Date.now();
  const parsedDocs = new Map<string, MemoryDoc>();
  const parseDoc = (row: IndexRow): MemoryDoc => {
    let doc = parsedDocs.get(row.id);
    if (!doc) {
      doc = JSON.parse(row.doc) as MemoryDoc;
      parsedDocs.set(row.id, doc);
    }
    return doc;
  };

  if (/^atlas_(?:event|profile)_[\w-]+$/.test(query)) {
    const rows = db.prepare('SELECT ' + cols + ' FROM items m WHERE m.id = ?' + scope.sql + ' ORDER BY ' + ORDER)
      .all(query, ...scope.args) as IndexRow[];
    return { by: 'exact', total: rows.length, hits: rows.slice(0, opts.limit).map((row) => hit({ ...row, score: 1 }, queryTokens, parsedDocs)) };
  }

  // Layer 13: semantic NN ordering (main pool + active-note pool, ranked by true similarity * recency)
  if (mode === 'semantic' && vectorQuery) {
    const nn = searchVectorsWithNotes(db, vectorQuery.model, vectorQuery.vector, scope, poolSize, separateNotes);
    const read = db.prepare('SELECT ' + cols + ' FROM items m WHERE m.id = ?');
    const seen = new Map<string, Candidate>();
    for (const item of [...nn.main, ...nn.notes]) {
      if (seen.has(item.id)) continue;
      const row = read.get(item.id) as IndexRow | undefined;
      if (!row) continue;
      const score = item.score * recencyFactor(row.family, row.kind, row.createdAt, now);
      seen.set(item.id, { ...row, score });
    }
    const ordered = [...seen.values()].sort((a, b) => b.score - a.score || b.createdAt - a.createdAt || a.id.localeCompare(b.id));
    return {
      by: 'semantic',
      total: ordered.length,
      hits: ordered.slice(0, opts.limit).map((row) => hit(row, queryTokens, parsedDocs)),
    };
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

  // Leg 1: BM25 (FTS5 + Progressive Relaxation + coverage-gated active-note recall)
  const bm25Limit = mode === 'atlas' ? poolSize : Math.max(poolSize, opts.limit);
  const { mainRows, qualifiedNotes, mainTopMatched } = queryTokens.length && mode !== 'entity'
    ? recallLexicalWithActiveNotes(db, queryTokens, uniqueTokens, scope, bm25Limit, separateNotes, parseDoc)
    : { mainRows: [] as MatchRow[], qualifiedNotes: [] as { row: MatchRow; score: number }[], mainTopMatched: 0 };

  // Merge main BM25 and qualified active notes using max per doc (never double-counting notes already in main).
  const bm25Rrf = new Map<string, { row: MatchRow; score: number }>();
  for (const [rank, row] of mainRows.entries()) {
    bm25Rrf.set(row.id, { row, score: 1.0 / (RRF_K + rank) });
  }
  let noteLegChangedPool = false;
  for (const { row, score } of qualifiedNotes) {
    const existing = bm25Rrf.get(row.id);
    if (!existing || score > existing.score) {
      bm25Rrf.set(row.id, { row: existing?.row ?? row, score });
      noteLegChangedPool = true;
    }
  }

  if (mode === 'atlas') {
    const nnWeight = hasCJKCharacters(query) ? CJK_NN_WEIGHT : 1.0;

    // BM25 RRF contributions (main + coverage-qualified active notes)
    for (const { row, score } of bm25Rrf.values()) {
      addScore(row, score);
    }

    // Leg 2: Vector NN RRF contributions (main + similarity-qualified active notes, no double-counting)
    const nn = vectorQuery
      ? searchVectorsWithNotes(db, vectorQuery.model, vectorQuery.vector, scope, poolSize, separateNotes)
      : { main: [], notes: [] };
    if (nn.main.length || nn.notes.length) {
      const read = db.prepare('SELECT ' + cols + ' FROM items m WHERE m.id = ?');
      const nnRrf = new Map<string, number>();
      const mainTopSim = nn.main[0]?.score ?? 0;
      for (const [rank, item] of nn.main.entries()) {
        nnRrf.set(item.id, nnWeight / (RRF_K + rank));
      }
      for (const [rank, item] of nn.notes.entries()) {
        if (mainTopSim > 0 && item.score < mainTopSim * NOTE_NN_MIN_REL_SIM) continue;
        const score = nnWeight / (RRF_K + rank);
        if (score > (nnRrf.get(item.id) ?? 0)) nnRrf.set(item.id, score);
      }
      for (const [id, score] of nnRrf) {
        const row = read.get(id) as IndexRow | undefined;
        if (row) addScore(row, score);
      }
    }

    // Leg 3: Entity / Alias resolution (hydrateEntityMentionDocs).
    // Deduplicate per document so the Entity leg contributes at most one bounded RRF score
    // (like BM25, Vector NN, and Graph) rather than stacking N * 0.9/K across multiple automatic entities.
    // Active notes are hydrated separately so high-volume messages cannot push notes past LIMIT 32.
    const resolved = catalog.resolve(query);
    const entityIds = [...new Set([...(resolved ? [resolved.id] : []), ...catalog.matches(words(query, false))])].slice(0, MAX_SEEDS);
    const entityHits = hydrateEntityMentionDocs(db, entityIds, scope, separateNotes);
    type EntityEntry = { row: MatchRow; focus: string[]; hits: number };
    const aboutDocs = new Map<string, EntityEntry>();
    const mentionMain = new Map<string, EntityEntry>();
    const mentionNotes = new Map<string, EntityEntry>();
    const accumulate = (rows: typeof entityHits.main, mentions: Map<string, EntityEntry>, collectAbout: boolean) => {
      for (const row of rows) {
        const focus = words(catalog.get(row.entityId)!.name);
        if (row.kindTag === 'about') {
          if (!collectAbout) continue;
          const existing = aboutDocs.get(row.id);
          if (!existing) aboutDocs.set(row.id, { row, focus, hits: 1 });
          else existing.hits++;
        } else {
          const existing = mentions.get(row.id);
          if (!existing) mentions.set(row.id, { row, focus, hits: 1 });
          else existing.hits++;
        }
      }
    };
    accumulate(entityHits.main, mentionMain, true);
    accumulate(entityHits.notes, mentionNotes, false);
    const orderEntity = (entries: Iterable<EntityEntry>) =>
      [...entries].sort((a, b) => b.hits - a.hits || b.row.createdAt - a.row.createdAt || a.row.id.localeCompare(b.row.id));
    for (const [rank, { row, focus }] of orderEntity(aboutDocs.values()).entries()) {
      addScore(row, 1.35 / (RRF_K + rank), focus);
    }
    const mentionRrf = new Map<string, { row: MatchRow; score: number; focus: string[] }>();
    const scoreMentions = (entries: EntityEntry[]) => {
      for (const [rank, { row, focus }] of entries.entries()) {
        if (aboutDocs.has(row.id)) continue;
        // When a multi-token query already has strong BM25 hits, gate entity-only mentions
        // by query-token coverage so a brand-new note matching only a single anchor entity
        // cannot outrank documents that match the full multi-term query.
        let weight = 0.9;
        if (mainTopMatched > 1 && uniqueTokens.length > 1 && !bm25Rrf.has(row.id)) {
          const matched = queryTokenMatchCount(parseDoc(row), uniqueTokens);
          const rel = matched / mainTopMatched;
          if (matched < 2 || rel < NOTE_MIN_REL_COVERAGE) weight = 0.25 * rel;
        }
        const score = weight / (RRF_K + rank);
        const existing = mentionRrf.get(row.id);
        if (!existing || score > existing.score) mentionRrf.set(row.id, { row: existing?.row ?? row, score, focus });
      }
    };
    scoreMentions(orderEntity(mentionMain.values()));
    scoreMentions(orderEntity(mentionNotes.values()));
    for (const { row, score, focus } of mentionRrf.values()) {
      addScore(row, score, focus);
    }

    // Leg 4: 1-hop Graph expansion from interleaved seeds (main BM25 + qualified notes + NN).
    // Only newly discovered neighbors receive a single bounded graph RRF contribution so chat
    // thread siblings cannot self-echo and inflate stale messages above qualified notes.
    const seedIds: string[] = [];
    const seenSeeds = new Set<string>();
    const addSeed = (id: string) => {
      if (seenSeeds.size >= MAX_SEEDS || seenSeeds.has(id)) return;
      seenSeeds.add(id);
      seedIds.push(id);
    };
    const qualifiedNoteIds = qualifiedNotes.map((n) => n.row.id);
    const maxLen = Math.max(mainRows.length, qualifiedNoteIds.length, nn.main.length);
    for (let i = 0; i < maxLen && seenSeeds.size < MAX_SEEDS; i++) {
      if (mainRows[i]) addSeed(mainRows[i]!.id);
      if (qualifiedNoteIds[i]) addSeed(qualifiedNoteIds[i]!);
      if (nn.main[i]) addSeed(nn.main[i]!.id);
    }
    if (seedIds.length) {
      const related = db.prepare('SELECT ' + cols + `
        FROM (SELECT target AS node FROM edges WHERE source=? UNION SELECT source AS node FROM edges WHERE target=?) near
        JOIN items m ON m.id = near.node WHERE 1` + scope.sql + ' ORDER BY ' + ORDER + ' LIMIT 8');
      const expanded = new Map<string, { row: IndexRow; seedRank: number }>();
      for (const [seedRank, seedId] of seedIds.entries()) {
        for (const row of related.all(seedId, seedId, ...scope.args) as IndexRow[]) {
          if (candidates.has(row.id) || expanded.has(row.id)) continue;
          expanded.set(row.id, { row, seedRank });
        }
      }
      for (const { row, seedRank } of expanded.values()) {
        addScore(row, 0.55 / (RRF_K + seedRank));
      }
    }
  } else {
    // lexical / entity / timeline modes
    if (noteLegChangedPool) {
      for (const { row, score } of bm25Rrf.values()) addScore(row, score);
    } else {
      let best = 0;
      for (const row of mainRows) {
        best ||= -row.rank!;
        setMaxScore(row, 0.9 * (-row.rank! / best));
      }
    }
    if (mode !== 'lexical') {
      const resolved = catalog.resolve(query);
      const entityIds = [...new Set([...(resolved ? [resolved.id] : []), ...catalog.matches(words(query, false))])].slice(0, MAX_SEEDS);
      const entityHits = hydrateEntityMentionDocs(db, entityIds, scope, separateNotes);
      for (const row of [...entityHits.main, ...entityHits.notes]) {
        const focus = words(catalog.get(row.entityId)!.name);
        setMaxScore(row, row.kindTag === 'about' ? 1 : 0.78, focus);
      }
      if (mode === 'timeline' && query === '*') {
        for (const row of db.prepare('SELECT ' + cols + " FROM items m WHERE m.family IS NOT 'profile'" + scope.sql + ' ORDER BY ' + ORDER)
          .all(...scope.args) as IndexRow[]) setMaxScore(row, 1);
      }
    }
  }

  // Layer 10: Kind-based recency decay T / (T + ageDays) (KIND_HALF_LIVES: message=14, note=null, rest=45)
  // Applied only after relevance gating so recency adjusts relative order among relevant candidates.
  if (mode !== 'timeline') {
    for (const candidate of candidates.values()) {
      candidate.score *= recencyFactor(candidate.family, candidate.kind, candidate.createdAt, now);
    }
  }

  const eventSources = new Set([...candidates.values()].filter(({ family }) => family === 'event').map((row) => parseDoc(row).id));
  const order = [...candidates.values()].filter((row) => mode !== 'timeline' || (
    row.family !== 'profile' && (row.family === 'event' || !eventSources.has(row.id))
  )).sort((a, b) =>
    mode === 'timeline'
      ? b.createdAt - a.createdAt || Number(b.family === 'event') - Number(a.family === 'event') || a.id.localeCompare(b.id)
      : b.score - a.score || b.createdAt - a.createdAt || a.id.localeCompare(b.id));

  const anchored = new Map<string, RankedDoc>();
  for (const row of order) {
    const doc = hit(row, queryTokens, parsedDocs);
    const previous = anchored.get(doc.id);
    if (!previous) anchored.set(doc.id, doc);
    else if (row.family !== 'corpus' && mode !== 'timeline' && previous.match?.text && previous.match.text.length < 220) {
      previous.match.text += '\n' + doc.match!.text;
    }
  }
  const ranked = [...anchored.values()];
  if (mode !== 'atlas') return { by: mode, total: ranked.length, hits: ranked.slice(0, opts.limit) };
  // Diversify first so changing a tie cannot displace a protected item through MMR.
  const selected = shouldDiversify(ranked.length, opts.limit) ? applyMMR(ranked, opts.limit) : ranked;
  breakTies(db, selected);
  const hits = selected.slice(0, opts.limit);
  attachSummaries(db, hits, queryTokens);
  return { by: mode, total: ranked.length, hits };
}

// topic_id is the same membership edge used by the graph. A contextual excerpt
// isn't another result and must never change the attribution of the matching message.
function attachSummaries(db: DatabaseSync, hits: RankedDoc[], tokens: string[]) {
  const seen = new Set(hits.map(hit => hit.id));
  const read = db.prepare("SELECT doc FROM items WHERE id=? AND kind='page' AND state='active'");
  for (const hit of hits) {
    if (hit.kind !== 'message' || !hit.topicId || !hit.match?.text) continue;
    const id = 'page:' + hit.topicId + ':summary';
    if (seen.has(id)) continue;
    seen.add(id);
    const row = read.get(id);
    if (!row) continue;
    const summary = JSON.parse(String(row.doc)) as MemoryDoc;
    const short = (text: string, size: number) => text.length <= size ? text
      : text.slice(0, size - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
    const source = summary.origin.resource ?? id;
    const context = '\n[主题摘要](' + source + ') ' + short(summary.text.replace(/\s+/g, ' '), 100);
    const budget = 300 - context.length;
    hit.match.text = short(excerpt(hit.match.text, tokens, budget), budget) + context;
  }
}
