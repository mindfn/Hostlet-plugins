import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { HEARTBEAT_MS } from './browser-process.ts';
import type { Init, ParentMessage, WorkerEvent } from './browser-process.ts';
import { DesktopBrowserPool } from './desktop-browser-pool.ts';
import type { ConnectOverCDP } from './desktop-browser-pool.ts';
import { desktopBridgeUnavailableError } from './desktop-bridge.ts';
import { consoleResolverArgs } from './host-boundary.ts';
import { rpcError } from './loopback-transport.ts';
import { BrowserSessionHost, CLOSE_GRACE_MS } from './session-host.ts';
import { SharedBrowserPool } from './shared-browser-pool.ts';
import type { BrowserBackend } from './shared-browser-pool.ts';

function createBackend(init: Init): BrowserBackend {
  const { chromium } = createRequire(import.meta.resolve('@playwright/mcp/package.json'))('playwright') as typeof import('playwright');
  if (init.effectiveBackend === 'desktop') {
    if (!init.desktopBrowser) {
      throw desktopBridgeUnavailableError('desktop backend configured without bridge credentials');
    }
    const connectOverCDP = chromium.connectOverCDP.bind(chromium) as unknown as ConnectOverCDP;
    return new DesktopBrowserPool(init.desktopBrowser, connectOverCDP);
  }
  return new SharedBrowserPool(() => {
    mkdirSync(init.profileDir, { recursive: true, mode: 0o700 });
    return chromium.launchPersistentContext(init.profileDir, {
      channel: init.settings.channel,
      headless: init.settings.headless,
      chromiumSandbox: true,
      args: consoleResolverArgs(init.entryUrl),
      ignoreDefaultArgs: ['--disable-extensions'],
      handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
    });
  });
}

function start(init: Init): void {
  const pool = createBackend(init);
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
    void Promise.allSettled([host.closeAll()]).then(([outcome]) => {
      clearTimeout(grace);
      if (outcome.status === 'rejected') console.error('Shared browser shutdown failed', outcome.reason);
      process.exit(outcome.status === 'fulfilled' ? 0 : 1);
    });
  };
  const host = new BrowserSessionHost(pool, {
    idleTimeoutMs: init.settings.idleTimeoutMinutes * 60_000,
    onPoisoned: retire,
  });
  const heartbeat = () => send({ type: 'heartbeat', usage: host.status() });
  const tick = setInterval(() => {
    heartbeat();
    void host.reap().then((idle) => { if (idle) retire(); }, (error) => console.error('Shared browser idle cleanup failed', error));
  }, HEARTBEAT_MS);

  process.on('message', (message: ParentMessage) => {
    if (message?.type !== 'call') return;
    const { reqId, payload } = message;
    if (retiring) {
      send({ type: 'call_result', reqId, reply: rpcError(payload.call.id, -32000, 'The shared browser is shutting down') });
      return;
    }
    void host.call(payload).then((reply) => {
      send({ type: 'call_result', reqId, reply });
      heartbeat();
    }, (error) => {
      console.error('Shared browser request failed', error);
      send({ type: 'call_error', reqId, error: error instanceof Error ? error.message : String(error) });
    });
  });

  process.on('disconnect', retire);
  process.on('SIGTERM', retire);
  process.on('SIGINT', retire);
  send({ type: 'ready' });
}

process.once('message', (message: ParentMessage) => {
  if (message?.type !== 'init') {
    console.error('Shared browser worker expected init message first');
    process.exit(2);
  }
  start(message);
});
