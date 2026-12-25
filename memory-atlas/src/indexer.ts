import { join } from 'node:path';
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { setImmediate as yieldToIo, setTimeout as wait } from 'node:timers/promises';
import { whereOf } from 'hostlet/sdk';
import type { MemoryDoc, MemoryEngine, MemoryEngineContext, MemorySearchFilters, MemorySearchMode } from 'hostlet/sdk';
import { Directory } from './catalog.ts';
import type { VectorProvider } from './embedding-service.ts';
import type { ConsumptionEvent } from './consumption.ts';
import type { EntityNote, EntityNotesPage, EntityNotesScope, Mention } from './model.ts';
import type { SearchVectorQuery } from './search.ts';
import type { EntityNoteRow, Facts, Store } from './store.ts';

const ATLAS_HYBRID: MemorySearchMode = { id: 'atlas', label: '认知混合', about: '融合实体别名、关键词 BM25、语义向量与关系图谱' };
const ATLAS_GRAPH: MemorySearchMode = { id: 'atlas', label: '图谱综合', about: '关键词召回叠加实体别名与关系图谱' };
const SEMANTIC: MemorySearchMode = { id: 'semantic', label: '语义', about: '按语义向量相似度匹配' };
const ENTITY: MemorySearchMode = { id: 'entity', label: '实体与人物', about: '沿实体及其别名查找关联笔记与文档提及' };
const TIMELINE: MemorySearchMode = { id: 'timeline', label: '时间线', about: '按文档时间顺序回放，输入 * 可浏览最新记录' };
const LEXICAL: MemorySearchMode = { id: 'lexical', label: '关键词', about: '加权全文检索' };

type State = NonNullable<ReturnType<Store['snapshot']>>;
type Reply = { id: number; snapshot?: State; value?: unknown; error?: Error };

export class AtlasIndex implements MemoryEngine {
  readonly id = 'atlas';
  readonly title = '认知图谱记忆';
  readonly about = '以笔记为唯一事实源，按实体别名、主题摘要与文档关系检索记忆，装好本地模型后叠加语义混合检索。';
  private readonly facts: () => Facts;
  private readonly vectors?: VectorProvider;
  private notify?: MemoryEngineContext['changed'];
  private factsRevision = 0;
  private worker?: ChildProcess;
  private serial = 0;
  private readonly pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  private directory = new Directory();
  private stats?: State['stats'];
  private vectorized = 0;
  private vectorFill?: Promise<void>;
  private vectorEpoch = 0;
  private activeQueries = 0;

  constructor(facts: () => Facts, vectors?: VectorProvider) {
    this.facts = facts;
    this.vectors = vectors;
  }

  private inputs(): Facts { return this.facts(); }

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

  private async refreshVectorCount() {
    if (!this.worker || !this.stats || !this.vectors) return;
    try {
      this.vectorized = await this.call('vectorCount', this.vectors.vectorModel());
    } catch { /* ignore if closing */ }
  }

  scheduleVectorFill() {
    if (this.vectorFill || !this.worker || !this.stats || !this.vectors?.running()) return;
    const epoch = ++this.vectorEpoch;
    const worker = this.worker;
    const provider = this.vectors;
    this.vectorFill = (async () => {
      const model = provider.vectorModel();
      const batchSize = provider.batchSize();
      while (this.worker === worker && this.vectorEpoch === epoch && this.stats && provider.running()) {
        if (this.activeQueries > 0) {
          await wait(25);
          continue;
        }
        const todo = await this.call('pendingVectors', model, batchSize);
        if (!todo.length) break;
        const embeddings = await provider.embed(todo.map((item) => item.text), 'passage');
        if (this.worker !== worker || this.vectorEpoch !== epoch || !provider.running()) break;
        const entries = todo.map((item, i) => ({ id: item.id, fingerprint: item.fingerprint, vector: embeddings[i]! }));
        const saved = await this.call('saveVectors', model, entries);
        if (saved > 0) {
          await this.refreshVectorCount();
          this.notify?.();
        }
        await yieldToIo();
      }
      await this.refreshVectorCount();
      this.notify?.();
    })().catch(() => {
      // Embedding stop or transient failure must never crash indexing; next write/start retries.
    }).finally(() => {
      this.vectorFill = undefined;
      if (this.worker === worker && this.vectorEpoch === epoch && this.stats && provider.running()) {
        // Re-check once in case documents arrived while the final batch was committing.
        void this.call('pendingVectors', provider.vectorModel(), 1).then((more) => {
          if (more.length && this.worker === worker && this.vectorEpoch === epoch && provider.running()) {
            this.scheduleVectorFill();
          }
        }).catch(() => {});
      }
    });
  }

  async stopVectorFill() {
    this.vectorEpoch++;
    await this.vectorFill;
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
      this.vectors?.open?.(
        () => { void this.refreshVectorCount().finally(() => this.notify?.()); },
        () => { void this.refreshVectorCount().finally(() => { this.scheduleVectorFill(); this.notify?.(); }); },
      );
      await this.refreshVectorCount();
      if (this.stats && this.vectors?.running()) this.scheduleVectorFill();
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  async close() {
    this.notify = undefined;
    await this.stopVectorFill();
    await this.vectors?.close?.();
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
      this.stats = undefined;
      this.vectorized = 0;
    }
  }

  async factsChanged() {
    if (this.worker) await this.call('updateFacts', this.inputs());
    this.factsRevision++;
    this.notify?.();
  }

  modes(): MemorySearchMode[] {
    return this.vectors?.running()
      ? [ATLAS_HYBRID, SEMANTIC, ENTITY, TIMELINE, LEXICAL]
      : [ATLAS_GRAPH, ENTITY, TIMELINE, LEXICAL];
  }

  catalog() { return this.directory; }
  needsRebuild() { return !this.stats; }
  fingerprints() { return this.call('fingerprints'); }

  async upsert(docs: MemoryDoc[]) {
    await this.call('upsert', docs);
    if (docs.length && this.vectors?.running()) this.scheduleVectorFill();
  }

  async remove(ids: string[]) {
    await this.call('remove', ids);
    await this.refreshVectorCount();
  }

  async removeTopic(id: string) {
    await this.call('removeTopic', id);
    await this.refreshVectorCount();
  }

  async search(query: string, opts: MemorySearchFilters) {
    const mode = opts.mode ?? 'atlas';
    let vectorQuery: SearchVectorQuery | undefined;
    // Read path only embeds the query string itself; never writes or embeds documents.
    if ((mode === 'atlas' || mode === 'semantic') && this.vectors?.running() && query.trim() && query !== '*') {
      this.activeQueries++;
      try {
        const [vector] = await this.vectors.embed([query], 'query');
        if (vector) vectorQuery = { model: this.vectors.vectorModel(), vector };
      } catch {
        // Degrade gracefully to BM25 + entity graph if the embedding worker fails.
      } finally {
        this.activeQueries--;
      }
    }
    return this.call('search', query, opts, vectorQuery);
  }

  graph(focus: string | undefined, depth: number, limit: number) { return this.call('graph', focus, depth, limit); }

  consume(event: ConsumptionEvent) {
    if (this.worker?.connected && this.stats) return this.call('consume', event);
  }

  consumption(id: string, version?: number) { return this.call('consumption', id, version); }

  async rebuild(corpus: AsyncIterable<MemoryDoc>) {
    await this.stopVectorFill();
    this.stats = undefined;
    this.vectorized = 0;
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
    await this.refreshVectorCount();
    if (this.vectors?.running()) this.scheduleVectorFill();
  }

  async mentions(id: string, limit: number): Promise<Mention[]> {
    const rows = await this.call('mentions', id, limit);
    return rows.map((row) => {
      const { source, heading, line, endLine } = row;
      const url = whereOf(source, { heading, line, endLine }).url;
      return { ...row, source: { ...source, url } };
    });
  }

  async entityNotes(id: string, opts: { limit: number; offset: number; scope: EntityNotesScope }): Promise<EntityNotesPage> {
    const raw = await this.call('entityNotes', id, opts);
    const format = (row: EntityNoteRow): EntityNote => {
      const url = whereOf(row.origin).url;
      const clean = row.text.trim();
      const excerpt = clean.length > 240 ? clean.slice(0, 239) + '…' : clean;
      return {
        id: row.id,
        topicId: row.topicId,
        topicPath: row.topicPath,
        title: row.title,
        excerpt,
        tags: row.tags,
        who: row.who,
        version: row.version,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        ...(url && url !== '#memory' ? { url } : {}),
      };
    };
    return {
      global: { total: raw.global.total, items: raw.global.items.map(format) },
      topic: { total: raw.topic.total, items: raw.topic.items.map(format) },
    };
  }

  async overview() {
    const orphans = await this.call('orphans');
    await this.refreshVectorCount();
    const embed = this.vectors?.statusSnapshot(this.vectorized, this.stats?.documents ?? 0);
    return { ...this.stats!, orphans, ...(embed ? { embed } : {}) };
  }

  status() {
    const stats = this.stats;
    const embed = this.vectors?.statusSnapshot(this.vectorized, stats?.documents ?? 0);
    if (!stats) {
      return {
        state: 'indexing', label: '建立认知图谱', tone: 'warn' as const,
        rows: [], ...(embed ? { embed } : {}),
      };
    }
    const curated = stats.entities - stats.automatic;
    const hybrid = embed?.state === 'running';
    const embedRow = embed
      ? hybrid
        ? `${embed.label} · ${embed.model} · 已向量化 ${embed.vectorized}/${stats.documents}`
        : embed.state === 'installing'
          ? `${embed.label}${embed.progress ? ' · ' + embed.progress : ''}（当前为 BM25 + 图谱检索）`
          : embed.error
            ? `${embed.error.split('\n')[0]}（当前为 BM25 + 图谱检索）`
            : `${embed.label}（当前为 BM25 + 图谱检索）`
      : undefined;
    // Install progress and install/startup failure logs render on the 语义模型 row
    // (and its inline 安装日志 disclosure), not duplicated in the base 操作日志 disclosure.
    const topLog = embed && embed.state !== 'installing' && embed.state !== 'missing' && embed.state !== 'failed'
      ? embed.log
      : [];
    return {
      state: 'ready',
      label: hybrid ? '认知混合检索' : '认知图谱（无向量）',
      tone: 'ok' as const,
      factsRevision: this.factsRevision,
      ...(embed ? { embed, log: topLog, error: embed.state === 'failed' ? embed.error : '' } : {}),
      rows: [
        { label: '语料条目', value: String(stats.documents) },
        { label: '段落块数', value: String(stats.passages) },
        { label: '实体数', value: stats.entities + ' · 自动 ' + stats.automatic + ' · 登记 ' + curated },
        { label: '关系边数', value: stats.edges.total + ' · ' + Object.entries(stats.edges.byKind).map(([kind, n]) => kind + ' ' + n).join(' · ') },
        ...(embedRow ? [{ label: '语义模型', value: embedRow }] : []),
        { label: '索引体积', value: (stats.indexBytes / 1024).toFixed(0) + ' KB' },
      ],
    };
  }
}
