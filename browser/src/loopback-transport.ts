import { pathToFileURL } from 'node:url';

type RequestId = string | number;
export type Request = { jsonrpc: '2.0'; method: string; id?: RequestId; params?: unknown };
export type Call = Request & { id: RequestId };
export type Reply = { jsonrpc: '2.0'; id: RequestId | null } &
  ({ result: unknown } | { error: { code: number; message: string } });

export const rpcError = (id: Reply['id'], code: number, message: string): Reply => ({ jsonrpc: '2.0', id, error: { code, message } });
export const isRequest = (body: unknown): body is Request => {
  const req = body as Partial<Request> | null;
  return req?.jsonrpc === '2.0' && typeof req.method === 'string' &&
    (req.id === undefined || typeof req.id === 'string' || typeof req.id === 'number');
};

/** The host is the upstream MCP client. Roots come from the topic, even if the external client offers its own. */
export class LoopbackTransport {
  onmessage?: (message: Request | Reply) => void;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  private readonly roots: () => readonly string[];
  private readonly pending = new Map<RequestId, (reply: Reply) => void>();
  private nextId = 0;
  private closed = false;

  constructor(roots: () => readonly string[]) {
    this.roots = roots;
  }

  async start(): Promise<void> {}

  async send(message: Request | Reply): Promise<void> {
    if (message.id === undefined) return;
    if ('method' in message) {
      const reply: Reply = message.method === 'roots/list'
        ? { jsonrpc: '2.0', id: message.id, result: { roots: this.roots().map((root) => ({ uri: pathToFileURL(root).href })) } }
        : rpcError(message.id, -32601, 'The host MCP client only provides roots/list');
      queueMicrotask(() => this.onmessage?.(reply));
    } else if (message.id !== null) {
      this.pending.get(message.id)?.(message);
      this.pending.delete(message.id);
    }
  }

  request(method: string, params?: unknown): Promise<Reply> {
    const id = ++this.nextId;
    if (this.closed) return Promise.resolve(rpcError(id, -32000, 'Browser MCP session is closed'));
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.onmessage?.({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string): void {
    if (!this.closed) this.onmessage?.({ jsonrpc: '2.0', method });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const [id, resolve] of this.pending) resolve(rpcError(id, -32000, 'Browser MCP session is closed'));
    this.pending.clear();
    this.onclose?.();
  }
}
