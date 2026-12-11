import { timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { createRequire } from 'node:module';
import { HEARTBEAT_MS, KEY_HEADER } from './browser-process.ts';
import { consoleResolverArgs } from './host-boundary.ts';
import type { Init, WorkerEvent } from './browser-process.ts';
import { SharedBrowserPool } from './shared-browser-pool.ts';
import { BrowserSessionHost, CLOSE_GRACE_MS } from './session-host.ts';
import type { BrowserCall } from './session-host.ts';

const MAX_BODY = 4 * 1024 * 1024;

async function readCall(req: IncomingMessage): Promise<BrowserCall> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Error('Browser request is too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString()) as BrowserCall;
}

function start({ key, settings, profileDir, entryUrl }: Init): void {
  const expected = Buffer.from(key);
  const { chromium } = createRequire(import.meta.resolve('@playwright/mcp/package.json'))('playwright') as typeof import('playwright');
  const pool = new SharedBrowserPool(() => {
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    return chromium.launchPersistentContext(profileDir, {
      channel: settings.channel,
      headless: settings.headless,
      chromiumSandbox: true,
      args: consoleResolverArgs(entryUrl),
      ignoreDefaultArgs: ['--disable-extensions'],
      handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
    });
  });

  let retiring = false;
  const send = (message: WorkerEvent) => {
    if (process.connected) process.send!(message, () => {});
  };
  const retire = () => {
    if (retiring) return;
    retiring = true;
    host.stopServing();
    send({ type: 'retiring' });
    clearInterval(tick);
    const grace = setTimeout(() => process.exit(1), CLOSE_GRACE_MS);
    const drained = new Promise<void>((resolve) => server.close(() => resolve()));
    void Promise.allSettled([host.closeAll(), drained]).then(([outcome]) => {
      clearTimeout(grace);
      if (outcome.status === 'rejected') console.error('Shared browser shutdown failed', outcome.reason);
      process.exit(outcome.status === 'fulfilled' ? 0 : 1);
    });
  };
  const host = new BrowserSessionHost(pool, { idleTimeoutMs: settings.idleTimeoutMinutes * 60_000, onPoisoned: retire });
  const heartbeat = () => send({ type: 'heartbeat', usage: host.status() });
  const server = createServer(async (req, res) => {
    const provided = req.headers[KEY_HEADER];
    const given = Buffer.from(typeof provided === 'string' ? provided : '');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return res.writeHead(403).end();
    if (req.method !== 'POST' || req.url !== '/call') return res.writeHead(404).end();
    if (retiring) return res.writeHead(503).end();
    let request: BrowserCall;
    try { request = await readCall(req); } catch { return res.writeHead(400).end(); }
    try {
      const result = await host.call(request);
      heartbeat();
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
    } catch (error) {
      console.error('Shared browser request failed', error);
      return res.writeHead(500).end();
    }
  });
  const tick = setInterval(() => {
    heartbeat();
    void host.reap().then((idle) => { if (idle) retire(); }, (error) => console.error('Shared browser idle cleanup failed', error));
  }, HEARTBEAT_MS);
  process.on('disconnect', retire);
  process.on('SIGTERM', retire);
  process.on('SIGINT', retire);
  server.listen(0, '127.0.0.1', () => {
    send({ type: 'ready', port: (server.address() as { port: number }).port });
  });
}

process.once('message', start);
