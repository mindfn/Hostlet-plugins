// Clowder AI entity-mention-checkpoint-process.ts, reusing the connection for one publication.
import { DatabaseSync } from 'node:sqlite';

let db: DatabaseSync | undefined;
process.on('message', (databasePath: string) => {
  try {
    db ??= new DatabaseSync(databasePath, { timeout: 0 });
    const state = db.prepare('PRAGMA main.wal_checkpoint(PASSIVE)').get();
    if (!state) throw new Error('SQLite 未返回检查点进度');
    process.send!(state);
  } catch (error) {
    process.send!({ error });
  }
});
process.on('disconnect', () => db?.close());
