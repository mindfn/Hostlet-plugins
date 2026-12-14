// Adapted from Clowder AI's entity-mention-generation-fence.ts. See THIRD_PARTY_NOTICES.md.
import type { DatabaseSync } from 'node:sqlite';
import type { Scope } from './entity-mention-projection-types.ts';

export class EntityMentionProjectionConflictError extends Error {
  readonly code = 'MEMORY_PROJECTION_CONFLICT';
  readonly retryable = true;
}

export function sourceRevision(db: DatabaseSync) {
  return Number(db.prepare('SELECT revision FROM memory_source_revision WHERE id=1').get()!.revision);
}

// Called inside BEGIN IMMEDIATE, before the canonical mutation. Each projected row intersects
// both dimensions. Even a newer empty projection on the opposite axis invalidates this batch.
export function assertCurrentMentionGeneration(db: DatabaseSync, scope: Scope, generation: number) {
  for (const [ids, heads, opposite, key] of [
    [scope.entityIds, 'entity_mention_entity_heads', 'entity_mention_doc_heads', 'entity'],
    [scope.docAnchors, 'entity_mention_doc_heads', 'entity_mention_entity_heads', 'item'],
  ] as const) {
    if (!ids.length) continue;
    const newer = db.prepare(`SELECT 1 FROM ${heads} WHERE ${key} IN (SELECT value FROM json_each(?))
      AND generation>? LIMIT 1`).get(JSON.stringify(ids), generation);
    const intersecting = db.prepare(`SELECT 1 FROM ${opposite} WHERE generation>? LIMIT 1`).get(generation);
    if (newer || intersecting) throw new EntityMentionProjectionConflictError('提及投影已被新一代覆盖，请按最新语料重试');
  }
}

export function assertSourceRevision(db: DatabaseSync, expected: number) {
  if (sourceRevision(db) !== expected) throw new EntityMentionProjectionConflictError('投影期间语料版本已变化');
}
