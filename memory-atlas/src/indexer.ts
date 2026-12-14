import { join } from 'node:path';
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import type { MemoryDoc, MemoryEngine, MemoryEngineContext, MemorySearchFilters, MemorySearchMode, MemoryOrigin, MemoryService } from 'hostlet/sdk';
import { Directory } from './catalog.ts';
import type { Mention } from './model.ts';
import type { Facts, Snapshot, Store } from './store.ts';

const MODES: MemorySearchMode[] = [
  { id: 'atlas', label: '图谱综合', about: '关键词召回叠加实体别名、画像、事件与关系' },
  { id: 'entity', label: '实体与人物', about: '沿实体及其别名找画像、事件与提及' },
  { id: 'timeline', label: '时间线', about: '按事件和文档时间回放，输入 * 可浏览最新记录' },
  { id: 'lexical', label: '关键词', about: '加权全文检索' },
];
type Locations = Pick<MemoryService, 'resolveSource' | 'where'>;

type State = NonNullable<ReturnType<Store['snapshot']>>;
type Reply = { id: number; snapshot?: State; value?: unknown; error?: Error };

export class AtlasIndex implements MemoryEngine {
  readonly id = 'atlas';
  readonly title = '认知图谱记忆';
  readonly about = '从出处检索人物画像、认知事件、文档和关系。';
  private readonly facts: () => Facts;
  private readonly locations: Locations;
  private notify?: MemoryEngineContext['changed'];
  private factsRevision = 0;
  private worker?: ChildProcess;
  private serial = 0;
  private readonly pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  private directory = new Directory();
  private stats?: State['stats'];
  private origins = new Map<string, MemoryOrigin>();

  constructor(facts: () => Facts, locations: Locations) {
    this.facts = facts;
    this.locations = locations;
  }

  private inputs(): Snapshot {
    const facts = this.facts();
    const sources = new Map([...facts.profiles, ...facts.events].map((item) => [item.id, this.locations.resolveSource(item.source)]));
    return { ...facts, sources };
  }

  private call<K extends keyof Store>(method: K, ...args: Parameters<Store[K]>): Promise<Awaited<ReturnType<Store[K]>>> {
    return new Promise((resolve, reject) => {
      if (!this.worker) throw new Error('Atlas 索引已关闭');
      const id = ++this.serial;
      this.worker.send({ id, method, args }, (error) => {
        if (error && this.pending.delete(id)) reject(error);
      });
      this.pending.set(id, { resolve: (value) => resolve(value as Awaited<ReturnType<Store[K]>>), reject });
    });
  }

  async open({ dir, changed }: MemoryEngineContext) {
    this.notify = changed;
    const worker = fork(new URL('./index-process.ts', import.meta.url), [], {
      execArgv: [], serialization: 'advanced', stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    this.worker = worker;
    worker.on('message', ({ id, snapshot, value, error }: Reply) => {
      const request = this.pending.get(id);
      if (!request) return;
      this.pending.delete(id);
      if (error) return request.reject(error);
      if (snapshot) {
        if (snapshot.patch) this.directory.apply(snapshot.patch);
        this.origins = snapshot.origins;
        this.stats = snapshot.stats;
      }
      request.resolve(value);
    });
    const fail = (error: Error) => {
      if (this.worker !== worker) return;
      this.worker = undefined;
      this.stats = undefined;
      for (const request of this.pending.values()) request.reject(error);
      this.pending.clear();
    };
    worker.on('error', fail);
    worker.on('exit', (code) => fail(new Error('Atlas 索引进程已退出 ' + code)));
    try {
      await this.call('open', join(dir, 'index.db'), this.inputs());
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  async close() {
    this.notify = undefined;
    const worker = this.worker;
    try {
      if (worker) await this.call('close');
    } finally {
      if (worker && worker.exitCode === null && !worker.signalCode) {
        const exited = once(worker, 'exit');
        if (worker.connected) worker.disconnect();
        await exited;
      }
      this.worker = undefined;
      this.directory = new Directory();
      this.origins.clear();
      this.stats = undefined;
    }
  }

  async factsChanged() {
    if (this.worker) await this.call('updateFacts', this.inputs());
    this.factsRevision++;
    this.notify?.();
  }

  modes() { return MODES; }
  catalog() { return this.directory; }
  origin(id: string) { return this.origins.get(id); }
  needsRebuild() { return !this.stats; }
  fingerprints() { return this.call('fingerprints'); }
  upsert(docs: MemoryDoc[]) { return this.call('upsert', docs); }
  remove(ids: string[]) { return this.call('remove', ids); }
  removeTopic(id: string) { return this.call('removeTopic', id); }
  search(query: string, opts: MemorySearchFilters) { return this.call('search', query, opts); }
  graph(focus: string | undefined, depth: number, limit: number) { return this.call('graph', focus, depth, limit); }

  async rebuild(corpus: AsyncIterable<MemoryDoc>) {
    this.stats = undefined;
    await this.call('begin');
    let batch: MemoryDoc[] = [];
    for await (const doc of corpus) {
      batch.push(doc);
      if (batch.length === 200) {
        await this.call('load', batch);
        batch = [];
      }
    }
    if (batch.length) await this.call('load', batch);
    await this.call('finish', this.inputs());
  }

  async mentions(id: string, limit: number): Promise<Mention[]> {
    const rows = await this.call('mentions', id, limit);
    return rows.map((row) => {
      const { source, heading, line, endLine } = row;
      const url = this.locations.where(source, { heading, line, endLine }).url;
      return { ...row, source: { ...source, url } };
    });
  }

  async overview() {
    const orphans = await this.call('orphans');
    return { ...this.stats!, orphans };
  }

  status() {
    const stats = this.stats;
    if (!stats) return { state: 'indexing', label: '建立认知图谱', tone: 'warn' as const, rows: [] };
    const curated = stats.entities - stats.automatic;
    return {
      state: 'ready', label: '认知图谱', tone: 'ok' as const, factsRevision: this.factsRevision,
      rows: [
        { label: '文档数', value: String(stats.documents) }, { label: '段落块数', value: String(stats.passages) },
        { label: '实体数', value: stats.entities + ' · 自动 ' + stats.automatic + ' · 登记 ' + curated },
        { label: '人物画像数', value: String(stats.profiles) }, { label: '认知事件数', value: String(stats.events) },
        { label: '关系边数', value: stats.edges.total + ' · ' + Object.entries(stats.edges.byKind).map(([kind, n]) => kind + ' ' + n).join(' · ') },
        { label: '索引体积', value: (stats.indexBytes / 1024).toFixed(0) + ' KB' },
      ],
    };
  }
}
