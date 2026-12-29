import { EventEmitter } from 'node:events';
import type { Browser, BrowserContext, Page } from 'playwright';

export const MAX_PAGES_PER_TOPIC = 20;
export const MAX_PAGES_PER_BROWSER = 100;

type Owner = { topicId: string; binding: string };
type OwnedPage = Owner & { isolated?: BrowserContext };
type Listener = (...args: never[]) => void;
type EventMethod = 'on' | 'once' | 'addListener' | 'off' | 'removeListener';
type PageEventTarget = Record<EventMethod, (event: string, listener: Listener) => void>;
const eventMethods = new Set<EventMethod>(['on', 'once', 'addListener', 'off', 'removeListener']);

export interface ToolCallOverrideResult {
  content: { type: 'text'; text: string }[];
  isError?: boolean;
}

export interface BrowserBackendView {
  readonly owner: Owner;
  prepare(): Promise<BrowserContext>;
  dispose(): Promise<void>;
  isAlive?(): boolean;
  withCallLease?<T>(callId: string, roots: readonly string[], run: () => Promise<T>, signal?: AbortSignal): Promise<T>;
  handleToolCall?(name: string, args: unknown): Promise<ToolCallOverrideResult | undefined>;
}

export interface BrowserBackend {
  readonly running: boolean;
  readonly pageCount: number;
  view(owner: Owner & { roots?: readonly string[] }): BrowserBackendView;
  closeTopic(topicId: string): Promise<void>;
  close(): Promise<void>;
}

/** One persistent context. Page ownership is for cooperation and prevention of accidental cross-topic use. */
export class SharedBrowserPool implements BrowserBackend {
  private readonly launch: () => Promise<BrowserContext>;
  private readonly owners = new WeakMap<Page, OwnedPage>();
  private readonly pages = new Map<string, Set<Page>>();
  private readonly reserved = new Map<string, number>();
  private readonly views = new Set<TopicView>();
  private context?: Promise<BrowserContext>;
  private closing?: Promise<void>;

  constructor(launch: () => Promise<BrowserContext>) {
    this.launch = launch;
  }

  async ensure(): Promise<BrowserContext> {
    if (this.closing) await this.closing;
    if (this.context) return this.context;
    const opening = this.launch().then(async (context) => {
      context.once('close', () => { if (this.context === opening) this.context = undefined; });
      // Startup tabs restored by Chrome have no topic or member to inherit them.
      try {
        await Promise.all(context.pages().map((page) => page.close()));
      } catch (error) {
        await context.close();
        throw error;
      }
      this.watchPopups(context);
      return context;
    });
    this.context = opening;
    void opening.catch(() => { if (this.context === opening) this.context = undefined; });
    return opening;
  }

  get running(): boolean { return this.context !== undefined; }
  get pageCount(): number { return [...this.pages.values()].reduce((count, pages) => count + pages.size, 0); }

  view(owner: Owner): TopicView {
    const view = new TopicView(this, owner);
    this.views.add(view);
    return view;
  }

  release(view: TopicView): void { this.views.delete(view); }

  visible(owner: Owner, isolated?: BrowserContext): Page[] {
    const pages = [...this.pages.get(owner.topicId) ?? []];
    return pages.filter((page) => {
      const origin = this.owners.get(page)!;
      return isolated ? origin.isolated === isolated : !origin.isolated || origin.binding !== owner.binding;
    }).sort((a, b) => Number(this.owners.get(b)!.binding === owner.binding) - Number(this.owners.get(a)!.binding === owner.binding));
  }

  async newPage(context: BrowserContext, owner: OwnedPage): Promise<Page> {
    const problem = this.capacityProblem(owner.topicId);
    if (problem) throw new Error(problem);
    this.reserved.set(owner.topicId, (this.reserved.get(owner.topicId) ?? 0) + 1);
    try {
      const page = await context.newPage();
      this.track(page, owner);
      return page;
    } finally {
      const remaining = this.reserved.get(owner.topicId)! - 1;
      if (remaining) this.reserved.set(owner.topicId, remaining);
      else this.reserved.delete(owner.topicId);
    }
  }

  watchPopups(context: BrowserContext): void {
    context.on('page', async (page) => {
      const opener = await page.opener();
      const owner = opener && this.owners.get(opener);
      if (!owner || page.isClosed()) return;
      if (this.capacityProblem(owner.topicId)) {
        await page.close();
        return;
      }
      this.track(page, owner);
    });
  }

  async closeTopic(topicId: string): Promise<void> {
    await Promise.all([...this.pages.get(topicId) ?? []].map((page) => page.close()));
  }

  async close(): Promise<void> {
    if (this.closing) return this.closing;
    const opening = this.context;
    if (!opening) return;
    this.closing = opening.then((context) => context.close()).finally(() => {
      if (this.context === opening) this.context = undefined;
      this.closing = undefined;
    });
    return this.closing;
  }

  private capacityProblem(topicId: string): string | undefined {
    if ((this.pages.get(topicId)?.size ?? 0) + (this.reserved.get(topicId) ?? 0) >= MAX_PAGES_PER_TOPIC)
      return `This topic already has ${MAX_PAGES_PER_TOPIC} tabs. Close a tab before opening another.`;
    const reserved = [...this.reserved.values()].reduce((sum, count) => sum + count, 0);
    if (this.pageCount + reserved >= MAX_PAGES_PER_BROWSER)
      return `The shared browser already has ${MAX_PAGES_PER_BROWSER} tabs. Close a tab before opening another.`;
  }

  private track(page: Page, owner: OwnedPage): void {
    if (page.isClosed() || this.owners.has(page)) return;
    this.owners.set(page, owner);
    const kept = this.pages.get(owner.topicId) ?? new Set<Page>();
    this.pages.set(owner.topicId, kept);
    kept.add(page);
    page.once('close', () => {
      kept.delete(page);
      if (!kept.size) this.pages.delete(owner.topicId);
    });
    for (const view of this.views) if (view.owner.topicId === owner.topicId) view.emitPage(page, owner);
  }
}

/** A binding receives its own pages first. Other members of the topic can adopt the same tabs. */
export class TopicView implements BrowserBackendView {
  readonly owner: Owner;
  private readonly pool: SharedBrowserPool;
  private readonly sharedPages = new EventEmitter();
  private readonly isolatedPages = new Map<BrowserContext, EventEmitter>();
  private readonly detach: Array<() => void> = [];

  constructor(pool: SharedBrowserPool, owner: Owner) {
    this.pool = pool;
    this.owner = owner;
  }

  async prepare(): Promise<BrowserContext> {
    const context = await this.pool.ensure();
    const browser = context.browser();
    const shared = this.proxy(context, {
      pages: () => this.pool.visible(this.owner),
      newPage: () => this.pool.newPage(context, this.owner),
      close: async () => {},
      browser: () => scopedBrowser,
    }, this.sharedPages);
    const scopedBrowser: Browser | null = browser && this.proxy(browser, {
      close: async () => {},
      contexts: () => [shared, ...this.isolatedPages.keys()],
      newContext: async (options?: Parameters<Browser['newContext']>[0]) => {
        const isolated = await browser.newContext(options);
        const events = new EventEmitter();
        this.isolatedPages.set(isolated, events);
        isolated.once('close', () => { this.isolatedPages.delete(isolated); });
        this.pool.watchPopups(isolated);
        return this.proxy(isolated, {
          pages: () => this.pool.visible(this.owner, isolated),
          newPage: () => this.pool.newPage(isolated, { ...this.owner, isolated }),
          browser: () => scopedBrowser,
        }, events);
      },
    });
    return shared;
  }

  emitPage(page: Page, owner: OwnedPage): void {
    const events = owner.isolated && owner.binding === this.owner.binding
      ? this.isolatedPages.get(owner.isolated)
      : this.sharedPages;
    events?.emit('page', page);
  }

  async dispose(): Promise<void> {
    this.pool.release(this);
    for (const detach of this.detach.splice(0)) detach();
    await Promise.all([...this.isolatedPages.keys()].map((context) => context.close()));
  }

  private proxy<T extends Browser | BrowserContext>(target: T, overrides: Record<string, unknown>, pages?: EventEmitter): T {
    const proxy: T = new Proxy(target, {
      get: (object, prop) => {
        if (typeof prop === 'string' && Object.hasOwn(overrides, prop)) return overrides[prop];
        if (eventMethods.has(prop as EventMethod)) {
          return (event: string, listener: Listener) => {
            const emitter = (event === 'page' && pages ? pages : object) as unknown as PageEventTarget;
            emitter[prop as EventMethod](event, listener);
            if (prop === 'on' || prop === 'once' || prop === 'addListener')
              this.detach.push(() => emitter.removeListener(event, listener));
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
