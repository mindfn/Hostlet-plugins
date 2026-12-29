import { join } from 'node:path';
import type { Call, Reply } from './loopback-transport.ts';
import { rpcError } from './loopback-transport.ts';
import { openPlaywright } from './playwright-mcp.ts';
import type { Connection } from './playwright-mcp.ts';
import type { BrowserBackend, BrowserBackendView } from './shared-browser-pool.ts';

export const CALL_DEADLINE_MS = 5 * 60_000;
export const CLOSE_GRACE_MS = 5_000;
const SESSION_IDLE_MS = 30 * 60_000;
const TOPIC_IDLE_MS = 30 * 60_000;

export interface BrowserCall {
  topicId: string;
  binding: string;
  roots: [string, ...string[]];
  protocolVersion?: string;
  call: Call;
}

interface Session {
  topicId: string;
  roots: BrowserCall['roots'];
  view: BrowserBackendView;
  connection: Promise<Connection>;
  active: number;
  lastUsed: number;
}

interface Options {
  idleTimeoutMs: number;
  onPoisoned(): void;
  now?: () => number;
  deadlineMs?: number;
  open?: typeof openPlaywright;
}

export class BrowserSessionHost {
  private readonly pool: BrowserBackend;
  private readonly options: Options;
  private readonly now: () => number;
  private readonly sessions = new Map<string, Session>();
  private readonly pendingSessions = new Map<string, Promise<Session>>();
  private readonly activeCalls = new Set<AbortController>();
  private readonly topics = new Map<string, number>();
  private nextCallId = 0;
  private serving = true;
  private idleSince?: number;
  private reaping?: Promise<boolean>;

  constructor(pool: BrowserBackend, options: Options) {
    this.pool = pool;
    this.options = options;
    this.now = options.now ?? Date.now;
    this.idleSince = this.now();
  }

  status() {
    return { browserRunning: this.pool.running, sessions: this.sessions.size, pages: this.pool.pageCount };
  }

  async call(request: BrowserCall): Promise<Reply> {
    if (this.reaping) await this.reaping;
    const { call } = request;
    if (!this.serving) return rpcError(call.id, -32000, 'The shared browser is shutting down');
    const abort = new AbortController();
    this.activeCalls.add(abort);
    const timedOut = Symbol();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<typeof timedOut>((resolve) => {
      timer = setTimeout(() => {
        abort.abort(new Error('Browser call timed out'));
        resolve(timedOut);
      }, this.options.deadlineMs ?? CALL_DEADLINE_MS);
    });
    let session: Session | undefined;
    try {
      const resolvedSession = await Promise.race([this.session(request), deadline]);
      if (resolvedSession === timedOut) {
        if (this.serving) {
          this.stopServing();
          setImmediate(this.options.onPoisoned);
        }
        return rpcError(call.id, -32001, 'The browser call timed out and was not retried. The shared browser will restart on the next call.');
      }
      if (!this.serving || abort.signal.aborted) {
        return rpcError(call.id, -32000, 'The shared browser is shutting down');
      }
      session = resolvedSession;
      session.active++;
      this.idleSince = undefined;
      const toolName = call.method === 'tools/call'
        ? (call.params as { name?: unknown } | undefined)?.name
        : undefined;
      const toolArgs = call.method === 'tools/call'
        ? (call.params as { arguments?: unknown } | undefined)?.arguments
        : undefined;
      const execute = async (): Promise<Reply> => {
        if (abort.signal.aborted || !this.serving) {
          throw new Error('The browser call was cancelled before execution');
        }
        if (typeof toolName === 'string' && session!.view.handleToolCall) {
          const handled = await session!.view.handleToolCall(toolName, toolArgs);
          if (handled !== undefined) return { jsonrpc: '2.0', id: call.id, result: handled };
        }
        const connection = await session!.connection;
        if (abort.signal.aborted || !this.serving) {
          throw new Error('The browser call was cancelled before execution');
        }
        return await connection.request(call.method, call.params);
      };
      const run = session.view.withCallLease
        ? () => session!.view.withCallLease!(`call-${++this.nextCallId}`, request.roots, execute, abort.signal)
        : execute;
      const reply = await Promise.race([run(), deadline]);
      if (reply !== timedOut) return { ...reply, id: call.id };
      if (this.serving) {
        this.stopServing();
        // Let the IPC reply for the expired call flush before retiring this worker process.
        setImmediate(this.options.onPoisoned);
      }
      return rpcError(call.id, -32001, 'The browser call timed out and was not retried. The shared browser will restart on the next call.');
    } catch (error) {
      if (session && session.view.isAlive?.() === false && this.sessions.get(request.binding) === session) {
        void this.release(request.binding, session).catch(() => {});
      }
      return rpcError(call.id, -32000, error instanceof Error ? error.message : String(error));
    } finally {
      clearTimeout(timer);
      this.activeCalls.delete(abort);
      if (session) {
        session.active--;
        session.lastUsed = this.now();
        if (this.serving) this.topics.set(request.topicId, session.lastUsed);
      }
    }
  }

  stopServing(): void {
    this.serving = false;
    for (const abort of [...this.activeCalls]) {
      abort.abort(new Error('The shared browser is shutting down'));
    }
  }

  reap(): Promise<boolean> {
    return this.reaping ??= this.reapIdle().finally(() => { this.reaping = undefined; });
  }

  async closeAll(): Promise<void> {
    this.stopServing();
    await this.reaping;
    if (this.pendingSessions.size) {
      await Promise.allSettled([...this.pendingSessions.values()]);
    }
    await Promise.all([...this.sessions].map(([binding, session]) => this.release(binding, session)));
    await this.pool.close();
  }

  private async session(request: BrowserCall): Promise<Session> {
    const { binding, topicId, roots, protocolVersion } = request;
    while (true) {
      const inflight = this.pendingSessions.get(binding);
      if (inflight) {
        const ready = await inflight;
        if (ready.view.isAlive?.() !== false && this.sessions.get(binding) === ready) {
          ready.roots = roots;
          return ready;
        }
        if (!this.serving) throw new Error('The shared browser is shutting down');
        continue;
      }
      const existing = this.sessions.get(binding);
      if (existing && existing.view.isAlive?.() !== false) {
        existing.roots = roots;
        return existing;
      }
      // Coalesce release of a dead session + creation of its replacement so concurrent calls
      // on the same binding never create duplicate sessions or leak an untracked view.
      const creating = (async (): Promise<Session> => {
        if (existing) await this.release(binding, existing);
        if (!this.serving) throw new Error('The shared browser is shutting down');
        const view = this.pool.view({ topicId, binding, roots });
        const created: Session = {
          topicId, roots, view, active: 0, lastUsed: this.now(),
          connection: Promise.resolve().then(() => (this.options.open ?? openPlaywright)(() => created.roots, () => view.prepare(),
            join(roots[0], 'tmp', 'browser'), protocolVersion)).catch(async (error: unknown) => {
            if (this.sessions.get(binding) === created) {
              this.sessions.delete(binding);
              await view.dispose();
            }
            throw error;
          }),
        };
        this.sessions.set(binding, created);
        return created;
      })();
      this.pendingSessions.set(binding, creating);
      try {
        return await creating;
      } finally {
        if (this.pendingSessions.get(binding) === creating) {
          this.pendingSessions.delete(binding);
        }
      }
    }
  }

  private async release(binding: string, session: Session): Promise<void> {
    if (this.sessions.get(binding) === session) this.sessions.delete(binding);
    try {
      await (await session.connection).close();
    } catch {
      // Connection may have failed before initialization completed.
    } finally {
      await session.view.dispose();
    }
  }

  private async reapIdle(): Promise<boolean> {
    if (!this.serving) return false;
    const now = this.now();
    for (const [binding, session] of this.sessions) {
      if (!session.active && now - session.lastUsed >= SESSION_IDLE_MS) await this.release(binding, session);
    }
    const inUse = new Set([...this.sessions.values()].map(({ topicId }) => topicId));
    for (const [topicId, used] of this.topics) {
      if (inUse.has(topicId) || now - used < TOPIC_IDLE_MS) continue;
      await this.pool.closeTopic(topicId);
      this.topics.delete(topicId);
    }
    if (this.sessions.size || this.pool.pageCount) return false;
    if (this.pool.running) await this.pool.close();
    this.idleSince ??= this.now();
    if (now - this.idleSince < this.options.idleTimeoutMs) return false;
    this.stopServing();
    return true;
  }
}
