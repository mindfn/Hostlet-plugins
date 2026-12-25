import { rmSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { MemoryDoc, MemorySearchFilters, MemoryOrigin } from 'hostlet/sdk';
import type { Catalog } from './catalog.ts';
import { appendConsumption, attachConsumption, consumption, type ConsumptionEvent } from './consumption.ts';
import { edgeKinds, passages, structural, words } from './model.ts';
import type { EdgeKind, Entity, EntityNotesScope, EntityView, Family } from './model.ts';
import { type Anchors, changedBindings, Postings, SeedIndex, seeds } from './projection.ts';
import { immediate, publishDocuments, publishEntityMentions, recoverEntityMentionProjections } from './entity/publish-entity-mentions.ts';
import { sourceRevision } from './entity/entity-mention-generation-fence.ts';
import { SCHEMA } from './schema.ts';
import { search } from './search.ts';
import type { IndexRow, SearchVectorQuery } from './search.ts';
import { countVectors, pendingVectors, saveVectors } from './vector-store.ts';
import type { VectorEntry } from './vector-store.ts';

export type Facts = { people: EntityView[]; entities: Entity[] };
type Item = { id: string; family: Family; doc: MemoryDoc };
type Positioned = { id: number; item: string; body: string; tokens: string; heading: string; line: number; endLine: number };
export type GraphNode = { id: string; kind: 'entity' | 'document'; type: string; label: string; text: string; source?: MemoryOrigin };
export type EntityNoteRow = {
  id: string; topicId: string | null; topicPath: string[]; title: string; text: string;
  tags: string[]; who: string; version: number; createdAt: number; updatedAt: number; origin: MemoryOrigin;
};

const VERSION = 4;
// Membership is already indexed by items.topic_id. Keep it out of the generic
// search expansion so a matching summary never drags in unrelated siblings.
const membership = `SELECT id AS source, 'topic:' || topic_id AS target, 'belongs' AS kind FROM items
  WHERE family='corpus' AND state='active' AND topic_id IS NOT NULL
    AND (kind IN ('note','file','message') OR id='page:' || topic_id || ':works')`;
const topicKey = (id: string) => id.replace(/^page:(top_[\w-]+):summary$/, 'topic:$1');
const hubKeys = (id: string) => id.startsWith('topic:') ? [id, 'page:' + id.slice(6) + ':summary'] : [id];
const encoded = (facts: Facts) => JSON.stringify(facts);

export class Store {
  private db!: DatabaseSync;
  private readDb?: DatabaseSync;
  private filename = '';
  private facts!: Facts;
  private catalog!: Catalog;
  private sent?: Catalog;
  private totals = { entities: 0, automatic: 0, aliases: 0 };
  private registry!: SeedIndex;
  private anchors!: Anchors;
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

  async open(filename: string, facts: Facts) {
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
    const { people, entities } = JSON.parse(String(row.snapshot)) as Facts;
    this.facts = { people, entities };
    this.prepareProjection();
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
  }

  load(docs: MemoryDoc[]) {
    immediate(this.db, () => {
      this.write(docs.map((doc) => ({ id: doc.id, doc, family: 'corpus' })));
      this.db.exec('UPDATE memory_source_revision SET revision=revision+1 WHERE id=1');
    });
  }

  async finish(facts: Facts) {
    this.facts = facts;
    this.prepareProjection();
    const scope = { entityIds: [...this.catalog.entities.keys()], docAnchors: [] };
    await publishEntityMentions(this.db, this.filename, { kind: 'rebuild', facts }, scope,
      sourceRevision(this.db), () => {
        this.saveFacts();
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
      const parts = passages(doc);
      put.run(id, family, doc.kind, doc.topicId, doc.state, doc.createdAt, doc.fingerprint, JSON.stringify(doc), parts.length);
      for (const entry of seeds(doc)) {
        contribute.run(id, entry.id, entry.type, entry.name, entry.aliases[0] ?? null);
      }
      if (doc.state === 'active') for (const edge of structural(doc)) link.run(id, edge.target, edge.kind, edge.target);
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

  private async edit(ids: Set<string>, docs: MemoryDoc[], facts?: Facts) {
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

  async updateFacts(facts: Facts) {
    if (!this.ready || encoded(facts) === encoded(this.facts)) return;
    await this.edit(new Set(), [], facts);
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

  entityNotes(id: string, opts: { limit: number; offset: number; scope: EntityNotesScope }): {
    global: { total: number; items: EntityNoteRow[] };
    topic: { total: number; items: EntityNoteRow[] };
  } {
    const entity = this.catalog.get(id);
    if (!entity || entity.state !== 'active') {
      return { global: { total: 0, items: [] }, topic: { total: 0, items: [] } };
    }
    const exactMap = new Map<string, string[]>();
    const queries = new Set<string>();
    for (const label of [entity.name, ...entity.aliases]) {
      const exact = words(label, false);
      if (!exact.length) continue;
      const key = exact.join(' ');
      if (!exactMap.has(key)) exactMap.set(key, exact);
      queries.add('body : "' + key.replaceAll('"', '""') + '"');
      const searchable = words(label, true);
      if (searchable.length) {
        queries.add('{title tree_meta} : "' + searchable.join(' ').replaceAll('"', '""') + '"');
      }
    }
    const phrases = [...exactMap.values()];
    if (!phrases.length) return { global: { total: 0, items: [] }, topic: { total: 0, items: [] } };

    const find = this.reader().prepare(`
      SELECT DISTINCT m.id, m.doc
      FROM words JOIN passages p ON p.id = words.rowid JOIN items m ON m.id = p.item
      WHERE words MATCH ? AND m.family = 'corpus' AND m.kind = 'note' AND m.state = 'active'
    `);
    const hasPhrase = (tokens: string[], phrase: string[]) =>
      tokens.some((token, i) => token === phrase[0] && phrase.every((word, j) => tokens[i + j] === word));
    const matchesDoc = (doc: MemoryDoc) => {
      const fields = [doc.title, doc.text, ...doc.tags].filter(Boolean).map((raw) => words(raw, false));
      return fields.some((tokens) => phrases.some((phrase) => hasPhrase(tokens, phrase)));
    };

    const matched = new Map<string, MemoryDoc>();
    const checked = new Set<string>();
    for (const query of queries) {
      for (const row of find.iterate(query) as Iterable<{ id: string; doc: string }>) {
        if (checked.has(row.id)) continue;
        checked.add(row.id);
        const doc = JSON.parse(row.doc) as MemoryDoc;
        if (matchesDoc(doc)) matched.set(row.id, doc);
      }
    }

    const globalNotes: EntityNoteRow[] = [];
    const topicNotes: EntityNoteRow[] = [];
    for (const doc of matched.values()) {
      const row: EntityNoteRow = {
        id: doc.id,
        topicId: doc.topicId,
        topicPath: doc.topicPath,
        title: doc.title,
        text: doc.text,
        tags: doc.tags,
        who: doc.who,
        version: doc.version ?? 1,
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt,
        origin: doc.origin,
      };
      if (doc.topicId === null) globalNotes.push(row);
      else topicNotes.push(row);
    }
    const byRecent = (a: EntityNoteRow, b: EntityNoteRow) =>
      b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.id.localeCompare(b.id);
    globalNotes.sort(byRecent);
    topicNotes.sort(byRecent);
    const start = Math.max(0, opts.offset);
    const end = start + Math.max(1, opts.limit);
    return {
      global: { total: globalNotes.length, items: opts.scope === 'topic' ? [] : globalNotes.slice(start, end) },
      topic: { total: topicNotes.length, items: opts.scope === 'global' ? [] : topicNotes.slice(start, end) },
    };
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
    return { patch, stats: {
      available: true, documents: counts.documents!, passages: counts.passages!,
      ...this.totals,
      edges: { total: Object.values(byKind).reduce((sum, n) => sum + n, 0), byKind },
      indexBytes: statSync(this.filename).size,
    } };
  }

  orphans() {
    const related = this.reader().prepare('SELECT 1 FROM entity_mentions WHERE entity=? LIMIT 1');
    return [...this.catalog.entities.values()].filter(({ id, state }) => state === 'active' && !related.get(id))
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
      return { id: row.id, kind: 'document', type: doc.kind,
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
