import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { MountedServer, ProbedTool } from 'hostlet/sdk';
import type { BrowserContext } from 'playwright';
import browser from '../index.ts';
import { BrowserProcess } from '../src/browser-process.ts';
import { consoleResolverArgs } from '../src/host-boundary.ts';
import { LoopbackTransport } from '../src/loopback-transport.ts';
import { openPlaywright } from '../src/playwright-mcp.ts';
import { BrowserSessionHost } from '../src/session-host.ts';
import type { BrowserCall } from '../src/session-host.ts';
import { MAX_PAGES_PER_BROWSER, MAX_PAGES_PER_TOPIC, SharedBrowserPool } from '../src/shared-browser-pool.ts';

class StubPage extends EventEmitter {
  private closed = false;
  private readonly parent: StubPage | null;
  constructor(parent: StubPage | null) { super(); this.parent = parent; }
  async opener() { return this.parent; }
  isClosed() { return this.closed; }
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }
}

class StubBrowser extends EventEmitter {
  readonly contexts = new Set<StubContext>();
  async newContext() {
    const context = new StubContext(this);
    this.contexts.add(context);
    context.once('close', () => this.contexts.delete(context));
    return context;
  }
  async close() { await Promise.all([...this.contexts].map((context) => context.close())); }
}

class StubContext extends EventEmitter {
  private readonly open = new Set<StubPage>();
  private readonly parent: StubBrowser;
  constructor(parent: StubBrowser) { super(); this.parent = parent; }
  browser() { return this.parent; }
  pages() { return [...this.open]; }
  async newPage() { return this.create(null); }
  create(opener: StubPage | null) {
    const page = new StubPage(opener);
    this.open.add(page);
    page.once('close', () => this.open.delete(page));
    this.emit('page', page);
    return page;
  }
  async close() {
    await Promise.all([...this.open].map((page) => page.close()));
    this.emit('close');
  }
}

async function fixture() {
  const browser = new StubBrowser();
  const real = await browser.newContext();
  let launches = 0;
  const pool = new SharedBrowserPool(async () => {
    launches++;
    return real as unknown as BrowserContext;
  });
  return { real, pool, launches: () => launches };
}

test('live and newly attached views share their topic tabs including popups and isolated tabs', async () => {
  const { real, pool, launches } = await fixture();
  const ann = pool.view({ topicId: 'one', binding: 'ann' });
  const pat = pool.view({ topicId: 'one', binding: 'pat' });
  const other = pool.view({ topicId: 'two', binding: 'other' });
  assert.equal(launches(), 0);
  const [a, b, c] = await Promise.all([ann.prepare(), pat.prepare(), other.prepare()]);
  assert.equal(launches(), 1);
  const theirEvents: unknown[] = [];
  b.on('page', (page) => theirEvents.push(page));
  c.on('page', () => assert.fail('cross-topic page event'));

  const first = await a.newPage();
  const second = await b.newPage();
  assert.deepEqual(a.pages(), [first, second]);
  assert.deepEqual(b.pages(), [second, first]);
  assert.deepEqual(c.pages(), []);
  const popup = real.create(first as unknown as StubPage);
  await setImmediate();
  assert.deepEqual(theirEvents, [first, second, popup]);
  assert.deepEqual(b.pages(), [second, first, popup]);
  const isolated = await a.browser()!.newContext();
  const privateContextTab = await isolated.newPage();
  assert.deepEqual(isolated.pages(), [privateContextTab]);
  assert.deepEqual(a.pages(), [first, popup, second], 'the originating binding receives the tab through the isolated view only');
  assert.deepEqual(b.pages(), [second, first, popup, privateContextTab]);
  assert.deepEqual(c.pages(), []);

  await a.close();
  await c.browser()!.close();
  assert.equal(pool.pageCount, 4);
  await b.pages()[1]!.close();
  assert.equal(first.isClosed(), true);
  await ann.dispose();
  assert.equal(privateContextTab.isClosed(), true);
  assert.deepEqual(b.pages(), [second, popup]);
  await pool.close();
  assert.equal(pool.pageCount, 0);
});

test('tabs reserve topic and browser quotas before concurrent opens, including isolated contexts', async () => {
  const { pool, real } = await fixture();
  const main = await pool.view({ topicId: 'one', binding: 'ann' }).prepare();
  const isolated = await main.browser()!.newContext();
  const attempts = await Promise.allSettled(Array.from({ length: MAX_PAGES_PER_TOPIC + 1 }, (_, i) =>
    i % 2 ? isolated.newPage() : main.newPage()));
  assert.equal(attempts.filter(({ status }) => status === 'fulfilled').length, MAX_PAGES_PER_TOPIC);
  const rejected = attempts.find(({ status }) => status === 'rejected');
  assert.ok(rejected?.status === 'rejected');
  assert.match(String(rejected.reason), /this topic already has 20 tabs/i);
  const excess = real.create(main.pages()[0] as unknown as StubPage);
  await setImmediate();
  assert.ok(excess.isClosed(), 'a popup past the topic quota is closed');
  const remainingTopics = MAX_PAGES_PER_BROWSER / MAX_PAGES_PER_TOPIC - 1;
  const views = await Promise.all(Array.from({ length: remainingTopics + 1 }, (_, i) =>
    pool.view({ topicId: `other-${i}`, binding: 'pat' }).prepare()));
  const all = await Promise.allSettled(views.flatMap((context) =>
    Array.from({ length: MAX_PAGES_PER_TOPIC }, () => context.newPage())));
  assert.equal(all.filter(({ status }) => status === 'fulfilled').length, MAX_PAGES_PER_BROWSER - MAX_PAGES_PER_TOPIC);
  assert.equal(pool.pageCount, MAX_PAGES_PER_BROWSER);
  await assert.rejects(views.at(-1)!.newPage(), /shared browser already has 100 tabs/i);
  await pool.close();
});

test('discovery uses the pinned Playwright definitions without opening a browser; the transport supplies only host roots', async () => {
  let launches = 0;
  const metadata = await openPlaywright(() => [], async () => {
    launches++;
    throw new Error('Chrome started during discovery');
  });
  try {
    const reply = await metadata.request('tools/list');
    assert.ok('result' in reply);
    const { tools } = reply.result as { tools: { name: string }[] };
    assert.ok(tools.some(({ name }) => name === 'browser_take_screenshot'));
    assert.equal(launches, 0);
  } finally {
    await metadata.close();
  }
  const roots = [join(tmpdir(), 'current topic'), join(tmpdir(), 'inherited project')];
  const transport = new LoopbackTransport(() => roots);
  const reply = Promise.withResolvers<unknown>();
  transport.onmessage = reply.resolve;
  await transport.send({ jsonrpc: '2.0', id: 'server', method: 'roots/list', params: { roots: ['/outside'] } });
  assert.deepEqual(await reply.promise, {
    jsonrpc: '2.0', id: 'server', result: { roots: roots.map((root) => ({ uri: pathToFileURL(root).href })) },
  });
  await transport.close();
});

const browserCall = (topicId: string, id = 1): BrowserCall => ({
  topicId, binding: JSON.stringify([topicId, 'ann']), roots: [tmpdir()],
  call: { jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'fixture' } },
});

test('idle cleanup closes one topic at a time and waits the configured process idle period', async () => {
  const minute = 60_000;
  const { pool } = await fixture();
  let now = 0;
  let released = 0;
  const host = new BrowserSessionHost(pool, {
    idleTimeoutMs: 15 * minute, onPoisoned() { assert.fail('unexpected timeout'); }, now: () => now,
    async open(_roots, prepare) {
      return {
        async request() {
          await (await prepare()).newPage();
          return { jsonrpc: '2.0', id: 99, result: {} };
        },
        notify() {},
        async close() { released++; },
      };
    },
  });
  assert.equal((await host.call(browserCall('alpha'))).id, 1);
  now += 25 * minute;
  await host.call(browserCall('beta'));
  now += 5 * minute;
  assert.equal(await host.reap(), false);
  assert.deepEqual(host.status(), { browserRunning: true, sessions: 1, pages: 1 });
  assert.equal(released, 1);
  now += 25 * minute;
  assert.equal(await host.reap(), false);
  assert.deepEqual(host.status(), { browserRunning: false, sessions: 0, pages: 0 });
  now += 15 * minute - 1;
  assert.equal(await host.reap(), false);
  now++;
  assert.equal(await host.reap(), true);
  assert.equal(released, 2);
});

test('a timed-out call fails once and retires its session host before further work', async () => {
  const { pool } = await fixture();
  let calls = 0;
  const poisoned = Promise.withResolvers<void>();
  const host = new BrowserSessionHost(pool, {
    idleTimeoutMs: 900_000, deadlineMs: 30, onPoisoned: poisoned.resolve,
    async open() {
      return { request() { calls++; return new Promise(() => {}); }, notify() {}, async close() {} };
    },
  });
  const result = await host.call(browserCall('alpha'));
  assert.ok('error' in result);
  assert.equal(result.error.code, -32001);
  await poisoned.promise;
  assert.ok('error' in await host.call(browserCall('beta')));
  assert.equal(calls, 1);
  await host.closeAll();
});

test('the mounted catalog hides and rejects unsafe worker code before Chrome starts', async (test) => {
  const root = mkdtempSync(join(tmpdir(), 'hostlet-browser-mount-'));
  const effects: unknown[] = [];
  const ops = new Map<string, () => unknown>();
  let mounted: MountedServer | undefined;
  const plugin = browser(
    { path: (...parts: string[]) => join(root, ...parts) } as never,
    { id: 'browser', config: { all: () => settings } } as never,
  );
  const topicDir = join(root, 'topic');
  const services: Record<string, unknown> = {
    entry: {
      url: 'http://127.0.0.1:4471',
      group: () => () => {},
      op: (op: { name: string; run: () => unknown }) => {
        ops.set(op.name, op.run);
        return () => {};
      },
    },
    topics: {
      get: () => ({ deletedAt: null, archivedAt: null, dir: topicDir }),
      refsOf: () => [],
    },
    tools: { mount: (_name: string, server: MountedServer) => { mounted = server; return () => {}; } },
  };
  plugin.start({
    get: (name: string) => services[name],
    when: (name: string, use: (service: unknown) => unknown) => effects.push(use(services[name])),
    on: () => {},
    effect: (undo: unknown) => effects.push(undo),
    name: 'browser',
  } as never);
  test.after(async () => {
    for (const effect of effects) if (typeof effect === 'function') await (effect as () => unknown)();
    rmSync(root, { recursive: true, force: true });
  });
  assert.ok(mounted);
  const caller = { topicId: 'topic', member: { id: 'member' } } as never;
  const call = (id: number, method: string, params?: unknown) => mounted!.handle(
    { jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }, caller, {},
  ) as Promise<{ error?: { code: number; message: string }; result?: { tools: ProbedTool[] } }>;
  assert.ok(!('error' in await call(1, 'initialize', { protocolVersion: '2025-03-26' })));
  const listed = await call(2, 'tools/list');
  const names = listed.result!.tools.map(({ name }) => name);
  assert.ok(names.includes('browser_navigate'));
  assert.ok(names.includes('browser_evaluate'));
  assert.ok(!names.includes('browser_run_code_unsafe'));
  const rejected = await call(3, 'tools/call', { name: 'browser_run_code_unsafe', arguments: {} });
  assert.equal(rejected.error?.code, -32602);
  assert.match(rejected.error!.message, /not available/);
  assert.equal((ops.get('browser.status')!() as { pid: number | null }).pid, null);
});

test('console resolver rules are scoped to the current TCP port', () => {
  assert.deepEqual(consoleResolverArgs('http://127.0.0.1:4471'), [
    '--host-resolver-rules=MAP 127.0.0.1:4471 ^NOTFOUND,MAP localhost:4471 ^NOTFOUND,MAP [::1]:4471 ^NOTFOUND',
  ]);
  assert.match(consoleResolverArgs('http://example.test:80')[0]!, /MAP example\.test:80/);
  assert.deepEqual(consoleResolverArgs('hostlet://app'), []);
  assert.match(consoleResolverArgs('http://:::4471')[0]!, /MAP \[::\]:4471/);
});

const worker = fileURLToPath(new URL('./fixtures/worker.ts', import.meta.url));
const settings = { backend: 'desktop', headless: true, channel: 'chrome', idleTimeoutMinutes: 15 } as const;

test('the process starts once over IPC, handles calls without TCP, holds off a new generation until its profile is free, and stops on unload', async (test) => {
  const profile = mkdtempSync(join(tmpdir(), 'hostlet-browser-lock-'));
  let forks = 0;
  const manager = new BrowserProcess(settings, profile, 'hostlet://app', {
    spawn: () => {
      forks++;
      return fork(worker, [profile], { execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    },
  });
  test.after(async () => { await manager.stop(); rmSync(profile, { recursive: true, force: true }); });
  assert.equal(manager.status().pid, null);
  assert.equal(manager.status().effectiveBackend, 'standalone');
  const [one, same] = await Promise.all([manager.ready(), manager.ready()]);
  assert.deepEqual(one, same);
  const firstPid = manager.status().pid;
  assert.equal(forks, 1);
  const reply = await manager.call(browserCall('alpha', 42));
  assert.deepEqual(reply, {
    jsonrpc: '2.0',
    id: 42,
    result: { content: [{ type: 'text', text: 'echo:alpha' }] },
  });
  const retired = manager.restart();
  const next = manager.ready();
  assert.equal(forks, 1);
  assert.equal(manager.status().state, 'retiring');
  await retired;
  assert.notEqual((await next).id, one.id);
  assert.notEqual(manager.status().pid, firstPid);
  assert.equal(forks, 2);
  await manager.stop();
  assert.equal(existsSync(join(profile, 'open-profile')), false);
  await assert.rejects(manager.ready(), /has stopped/);
});

test('the watchdog retires a silent worker and the next request starts a fresh generation', async (test) => {
  const profile = mkdtempSync(join(tmpdir(), 'hostlet-browser-watchdog-'));
  let forks = 0;
  const manager = new BrowserProcess(settings, profile, 'hostlet://app', {
    spawn: () => {
      const mode = forks++ ? 'pulse' : 'silent';
      return fork(worker, [profile, mode], { execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    },
    timing: { watchdogMs: 30, hangMs: 700 },
  });
  test.after(async () => { await manager.stop(); rmSync(profile, { recursive: true, force: true }); });
  const old = await manager.ready();
  for (let i = 0; i < 100 && manager.status().pid !== null; i++) await delay(25);
  assert.equal(manager.status().pid, null);
  assert.notEqual((await manager.ready()).id, old.id);
  assert.equal(forks, 2);
});
