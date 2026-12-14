// Adapted from Clowder AI's entity/publish-entity-mentions.ts. See THIRD_PARTY_NOTICES.md.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { setImmediate as yieldToIo } from 'node:timers/promises';
import { runEntityMentionProcess } from '../entity-mention-projection-client.ts';
import { assertCurrentMentionGeneration, assertSourceRevision } from './entity-mention-generation-fence.ts';
import { ProjectionCheckpoints } from './entity-mention-projection-checkpoints.ts';
import type { Mutation, Scope } from './entity-mention-projection-types.ts';

const BATCH_SIZE = 256;
const columns = 'entity,item,passage,first_hit';
type Apply = (generation: number) => void;

export function immediate(db: DatabaseSync, work: () => void) {
  db.exec('BEGIN IMMEDIATE');
  try { work(); db.exec('COMMIT'); }
  catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

function reserve(db: DatabaseSync, scope: Scope) {
  return Number(db.prepare(`INSERT INTO entity_mention_generations (owner_pid,phase,scopes_json)
    VALUES (?,'staging',?)`).run(process.pid, JSON.stringify(scope)).lastInsertRowid);
}

function forget(db: DatabaseSync, generation: number) {
  db.prepare('DELETE FROM entity_mention_generations WHERE generation=?').run(generation);
}

// The heads, canonical mutation, count delta and source revision become visible together.
function publish(db: DatabaseSync, scope: Scope, generation: number, revision: number, apply: Apply, delta: number) {
  assertSourceRevision(db, revision);
  assertCurrentMentionGeneration(db, scope, generation);
  apply(generation);
  for (const [ids, table, key] of [
    [scope.entityIds, 'entity_mention_entity_heads', 'entity'],
    [scope.docAnchors, 'entity_mention_doc_heads', 'item'],
  ] as const) {
    if (!ids.length) continue;
    db.prepare(`INSERT INTO ${table} (${key},generation) SELECT value,? FROM json_each(?) WHERE true
      ON CONFLICT(${key}) DO UPDATE SET generation=excluded.generation WHERE excluded.generation>generation`)
      .run(generation, JSON.stringify(ids));
  }
  db.prepare("UPDATE counts SET n=n+? WHERE key='mentions'").run(delta);
  db.exec('UPDATE memory_source_revision SET revision=revision+1 WHERE id=1');
  db.prepare("UPDATE entity_mention_generations SET phase='published' WHERE generation=?").run(generation);
}

// Clowder index-documents.refreshMentions(anchors): a document-only write fits in its own transaction.
export function publishDocuments(db: DatabaseSync, docAnchors: string[], revision: number, apply: Apply) {
  const scope = { docAnchors, entityIds: [] };
  immediate(db, () => {
    const generation = reserve(db, scope);
    publish(db, scope, generation, revision, apply, 0);
    forget(db, generation);
  });
}

async function deleteInBatches(db: DatabaseSync, predicate: string, args: SQLInputValue[], checks?: ProjectionCheckpoints) {
  const statement = db.prepare(`DELETE FROM entity_mention_rows WHERE rowid IN (
    SELECT rowid FROM entity_mention_rows WHERE ${predicate} LIMIT ${BATCH_SIZE})`);
  for (;;) {
    await yieldToIo();
    if (!statement.run(...args).changes) return;
    await checks?.afterBatch();
  }
}

async function removeSupersededRows(db: DatabaseSync, scope: Scope, generation: number, checks?: ProjectionCheckpoints) {
  // Document rows were already replaced in the publication transaction.
  if (!scope.entityIds.length) return;
  await deleteInBatches(db, `entity IN (SELECT value FROM json_each(?)) AND generation < ?
    AND NOT EXISTS (SELECT 1 FROM entity_mention_generations g
      WHERE g.generation=entity_mention_rows.generation AND g.phase='staging')`,
    [JSON.stringify(scope.entityIds), generation], checks);
}

export async function publishEntityMentions(
  db: DatabaseSync, databasePath: string, mutation: Mutation, scope: Scope,
  revision: number, apply: Apply, signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const directory = await mkdtemp(join(tmpdir(), 'atlas-mentions-'));
  const stagingPath = join(directory, 'projection.sqlite');
  let attached = false;
  let generation: number | undefined;
  let checks: ProjectionCheckpoints | undefined;
  try {
    const result = await runEntityMentionProcess({ databasePath, stagingPath, mutation }, signal);
    assertSourceRevision(db, revision);
    assertSourceRevision(db, result.sourceRevision);
    checks = new ProjectionCheckpoints(db, databasePath);
    const id = reserve(db, scope);
    generation = id;
    db.prepare('ATTACH DATABASE ? AS mention_stage').run(stagingPath);
    attached = true;
    const page = db.prepare('SELECT max(rowid) AS last FROM (SELECT rowid FROM mention_stage.entity_mentions WHERE rowid>? ORDER BY rowid LIMIT ?)');
    const stage = db.prepare(`INSERT INTO entity_mention_rows(generation,${columns})
      SELECT ?,${columns} FROM mention_stage.entity_mentions WHERE rowid>? AND rowid<=?`);
    let cursor = 0;
    for (;;) {
      await yieldToIo();
      signal?.throwIfAborted();
      assertSourceRevision(db, revision);
      const end = page.get(cursor, BATCH_SIZE)!.last;
      if (end == null) break;
      immediate(db, () => { stage.run(id, cursor, end); });
      cursor = Number(end);
      await checks.afterBatch();
    }
    signal?.throwIfAborted();
    immediate(db, () => publish(db, scope, id, revision, apply, result.delta));
    checks.published = true;
    if (mutation.kind !== 'rebuild') await removeSupersededRows(db, scope, id, checks);
    await checks.drain();
    forget(db, id);
  } catch (error) {
    if (!checks?.published) {
      if (generation !== undefined) {
        await deleteInBatches(db, 'generation=?', [generation]);
        forget(db, generation);
      }
      throw error;
    }
    // A published receipt survives cleanup failures. Never retry the source mutation.
    console.warn('[atlas] 已发布提及，延后清理', error);
  } finally {
    try {
      if (attached) db.exec('DETACH DATABASE mention_stage');
    } finally {
      try { checks?.restore(); }
      finally { await rm(directory, { recursive: true, force: true }).catch((error) => console.warn('[atlas]', error)); }
    }
  }
}

export async function recoverEntityMentionProjections(db: DatabaseSync) {
  const pending = db.prepare('SELECT generation,owner_pid,phase,scopes_json FROM entity_mention_generations').all();
  for (const row of pending) {
    const generation = Number(row.generation);
    const owner = Number(row.owner_pid);
    if (Number.isSafeInteger(owner) && owner > 0) {
      try { process.kill(owner, 0); continue; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue; }
    }
    if (row.phase === 'published') await removeSupersededRows(db, JSON.parse(String(row.scopes_json)), generation);
    else await deleteInBatches(db, 'generation=?', [generation]);
    forget(db, generation);
  }
}
