import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { whereOf, type Ctx, type MemoryDoc, type RankedDoc } from 'hostlet/sdk';
import type { EmbedStatus, VectorProvider } from '../src/embedding-service.ts';
import { AtlasIndex } from '../src/indexer.ts';
import { Knowledge } from '../src/knowledge.ts';
import { applyMMR, buildProgressiveFtsQueries, hasCJKCharacters, KIND_HALF_LIVES, recencyFactor } from '../src/search.ts';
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
  const index = new AtlasIndex(() => facts, provider);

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
    get: async (id: string) => {
      const doc = docs.get(id);
      return doc ? { ...doc, where: whereOf({ ...doc, url: '' }) } : undefined;
    },
    status: async () => ({ plugin: 'memory-atlas', engineId: 'atlas', title: 'Atlas', about: '', modes: [], sync: { state: 'ready' as const }, counts: { topic: 0, message: 2, note: 0, page: 0, file: 0 } }),
  };
  const fakeCtx = {
    get(service: string) {
      if (service === 'a2a') throw new Error('Atlas must not depend on a2a');
      if (service === 'members') return { list: () => [], owner: () => ({ id: 'owner', name: 'Owner' }) };
      throw new Error('unexpected service ' + service);
    },
  } as unknown as Ctx;

  const knowledge = new Knowledge(fakeCtx, dir, fakeMemory);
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

test('Atlas exposes and withdraws model preview/configure routes along with active plugin lifecycle', async () => {
  const repo = fileURLToPath(new URL('../', import.meta.url));
  const hostRepo = realpathSync(process.env.HOSTLET_REPO || join(repo, '..', '..', 'hostlet'));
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
  const enablePlugin = async (name: string) => {
    const first = await req(`/api/plugins/${name}/switch`, 'POST', { action: 'enable' });
    if (first.status === 200) return;
    assert.equal(first.status, 409);
    const { plan } = await first.json() as { plan: string };
    assert.equal((await req(`/api/plugins/${name}/switch`, 'POST', { action: 'enable', confirm: true, plan })).status, 200);
  };
  try {
    assert.equal((await req('/api/plugins/install', 'POST', { source: { kind: 'local-directory', path: repo } })).status, 200);
    // Inactive (fts-tree active): embed routes must be 404
    assert.equal((await req('/api/memory-atlas/embed/preview')).status, 404);
    // Activate Atlas via unique memory capability group
    await enablePlugin('memory-atlas');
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
    await enablePlugin('fts-tree');
    assert.equal((await req('/api/memory-atlas/embed/preview')).status, 404);
  } finally {
    await host.stop();
    rmSync(home, { recursive: true, force: true });
  }
});

test('recencyFactor applies Clowder KIND_HALF_LIVES T/(T+days): message=14, note/facts=none, others=45', () => {
  const now = Date.UTC(2026, 11, 15, 14, 0, 0);
  const DAY = 86_400_000;
  assert.equal(KIND_HALF_LIVES.message, 14);
  assert.equal(KIND_HALF_LIVES.note, null);
  assert.equal(KIND_HALF_LIVES.file, 45);

  assert.ok(Math.abs(recencyFactor('corpus', 'message', now - 14 * DAY, now) - 0.5) < 1e-9);
  assert.ok(Math.abs(recencyFactor('corpus', 'message', now - 3 * DAY, now) - 14 / 17) < 1e-9);
  assert.equal(recencyFactor('corpus', 'note', now - 120 * DAY, now), 1.0);
  assert.equal(recencyFactor('profile', 'message', now - 120 * DAY, now), 1.0);
  assert.equal(recencyFactor('event', 'message', now - 120 * DAY, now), 1.0);
  assert.ok(Math.abs(recencyFactor('corpus', 'file', now - 45 * DAY, now) - 0.5) < 1e-9);
  assert.ok(Math.abs(recencyFactor('corpus', 'page', now - 45 * DAY, now) - 0.5) < 1e-9);
});

test('active-note separate recall + coverage gate + recency passes positive and negative cases', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-note-rank-'));
  const facts: Facts = { people: [], entities: [], profiles: [], events: [] };
  const now = Date.now();
  const DAY = 86_400_000;
  const makeDoc = (id: string, kind: MemoryDoc['kind'], text: string, ageDays: number, extra: Partial<MemoryDoc> = {}): MemoryDoc => ({
    id,
    kind,
    topicId: 'top_950dt',
    topicPath: ['CANNBench 950DT'],
    title: extra.title ?? '',
    text,
    who: extra.who ?? 'Wasat',
    createdAt: now - ageDays * DAY,
    updatedAt: now - ageDays * DAY,
    state: extra.state ?? 'active',
    tags: extra.tags ?? [],
    fingerprint: id,
    origin: { topicId: 'top_950dt', messageId: kind === 'message' ? id : undefined, url: '#' + id },
    meta: extra.meta,
    ...extra,
  });

  const index = new AtlasIndex(() => facts);

  try {
    await index.open({ dir, changed() {} });
    const docs: MemoryDoc[] = [
      // Positive case: 3-day-old stale chat + recent file match ALL 6 terms (including "cache")
      makeDoc('msg_stale_old', 'message', '950dt L2 cache NOTALLOC_CLEAN 200 209 200 209 L2 cache stale rule', 3.03, { meta: { authorId: 'mem_a' } }),
      makeDoc('msg_recent_full', 'message', '950dt L2 cache NOTALLOC_CLEAN 200 209 today summary', 0.01, { meta: { authorId: 'mem_b' } }),
      makeDoc('file_playbook', 'file', '# Playbook\n950dt L2 cache NOTALLOC_CLEAN 200 209 playbook notes', 1.4, {
        title: 'cross-op-playbook.md',
        origin: { topicId: 'top_950dt', doc: 'cross-op-playbook.md', url: '#file' },
      }),
      // Fresh active note matches 5/6 terms (missing only "cache", has A5_16_200 -> 200)
      makeDoc('note_active_rule', 'note', '950dt L2 NOTALLOC_CLEAN A5_16_200 209 现行有效规则覆盖旧消息', 0, {
        title: '950DT 现行硬红线',
        meta: { authorId: 'mem_a' },
      }),
      // Retired note matching 5/6 terms should NOT be boosted as an active note
      makeDoc('note_retired_old', 'note', '950dt L2 NOTALLOC_CLEAN 200 209 retired rule', 0, {
        state: 'retired',
        meta: { authorId: 'mem_a' },
      }),
      // Negative case: older originals match all 3 terms ("950dt Transpose NDDMA")
      makeDoc('msg_transpose_1', 'message', '950dt Transpose NDDMA uint64 alignment boundary analysis', 2.8, { meta: { authorId: 'mem_b' } }),
      makeDoc('file_npu_guide', 'file', '# NPU Guide\n950dt Transpose NDDMA hardware reference manual', 3.5, {
        title: 'npu-arch-guide.md',
        origin: { topicId: 'top_950dt', doc: 'npu-arch-guide.md', url: '#guide' },
      }),
      // 11 fresh active notes that match ONLY "950dt" (1/3 coverage) — must NEVER outrank originals!
      ...Array.from({ length: 11 }, (_, i) =>
        makeDoc(`note_only_950dt_${i}`, 'note', `950dt general checklist item ${i} about host pool and quota`, 0, {
          title: `950dt note ${i}`,
        })),
    ];

    await index.rebuild(stream(docs));

    // 1) Positive case in both atlas and lexical modes: active note enters top 2 and beats 3-day-old stale chat,
    //    even though file_playbook matches all 6 terms.
    for (const mode of ['atlas', 'lexical'] as const) {
      const pos = await index.search('950dt L2 cache NOTALLOC_CLEAN 200 209', { mode, limit: 10 });
      const noteRank = pos.hits.findIndex((h) => h.id === 'note_active_rule');
      const staleRank = pos.hits.findIndex((h) => h.id === 'msg_stale_old');
      assert.ok(noteRank >= 0 && noteRank < 2, `${mode}: expected active note in top 2, got rank ${noteRank + 1}`);
      assert.ok(staleRank === -1 || noteRank < staleRank, `${mode}: expected active note ahead of stale message`);
      assert.equal(pos.hits.some((h) => h.id === 'note_retired_old'), false);
    }

    // 2) Negative case in both atlas and lexical modes: 1/3-coverage notes must NOT outrank 3/3 originals.
    for (const mode of ['atlas', 'lexical'] as const) {
      const neg = await index.search('950dt Transpose NDDMA', { mode, limit: 10 });
      const top2Ids = neg.hits.slice(0, 2).map((h) => h.id);
      assert.ok(top2Ids.includes('file_npu_guide') && top2Ids.includes('msg_transpose_1'),
        `${mode}: expected 3/3 originals in top 2, got ${JSON.stringify(top2Ids)}`);
      const firstNoteIdx = neg.hits.findIndex((h) => h.kind === 'note');
      assert.ok(firstNoteIdx === -1 || firstNoteIdx >= 2,
        `${mode}: 1/3-coverage notes must not outrank 3/3 originals (first note at ${firstNoteIdx + 1})`);
    }

    // 3) authorId filter is inherited by both main recall and active-note separate recall.
    const byAuthorB = await index.search('950dt L2 cache NOTALLOC_CLEAN 200 209', {
      mode: 'lexical', authorId: 'mem_b', limit: 10,
    });
    assert.equal(byAuthorB.hits.some((h) => h.id === 'note_active_rule'), false);
    assert.equal(byAuthorB.hits[0]?.id, 'msg_recent_full');
  } finally {
    await index.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('entity leg hydrates active notes separately even after >32 newer chat mentions on the same entity', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-entity-note-'));
  const now = Date.now();
  const facts: Facts = {
    people: [],
    entities: [{
      id: 'ae_titan_bus',
      name: 'TitanBus',
      type: 'tool',
      aliases: ['titan_bus'],
      summary: 'High-frequency test entity',
      version: 1,
      state: 'active',
      createdAt: now - 10_000,
      updatedAt: now - 10_000,
    }],
    profiles: [],
    events: [],
  };
  const makeDoc = (id: string, kind: MemoryDoc['kind'], text: string, createdAt: number, extra: Partial<MemoryDoc> = {}): MemoryDoc => ({
    id,
    kind,
    topicId: 'top_ent',
    topicPath: ['Entity Test'],
    title: extra.title ?? '',
    text,
    who: 'Wasat',
    createdAt,
    updatedAt: createdAt,
    state: extra.state ?? 'active',
    tags: [],
    fingerprint: id,
    origin: { topicId: 'top_ent', messageId: kind === 'message' ? id : undefined, url: '#' + id },
    meta: extra.meta,
    ...extra,
  });

  const index = new AtlasIndex(() => facts);

  try {
    await index.open({ dir, changed() {} });
    const docs: MemoryDoc[] = [
      // Active note mentions alias "titan_bus" (no lexical match for query "TitanBus")
      makeDoc('note_entity_rule', 'note', '关于 titan_bus 驱动对齐与限流红线的正式规则', now - 100_000, {
        title: 'titan_bus 正式规则',
        meta: { authorId: 'mem_a' },
      }),
      // Retired note should NOT be hydrated by active-note entity query
      makeDoc('note_entity_retired', 'note', '已废弃的 titan_bus 旧规则', now - 90_000, {
        state: 'retired',
        meta: { authorId: 'mem_a' },
      }),
      // 40 newer messages (> LIMIT 32!) all mentioning TitanBus
      ...Array.from({ length: 40 }, (_, i) =>
        makeDoc(`msg_chatter_${i}`, 'message', `讨论 titan_bus 临时日志批次 ${i}`, now - (40 - i) * 1000, {
          meta: { authorId: 'mem_b' },
        })),
    ];

    await index.rebuild(stream(docs));

    // Query by canonical name "TitanBus": only entity alias resolution finds "titan_bus" docs.
    // Even with 40 newer messages (>32), the active note must survive in both entity and atlas modes.
    const entRes = await index.search('TitanBus', { mode: 'entity', limit: 50 });
    assert.ok(entRes.hits.some((h) => h.id === 'note_entity_rule'), 'entity mode must recall active note beyond LIMIT 32');
    assert.equal(entRes.hits.some((h) => h.id === 'note_entity_retired'), false);

    const atlasRes = await index.search('TitanBus', { mode: 'atlas', limit: 10 });
    assert.ok(atlasRes.hits.some((h) => h.id === 'note_entity_rule'), 'atlas mode must recall active note beyond LIMIT 32');
    assert.ok(atlasRes.hits.findIndex((h) => h.id === 'note_entity_rule') < 3, 'active note should rank in top 3');

    // authorId filter is inherited by the separate active-note entity query
    const authorBRes = await index.search('TitanBus', { mode: 'entity', authorId: 'mem_b', limit: 50 });
    assert.equal(authorBRes.hits.some((h) => h.id === 'note_entity_rule'), false);
  } finally {
    await index.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('interrupted install survives plugin reload with preserved log and 1-click retry', async () => {
  const repo = fileURLToPath(new URL('../', import.meta.url));
  const hostRepo = realpathSync(process.env.HOSTLET_REPO || join(repo, '..', '..', 'hostlet'));
  const home = mkdtempSync(join(tmpdir(), 'atlas-install-interrupt-'));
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
    const previewRes = await req('/api/plugins/memory-atlas/switch', 'POST', { action: 'enable' });
    assert.equal(previewRes.status, 409);
    const { plan } = await previewRes.json() as { plan: string };
    assert.equal((await req('/api/plugins/memory-atlas/switch', 'POST', { action: 'enable', confirm: true, plan })).status, 200);
    // Select a model without finishing install, then simulate an in-progress install interrupted by reload/crash
    assert.equal((await req('/api/memory-atlas/embed/configure', 'POST', { model: 'BAAI/bge-small-zh-v1.5', install: false })).status, 200);
    mkdirSync(join(home, 'data', 'memory-atlas'), { recursive: true });
    writeFileSync(join(home, 'data', 'memory-atlas', 'install-state.json'), JSON.stringify({
      status: 'installing',
      model: 'BAAI/bge-small-zh-v1.5',
      backend: 'fastembed',
      phase: '下载模型 · 已下载 16 MB',
      log: ['fastembed ONNX · 剩余 20 GB', '$ uv pip install fastembed', '$ python embed.py --download'],
      updatedAt: Date.now(),
    }));
    const waitAtlasEmbed = async () => {
      for (let i = 0; i < 60; i++) {
        const s = await (await req('/api/memory')).json();
        if (s.engineId === 'atlas' && s.engine?.embed && s.sync?.state === 'ready') return s;
        await wait(50);
      }
      return await (await req('/api/memory')).json();
    };
    const reloadRes = await req('/api/plugins/memory-atlas/reload', 'POST');
    assert.equal(reloadRes.status, 200);

    const status = await waitAtlasEmbed();
    const embed = status.engine?.embed;
    assert.equal(embed?.state, 'missing');
    assert.equal(embed?.interrupted, true);
    assert.match(embed?.error ?? '', /中断|interrupted/i);
    assert.ok(Array.isArray(embed?.log) && embed.log.some((l: string) => l.includes('uv pip install')));
    // Base memory page's top-level 操作日志 must NOT be polluted by interrupted install logs
    assert.deepEqual(status.engine?.log ?? [], []);

    // Triggering 1-click retry transitions immediately into installing without requiring re-selection
    const retryRes = await req('/api/memory-atlas/embed/model/install', 'POST');
    assert.equal(retryRes.status, 200);
    const duringInstall = await waitAtlasEmbed();
    assert.equal(duringInstall.engine?.embed?.state, 'installing');
    assert.ok(duringInstall.engine?.embed?.progress, 'installing state must surface live phase/progress');
    assert.deepEqual(duringInstall.engine?.log ?? [], [], 'installing progress must stay out of top-level 操作日志');

    // Reloading memory-atlas plugin MID-INSTALL must interrupt cleanly and persist the interrupted error + log!
    assert.equal((await req('/api/plugins/memory-atlas/reload', 'POST')).status, 200);
    const afterReload = await waitAtlasEmbed();
    assert.equal(afterReload.engine?.embed?.state, 'missing');
    assert.equal(afterReload.engine?.embed?.interrupted, true);
    assert.match(afterReload.engine?.embed?.error ?? '', /中断|interrupted/i);
    assert.ok(Array.isArray(afterReload.engine?.embed?.log) && afterReload.engine.embed.log.length > 0);
  } finally {
    await host.stop();
    rmSync(home, { recursive: true, force: true });
  }
});
