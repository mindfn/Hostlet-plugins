import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { MemoryDoc, MemorySearchFilters, MemorySearchResult, RankedDoc } from 'hostlet/sdk';
import type { Catalog } from './catalog.ts';
import { words } from './model.ts';
import type { Family } from './model.ts';

export type IndexRow = { id: string; family: Family; doc: string; createdAt: number };
type MatchRow = IndexRow & { body?: string; heading?: string; line?: number; endLine?: number; rank?: number };
type Candidate = MatchRow & { score: number; focus?: string[] };
const quote = (term: string) => '"' + term.replace(/"/g, '""') + '"';
const list = (values: string[]) => JSON.stringify(values);
const ORDER = 'm.created_at DESC, m.id';
const MAX_SEEDS = 16;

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

function exact(query: string): { sql: string; value: string } | undefined {
  if (/^top_[\w-]+$/.test(query)) return { sql: 'm.id = ?', value: 'topic:' + query };
  if (/^(?:msg|note|atlas_profile|atlas_event)_[\w-]+$/.test(query) || /^(topic|page|file):/.test(query)) return { sql: 'm.id = ?', value: query };
  if (/^plan_[\w-]+$/.test(query)) return { sql: "? IN (SELECT value FROM json_each(json_extract(m.doc,'$.meta.rowIds')))", value: query };
  const value = query.replace(/^\.\//, '');
  if (/^artifacts\/[^/]+\.(md|txt)$/i.test(value)) return { sql: "m.family='corpus' AND json_extract(m.doc,'$.meta.relPath') = ?", value };
  return undefined;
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
  const coordinate = row.family === 'corpus' ? undefined : doc.meta?.source?.doc?.match(/(?: §(.+?))? L(\d+)(?:[–-]L?(\d+))?$/);
  return { ...doc, score: row.score, match: {
    text: excerpt(text, row.focus ?? tokens),
    ...(doc.kind === 'file' && coordinate
      ? { heading: coordinate[1], line: Number(coordinate[2]), endLine: Number(coordinate[3] ?? coordinate[2]) }
      : row.family === 'corpus' && doc.kind === 'file' && row.line !== undefined
        ? { heading: row.heading || undefined, line: row.line, endLine: row.endLine } : {}),
  } };
}

function diverse(db: DatabaseSync, ranked: RankedDoc[], limit: number): RankedDoc[] {
  const pool = ranked.slice(0, 40);
  if (!pool.length) return pool;
  const tokens = pool.map((doc) => words((doc.match?.text ?? doc.text).slice(0, 3000)));
  const terms = [...new Set(tokens.flat())];
  const frequencies = new Map((db.prepare('SELECT term, doc FROM vocabulary WHERE term IN (SELECT value FROM json_each(?))')
    .all(list(terms)) as { term: string; doc: number }[]).map(({ term, doc }) => [term, doc]));
  const count = db.prepare('SELECT count(*) AS n FROM passages').get()!.n as number;
  const vectors = tokens.map((tokens) => {
    const counts = new Map<string, number>();
    for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
    let norm = 0;
    for (const [term, tf] of counts) {
      const weight = (1 + Math.log(tf)) * (1 + Math.log((count + 1) / ((frequencies.get(term) ?? 0) + 1)));
      counts.set(term, weight);
      norm += weight * weight;
    }
    for (const [term, value] of counts) counts.set(term, value / Math.sqrt(norm));
    return counts;
  });
  const quality = pool.map(({ score }) => score ?? 1);
  const diagonal = quality.map((score) => score ** 2);
  const factors = pool.map((): number[] => []);
  const result: RankedDoc[] = [];
  // Greedy DPP. Update the residual diagonal without building a dense kernel.
  while (result.length < Math.min(limit, pool.length)) {
    const best = diagonal.indexOf(Math.max(...diagonal));
    const scale = Math.sqrt(diagonal[best]!);
    result.push(pool[best]!);
    diagonal[best] = -1;
    if (scale <= 1e-10) continue;
    for (const [i, vector] of vectors.entries()) {
      if (diagonal[i]! < 0) continue;
      let similarity = 0;
      for (const [term, weight] of vector) similarity += weight * (vectors[best]!.get(term) ?? 0);
      let value = similarity * quality[i]! * quality[best]!;
      for (const [k, prior] of factors[i]!.entries()) value -= prior * factors[best]![k]!;
      const component = value / scale;
      factors[i]!.push(component);
      diagonal[i] = Math.max(0, diagonal[i]! - component ** 2);
    }
  }
  return result;
}

export function search(db: DatabaseSync, catalog: Catalog, query: string, opts: MemorySearchFilters): MemorySearchResult<RankedDoc> {
  const scope = filters(opts), mode = opts.mode ?? 'atlas', queryTokens = words(query).slice(0, 16);
  const cols = 'm.id, m.family, m.doc, m.created_at AS createdAt';
  const direct = exact(query);
  if (direct) {
    const rows = db.prepare('SELECT ' + cols + ' FROM items m WHERE (' + direct.sql + ')' + scope.sql + ' ORDER BY ' + ORDER)
      .all(direct.value, ...scope.args) as IndexRow[];
    return { by: 'exact', total: rows.length, hits: rows.slice(0, opts.limit).map((row) => hit({ ...row, score: 1 }, queryTokens)) };
  }

  const candidates = new Map<string, Candidate>();
  const add = (candidate: Candidate) => {
    const current = candidates.get(candidate.id);
    if (!current || current.score < candidate.score) candidates.set(candidate.id, {
      ...candidate, ...(current?.body !== undefined ? { body: current.body, heading: current.heading, line: current.line, endLine: current.endLine } : {}),
    });
  };
  if (queryTokens.length && mode !== 'entity') {
    const statement = 'SELECT ' + cols + `, p.body, p.heading, p.start_line AS line, p.end_line AS endLine,
      bm25(words, 3.0, 2.0, 1.5, 1.0) AS rank
      FROM words JOIN passages p ON p.id = words.rowid JOIN items m ON m.id = p.item
      WHERE words MATCH ?` + scope.sql + ' ORDER BY rank, ' + ORDER + ', p.start_line';
    let best = 0;
    for (const value of db.prepare(statement).iterate([...new Set(queryTokens)].map(quote).join(' OR '), ...scope.args)) {
      const row = value as MatchRow;
      best ||= -row.rank!;
      if (!candidates.has(row.id)) add({ ...row, score: 0.9 * (-row.rank! / best) });
    }
  }
  if (mode !== 'lexical') {
    const resolved = catalog.resolve(query);
    const entityIds = [...new Set([...(resolved ? [resolved.id] : []), ...catalog.matches(words(query, false))])].slice(0, MAX_SEEDS);
    const links = db.prepare('SELECT ' + cols + `, e.kind, p.body, p.heading, p.start_line AS line, p.end_line AS endLine
      FROM edges e JOIN items m ON m.id = e.source
      LEFT JOIN passages p ON p.id = (SELECT min(passage) FROM entity_mentions WHERE item = m.id AND entity = e.target)
      WHERE e.target = ? AND e.kind IN ('about','mentions')` + scope.sql +
      " ORDER BY e.kind, " + ORDER + ' LIMIT 32');
    for (const id of entityIds) {
      const focus = words(catalog.get(id)!.name);
      for (const row of links.all(id, ...scope.args) as (MatchRow & { kind: string })[]) {
        add({ ...row, score: row.kind === 'about' ? 1 : 0.78, focus });
      }
    }
    if (mode === 'atlas') {
      const seeds = [...candidates.values()].filter((row) => row.rank !== undefined).slice(0, MAX_SEEDS);
      const related = db.prepare('SELECT ' + cols + `
        FROM (SELECT target AS node FROM edges WHERE source=? UNION SELECT source AS node FROM edges WHERE target=?) near
        JOIN items m ON m.id = near.node WHERE 1` + scope.sql + ' ORDER BY ' + ORDER + ' LIMIT 8');
      for (const seed of seeds) {
        for (const row of related.all(seed.id, seed.id, ...scope.args) as IndexRow[]) add({ ...row, score: seed.score * 0.65 });
      }
    }
    if (mode === 'timeline' && query === '*') {
      for (const row of db.prepare('SELECT ' + cols + " FROM items m WHERE m.family IS NOT 'profile'" + scope.sql + ' ORDER BY ' + ORDER)
        .all(...scope.args) as IndexRow[]) add({ ...row, score: 1 });
    }
  }

  const eventSources = new Set([...candidates.values()].filter(({ family }) => family === 'event').map(({ doc }) => (JSON.parse(doc) as MemoryDoc).id));
  const order = [...candidates.values()].filter((row) => mode !== 'timeline' || (
    row.family !== 'profile' && (row.family === 'event' || !eventSources.has(row.id))
  )).sort((a, b) =>
    mode === 'timeline' ? b.createdAt - a.createdAt || Number(b.family === 'event') - Number(a.family === 'event') || a.id.localeCompare(b.id)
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
  return { by: mode, total: ranked.length, hits: mode === 'atlas' ? diverse(db, ranked, opts.limit) : ranked.slice(0, opts.limit) };
}
