import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import type { Browser, BrowserContext } from 'playwright';
import { BrowserProcess, resolveEffectiveBackend } from '../src/browser-process.ts';
import type { BrowserSettings } from '../src/browser-process.ts';
import { DesktopBridgeTransport, callDesktopControl } from '../src/desktop-bridge.ts';
import type { DesktopBrowserConfig } from '../src/desktop-bridge.ts';
import { DesktopBrowserPool } from '../src/desktop-browser-pool.ts';
import type { ConnectOverCDP } from '../src/desktop-browser-pool.ts';
import { BrowserSessionHost } from '../src/session-host.ts';
import type { BrowserCall } from '../src/session-host.ts';

function makeEndpoint(dir: string, label: string): string {
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\hostlet-browser-unit-${label}-${process.pid}-${randomBytes(6).toString('hex')}`;
  }
  return join(dir, `${label}.sock`);
}

interface MockBridgeTab {
  tabId: number;
  targetId: string;
  sessionId: string;
  topicId: string;
  origin: 'agent' | 'human';
  adoptedByHuman: boolean;
  ephemeral: boolean;
  browserContextId: string | null;
  url: string;
  closed: boolean;
}

interface MockBridgeServer {
  config: DesktopBrowserConfig;
  tabs: MockBridgeTab[];
  leases: Array<{ topicId: string; callId: string; roots: string[]; connId: number; ended: boolean }>;
  controlCalls: Array<{ op: string; args: Record<string, unknown> | undefined; topicId: string | null }>;
  cdpCommands: Array<{ topicId: string; method: string; params: Record<string, unknown>; sessionId?: string }>;
  ephemerals: Map<string, { topicId: string; ownerId: number; disposed: boolean }>;
  addTab(spec: Partial<MockBridgeTab> & { topicId: string }): MockBridgeTab;
  dropAllConnections(): void;
  close(): Promise<void>;
}

/**
 * In-process NDJSON desktop bridge fake speaking the exact Step 1 cdp-bridge.mjs wire protocol
 * (key auth, role cdp/control, per-connection topicId binding, call.begin/call.end leases,
 * Browser.getVersion, Target.setAutoAttach/getTargetInfo/createBrowserContext/disposeBrowserContext,
 * closeAgentTabs, disconnect ephemeral disposal).
 */
async function startMockBridge(socketPath: string): Promise<MockBridgeServer> {
  const key = randomBytes(32).toString('base64url');
  const tabs: MockBridgeTab[] = [];
  const leases: MockBridgeServer['leases'] = [];
  const controlCalls: MockBridgeServer['controlCalls'] = [];
  const cdpCommands: MockBridgeServer['cdpCommands'] = [];
  const ephemerals = new Map<string, { topicId: string; ownerId: number; disposed: boolean }>();
  const sockets = new Set<Socket>();
  let nextConnId = 1;
  let nextTabId = 1;
  let nextEphemeralId = 1;

  const server: Server = createServer((sock) => {
    sockets.add(sock);
    const connId = nextConnId++;
    let authed = false;
    let role: 'cdp' | 'control' | null = null;
    let topicId: string | null = null;
    let buf = '';
    const activeLeaseIds = new Set<string>();

    const send = (payload: Record<string, unknown>) => {
      if (!sock.destroyed) sock.write(`${JSON.stringify(payload)}\n`);
    };

    const handleControl = (id: unknown, op: string, args: Record<string, unknown> | undefined, wrapControl: boolean) => {
      const effectiveTopic = role === 'cdp' ? topicId : (typeof args?.topicId === 'string' ? args.topicId : null);
      controlCalls.push({ op, args, topicId: effectiveTopic });
      const reply = (body: Record<string, unknown>) => send({ ...(wrapControl ? { control: true } : {}), id, ...body });
      if (op === 'ping') return reply({ result: { ok: true, role, topicId } });
      if (op === 'call.begin') {
        if (role !== 'cdp' || !topicId) return reply({ error: 'call.begin requires topic-bound CDP connection' });
        const callId = String(args?.callId ?? '');
        const roots = Array.isArray(args?.roots) ? args.roots.map(String) : [];
        activeLeaseIds.add(callId);
        leases.push({ topicId, callId, roots, connId, ended: false });
        return reply({ result: { ok: true, callId, topicId } });
      }
      if (op === 'call.end') {
        const callId = String(args?.callId ?? '');
        activeLeaseIds.delete(callId);
        for (const lease of leases) {
          if (lease.connId === connId && lease.callId === callId) lease.ended = true;
        }
        return reply({ result: { ok: true } });
      }
      if (op === 'closeAgentTabs') {
        let closed = 0;
        let kept = 0;
        for (const tab of tabs) {
          if (tab.closed || tab.topicId !== effectiveTopic) continue;
          if (tab.ephemeral || (tab.origin === 'agent' && !tab.adoptedByHuman)) {
            tab.closed = true;
            closed++;
          } else {
            kept++;
          }
        }
        let disposedEphemerals = 0;
        for (const eph of ephemerals.values()) {
          if (!eph.disposed && eph.topicId === effectiveTopic) {
            eph.disposed = true;
            disposedEphemerals++;
          }
        }
        return reply({ result: { closed, kept, disposedEphemerals } });
      }
      return reply({ error: `Unsupported op: ${op}` });
    };

    const handleCdp = (msg: Record<string, unknown>) => {
      const id = msg.id;
      const method = String(msg.method ?? '');
      const params = (msg.params ?? {}) as Record<string, unknown>;
      const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : undefined;
      cdpCommands.push({ topicId: topicId!, method, params, sessionId });
      const ok = (result: Record<string, unknown> = {}) => send({ id, ...(sessionId ? { sessionId } : {}), result });
      const fail = (message: string) => send({ id, ...(sessionId ? { sessionId } : {}), error: { code: -32000, message } });

      if (!sessionId) {
        if (method === 'Browser.getVersion') {
          return ok({
            protocolVersion: '1.3',
            product: 'Chrome/145.0.0.0',
            revision: 'hostlet-desktop',
            userAgent: 'Mozilla/5.0 HostletDesktopTest',
            jsVersion: '14.5',
          });
        }
        if (method === 'Target.setAutoAttach') return ok({});
        if (method === 'Target.getTargetInfo') {
          if (params.targetId === undefined) {
            return ok({ targetInfo: { targetId: 'browser', type: 'browser', title: '', url: '', attached: true, canAccessOpener: false } });
          }
          return fail(`Unknown targetId: ${String(params.targetId)}`);
        }
        if (method === 'Target.createBrowserContext') {
          const browserContextId = `ephemeral-${nextEphemeralId++}`;
          ephemerals.set(browserContextId, { topicId: topicId!, ownerId: connId, disposed: false });
          return ok({ browserContextId });
        }
        if (method === 'Target.disposeBrowserContext') {
          const ctxId = String(params.browserContextId ?? '');
          const eph = ephemerals.get(ctxId);
          if (!eph || eph.topicId !== topicId) return fail(`Unknown browserContextId: ${ctxId}`);
          eph.disposed = true;
          return ok({});
        }
        if (method === 'Browser.setDownloadBehavior') {
          // Mirror real cdp-bridge.mjs validation: downloadPath MUST stay inside the active connection's lease roots.
          if (typeof params.downloadPath === 'string' && params.downloadPath) {
            const active = leases.filter((l) => l.connId === connId && !l.ended);
            if (active.length !== 1) return fail('File operation requires an active call lease with authorized roots');
            const allowed = active[0]!.roots.some((root) => params.downloadPath === root || String(params.downloadPath).startsWith(root));
            if (!allowed) return fail(`File path is outside authorized topic roots: ${params.downloadPath}`);
          }
          return ok({});
        }
        if (method === 'Storage.getCookies') return ok({ cookies: [] });
        return fail(`Disallowed root CDP command: ${method}`);
      }
      return ok({});
    };

    sock.setEncoding('utf8');
    sock.on('data', (chunk) => {
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (!authed) {
          if (msg.type !== 'auth' || msg.key !== key) {
            send({ type: 'auth_error', error: 'Forbidden' });
            sock.end();
            return;
          }
          if (msg.role === 'cdp' && typeof msg.topicId === 'string' && msg.topicId) {
            authed = true;
            role = 'cdp';
            topicId = msg.topicId;
            send({ type: 'auth_ok', role: 'cdp', topicId });
            return;
          }
          if (msg.role === 'control') {
            authed = true;
            role = 'control';
            send({ type: 'auth_ok', role: 'control' });
            return;
          }
          send({ type: 'auth_error', error: 'Invalid auth' });
          sock.end();
          return;
        }
        if (role === 'control' || msg.control === true) {
          handleControl(msg.id, String(msg.op ?? ''), msg.args as Record<string, unknown> | undefined, msg.control === true);
          continue;
        }
        handleCdp(msg);
      }
    });

    const cleanup = () => {
      sockets.delete(sock);
      for (const callId of activeLeaseIds) {
        for (const lease of leases) {
          if (lease.connId === connId && lease.callId === callId) lease.ended = true;
        }
      }
      activeLeaseIds.clear();
      for (const eph of ephemerals.values()) {
        if (eph.ownerId === connId) eph.disposed = true;
      }
    };
    sock.once('close', cleanup);
    sock.once('error', cleanup);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });

  return {
    config: { socket: socketPath, key },
    tabs,
    leases,
    controlCalls,
    cdpCommands,
    ephemerals,
    addTab(spec) {
      const tabId = nextTabId++;
      const tab: MockBridgeTab = {
        tabId,
        targetId: spec.targetId ?? `target-${tabId}`,
        sessionId: spec.sessionId ?? `session-${tabId}`,
        topicId: spec.topicId,
        origin: spec.origin ?? 'agent',
        adoptedByHuman: spec.adoptedByHuman ?? false,
        ephemeral: spec.ephemeral ?? false,
        browserContextId: spec.browserContextId ?? null,
        url: spec.url ?? 'https://example.test/',
        closed: false,
      };
      tabs.push(tab);
      return tab;
    },
    dropAllConnections() {
      for (const sock of [...sockets]) sock.destroy();
    },
    async close() {
      for (const sock of [...sockets]) sock.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

class FakePage extends EventEmitter {
  private closed = false;
  isClosed() { return this.closed; }
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }
}

class FakeContext extends EventEmitter {
  readonly open = new Set<FakePage>();
  readonly parent: FakeBrowser;
  closeCalls = 0;
  constructor(parent: FakeBrowser) { super(); this.parent = parent; }
  browser() { return this.parent; }
  pages() { return [...this.open]; }
  async newPage() {
    const page = new FakePage();
    this.open.add(page);
    page.once('close', () => this.open.delete(page));
    this.emit('page', page);
    return page;
  }
  async close() {
    this.closeCalls++;
    for (const page of [...this.open]) await page.close();
    this.emit('close');
  }
}

class FakeBrowser extends EventEmitter {
  readonly defaultContext: FakeContext;
  readonly isolated = new Set<FakeContext>();
  readonly transport: DesktopBridgeTransport;
  closeCalls = 0;
  constructor(transport: DesktopBridgeTransport, initialPages = 0) {
    super();
    this.transport = transport;
    this.defaultContext = new FakeContext(this);
    for (let i = 0; i < initialPages; i++) {
      const p = new FakePage();
      this.defaultContext.open.add(p);
      p.once('close', () => this.defaultContext.open.delete(p));
    }
    transport.onDisconnect(() => this.emit('disconnected'));
  }
  contexts() { return [this.defaultContext, ...this.isolated]; }
  async newContext() {
    const ctx = new FakeContext(this);
    this.isolated.add(ctx);
    ctx.once('close', () => this.isolated.delete(ctx));
    return ctx;
  }
  async close() {
    this.closeCalls++;
    this.transport.close();
  }
}

test('resolveEffectiveBackend picks desktop only when desktopBrowser is injected and backend is not standalone', () => {
  const cfg = { socket: '/tmp/b.sock', key: 'k'.repeat(32) };
  assert.equal(resolveEffectiveBackend('desktop', cfg), 'desktop');
  assert.equal(resolveEffectiveBackend(undefined, cfg), 'desktop');
  assert.equal(resolveEffectiveBackend('standalone', cfg), 'standalone');
  assert.equal(resolveEffectiveBackend('desktop', undefined), 'standalone');
  assert.equal(resolveEffectiveBackend('standalone', undefined), 'standalone');
});

test('bundled Playwright connectOverCDP accepts DesktopBridgeTransport, scopes isolatedContext downloadPath to topic roots, and preserves defaultContext on close', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hl-pw-contract-'));
  const topicDir = join(dir, 'topic-a');
  mkdirSync(topicDir, { recursive: true });
  const bridge = await startMockBridge(makeEndpoint(dir, 'contract'));
  t.after(async () => {
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const { chromium } = createRequire(import.meta.resolve('@playwright/mcp/package.json'))('playwright') as typeof import('playwright');
  const connectOverCDP = chromium.connectOverCDP.bind(chromium) as unknown as ConnectOverCDP;
  const transport = await DesktopBridgeTransport.connect(bridge.config, 'top_contract');
  t.after(() => transport.close());

  const browser = await connectOverCDP(transport, {
    isLocal: true,
    noDefaults: true,
    artifactsDir: join(topicDir, 'tmp', 'browser'),
  });
  assert.equal(browser.contexts().length, 1);
  assert.ok(bridge.cdpCommands.some((c) => c.topicId === 'top_contract' && c.method === 'Browser.getVersion'));
  assert.ok(bridge.cdpCommands.some((c) => c.topicId === 'top_contract' && c.method === 'Target.setAutoAttach'));
  // noDefaults: true prevents connectOverCDP from sending Browser.setDownloadBehavior on defaultContext.
  assert.equal(bridge.cdpCommands.some((c) => c.method === 'Browser.setDownloadBehavior'), false);

  // Creating an isolatedContext while a per-call lease is active sends Browser.setDownloadBehavior inside topicDir!
  await transport.control('call.begin', { callId: 'c-isolated', roots: [topicDir] });
  const isolated = await browser.newContext();
  const dlCmd = bridge.cdpCommands.find((c) => c.method === 'Browser.setDownloadBehavior');
  assert.ok(dlCmd, 'isolated context sent Browser.setDownloadBehavior');
  assert.equal(dlCmd.params.downloadPath, join(topicDir, 'tmp', 'browser'));
  await isolated.close();
  assert.equal([...bridge.ephemerals.values()].every((e) => e.disposed), true);
  await transport.control('call.end', { callId: 'c-isolated' });

  // Disconnecting browser closes transport cleanly and marks ephemeral contexts disposed.
  await browser.close();
  assert.equal(transport.connected, false);
});

test('DesktopBrowserPool fails closed when desktop bridge is unreachable or auth is rejected (never falls back to external Chrome)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hl-fail-closed-'));
  const topicDir = join(dir, 'topic-fc');
  mkdirSync(topicDir, { recursive: true });
  const bridge = await startMockBridge(makeEndpoint(dir, 'fc'));
  t.after(async () => {
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  });

  let connectInvocations = 0;
  const fakeConnect: ConnectOverCDP = async () => {
    connectInvocations++;
    throw new Error('should not be reached');
  };

  // 1. Wrong key -> Fail-Closed
  const badKeyPool = new DesktopBrowserPool({ socket: bridge.config.socket, key: 'wrong-key-'.padEnd(32, 'x') }, fakeConnect, { connectTimeoutMs: 1000 });
  const badKeyHost = new BrowserSessionHost(badKeyPool, { idleTimeoutMs: 60_000, onPoisoned() {} });
  const badKeyReply = await badKeyHost.call({
    topicId: 'top_fc', binding: 'b1', roots: [topicDir],
    call: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_snapshot', arguments: {} } },
  });
  assert.ok('error' in badKeyReply);
  assert.match(badKeyReply.error.message, /Desktop built-in browser bridge is unavailable/i);
  assert.match(badKeyReply.error.message, /standalone/i);
  assert.equal(connectInvocations, 0);

  // 2. Missing/dead socket -> Fail-Closed
  const missingPool = new DesktopBrowserPool({ socket: makeEndpoint(dir, 'does-not-exist'), key: bridge.config.key }, fakeConnect, { connectTimeoutMs: 1000 });
  const missingHost = new BrowserSessionHost(missingPool, { idleTimeoutMs: 60_000, onPoisoned() {} });
  const missingReply = await missingHost.call({
    topicId: 'top_fc', binding: 'b2', roots: [topicDir],
    call: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'browser_navigate', arguments: { url: 'https://example.test' } } },
  });
  assert.ok('error' in missingReply);
  assert.match(missingReply.error.message, /Desktop built-in browser bridge is unavailable/i);
  assert.equal(connectInvocations, 0);
  await badKeyHost.closeAll();
  await missingHost.closeAll();
});

test('DesktopBrowserPool preserves human/adopted tabs on browser_close, idle reap, and pool.close, isolates per-call leases across topics, and reconnects after drop', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hl-desktop-life-'));
  const topicA = join(dir, 'topic-a');
  const topicB = join(dir, 'topic-b');
  mkdirSync(topicA, { recursive: true });
  mkdirSync(topicB, { recursive: true });
  const bridge = await startMockBridge(makeEndpoint(dir, 'life'));
  t.after(async () => {
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // Pre-existing human-adopted tab and un-adopted agent tab in top_A (simulating reconnect / human adoption).
  const humanTab = bridge.addTab({ topicId: 'top_A', origin: 'human', adoptedByHuman: true });
  const adoptedTab = bridge.addTab({ topicId: 'top_A', origin: 'agent', adoptedByHuman: true });
  const agentTab = bridge.addTab({ topicId: 'top_A', origin: 'agent', adoptedByHuman: false });
  const topicBTab = bridge.addTab({ topicId: 'top_B', origin: 'agent', adoptedByHuman: false });

  const browsers: FakeBrowser[] = [];
  const pool = new DesktopBrowserPool(bridge.config, async (transport) => {
    const fake = new FakeBrowser(transport, 1);
    browsers.push(fake);
    return fake as unknown as Browser;
  }, { connectTimeoutMs: 2000 });

  let now = 0;
  const host = new BrowserSessionHost(pool, {
    idleTimeoutMs: 15 * 60_000,
    onPoisoned() { assert.fail('unexpected timeout'); },
    now: () => now,
    async open(_roots, prepare) {
      return {
        async request(_method, params) {
          const ctx = await prepare();
          // Existing pages on desktop MUST NOT be closed on connect!
          assert.equal(ctx.pages().length, 1);
          // Attempting context.close() or browser.close() from MCP must be a no-op!
          await ctx.close();
          await ctx.browser()!.close();
          return { jsonrpc: '2.0', id: 0, result: { ok: true, params } };
        },
        notify() {},
        async close() {},
      };
    },
  });

  // Dual-topic concurrent calls + same-topic second member:
  // A:ann and A:bob share one topic-bound connection for top_A, while B:pat gets a separate connection for top_B.
  const [resA, resABob, resB] = await Promise.all([
    host.call({ topicId: 'top_A', binding: 'A:ann', roots: [topicA], call: { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'browser_snapshot', arguments: {} } } }),
    host.call({ topicId: 'top_A', binding: 'A:bob', roots: [topicA], call: { jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'browser_snapshot', arguments: {} } } }),
    host.call({ topicId: 'top_B', binding: 'B:pat', roots: [topicB], call: { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'browser_snapshot', arguments: {} } } }),
  ]);
  assert.ok('result' in resA && resA.id === 10);
  assert.ok('result' in resABob && resABob.id === 14);
  assert.ok('result' in resB && resB.id === 11);
  assert.equal(browsers.length, 2, 'two topics open two topic-bound connections; same-topic peers share one');
  // Neither defaultContext was ever closed!
  assert.equal(browsers[0]!.defaultContext.closeCalls, 0);
  assert.equal(browsers[1]!.defaultContext.closeCalls, 0);
  // All three call leases began with exact topic roots and ended immediately after call completion.
  assert.equal(bridge.leases.length, 3);
  assert.deepEqual(bridge.leases.find((l) => l.topicId === 'top_A')?.roots, [topicA]);
  assert.deepEqual(bridge.leases.find((l) => l.topicId === 'top_B')?.roots, [topicB]);
  assert.equal(bridge.leases.every((l) => l.ended), true);

  // Explicit browser_close on top_A closes ONLY un-adopted agentTab, keeps humanTab, adoptedTab, and untouched top_B tab!
  const closeReply = await host.call({
    topicId: 'top_A', binding: 'A:ann', roots: [topicA],
    call: { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'browser_close', arguments: {} } },
  });
  assert.ok('result' in closeReply);
  assert.equal(agentTab.closed, true);
  assert.equal(humanTab.closed, false);
  assert.equal(adoptedTab.closed, false);
  assert.equal(topicBTab.closed, false);

  // If the desktop bridge disconnects (e.g. shell reset), next call cleanly detects dead view and reconnects.
  bridge.dropAllConnections();
  await new Promise((r) => setTimeout(r, 40));
  const afterDrop = await host.call({
    topicId: 'top_A', binding: 'A:ann', roots: [topicA],
    call: { jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'browser_snapshot', arguments: {} } },
  });
  assert.ok('result' in afterDrop && afterDrop.id === 13);
  assert.equal(browsers.length, 3);

  // Topic idle reap: closes un-adopted agent tabs on top_B via control op, NEVER closes human/adopted tabs, then retires worker!
  now += 31 * 60_000;
  assert.equal(await host.reap(), false);
  assert.equal(topicBTab.closed, true);
  assert.equal(humanTab.closed, false);
  assert.equal(adoptedTab.closed, false);
  assert.deepEqual(host.status(), { browserRunning: false, sessions: 0, pages: 0 });
  now += 15 * 60_000;
  assert.equal(await host.reap(), true);
  await host.closeAll();

  // Control helper sanity check
  const ping = await callDesktopControl<{ ok: boolean; role: string }>(bridge.config, 'ping');
  assert.deepEqual(ping, { ok: true, role: 'control', topicId: null });
});

test('real forked process-entry worker communicates over parent-child IPC with zero TCP LISTEN ports', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hl-zero-tcp-worker-'));
  const topicDir = join(dir, 'topic-z');
  const profileDir = join(dir, 'profile');
  mkdirSync(topicDir, { recursive: true });
  const bridge = await startMockBridge(makeEndpoint(dir, 'zerotcp'));
  t.after(async () => {
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const desktopSettings: BrowserSettings = {
    backend: 'desktop',
    headless: true,
    channel: 'chrome',
    idleTimeoutMinutes: 15,
  };
  const manager = new BrowserProcess(desktopSettings, profileDir, 'hostlet://app', {
    desktopBrowser: bridge.config,
  });
  t.after(async () => { await manager.stop(); });

  assert.equal(manager.status().effectiveBackend, 'desktop');
  const ready = await manager.ready();
  assert.ok(ready.pid && ready.pid > 0);

  // Invoke browser_close over IPC through the real forked process-entry.ts worker -> real mock desktop bridge!
  bridge.addTab({ topicId: 'top_Z', origin: 'agent', adoptedByHuman: false });
  bridge.addTab({ topicId: 'top_Z', origin: 'human', adoptedByHuman: true });
  const reply = await manager.call({
    topicId: 'top_Z',
    binding: JSON.stringify(['top_Z', 'ann']),
    roots: [topicDir],
    call: { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'browser_close', arguments: {} } },
  });
  assert.ok('result' in reply && reply.id === 7);
  assert.match(JSON.stringify(reply.result), /Closed 1 agent tab.*kept 1 human-opened or adopted tab/i);

  // Verify the forked worker process listens on ZERO TCP ports (both POSIX and Windows)!
  if (process.platform === 'win32') {
    const out = execFileSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8' });
    const pidRe = new RegExp(`^\\s*TCP\\s+\\S+\\s+\\S+\\s+LISTENING\\s+${ready.pid}\\s*$`, 'i');
    const listenLines = out.split(/\r?\n/).filter((line) => pidRe.test(line));
    assert.deepEqual(listenLines, [], `worker pid ${ready.pid} must not listen on any TCP port`);
  } else if (process.platform === 'darwin' || process.platform === 'linux') {
    let listening = '';
    try {
      listening = execFileSync('lsof', ['-nP', '-a', '-p', String(ready.pid), '-iTCP', '-sTCP:LISTEN'], { encoding: 'utf8' });
    } catch {
      listening = '';
    }
    const listenLines = listening.split(/\r?\n/).filter((line) => /\(LISTEN\)/.test(line));
    assert.deepEqual(listenLines, [], `worker pid ${ready.pid} must not listen on any TCP port`);
  }
});

test('concurrent reconnect on the same binding coalesces into one replacement session with zero leaked views', async () => {
  let createdViews = 0;
  let disposedViews = 0;
  let aliveFirst = true;
  let openCalls = 0;

  const backend = {
    running: true,
    pageCount: 0,
    view(owner: { topicId: string; binding: string }) {
      const idx = ++createdViews;
      let disposed = false;
      return {
        owner,
        isAlive: () => !disposed && (idx > 1 || aliveFirst),
        async prepare() { return {} as BrowserContext; },
        async dispose() {
          if (disposed) return;
          // Delay disposal of the dead first view so two concurrent callers race inside session().
          if (idx === 1) await new Promise((r) => setTimeout(r, 40));
          disposed = true;
          disposedViews++;
        },
      };
    },
    async closeTopic() {},
    async close() {},
  };

  const host = new BrowserSessionHost(backend, {
    idleTimeoutMs: 60_000,
    onPoisoned() { assert.fail('unexpected timeout'); },
    async open() {
      const id = ++openCalls;
      return {
        async request() { return { jsonrpc: '2.0', id: 0, result: { sessionNum: id } }; },
        notify() {},
        async close() {},
      };
    },
  });

  // Establish initial session #1.
  const first = await host.call({
    topicId: 'top_c', binding: 'top_c:ann', roots: ['/tmp'],
    call: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_snapshot', arguments: {} } },
  });
  assert.ok('result' in first);
  assert.equal(createdViews, 1);

  // Mark session #1 dead and fire TWO concurrent calls on the SAME binding!
  aliveFirst = false;
  const [r1, r2] = await Promise.all([
    host.call({
      topicId: 'top_c', binding: 'top_c:ann', roots: ['/tmp'],
      call: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'browser_snapshot', arguments: {} } },
    }),
    host.call({
      topicId: 'top_c', binding: 'top_c:ann', roots: ['/tmp'],
      call: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'browser_snapshot', arguments: {} } },
    }),
  ]);
  assert.ok('result' in r1 && r1.id === 2);
  assert.ok('result' in r2 && r2.id === 3);
  assert.equal(createdViews, 2, 'concurrent reconnect must create exactly one replacement view');
  assert.equal(openCalls, 2, 'both concurrent callers must share the single replacement session');
  assert.deepEqual(r1.result, { sessionNum: 2 });
  assert.deepEqual(r2.result, { sessionNum: 2 });

  await host.closeAll();
  assert.equal(disposedViews, createdViews, 'every created view must be disposed on shutdown');
});

test('queued desktop call cancelled by timeout/poisoning never opens a lease or executes even when close is delayed', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hl-desktop-timeout-queue-'));
  const topicDir = join(dir, 'topic-q');
  mkdirSync(topicDir, { recursive: true });
  const bridge = await startMockBridge(makeEndpoint(dir, 'timeoutq'));
  t.after(async () => {
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const pool = new DesktopBrowserPool(bridge.config, async (transport) => {
    return new FakeBrowser(transport, 1) as unknown as Browser;
  }, { connectTimeoutMs: 2000 });

  let releaseFirstCall!: () => void;
  const executedCalls: unknown[] = [];
  let poisonedTriggered = false;
  const host = new BrowserSessionHost(pool, {
    idleTimeoutMs: 60_000,
    deadlineMs: 60,
    onPoisoned() {
      poisonedTriggered = true;
      // Intentionally delay closeAll (mirroring real process retire / delayed shutdown).
      setTimeout(() => { void host.closeAll(); }, 180);
    },
    async open() {
      return {
        async request(_method, params) {
          executedCalls.push(params);
          if (executedCalls.length === 1) {
            await new Promise<void>((resolve) => { releaseFirstCall = resolve; });
          }
          return { jsonrpc: '2.0', id: 0, result: { ok: true } };
        },
        notify() {},
        async close() {},
      };
    },
  });

  const p1 = host.call({
    topicId: 'top_Q', binding: 'top_Q:ann', roots: [topicDir],
    call: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_click', arguments: { step: 1 } } },
  });
  // Slight yield so p1 acquires lease #1 and enters request(), then queue p2 behind it on the same topic.
  await new Promise((r) => setTimeout(r, 15));
  const p2 = host.call({
    topicId: 'top_Q', binding: 'top_Q:bob', roots: [topicDir],
    call: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'browser_click', arguments: { step: 2 } } },
  });

  const [res1, res2] = await Promise.all([p1, p2]);
  assert.ok('error' in res1 && res1.error.code === -32001);
  assert.ok('error' in res2 && (res2.error.code === -32001 || res2.error.code === -32000));

  // Release p1 BEFORE delayed closeAll runs: p2 MUST NOT acquire call.begin or invoke request()!
  releaseFirstCall?.();
  await new Promise((r) => setTimeout(r, 250));

  assert.equal(poisonedTriggered, true);
  assert.equal(bridge.leases.length, 1, `queued timed-out call must never open a second lease: ${JSON.stringify(bridge.leases)}`);
  assert.equal(executedCalls.length, 1, `queued timed-out call must never execute tool action: ${JSON.stringify(executedCalls)}`);
  await host.closeAll();
});
