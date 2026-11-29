import type { BrowserContext } from 'playwright';
import { LoopbackTransport } from './loopback-transport.ts';
import type { Reply } from './loopback-transport.ts';

export const DEFAULT_PROTOCOL = '2025-03-26';

export interface Connection {
  request(method: string, params?: unknown): Promise<Reply>;
  notify(method: string): void;
  close(): Promise<void>;
}

interface Server {
  connect(transport: LoopbackTransport): Promise<void>;
  close(): Promise<void>;
}

export async function connectPlaywright(
  roots: () => readonly string[],
  context: () => Promise<BrowserContext>,
  outputDir?: string,
): Promise<Connection> {
  const { createConnection } = await import('@playwright/mcp');
  // The pinned MCP package bundles its SDK at runtime. Only its transport contract is needed here.
  const server: Server = await createConnection({
    sharedBrowserContext: true,
    ignoreRoots: false,
    allowUnrestrictedFileAccess: false,
    ...(outputDir ? { outputDir } : {}),
  }, context);
  const transport = new LoopbackTransport(roots);
  await server.connect(transport);
  return { request: transport.request.bind(transport), notify: transport.notify.bind(transport), close: () => server.close() };
}

export function initialize(connection: Connection, protocolVersion = DEFAULT_PROTOCOL): Promise<Reply> {
  return connection.request('initialize', {
    protocolVersion,
    capabilities: { roots: { listChanged: false } },
    clientInfo: { name: 'hostlet-browser', version: '0.1.0' },
  });
}

export async function openPlaywright(
  roots: () => readonly string[],
  context: () => Promise<BrowserContext>,
  outputDir?: string,
  protocolVersion?: string,
): Promise<Connection> {
  const connection = await connectPlaywright(roots, context, outputDir);
  const ready = await initialize(connection, protocolVersion);
  if ('error' in ready) {
    await connection.close();
    throw new Error(ready.error.message);
  }
  connection.notify('notifications/initialized');
  return connection;
}
