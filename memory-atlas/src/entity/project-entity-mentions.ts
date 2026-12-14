// Port of Clowder AI's project-entity-mentions.ts. See THIRD_PARTY_NOTICES.md.
import { DatabaseSync } from 'node:sqlite';
import { Postings, SeedIndex } from '../projection.ts';
import { sourceRevision } from './entity-mention-generation-fence.ts';
import type { Mutation, Projection } from './entity-mention-projection-types.ts';

// Hold one WAL read snapshot. Only the private staging database is writable.
export function projectEntityMentions(source: DatabaseSync, stagingPath: string, mutation: Mutation): Projection {
  const stage = new DatabaseSync(stagingPath);
  try {
    source.exec('BEGIN');
    const revision = sourceRevision(source);
    stage.exec(`BEGIN;
      CREATE TABLE entity_mentions (
        entity TEXT NOT NULL, item TEXT NOT NULL, passage INTEGER NOT NULL, first_hit INTEGER NOT NULL
      )`);
    const postings = new Postings(source, stage);
    let previous = 0;
    if (mutation.kind === 'rebuild') {
      const registry = new SeedIndex(source);
      const catalog = registry.build(mutation.facts);
      postings.documents(catalog, registry.anchors(catalog));
    } else {
      // Written documents are refreshed by anchor in the final source transaction.
      const written = JSON.stringify(mutation.written);
      const count = source.prepare(`SELECT count(*) AS n FROM entity_mentions WHERE entity=? AND first_hit=1
        AND item NOT IN (SELECT value FROM json_each(?))`);
      for (const { id } of mutation.bindings) previous += Number(count.get(id, written)!.n);
      postings.entities(mutation.bindings, new Set(mutation.written));
    }
    stage.exec('COMMIT');
    return { sourceRevision: revision, delta: postings.count - previous };
  } finally {
    stage.close();
    if (source.isTransaction) source.exec('ROLLBACK');
  }
}
