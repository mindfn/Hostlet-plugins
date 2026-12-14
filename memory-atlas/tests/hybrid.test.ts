import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import type { Ctx, MemoryDoc, RankedDoc } from 'hostlet/sdk';
import type { EmbedStatus, VectorProvider } from '../src/embedding-service.ts';
import { AtlasIndex } from '../src/indexer.ts';
import { Knowledge } from '../src/knowledge.ts';
import { applyMMR, buildProgressiveFtsQueries, hasCJKCharacters } from '../src/search.ts';
import type { Facts } from '../src/store.ts';
import { normalizeVector } from '../src/vector-store.ts';

function message(id: string, text: string, extra: Partial<MemoryDoc> = {}): MemoryDoc {
  return {
    id, kind: 'message', topicId: 'top_h', topicPath: [], title: '', text, who: 'Aster',
    createdAt: Date.now(), updatedAt: Date.now(), state: 'active', tags: [], fingerprint: text,
    origin: { topicId: 'top_h', messageId: id, url: '#' + id }, ...extra,
  };
}

async function* stream(items: MemoryDoc[]) { yield* items; }

// Deterministic 4D semantic embedder for testing hybrid RRF, CJK weighting, and background vector queues.
function createStubProvider(encode: (text: string, role: 'query' | 'passage') => number[], opts: { delayMs?: number } = {}) {
  let isRunning = true;
  let onReadyCb: (() => void) | undefined;
  let onChangedCb: (() => void) | undefined;
  const calls: { role: 'query' | 'passage'; texts: string[] }[] = [];

  const provider: VectorProvider & {
    calls: typeof calls;
    setRunning(next: boolean): void;
  } = {
    calls,
    running: () => isRunning,
    vectorModel: () => 'stub/test-embed-v1',
    batchSize: () => 4,
    open(changed, onReady) { onChangedCb = changed; onReadyCb = onReady; },
    async close() {},
    setRunning(next: boolean) {
      isRunning = next;
      onChangedCb?.();
      if (next) onReadyCb?.();
    },
    async embed(texts, role) {
      calls.push({ role, texts: [...texts] });
      if (opts.delayMs) await wait(opts.delayMs);
      if (!isRunning) throw new Error('model stopped');
      return texts.map((text) => normalizeVector(encode(text, role)));
    },
    statusSnapshot(vectorized: number, total: number): EmbedStatus {
      return {
        state: isRunning ? 'running' : 'stopped',
        label: isRunning ? '在跑' : '已停止',
        tone: isRunning ? 'ok' : undefined,
        model: 'stub/test-embed-v1',
        vectorModel: 'stub/test-embed-v1',
        backend: 'fastembed',
        backendLabel: 'fastembed (ONNX CPU)',
        runtime: ['fastembed==0.9.1'],
        dir: '/tmp/stub',
        dim: 4,
        vectorized,
        total,
        canUninstall: true,
        log: [],
        error: '',
      };
    },
  };
  return provider;
}

test('progressive FTS relaxation builds AND-all, Strong-AND+Weak-OR, and OR-all tiers', () => {
  assert.deepEqual(buildProgressiveFtsQueries(['alpha']), ['"alpha"']);
  assert.deepEqual(buildProgressiveFtsQueries(['alpha', 'beta']), ['"alpha" "beta"', '"alpha" OR "beta"']);
  const tiers = buildProgressiveFtsQueries(['F042', 'config', 'in', 'go']);
  assert.equal(tiers.length, 3);
  assert.equal(tiers[0], '"F042" "config" "in" "go"');
  assert.equal(tiers[1], '"F042" AND "config" AND ("in" OR "go")');
  assert.equal(tiers[2], '"F042" OR "config" OR "in" OR "go"');
  assert.equal(hasCJKCharacters('认知混合检索'), true);
  assert.equal(hasCJKCharacters('atlas hybrid search'), false);
});

test('MMR dedup activates at >= 3 * limit and diversifies near-duplicate candidates', () => {
  const mk = (id: string, text: string, score: number): RankedDoc => ({
    ...message(id, text), score, match: { text },
  });
  // 6 candidates for limit=2 (>= 3 * 2): first 4 are near-identical Redis docs, 5th is SQLite doc.
  const pool = [
    mk('d1', 'redis cache eviction policy timeout configuration', 1.0),
    mk('d2', 'redis cache eviction policy timeout configuration copy', 0.98),
    mk('d3', 'redis cache eviction policy timeout configuration mirror', 0.96),
    mk('d4', 'redis cache eviction policy timeout configuration backup', 0.94),
    mk('d5', 'sqlite wal checkpoint backpressure reader snapshot', 0.85),
    mk('d6', 'atlas entity alias resolution graph timeline', 0.5),
  ];
  const out = applyMMR(pool, 2);
  assert.equal(out.length, 2);
  assert.equal(out[0]!.id, 'd1');
  assert.equal(out[1]!.id, 'd5');
});

test('hybrid RRF fuses BM25 + semantic vectors with CJK boost, degrades when model stops, and guards stale versions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-hybrid-'));
  const facts: Facts = { people: [], entities: [], profiles: [], events: [] };
  const encode = (text: string) => {
    if (/猫粮|喂食|cat food|feeding/i.test(text)) return [1, 0, 0, 0];
    if (/备份|快照|backup|snapshot/i.test(text)) return [0, 1, 0, 0];
    if (/部署|发布|deploy|release/i.test(text)) return [0, 0, 1, 0];
    return [0, 0, 0, 1];
  };
  const provider = createStubProvider(encode, { delayMs: 15 });
  const index = new AtlasIndex(() => facts, {
    resolveSource: () => undefined, where: ({ url }) => ({ url, label: url }),
  }, provider);

  try {
    await index.open({ dir, changed() {} });
    assert.deepEqual(index.modes().map((m) => m.id), ['atlas', 'semantic', 'entity', 'timeline', 'lexical']);
    const docs = [
      message('doc_feed', '每天早晚定时定量喂食方案，保持饮水新鲜'),
      message('doc_backup', '每日离线快照与增量备份策略'),
      message('doc_noise', '猫粮价格讨论和无关杂谈'),
    ];
    await index.rebuild(stream(docs));
    // Wait for background vector queue to finish embedding all 3 corpus docs
    for (let i = 0; i < 60 && (await index.overview()).embed!.vectorized < 3; i++) await wait(20);
    assert.equal((await index.overview()).embed!.vectorized, 3);
    assert.equal(index.status().label, '认知混合检索');

    // Pure semantic query: "猫粮" has NO lexical overlap with doc_feed ("喂食方案"), but vector NN retrieves it!
    const sem = await index.search('猫粮', { mode: 'semantic', limit: 3 });
    assert.equal(sem.by, 'semantic');
    assert.ok(sem.hits.some((h) => h.id === 'doc_feed'));

    // Hybrid CJK query: "猫粮" matches doc_noise lexically & semantically, and doc_feed semantically via NN (1.5x CJK boost).
    const beforeCalls = provider.calls.length;
    const hybrid = await index.search('猫粮', { mode: 'atlas', limit: 3 });
    assert.equal(hybrid.by, 'atlas');
    assert.ok(hybrid.hits.some((h) => h.id === 'doc_feed'));
    // Read path MUST ONLY embed the query string itself (1 query call, 0 passage calls).
    const newCalls = provider.calls.slice(beforeCalls);
    assert.equal(newCalls.length, 1);
    assert.equal(newCalls[0]!.role, 'query');

    // Hold SQLite write lock externally — hybrid & semantic searches MUST stay strictly read-only.
    const blocker = new DatabaseSync(join(dir, 'index.db'));
    try {
      blocker.exec('BEGIN IMMEDIATE');
      const lockedHybrid = await index.search('猫粮', { mode: 'atlas', limit: 3 });
      assert.ok(lockedHybrid.hits.some((h) => h.id === 'doc_feed'));
      const lockedSem = await index.search('猫粮', { mode: 'semantic', limit: 3 });
      assert.ok(lockedSem.hits.some((h) => h.id === 'doc_feed'));
    } finally {
      blocker.close();
    }

    // Metadata-only upsert (same text, new tags & fingerprint) keeps vector without re-embedding.
    const passageCallsBefore = provider.calls.filter((c) => c.role === 'passage').length;
    await index.upsert([{ ...docs[0]!, tags: ['care'], fingerprint: 'meta-v2' }]);
    await wait(50);
    assert.equal(provider.calls.filter((c) => c.role === 'passage').length, passageCallsBefore);
    assert.equal((await index.overview()).embed!.vectorized, 3);

    // Text edit invalidates old vector and triggers background re-embed; stale race cannot overwrite newer fingerprint.
    await index.upsert([{ ...docs[1]!, text: '线上发布回滚与灰度部署流程', fingerprint: 'text-v2' }]);
    for (let i = 0; i < 60 && (await index.overview()).embed!.vectorized < 3; i++) await wait(20);
    const afterEdit = await index.search('deploy', { mode: 'semantic', limit: 3 });
    assert.equal(afterEdit.hits[0]?.id, 'doc_backup');

    // Removing a document deletes its vector immediately.
    await index.remove(['doc_backup']);
    assert.equal((await index.overview()).embed!.vectorized, 2);

    // Stopping the model degrades cleanly to BM25 + entity graph with zero errors.
    provider.setRunning(false);
    await index.stopVectorFill();
    assert.deepEqual(index.modes().map((m) => m.id), ['atlas', 'entity', 'timeline', 'lexical']);
    assert.equal(index.status().label, '认知图谱（无向量）');
    assert.ok(index.status().rows.some((r) => r.label === '语义模型' && r.value.includes('BM25 + 图谱检索')));
    const degraded = await index.search('喂食方案', { mode: 'atlas', limit: 3 });
    assert.equal(degraded.hits[0]?.id, 'doc_feed');
    // Requesting semantic mode while stopped degrades gracefully to lexical.
    const semFallback = await index.search('喂食方案', { mode: 'semantic', limit: 3 });
    assert.equal(semFallback.by, 'lexical');
    assert.equal(semFallback.hits[0]?.id, 'doc_feed');
  } finally {
    await index.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Knowledge resolves default source from caller.messageId without a2a and prioritizes explicit source', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-caller-'));
  const docs = new Map<string, MemoryDoc>([
    ['msg_trigger', message('msg_trigger', 'trigger evidence')],
    ['msg_explicit', message('msg_explicit', 'explicit evidence')],
  ]);
  const fakeMemory = {
    resolveSource(src: { topicId: string; messageId?: string }) {
      if (!src.messageId || !docs.has(src.messageId)) return undefined;
      return { id: src.messageId, origin: docs.get(src.messageId)!.origin };
    },
    get: async (id: string) => docs.get(id),
    where: ({ url }: { url: string }) => ({ url, label: url }),
    status: async () => ({ sync: { state: 'ready' }, counts: { message: 2 } }),
  };
  const fakeCtx = {
    get(service: string) {
      if (service === 'a2a') throw new Error('Atlas must not depend on a2a');
      if (service === 'members') return { list: () => [], owner: () => ({ id: 'owner', name: 'Owner' }) };
      if (service === 'memory') return fakeMemory;
      throw new Error('unexpected service ' + service);
    },
  } as unknown as Ctx;

  const knowledge = new Knowledge(fakeCtx, dir);
  try {
    await knowledge.index.open({ dir, changed() {} });
    await knowledge.index.rebuild(stream([...docs.values()]));

    // Default source falls back to caller.topicId + caller.messageId
    const auto = await knowledge.saveProfile(
      { subject: 'Aster', dimension: 'principle', text: 'Use caller.messageId' },
      { topicId: 'top_h', messageId: 'msg_trigger' } as never,
    );
    assert.equal(auto.conflict, false);
    assert.deepEqual(auto.record.source, { topicId: 'top_h', messageId: 'msg_trigger' });

    // Explicit source always takes priority over caller.messageId
    const explicit = await knowledge.saveEvent(
      { kind: 'decision', title: 'Explicit wins', summary: 'Explicit source wins', source: { topicId: 'top_h', messageId: 'msg_explicit' } },
      { topicId: 'top_h', messageId: 'msg_trigger' } as never,
    );
    assert.equal(explicit.conflict, false);
    assert.deepEqual(explicit.record.source, { topicId: 'top_h', messageId: 'msg_explicit' });

    // Missing both explicit source and caller.messageId rejects cleanly
    await assert.rejects(
      knowledge.saveProfile({ subject: 'Aster', dimension: 'fact', text: 'No source' }, { topicId: 'top_h' } as never),
      /有效出处/,
    );
  } finally {
    await knowledge.index.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Atlas exposes and withdraws model preview/configure routes along with active engine lifecycle', async () => {
  const repo = fileURLToPath(new URL('../', import.meta.url));
  const hostRepo = realpathSync(join(repo, '..', '..', 'hostlet'));
  const home = mkdtempSync(join(tmpdir(), 'atlas-embed-routes-'));
  process.env.HOSTLET_PORT = '0';
  process.env.HOSTLET_HOST = '127.0.0.1';
  process.env.HOSTLET_LOG = 'silent';
  const { startHost } = await import(pathToFileURL(join(hostRepo, 'src/main.ts')).href);
  const host = await startHost(['--home', home]);
  assert.deepEqual(host.problems, []);
  host.runtime.get('a2a').hold(true);
  const req = (path: string, method = 'GET', body?: object) =>
    fetch(host.url + path, { method, headers: { origin: host.url, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  try {
    assert.equal((await req('/api/plugins/install', 'POST', { source: { kind: 'local-directory', path: repo } })).status, 200);
    // Inactive (fts-tree active): embed routes must be 404
    assert.equal((await req('/api/memory-atlas/embed/preview')).status, 404);
    // Activate Atlas
    assert.equal((await req('/api/memory/engine', 'POST', { id: 'atlas' })).status, 200);
    const previewRes = await req('/api/memory-atlas/embed/preview');
    assert.equal(previewRes.status, 200);
    const preview = await previewRes.json();
    assert.equal(preview.installed, false);
    assert.ok(Array.isArray(preview.models) && preview.models.length > 0);
    // Invalid model ID rejected with 400
    assert.equal((await req('/api/memory-atlas/embed/configure', 'POST', { model: 'bad format' })).status, 400);
    // Valid model configuration saved without install
    const cfgRes = await req('/api/memory-atlas/embed/configure', 'POST', { model: 'BAAI/bge-small-zh-v1.5', install: false });
    assert.equal(cfgRes.status, 200);
    assert.equal((await cfgRes.json()).model, 'BAAI/bge-small-zh-v1.5');
    // Switch back to fts-tree: embed routes withdrawn cleanly
    assert.equal((await req('/api/memory/engine', 'POST', { id: 'fts-tree' })).status, 200);
    assert.equal((await req('/api/memory-atlas/embed/preview')).status, 404);
  } finally {
    await host.stop();
    rmSync(home, { recursive: true, force: true });
  }
});
