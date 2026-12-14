// Port of Clowder AI's entity-mention-projection-checkpoints.ts. See THIRD_PARTY_NOTICES.md.
import { fork, type ChildProcess } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';
import type { Checkpoint } from './entity-mention-projection-types.ts';

const CHECKPOINT_PAGES = 1000;
const MAX_BACKLOG_BYTES = 64 * 1024 * 1024;
const active = new WeakSet<DatabaseSync>();

export class ProjectionCheckpointBackpressureError extends Error {
  readonly retryable = true;
}

export class ProjectionCheckpoints {
  private readonly automatic: number;
  private readonly pageSize: number;
  private readonly db: DatabaseSync;
  private readonly databasePath: string;
  private child?: ChildProcess;
  private released = false;
  published = false;

  constructor(db: DatabaseSync, path: string) {
    if (active.has(db) || db.isTransaction) throw new Error('投影检查点需要独占写入连接');
    this.db = db;
    this.databasePath = path;
    this.automatic = Number(db.prepare('PRAGMA wal_autocheckpoint').get()!.wal_autocheckpoint);
    this.pageSize = Number(db.prepare('PRAGMA page_size').get()!.page_size);
    db.exec('PRAGMA wal_autocheckpoint=0');
    active.add(db);
  }

  async afterBatch() {
    const state = this.db.prepare('PRAGMA main.wal_checkpoint(NOOP)').get() as Checkpoint;
    if (state.busy || state.log - state.checkpointed >= CHECKPOINT_PAGES) {
      const result = await this.checkpoint();
      if (result.busy || (result.log - result.checkpointed) * this.pageSize > MAX_BACKLOG_BYTES) {
        throw new ProjectionCheckpointBackpressureError('有读快照阻止 WAL 回收，请稍后重试');
      }
    }
  }

  async drain() {
    if (this.released) return;
    const result = await this.checkpoint();
    if (result.busy || result.log !== result.checkpointed) {
      throw new ProjectionCheckpointBackpressureError('仍有 WAL 页等待回收');
    }
  }

  restore() {
    if (this.released) return;
    try {
      if (this.child?.connected) this.child.disconnect();
      this.child = undefined;
      if (this.db.isOpen) this.db.exec('PRAGMA wal_autocheckpoint=' + this.automatic);
      this.released = true;
    } finally {
      if (this.released || !this.db.isOpen) {
        this.released = true;
        active.delete(this.db);
      }
    }
  }

  private checkpoint(): Promise<Checkpoint> {
    const child = this.child ??= fork(new URL('../entity-mention-checkpoint-process.ts', import.meta.url), [], {
      execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'], serialization: 'advanced',
    });
    return new Promise((resolve, reject) => {
      const cancel = () => {
        child.off('message', answer);
        child.off('error', fail);
        child.off('close', closed);
      };
      const fail = (error: Error) => { cancel(); reject(error); };
      const closed = () => fail(new Error('Atlas 检查点进程已退出'));
      const answer = (reply: Checkpoint | { error: Error }) => {
        cancel();
        if ('error' in reply) reject(reply.error);
        else resolve(reply);
      };
      child.once('message', answer).once('error', fail).once('close', closed);
      child.send(this.databasePath, (error) => { if (error) fail(error); });
    });
  }
}
