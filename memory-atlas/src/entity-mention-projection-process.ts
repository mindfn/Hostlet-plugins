// Adapted from Clowder AI's entity-mention-projection-process.ts. See THIRD_PARTY_NOTICES.md.
import { DatabaseSync } from 'node:sqlite';
import { projectEntityMentions } from './entity/project-entity-mentions.ts';
import type { StageJob } from './entity/entity-mention-projection-types.ts';

process.once('message', (job: StageJob) => {
  try {
    const source = new DatabaseSync(job.databasePath, { readOnly: true, timeout: 5000 });
    try {
      const result = projectEntityMentions(source, job.stagingPath, job.mutation);
      process.send!(result, () => process.disconnect());
    } finally {
      source.close();
    }
  } catch (error) {
    process.send!({ error }, () => process.disconnect());
  }
});
