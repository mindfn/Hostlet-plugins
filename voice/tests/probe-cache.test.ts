import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalModels } from '../src/local-models.ts';
import { VoiceManagement } from '../src/management.ts';
import { NativeSpeech } from '../src/native.ts';
import type { Exec } from '../src/providers.ts';
import voicePlugin from '../index.ts';

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function makeStubExec(handlers: {
  locales?: (signal?: AbortSignal) => Promise<string> | string;
  voices?: (signal?: AbortSignal) => Promise<string> | string;
}) {
  const counts = { locales: 0, voices: 0, swiftc: 0 };
  const exec: Exec = async (file, args, opts) => {
    if (file === '/usr/bin/swiftc') {
      counts.swiftc++;
      const out = args[args.indexOf('-o') + 1];
      if (out) writeFileSync(out, '');
      return { stdout: '', stderr: '' };
    }
    if (args[0] === 'locales') {
      counts.locales++;
      return { stdout: await handlers.locales?.(opts?.signal) ?? 'zh_CN\nen_US\n', stderr: '' };
    }
    if (file === '/usr/bin/say' && args[0] === '-v') {
      counts.voices++;
      return { stdout: await handlers.voices?.(opts?.signal) ?? 'Tingting zh_CN # 你好\nMeijia zh_TW # 你好\n', stderr: '' };
    }
    if (file === 'powershell.exe' && args.at(-1) === 'voices') {
      counts.voices++;
      return { stdout: await handlers.voices?.(opts?.signal) ?? '[{"id":"Huihui","locale":"zh-CN"}]', stderr: '' };
    }
    throw new Error(`unexpected exec: ${file} ${args.join(' ')}`);
  };
  return { exec, counts };
}

function makeConfig(initial: Record<string, unknown> = {}) {
  const store: Record<string, unknown> = { ...initial };
  return {
    store,
    api: {
      get: (k: string) => store[k],
      all: () => ({ ...store }),
      set(k: string, v: unknown) { if (v === null) delete store[k]; else store[k] = v; },
      declare: () => () => {},
      applyOperation: async () => ({ saved: true as const, scope: 'plugin:voice' }),
    } as any,
  };
}

function installFakeModel(modelsRoot: string, id: string, repo: string, platform: NodeJS.Platform = process.platform) {
  const dir = join(modelsRoot, id);
  const pyDir = join(dir, 'venv', platform === 'win32' ? 'Scripts' : 'bin');
  mkdirSync(pyDir, { recursive: true });
  writeFileSync(join(pyDir, platform === 'win32' ? 'python.exe' : 'python'), '');
  mkdirSync(join(dir, repo.split('/')[1]!), { recursive: true });
  writeFileSync(join(dir, 'ready'), repo + '\n');
}

test('NativeSpeech: cold coalescing, warm hits, non-blocking expiry refresh, deterministic sort & change push', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'voice-native-cache-'));
  let localeOrder = 'zh_CN en_US';
  let voiceLines = 'Tingting zh_CN # 你好\n';
  let gate: PromiseWithResolvers<void> | undefined = Promise.withResolvers<void>();
  let changes = 0;
  const { exec, counts } = makeStubExec({
    async locales() { await gate?.promise; return localeOrder; },
    async voices() { await gate?.promise; return voiceLines; },
  });
  const native = new NativeSpeech(dir, {
    exec,
    ttlMs: 30,
    backoff: { initialMs: 40, maxMs: 160 },
    onChanged: () => { changes++; },
    platform: 'darwin',
    osRelease: '26.0.0',
  });
  try {
    // 5 concurrent cold calls coalesce into 1 probe each.
    const coldLocales = Promise.all(Array.from({ length: 5 }, () => native.appleLocales()));
    const coldVoices = Promise.all(Array.from({ length: 5 }, () => native.systemVoices()));
    await sleep(10);
    assert.equal(counts.locales, 1);
    assert.equal(counts.voices, 1);
    gate.resolve();
    gate = undefined;
    const [localesList, voicesList] = await Promise.all([coldLocales, coldVoices]);
    for (const item of localesList) assert.deepEqual(item, ['en_US', 'zh_CN']);
    for (const item of voicesList) assert.deepEqual(item, [{ id: 'Tingting', locale: 'zh_CN' }]);
    assert.equal(changes, 0, 'initial cold settlement does not emit spurious change');

    // Warm reads within TTL do not invoke exec.
    assert.deepEqual(await native.appleLocales(), ['en_US', 'zh_CN']);
    assert.deepEqual(await native.systemVoices(), [{ id: 'Tingting', locale: 'zh_CN' }]);
    assert.equal(counts.locales, 1);
    assert.equal(counts.voices, 1);

    // After TTL expires, non-fresh read returns cached value immediately while refreshing in background.
    // Reversed locale order must not fire onChanged.
    await sleep(40);
    localeOrder = 'en_US zh_CN';
    gate = Promise.withResolvers<void>();
    const immediateLocales = await native.appleLocales();
    assert.deepEqual(immediateLocales, ['en_US', 'zh_CN']);
    assert.equal(counts.locales, 2, 'background refresh started');
    gate.resolve();
    gate = undefined;
    await sleep(15);
    assert.equal(changes, 0, 'reordered identical locales do not trigger push');

    // After TTL expires again and an actual new voice appears, background refresh emits onChanged once.
    await sleep(40);
    voiceLines = 'Tingting zh_CN # 你好\nMeijia zh_TW # 你好\n';
    gate = Promise.withResolvers<void>();
    const staleVoices = await native.systemVoices();
    assert.deepEqual(staleVoices, [{ id: 'Tingting', locale: 'zh_CN' }]);
    gate.resolve();
    gate = undefined;
    await sleep(15);
    assert.equal(changes, 1);
    assert.deepEqual(await native.systemVoices(), [
      { id: 'Meijia', locale: 'zh_TW' },
      { id: 'Tingting', locale: 'zh_CN' },
    ]);
  } finally {
    native.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('NativeSpeech regression #1: fresh refresh during backoff keeps last-known-good on repeated failure and coalesces', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'voice-native-backoff-'));
  let failVoices = false;
  let voiceLines = 'Tingting zh_CN # 你好\n';
  let gate: PromiseWithResolvers<void> | undefined;
  let changes = 0;
  const { exec, counts } = makeStubExec({
    async voices() {
      await gate?.promise;
      if (failVoices) throw new Error('say timed out');
      return voiceLines;
    },
  });
  const native = new NativeSpeech(dir, {
    exec,
    ttlMs: 25,
    backoff: { initialMs: 80, maxMs: 320 },
    onChanged: () => { changes++; },
    platform: 'darwin',
    osRelease: '26.0.0',
  });
  try {
    // 1. Seed warm last-known-good value.
    assert.deepEqual(await native.systemVoices(), [{ id: 'Tingting', locale: 'zh_CN' }]);
    assert.equal(counts.voices, 1);

    // 2. Expire TTL and let background refresh fail into backoff.
    await sleep(35);
    failVoices = true;
    assert.deepEqual(await native.systemVoices(), [{ id: 'Tingting', locale: 'zh_CN' }]);
    await sleep(15);
    assert.equal(counts.voices, 2);

    // 3. Inside backoff, non-fresh read returns last-known-good with zero new probes.
    assert.deepEqual(await native.systemVoices(), [{ id: 'Tingting', locale: 'zh_CN' }]);
    assert.equal(counts.voices, 2);

    // 4. Two concurrent fresh reads during backoff invalidate backoff once, coalesce into 1 probe,
    //    and when that probe ALSO fails, both return last-known-good and subsequent reads still keep it.
    gate = Promise.withResolvers<void>();
    const freshPair = Promise.all([native.systemVoices({ fresh: true }), native.systemVoices({ fresh: true })]);
    await sleep(10);
    assert.equal(counts.voices, 3, 'two concurrent fresh calls coalesce onto one probe');
    gate.resolve();
    gate = undefined;
    const [f1, f2] = await freshPair;
    assert.deepEqual(f1, [{ id: 'Tingting', locale: 'zh_CN' }]);
    assert.deepEqual(f2, [{ id: 'Tingting', locale: 'zh_CN' }]);

    // Subsequent non-fresh read inside new backoff still preserves last-known-good and does not probe.
    assert.deepEqual(await native.systemVoices(), [{ id: 'Tingting', locale: 'zh_CN' }]);
    assert.equal(counts.voices, 3);
    assert.equal(changes, 0);

    // 5. Explicit fresh refresh succeeds later with an updated list -> updates last and pushes change.
    failVoices = false;
    voiceLines = 'Tingting zh_CN # 你好\nMeijia zh_TW # 你好\n';
    const recovered = await native.systemVoices({ fresh: true });
    assert.equal(counts.voices, 4);
    assert.deepEqual(recovered, [
      { id: 'Meijia', locale: 'zh_TW' },
      { id: 'Tingting', locale: 'zh_CN' },
    ]);
    assert.equal(changes, 1);
  } finally {
    native.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('NativeSpeech: cold failure applies exponential backoff and pushes change upon recovery', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'voice-native-cold-fail-'));
  let fail = true;
  let changes = 0;
  const { exec, counts } = makeStubExec({
    voices() {
      if (fail) throw new Error('say unavailable');
      return 'Tingting zh_CN # 你好\n';
    },
  });
  const native = new NativeSpeech(dir, {
    exec,
    ttlMs: 25,
    backoff: { initialMs: 40, maxMs: 200 },
    onChanged: () => { changes++; },
    platform: 'darwin',
    osRelease: '26.0.0',
  });
  try {
    // 1st failure -> backoff 40ms.
    assert.deepEqual(await native.systemVoices(), []);
    assert.equal(counts.voices, 1);
    assert.deepEqual(await native.systemVoices(), []);
    assert.equal(counts.voices, 1, 'no retry during initial backoff');

    // After 40ms, 2nd failure -> backoff doubles to 80ms.
    await sleep(50);
    assert.deepEqual(await native.systemVoices(), []);
    assert.equal(counts.voices, 2);

    // At +50ms (< 80ms), still in doubled backoff.
    await sleep(50);
    assert.deepEqual(await native.systemVoices(), []);
    assert.equal(counts.voices, 2, 'backoff doubled to 80ms');

    // After 80ms elapsed, probe recovers and triggers onChanged.
    await sleep(45);
    fail = false;
    assert.deepEqual(await native.systemVoices(), [{ id: 'Tingting', locale: 'zh_CN' }]);
    assert.equal(counts.voices, 3);
    assert.equal(changes, 1);
  } finally {
    native.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('NativeSpeech: close() aborts in-flight probe and suppresses late onChanged', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'voice-native-close-'));
  let aborted = false;
  let changes = 0;
  const gate = Promise.withResolvers<void>();
  const { exec } = makeStubExec({
    voices(signal) {
      return new Promise<string>((resolve, reject) => {
        signal?.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('aborted'));
        }, { once: true });
        void gate.promise.then(() => resolve('Tingting zh_CN # 你好\n'));
      });
    },
  });
  const native = new NativeSpeech(dir, {
    exec,
    onChanged: () => { changes++; },
    platform: 'darwin',
    osRelease: '26.0.0',
  });
  try {
    const pending = native.systemVoices();
    await sleep(10);
    native.close();
    assert.equal(aborted, true);
    assert.deepEqual(await pending, []);
    gate.resolve();
    await sleep(10);
    assert.equal(changes, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('LocalModels regression #3: refreshDevice reassigns nativeMlx after uv install and serializes post-whisper CUDA probe', async () => {
  const root1 = mkdtempSync(join(tmpdir(), 'voice-local-mlx-'));
  const root2 = mkdtempSync(join(tmpdir(), 'voice-local-cuda-'));
  let hasUv = false;
  const mac = new LocalModels(root1, () => {}, {
    platform: 'darwin',
    arch: 'arm64',
    onPath: async (cmd) => cmd === 'uv' && hasUv,
    probePython: async () => 'x86_64',
  });
  const firstProbeGate = Promise.withResolvers<void>();
  const probedRuntimes: string[] = [];
  const linux = new LocalModels(root2, () => {}, {
    platform: 'linux',
    arch: 'x64',
    onPath: async () => false,
    probePython: async (exe) => {
      probedRuntimes.push(exe);
      if (probedRuntimes.length === 1) {
        await firstProbeGate.promise;
        return '0';
      }
      return exe.includes('whisper-base') ? '1' : '0';
    },
  });
  try {
    // 3a: nativeMlx starts false (no uv + Rosetta python), recovers to true once uv is installed.
    await mac.deviceReady;
    assert.equal(mac.describe().some(m => m.id === 'qwen-asr-8bit'), false);
    hasUv = true;
    await mac.refreshDevice();
    assert.equal(mac.describe().some(m => m.id === 'qwen-asr-8bit'), true);

    // 3b: refreshDevice() called while initial detectDevice() is still in-flight does NOT coalesce
    //     into the stale probe; it runs serially afterwards and sees the newly ready whisper runtime.
    await sleep(10);
    assert.deepEqual(probedRuntimes, ['python3']);
    installFakeModel(root2, 'whisper-base', 'Systran/faster-whisper-base', 'linux');
    const refreshed = linux.refreshDevice();
    firstProbeGate.resolve();
    await refreshed;
    assert.equal(probedRuntimes.length, 2);
    assert.match(probedRuntimes[1]!, /whisper-base\/venv\/bin\/python$/);
    const rec = await linux.recommendations();
    assert.equal(rec.has('whisper-turbo'), true);
  } finally {
    await Promise.all([mac.close(), linux.close()]);
    rmSync(root1, { recursive: true, force: true });
    rmSync(root2, { recursive: true, force: true });
  }
});

test('VoiceManagement: state/resolve skip deviceReady, reflect config/model changes immediately, and snapshot(fresh) probes once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'voice-mgmt-'));
  const modelsDir = join(dir, 'models');
  const nativeDir = join(dir, 'native');
  const deviceGate = Promise.withResolvers<void>();
  const local = new LocalModels(modelsDir, () => {}, {
    platform: 'linux',
    arch: 'x64',
    onPath: async () => false,
    probePython: async (_exe, _code, signal) => new Promise<string>(resolve => {
      signal.addEventListener('abort', () => resolve(''), { once: true });
      void deviceGate.promise.then(() => resolve('0'));
    }),
  });
  let localesStdout = 'zh_CN\nen_US\n';
  let voicesStdout = 'Tingting zh_CN # 你好\n';
  const { exec, counts } = makeStubExec({
    locales: () => localesStdout,
    voices: () => voicesStdout,
  });
  const native = new NativeSpeech(nativeDir, { exec, platform: 'darwin', osRelease: '26.0.0' });
  const cfg = makeConfig({ language: 'zh', autoRead: false });
  const members = { list: () => [], get: () => undefined } as any;
  const manager = new VoiceManagement(cfg.api, members, local, native, async () => []);
  try {
    // resolve() & state() must NOT block on pending deviceReady.
    const state1 = await manager.state();
    assert.deepEqual(state1, { asr: true, tts: true, autoRead: false });
    assert.equal(counts.locales, 1);
    assert.equal(counts.voices, 1);

    // Unblock deviceReady before exercising options()-based config mutations and snapshot().
    deviceGate.resolve();

    // Config changes take effect immediately with zero re-probing.
    await manager.select('asr', 'auto', { language: 'ja' });
    assert.deepEqual(await manager.state(), { asr: false, tts: true, autoRead: false });
    await manager.select('asr', 'auto', { language: 'en' });
    assert.deepEqual(await manager.state(), { asr: true, tts: true, autoRead: false });
    await manager.toggle('tts', false);
    assert.deepEqual(await manager.state(), { asr: true, tts: false, autoRead: false });
    cfg.api.set('autoRead', true);
    assert.deepEqual(await manager.state(), { asr: true, tts: false, autoRead: true });
    assert.equal(counts.locales, 1, 'config edits reuse cached locales');
    assert.equal(counts.voices, 1, 'config edits reuse cached voices');

    // Local model installation/removal reflects immediately when native has no matching locale.
    await manager.select('asr', 'auto', { language: 'ja' });
    assert.equal(await manager.effective('asr'), 'off');
    installFakeModel(modelsDir, 'whisper-base', 'Systran/faster-whisper-base', 'linux');
    assert.equal(await manager.effective('asr'), 'whisper-base');
    assert.deepEqual(await manager.state(), { asr: true, tts: false, autoRead: true });
    await manager.toggle('asr', false);
    await manager.removeModel('whisper-base');
    assert.equal(local.ready('whisper-base'), false);
    await manager.toggle('asr', true).catch(() => {});
    assert.equal(await manager.resolve('asr', 'auto'), 'off');

    // Warm snapshot reuses cached probes; fresh snapshot refreshes once each.
    await manager.snapshot();
    assert.equal(counts.locales, 1);
    assert.equal(counts.voices, 1);

    localesStdout = 'zh_CN\nen_US\nja_JP\n';
    voicesStdout = 'Tingting zh_CN # 你好\nMeijia zh_TW # 你好\n';
    const freshSnap = await manager.snapshot({ fresh: true });
    assert.equal(counts.locales, 2, 'snapshot({ fresh: true }) probes locales exactly once');
    assert.equal(counts.voices, 2, 'snapshot({ fresh: true }) probes voices exactly once');
    assert.equal(freshSnap.services.find(s => s.service === 'asr')?.resolved, 'apple');
  } finally {
    deviceGate.resolve();
    await manager.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plugin startup skips native probes when configured for cloud/off and warms on auto', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'voice-warm-'));
  const home = { path: (...p: string[]) => join(dir, ...p) } as any;
  const runCase = async (config: Record<string, unknown>) => {
    const routes = new Map<string, (req?: any) => unknown>();
    const disposers: (() => unknown)[] = [];
    const { exec, counts } = makeStubExec({});
    const ext = {
      id: 'voice', dir,
      config: { get: (k: string) => config[k], all: () => config, set(k: string, v: unknown) { config[k] = v; } },
      secrets: { get: () => undefined },
    } as any;
    const services: Record<string, any> = {
      instances: { resolveKey: async () => undefined },
      entry: { op: () => () => {}, route: (m: string, p: string, h: any) => { routes.set(`${m} ${p}`, h); return () => {}; }, group: () => () => {}, invoke: async () => [] },
      push: { send() {} },
      topics: { get: () => undefined },
      members: { list: () => [], get: () => undefined },
      messages: { forMember: () => ({ get: () => undefined }) },
    };
    const ctx = { name: 'voice', get: (n: string) => services[n], effect: (fn: () => unknown) => disposers.push(fn), on: () => {}, when: () => () => {}, runtime: { has: () => false } } as any;
    const plugin = voicePlugin(home, ext, { exec });
    (plugin.start as any)(ctx);
    await sleep(20);
    const state = await routes.get('GET /api/plugins/voice/state')!();
    for (const d of disposers.reverse()) await d();
    return { state, counts };
  };
  try {
    const cloud = await runCase({ asrProvider: 'openai', ttsProvider: 'off' });
    assert.deepEqual(cloud.state, { asr: true, tts: false, autoRead: false });
    assert.equal(cloud.counts.locales, 0, 'cloud ASR skips appleLocales warmup');
    assert.equal(cloud.counts.voices, 0, 'disabled TTS skips systemVoices warmup');

    if (process.platform === 'darwin') {
      const auto = await runCase({});
      assert.equal(auto.counts.voices, 1, 'auto TTS warms systemVoices once and GET /state hits cache');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('console view redraws itself, coalesces repeated refresh clicks during loading and decouples mic click from /state', async () => {
  const { default: mountView } = await import(new URL('../console/view.mjs', import.meta.url).href);
  const g = globalThis as Record<string, any>;
  const keys = ['S', 'HL', 'HU', 'toast', 'hlComposerDraft', 'document', 'navigator'];
  const saved = new Map<string, PropertyDescriptor | undefined>(keys.map(k => [k, Object.getOwnPropertyDescriptor(g, k)]));
  const setGlobal = (k: string, value: unknown) => Object.defineProperty(g, k, { value, configurable: true, writable: true });

  const requests: string[] = [];
  const pending = new Map<string, PromiseWithResolvers<any>[]>();
  const sampleBoard = {
    services: [
      { service: 'asr', selected: 'auto', resolved: 'apple', enabled: true, effective: 'apple', options: [] },
      { service: 'tts', selected: 'auto', resolved: 'system', enabled: true, effective: 'system', options: [] },
      { service: 'polish', selected: 'off', resolved: 'off', enabled: false, effective: 'off', options: [] },
    ],
    local: [],
    profiles: [],
    voices: [],
    autoRead: false,
    members: [],
    glossary: true,
    glossaryRecords: [],
    settings: {},
    device: 'darwin / arm64',
  };
  const ac = new AbortController();
  let micDeniedCalls = 0, renders = 0;

  setGlobal('S', { route: 'chat' });
  setGlobal('HL', { topic: { id: 'top_1' }, members: [] });
  setGlobal('HU', { floor: null, quote: '' });
  setGlobal('toast', () => {});
  setGlobal('hlComposerDraft', () => ({ draft: { sending: false } }));
  setGlobal('document', {
    hidden: false,
    hasFocus: () => true,
    addEventListener() {},
    removeEventListener() {},
    querySelectorAll: () => [],
    getElementById: () => ({}),
  });
  setGlobal('navigator', {
    mediaDevices: {
      getUserMedia: async () => {
        micDeniedCalls++;
        throw Object.assign(new Error('denied'), { name: 'NotAllowedError' });
      },
    },
  });

  const view = mountView({
    t: (k: string) => k,
    shown: () => true,
    signal: ac.signal,
    fail: () => {},
    render: () => { renders++; },
    refreshDraftPreview: () => {},
    addDraftAttachment: () => {},
    request(method: string, path: string) {
      const key = `${method} ${path}`;
      requests.push(key);
      if (path === '/api/plugins/voice/state') return Promise.resolve({ asr: true, tts: true, autoRead: false });
      const d = Promise.withResolvers<any>();
      pending.set(key, [...(pending.get(key) ?? []), d]);
      return d.promise;
    },
  });

  try {
    // Let initial boot refreshState() settle so enabled.asr becomes true.
    await sleep(10);
    assert.deepEqual(requests, ['GET /api/plugins/voice/state']);
    assert.equal(view.conditions.asrOn(), true);
    assert.equal(renders, 1, 'the buttons follow the services once /state is read');

    // Opening the panel starts one non-fresh dashboard load.
    view.update();
    assert.equal(requests.filter(r => r === 'GET /api/plugins/voice/dashboard').length, 1);

    // Clicking Refresh 4 times while the non-fresh read is in flight must queue only ONE fresh request.
    const clicks = [
      view.actions.refresh({}),
      view.actions.refresh({}),
      view.actions.refresh({}),
      view.actions.refresh({}),
    ];
    await sleep(10);
    assert.equal(requests.filter(r => r === 'GET /api/plugins/voice/dashboard?fresh=true').length, 0, 'waits for in-flight non-fresh read');

    // Finish the non-fresh read -> exactly one fresh request fires, and clicking again while fresh is in flight coalesces.
    pending.get('GET /api/plugins/voice/dashboard')!.shift()!.resolve(sampleBoard);
    await sleep(10);
    assert.equal(renders, 2, 'the panel shows what it read');
    view.actions.tab({ v: 'terms' });
    assert.equal(renders, 3, 'the panel shows the picked tab');
    assert.equal(requests.filter(r => r === 'GET /api/plugins/voice/dashboard?fresh=true').length, 1);

    const extraClick = view.actions.refresh({});
    await sleep(10);
    assert.equal(requests.filter(r => r === 'GET /api/plugins/voice/dashboard?fresh=true').length, 1, 'coincident fresh click reuses in-flight fresh read');

    pending.get('GET /api/plugins/voice/dashboard?fresh=true')!.shift()!.resolve(sampleBoard);
    await Promise.all([...clicks, extraClick]);
    assert.equal(requests.filter(r => r === 'GET /api/plugins/voice/dashboard?fresh=true').length, 1);

    // Clicking the mic button must NOT call GET /api/plugins/voice/state again.
    const stateBeforeMic = requests.filter(r => r === 'GET /api/plugins/voice/state').length;
    view.actions.mic({ field: 'composer' });
    await sleep(10);
    assert.equal(micDeniedCalls, 1, 'mic click proceeded straight to getUserMedia');
    assert.equal(requests.filter(r => r === 'GET /api/plugins/voice/state').length, stateBeforeMic, 'mic click did not block on /state');
  } finally {
    ac.abort();
    view.dispose();
    for (const [k, desc] of saved) {
      if (desc) Object.defineProperty(g, k, desc);
      else delete g[k];
    }
  }
});
