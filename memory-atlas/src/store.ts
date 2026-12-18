import { rmSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { MemoryDoc, MemorySearchFilters, MemoryOrigin, resolveSource } from 'hostlet/sdk';
import type { Catalog } from './catalog.ts';
import { appendConsumption, attachConsumption, consumption, type ConsumptionEvent } from './consumption.ts';
import { edgeKinds, matchesOrigin, passages, structural, words } from './model.ts';
import type { EdgeKind, Entity, EntityView, Family, Profile, TimelineEvent } from './model.ts';
import { type Anchors, changedBindings, Postings, SeedIndex, seeds } from './projection.ts';
import { immediate, publishDocuments, publishEntityMentions, recoverEntityMentionProjections } from './entity/publish-entity-mentions.ts';
import { sourceRevision } from './entity/entity-mention-generation-fence.ts';
import { SCHEMA } from './schema.ts';
import { search } from './search.ts';
import type { IndexRow, SearchVectorQuery } from './search.ts';
import { countVectors, pendingVectors, saveVectors } from './vector-store.ts';
import type { VectorEntry } from './vector-store.ts';

type Target = ReturnType<typeof resolveSource>;
export type Facts = { people: EntityView[]; entities: Entity[]; profiles: Profile[]; events: TimelineEvent[] };
type Item = { id: string; family: Family; doc: MemoryDoc };
type Positioned = { id: number; item: string; body: string; tokens: string; heading: string; line: number; endLine: number };
export type GraphNode = { id: string; kind: 'entity' | 'document' | 'profile' | 'event'; type: string; label: string; text: string; source?: MemoryOrigin };
export type Snapshot = Facts & { sources: Map<string, Target> };

function factItem(record: Profile | TimelineEvent, original: MemoryDoc | undefined, catalog: Catalog, target: Target): Item | undefined {
  if (!target) return;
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

const VERSION = 4;
// Membership is already indexed by items.topic_id. Keep it out of the generic
// search expansion so a matching summary never drags in unrelated siblings.
const membership = `SELECT id AS source, 'topic:' || topic_id AS target, 'belongs' AS kind FROM items
  WHERE family='corpus' AND state='active' AND topic_id IS NOT NULL
    AND (kind IN ('note','file','message') OR id='page:' || topic_id || ':works')`;
const topicKey = (id: string) => id.replace(/^page:(top_[\w-]+):summary$/, 'topic:$1');
const hubKeys = (id: string) => id.startsWith('topic:') ? [id, 'page:' + id.slice(6) + ':summary'] : [id];
const encoded = (facts: Snapshot) => JSON.stringify({ ...facts, sources: [...facts.sources] });

export class Store {
  private db!: DatabaseSync;
  private readDb?: DatabaseSync;
  private filename = '';
  private facts!: Snapshot;
  private catalog!: Catalog;
  private sent?: Catalog;
  private totals = { entities: 0, automatic: 0, aliases: 0 };
  private registry!: SeedIndex;
  private anchors!: Anchors;
  private readonly origins = new Map<string, MemoryOrigin>();
  private ready = false;

  private connect() {
    this.db = new DatabaseSync(this.filename);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA cache_size=-65536; PRAGMA synchronous=NORMAL');
    attachConsumption(this.db, this.filename, true);
  }

  private openReader() {
    this.closeReader();
    const reader = new DatabaseSync(this.filename, { readOnly: true, timeout: 5000 });
    reader.exec('PRAGMA cache_size=-32768');
    attachConsumption(reader, this.filename, false);
    this.readDb = reader;
  }

  private closeReader() {
    if (this.readDb) {
      try { this.readDb.close(); } catch { /* ignore */ }
      this.readDb = undefined;
    }
  }

  canRead(): boolean { return this.ready && !!this.readDb; }

  private reader(): DatabaseSync {
    if (this.readDb) return this.readDb;
    return this.db;
  }

  async open(filename: string, facts: Snapshot) {
    this.filename = filename;
    this.connect();
    this.ready = this.db.prepare('PRAGMA user_version').get()?.user_version === VERSION;
    if (this.ready) {
      await recoverEntityMentionProjections(this.db);
      this.restore();
      this.openReader();
      await this.updateFacts(facts);
    }
  }

  close() {
    this.ready = false;
    this.closeReader();
    this.db?.close();
  }

  private restore() {
    const row = this.db.prepare('SELECT snapshot FROM facts').get()!;
    const data = JSON.parse(String(row.snapshot));
    this.facts = { ...data, sources: new Map(data.sources) };
    this.prepareProjection();
    this.origins.clear();
    for (const { id, doc } of this.db.prepare("SELECT id,doc FROM items WHERE family<>'corpus'").iterate()) {
      this.origins.set(String(id), JSON.parse(String(doc)).origin);
    }
  }

  private prepareProjection() {
    this.registry = new SeedIndex(this.db);
    this.catalog = this.registry.build(this.facts);
    this.anchors = this.registry.anchors(this.catalog);
  }

  fingerprints(): Map<string, string> {
    const rows = this.reader().prepare("SELECT id, fingerprint FROM items WHERE family = 'corpus'").all() as { id: string; fingerprint: string }[];
    return new Map(rows.map(({ id, fingerprint }) => [id, fingerprint]));
  }

  // The file is a disposable projection. An interrupted load stays at version zero.
  begin() {
    this.ready = false;
    this.closeReader();
    this.db.close();
    rmSync(this.filename, { force: true });
    rmSync(this.filename + '-wal', { force: true });
    rmSync(this.filename + '-shm', { force: true });
    this.connect();
    this.db.exec(SCHEMA);
    this.origins.clear();
  }

  load(docs: MemoryDoc[]) {
    immediate(this.db, () => {
      this.write(docs.map((doc) => ({ id: doc.id, doc, family: 'corpus' })));
      this.db.exec('UPDATE memory_source_revision SET revision=revision+1 WHERE id=1');
    });
  }

  async finish(facts: Snapshot) {
    this.facts = facts;
    this.prepareProjection();
    const scope = { entityIds: [...this.catalog.entities.keys()], docAnchors: [] };
    await publishEntityMentions(this.db, this.filename, { kind: 'rebuild', facts }, scope,
      sourceRevision(this.db), () => {
        this.saveFacts();
        this.projectFacts();
        this.db.exec('PRAGMA user_version=' + VERSION);
      });
    this.ready = true;
    this.openReader();
  }

  private write(items: Item[]) {
    const db = this.db;
    const put = db.prepare(`
      INSERT INTO items (id,family,kind,topic_id,state,created_at,fingerprint,doc,parts) VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,topic_id=excluded.topic_id,state=excluded.state,
        created_at=excluded.created_at,fingerprint=excluded.fingerprint,doc=excluded.doc,parts=excluded.parts
    `);
    const contribute = db.prepare(`INSERT INTO seeds (item,id,type,name,alias) VALUES (?,?,?,?,?)
      ON CONFLICT(item,id) DO UPDATE SET variants=variants+1 WHERE excluded.type='tool'`);
    const link = db.prepare(`INSERT OR IGNORE INTO relations (source,target,kind,visible)
      VALUES (?,?,?,EXISTS(SELECT 1 FROM items WHERE id=? AND family='corpus'))`);
    const passage = db.prepare('INSERT INTO passages (item, heading, start_line, end_line, body, tokens) VALUES (?, ?, ?, ?, ?, ?)');
    const index = db.prepare('INSERT INTO words (rowid, title, tree_meta, digest, body) VALUES (?, ?, ?, ?, ?)');
    const tokenText = (raw: string) => words(raw).join(' ');
    for (const { id, family, doc } of items) {
      const metadata = tokenText([...doc.topicPath, ...doc.tags, doc.who, doc.origin.doc ?? ''].join(' '));
      const parts = passages(family === 'corpus' ? doc : { ...doc, kind: 'note' });
      put.run(id, family, doc.kind, doc.topicId, doc.state, doc.createdAt, doc.fingerprint, JSON.stringify(doc), parts.length);
      if (family === 'corpus') {
        for (const entry of seeds(doc)) {
          contribute.run(id, entry.id, entry.type, entry.name, entry.aliases[0] ?? null);
        }
        if (doc.state === 'active') for (const edge of structural(doc)) link.run(id, edge.target, edge.kind, edge.target);
      }
      for (const part of parts) {
        const row = passage.run(id, part.heading, part.line, part.endLine, part.body, part.tokens.join(' '));
        const digest = part.heading || part.body.split(/[。！!？?\n]/, 1)[0]?.slice(0, 256) || doc.title;
        index.run(row.lastInsertRowid, tokenText(doc.title + ' ' + part.heading), metadata, tokenText(digest), part.tokens.join(' '));
      }
    }
  }

  upsert(docs: MemoryDoc[]) {
    const byId = new Map(docs.map((doc) => [doc.id, doc]));
    return this.edit(new Set(byId.keys()), [...byId.values()]);
  }

  remove(ids: string[]) { return this.edit(new Set(ids), []); }

  removeTopic(topicId: string) {
    const rows = this.db.prepare("SELECT id FROM items WHERE topic_id=? AND family='corpus'").all(topicId);
    return this.remove(rows.map(({ id }) => String(id)));
  }

  private async edit(ids: Set<string>, docs: MemoryDoc[], facts?: Snapshot) {
    if (!ids.size && !facts) return;
    const db = this.db;
    const revision = sourceRevision(db);
    try {
      const changed = facts !== undefined || this.registry.refresh(db, ids, docs);
      const catalog = changed ? this.registry.build(facts ?? this.facts, this.catalog) : this.catalog;
      const anchors = changed ? this.registry.anchors(catalog) : this.anchors;
      const bindings = changed ? changedBindings(this.catalog, catalog, this.anchors, anchors) : [];
      const apply = (generation: number) => {
        if (facts) {
          this.facts = facts;
          this.saveFacts();
        }
        this.catalog = catalog;
        this.anchors = anchors;
        if (ids.size) this.refreshDocuments(ids, docs, generation);
        this.projectFacts(changed ? undefined : ids);
      };
      const docAnchors = [...ids];
      if (bindings.length) {
        const entityIds = bindings.map(({ id }) => id);
        await publishEntityMentions(db, this.filename, { kind: 'entities', bindings, written: docAnchors },
          { entityIds, docAnchors }, revision, apply);
      } else {
        publishDocuments(db, docAnchors, revision, apply);
      }
    } catch (error) {
      this.restore();
      throw error;
    }
  }

  private refreshDocuments(ids: Set<string>, docs: MemoryDoc[], generation: number) {
    const db = this.db;
    const previous = db.prepare(`SELECT count(*) AS n FROM entity_mentions WHERE first_hit=1
      AND item IN (SELECT value FROM json_each(?))`).get(JSON.stringify([...ids]));
    const remove = db.prepare("DELETE FROM items WHERE id=? AND family='corpus'");
    const oldText = db.prepare("SELECT json_extract(doc, '$.text') AS text FROM items WHERE id=? AND family='corpus'");
    const dropVector = db.prepare('DELETE FROM item_vectors WHERE item=?');
    const keepVector = db.prepare('UPDATE item_vectors SET fingerprint=? WHERE item=?');
    const clear = [
      db.prepare('DELETE FROM entity_mention_rows WHERE item=?'), db.prepare('DELETE FROM relations WHERE source=?'),
      db.prepare('DELETE FROM seeds WHERE item=?'), db.prepare('DELETE FROM passages WHERE item=?'),
    ];
    const docById = new Map(docs.map((doc) => [doc.id, doc]));
    for (const id of ids) {
      const next = docById.get(id);
      if (next) {
        // Keep existing vector if body text is unchanged and active; otherwise invalidate for background re-embed.
        const prior = oldText.get(id) as { text?: string } | undefined;
        if (next.state !== 'active' || prior?.text !== next.text) dropVector.run(id);
        else keepVector.run(next.fingerprint, id);
        // Replacing the item itself would briefly invalidate every incoming thread and chat link.
        for (const statement of clear) statement.run(id);
      } else {
        remove.run(id);
      }
    }
    const postings = new Postings(db, undefined, generation);
    if (docs.length) {
      this.write(docs.map((doc) => ({ id: doc.id, doc, family: 'corpus' })));
      postings.documents(this.catalog, this.anchors, ids);
    }
    db.prepare("UPDATE counts SET n=n+? WHERE key='mentions'").run(postings.count - Number(previous!.n));
  }

  private saveFacts() {
    this.db.exec('DELETE FROM facts');
    this.db.prepare('INSERT INTO facts VALUES (?)').run(encoded(this.facts));
  }

  async updateFacts(facts: Snapshot) {
    if (!this.ready || encoded(facts) === encoded(this.facts)) return;
    await this.edit(new Set(), [], facts);
  }

  private projectFacts(changed?: Set<string>) {
    const db = this.db;
    const records = [...this.facts.profiles, ...this.facts.events];
    if (!changed) {
      const current = new Set(records.map((record) => record.id));
      for (const key of this.origins.keys()) if (!current.has(key)) {
        db.prepare("DELETE FROM items WHERE id=? AND family<>'corpus'").run(key);
        this.origins.delete(key);
      }
    }
    for (const record of records) {
      const target = this.facts.sources.get(record.id);
      if (changed && (!target || !changed.has(target.id))) continue;
      const row = target && db.prepare("SELECT doc FROM items WHERE id=? AND family='corpus'").get(target.id);
      const item = factItem(record, row && JSON.parse(String(row.doc)), this.catalog, target);
      const previous = db.prepare("SELECT doc FROM items WHERE id=? AND family<>'corpus'").get(record.id);
      if (previous?.doc !== JSON.stringify(item?.doc)) {
        if (previous) db.prepare('DELETE FROM items WHERE id=?').run(record.id);
        if (item) this.write([item]);
      }
      if (!item) { this.origins.delete(record.id); continue; }
      this.origins.set(record.id, item.doc.origin);
      const targets = new Set<string>();
      const names = 'subject' in record ? [record.subject] : [record.who, ...record.entities];
      if (record.state === 'active') for (const [i, name] of names.entries()) {
        const entity = this.catalog.resolve(name, i ? undefined : 'person');
        if (entity) targets.add(entity.id);
      }
      for (const { target } of db.prepare('SELECT target FROM relations WHERE source=?').all(record.id)) {
        if (!targets.delete(String(target))) db.prepare('DELETE FROM relations WHERE source=? AND target=?').run(record.id, String(target));
      }
      for (const id of targets) db.prepare("INSERT INTO relations VALUES (?,?,'about',1)").run(record.id, id);
    }
  }

  pendingVectors(model: string, limit: number) {
    if (!this.ready) return [];
    return pendingVectors(this.reader(), model, limit);
  }

  saveVectors(model: string, entries: VectorEntry[]) {
    if (!this.ready) return 0;
    return saveVectors(this.db, model, entries);
  }

  vectorCount(model: string): number {
    if (!this.ready) return 0;
    return countVectors(this.reader(), model);
  }

  search(query: string, opts: MemorySearchFilters, vectorQuery?: SearchVectorQuery) {
    return search(this.reader(), this.catalog, query, opts, vectorQuery);
  }

  consume(event: ConsumptionEvent) { appendConsumption(this.db, event); }

  consumption(id: string, version?: number) {
    return consumption(this.reader(), id, version);
  }

  mentions(id: string, limit: number) {
    const rows = this.reader().prepare(`
      SELECT p.body, p.heading, p.start_line AS line, p.end_line AS endLine, p.item AS docId, m.doc
      FROM entity_mentions e JOIN passages p ON e.passage=p.id JOIN items m ON e.item=m.id
      WHERE e.entity=? ORDER BY m.created_at DESC,m.id,p.start_line LIMIT ?
    `).all(id, limit) as (Pick<Positioned, 'body' | 'heading' | 'line' | 'endLine'> & { docId: string; doc: string })[];
    return rows.map(({ docId, doc, body, heading, line, endLine }) => {
      const { origin } = JSON.parse(doc) as MemoryDoc;
      return { docId, entityId: id, line, endLine, heading: heading || undefined, excerpt: body.slice(0, 180), source: origin };
    });
  }

  snapshot() {
    if (!this.ready) return;
    const patch = this.sent !== this.catalog ? this.catalog.patch(this.sent) : undefined;
    this.sent = this.catalog;
    const counts = Object.fromEntries(this.reader().prepare('SELECT key,n FROM counts').all().map((row) => [String(row.key), Number(row.n)]));
    const byKind = Object.fromEntries(edgeKinds.map((kind) => [kind, counts[kind]])) as Record<EdgeKind, number>;
    if (patch) {
      const active = [...this.catalog.entities.values()].filter(({ state }) => state === 'active');
      this.totals = {
        entities: active.length, automatic: active.filter((entity) => entity.automatic).length,
        aliases: active.reduce((sum, entity) => sum + entity.aliases.length, 0),
      };
    }
    return { patch, origins: this.origins, stats: {
      available: true, documents: counts.documents!, passages: counts.passages!,
      ...this.totals,
      profiles: this.facts.profiles.filter(({ state }) => state === 'active').length,
      events: this.facts.events.filter(({ state }) => state === 'active').length,
      edges: { total: Object.values(byKind).reduce((sum, n) => sum + n, 0), byKind },
      indexBytes: statSync(this.filename).size,
    } };
  }

  orphans() {
    const related = this.reader().prepare("SELECT 1 FROM entity_mentions WHERE entity=? UNION ALL SELECT 1 FROM relations WHERE target=? AND kind='about' LIMIT 1");
    return [...this.catalog.entities.values()].filter(({ id, state }) => state === 'active' && !related.get(id, id))
      .map(({ id, name }) => ({ id, name }));
  }

  graph(focus: string | undefined, depth: number, limit: number) {
    const catalog = this.catalog, db = this.reader();
    const get = db.prepare('SELECT id,family,doc FROM items WHERE id=? AND state=?');
    const node = (id: string): GraphNode | undefined => {
      const entity = catalog.resolve(id);
      if (entity) return { id: entity.id, kind: 'entity', type: entity.type, label: entity.name, text: entity.summary };
      const summary = hubKeys(id)[1];
      const row = ((summary && get.get(summary, 'active')) || get.get(id, 'active')) as IndexRow | undefined;
      if (!row) return undefined;
      const doc = JSON.parse(row.doc) as MemoryDoc;
      return { id: row.id, kind: row.family === 'corpus' ? 'document' : row.family, type: doc.kind,
        label: row.id === summary ? (doc.topicPath.at(-1) ?? doc.title) + ' · 摘要'
          : doc.title || doc.text.slice(0, 55).replace(/\s+/g, ' '),
        text: doc.text.slice(0, 240), source: doc.origin };
    };
    const alias = focus && catalog.resolve(focus);
    const root = focus && node(alias ? alias.id : /^top_/.test(focus) ? 'topic:' + focus : topicKey(focus));
    const select = db.prepare(`
      WITH focus AS (SELECT value FROM json_each(?)), adjacent AS (
        SELECT target AS node,kind FROM edges WHERE source IN focus UNION ALL
        SELECT source,kind FROM edges WHERE target IN focus UNION ALL
        SELECT target,'hub' FROM (${membership} AND id=?) UNION ALL
        SELECT source,kind FROM (${membership} AND topic_id=?)
      )
      SELECT node FROM adjacent GROUP BY node
      ORDER BY max(kind IN ('hub','parent','topic_ref')) DESC, count(*) DESC, node LIMIT ?
    `);
    const ids = new Set<string>();
    if (root) {
      ids.add(topicKey(root.id));
      let level = [...ids];
      for (let hop = 0; hop < depth && ids.size < limit; hop++) {
        const next: string[] = [];
        for (const id of level) {
          const keys = JSON.stringify(hubKeys(id));
          const topic = id.startsWith('topic:') ? id.slice(6) : null;
          for (const row of select.all(keys, id, topic, limit)) {
            const neighbor = topicKey(String(row.node));
            if (ids.size >= limit) break;
            if (!ids.has(neighbor)) { ids.add(neighbor); next.push(neighbor); }
          }
        }
        level = next;
      }
    } else if (!focus) {
      const top = db.prepare(`
        WITH e AS MATERIALIZED (SELECT source, target FROM edges UNION ALL SELECT source,target FROM (${membership}))
        SELECT node,count(*) AS degree FROM (SELECT source AS node FROM e UNION ALL SELECT target AS node FROM e)
        GROUP BY node ORDER BY degree DESC,node LIMIT ?
      `).all(limit) as { node: string }[];
      top.forEach(({ node }) => ids.add(topicKey(node)));
    }
    const nodes = [...ids].flatMap((id) => node(id) ?? []);
    const shown = new Map(nodes.map(({ id }) => [topicKey(id), id]));
    const keys = JSON.stringify([...shown.keys()].flatMap(hubKeys));
    const edges = db.prepare(`
      SELECT source,target,kind FROM (SELECT * FROM edges UNION ALL ${membership})
      WHERE source IN (SELECT value FROM json_each(?)) AND target IN (SELECT value FROM json_each(?))
      ORDER BY kind,source,target
    `).all(keys, keys).map(({ source, target, kind }) => ({
      source: shown.get(topicKey(String(source)))!, target: shown.get(topicKey(String(target)))!, kind,
    })).filter(edge => edge.source !== edge.target);
    return { focus: root ? root.id : null, nodes, edges };
  }
}
