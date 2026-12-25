import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { MemoryDoc } from 'hostlet/sdk';
import { AtlasIndex } from '../src/indexer.ts';
import {
  assertCurrentMentionGeneration,
  assertSourceRevision,
  EntityMentionProjectionConflictError,
  sourceRevision,
} from '../src/entity/entity-mention-generation-fence.ts';
import { seed } from '../src/model.ts';
import type { Facts } from '../src/store.ts';

function message(id: string, text: string, extra: Partial<MemoryDoc> = {}): MemoryDoc {
  return { id, kind: 'message', topicId: 'top_a', topicPath: [], title: '', text, who: 'Aster',
    createdAt: 1, updatedAt: 1, state: 'active', tags: [], fingerprint: text,
    origin: { topicId: 'top_a', messageId: id, url: '#' + id }, ...extra };
}

async function* stream(items: MemoryDoc[]) { yield* items; }

async function fixture(run: (index: AtlasIndex, facts: Facts, dir: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-projection-'));
  const facts: Facts = { people: [], entities: [] };
  const index = new AtlasIndex(() => facts);
  try {
    await index.open({ dir, changed() {} });
    assert.equal(index.needsRebuild(), true);
    await run(index, facts, dir);
  } finally {
    await index.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function inspect(dir: string, sql: string) {
  const db = new DatabaseSync(join(dir, 'index.db'));
  try { db.exec(sql); } finally { db.close(); }
}

function projection(dir: string) {
  const db = new DatabaseSync(join(dir, 'index.db'), { readOnly: true });
  try {
    return {
      mentions: db.prepare(`SELECT e.item,e.entity,p.start_line FROM entity_mentions e
        JOIN passages p ON p.id=e.passage AND p.item=e.item ORDER BY 1,2,3`).all(),
      edges: db.prepare('SELECT * FROM edges ORDER BY 1,2,3').all(),
      counts: db.prepare('SELECT * FROM counts ORDER BY key').all(),
    };
  } finally { db.close(); }
}

test('optional read accounting does not send to a missing worker or uninitialized database', async () => {
  const event = { action: 'get' as const, actor: 'mem_a', at: 1, items: { note_1: null } };
  const index = new AtlasIndex(() => ({ people: [], entities: [] }));
  await index.consume(event);
  await fixture(async opening => { await opening.consume(event); });
});

test('summary hubs follow the live topic hierarchy, material and message membership without a rebuild', async () => {
  await fixture(async index => {
    const hub = 'page:top_a:summary';
    const topic = (topicId: string) => message('topic:' + topicId, topicId, { topicId, title: 'Project ' + topicId, kind: 'topic' });
    const summary = message(hub, 'Current policy', { kind: 'page', topicPath: ['Rollout'],
      origin: { topicId: 'top_a', doc: 'summary.md', url: '#summary', resource: 'res:topic/top_a/summary.md' } });
    const first = message('msg_1', 'lostprobe ' + 'evidence '.repeat(55));
    const second = message('msg_2', 'lostprobe second ' + 'context '.repeat(33) + 'tailprobe');
    const docs = [
      { ...topic('top_a'), meta: { parentId: 'top_b', topicRefs: ['top_c'] } }, topic('top_b'), topic('top_c'),
      message('page:top_b:summary', 'Parent', { topicId: 'top_b', kind: 'page' }),
      first, second, message('note_observation', 'note', { kind: 'note' }),
      message('file:top_a:artifacts/test.md', 'file', { kind: 'file', title: 'Test',
        origin: { topicId: 'top_a', doc: 'artifacts/test.md', url: '#file' } }),
      message('page:top_a:works', 'outputs', { kind: 'page' }),
      message('note_global', 'global', { topicId: null, kind: 'note' }),
    ];
    await index.rebuild(stream(docs));
    assert.equal((await index.graph('top_a', 1, 20)).focus, 'topic:top_a');
    await index.upsert([summary]);
    const graph = await index.graph('top_a', 1, 20);
    assert.equal(graph.focus, hub);
    assert.equal(graph.nodes.find(n => n.id === hub)?.source?.doc, 'summary.md');
    assert.equal(graph.nodes.some(n => n.id === 'topic:top_a'), false);
    assert.ok(graph.edges.some(e => e.kind === 'parent' && e.source === hub && e.target === 'page:top_b:summary'));
    assert.ok(graph.edges.some(e => e.kind === 'topic_ref' && e.source === hub && e.target === 'topic:top_c'));
    assert.deepEqual(graph.edges.filter(e => e.kind === 'belongs' && e.target === hub).map(e => e.source).sort(),
      ['file:top_a:artifacts/test.md', 'msg_1', 'msg_2', 'note_observation', 'page:top_a:works']);
    assert.ok((await index.graph('msg_1', 1, 2)).nodes.some(n => n.id === hub));
    assert.equal((await index.graph(hub, 1, 3)).focus, hub);
    const find = () => index.search('lostprobe', { limit: 2, kinds: ['message'] });
    const hits = (await find()).hits;
    assert.equal(hits.length, 2);
    assert.equal(hits.filter(h => h.match?.text?.includes('Current policy')).length, 1);
    assert.ok(hits[0]!.match!.text!.length <= 300);
    assert.match(hits[0]!.match!.text!, /res:topic\/top_a\/summary\.md/);
    const late = await index.search('tailprobe', { limit: 1, kinds: ['message'] });
    assert.match(late.hits[0]!.match!.text!, /tailprobe[\s\S]*Current policy/);
    assert.equal(hits[0]!.origin.messageId, hits[0]!.id);
    assert.ok((await index.search('lostprobe', { limit: 2, mode: 'lexical' })).hits.every(h => !h.match?.text?.includes('Current policy')));
    await index.upsert([{ ...summary, text: 'Replacement' }]);
    assert.match((await find()).hits[0]!.match!.text!, /Replacement/);
    await index.remove([hub]);
    assert.equal((await index.graph('msg_2', 1, 2)).edges[0]?.target, 'topic:top_a');
    assert.ok((await find()).hits.every(h => !h.match?.text?.includes('Replacement')));
  });
});

test('only equal Atlas scores move by citations then reads, with protected slots and append-only history', async () => {
  await fixture(async (index, _facts, dir) => {
    const ids = ['msg_a', 'msg_b', 'msg_c', 'msg_d', 'msg_e'];
    const seed = message('msg_seed', 'tieterm ' + ids.map(id => '#chat-top_a/' + id).join(' '));
    const docs = [seed, ...ids.map((id, i) => message(id, 'neighbor', {
      tags: i === 1 ? ['准则'] : i === 3 ? ['宪法'] : [],
    }))];
    await index.rebuild(stream(docs));
    const order = async () => (await index.search('tieterm', { limit: 8 })).hits.map(h => h.id);
    assert.deepEqual(await order(), [seed.id, ...ids]);
    await index.consume({ action: 'search', actor: 'mem_a', items: { msg_e: null }, at: 1 });
    assert.deepEqual(await order(), [seed.id, ...ids]);
    await index.consume({ action: 'get', actor: 'mem_a', items: { msg_c: null }, at: 1 });
    await index.consume({ action: 'get', actor: 'mem_b', items: { msg_c: null }, at: 1 });
    assert.equal((await index.consumption('msg_c')).get, 2);
    assert.deepEqual(await order(), [seed.id, 'msg_c', 'msg_b', 'msg_a', 'msg_d', 'msg_e']);
    await index.consume({ action: 'cite', actor: 'mem_b', items: { msg_e: null, msg_absent: null }, at: 1, source: 'msg_ref' });
    await index.consume({ action: 'cite', actor: 'mem_a', items: { msg_e: null }, at: 2, source: 'msg_ref' });
    assert.equal((await index.consumption('msg_e')).cite, 1);
    assert.equal((await index.consumption('msg_absent')).cite, 0);
    assert.deepEqual(await order(), [seed.id, 'msg_e', 'msg_b', 'msg_c', 'msg_d', 'msg_a']);
    const log = new DatabaseSync(join(dir, 'consumption.db'));
    try {
      assert.equal(log.prepare('SELECT count(*) AS n FROM consumption').get()!.n, 4);
      assert.equal(log.prepare("SELECT actor FROM consumption WHERE source='msg_ref'").get()!.actor, 'mem_b');
      // A previous release omits actor. Its citations still count and break ties globally.
      log.exec("INSERT INTO consumption(item,action,at,source,version) VALUES ('msg_a','cite',3,'msg_old',NULL)");
      assert.equal(log.prepare("SELECT actor FROM consumption WHERE source='msg_old'").get()!.actor, null);
    } finally { log.close(); }
    assert.equal((await index.consumption('msg_a')).cite, 1);
    assert.deepEqual(await order(), [seed.id, 'msg_a', 'msg_b', 'msg_e', 'msg_d', 'msg_c']);
  });
});

test('ordinary writes only replace their own postings, and read paths never repair the index', async () => {
  await fixture(async (index, facts, dir) => {
    facts.entities.push(seed('concept', 'manual', 'Stable'));
    const original = message('msg_a', 'Orchid', { tags: ['stable'] });
    const other = message('msg_b', 'Stable', { meta: { replyTo: 'msg_a' } });
    await index.rebuild(stream([other, original]));
    inspect(dir, `
      CREATE TRIGGER guard_postings BEFORE DELETE ON entity_mention_rows WHEN old.item='msg_b'
      BEGIN SELECT RAISE(ABORT,'unrelated posting'); END;
      CREATE TRIGGER guard_links BEFORE DELETE ON relations WHEN old.source='msg_b'
      BEGIN SELECT RAISE(ABORT,'unrelated edge'); END;
      CREATE TRIGGER guard_visibility BEFORE UPDATE OF visible ON relations WHEN old.source='msg_b'
      BEGIN SELECT RAISE(ABORT,'target still present'); END;
    `);
    await index.upsert([{ ...original, text: 'Revised' }]);
    await index.upsert([message('msg_c', 'ephemeral')]);
    await index.remove(['msg_c']);
    assert.equal((await index.search('Revised', { limit: 3 })).hits[0]?.id, 'msg_a');
    assert.equal((await index.overview()).edges.byKind.thread, 1);
    assert.equal(index.status().state, 'ready');
    assert.ok((await index.graph('msg_a', 1, 10)).nodes.some(({ id }) => id === 'msg_b'));
    inspect(dir, 'DROP TRIGGER guard_visibility');
    await index.remove(['msg_a']);
    assert.equal((await index.overview()).edges.byKind.thread, 0);
    await index.upsert([original]);
    assert.equal((await index.overview()).edges.byKind.thread, 1);
  });
});

test('backfill and retract only affected names, including anchors, multi-passage aliases and tool thresholds', async () => {
  await fixture(async (index, facts, dir) => {
    const file = message('doc', '# One\nOld marker and `quill_probe`\n## Two\nOld marker',
      { kind: 'file', title: 'Manual', origin: { topicId: 'top_a', doc: 'manual.md', url: '#doc' } });
    const note = message('msg_a', 'quill_probe and Old marker, `ProbeTool` and `probetool`');
    const other = message('msg_b', 'unrelated', { who: 'Dawn', tags: ['persistent'] });
    const second = message('msg_c', 'use `quill_probe`', { topicId: 'top_b' });
    await index.rebuild(stream([file, note, other]));
    inspect(dir, `CREATE TRIGGER guard_postings BEFORE DELETE ON entity_mention_rows WHEN old.item='msg_b'
      BEGIN SELECT RAISE(ABORT,'unrelated posting'); END;`);
    assert.ok(index.catalog().resolve('ProbeTool'));
    assert.equal(index.catalog().resolve('quill_probe'), undefined);
    await index.upsert([second]);
    const tool = index.catalog().resolve('quill_probe')!;
    assert.equal((await index.mentions(tool.id, 10)).length, 3);
    await index.removeTopic('top_b');
    assert.equal(index.catalog().resolve('quill_probe'), undefined);
    assert.equal((await index.mentions(tool.id, 10)).length, 0);
    facts.entities.push(seed('concept', 'registered', 'Registered', ['Old marker']));
    facts.people.push(seed('person', 'member', 'New name', ['Aster']));
    await index.factsChanged();
    const key = facts.entities[0]!.id;
    const author = facts.people[0]!.id;
    assert.deepEqual((await index.mentions(key, 10)).map((hit) => hit.docId).sort(), ['doc', 'doc', 'msg_a']);
    assert.equal((await index.mentions(author, 10))[0]?.docId, 'msg_a');
    assert.equal(projection(dir).edges.filter((e) => e.target === key).length, 2);
    facts.entities[0]!.aliases = ['quill_probe'];
    facts.people = [];
    await index.factsChanged();
    assert.equal((await index.mentions(key, 10)).length, 2);
    assert.equal((await index.mentions(author, 10)).length, 0);
    await index.upsert([{ ...note, state: 'retired' }]);
    const expected = projection(dir);
    await index.close();
    await index.open({ dir, changed() {} });
    assert.equal(index.needsRebuild(), false);
    assert.deepEqual(projection(dir), expected);
    await index.rebuild(stream([file, { ...note, state: 'retired' }, other]));
    assert.deepEqual(projection(dir), expected);
  });
});

test('an aborted incremental transaction rolls back and a partial full load is never accepted at restart', async () => {
  await fixture(async (index, _, dir) => {
    await index.rebuild(stream([message('msg_a', 'original')]));
    const expected = projection(dir);
    inspect(dir, `CREATE TRIGGER fail_write BEFORE INSERT ON entity_mention_rows
      BEGIN SELECT RAISE(ABORT,'injected error'); END;`);
    await assert.rejects(index.upsert([message('msg_b', 'new', { tags: ['newlabel'] })]), /injected error/);
    assert.equal(index.catalog().resolve('newlabel'), undefined);
    assert.deepEqual(projection(dir), expected);
    inspect(dir, 'DROP TRIGGER fail_write');
    await index.upsert([message('msg_b', 'resumed', { tags: ['newlabel'] })]);
    assert.ok(index.catalog().resolve('newlabel'));
    async function* broken() {
      for (let n = 0; n < 201; n++) yield message('msg_' + n, 'partial');
      throw new Error('interrupted');
    }
    await assert.rejects(index.rebuild(broken()), /interrupted/);
    await index.close();
    await index.open({ dir, changed() {} });
    assert.equal(index.needsRebuild(), true);
    await index.rebuild(stream([message('msg_a', 'original')]));
    assert.deepEqual(projection(dir), expected);
  });
});

test('all public reads after upsert succeed with SQLite writes locked out', async () => {
  await fixture(async (index, _, dir) => {
    await index.rebuild(stream([]));
    await index.upsert([message('msg_a', 'probeentry', { tags: ['probeentry'] })]);
    const other = new DatabaseSync(join(dir, 'index.db'));
    try {
      // A second connection holds the writer slot. SELECT is allowed, even a single repair write will fail.
      other.exec('BEGIN IMMEDIATE');
      for (const mode of ['atlas', 'lexical', 'timeline', 'entity']) {
        const result = await index.search('probeentry', { mode, limit: 1 });
        assert.equal(result.hits[0]?.id, 'msg_a');
      }
      assert.equal(index.status().state, 'ready');
      assert.equal((await index.overview()).documents, 1);
      assert.equal((await index.fingerprints()).size, 1);
      const entity = index.catalog().resolve('probeentry')!;
      assert.equal((await index.mentions(entity.id, 5))[0]?.docId, 'msg_a');
      assert.deepEqual(await index.entityNotes(entity.id, { limit: 5, offset: 0, scope: 'all' }), {
        global: { total: 0, items: [] },
        topic: { total: 0, items: [] },
      });
      assert.ok((await index.graph(entity.id, 1, 10)).nodes.some(({ id }) => id === 'msg_a'));
      assert.ok((await index.graph(undefined, 1, 10)).edges.length);
    } finally {
      other.close();
    }
  });
});

test('unpublished staging and interrupted published generations recover cleanly on reopen', async () => {
  await fixture(async (index, _, dir) => {
    await index.rebuild(stream([message('msg_a', 'alpha', { tags: ['alpha'] })]));
    const alpha = index.catalog().resolve('alpha')!;
    const expected = projection(dir);
    await index.close();
    const db = new DatabaseSync(join(dir, 'index.db'));
    try {
      const passageId = Number(db.prepare('SELECT id FROM passages WHERE item=? LIMIT 1').get('msg_a')!.id);
      const head = Number(db.prepare('SELECT generation FROM entity_mention_entity_heads WHERE entity=?').get(alpha.id)!.generation);
      const staleGen = head + 5;
      const deadPid = 99999999;
      db.prepare("INSERT INTO entity_mention_generations (generation,owner_pid,phase,scopes_json) VALUES (?,?,'staging',?)")
        .run(staleGen, deadPid, JSON.stringify({ entityIds: [alpha.id], docAnchors: [] }));
      db.prepare('INSERT INTO entity_mention_rows (generation,entity,item,passage,first_hit) VALUES (?,?,?,?,1)')
        .run(staleGen, alpha.id, 'msg_a', passageId);
      const publishedGen = head + 6;
      db.prepare("INSERT INTO entity_mention_generations (generation,owner_pid,phase,scopes_json) VALUES (?,?,'published',?)")
        .run(publishedGen, deadPid, JSON.stringify({ entityIds: [alpha.id], docAnchors: [] }));
      db.prepare('INSERT INTO entity_mention_rows (generation,entity,item,passage,first_hit) VALUES (?,?,?,?,1)')
        .run(publishedGen, alpha.id, 'msg_a', passageId);
      db.prepare('UPDATE entity_mention_entity_heads SET generation=? WHERE entity=?').run(publishedGen, alpha.id);
      // Even before recovery, the view never exposes the unpublished staging generation.
      const visible = db.prepare('SELECT count(*) AS n FROM entity_mentions WHERE entity=?').get(alpha.id)!.n;
      assert.equal(visible, 1);
    } finally {
      db.close();
    }
    await index.open({ dir, changed() {} });
    assert.equal(index.needsRebuild(), false);
    assert.deepEqual(projection(dir), expected);
    const check = new DatabaseSync(join(dir, 'index.db'), { readOnly: true });
    try {
      assert.equal(check.prepare('SELECT count(*) AS n FROM entity_mention_generations').get()!.n, 0);
      assert.equal(check.prepare('SELECT count(*) AS n FROM entity_mention_rows WHERE entity=?').get(alpha.id)!.n, 1);
    } finally {
      check.close();
    }
  });
});

test('generation fence rejects superseded entity/document heads and changed source revisions', async () => {
  await fixture(async (index, _, dir) => {
    await index.rebuild(stream([message('msg_a', 'fenceprobe', { tags: ['fenceprobe'] })]));
    const entity = index.catalog().resolve('fenceprobe')!;
    await index.upsert([message('msg_a', 'fenceprobe updated', { tags: ['fenceprobe'] })]);
    await index.close();
    const db = new DatabaseSync(join(dir, 'index.db'));
    try {
      const rev = sourceRevision(db);
      assertSourceRevision(db, rev);
      assert.throws(() => assertSourceRevision(db, rev - 1), (error: unknown) =>
        error instanceof EntityMentionProjectionConflictError && error.code === 'MEMORY_PROJECTION_CONFLICT' && error.retryable);
      const docGen = Number(db.prepare('SELECT generation FROM entity_mention_doc_heads WHERE item=?').get('msg_a')!.generation);
      assert.throws(() => assertCurrentMentionGeneration(db, { entityIds: [entity.id], docAnchors: [] }, docGen - 1),
        EntityMentionProjectionConflictError);
      assert.throws(() => assertCurrentMentionGeneration(db, { entityIds: [], docAnchors: ['msg_a'] }, docGen - 1),
        EntityMentionProjectionConflictError);
      assertCurrentMentionGeneration(db, { entityIds: [entity.id], docAnchors: ['msg_a'] }, docGen + 1);
    } finally {
      db.close();
    }
  });
});
