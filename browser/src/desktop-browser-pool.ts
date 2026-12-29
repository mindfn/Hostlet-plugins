import { join } from 'node:path';
import type { Browser, BrowserContext, Page } from 'playwright';
import { callDesktopControl, DesktopBridgeTransport, desktopBridgeUnavailableError } from './desktop-bridge.ts';
import type { DesktopBrowserConfig } from './desktop-bridge.ts';
import { MAX_PAGES_PER_BROWSER, MAX_PAGES_PER_TOPIC } from './shared-browser-pool.ts';
import type { BrowserBackend, BrowserBackendView, ToolCallOverrideResult } from './shared-browser-pool.ts';

export type ConnectOverCDP = (
  transport: DesktopBridgeTransport,
  options: { isLocal: true; noDefaults: true; artifactsDir?: string },
) => Promise<Browser>;

interface DesktopPoolOptions {
  connectTimeoutMs?: number;
  controlCall?: typeof callDesktopControl;
}

interface CloseAgentTabsResult {
  closed: number;
  kept: number;
  disposedEphemerals: number;
}

interface ConnectionState {
  transport: DesktopBridgeTransport;
  browser: Browser;
  defaultContext: BrowserContext;
}

type Listener = (...args: never[]) => void;
type EventMethod = 'on' | 'once' | 'addListener' | 'off' | 'removeListener';
type PageEventTarget = Record<EventMethod, (event: string, listener: Listener) => void>;
const eventMethods = new Set<EventMethod>(['on', 'once', 'addListener', 'off', 'removeListener']);

/**
 * One topic-bound private socket/named-pipe CDP connection + Playwright Browser shared by all members
 * inside that single topic. Different topics always hold separate topic-bound connections so the desktop
 * shell hard-isolates targets, events, ephemeral contexts and file leases across topics.
 */
class DesktopTopicConnection {
  readonly topicId: string;
  private readonly pool: DesktopBrowserPool;
  private readonly config: DesktopBrowserConfig;
  private readonly connectOverCDP: ConnectOverCDP;
  private readonly options: DesktopPoolOptions;
  private readonly views = new Set<DesktopTopicView>();
  private topicDir?: string;
  private state?: Promise<ConnectionState>;
  private resolvedState?: ConnectionState;
  private live = false;
  private dead = false;
  private disposed = false;
  private leaseTail: Promise<void> = Promise.resolve();

  constructor(
    pool: DesktopBrowserPool,
    topicId: string,
    topicDir: string | undefined,
    config: DesktopBrowserConfig,
    connectOverCDP: ConnectOverCDP,
    options: DesktopPoolOptions,
  ) {
    this.pool = pool;
    this.topicId = topicId;
    this.topicDir = topicDir;
    this.config = config;
    this.connectOverCDP = connectOverCDP;
    this.options = options;
  }

  get connected(): boolean {
    return this.live && !this.dead && !this.disposed;
  }

  isAlive(): boolean {
    return !this.dead && !this.disposed;
  }

  attachView(view: DesktopTopicView): void {
    this.views.add(view);
  }

  async detachView(view: DesktopTopicView): Promise<void> {
    this.views.delete(view);
    if (this.views.size === 0) {
      await this.dispose();
    }
  }

  openPageCount(): number {
    if (!this.connected || !this.resolvedState) return 0;
    const seen = new Set<Page>();
    for (const page of this.resolvedState.defaultContext.pages()) {
      if (!page.isClosed()) seen.add(page);
    }
    for (const ctx of this.resolvedState.browser.contexts()) {
      for (const page of ctx.pages()) {
        if (!page.isClosed()) seen.add(page);
      }
    }
    return seen.size;
  }

  ensureConnected(topicDir?: string): Promise<ConnectionState> {
    if (topicDir) this.topicDir = topicDir;
    if (this.disposed || this.dead) {
      return Promise.reject(desktopBridgeUnavailableError('topic bridge connection closed'));
    }
    if (this.state) return this.state;
    const opening = (async (): Promise<ConnectionState> => {
      const transport = await DesktopBridgeTransport.connect(this.config, this.topicId, {
        timeoutMs: this.options.connectTimeoutMs,
      });
      const markDisconnected = () => {
        this.live = false;
        this.dead = true;
        this.pool.dropDeadTopicConnection(this);
      };
      transport.onDisconnect(markDisconnected);
      let browser: Browser;
      try {
        // Keep Playwright's artifactsDir inside the topic directory so isolatedContext's
        // Browser.setDownloadBehavior stays strictly within topic roots.
        const artifactsDir = this.topicDir ? join(this.topicDir, 'tmp', 'browser') : undefined;
        browser = await this.connectOverCDP(transport, {
          isLocal: true,
          noDefaults: true,
          ...(artifactsDir ? { artifactsDir } : {}),
        });
      } catch (error) {
        transport.close();
        markDisconnected();
        throw error instanceof Error && error.message.includes('Desktop built-in browser bridge is unavailable')
          ? error
          : desktopBridgeUnavailableError(error instanceof Error ? error.message : String(error));
      }
      browser.once('disconnected', markDisconnected);
      const defaultContext = browser.contexts()[0];
      if (!defaultContext) {
        transport.close();
        markDisconnected();
        throw desktopBridgeUnavailableError('desktop browser bridge exposed no default context');
      }
      if (this.disposed) {
        transport.close();
        await browser.close().catch(() => {});
        throw desktopBridgeUnavailableError('topic connection disposed during connect');
      }
      const state: ConnectionState = { transport, browser, defaultContext };
      this.resolvedState = state;
      this.live = true;
      return state;
    })();
    this.state = opening;
    void opening.catch(() => {
      this.dead = true;
      this.pool.dropDeadTopicConnection(this);
      if (this.state === opening) this.state = undefined;
    });
    return opening;
  }

  async withCallLease<T>(
    callId: string,
    roots: readonly string[],
    run: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const checkCancelled = () => {
      if (signal?.aborted || this.disposed || this.dead) {
        throw new Error('Browser call cancelled before lease acquisition');
      }
    };
    checkCancelled();
    const previous = this.leaseTail;
    let releaseQueue!: () => void;
    this.leaseTail = new Promise<void>((resolve) => { releaseQueue = resolve; });
    try {
      if (signal) {
        await new Promise<void>((resolve, reject) => {
          if (signal.aborted) {
            reject(new Error('Browser call cancelled while queued'));
            return;
          }
          const onAbort = () => reject(new Error('Browser call cancelled while queued'));
          signal.addEventListener('abort', onAbort, { once: true });
          previous.then(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
          }, () => {
            signal.removeEventListener('abort', onAbort);
            resolve();
          });
        });
      } else {
        await previous;
      }
      // Re-check cancellation after acquiring the queue turn and before opening any lease or running the tool.
      checkCancelled();
      const { transport } = await this.ensureConnected(roots[0]);
      checkCancelled();
      await transport.control('call.begin', { callId, roots: [...roots] }, this.options.connectTimeoutMs);
      try {
        checkCancelled();
        return await run();
      } finally {
        await transport.control('call.end', { callId }, this.options.connectTimeoutMs).catch(() => {});
      }
    } finally {
      // Preserve FIFO mutual exclusion even if this queued caller aborted while `previous` was still active.
      void previous.then(() => releaseQueue(), () => releaseQueue());
    }
  }

  async closeAgentTabs(): Promise<CloseAgentTabsResult> {
    const { transport } = await this.ensureConnected();
    return await transport.control<CloseAgentTabsResult>('closeAgentTabs', undefined, this.options.connectTimeoutMs);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.dead = true;
    this.live = false;
    this.pool.dropDeadTopicConnection(this);
    const pending = this.state;
    this.state = undefined;
    this.resolvedState = undefined;
    if (!pending) return;
    try {
      const { transport, browser } = await pending;
      // Gracefully close the private socket so the desktop shell finishes ephemeral disposal & debugger detach
      // before this worker exits (preventing a fast-restarting next generation from racing the old socket FIN).
      await transport.closeGracefully();
      await browser.close().catch(() => {});
    } catch {
      // Connection failed before establishing; nothing left to close.
    }
  }
}

/**
 * Desktop built-in browser backend.
 * Maintains one topic-bound private socket/named-pipe CDP connection per topicId, registers per-call
 * `roots` leases, preserves human-opened / adopted `persist:browser` tabs across idle cleanup & restarts,
 * and fails closed if the bridge is unavailable.
 */
export class DesktopBrowserPool implements BrowserBackend {
  private readonly config: DesktopBrowserConfig;
  private readonly connectOverCDP: ConnectOverCDP;
  private readonly options: DesktopPoolOptions;
  private readonly topics = new Map<string, DesktopTopicConnection>();

  constructor(config: DesktopBrowserConfig, connectOverCDP: ConnectOverCDP, options: DesktopPoolOptions = {}) {
    this.config = config;
    this.connectOverCDP = connectOverCDP;
    this.options = options;
  }

  get running(): boolean {
    for (const conn of this.topics.values()) {
      if (conn.connected) return true;
    }
    return false;
  }

  get pageCount(): number {
    let total = 0;
    for (const conn of this.topics.values()) {
      if (conn.connected) total += conn.openPageCount();
    }
    return total;
  }

  view(owner: { topicId: string; binding: string; roots?: readonly string[] }): BrowserBackendView {
    const existing = this.topics.get(owner.topicId);
    const conn = existing && existing.isAlive()
      ? existing
      : new DesktopTopicConnection(this, owner.topicId, owner.roots?.[0], this.config, this.connectOverCDP, this.options);
    this.topics.set(owner.topicId, conn);
    const view = new DesktopTopicView(this, conn, owner);
    conn.attachView(view);
    return view;
  }

  dropDeadTopicConnection(conn: DesktopTopicConnection): void {
    if (this.topics.get(conn.topicId) === conn) {
      this.topics.delete(conn.topicId);
    }
  }

  /**
   * Idle topic cleanup: close ONLY un-adopted Agent persistent tabs & ephemeral contexts for this topic.
   * Human-opened and human-adopted `persist:browser` tabs are strictly preserved.
   */
  async closeTopic(topicId: string): Promise<void> {
    const control = this.options.controlCall ?? callDesktopControl;
    try {
      await control(this.config, 'closeAgentTabs', { topicId }, this.options.connectTimeoutMs);
    } catch (error) {
      console.error(`Desktop browser idle topic cleanup failed for ${topicId}`, error);
    }
  }

  /**
   * Worker shutdown / restart / reload / poisoned cleanup:
   * Disconnect all topic CDP transports so the desktop shell disposes worker-owned ephemeral contexts & leases
   * and detaches debuggers. NEVER close `persist:browser` or human-opened/adopted tabs.
   */
  async close(): Promise<void> {
    await Promise.all([...this.topics.values()].map((conn) => conn.dispose()));
  }

  checkQuota(topicId: string, currentTopicPages: number): void {
    if (currentTopicPages >= MAX_PAGES_PER_TOPIC) {
      throw new Error(`This topic already has ${MAX_PAGES_PER_TOPIC} tabs. Close a tab before opening another.`);
    }
    if (this.pageCount >= MAX_PAGES_PER_BROWSER) {
      throw new Error(`The shared browser already has ${MAX_PAGES_PER_BROWSER} tabs. Close a tab before opening another.`);
    }
  }
}

class DesktopTopicView implements BrowserBackendView {
  readonly owner: { topicId: string; binding: string };
  private readonly pool: DesktopBrowserPool;
  private readonly conn: DesktopTopicConnection;
  private readonly isolatedContexts = new Set<BrowserContext>();
  private readonly detachListeners: Array<() => void> = [];
  private disposed = false;

  constructor(
    pool: DesktopBrowserPool,
    conn: DesktopTopicConnection,
    owner: { topicId: string; binding: string },
  ) {
    this.pool = pool;
    this.conn = conn;
    this.owner = { topicId: owner.topicId, binding: owner.binding };
  }

  isAlive(): boolean {
    return !this.disposed && this.conn.isAlive();
  }

  async prepare(): Promise<BrowserContext> {
    const { browser, defaultContext } = await this.conn.ensureConnected();
    const scopedContext = this.proxy(defaultContext, {
      newPage: () => this.openPage(defaultContext),
      close: async () => {},
      browser: () => scopedBrowser,
    });
    const scopedBrowser: Browser = this.proxy(browser, {
      close: async () => {},
      contexts: () => [scopedContext, ...this.isolatedContexts],
      newContext: async (options?: Parameters<Browser['newContext']>[0]) => {
        const isolated = await browser.newContext(options);
        this.isolatedContexts.add(isolated);
        isolated.once('close', () => { this.isolatedContexts.delete(isolated); });
        return this.proxy(isolated, {
          newPage: () => this.openPage(isolated),
          browser: () => scopedBrowser,
        });
      },
    });
    return scopedContext;
  }

  withCallLease<T>(callId: string, roots: readonly string[], run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.conn.withCallLease(callId, roots, run, signal);
  }

  async handleToolCall(name: string): Promise<ToolCallOverrideResult | undefined> {
    if (name !== 'browser_close') return undefined;
    const res = await this.conn.closeAgentTabs();
    this.isolatedContexts.clear();
    const text = res.kept > 0
      ? `Closed ${res.closed} agent tab(s) and ${res.disposedEphemerals} ephemeral context(s); kept ${res.kept} human-opened or adopted tab(s).`
      : `Closed ${res.closed} agent tab(s) and ${res.disposedEphemerals} ephemeral context(s).`;
    return { content: [{ type: 'text', text }] };
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    for (const undo of this.detachListeners.splice(0)) undo();
    await Promise.all([...this.isolatedContexts].map((ctx) => ctx.close().catch(() => {})));
    this.isolatedContexts.clear();
    await this.conn.detachView(this);
  }

  private async openPage(context: BrowserContext): Promise<Page> {
    this.pool.checkQuota(this.owner.topicId, this.conn.openPageCount());
    return await context.newPage();
  }

  private proxy<T extends Browser | BrowserContext>(target: T, overrides: Record<string, unknown>): T {
    const proxy: T = new Proxy(target, {
      get: (object, prop) => {
        if (typeof prop === 'string' && Object.hasOwn(overrides, prop)) return overrides[prop];
        if (eventMethods.has(prop as EventMethod)) {
          return (event: string, listener: Listener) => {
            const emitter = object as unknown as PageEventTarget;
            emitter[prop as EventMethod](event, listener);
            if (prop === 'on' || prop === 'once' || prop === 'addListener') {
              this.detachListeners.push(() => emitter.removeListener(event, listener));
            }
            return proxy;
          };
        }
        const value = Reflect.get(object, prop, object);
        return typeof value === 'function' ? value.bind(object) : value;
      },
    });
    return proxy;
  }
}
