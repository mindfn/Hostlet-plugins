import { connect } from 'node:net';
import type { Socket } from 'node:net';

export interface DesktopBrowserConfig {
  readonly socket: string;
  readonly key: string;
}

export interface CdpConnectionTransport {
  send(message: Record<string, unknown>): void;
  close(): void;
  onmessage?: (message: Record<string, unknown>) => void;
  onclose?: (reason?: string) => void;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_CONTROL_TIMEOUT_MS = 15_000;
const MAX_LINE_BYTES = 64 * 1024 * 1024;

export function desktopBridgeUnavailableError(detail: string): Error {
  return new Error(
    `桌面内置浏览器桥未就绪或已断开（${detail}）。请确认 Hostlet 桌面端正常运行后重试，或在浏览器插件设置中手动将 backend 切换为 standalone。`
    + ` / Desktop built-in browser bridge is unavailable (${detail}). Ensure Hostlet Desktop is running or switch the browser plugin backend setting to "standalone".`,
  );
}

interface PendingControl {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

/**
 * Private Unix-socket / Windows named-pipe NDJSON transport implementing Playwright's ConnectionTransport.
 * Bound to a single topicId at auth time and multiplexes control ops (`{ control: true }`) on the same connection.
 */
export class DesktopBridgeTransport implements CdpConnectionTransport {
  onmessage?: (message: Record<string, unknown>) => void;
  onclose?: (reason?: string) => void;

  readonly topicId: string;
  private readonly socket: Socket;
  private readonly controlPending = new Map<number, PendingControl>();
  private readonly disconnectListeners = new Set<(reason?: string) => void>();
  private readonly inboundQueue: Array<Record<string, unknown>> = [];
  private pumping = false;
  private nextControlId = 1;
  private buf = '';
  private closed = false;
  private lastError?: string;

  private constructor(socket: Socket, topicId: string) {
    this.socket = socket;
    this.topicId = topicId;
    socket.on('error', (error: Error) => {
      this.lastError = error.message;
      this.finishClose(error.message);
    });
    socket.on('close', () => {
      this.finishClose(this.lastError ?? 'Desktop browser bridge closed');
    });
  }

  static connect(
    config: DesktopBrowserConfig,
    topicId: string,
    opts: { timeoutMs?: number } = {},
  ): Promise<DesktopBridgeTransport> {
    if (!config?.socket || !config?.key) {
      return Promise.reject(desktopBridgeUnavailableError('missing desktop browser bridge credentials'));
    }
    const timeoutMs = opts.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    return new Promise<DesktopBridgeTransport>((resolve, reject) => {
      const sock = connect(config.socket);
      sock.setEncoding('utf8');
      let settled = false;
      let buf = '';
      const timer = setTimeout(() => {
        fail(`connection timed out after ${timeoutMs}ms`);
      }, timeoutMs);
      timer.unref?.();

      const fail = (detail: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sock.removeAllListeners();
        sock.destroy();
        reject(desktopBridgeUnavailableError(detail));
      };

      const onData = (chunk: string) => {
        buf += chunk;
        if (Buffer.byteLength(buf, 'utf8') > MAX_LINE_BYTES) {
          fail('bridge auth frame exceeded size limit');
          return;
        }
        const idx = buf.indexOf('\n');
        if (idx === -1) return;
        const line = buf.slice(0, idx).trim();
        const rest = buf.slice(idx + 1);
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          fail('malformed bridge auth response');
          return;
        }
        if (msg.type !== 'auth_ok') {
          fail(typeof msg.error === 'string' && msg.error ? msg.error : 'authentication rejected');
          return;
        }
        settled = true;
        clearTimeout(timer);
        sock.off('data', onData);
        sock.off('error', onError);
        sock.off('close', onEarlyClose);
        const transport = new DesktopBridgeTransport(sock, topicId);
        sock.on('data', (nextChunk: string) => transport.consume(nextChunk));
        resolve(transport);
        if (rest) transport.consume(rest);
      };

      const onError = (error: Error) => fail(error.message);
      const onEarlyClose = () => fail('bridge closed before auth completed');

      sock.on('data', onData);
      sock.once('error', onError);
      sock.once('close', onEarlyClose);
      sock.once('connect', () => {
        sock.write(`${JSON.stringify({ type: 'auth', key: config.key, role: 'cdp', topicId })}\n`);
      });
    });
  }

  get connected(): boolean {
    return !this.closed && !this.socket.destroyed;
  }

  onDisconnect(listener: (reason?: string) => void): () => void {
    if (this.closed) {
      listener(this.lastError ?? 'Desktop browser bridge closed');
      return () => {};
    }
    this.disconnectListeners.add(listener);
    return () => { this.disconnectListeners.delete(listener); };
  }

  send(message: Record<string, unknown>): void {
    if (this.closed || this.socket.destroyed) return;
    this.socket.write(`${JSON.stringify(message)}\n`);
  }

  control<T = unknown>(op: string, args?: Record<string, unknown>, timeoutMs = DEFAULT_CONTROL_TIMEOUT_MS): Promise<T> {
    if (!this.connected) {
      return Promise.reject(desktopBridgeUnavailableError(this.lastError ?? 'connection closed'));
    }
    const id = this.nextControlId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.controlPending.delete(id);
        reject(desktopBridgeUnavailableError(`control op "${op}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.controlPending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      this.socket.write(`${JSON.stringify({ control: true, id, op, ...(args ? { args } : {}) })}\n`);
    });
  }

  close(): void {
    if (this.closed) return;
    this.finishClose('closed');
    if (!this.socket.destroyed) this.socket.destroy();
  }

  /** Half-close the private socket and wait for the bridge's FIN so cleanup finishes before worker exit. */
  async closeGracefully(timeoutMs = 500): Promise<void> {
    if (this.closed || this.socket.destroyed) {
      this.close();
      return;
    }
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (!this.socket.destroyed) this.socket.destroy();
        this.finishClose('closed');
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      timer.unref?.();
      this.socket.once('close', finish);
      this.socket.once('end', finish);
      this.socket.once('error', finish);
      try { this.socket.end(); } catch { finish(); }
    });
  }

  private pumpInbound(): void {
    if (this.pumping) return;
    this.pumping = true;
    void (async () => {
      try {
        while (this.inboundQueue.length > 0 && !this.closed) {
          const msg = this.inboundQueue.shift()!;
          this.onmessage?.(msg);
          // Yield one microtask so any `.then()` chained on a CDP command response (e.g. Page.getFrameTree)
          // registers listeners before a coalesced event from the same socket chunk is delivered.
          await Promise.resolve();
        }
      } finally {
        this.pumping = false;
        if (this.inboundQueue.length > 0 && !this.closed) this.pumpInbound();
      }
    })();
  }

  private consume(chunk: string): void {
    this.buf += chunk;
    if (Buffer.byteLength(this.buf, 'utf8') > MAX_LINE_BYTES) {
      this.lastError = 'bridge frame exceeded size limit';
      this.close();
      return;
    }
    let idx: number;
    while ((idx = this.buf.indexOf('\n')) !== -1) {
      const line = this.buf.slice(0, idx).trim();
      this.buf = this.buf.slice(idx + 1);
      if (!line) continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        this.lastError = 'malformed JSON from desktop browser bridge';
        this.close();
        return;
      }
      if (msg.control === true) {
        const id = typeof msg.id === 'number' ? msg.id : -1;
        const pending = this.controlPending.get(id);
        if (pending) {
          this.controlPending.delete(id);
          clearTimeout(pending.timer);
          if (typeof msg.error === 'string') pending.reject(new Error(msg.error));
          else pending.resolve(msg.result);
        }
        continue;
      }
      this.inboundQueue.push(msg);
      this.pumpInbound();
    }
  }

  private finishClose(reason?: string): void {
    if (this.closed) return;
    this.closed = true;
    this.inboundQueue.length = 0;
    const err = desktopBridgeUnavailableError(reason ?? 'connection closed');
    for (const [id, pending] of this.controlPending) {
      this.controlPending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    for (const listener of [...this.disconnectListeners]) {
      try { listener(reason); } catch {}
    }
    this.disconnectListeners.clear();
    this.onclose?.(reason);
  }
}

/** Execute a single control-plane operation on a short-lived `role: "control"` connection. */
export function callDesktopControl<T = unknown>(
  config: DesktopBrowserConfig,
  op: string,
  args?: Record<string, unknown>,
  timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
): Promise<T> {
  if (!config?.socket || !config?.key) {
    return Promise.reject(desktopBridgeUnavailableError('missing desktop browser bridge credentials'));
  }
  return new Promise<T>((resolve, reject) => {
    const sock = connect(config.socket);
    sock.setEncoding('utf8');
    let settled = false;
    let authed = false;
    let buf = '';
    const timer = setTimeout(() => fail(`control op "${op}" timed out after ${timeoutMs}ms`), timeoutMs);
    timer.unref?.();

    const cleanup = () => {
      clearTimeout(timer);
      sock.removeAllListeners();
      if (!sock.destroyed) sock.destroy();
    };
    const fail = (detail: string, rawError?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(rawError ?? desktopBridgeUnavailableError(detail));
    };
    const succeed = (result: T) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    sock.on('data', (chunk: string) => {
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          fail('malformed JSON from desktop browser bridge');
          return;
        }
        if (!authed) {
          if (msg.type !== 'auth_ok') {
            fail(typeof msg.error === 'string' && msg.error ? msg.error : 'authentication rejected');
            return;
          }
          authed = true;
          sock.write(`${JSON.stringify({ id: 1, op, ...(args ? { args } : {}) })}\n`);
          continue;
        }
        if (msg.id === 1) {
          if (typeof msg.error === 'string') fail(msg.error, new Error(msg.error));
          else succeed(msg.result as T);
          return;
        }
      }
    });
    sock.once('error', (error: Error) => fail(error.message));
    sock.once('close', () => fail('bridge closed before answering'));
    sock.once('connect', () => {
      sock.write(`${JSON.stringify({ type: 'auth', key: config.key, role: 'control' })}\n`);
    });
  });
}
