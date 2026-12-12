import { statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { MemoryDoc, MemoryEngine, MemoryEngineContext, MemorySearchFilters, MemorySearchMode, MemoryOrigin, MemoryService } from 'hostlet/sdk';
import { Catalog } from './catalog.ts';
import { edgeKinds, normalized, passages, seed, structural, unregisteredPerson, words } from './model.ts';
import type { EdgeKind, Entity, EntityView, Family, Mention, Profile, TimelineEvent } from './model.ts';
import { search } from './search.ts';
import type { IndexRow } from './search.ts';

type Facts = { people: EntityView[]; entities: Entity[]; profiles: Profile[]; events: TimelineEvent[] };
type Item = { id: string; family: Family; doc: MemoryDoc };
type Positioned = { id: number; item: string; body: string; tokens: string; heading: string; line: number; endLine: number };
export type GraphNode = { id: string; kind: 'entity' | 'document' | 'profile' | 'event'; type: string; label: string; text: string; source?: MemoryOrigin };
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS items (
    id TEXT PRIMARY KEY, family TEXT NOT NULL, kind TEXT NOT NULL, topic_id TEXT,
    state TEXT NOT NULL, created_at REAL NOT NULL, fingerprint TEXT NOT NULL, doc TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS items_topic ON items(topic_id);
  CREATE TABLE IF NOT EXISTS passages (
    id INTEGER PRIMARY KEY, item TEXT NOT NULL REFERENCES items ON DELETE CASCADE, heading TEXT NOT NULL,
    start_line INTEGER NOT NULL, end_line INTEGER NOT NULL, body TEXT NOT NULL, tokens TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS passages_item ON passages(item);
  CREATE VIRTUAL TABLE IF NOT EXISTS words USING fts5(
    title, tree_meta, digest, body, tokenize="unicode61 remove_diacritics 0 tokenchars '_./-'"
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS vocabulary USING fts5vocab(words, 'row');
  CREATE TRIGGER IF NOT EXISTS passages_delete AFTER DELETE ON passages BEGIN
    DELETE FROM words WHERE rowid = old.id;
  END;
  CREATE TABLE IF NOT EXISTS edges (
    source TEXT NOT NULL, target TEXT NOT NULL, kind TEXT NOT NULL, PRIMARY KEY (source, target, kind)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS edges_target ON edges(target);
  CREATE TABLE IF NOT EXISTS entity_mentions (
    entity TEXT NOT NULL, item TEXT NOT NULL REFERENCES items ON DELETE CASCADE,
    passage INTEGER NOT NULL REFERENCES passages ON DELETE CASCADE, PRIMARY KEY (entity, item, passage)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS entity_mentions_item ON entity_mentions(item);
`;

const MODES: MemorySearchMode[] = [
  { id: 'atlas', label: '图谱综合', about: '关键词召回叠加实体别名、画像、事件与关系' },
  { id: 'entity', label: '实体与人物', about: '沿实体及其别名找画像、事件与提及' },
  { id: 'timeline', label: '时间线', about: '按事件和文档时间回放，输入 * 可浏览最新记录' },
  { id: 'lexical', label: '关键词', about: '加权全文检索' },
];
type Locations = Pick<MemoryService, 'resolveSource' | 'where'>;

export function matchesOrigin(doc: MemoryDoc | undefined, target: MemoryOrigin): doc is MemoryDoc {
  return !!doc && doc.origin.topicId === target.topicId && doc.origin.resource === target.resource
    && doc.origin.messageId === target.messageId;
}

function factItem(record: Profile | TimelineEvent, docs: Map<string, MemoryDoc>, catalog: Catalog, locations: Locations): Item | undefined {
  const target = locations.resolveSource(record.source);
  if (!target) return;
  const original = docs.get(target.id);
  if (!matchesOrigin(original, target.origin)) return;
  const profile = 'subject' in record;
  const family = profile ? 'profile' : 'event';
  const person = profile ? record.subject : record.who;
  const subject = catalog.resolve(person, 'person')?.name ?? person;
  const title = profile ? '人物画像 · ' + subject + ' · ' + record.dimension : '认知事件 · ' + record.title;
  const body = profile ? record.text : record.summary;
  return { id: record.id, family, doc: {
    ...original, origin: target.origin, fingerprint: record.id + ':' + record.version, state: record.state, title, who: subject,
    text: title + '\n' + body, createdAt: profile ? record.createdAt : record.at, updatedAt: record.updatedAt,
    meta: { source: record.source },
  } };
}

export class AtlasIndex implements MemoryEngine {
  readonly id = 'atlas';
  readonly title = '认知图谱记忆';
  readonly about = '从出处检索人物画像、认知事件、文档和关系。';
  private readonly facts: () => Facts;
  private db?: DatabaseSync;
  private filename = '';
  private dirty = true;
  private factsRevision = 0;
  private notify?: MemoryEngineContext['changed'];
  private projected?: Catalog;

  private readonly locations: Locations;
  private readonly origins = new Map<string, MemoryOrigin>();

  constructor(facts: () => Facts, locations: Locations) {
    this.facts = facts;
    this.locations = locations;
  }

  origin(id: string): MemoryOrigin | undefined {
    this.catalog();
    return this.origins.get(id);
  }

  modes() { return MODES; }

  open({ dir, changed }: MemoryEngineContext): void {
    this.notify = changed;
    this.filename = join(dir, 'index.db');
    this.db = new DatabaseSync(this.filename);
    this.db.exec(SCHEMA);
    this.dirty = true;
  }

  close(): void {
    this.notify = undefined;
    this.db?.close();
    this.db = undefined;
    this.projected = undefined;
    this.origins.clear();
  }

  factsChanged(): void {
    this.invalidate();
    this.factsRevision++;
    this.notify?.();
  }

  private invalidate(): void { this.dirty = true; }

  needsRebuild(): boolean {
    return this.db!.prepare('PRAGMA user_version').get()?.user_version !== 1;
  }

  fingerprints(): Map<string, string> {
    const rows = this.db!.prepare("SELECT id, fingerprint FROM items WHERE family = 'corpus'").all() as { id: string; fingerprint: string }[];
    return new Map(rows.map(({ id, fingerprint }) => [id, fingerprint]));
  }

  private transact(work: (db: DatabaseSync) => void): void {
    const db = this.db!;
    db.exec('BEGIN');
    try { work(db); db.exec('COMMIT'); }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  private write(db: DatabaseSync, items: Item[]): void {
    const put = db.prepare(`
      INSERT INTO items (id, family, kind, topic_id, state, created_at, fingerprint, doc) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, topic_id=excluded.topic_id, state=excluded.state,
        created_at=excluded.created_at, fingerprint=excluded.fingerprint, doc=excluded.doc
    `);
    const remove = db.prepare('DELETE FROM passages WHERE item = ?');
    const passage = db.prepare('INSERT INTO passages (item, heading, start_line, end_line, body, tokens) VALUES (?, ?, ?, ?, ?, ?)');
    const index = db.prepare('INSERT INTO words (rowid, title, tree_meta, digest, body) VALUES (?, ?, ?, ?, ?)');
    const tokenText = (raw: string) => words(raw).join(' ');
    for (const { id, family, doc } of items) {
      put.run(id, family, doc.kind, doc.topicId, doc.state, doc.createdAt, doc.fingerprint, JSON.stringify(doc));
      remove.run(id);
      const metadata = tokenText([...doc.topicPath, ...doc.tags, doc.who, doc.origin.doc ?? ''].join(' '));
      const parts = passages(family === 'corpus' ? doc : { ...doc, kind: 'note' });
      for (const part of parts) {
        const row = passage.run(id, part.heading, part.line, part.endLine, part.body, part.tokens.join(' '));
        const digest = part.heading || part.body.split(/[。！!？?\n]/, 1)[0]?.slice(0, 256) || doc.title;
        index.run(row.lastInsertRowid, tokenText(doc.title + ' ' + part.heading), metadata, tokenText(digest), part.tokens.join(' '));
      }
    }
  }

  upsert(docs: MemoryDoc[]): void {
    if (!docs.length) return;
    this.transact((db) => this.write(db, docs.map((doc) => ({ id: doc.id, doc, family: 'corpus' }))));
    this.invalidate();
  }

  async rebuild(corpus: AsyncIterable<MemoryDoc>): Promise<void> {
    this.db!.exec('PRAGMA user_version = 0; DELETE FROM items; DELETE FROM edges');
    this.invalidate();
    let batch: MemoryDoc[] = [];
    for await (const doc of corpus) {
      batch.push(doc);
      if (batch.length === 200) { this.upsert(batch); batch = []; }
    }
    this.upsert(batch);
    this.catalog();
    this.db!.exec('PRAGMA user_version = 1');
  }

  remove(ids: string[]): void {
    this.db!.prepare("DELETE FROM items WHERE family='corpus' AND id IN (SELECT value FROM json_each(?))").run(JSON.stringify(ids));
    this.invalidate();
  }

  removeTopic(id: string): void {
    this.db!.prepare("DELETE FROM items WHERE topic_id = ? AND family='corpus'").run(id);
    this.invalidate();
  }

  catalog(): Catalog {
    if (!this.dirty && this.projected) return this.projected;
    const { people, entities, profiles, events } = this.facts();
    if (!this.db) return new Catalog(people, entities);
    const db = this.db;
    const docs = new Map((db.prepare("SELECT id, doc FROM items WHERE family='corpus'").all() as IndexRow[])
      .map(({ id, doc }) => [id, JSON.parse(doc) as MemoryDoc]));
    const seeds = new Map(people.map((item) => [item.id, item]));
    const personKeys = new Set(people.flatMap((item) => [item.name, ...item.aliases]).map(normalized));
    const person = (name: string) => {
      if (!name || personKeys.has(normalized(name))) return;
      personKeys.add(normalized(name));
      const item = unregisteredPerson(name);
      seeds.set(item.id, item);
    };
    const codes = new Map<string, { item: EntityView; count: number }>();
    const anchors = new Map<string, string[]>();
    const addSeed = (item: EntityView, doc: MemoryDoc) => {
      seeds.set(item.id, item);
      const current = anchors.get(doc.id) ?? [];
      current.push(item.id);
      anchors.set(doc.id, current);
    };
    for (const doc of docs.values()) {
      if (doc.kind === 'topic') addSeed(seed('project', doc.topicId!, doc.title), doc);
      if (doc.kind === 'file') addSeed(seed('artifact', doc.id, doc.title, [doc.origin.doc!]), doc);
      if (doc.kind === 'message' || doc.kind === 'note') person(doc.who);
      for (const tag of doc.tags) addSeed(seed('concept', tag, tag), doc);
      const found = new Set([...doc.text.matchAll(/(?<!\x60)\x60([\p{L}][\p{L}\p{N}._/-]{2,79})\x60(?!\x60)/gu)].map((match) => match[1]!));
      for (const name of found) {
        const key = normalized(name);
        const code = codes.get(key) ?? { item: seed('tool', name, name), count: 0 };
        code.count++;
        codes.set(key, code);
      }
    }
    for (const item of codes.values()) if (item.count >= 2) seeds.set(item.item.id, item.item);
    for (const { subject, state } of profiles) if (state === 'active' && !subject.startsWith('ae_')) person(subject);
    for (const { who, state } of events) if (state === 'active' && !who.startsWith('ae_')) person(who);
    const catalog = new Catalog([...seeds.values()], entities);
    const projected = [...profiles, ...events].flatMap((record) => factItem(record, docs, catalog, this.locations) ?? []);
    this.transact(() => {
      db.exec("DELETE FROM items WHERE family <> 'corpus'; DELETE FROM entity_mentions; DELETE FROM edges");
      this.write(db, projected);
      const edge = db.prepare('INSERT OR IGNORE INTO edges (source,target,kind) VALUES (?,?,?)');
      const mention = db.prepare('INSERT OR IGNORE INTO entity_mentions (entity,item,passage) VALUES (?,?,?)');
      const first = new Set<string>();
      for (const row of db.prepare(`
        SELECT p.id,p.item,p.tokens FROM passages p JOIN items m ON p.item=m.id
        WHERE m.family='corpus' AND m.state='active' ORDER BY p.item,p.start_line
      `).iterate() as Iterable<{ id: number; item: string; tokens: string }>) {
        const ids = catalog.matches(row.tokens.split(' '));
        if (!first.has(row.item)) {
          first.add(row.item);
          const doc = docs.get(row.item)!;
          for (const key of anchors.get(row.item) ?? []) {
            const target = catalog.resolve(key);
            if (target) ids.add(target.id);
          }
          if (doc.kind === 'message' || doc.kind === 'note') {
            const author = catalog.resolve(doc.who, 'person');
            if (author) ids.add(author.id);
          }
          for (const { source, target, kind } of structural(doc)) if (docs.has(target)) edge.run(source, target, kind);
        }
        for (const id of ids) { mention.run(id, row.item, row.id); edge.run(row.item, id, 'mentions'); }
      }
      const active = new Set(projected.filter(({ doc }) => doc.state === 'active').map(({ id }) => id));
      for (const profile of profiles) {
        const target = catalog.resolve(profile.subject, 'person');
        if (active.has(profile.id) && target) edge.run(profile.id, target.id, 'about');
      }
      for (const event of events) {
        if (!active.has(event.id)) continue;
        for (const [i, name] of [event.who, ...event.entities].entries()) {
          const target = catalog.resolve(name, i === 0 ? 'person' : undefined);
          if (target) edge.run(event.id, target.id, 'about');
        }
      }
    });
    this.dirty = false;
    this.origins.clear();
    for (const item of projected) this.origins.set(item.id, item.doc.origin);
    this.projected = catalog;
    return catalog;
  }

  async search(query: string, opts: MemorySearchFilters) { return search(this.db!, this.catalog(), query, opts); }

  mentions(id: string, limit: number): Mention[] {
    this.catalog();
    if (!this.db) return [];
    const rows = this.db.prepare(`
      SELECT p.body, p.heading, p.start_line AS line, p.end_line AS endLine, p.item AS docId, m.doc
      FROM entity_mentions e JOIN passages p ON e.passage=p.id JOIN items m ON e.item=m.id
      WHERE e.entity=? ORDER BY m.created_at DESC,m.id,p.start_line LIMIT ?
    `).all(id, limit) as (Pick<Positioned, 'body' | 'heading' | 'line' | 'endLine'> & { docId: string; doc: string })[];
    return rows.map(({ docId, doc, body, heading, line, endLine }) => {
      const { origin } = JSON.parse(doc) as MemoryDoc;
      const source = { ...origin, url: this.locations.where(origin, { heading, line, endLine }).url };
      return { docId, entityId: id, line, endLine, heading: heading || undefined, excerpt: body.slice(0, 180), source };
    });
  }

  overview() {
    const catalog = this.catalog();
    const byKind = Object.fromEntries(edgeKinds.map((kind) => [kind, 0])) as Record<EdgeKind, number>;
    const { profiles, events } = this.facts();
    const active = [...catalog.entities.values()].filter(({ state }) => state === 'active');
    const row = this.db?.prepare(`
      SELECT (SELECT count(*) FROM items WHERE family='corpus') AS documents,
        (SELECT count(*) FROM passages p JOIN items m ON p.item=m.id WHERE m.family='corpus') AS passages
    `).get() as { documents: number; passages: number } | undefined;
    for (const { kind, n } of (this.db?.prepare('SELECT kind,count(*) AS n FROM edges GROUP BY kind').all() ?? []) as { kind: EdgeKind; n: number }[]) byKind[kind] = n;
    const total = Object.values(byKind).reduce((sum, n) => sum + n, 0);
    const related = new Set((this.db?.prepare("SELECT DISTINCT target FROM edges WHERE kind IN ('mentions','about')").all() ?? []).map(({ target }) => target));
    return {
      available: !!this.db, documents: row?.documents ?? 0, passages: row?.passages ?? 0,
      entities: active.length, automatic: active.filter((entity) => entity.automatic).length,
      aliases: active.reduce((sum, entity) => sum + entity.aliases.length, 0),
      profiles: profiles.filter(({ state }) => state === 'active').length,
      events: events.filter(({ state }) => state === 'active').length,
      edges: { total, byKind }, indexBytes: this.db ? statSync(this.filename).size : 0,
      orphans: this.db ? active.filter(({ id }) => !related.has(id)).map(({ id, name }) => ({ id, name })) : [],
    };
  }

  status() {
    const stats = this.overview();
    const curated = stats.entities - stats.automatic;
    return {
      state: 'ready', label: '认知图谱', tone: 'ok' as const, factsRevision: this.factsRevision,
      rows: [
        { label: '文档数', value: String(stats.documents) }, { label: '段落块数', value: String(stats.passages) },
        { label: '实体数', value: stats.entities + ' · 自动 ' + stats.automatic + ' · 登记 ' + curated },
        { label: '人物画像数', value: String(stats.profiles) }, { label: '认知事件数', value: String(stats.events) },
        { label: '关系边数', value: stats.edges.total + ' · ' + Object.entries(stats.edges.byKind).map(([kind, n]) => kind + ' ' + n).join(' · ') },
        { label: '索引体积', value: (stats.indexBytes / 1024).toFixed(0) + ' KB' },
      ],
    };
  }

  graph(focus: string | undefined, depth: number, limit: number) {
    const catalog = this.catalog(), db = this.db;
    if (!db) return { focus: null, nodes: [], edges: [] };
    const get = db.prepare('SELECT id,family,doc FROM items WHERE id=? AND state=?');
    const node = (id: string): GraphNode | undefined => {
      const entity = catalog.resolve(id);
      if (entity) return { id: entity.id, kind: 'entity', type: entity.type, label: entity.name, text: entity.summary };
      const row = get.get(id, 'active') as IndexRow | undefined;
      if (!row) return undefined;
      const doc = JSON.parse(row.doc) as MemoryDoc;
      return { id, kind: row.family === 'corpus' ? 'document' : row.family, type: doc.kind,
        label: doc.title || doc.text.slice(0, 55).replace(/\s+/g, ' '), text: doc.text.slice(0, 240), source: doc.origin };
    };
    const alias = focus && catalog.resolve(focus);
    const root = focus && node(alias ? alias.id : /^top_/.test(focus) ? 'topic:' + focus : focus);
    const select = db.prepare(`
      WITH adjacent AS (SELECT target AS node FROM edges WHERE source=? UNION ALL SELECT source AS node FROM edges WHERE target=?)
      SELECT node,count(*) AS degree FROM adjacent GROUP BY node ORDER BY degree DESC,node LIMIT ?
    `);
    const ids = new Set<string>();
    if (root) {
      ids.add(root.id);
      let level = [root.id];
      for (let hop = 0; hop < depth && ids.size < limit; hop++) {
        const next: string[] = [];
        for (const id of level) {
          for (const { node: neighbor } of select.all(id, id, limit) as { node: string }[]) {
            if (ids.size >= limit) break;
            if (!ids.has(neighbor)) { ids.add(neighbor); next.push(neighbor); }
          }
        }
        level = next;
      }
    } else if (!focus) {
      const top = db.prepare(`
        SELECT node,count(*) AS degree FROM (SELECT source AS node FROM edges UNION ALL SELECT target AS node FROM edges)
        GROUP BY node ORDER BY degree DESC,node LIMIT ?
      `).all(limit) as { node: string }[];
      top.forEach(({ node }) => ids.add(node));
    }
    const nodes = [...ids].flatMap((id) => node(id) ?? []);
    const keys = JSON.stringify(nodes.map(({ id }) => id));
    const edges = db.prepare(`
      SELECT source,target,kind FROM edges
      WHERE source IN (SELECT value FROM json_each(?)) AND target IN (SELECT value FROM json_each(?))
      ORDER BY kind,source,target
    `).all(keys, keys);
    return { focus: root ? root.id : null, nodes, edges };
  }
}
