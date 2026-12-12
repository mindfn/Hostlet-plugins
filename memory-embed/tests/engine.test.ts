import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { MemorySearchResult, MemoryStatus, Message, Runtime } from 'hostlet/sdk';

type RunningHost = { runtime: Runtime; url: string; problems: string[]; stop(): Promise<void> };
type Host = Awaited<ReturnType<typeof start>>;
const owner = { kind: 'member', id: 'owner' } as const;
const packageDir = fileURLToPath(new URL('../', import.meta.url));
const hostEntry = new URL('../../../hostlet/src/main.ts', import.meta.url).href;
const scratch = mkdtempSync(join(tmpdir(), 'memory-embed-'));
const open = new Set<RunningHost>();
after(async () => {
  await Promise.all([...open].map((host) => host.stop()));
  rmSync(scratch, { recursive: true, force: true });
});

// Models run through the SDK when imported directly, outside the plugin loader.
mkdirSync(join(scratch, 'node_modules'));
symlinkSync(fileURLToPath(new URL('../../../hostlet/', import.meta.url)), join(scratch, 'node_modules/hostlet'), 'junction');
const modelFile = join(scratch, 'models.mts');
copyFileSync(join(packageDir, 'models.ts'), modelFile);
const { BGE_MODEL, CPU_QWEN_MODEL, MLX_DEFAULT_MODEL, modelError, defaultModel, modelOptions } =
  await import(pathToFileURL(modelFile).href) as typeof import('../models.ts');

const testDirectory = (prefix: string) => mkdtempSync(join(scratch, prefix));
function readPluginSettings(home: string, id: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(home, 'plugins', id, 'settings.json'), 'utf8'));
}
function writePluginSettings(home: string, id: string, value: object) {
  const dir = join(home, 'plugins', id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'settings.json'), JSON.stringify(value));
}
async function until(ready: () => boolean, about: string) {
  const deadline = Date.now() + 8000;
  while (!ready()) {
    assert.ok(Date.now() < deadline, about);
    await delay(10);
  }
}

function request(t: Host, path: string, method = 'GET', body?: object) {
  return fetch(t.host.url + path, {
    method, headers: { 'content-type': 'application/json', origin: t.host.url }, body: body && JSON.stringify(body),
  });
}

async function json<T>(t: Host, path: string, method = 'GET', body?: object): Promise<T> {
  const response = await request(t, path, method, body);
  assert.equal(response.status, 200, `${method} ${path}: ${response.status}`);
  return await response.json() as T;
}

async function start(home: string) {
  process.env.HOSTLET_PORT = '0';
  process.env.HOSTLET_HOST = '127.0.0.1';
  process.env.HOSTLET_LOG = 'silent';
  const { startHost } = await import(hostEntry);
  const host: RunningHost = await startHost(['--home', home]);
  open.add(host);
  assert.deepEqual(host.problems, []);
  host.runtime.get('a2a').hold(true);
  return {
    host,
    topics: host.runtime.get('topics'),
    messages: host.runtime.get('messages'),
    async close() {
      await host.stop();
      open.delete(host);
    },
  };
}

async function testEmbedHost(home = testDirectory('memory-embed-')) {
  const t = await start(home);
  await json(t, '/api/plugins/install', 'POST', { source: { kind: 'local-directory', path: packageDir } });
  return t;
}

const search = (t: Host, q: string, opts?: Record<string, string>) =>
  json<MemorySearchResult>(t, '/api/memory/search?' + new URLSearchParams({ q, ...opts }));
const selectMemory = (t: Host, id: 'embed' | 'fts-tree') => json(t, '/api/memory/engine', 'POST', { id });
type OpenApi = { paths: Record<string, Record<string, { operationId?: string }>> };
async function operationIds(t: Host): Promise<string[]> {
  const doc = await json<OpenApi>(t, '/api/openapi.json');
  return Object.values(doc.paths).flatMap((methods) => Object.values(methods).map((op) => op.operationId).filter((id): id is string => !!id));
}
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('the selected engine owns its panel and disabling the provider removes its message pack', async () => {
  const t = await testEmbedHost();
  const fragment = () => request(t, '/api/console/pdl/memory-embed');
  const packs = () => t.host.runtime.get('i18n').packs();
  assert.equal((await fragment()).status, 404);
  await selectMemory(t, 'embed');
  assert.equal((await fragment()).status, 200);
  await json(t, '/api/plugins/console/reload', 'POST');
  assert.equal((await fragment()).status, 200);
  await selectMemory(t, 'fts-tree');
  assert.equal((await fragment()).status, 404);
  assert.ok(packs().zh.memoryEmbed && packs().en.memoryEmbed);
  await json(t, '/api/plugins/memory-embed/switch', 'POST', { action: 'disable' });
  assert.equal(packs().zh.memoryEmbed, undefined);
  assert.equal(packs().en.memoryEmbed, undefined);
  await t.close();
});

test('memory falls back to the built-in tree while the configured engine plugin is stopped', async () => {
  const home = testDirectory('memory-fallback-');
  writeFileSync(join(home, 'settings.json'), JSON.stringify({ 'plugins.disabled': ['memory-embed'] }));
  writePluginSettings(home, 'memory', { engine: 'embed' });
  const t = await testEmbedHost(home);
  const topic = t.topics.create({ title: 'Fallback corpus' });
  const message = t.messages.publish({ topicId: topic.id, from: owner, content: 'baseretrieval after stopping vectors' });
  const status = () => json<MemoryStatus>(t, '/api/memory');
  const embedApi = '/api/memory/engines/embed/preview';
  assert.equal((await request(t, embedApi)).status, 404);
  assert.equal((await search(t, 'baseretrieval')).hits[0]?.id, message.id);
  const fallback = await status();
  assert.equal(fallback.engineId, 'fts-tree');
  assert.equal(fallback.unavailableEngineId, 'embed');
  assert.deepEqual(fallback.engines.map(({ id }) => id), ['fts-tree']);
  assert.equal(fallback.sync.state, 'ready');
  assert.equal(readPluginSettings(home, 'memory').engine, 'embed');
  assert.equal(existsSync(join(home, 'data', 'memory-embed', 'venv')), false);

  await selectMemory(t, 'fts-tree');
  assert.equal((await status()).unavailableEngineId, undefined);
  assert.equal(readPluginSettings(home, 'memory').engine, 'fts-tree');
  await json(t, '/api/plugins/memory-embed/switch', 'POST', { action: 'enable' });
  assert.equal((await request(t, embedApi)).status, 404);
  assert.equal((await request(t, '/api/memory/engines/embed/configure', 'POST', { model: BGE_MODEL })).status, 404);
  assert.equal((await request(t, '/api/memory/engines/embed/model/start', 'POST')).status, 404);
  assert.deepEqual((await operationIds(t)).filter((id) => id.startsWith('memory_embed.')), []);
  const identity = t.host.runtime.get('members').get('memory-embed');
  assert.deepEqual([identity?.id, identity?.kind, identity?.suggest], ['memory-embed', 'plugin', false]);
  await selectMemory(t, 'embed');
  assert.equal((await request(t, embedApi)).status, 200);
  assert.deepEqual((await operationIds(t)).filter((id) => id.startsWith('memory_embed.')).sort(), [
    'memory_embed.configure', 'memory_embed.model', 'memory_embed.preview',
  ]);
  assert.equal((await request(t, '/api/memory/engines/fts-tree/inspect')).status, 404);
  assert.equal((await search(t, 'baseretrieval')).by, 'lexical');
  await json(t, '/api/plugins/memory-embed/switch', 'POST', { action: 'disable' });
  assert.equal((await request(t, embedApi)).status, 404);
  assert.deepEqual((await operationIds(t)).filter((id) => id.startsWith('memory_embed.')), []);
  assert.equal((await search(t, 'baseretrieval')).by, 'graph');
  assert.equal((await status()).unavailableEngineId, 'embed');
  await json(t, '/api/plugins/memory-embed/switch', 'POST', { action: 'enable' });
  assert.equal((await search(t, 'baseretrieval')).by, 'lexical');
  assert.equal((await request(t, embedApi)).status, 200);
  assert.equal((await status()).unavailableEngineId, undefined);
  await t.close();
});

test('embed offers device-specific Qwen models and validates MLX support before applying settings', () => {
  const mac = { os: 'darwin', arch: 'arm64', memoryGB: 48, diskGB: 20 } as const;
  assert.equal(defaultModel(mac), MLX_DEFAULT_MODEL);
  const apple = modelOptions(mac, BGE_MODEL);
  assert.equal(apple.find(({ recommended }) => recommended)?.id, MLX_DEFAULT_MODEL);
  assert.equal(apple.find(({ current }) => current)?.backend, 'fastembed');
  assert.deepEqual(apple.filter(({ backend }) => backend === 'mlx').map(({ dimensions }) => dimensions), [1024, 2560, 4096]);
  assert.equal(modelError(MLX_DEFAULT_MODEL, mac), undefined);
  for (const device of [
    { ...mac, arch: 'x64' },
    { ...mac, os: 'linux' as const },
    { ...mac, os: 'win32' as const, arch: 'x64' },
  ]) {
    assert.equal(defaultModel(device), BGE_MODEL);
    const cpu = modelOptions(device, BGE_MODEL);
    assert.equal(cpu.find(({ recommended }) => recommended)?.id, CPU_QWEN_MODEL);
    assert.ok(cpu.every(({ backend }) => backend === 'fastembed'));
    assert.equal(modelError(CPU_QWEN_MODEL, device), undefined);
    assert.equal(modelError(MLX_DEFAULT_MODEL, device), 'mlxDevice');
  }
});

test('embed and fts-tree reconcile edits made while each saved index was inactive', async () => {
  const t = await testEmbedHost();
  const memory = t.host.runtime.get('memory');
  const topic = t.topics.create({ title: 'Memory reconciliation' });
  let card!: Message;
  await t.host.runtime.load({
    name: 'fixture',
    needs: ['cards', 'members'],
    start(ctx) {
      const { sender } = ctx.get('members').register(ctx, { name: 'fixture', handle: 'fixture' });
      card = ctx.get('cards').send({ topicId: topic.id, from: sender, card: { kind: 'choice', title: 'Decision', options: [{ label: 'One' }, { label: 'Two' }] } });
    },
  });
  const discarded = t.messages.publish({ topicId: topic.id, from: owner, content: 'dropbefore' });
  const discardedWhileEmbed = t.messages.publish({ topicId: topic.id, from: owner, content: 'droptreebefore' });
  const filename = join(topic.dir, 'artifacts', 'decision.md');
  writeFileSync(filename, '# Initial\nfilebefore');
  const note = await memory.saveNote({ topicId: topic.id, who: 'Editor', text: 'notebefore' });
  await selectMemory(t, 'embed');
  await memory.rebuild();
  await selectMemory(t, 'fts-tree');
  const builtTreeAt = (await memory.status()).sync.rebuiltAt;
  assert.equal((await search(t, 'filebefore')).hits[0]?.where.heading, 'Initial');

  async function edit(marker: string, baseVersion: number) {
    const updated = t.messages.revise(card.id, { content: 'Answer ' + marker, parts: [] });
    assert.equal(updated.seq, card.seq);
    assert.equal(updated.id, card.id);
    writeFileSync(filename, `## ${marker}\nCurrent file ${marker}`);
    await memory.updateNote(note.id, { text: 'Note ' + marker, baseVersion });
  }
  t.messages.remove(discarded.id, owner.id);
  await edit('firstrevision', 1);
  await selectMemory(t, 'embed');
  const lexicalEmbed = await search(t, 'firstrevision');
  assert.deepEqual(lexicalEmbed.hits.map(({ kind }) => kind).sort(), ['file', 'message', 'note']);
  // A topic artifact path finds that file exactly, with or without a leading ./
  for (const path of ['artifacts/decision.md', './artifacts/decision.md', 'res:topic/' + topic.id + '/artifacts/decision.md']) {
    const byPath = await search(t, path);
    assert.equal(byPath.by, 'exact');
    assert.deepEqual(byPath.hits.map(({ kind, where }) => [kind, where.label?.split(' ')[0]]), [['file', 'artifacts/decision.md']]);
  }
  assert.equal((await search(t, discarded.id)).total, 0);
  await memory.rebuild();
  assert.deepEqual(await search(t, 'firstrevision'), lexicalEmbed);
  const previous = await memory.get(card.id);
  t.messages.remove(discardedWhileEmbed.id, owner.id);
  await edit('secondrevision', 2);
  await selectMemory(t, 'fts-tree');
  assert.equal((await memory.status()).sync.rebuiltAt, builtTreeAt);
  assert.equal((await search(t, 'firstrevision')).total, 0);
  assert.equal((await search(t, 'filebefore')).total, 0);
  assert.equal((await search(t, discarded.id)).total, 0);
  assert.equal((await search(t, discardedWhileEmbed.id)).total, 0);
  assert.notEqual((await memory.get(card.id))?.fingerprint, previous?.fingerprint);
  const graph = await search(t, 'secondrevision');
  assert.deepEqual(graph.hits.map(({ kind }) => kind).sort(), ['file', 'message', 'note']);
  const originals = await Promise.all(graph.hits.map(({ id }) => memory.get(id, { history: true })));
  assert.equal(graph.hits.find(({ kind }) => kind === 'file')?.where.heading, 'secondrevision');
  await memory.rebuild();
  assert.deepEqual(await search(t, 'secondrevision'), graph);
  assert.deepEqual(await Promise.all(graph.hits.map(({ id }) => memory.get(id, { history: true }))), originals);
  await t.close();
});

test('embed advertises available modes, ranks hybrid hits by RRF and keeps lexical, semantic and exact lookups distinct', { skip: process.platform === 'win32' }, async () => {
  const home = testDirectory('memory-model-');
  const dir = join(home, 'data', 'memory-embed');
  const bin = join(dir, 'venv', 'bin');
  mkdirSync(bin, { recursive: true });
  writePluginSettings(home, 'memory', { engine: 'embed' });
  writeFileSync(join(dir, 'installed.json'), JSON.stringify({ model: 'BAAI/bge-small-zh-v1.5' }));
  writeFileSync(join(bin, 'python'), `#!${process.execPath}
const readline = require('node:readline');
console.log(JSON.stringify({ ready: true, dim: 2 }));
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, texts } = JSON.parse(line);
  const vectors = texts.map((text) => text === 'signalword' || text.includes('close meaning') ? [1, 0] : [0.1, 1]);
  console.log(JSON.stringify({ id, vectors }));
});
`, { mode: 0o700 });
  const t = await testEmbedHost(home);
  const topic = t.topics.create({ title: 'Vector test' });
  const publish = (content: string) => t.messages.publish({ topicId: topic.id, from: owner, content });
  const meaning = publish('close meaning only');
  const lexical = publish('signalword by text');
  const both = publish('close meaning and signalword');
  publish('unrelated noise');
  const memory = t.host.runtime.get('memory');
  await memory.rebuild();
  const total = Object.values((await memory.status()).counts).reduce((sum, count) => sum + count, 0);
  const engine = (await t.host.runtime.serial('memory.engines', {})).find(({ id }) => id === 'embed');
  await until(() => engine!.status().rows!.some((row) => row.label === '已向量化' && Number(row.value) === total), 'fixture worker to index all documents');
  const status = () => json<MemoryStatus>(t, '/api/memory');
  assert.equal((await status()).engine?.rows?.find(({ label }) => label === '后端')?.value, 'fastembed ONNX');
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'installed.json'), 'utf8')), { model: BGE_MODEL });
  assert.deepEqual((await status()).modes.map(({ id }) => id), ['hybrid', 'semantic', 'lexical']);
  const seen = await search(t, 'signalword', { kinds: 'message', limit: '2' });
  assert.equal(seen.by, 'hybrid');
  assert.equal(seen.total, 3);
  assert.equal(seen.hits[0]?.id, both.id, 'a hit in both rankings comes first');
  const hybrid = await search(t, 'signalword', { kinds: 'message', mode: 'hybrid' });
  assert.deepEqual(new Set(hybrid.hits.map((hit) => hit.id)), new Set([meaning.id, lexical.id, both.id]));
  assert.ok(hybrid.hits.every(({ score }) => score! > 0 && score! <= 1));
  const similar = await search(t, 'signalword', { kinds: 'message', mode: 'semantic' });
  assert.equal(similar.by, 'semantic');
  assert.deepEqual(new Set(similar.hits.map((hit) => hit.id)), new Set([meaning.id, both.id]));
  const lexicalOnly = await search(t, 'signalword', { kinds: 'message', mode: 'lexical' });
  assert.equal(lexicalOnly.by, 'lexical');
  assert.deepEqual(new Set(lexicalOnly.hits.map((hit) => hit.id)), new Set([lexical.id, both.id]));
  for (const mode of ['hybrid', 'semantic', 'lexical']) {
    const exact = await search(t, lexical.id, { mode });
    assert.equal(exact.by, 'exact');
    assert.equal(exact.hits[0]?.id, lexical.id);
  }

  const modelRoute = '/api/memory/engines/embed/model';
  assert.equal((await status()).engine?.state, 'running');
  assert.equal((await request(t, modelRoute + '/stop', 'POST')).status, 200);
  assert.deepEqual((await status()).modes.map(({ id }) => id), ['lexical']);
  const badMode = await request(t, '/api/memory/search?q=signalword&mode=semantic');
  assert.equal(badMode.status, 400);
  assert.match(await badMode.text(), /semantic.*可用模式：lexical/);
  const words = await search(t, 'signalword', { kinds: 'message' });
  assert.equal(words.by, 'lexical');
  assert.equal(words.total, 2);
  assert.equal((await request(t, '/api/memory/model/start', 'POST')).status, 404);
  assert.equal((await request(t, modelRoute + '/start', 'POST')).status, 200);
  assert.ok(existsSync(join(dir, 'installed.json')));
  await t.close();
});

test('embed previews the host, changes models while disabled and installs the selected model', { skip: process.platform === 'win32' }, async (test) => {
  const home = testDirectory('memory-configure-');
  const dir = join(home, 'data', 'memory-embed');
  const bin = join(home, 'test-bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'uv'), `#!${process.execPath}
const fs = require('node:fs');
const { join } = require('node:path');
const bin = require('node:path').dirname(process.argv[1]);
const args = process.argv.slice(2);
fs.appendFileSync('uv-args.jsonl', JSON.stringify(args) + '\\n');
if (args[0] === 'venv') {
  const target = join(args.at(-1), 'bin');
  fs.mkdirSync(target, { recursive: true });
  fs.copyFileSync(join(bin, 'python-fixture'), join(target, 'python'));
}
`, { mode: 0o700 });
  // Exercise the actual installer with a local process double. Hold its download open to check the busy state.
  writeFileSync(join(bin, 'python-fixture'), `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync('worker-runs.jsonl', JSON.stringify({
  executable: process.argv[1], args: process.argv.slice(2), home: process.env.HF_HOME, cache: process.env.HF_HUB_CACHE,
}) + '\\n');
if (process.argv.includes('--download')) {
  fs.writeFileSync('downloading', process.argv[process.argv.indexOf('--model') + 1]);
  setInterval(() => { if (fs.existsSync('finish-download')) process.exit(0); }, 10);
} else {
  console.log(JSON.stringify({ ready: true, dim: 2 }));
  require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
    const { id, texts } = JSON.parse(line);
    fs.appendFileSync('model-input.jsonl', JSON.stringify(texts) + '\\n');
    console.log(JSON.stringify({ id, vectors: texts.map(() => [1, 0]) }));
  });
}
`, { mode: 0o700 });
  const path = process.env.PATH!;
  process.env.PATH = bin + ':' + path;
  test.after(() => { process.env.PATH = path; });
  const t = await testEmbedHost(home);
  await selectMemory(t, 'embed');
  const api = '/api/memory/engines/embed';
  const status = () => json<MemoryStatus>(t, '/api/memory');
  const before = await status();
  assert.deepEqual(before.modes.map(({ id }) => id), ['lexical']);
  assert.equal(before.panel, 'embed.memory');
  assert.equal(before.engine?.state, 'missing');
  assert.ok(!Object.hasOwn(before.engine!, 'configure'));
  type Candidate = { id: string; sizeGB: number; dimensions: number; contextTokens: number; current: boolean; recommended: boolean };
  type Preview = { model: string; installed: boolean; models: Candidate[]; environment: { os: string; arch: string; memoryGB: number; diskGB: number; uv: boolean; python3: boolean }; customHint: string };
  const preview = await json<Preview>(t, api + '/preview');
  const apple = preview.environment.os === 'darwin' && preview.environment.arch === 'arm64';
  assert.equal(preview.environment.os, process.platform);
  assert.equal(preview.environment.uv, true);
  assert.ok(preview.environment.arch && preview.environment.memoryGB > 0 && preview.environment.diskGB >= 0);
  assert.equal(typeof preview.environment.python3, 'boolean');
  assert.equal(preview.models.length, 5);
  assert.ok(preview.models.every((option) => option.sizeGB > 0 && option.dimensions > 0 && option.contextTokens > 0));
  assert.equal(preview.models.find((option) => option.current)?.id, preview.model);
  assert.equal(preview.model, apple ? MLX_DEFAULT_MODEL : BGE_MODEL);
  if (apple) assert.equal(preview.models.find(({ recommended }) => recommended)?.id, MLX_DEFAULT_MODEL);
  assert.equal(preview.installed, false);
  assert.match(preview.customHint, /fastembed 0\.9\.1/);

  const next = 'intfloat/multilingual-e5-large';
  const configure = (body: object) => request(t, api + '/configure', 'POST', body);
  const i18n = t.host.runtime.get('i18n');
  const errorOf = async (res: Response, status: number, key: string, expected: string) => {
    assert.equal(res.status, status);
    const error = await res.json() as { error: string; i18n: { key: string } };
    assert.equal(error.i18n.key, 'memoryEmbed.' + key);
    assert.equal(error.error, expected);
  };
  for (const lang of ['zh', 'en'] as const) {
    i18n.setLang(lang);
    await errorOf(await configure({ model: '   ' }), 400, 'modelFormat',
      lang === 'zh' ? '模型 ID 请使用组织名/模型名' : 'Model ID must use org/model format');
  }
  i18n.setLang('zh');
  assert.deepEqual(await json(t, api + '/configure', 'POST', { model: next }), { model: next });
  assert.equal(readPluginSettings(home, 'memory-embed').model, next);
  assert.equal(existsSync(join(dir, 'downloading')), false);
  assert.equal((await configure({ model: next, install: true })).status, 200);
  await until(() => existsSync(join(dir, 'downloading')), 'the installer to start the selected model download');
  assert.equal(readFileSync(join(dir, 'downloading'), 'utf8'), next);
  assert.equal((await status()).engine?.state, 'installing');
  for (const lang of ['zh', 'en'] as const) {
    i18n.setLang(lang);
    await errorOf(await configure({ model: preview.model }), 409, 'stopFirst',
      lang === 'zh' ? '请在模型停用后设置' : 'Stop the model before changing this setting');
    await errorOf(await request(t, api + '/model/uninstall', 'POST'), 409, 'installing',
      lang === 'zh' ? '正在安装，等它结束再卸载' : 'Wait for installation to finish before uninstalling the model');
  }
  i18n.setLang('zh');
  writeFileSync(join(dir, 'finish-download'), '');
  const engine = (await t.host.runtime.serial('memory.engines', {})).find(({ id }) => id === 'embed');
  await until(() => engine!.modes()[0]?.id === 'hybrid', 'memory.autoStart to start the installed model');
  const after = await json<Preview>(t, api + '/preview');
  assert.equal(after.installed, true);
  assert.equal(after.model, next);
  assert.equal(after.models.find((option) => option.current)?.id, apple ? undefined : next);
  const topic = t.topics.create({ title: 'Model options' });
  t.messages.publish({ topicId: topic.id, from: owner, content: 'sample passage' });
  const inputFile = join(dir, 'model-input.jsonl');
  await until(() => existsSync(inputFile) && readFileSync(inputFile, 'utf8').includes('passage: sample passage'), 'E5 to index a prefixed passage');
  assert.equal((await search(t, 'sample query', { mode: 'semantic' })).by, 'semantic');
  assert.match(readFileSync(inputFile, 'utf8'), /query: sample query/);
  assert.equal((await configure({ model: preview.model })).status, 409);
  assert.equal((await request(t, api + '/model/stop', 'POST')).status, 200);
  assert.equal((await configure({ model: preview.model })).status, 200);
  assert.deepEqual((await status()).modes.map(({ id }) => id), ['lexical']);
  assert.equal(readPluginSettings(home, 'memory-embed').model, preview.model);

  const marker = join(dir, 'installed.json');
  assert.deepEqual(JSON.parse(readFileSync(marker, 'utf8')), { model: next, backend: 'fastembed', runtime: ['fastembed==0.9.1', 'socksio==1.0.0'] });
  const commands = () => readFileSync(join(dir, 'uv-args.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[]);
  const fastenv = join(dir, 'venv');
  const fastPython = join(fastenv, 'bin', 'python');
  assert.deepEqual(commands(), [
    ['venv', '--python', '3.12', fastenv],
    ['pip', 'install', '--python', fastPython, 'fastembed==0.9.1', 'socksio==1.0.0'],
  ]);
  type WorkerRun = { executable: string; args: string[]; home?: string; cache?: string };
  const workerRuns = () => readFileSync(join(dir, 'worker-runs.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as WorkerRun);
  assert.ok(workerRuns().every(({ executable, args }) => executable === fastPython && args[args.indexOf('--backend') + 1] === 'fastembed'));

  if (apple) {
    unlinkSync(join(dir, 'finish-download'));
    unlinkSync(join(dir, 'downloading'));
    assert.equal((await configure({ model: MLX_DEFAULT_MODEL, install: true })).status, 200);
    await until(() => existsSync(join(dir, 'downloading')), 'MLX to start downloading');
    assert.equal(readFileSync(join(dir, 'downloading'), 'utf8'), MLX_DEFAULT_MODEL);
    writeFileSync(join(dir, 'finish-download'), '');
    await until(() => engine!.modes()[0]?.id === 'hybrid', 'the MLX model to start');
    const mlxenv = join(dir, 'venv-mlx');
    const mlxPython = join(mlxenv, 'bin', 'python');
    const mlxDeps = ['mlx', 'mlx-embeddings==0.0.5', 'transformers<5', 'huggingface-hub[hf_xet]<1.0', 'socksio==1.0.0'];
    assert.deepEqual(commands().slice(2), [
      ['venv', '--python', 'cpython-3.12-macos-aarch64-none', mlxenv],
      ['pip', 'install', '--python', mlxPython, ...mlxDeps],
    ]);
    assert.deepEqual(JSON.parse(readFileSync(marker, 'utf8')), { backend: 'mlx', model: MLX_DEFAULT_MODEL, runtime: mlxDeps });
    assert.equal((await status()).engine?.rows?.find(({ label }) => label === '后端')?.value, 'MLX GPU');
    const mlxRuns = workerRuns().filter(({ executable }) => executable === mlxPython);
    assert.equal(mlxRuns.length, 2);
    assert.equal(mlxRuns[0]?.args.at(-1), '--download');
    assert.ok(mlxRuns.every(({ args, home, cache }) => args[args.indexOf('--backend') + 1] === 'mlx' && home === join(dir, 'models') && cache === home));
    assert.equal((await search(t, 'sample query', { mode: 'semantic' })).by, 'semantic');
    assert.match(readFileSync(inputFile, 'utf8'), /Instruct:.*Query: sample query/);
    assert.ok(existsSync(fastPython) && existsSync(mlxPython));
  } else {
    const unsupported = await configure({ model: MLX_DEFAULT_MODEL, install: true });
    assert.equal(unsupported.status, 400);
    assert.match(await unsupported.text(), /MLX 模型需要 Apple Silicon/);
  }
  mkdirSync(join(dir, 'models'));
  assert.equal((await request(t, api + '/model/uninstall', 'POST')).status, 200);
  for (const file of [fastenv, join(dir, 'venv-mlx'), join(dir, 'models'), marker]) assert.equal(existsSync(file), false, file);
  await t.close();
});

test('embed withdraws routes, stops its worker, guards stale calls and preserves data across engine switches', { skip: process.platform === 'win32' }, async () => {
  const home = testDirectory('memory-switch-worker-');
  const dir = join(home, 'data', 'memory-embed');
  const bin = join(dir, 'venv', 'bin');
  mkdirSync(bin, { recursive: true });
  writePluginSettings(home, 'memory', { engine: 'embed' });
  writeFileSync(join(dir, 'installed.json'), JSON.stringify({ model: BGE_MODEL }));
  writeFileSync(join(bin, 'python'), `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
fs.appendFileSync('worker-pids.jsonl', JSON.stringify(process.pid) + '\\n');
console.log(JSON.stringify({ ready: true, dim: 2 }));
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, texts } = JSON.parse(line);
  const respond = () => {
    const vectors = texts.map((text) => text === 'signalword' || text.includes('close meaning') ? [1, 0] : [0.1, 1]);
    console.log(JSON.stringify({ id, vectors }));
  };
  if (fs.existsSync('hold-embed')) {
    fs.writeFileSync('embed-waiting', String(id));
    const timer = setInterval(() => {
      if (!fs.existsSync('hold-embed')) {
        clearInterval(timer);
        respond();
      }
    }, 10);
  } else {
    respond();
  }
});
`, { mode: 0o700 });
  const t = await testEmbedHost(home);
  const topic = t.topics.create({ title: 'Switch worker safety' });
  const meaning = t.messages.publish({ topicId: topic.id, from: owner, content: 'close meaning preserved' });
  t.messages.publish({ topicId: topic.id, from: owner, content: 'baseline lexical entry' });
  const memory = t.host.runtime.get('memory');
  await memory.rebuild();
  const total = Object.values((await memory.status()).counts).reduce((sum, count) => sum + count, 0);
  const engine = (await t.host.runtime.serial('memory.engines', {})).find(({ id }) => id === 'embed');
  await until(() => engine!.status().rows!.some((row) => row.label === '已向量化' && Number(row.value) === total), 'worker to vectorize initial corpus');
  const pids = () => readFileSync(join(dir, 'worker-pids.jsonl'), 'utf8').trim().split('\n').map(Number);
  assert.equal(pids().length, 1);
  const firstPid = pids()[0]!;
  assert.equal(alive(firstPid), true);

  // Hold a semantic search inside the serial queue so a switch and a stale embed op queue behind it.
  writeFileSync(join(dir, 'hold-embed'), '');
  const slowSearch = request(t, '/api/memory/search?q=signalword&mode=semantic');
  await until(() => existsSync(join(dir, 'embed-waiting')), 'semantic search to enter the worker');
  const switching = selectMemory(t, 'fts-tree');
  await delay(40);
  const stale = request(t, '/api/memory/engines/embed/model/start', 'POST');
  await delay(40);
  unlinkSync(join(dir, 'hold-embed'));
  const [searchRes, , staleRes] = await Promise.all([slowSearch, switching, stale]);
  assert.equal(searchRes.status, 200);
  assert.equal(staleRes.status, 409);

  // After switching away, exclusive operations are gone and the worker is stopped.
  assert.equal(alive(firstPid), false);
  assert.deepEqual(pids(), [firstPid]);
  assert.deepEqual((await operationIds(t)).filter((id) => id.startsWith('memory_embed.')), []);
  assert.equal((await request(t, '/api/memory/engines/embed/preview')).status, 404);
  assert.equal((await request(t, '/api/memory/engines/embed/configure', 'POST', { model: BGE_MODEL })).status, 404);
  assert.equal((await request(t, '/api/memory/engines/embed/model/start', 'POST')).status, 404);

  const indexPath = join(home, 'plugins', 'memory', 'engines', 'embed', 'index.db');
  const snapshot = () => {
    const reader = new DatabaseSync(indexPath, { readOnly: true });
    try {
      return reader.prepare('SELECT count(*) AS docs, count(vector) AS vectors FROM items').get() as { docs: number; vectors: number };
    } finally {
      reader.close();
    }
  };
  const beforeInactive = snapshot();
  assert.equal(beforeInactive.vectors, total);

  // Edits while fts-tree is active must not wake embed or mutate its saved index.
  const added = t.messages.publish({ topicId: topic.id, from: owner, content: 'close meaning while inactive' });
  assert.equal((await search(t, 'inactive')).hits[0]?.id, added.id);
  await delay(100);
  assert.deepEqual(pids(), [firstPid]);
  assert.deepEqual(snapshot(), beforeInactive);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'installed.json'), 'utf8')), { model: BGE_MODEL });

  // Switching back restores operations, restarts the worker, reconciles edits and reuses preserved data.
  await selectMemory(t, 'embed');
  assert.equal((await request(t, '/api/memory/engines/embed/preview')).status, 200);
  assert.deepEqual((await operationIds(t)).filter((id) => id.startsWith('memory_embed.')).sort(), [
    'memory_embed.configure', 'memory_embed.model', 'memory_embed.preview',
  ]);
  await until(() => engine!.modes()[0]?.id === 'hybrid' && engine!.status().rows!.some((row) => row.label === '已向量化' && Number(row.value) === total + 1),
    're-activated worker to reconcile and vectorize new message');
  assert.equal(pids().length, 2);
  const semantic = await search(t, 'signalword', { kinds: 'message', mode: 'semantic' });
  assert.equal(semantic.by, 'semantic');
  assert.deepEqual(new Set(semantic.hits.map((hit) => hit.id)), new Set([meaning.id, added.id]));
  await t.close();
});

test('embed aborts an in-flight installation when switched away, preserves prior installation and installs cleanly after switching back', { skip: process.platform === 'win32' }, async (test) => {
  const home = testDirectory('memory-switch-install-');
  const dir = join(home, 'data', 'memory-embed');
  const venvBin = join(dir, 'venv', 'bin');
  const bin = join(home, 'test-bin');
  mkdirSync(join(dir, 'models'), { recursive: true });
  mkdirSync(venvBin, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(dir, 'installed.json'), JSON.stringify({ model: BGE_MODEL }));
  writeFileSync(join(dir, 'models', 'preserved.bin'), 'keep-me');
  writeFileSync(join(bin, 'uv'), `#!${process.execPath}
const fs = require('node:fs');
const { join } = require('node:path');
const bin = require('node:path').dirname(process.argv[1]);
const args = process.argv.slice(2);
if (args[0] === 'venv') {
  const target = join(args.at(-1), 'bin');
  fs.mkdirSync(target, { recursive: true });
  fs.copyFileSync(join(bin, 'python-fixture'), join(target, 'python'));
}
`, { mode: 0o700 });
  writeFileSync(join(bin, 'python-fixture'), `#!${process.execPath}
const fs = require('node:fs');
const downloading = process.argv.includes('--download');
fs.appendFileSync('runs.jsonl', JSON.stringify({ downloading, pid: process.pid, model: process.argv[process.argv.indexOf('--model') + 1] }) + '\\n');
if (downloading) {
  fs.writeFileSync('installer.pid', String(process.pid));
  fs.writeFileSync('downloading', process.argv[process.argv.indexOf('--model') + 1]);
  setInterval(() => { if (fs.existsSync('finish-download')) process.exit(0); }, 10);
} else {
  console.log(JSON.stringify({ ready: true, dim: 2 }));
  require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
    const { id, texts } = JSON.parse(line);
    console.log(JSON.stringify({ id, vectors: texts.map(() => [1, 0]) }));
  });
}
`, { mode: 0o700 });
  copyFileSync(join(bin, 'python-fixture'), join(venvBin, 'python'));
  const prevPath = process.env.PATH!;
  process.env.PATH = bin + ':' + prevPath;
  test.after(() => { process.env.PATH = prevPath; });

  const t = await testEmbedHost(home);
  const api = '/api/memory/engines/embed';
  const status = () => json<MemoryStatus>(t, '/api/memory');
  const engine = (await t.host.runtime.serial('memory.engines', {})).find(({ id }) => id === 'embed');
  await selectMemory(t, 'embed');
  await until(() => engine!.modes()[0]?.id === 'hybrid', 'prior installed model to auto-start');
  assert.equal((await request(t, api + '/model/stop', 'POST')).status, 200);
  assert.equal((await status()).engine?.state, 'stopped');
  type RunRecord = { downloading: boolean; pid: number; model: string };
  const runs = () => readFileSync(join(dir, 'runs.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as RunRecord);
  const runsBeforeInstall = runs().length;

  const next = 'intfloat/multilingual-e5-large';
  assert.equal((await request(t, api + '/configure', 'POST', { model: next, install: true })).status, 200);
  await until(() => existsSync(join(dir, 'downloading')), 'in-flight installation to reach download');
  const installerPid = Number(readFileSync(join(dir, 'installer.pid'), 'utf8'));
  assert.equal(alive(installerPid), true);
  assert.equal((await status()).engine?.state, 'installing');

  // Switching away must abort the installer without overwriting prior installed files or emitting install notices.
  await selectMemory(t, 'fts-tree');
  assert.equal(alive(installerPid), false);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'installed.json'), 'utf8')), { model: BGE_MODEL });
  assert.equal(readFileSync(join(dir, 'models', 'preserved.bin'), 'utf8'), 'keep-me');
  assert.equal(t.host.runtime.get('notices').list().some((n) => n.key === 'memory.install'), false);
  assert.ok(runs().slice(runsBeforeInstall).every((r) => r.downloading));
  assert.equal((await request(t, api + '/preview')).status, 404);

  // Switching back shows a clean non-busy state, still recognizes the prior model, and allows a fresh install.
  await selectMemory(t, 'embed');
  const resumed = await status();
  assert.equal(resumed.engine?.state, 'missing');
  assert.equal(resumed.engine?.error, '');
  assert.equal((await request(t, api + '/configure', 'POST', { model: BGE_MODEL })).status, 200);
  assert.equal((await status()).engine?.state, 'stopped');

  unlinkSync(join(dir, 'downloading'));
  assert.equal((await request(t, api + '/configure', 'POST', { model: next, install: true })).status, 200);
  await until(() => existsSync(join(dir, 'downloading')), 'second installation to start after switching back');
  writeFileSync(join(dir, 'finish-download'), '');
  await until(() => (JSON.parse(readFileSync(join(dir, 'installed.json'), 'utf8')) as { model: string }).model === next, 'fresh install to finish');
  assert.equal(t.host.runtime.get('notices').list().some((n) => n.key === 'memory.install'), true);
  await until(() => engine!.modes()[0]?.id === 'hybrid', 'installed model to auto-start cleanly');
  await t.close();
});

test('the active panel previews the environment, submits the selected model and drops a late preview', async () => {
  const { default: mount } = await import(new URL('../console/view.mjs', import.meta.url).href);
  const controller = new AbortController();
  const api = '/api/memory/engines/embed';
  const requests: unknown[] = [];
  type Picker = { environment: string; selected: string; items: { sub: string }[]; install(model: string): Promise<void> };
  const pickers: Picker[] = [];
  const panel = mount({
    signal: controller.signal, shown: () => true, lang: () => 'en', fail: assert.fail,
    t: (key: string, ...args: unknown[]) => [key, ...args].join(' '),
    config: { modelInstallDialog: (_dialog: unknown, picker: Picker) => pickers.push(picker) },
    async request(method: string, path: string, body?: unknown) {
      requests.push([method, path, body]);
      if (method === 'GET') return {
        environment: { os: 'linux', arch: 'x64', memoryGB: 16, diskGB: 20, uv: true, python3: true },
        models: [{ id: 'test/model', current: true, sizeGB: 0.2, dimensions: 384, contextTokens: 512, memoryGB: 2, diskGB: 1 }],
        customHint: 'Custom help',
      };
    },
  });
  panel.models.controls({ engine: { state: 'missing' }, busy: false });
  await panel.actions.toggle();
  assert.equal(pickers[0]?.environment, 'Linux · x64 · envRam 16 · envDisk 20 · uv, python3');
  assert.equal(pickers[0]?.selected, 'test/model');
  assert.match(pickers[0]!.items[0]!.sub, /modelSpec 0.2 384 512 · modelReq 2 1/);
  assert.equal(pickers[0]?.items[1]?.sub, 'Custom help');
  await pickers[0]!.install('custom/model');
  assert.deepEqual(requests, [['GET', api + '/preview', undefined], ['POST', api + '/configure', { model: 'custom/model', install: true }]]);
  const late = panel.actions.configure();
  controller.abort();
  await late;
  assert.equal(pickers.length, 1);
});
