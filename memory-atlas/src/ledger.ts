import { randomUUID } from 'node:crypto';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Revision {
  id: string;
  version: number;
  state: 'active' | 'retired';
  createdAt: number;
  updatedAt: number;
}

export function revise(previous: Revision | undefined, id: string, state: Revision['state']): Revision {
  const now = Date.now();
  return { id, state, version: (previous?.version ?? 0) + 1, createdAt: previous?.createdAt ?? now, updatedAt: now };
}

const line = (record: Revision) => JSON.stringify(record) + '\n';

/** The JSONL is the source of truth. The map and the Atlas index are both projections. */
export class Ledger<T extends Revision> {
  readonly latest = new Map<string, T>();
  private readonly dir: string;
  private readonly name: string;
  private readonly path: string;
  private readonly limit: number;
  private bytes = 0;
  private snapshotBytes = 0;

  constructor(dir: string, name: string, limit = 4 * 1024 * 1024) {
    this.dir = dir;
    this.name = name;
    this.path = join(dir, name + '.jsonl');
    this.limit = limit;
    if (existsSync(this.path)) {
      const text = readFileSync(this.path, 'utf8');
      this.bytes = Buffer.byteLength(text);
      for (const record of this.parse(text)) this.remember(record);
    }
  }

  private parse(text: string): T[] {
    return text.split('\n').filter(Boolean).map((row) => JSON.parse(row) as T);
  }

  private remember(record: T): void {
    const old = this.latest.get(record.id);
    if (old) this.snapshotBytes -= Buffer.byteLength(line(old));
    this.snapshotBytes += Buffer.byteLength(line(record));
    this.latest.set(record.id, record);
  }

  append(...records: T[]): void {
    mkdirSync(this.dir, { recursive: true });
    const text = records.map(line).join('');
    appendFileSync(this.path, text);
    this.bytes += Buffer.byteLength(text);
    records.forEach((record) => this.remember(record));
    const overhead = this.bytes - this.snapshotBytes;
    if (this.bytes < this.limit || overhead <= 0 || (this.snapshotBytes >= this.limit && overhead < this.limit)) return;
    const archive = join(this.dir, this.name + '.archive-' + Date.now() + '-' + randomUUID() + '.jsonl');
    const temporary = archive + '.tmp';
    try {
      copyFileSync(this.path, temporary);
      renameSync(temporary, archive);
      writeFileSync(temporary, [...this.latest.values()].map(line).join(''));
      renameSync(temporary, this.path);
      this.bytes = this.snapshotBytes;
    } catch (error) {
      // The append already succeeded. Retry compaction on the next append.
      console.error('[memory-atlas] Could not compact ' + this.name, error);
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  history(id: string): T[] {
    if (!this.latest.has(id)) return [];
    const archive = readdirSync(this.dir).filter((name) => name.startsWith(this.name + '.archive-') && name.endsWith('.jsonl'));
    const versions = new Map<number, T>();
    for (const path of [...archive.map((name) => join(this.dir, name)), this.path]) {
      for (const row of this.parse(readFileSync(path, 'utf8'))) {
        if (row.id === id) versions.set(row.version, row);
      }
    }
    return [...versions.values()].sort((a, b) => a.version - b.version);
  }
}
