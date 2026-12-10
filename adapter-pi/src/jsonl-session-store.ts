import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { SessionGoneError } from 'hostlet/sdk';

interface SessionHeaderRecord {
  type: 'header';
  version: 1;
  id: string;
  createdAt: number;
}

interface SessionMessageRecord<TMessage> {
  type: 'message';
  message: TMessage;
}

const VALID_SESSION_ID = /^[A-Za-z0-9._-]{1,128}$/;

export interface JsonlSessionStoreOptions {
  sessionsDir: string;
  onWarning?: (message: string) => void;
}

/**
 * Append-only linear JSONL session store with lazy creation on first message,
 * strict existence/header verification (`SessionGoneError`), trailing crash-line
 * tolerance, and `archive/` rotation.
 */
export class JsonlSessionStore<TMessage> {
  private readonly sessionsDir: string;
  private readonly archiveDir: string;
  private readonly onWarning?: (message: string) => void;

  constructor(options: JsonlSessionStoreOptions) {
    this.sessionsDir = options.sessionsDir;
    this.archiveDir = join(options.sessionsDir, 'archive');
    this.onWarning = options.onWarning;
  }

  createId(): string {
    return `pi_${randomUUID()}`;
  }

  filePath(sessionId: string): string {
    if (!VALID_SESSION_ID.test(sessionId) || sessionId === '.' || sessionId === '..') {
      throw new SessionGoneError(`无效的会话编号：${sessionId}`);
    }
    return join(this.sessionsDir, `${sessionId}.jsonl`);
  }

  exists(sessionId: string): boolean {
    if (!VALID_SESSION_ID.test(sessionId) || sessionId === '.' || sessionId === '..') return false;
    return existsSync(join(this.sessionsDir, `${sessionId}.jsonl`));
  }

  load(sessionId: string): TMessage[] {
    const file = this.filePath(sessionId);
    if (!existsSync(file)) {
      throw new SessionGoneError(`会话文件不存在：${sessionId}`);
    }

    const raw = readFileSync(file, 'utf8');
    const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
    if (lines.length === 0) {
      throw new SessionGoneError(`会话文件为空：${sessionId}`);
    }

    let header: unknown;
    try {
      header = JSON.parse(lines[0]!);
    } catch (error) {
      throw new SessionGoneError(`会话头记录损坏：${sessionId}`, { cause: error });
    }
    if (!isValidHeader(header, sessionId)) {
      throw new SessionGoneError(`会话头记录无效或不匹配：${sessionId}`);
    }

    const messages: TMessage[] = [];
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i]!;
      try {
        const parsed = JSON.parse(line) as Partial<SessionMessageRecord<TMessage>>;
        if (parsed && parsed.type === 'message' && 'message' in parsed && parsed.message !== undefined) {
          messages.push(parsed.message);
        } else {
          throw new Error('unexpected record shape');
        }
      } catch (error) {
        if (i === lines.length - 1) {
          this.onWarning?.(`会话 ${sessionId} 末尾存在残缺记录，已忽略该行`);
          break;
        }
        throw new SessionGoneError(`会话 ${sessionId} 第 ${i + 1} 行损坏`, { cause: error });
      }
    }
    return messages;
  }

  append(sessionId: string, messages: readonly TMessage[]): void {
    if (messages.length === 0) return;
    const file = this.filePath(sessionId);
    mkdirSync(this.sessionsDir, { recursive: true });

    const chunks: string[] = [];
    if (!existsSync(file)) {
      const header: SessionHeaderRecord = {
        type: 'header',
        version: 1,
        id: sessionId,
        createdAt: Date.now(),
      };
      chunks.push(JSON.stringify(header));
    }
    for (const message of messages) {
      const record: SessionMessageRecord<TMessage> = { type: 'message', message };
      chunks.push(JSON.stringify(record));
    }
    appendFileSync(file, `${chunks.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
  }

  archive(sessionId: string): boolean {
    const file = this.filePath(sessionId);
    if (!existsSync(file)) return false;
    mkdirSync(this.archiveDir, { recursive: true });
    const target = join(this.archiveDir, `${sessionId}.jsonl`);
    renameSync(file, target);
    return true;
  }

  archiveExpired(maxAgeMs: number, now = Date.now()): string[] {
    if (!existsSync(this.sessionsDir)) return [];
    const archived: string[] = [];
    for (const name of readdirSync(this.sessionsDir)) {
      if (!name.endsWith('.jsonl')) continue;
      const fullPath = join(this.sessionsDir, name);
      try {
        const st = statSync(fullPath);
        if (!st.isFile()) continue;
        if (now - st.mtimeMs >= maxAgeMs) {
          mkdirSync(this.archiveDir, { recursive: true });
          renameSync(fullPath, join(this.archiveDir, name));
          archived.push(name.slice(0, -'.jsonl'.length));
        }
      } catch {
        // Skip files removed concurrently.
      }
    }
    return archived;
  }
}

function isValidHeader(value: unknown, expectedId: string): value is SessionHeaderRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return rec.type === 'header' && rec.version === 1 && rec.id === expectedId && typeof rec.createdAt === 'number';
}
