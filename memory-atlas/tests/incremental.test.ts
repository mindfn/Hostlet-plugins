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
  const facts: Facts = { people: [], entities: [], profiles: [], events: [] };
  const index = new AtlasIndex(() => facts, {
    resolveSource: () => undefined, where: ({ url }) => ({ url, label: url }),
  });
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
