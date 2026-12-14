import type { DatabaseSync } from 'node:sqlite';
import type { MemoryDoc } from 'hostlet/sdk';
import { Catalog } from './catalog.ts';
import { normalized, seed, unregisteredPerson, words } from './model.ts';
import type { EntityView } from './model.ts';
import type { Binding } from './entity/entity-mention-projection-types.ts';
import type { Facts } from './store.ts';

export function seeds(doc: MemoryDoc) {
  const result = doc.tags.map((tag) => seed('concept', tag, tag));
  if (doc.kind === 'topic') result.push(seed('project', doc.topicId!, doc.title));
  if (doc.kind === 'file') result.push(seed('artifact', doc.id, doc.title, [doc.origin.doc!]));
  if ((doc.kind === 'message' || doc.kind === 'note') && doc.who) result.push(unregisteredPerson(doc.who));
  const spellings = new Set<string>();
  for (const match of doc.text.matchAll(/(?<!\x60)\x60([\p{L}][\p{L}\p{N}._/-]{2,79})\x60(?!\x60)/gu)) {
    spellings.add(match[1]!);
  }
  for (const name of spellings) result.push(seed('tool', name, name));
  return result;
}

type SeedRow = Pick<EntityView, 'id' | 'type' | 'name'> & { alias: string | null; n: number };

function candidate(row?: SeedRow) {
  if (!row || (row.type === 'tool' && row.n < 2)) return;
  return { id: row.id, type: row.type, name: row.name, aliases: row.alias ? [row.alias] : [],
    summary: '', version: 0, state: 'active', createdAt: 0, updatedAt: 0, automatic: true } satisfies EntityView;
}

// Count distinct literal spellings per document before folding case, as in the original extractor.
// Two source rows always suffice to decide the tool threshold, even for popular names.
export class SeedIndex {
  private readonly entries = new Map<string, EntityView>();

  constructor(db: DatabaseSync) {
    for (const row of db.prepare('SELECT id,type,name,alias,min(item),sum(variants) AS n FROM seeds GROUP BY id').iterate() as Iterable<SeedRow>) {
      const entry = candidate(row);
      if (entry) this.entries.set(row.id, entry);
    }
  }

  // Preview the registry against the old snapshot. Keep its document edits private until publication.
  refresh(db: DatabaseSync, ids: Set<string>, docs: MemoryDoc[]) {
    const removed = JSON.stringify([...ids]);
    const keys = new Set(db.prepare('SELECT id FROM seeds WHERE item IN (SELECT value FROM json_each(?))')
      .all(removed).map(({ id }) => String(id)));
    const added = new Map<string, (SeedRow & { item: string })[]>();
    for (const doc of docs) for (const { id, type, name, aliases } of seeds(doc)) {
      const rows = added.get(id) ?? [];
      rows.push({ id, type, name, alias: aliases[0] ?? null, item: doc.id, n: 1 });
      added.set(id, rows);
      keys.add(id);
    }
    const find = db.prepare(`SELECT item,id,type,name,alias,variants AS n FROM seeds
      WHERE id=? AND item NOT IN (SELECT value FROM json_each(?)) ORDER BY item LIMIT 2`);
    let changed = false;
    for (const key of keys) {
      const rows = find.all(key, removed) as (SeedRow & { item: string })[];
      rows.push(...(added.get(key) ?? []));
      rows.sort((a, b) => Buffer.compare(Buffer.from(a.item), Buffer.from(b.item)));
      const next = candidate(rows[0] && { ...rows[0], n: rows[0].n + (rows[1]?.n ?? 0) });
      if (JSON.stringify(next) === JSON.stringify(this.entries.get(key))) continue;
      if (next) this.entries.set(key, next);
      else this.entries.delete(key);
      changed = true;
    }
    return changed;
  }

  build({ people, entities, profiles, events }: Facts, previous?: Catalog) {
    const known = new Set(people.flatMap((item) => [item.name, ...item.aliases]).map(normalized));
    const automatic = new Map(people.map((item) => [item.id, item]));
    const add = (item: EntityView) => {
      if (item.type !== 'person' || !known.has(normalized(item.name))) automatic.set(item.id, item);
    };
    for (const key of [...this.entries.keys()].sort()) add(this.entries.get(key)!);
    for (const { subject, state } of profiles) if (state === 'active' && !subject.startsWith('ae_')) add(unregisteredPerson(subject));
    for (const { who, state } of events) if (state === 'active' && !who.startsWith('ae_')) add(unregisteredPerson(who));
    return new Catalog([...automatic.values()], entities, previous);
  }

  anchors(catalog: Catalog) {
    const targets: Anchors = new Map();
    for (const item of this.entries.values()) {
      if (item.type === 'tool') continue;
      const target = item.type === 'person' ? catalog.resolve(item.name, 'person') : catalog.resolve(item.id);
      targets.set(item.id, target?.id);
    }
    return targets;
  }
}

export type Anchors = Map<string, string | undefined>;

export function changedBindings(old: Catalog, next: Catalog, before: Anchors, after: Anchors): Binding[] {
  const labels = (item?: EntityView) => item?.state === 'active' ? [item.name, ...item.aliases] : [];
  const affected = new Set<string>();
  for (const id of new Set([...old.entities.keys(), ...next.entities.keys()])) {
    if (old.get(id) === next.get(id)) continue;
    if (JSON.stringify(labels(old.get(id))) !== JSON.stringify(labels(next.get(id)))) affected.add(id);
  }
  // New or removed anchor keys only belong to the documents in this write. A surviving key
  // can move between entities even when its text is absent from the source.
  for (const [key, id] of before) {
    const target = after.get(key);
    if (!after.has(key) || target === id) continue;
    if (id) affected.add(id);
    if (target) affected.add(target);
  }
  const bindings = new Map([...affected].map((id) => [id, { id, names: labels(next.get(id)), keys: [] as string[] }]));
  for (const [key, target] of after) if (target) bindings.get(target)?.keys.push(key);
  return [...bindings.values()];
}

export class Postings {
  private readonly db: DatabaseSync;
  private readonly insert;
  private readonly anchors;
  private readonly generation: number;
  count = 0;

  constructor(source: DatabaseSync, stage?: DatabaseSync, generation = 0) {
    this.db = source;
    this.generation = generation;
    this.insert = stage
      ? stage.prepare('INSERT INTO entity_mentions(entity,item,passage,first_hit) VALUES (?,?,?,?)')
      : source.prepare('INSERT INTO entity_mention_rows(entity,item,passage,first_hit,generation) VALUES (?,?,?,?,?)');
    this.anchors = source.prepare("SELECT id FROM seeds WHERE item=? AND type<>'tool'");
  }

  private add(id: string, item: string, passage: number, first: boolean) {
    if (first) this.count++;
    if (this.generation) this.insert.run(id, item, passage, Number(first), this.generation);
    else this.insert.run(id, item, passage, Number(first));
  }

  // During bulk load all seeds are known before the first passage is matched.
  documents(catalog: Catalog, anchors: Anchors, items?: Set<string>) {
    const query = `SELECT p.item,p.id,p.tokens FROM passages p JOIN items m ON m.id=p.item
      WHERE m.family='corpus' AND m.state='active'`;
    const select = this.db.prepare(query + (items ? ' AND p.item=?' : '') + ' ORDER BY p.item,p.id');
    const match = (...args: string[]) => {
      let last: string | undefined;
      const seen = new Set<string>();
      for (const row of select.iterate(...args) as Iterable<{ item: string; id: number; tokens: string }>) {
        const hits = catalog.matches(row.tokens.split(' '));
        if (row.item !== last) {
          last = row.item;
          seen.clear();
          for (const { id } of this.anchors.all(row.item)) {
            const target = anchors.get(String(id));
            if (target) hits.add(target);
          }
        }
        for (const id of hits) {
          this.add(id, row.item, row.id, !seen.has(id));
          seen.add(id);
        }
      }
    };
    if (items) for (const id of items) match(id);
    else match();
  }

  // The stage owner reads immutable source rows. Rematch only the affected entity columns.
  entities(bindings: Binding[], written: Set<string>) {
    const db = this.db;
    const candidates = db.prepare(`
      SELECT p.id,p.item,p.tokens FROM words JOIN passages p ON p.id=words.rowid JOIN items m ON m.id=p.item
      WHERE words MATCH ? AND m.family='corpus' AND m.state='active'`);
    const sources = db.prepare(`
      SELECT s.item,min(p.id) AS id FROM seeds s JOIN items m ON m.id=s.item JOIN passages p ON p.item=s.item
      WHERE s.id=? AND m.state='active' GROUP BY s.item`);
    for (const { id, names, keys } of bindings) {
      const matches = new Map<string, Set<number>>();
      const add = (item: string, passage: number) => {
        if (written.has(item)) return;
        const postings = matches.get(item) ?? new Set<number>();
        postings.add(passage);
        matches.set(item, postings);
      };
      for (const key of keys) {
        for (const row of sources.iterate(key) as Iterable<{ item: string; id: number }>) add(row.item, row.id);
      }
      for (const label of names) {
        const phrase = words(label, false);
        if (!phrase.length) continue;
        const query = 'body : "' + phrase.join(' ').replaceAll('"', '""') + '"';
        for (const row of candidates.iterate(query) as Iterable<{ item: string; id: number; tokens: string }>) {
          const tokens = row.tokens.split(' ');
          if (tokens.some((token, i) => token === phrase[0] && phrase.every((word, j) => word === tokens[i + j]))) add(row.item, row.id);
        }
      }
      for (const [item, passages] of matches) {
        let first = Infinity;
        for (const passage of passages) first = Math.min(first, passage);
        for (const passage of passages) this.add(id, item, passage, passage === first);
      }
    }
  }
}
