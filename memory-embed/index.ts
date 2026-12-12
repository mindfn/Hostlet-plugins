import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { address, errorText, HttpError, ltext, object, onPath, startChild } from 'hostlet/sdk';
import type {
  Child, ConsoleFragment, Ctx, ExternalPluginContext, Home, MemoryDoc, MemoryEngine, MemoryEngineContext,
  MemoryEngineStatus, MemorySearchFilters, MemorySearchMode, MemorySearchResult, Plugin, RankedDoc,
} from 'hostlet/sdk';
import { filters, ftsPhrase } from './search.ts';
import type { Filter } from './search.ts';
import { BACKENDS, E5_MODEL, backendOf, modelError, defaultModel, detectDevice, diskFreeGB, embedPreview, supportsMlx } from './models.ts';
import type { EmbedBackend } from './models.ts';

const BATCH = 24;
const INDEX_BATCH = 200;
const MIN_SIMILARITY = 0.35;
const RRF_K = 60;
const PIP_MIRROR = 'https://pypi.tuna.tsinghua.edu.cn/simple';
const HF_MIRROR = 'https://hf-mirror.com';
const DOWNLOAD_ATTEMPTS = 3;
const API = '/api/memory/engines/embed';
const MODEL_ROUTE = API + '/model';
const script = fileURLToPath(new URL('./embed.py', import.meta.url));
const messages = {
  zh: {
    stopFirst: '请在模型停用后设置',
    installing: '正在安装，等它结束再卸载',
    modelFormat: '模型 ID 请使用组织名/模型名',
    mlxDevice: 'MLX 模型需要 Apple Silicon Mac，请选择 fastembed 支持的模型',
    commandExit: '{command} 退出，退出码 {code}',
    diskFull: '需要 1 GB 磁盘空间，模型目录所在的盘只剩 {available} GB。',
    noPython: '没有找到 python3 或 uv，请先安装其中一个。',
    invalidVector: '模型返回了无效的向量',
    exited: '模型进程退出了',
    exitCode: '模型进程退出，退出码 {code}',
    stopped: '模型已停止',
    installed: '记忆模型 {model} 已安装。',
    installFailed: '记忆的嵌入模型没装成：{error}',
  },
  en: {
    stopFirst: 'Stop the model before changing this setting',
    installing: 'Wait for installation to finish before uninstalling the model',
    modelFormat: 'Model ID must use org/model format',
    mlxDevice: 'MLX models require Apple Silicon. Choose a model supported by fastembed.',
    commandExit: '{command} exited with code {code}',
    diskFull: 'The model requires 1 GB of disk space. Only {available} GB is available.',
    noPython: 'Install python3 or uv to continue.',
    invalidVector: 'The model returned an invalid vector',
    exited: 'The model process exited',
    exitCode: 'The model process exited with code {code}',
    stopped: 'The model stopped',
    installed: 'Memory model {model} is installed.',
    installFailed: 'Failed to install memory embedding model: {error}',
  },
};

const MODEL_STATES = {
  missing: ['没有安装', undefined], installing: ['正在安装…', 'warn'], stopped: ['装好了，没有启动', undefined],
  starting: ['正在启动…', 'warn'], running: ['在跑', 'ok'], failed: ['启动失败', 'danger'],
} as const;
type ModelState = keyof typeof MODEL_STATES;
type Indexed = { id: string; doc: string };
type Rank = { id: string; score: number };

const LEXICAL: MemorySearchMode = { id: 'lexical', label: '关键词', about: '按文档里的文字匹配' };
const HYBRID: MemorySearchMode = { id: 'hybrid', label: '混合', about: '融合关键词排名和语义排名' };
const SEMANTIC: MemorySearchMode = { id: 'semantic', label: '语义', about: '按内容的意思匹配' };

// E5 passages and queries require different prefixes. Recompute any E5 vectors made before this.
const vectorModel = (model: string) => model === E5_MODEL ? `${model}:prefix-v1` : model;

function reciprocalRankFusion(first: { id: string }[], second: { id: string }[]): Rank[] {
  const scores = new Map<string, number>();
  for (const ranking of [first, second]) {
    for (const [i, { id }] of ranking.entries()) scores.set(id, (scores.get(id) ?? 0) + 1 / (RRF_K + i + 1));
  }
  // Normalize by the score of a document ranked first in both lists.
  return [...scores].map(([id, score]) => ({ id, score: score / (2 / (RRF_K + 1)) }))
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
}

function lexical(query: string): { from: string; where: Filter; order: string } {
  const terms = query.split(/\s+/);
  const long = terms.filter((term) => [...term].length >= 3);
  const short = terms.filter((term) => [...term].length < 3);
  const clauses = short.map(() => 'instr(lower(m.search_text), lower(?)) > 0');
  const args = [...short];
  if (long.length) {
    clauses.unshift('words MATCH ?');
    args.unshift(long.map(ftsPhrase).join(' AND '));
  }
  return {
    from: long.length ? 'words JOIN items m ON m.rowid = words.rowid' : 'items m',
    where: { sql: clauses.join(' AND '), args },
    order: long.length ? 'bm25(words), ' : '',
  };
}

function vectorNorm(vector: ArrayLike<number>): number {
  let squared = 0;
  for (let i = 0; i < vector.length; i++) squared += vector[i]! * vector[i]!;
  return Math.sqrt(squared) || 1;
}

export default function memoryEmbedPlugin(home: Home, ext: ExternalPluginContext): Plugin {
  return {
    name: 'memory-embed',
    title: '本地语义检索',
    about: '在设备上运行嵌入模型，为记忆提供语义和混合检索。',
    group: '给成员的工具',
    needs: ['members', 'notices', 'memory', 'i18n'],
    start: (ctx) => registerEmbed(ctx, home, ext),
  };
}

async function registerEmbed(ctx: Ctx, home: Home, ext: ExternalPluginContext): Promise<void> {
  const { sender } = ctx.get('members').register(ctx, {
    name: '本地语义检索', handle: 'memory-embed', color: { primary: '#54834a' }, suggest: false,
  });
  const notices = ctx.get('notices');
  const memory = ctx.get('memory');
  const i18n = ctx.get('i18n');
  ctx.effect(i18n.register('memoryEmbed', messages));
  type Key = keyof typeof messages.zh;
  const text = (key: Key, args?: Record<string, unknown>) => i18n.t('memoryEmbed.' + key, args);
  const modelFailure = (status: number, key: Key) => new HttpError(status, text(key), undefined, ltext('memoryEmbed.' + key));
  let writingModel = false;
  ctx.on('config.changed', ({ scope, key }: { scope?: string; key?: string }) => {
    if (scope === `plugin:${ext.id}` && key === 'model' && !writingModel) ext.reload?.();
  });
  const dir = home.path('data', ext.id);
  const marker = join(dir, 'installed.json');
  const models = join(dir, 'models');
  const diskPath = () => existsSync(dir) ? dir : home.path();
  const venvOf = (backend: EmbedBackend) => join(dir, BACKENDS[backend].venv);
  const pythonOf = (backend: EmbedBackend) => join(venvOf(backend), ...(process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python']));
  const device = await detectDevice();
  function checkModel(id: string) {
    const key = modelError(id, device);
    if (key) throw modelFailure(400, key);
  }
  const saved = () => existsSync(marker) ? JSON.parse(readFileSync(marker, 'utf8')) as { model: string; backend?: EmbedBackend } : undefined;
  const preferred = saved()?.model ?? defaultModel(device);
  const model = () => String(ext.config.get('model') || preferred);
  const autoStart = () => ext.config.get('autoStart') !== false;
  const installed = () => {
    const state = saved();
    const selected = model();
    const backend = backendOf(selected);
    return state?.model === selected && (state.backend ?? 'fastembed') === backend && (backend !== 'mlx' || supportsMlx(device));
  };
  const modelArgs = (model: string, backend: EmbedBackend) => [script, '--backend', backend, '--model', model, '--cache', models];
  const modelEnv = (backend: EmbedBackend): Record<string, string> => backend === 'mlx' ? { HF_HOME: models, HF_HUB_CACHE: models } : {};

  let opened: MemoryEngineContext | undefined;
  let db: DatabaseSync | undefined;
  let fresh = true;
  let state: ModelState = 'missing';
  let error = '';
  let lines: string[] = [];
  let dim = 0;
  let child: Child | undefined;
  let installer: Child | undefined;
  let installation: Promise<void> | undefined;
  let installAbort: AbortController | undefined;
  let disposed = false;
  let runningModel = '';
  let nextId = 1;
  let indexing: Promise<void> | undefined;
  const pending = new Map<number, { size: number; resolve(vectors: number[][]): void; reject(error: Error): void }>();
  const busy = () => state === 'installing' || state === 'starting';
  const modes = () => state === 'running' ? [HYBRID, SEMANTIC, LEXICAL] : [LEXICAL];

  const changed = () => opened?.changed();
  const set = (next: ModelState, problem = '') => {
    state = next;
    error = problem;
    changed();
  };
  const note = (line: string) => {
    lines = [...lines.slice(-39), line];
    changed();
  };

  async function step(signal: AbortSignal, command: string, args: string[], env: Record<string, string> = {}) {
    signal.throwIfAborted();
    note(`$ ${command} ${args.join(' ')}`);
    const run = startChild(command, args, { cwd: dir, env, onLine: (line) => { if (!signal.aborted) note(line); } });
    installer = run;
    const done = await run.exited;
    if (installer === run) installer = undefined;
    signal.throwIfAborted();
    if (done.code !== 0) throw new Error(done.stderr.trim().split('\n').slice(-3).join('\n') || text('commandExit', { command, code: done.code }));
  }

  async function install(abort: AbortController) {
    const { signal } = abort;
    const selected = model();
    const backend = backendOf(selected);
    const { label, runtime } = BACKENDS[backend];
    const python = pythonOf(backend);
    const venv = venvOf(backend);
    lines = [];
    notices.removeKey('memory.install');
    set('installing');
    try {
      const available = diskFreeGB(diskPath());
      if (available < 1) throw new Error(text('diskFull', { available: available.toFixed(1) }));
      mkdirSync(dir, { recursive: true });
      note(`${label} · 模型目录所在的盘剩余 ${available.toFixed(1)} GB。`);
      const uv = await onPath('uv');
      signal.throwIfAborted();
      if (!uv && !(await onPath('python3'))) throw new Error(text('noPython'));
      signal.throwIfAborted();
      if (!existsSync(python)) {
        if (uv) await step(signal, 'uv', ['venv', '--python', backend === 'mlx' ? 'cpython-3.12-macos-aarch64-none' : '3.12', venv]);
        else if (backend === 'mlx') await step(signal, '/usr/bin/arch', ['-arm64', 'python3', '-m', 'venv', venv]);
        else await step(signal, 'python3', ['-m', 'venv', venv]);
      }
      const pip = uv ? ['pip', 'install', '--python', python] : ['-m', 'pip', 'install'];
      try {
        await step(signal, uv ? 'uv' : python, [...pip, ...runtime]);
      } catch (problem) {
        signal.throwIfAborted();
        note(`装运行库没成功（${errorText(problem).split('\n').pop()}），换镜像再试一次。`);
        await step(signal, uv ? 'uv' : python, [...pip, '--index-url', PIP_MIRROR, ...runtime]);
      }
      for (let attempt = 1; ; attempt++) {
        try {
          await step(signal, python, [...modelArgs(selected, backend), '--download'], {
            ...modelEnv(backend), HF_HUB_DOWNLOAD_TIMEOUT: '60', ...(attempt > 1 ? { HF_ENDPOINT: HF_MIRROR } : {}),
          });
          break;
        } catch (problem) {
          signal.throwIfAborted();
          if (attempt >= DOWNLOAD_ATTEMPTS) throw problem;
          note(`下载模型第 ${attempt} 次没成功（${errorText(problem).split('\n').pop()}），${5 * attempt} 秒后换镜像再试。`);
          await wait(5000 * attempt, undefined, { signal });
        }
      }
      signal.throwIfAborted();
      writeFileSync(marker + '.tmp', JSON.stringify({ backend, model: selected, runtime }, null, 2) + '\n');
      renameSync(marker + '.tmp', marker);
      note('装好了。');
      notices.add({
        from: sender,
        text: text('installed', { model: selected }),
        i18n: ltext('memoryEmbed.installed', { model: selected }),
        open: address.page('memory'),
        key: 'memory.install',
      });
      set(installed() ? 'stopped' : 'missing');
      if (autoStart()) start();
    } catch (problem) {
      if (signal.aborted) return;
      const errLine = errorText(problem).split('\n').pop() ?? '';
      notices.add({
        from: sender,
        text: text('installFailed', { error: errLine }),
        i18n: ltext('memoryEmbed.installFailed', { error: errLine }),
        open: address.page('memory'),
        key: 'memory.install',
      });
      set('missing', errorText(problem));
    }
  }

  function beginInstall(): void {
    if (disposed || !opened || state !== 'missing' || installation) return;
    const abort = new AbortController();
    installAbort = abort;
    installation = install(abort).finally(() => {
      if (installAbort === abort) installAbort = undefined;
      installation = undefined;
    });
  }

  async function cancelInstall(): Promise<void> {
    const abort = installAbort;
    installAbort = undefined;
    abort?.abort();
    installer?.kill(true);
    await installation;
  }

  function rejectPending(message: string) {
    for (const request of pending.values()) request.reject(new Error(message));
    pending.clear();
  }

  function start(): void {
    if (disposed || !opened || (state !== 'stopped' && state !== 'failed')) return;
    runningModel = model();
    const backend = backendOf(runningModel);
    set('starting');
    note(`启动模型 ${runningModel} · ${BACKENDS[backend].label}`);
    const run = startChild(pythonOf(backend), modelArgs(runningModel, backend), {
      cwd: dir, env: backend === 'mlx' ? { ...modelEnv(backend), HF_HUB_OFFLINE: '1' } : undefined,
      onLine(line) {
        if (child !== run || !opened) return;
        let data: { ready?: boolean; dim?: number; id?: number; vectors?: number[][]; error?: string };
        try {
          data = JSON.parse(line);
        } catch {
          note(line); // Libraries can print their own lines to stdout.
          return;
        }
        if (data?.ready && Number.isInteger(data.dim) && data.dim! > 0) {
          dim = data.dim!;
          set('running');
          note(`模型已启动 · ${dim} 维`);
          index();
        } else if (typeof data?.id === 'number') {
          const request = pending.get(data.id);
          if (!request) return;
          pending.delete(data.id);
          const vectors = data.vectors;
          if (Array.isArray(vectors) && vectors.length === request.size &&
              vectors.every((vector) => Array.isArray(vector) && vector.length === dim && vector.every(Number.isFinite))) {
            request.resolve(vectors);
          } else {
            request.reject(new Error(data.error ?? text('invalidVector')));
          }
        }
      },
    });
    child = run;
    void run.exited.then(({ code, stderr }) => {
      if (child !== run || !opened) return;
      child = undefined;
      rejectPending(text('exited'));
      const problem = stderr.trim().split('\n').slice(-3).join('\n') || text('exitCode', { code });
      note(problem);
      set('failed', problem);
    });
  }

  function stop(): Child | undefined {
    const run = child;
    child = undefined;
    run?.kill(true);
    rejectPending(text('stopped'));
    if (state === 'starting' || state === 'running' || state === 'failed') set('stopped');
    if (run) note(text('stopped'));
    return run;
  }

  function embed(texts: string[], role: 'query' | 'passage'): Promise<number[][]> {
    const run = child!;
    let input = texts;
    if (runningModel === E5_MODEL) input = texts.map((text) => `${role}: ${text}`);
    else if (role === 'query' && /^(mlx-community|Qwen)\/Qwen3-Embedding-/.test(runningModel)) {
      input = texts.map((text) => 'Instruct: Given a search query, retrieve relevant passages that answer the query.\nQuery: ' + text);
    }
    return new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { size: texts.length, resolve, reject });
      run.write(JSON.stringify({ id, texts: input }));
    });
  }

  async function fill(run: Child, selected: string, activeDb: DatabaseSync): Promise<void> {
    const todo = activeDb.prepare('SELECT id, doc, fingerprint FROM items WHERE vector IS NULL OR model IS NOT ? LIMIT ?');
    const save = activeDb.prepare('UPDATE items SET vector = ?, model = ? WHERE id = ? AND fingerprint = ?');
    const batch = backendOf(runningModel) === 'mlx' ? 8 : BATCH;
    while (child === run && opened && db === activeDb && state === 'running') {
      const rows = todo.all(selected, batch) as (Indexed & { fingerprint: string })[];
      if (!rows.length) return;
      const vectors = await embed(rows.map((row) => (JSON.parse(row.doc) as MemoryDoc).text.slice(0, 2000)), 'passage');
      if (child !== run || !opened || db !== activeDb) return;
      rows.forEach((row, i) => save.run(new Uint8Array(new Float32Array(vectors[i]!).buffer), selected, row.id, row.fingerprint));
      changed();
    }
  }

  function index(): void {
    if (indexing || !opened || !db || state !== 'running' || !child) return;
    const run = child;
    indexing = fill(run, vectorModel(runningModel), db).catch((problem) => {
      if (child === run && opened) {
        error = errorText(problem);
        ctx.runtime.onError('embed indexing', problem);
        changed();
      }
    }).finally(() => {
      indexing = undefined;
      if (child && child !== run && opened && db && state === 'running') index();
    });
  }

  function write(docs: MemoryDoc[]): void {
    if (!docs.length) return;
    const activeDb = db!;
    const upsert = activeDb.prepare(`
      INSERT INTO items (id, kind, topic_id, state, created_at, fingerprint, doc, search_text)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, topic_id = excluded.topic_id, state = excluded.state,
        created_at = excluded.created_at, fingerprint = excluded.fingerprint, doc = excluded.doc, search_text = excluded.search_text,
        vector = CASE WHEN json_extract(items.doc, '$.text') = json_extract(excluded.doc, '$.text') THEN items.vector END
    `);
    activeDb.exec('BEGIN');
    try {
      for (const doc of docs) {
        const searchText = [...new Set([doc.title, ...doc.tags, doc.text].filter(Boolean))].join('\n');
        upsert.run(doc.id, doc.kind, doc.topicId, doc.state, doc.createdAt, doc.fingerprint, JSON.stringify(doc), searchText);
      }
      activeDb.exec('COMMIT');
    } catch (problem) {
      activeDb.exec('ROLLBACK');
      throw problem;
    }
    index();
  }

  function lookup(from: string, selected: Filter, scope: Filter, order: string, limit: number): { total: number; hits: RankedDoc[] } {
    const activeDb = db!;
    const sql = `FROM ${from} WHERE (${selected.sql})${scope.sql}`;
    const args = [...selected.args, ...scope.args];
    const total = (activeDb.prepare('SELECT count(*) AS n ' + sql).get(...args) as { n: number }).n;
    const hits = limit && total ? (activeDb.prepare(`SELECT m.doc ${sql} ORDER BY ${order}m.created_at DESC, m.id LIMIT ?`).all(...args, limit) as { doc: string }[])
      .map((row) => JSON.parse(row.doc) as MemoryDoc) : [];
    return { total, hits };
  }

  async function semanticRanks(query: string, scope: Filter): Promise<Rank[]> {
    const activeDb = db!;
    const selected = vectorModel(runningModel);
    const [q] = await embed([query], 'query');
    const qNorm = vectorNorm(q!);
    const rows = activeDb.prepare(`SELECT m.id, m.vector FROM items m WHERE m.vector IS NOT NULL AND m.model = ?${scope.sql}`)
      .all(selected, ...scope.args) as { id: string; vector: Uint8Array }[];
    return rows.flatMap(({ id, vector }) => {
      const values = new Float32Array(vector.buffer, vector.byteOffset, vector.byteLength / 4);
      let dot = 0;
      for (let i = 0; i < values.length; i++) dot += values[i]! * q![i]!;
      const score = dot / (qNorm * vectorNorm(values));
      return score >= MIN_SIMILARITY ? [{ id, score }] : [];
    }).sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  }

  async function search(query: string, opts: MemorySearchFilters): Promise<MemorySearchResult<RankedDoc>> {
    const activeDb = db!;
    const scope = filters(opts);
    const mode = opts.mode ?? modes()[0]!.id;
    if (mode === 'lexical') {
      const words = lexical(query);
      return { by: mode, ...lookup(words.from, words.where, scope, words.order, opts.limit) };
    }
    let ranked = await semanticRanks(query, scope);
    if (mode === 'hybrid') {
      const words = lexical(query);
      const ids = activeDb.prepare(`SELECT m.id FROM ${words.from} WHERE (${words.where.sql})${scope.sql} ORDER BY ${words.order}m.created_at DESC, m.id`)
        .all(...words.where.args, ...scope.args) as { id: string }[];
      ranked = reciprocalRankFusion(ranked, ids);
    }
    const get = activeDb.prepare('SELECT doc FROM items WHERE id = ?');
    const hits = ranked.slice(0, opts.limit).map(({ id, score }) => ({ ...JSON.parse((get.get(id) as Indexed).doc) as MemoryDoc, score }));
    return { by: mode, total: ranked.length, hits };
  }

  const engine: MemoryEngine = {
    id: 'embed',
    title: '本地语义检索',
    about: '用 trigram 按文字找。启动本地模型后，也可按意思找。',
    open(context) {
      const activeDb = new DatabaseSync(join(context.dir, 'index.db'));
      db = activeDb;
      fresh = !activeDb.prepare("SELECT name FROM sqlite_schema WHERE name = 'items'").get();
      activeDb.exec(`
        CREATE TABLE IF NOT EXISTS items (
          id TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, topic_id TEXT, state TEXT NOT NULL, created_at INTEGER NOT NULL,
          fingerprint TEXT NOT NULL, doc TEXT NOT NULL, search_text TEXT NOT NULL, vector BLOB, model TEXT
        );
        CREATE INDEX IF NOT EXISTS items_topic ON items(topic_id);
        CREATE VIRTUAL TABLE IF NOT EXISTS words USING fts5(search_text, content='items', content_rowid='rowid', tokenize='trigram');
        CREATE TRIGGER IF NOT EXISTS items_insert AFTER INSERT ON items BEGIN
          INSERT INTO words(rowid, search_text) VALUES (new.rowid, new.search_text);
        END;
        CREATE TRIGGER IF NOT EXISTS items_delete AFTER DELETE ON items BEGIN
          INSERT INTO words(words, rowid, search_text) VALUES ('delete', old.rowid, old.search_text);
        END;
        CREATE TRIGGER IF NOT EXISTS items_update AFTER UPDATE OF search_text ON items WHEN old.search_text <> new.search_text BEGIN
          INSERT INTO words(words, rowid, search_text) VALUES ('delete', old.rowid, old.search_text);
          INSERT INTO words(rowid, search_text) VALUES (new.rowid, new.search_text);
        END;
      `);
      opened = context;
      set(installed() ? 'stopped' : 'missing');
      if (autoStart()) start();
    },
    async close() {
      opened = undefined;
      const run = stop();
      await Promise.all([cancelInstall(), run?.exited, indexing]);
      state = installed() ? 'stopped' : 'missing';
      error = '';
      const current = db;
      db = undefined;
      current?.close();
    },
    needsRebuild: () => fresh,
    fingerprints() {
      const rows = db!.prepare('SELECT id, fingerprint FROM items').all() as { id: string; fingerprint: string }[];
      return new Map(rows.map((row) => [row.id, row.fingerprint]));
    },
    async rebuild(docs) {
      db!.exec('DELETE FROM items');
      let batch: MemoryDoc[] = [];
      for await (const doc of docs) {
        batch.push(doc);
        if (batch.length === INDEX_BATCH) {
          write(batch);
          batch = [];
        }
      }
      write(batch);
      fresh = false;
    },
    upsert: write,
    remove(ids) {
      db!.prepare('DELETE FROM items WHERE id IN (SELECT value FROM json_each(?))').run(JSON.stringify(ids));
    },
    removeTopic(topicId) {
      db!.prepare('DELETE FROM items WHERE topic_id = ?').run(topicId);
    },
    modes,
    search,
    status(): MemoryEngineStatus & { canUninstall: boolean } {
      const [label, tone] = MODEL_STATES[state];
      const count = (db!.prepare('SELECT count(*) AS n FROM items WHERE vector IS NOT NULL AND model = ?').get(vectorModel(model())) as { n: number }).n;
      const backend = backendOf(model());
      const { label: backendLabel, runtime } = BACKENDS[backend];
      const canUninstall = [venvOf('fastembed'), venvOf('mlx'), models, marker].some(existsSync);
      return {
        state, label, tone, log: lines, error,
        rows: [
          { label: '模型', value: model() }, { label: '后端', value: backendLabel }, { label: '目录', value: dir },
          { label: '运行库', value: runtime.join(' ') }, { label: '已向量化', value: String(count) },
        ],
        canUninstall,
      };
    },
  };

  ctx.effect(async () => {
    disposed = true;
    opened = undefined;
    const run = stop();
    await Promise.all([cancelInstall(), run?.exited, indexing]);
  });
  const fragment: ConsoleFragment = JSON.parse(readFileSync(new URL('./console/pdl.json', import.meta.url), 'utf8'));
  fragment.components = { module: readFileSync(new URL('./console/view.mjs', import.meta.url), 'utf8') };
  memory.registerEngine(ctx, engine, {
    panel: { view: 'embed.memory', fragment },
    register(scope) {
      scope.group('memory_embed', '本地语义检索引擎');
      scope.op({
        name: 'memory_embed.preview', about: '查看本机环境和可用的语义模型。',
        http: ['GET', API + '/preview'],
        run: () => embedPreview(diskPath(), model(), installed(), device),
      });
      scope.op({
        name: 'memory_embed.configure', about: '在语义模型停用时选择模型并按需安装。',
        input: object({ model: { type: 'string' }, install: { type: 'boolean' } }, ['model']),
        http: ['POST', API + '/configure'],
        run({ model: requested, install }: { model: string; install?: boolean }) {
          if (busy() || state === 'running') throw modelFailure(409, 'stopFirst');
          const selected = requested.trim();
          checkModel(selected);
          if (model() !== selected) {
            writingModel = true;
            try {
              ext.config.set('model', selected);
            } finally {
              writingModel = false;
            }
            dim = 0;
            lines = [];
            set(installed() ? 'stopped' : 'missing');
          }
          if (install) beginInstall();
          return { model: selected };
        },
      });
      scope.op({
        name: 'memory_embed.model', about: '安装、启动、停止或卸载本地模型。',
        input: object({ action: { type: 'string', enum: ['install', 'start', 'stop', 'uninstall'] } }, ['action']),
        http: ['POST', MODEL_ROUTE + '/:action'],
        async run({ action }: { action: 'install' | 'start' | 'stop' | 'uninstall' }) {
          if (action === 'install') {
            checkModel(model());
            beginInstall();
          } else if (action === 'start') {
            checkModel(model());
            start();
          } else if (action === 'stop') {
            await Promise.all([stop()?.exited, indexing]);
          } else {
            if (state === 'installing') throw modelFailure(409, 'installing');
            await Promise.all([stop()?.exited, indexing]);
            for (const path of [venvOf('fastembed'), venvOf('mlx'), models, marker]) rmSync(path, { recursive: true, force: true });
            dim = 0;
            lines = ['已卸载环境和模型文件。当前可以按文字找。'];
            set('missing');
          }
        },
      });
    },
  });
}
