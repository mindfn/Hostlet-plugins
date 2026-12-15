// Adapted from Hostlet memory-embed and Clowder AI's EmbeddingService.ts / MemoryEmbeddingLifecycle.ts.
// See THIRD_PARTY_NOTICES.md.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { address, errorText, HttpError, ltext, onPath, startChild } from 'hostlet/sdk';
import type { Child, Ctx, ExternalPluginContext, Home } from 'hostlet/sdk';
import {
  BACKENDS, E5_MODEL, backendOf, defaultModel, detectDevice, diskFreeGB, embedPreview, modelError, supportsMlx,
} from './models.ts';
import type { Device, EmbedBackend } from './models.ts';
import { normalizeVector } from './vector-store.ts';

const BATCH = 8;
const MLX_BATCH = 8;
const PIP_MIRROR = 'https://pypi.tuna.tsinghua.edu.cn/simple';
const HF_MIRROR = 'https://hf-mirror.com';
const DOWNLOAD_ATTEMPTS = 3;
const script = fileURLToPath(new URL('../embed.py', import.meta.url));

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
    installed: 'Atlas 记忆模型 {model} 已安装。',
    installFailed: 'Atlas 嵌入模型没装成：{error}',
    installInterrupted: '安装被中断，可重试',
    phaseVenv: '准备运行环境…',
    phaseRuntime: '安装运行库…',
    phaseDownload: '下载模型…',
    phaseDownloadMb: '下载模型 · 已下载 {mb} MB',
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
    installed: 'Atlas memory model {model} is installed.',
    installFailed: 'Failed to install Atlas embedding model: {error}',
    installInterrupted: 'Installation was interrupted. Retry to continue.',
    phaseVenv: 'Preparing Python environment…',
    phaseRuntime: 'Installing runtime packages…',
    phaseDownload: 'Downloading model…',
    phaseDownloadMb: 'Downloading model · {mb} MB',
  },
};

export const MODEL_STATES = {
  missing: ['未安装', undefined],
  installing: ['正在安装…', 'warn'],
  stopped: ['已停止', undefined],
  starting: ['正在启动…', 'warn'],
  running: ['在跑', 'ok'],
  failed: ['启动失败', 'danger'],
} as const;
export type ModelState = keyof typeof MODEL_STATES;

export const vectorModelKey = (model: string) => model === E5_MODEL ? `${model}:prefix-v1` : model;

export interface EmbedStatus {
  state: ModelState;
  label: string;
  tone?: 'ok' | 'warn' | 'danger';
  model: string;
  vectorModel: string;
  backend: EmbedBackend;
  backendLabel: string;
  runtime: readonly string[];
  dir: string;
  dim: number;
  vectorized: number;
  total: number;
  canUninstall: boolean;
  progress?: string;
  interrupted?: boolean;
  log: string[];
  error: string;
}

type PersistedInstallState = {
  status: 'installing' | 'interrupted' | 'failed';
  model: string;
  backend: EmbedBackend;
  phase?: string;
  error?: string;
  log: string[];
  updatedAt: number;
};

function dirBytes(root: string): number {
  if (!existsSync(root)) return 0;
  let total = 0;
  const stack = [root];
  while (stack.length) {
    const current = stack.pop()!;
    let entries;
    try { entries = readdirSync(current, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = join(current, entry.name);
      try {
        if (entry.isDirectory()) stack.push(full);
        else if (entry.isFile()) total += statSync(full).size;
      } catch { /* ignore transient download temp files */ }
    }
  }
  return total;
}

export interface VectorProvider {
  running(): boolean;
  vectorModel(): string;
  batchSize(): number;
  embed(texts: string[], role: 'query' | 'passage'): Promise<Float32Array[]>;
  statusSnapshot(vectorized: number, total: number): EmbedStatus;
  open?(changed: () => void, onReady: () => void): void;
  close?(): Promise<void>;
}

export class EmbeddingService implements VectorProvider {
  private readonly ctx: Ctx;
  private readonly ext: ExternalPluginContext;
  private readonly dir: string;
  private readonly marker: string;
  private readonly installStatePath: string;
  private readonly modelsDir: string;
  private readonly homeRoot: string;
  private readonly device: Device;
  private readonly sender: { kind: 'member'; id: string };
  private readonly preferred: string;

  private writingModel = false;
  private active = false;
  private disposed = false;
  private onChanged?: () => void;
  private onReady?: () => void;
  private currentState: ModelState = 'missing';
  private lastError = '';
  private installProgress = '';
  private installInterrupted = false;
  private lines: string[] = [];
  private dimensions = 0;
  private child?: Child;
  private installer?: Child;
  private installation?: Promise<void>;
  private installAbort?: AbortController;
  private runningModelId = '';
  private nextId = 1;
  private readonly pending = new Map<number, { size: number; resolve(vectors: number[][]): void; reject(error: Error): void }>();

  private constructor(ctx: Ctx, home: Home, ext: ExternalPluginContext, device: Device) {
    this.ctx = ctx;
    this.ext = ext;
    this.dir = home.path('data', ext.id);
    this.homeRoot = home.path();
    this.marker = join(this.dir, 'installed.json');
    this.installStatePath = join(this.dir, 'install-state.json');
    this.modelsDir = join(this.dir, 'models');
    this.device = device;
    this.preferred = this.saved()?.model ?? defaultModel(device);

    const { sender } = ctx.get('members').register(ctx, {
      name: '认知混合检索', handle: 'memory-atlas-embed', color: { primary: '#54834a' }, suggest: false,
    });
    this.sender = sender;
    ctx.effect(ctx.get('i18n').register('memoryAtlasEmbed', messages));
    ctx.on('config.changed', ({ scope, key }: { scope?: string; key?: string }) => {
      if (scope === `plugin:${ext.id}` && key === 'model' && !this.writingModel) ext.reload?.();
    });
    ctx.effect(() => this.dispose());
  }

  static async create(ctx: Ctx, home: Home, ext: ExternalPluginContext): Promise<EmbeddingService> {
    const device = await detectDevice();
    return new EmbeddingService(ctx, home, ext, device);
  }

  private text(key: keyof typeof messages.zh, args?: Record<string, unknown>) {
    return this.ctx.get('i18n').t('memoryAtlasEmbed.' + key, args);
  }

  private failure(status: number, key: keyof typeof messages.zh) {
    return new HttpError(status, this.text(key), undefined, ltext('memoryAtlasEmbed.' + key));
  }

  private diskPath() { return existsSync(this.dir) ? this.dir : this.homeRoot; }
  private venvOf(backend: EmbedBackend) { return join(this.dir, BACKENDS[backend].venv); }
  private pythonOf(backend: EmbedBackend) {
    return join(this.venvOf(backend), ...(process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python']));
  }
  private modelArgs(model: string, backend: EmbedBackend) {
    return [script, '--backend', backend, '--model', model, '--cache', this.modelsDir];
  }
  private modelEnv(backend: EmbedBackend): Record<string, string> {
    return backend === 'mlx' ? { HF_HOME: this.modelsDir, HF_HUB_CACHE: this.modelsDir } : {};
  }

  private saved(): { model: string; backend?: EmbedBackend } | undefined {
    return existsSync(this.marker) ? JSON.parse(readFileSync(this.marker, 'utf8')) : undefined;
  }

  private readInstallState(): PersistedInstallState | undefined {
    if (!existsSync(this.installStatePath)) return undefined;
    try { return JSON.parse(readFileSync(this.installStatePath, 'utf8')) as PersistedInstallState; } catch { return undefined; }
  }

  private writeInstallState(state: PersistedInstallState) {
    try {
      mkdirSync(this.dir, { recursive: true });
      const tmp = this.installStatePath + '.tmp';
      writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
      renameSync(tmp, this.installStatePath);
    } catch { /* best-effort state persistence */ }
  }

  private clearInstallState() {
    this.installInterrupted = false;
    this.installProgress = '';
    rmSync(this.installStatePath, { force: true });
  }

  model(): string { return String(this.ext.config.get('model') || this.preferred); }
  vectorModel(): string { return vectorModelKey(this.runningModelId || this.model()); }
  private autoStart(): boolean { return this.ext.config.get('autoStart') !== false; }
  running(): boolean { return this.currentState === 'running' && !!this.child; }
  batchSize(): number { return backendOf(this.runningModelId || this.model()) === 'mlx' ? MLX_BATCH : BATCH; }
  private busy(): boolean { return this.currentState === 'installing' || this.currentState === 'starting'; }

  installed(): boolean {
    const state = this.saved();
    const selected = this.model();
    const backend = backendOf(selected);
    return state?.model === selected && (state.backend ?? 'fastembed') === backend && (backend !== 'mlx' || supportsMlx(this.device));
  }

  private checkModel(id: string) {
    const key = modelError(id, this.device);
    if (key) throw this.failure(400, key);
  }

  private set(next: ModelState, problem = '') {
    this.currentState = next;
    this.lastError = problem;
    this.onChanged?.();
  }

  private note(line: string) {
    this.lines = [...this.lines.slice(-39), line];
    this.onChanged?.();
  }

  open(changed: () => void, onReady: () => void) {
    this.active = true;
    this.onChanged = changed;
    this.onReady = onReady;
    if (this.installed()) {
      this.clearInstallState();
      this.set('stopped');
      if (this.autoStart()) this.start();
      return;
    }
    const persisted = this.readInstallState();
    if (persisted && persisted.model === this.model()) {
      this.lines = Array.isArray(persisted.log) ? persisted.log.slice(-40) : [];
      if (persisted.status === 'failed') {
        this.installInterrupted = false;
        this.set('missing', persisted.error || this.text('installInterrupted'));
      } else {
        this.installInterrupted = true;
        this.set('missing', this.text('installInterrupted'));
      }
      return;
    }
    this.installInterrupted = false;
    this.set('missing');
  }

  async close() {
    this.active = false;
    this.onChanged = undefined;
    this.onReady = undefined;
    const run = this.stop();
    await Promise.all([this.cancelInstall(), run?.exited]);
    this.currentState = this.installed() ? 'stopped' : 'missing';
    this.installProgress = '';
    if (!this.installInterrupted) this.lastError = '';
  }

  async dispose() {
    this.disposed = true;
    await this.close();
  }

  preview() {
    return embedPreview(this.diskPath(), this.model(), this.installed(), this.device);
  }

  configure(requested: string, install?: boolean) {
    if (this.busy() || this.currentState === 'running') throw this.failure(409, 'stopFirst');
    const selected = requested.trim();
    this.checkModel(selected);
    if (this.model() !== selected) {
      this.writingModel = true;
      try {
        this.ext.config.set('model', selected);
      } finally {
        this.writingModel = false;
      }
      this.dimensions = 0;
      this.lines = [];
      this.clearInstallState();
      this.set(this.installed() ? 'stopped' : 'missing');
    }
    if (install) this.beginInstall();
    return { model: selected };
  }

  async action(kind: 'install' | 'start' | 'stop' | 'uninstall', onStop?: () => Promise<void>) {
    if (kind === 'install') {
      this.checkModel(this.model());
      this.beginInstall();
    } else if (kind === 'start') {
      this.checkModel(this.model());
      this.start();
    } else if (kind === 'stop') {
      const run = this.stop();
      await Promise.all([run?.exited, onStop?.()]);
    } else {
      if (this.currentState === 'installing') throw this.failure(409, 'installing');
      const run = this.stop();
      await Promise.all([run?.exited, onStop?.()]);
      for (const path of [this.venvOf('fastembed'), this.venvOf('mlx'), this.modelsDir, this.marker, this.installStatePath]) {
        rmSync(path, { recursive: true, force: true });
      }
      this.dimensions = 0;
      this.installInterrupted = false;
      this.installProgress = '';
      this.lines = ['已卸载嵌入模型与运行环境，当前退化为 BM25 + 实体图谱检索。'];
      this.set('missing');
    }
  }

  private async step(signal: AbortSignal, command: string, args: string[], env: Record<string, string> = {}) {
    signal.throwIfAborted();
    this.note(`$ ${command} ${args.join(' ')}`);
    const run = startChild(command, args, { cwd: this.dir, env, onLine: (line) => { if (!signal.aborted) this.note(line); } });
    this.installer = run;
    const done = await run.exited;
    if (this.installer === run) this.installer = undefined;
    signal.throwIfAborted();
    if (done.code !== 0) {
      throw new Error(done.stderr.trim().split('\n').slice(-3).join('\n') || this.text('commandExit', { command, code: done.code }));
    }
  }

  private setPhase(phase: string, model: string, backend: EmbedBackend) {
    this.installProgress = phase;
    this.writeInstallState({ status: 'installing', model, backend, phase, log: this.lines.slice(-40), updatedAt: Date.now() });
    this.onChanged?.();
  }

  private async runInstall(abort: AbortController) {
    const { signal } = abort;
    const selected = this.model();
    const backend = backendOf(selected);
    const { label, runtime } = BACKENDS[backend];
    const python = this.pythonOf(backend);
    const venv = this.venvOf(backend);
    const notices = this.ctx.get('notices');
    this.lines = [];
    this.installInterrupted = false;
    this.installProgress = this.text('phaseVenv');
    notices.removeKey('memory.install');
    this.writeInstallState({ status: 'installing', model: selected, backend, phase: this.installProgress, log: [], updatedAt: Date.now() });
    this.set('installing');
    let progressTimer: ReturnType<typeof setInterval> | undefined;
    try {
      const available = diskFreeGB(this.diskPath());
      if (available < 1) throw new Error(this.text('diskFull', { available: available.toFixed(1) }));
      mkdirSync(this.dir, { recursive: true });
      this.note(`${label} · 模型目录所在的盘剩余 ${available.toFixed(1)} GB。`);
      const uv = await onPath('uv');
      signal.throwIfAborted();
      if (!uv && !(await onPath('python3'))) throw new Error(this.text('noPython'));
      signal.throwIfAborted();
      if (!existsSync(python)) {
        this.setPhase(this.text('phaseVenv'), selected, backend);
        if (uv) await this.step(signal, 'uv', ['venv', '--python', backend === 'mlx' ? 'cpython-3.12-macos-aarch64-none' : '3.12', venv]);
        else if (backend === 'mlx') await this.step(signal, '/usr/bin/arch', ['-arm64', 'python3', '-m', 'venv', venv]);
        else await this.step(signal, 'python3', ['-m', 'venv', venv]);
      }
      this.setPhase(this.text('phaseRuntime'), selected, backend);
      const pip = uv ? ['pip', 'install', '--python', python] : ['-m', 'pip', 'install'];
      try {
        await this.step(signal, uv ? 'uv' : python, [...pip, ...runtime]);
      } catch (problem) {
        signal.throwIfAborted();
        this.note(`装运行库没成功（${errorText(problem).split('\n').pop()}），换镜像再试一次。`);
        await this.step(signal, uv ? 'uv' : python, [...pip, '--index-url', PIP_MIRROR, ...runtime]);
      }
      this.setPhase(this.text('phaseDownload'), selected, backend);
      const baseBytes = dirBytes(this.modelsDir);
      let lastMb = -1;
      progressTimer = setInterval(() => {
        if (signal.aborted) return;
        const deltaMb = Math.max(0, Math.round((dirBytes(this.modelsDir) - baseBytes) / 1_048_576));
        if (deltaMb > 0 && deltaMb !== lastMb) {
          lastMb = deltaMb;
          this.installProgress = this.text('phaseDownloadMb', { mb: deltaMb });
          this.writeInstallState({ status: 'installing', model: selected, backend, phase: this.installProgress, log: this.lines.slice(-40), updatedAt: Date.now() });
          this.onChanged?.();
        }
      }, 1500);
      progressTimer.unref?.();
      for (let attempt = 1; ; attempt++) {
        try {
          await this.step(signal, python, [...this.modelArgs(selected, backend), '--download'], {
            ...this.modelEnv(backend), HF_HUB_DOWNLOAD_TIMEOUT: '60', ...(attempt > 1 ? { HF_ENDPOINT: HF_MIRROR } : {}),
          });
          break;
        } catch (problem) {
          signal.throwIfAborted();
          if (attempt >= DOWNLOAD_ATTEMPTS) throw problem;
          this.note(`下载模型第 ${attempt} 次没成功（${errorText(problem).split('\n').pop()}），${5 * attempt} 秒后换镜像再试。`);
          await wait(5000 * attempt, undefined, { signal });
        }
      }
      signal.throwIfAborted();
      writeFileSync(this.marker + '.tmp', JSON.stringify({ backend, model: selected, runtime }, null, 2) + '\n');
      renameSync(this.marker + '.tmp', this.marker);
      this.clearInstallState();
      this.note('装好了。');
      notices.add({
        from: this.sender,
        text: this.text('installed', { model: selected }),
        i18n: ltext('memoryAtlasEmbed.installed', { model: selected }),
        open: address.page('memory'),
        key: 'memory.install',
      });
      this.set(this.installed() ? 'stopped' : 'missing');
      if (this.autoStart() && this.installed()) this.start();
    } catch (problem) {
      if (signal.aborted) return;
      const errText = errorText(problem);
      const errLine = errText.split('\n').pop() ?? '';
      this.installProgress = '';
      this.installInterrupted = false;
      this.note(errText);
      this.writeInstallState({ status: 'failed', model: selected, backend, error: errText, log: this.lines.slice(-40), updatedAt: Date.now() });
      notices.add({
        from: this.sender,
        text: this.text('installFailed', { error: errLine }),
        i18n: ltext('memoryAtlasEmbed.installFailed', { error: errLine }),
        open: address.page('memory'),
        key: 'memory.install',
      });
      this.set('missing', errText);
    } finally {
      if (progressTimer) clearInterval(progressTimer);
    }
  }

  private beginInstall() {
    if (this.disposed || !this.active || this.currentState !== 'missing' || this.installation) return;
    const abort = new AbortController();
    this.installAbort = abort;
    this.installation = this.runInstall(abort).finally(() => {
      if (this.installAbort === abort) this.installAbort = undefined;
      this.installation = undefined;
    });
  }

  private async cancelInstall() {
    const abort = this.installAbort;
    const runningInstall = !!this.installation;
    this.installAbort = undefined;
    if (runningInstall) {
      const selected = this.model();
      const interruptedMsg = this.text('installInterrupted');
      this.installInterrupted = true;
      this.installProgress = '';
      this.lastError = interruptedMsg;
      const log = [...this.lines.slice(-39), interruptedMsg];
      this.lines = log;
      this.writeInstallState({
        status: 'interrupted', model: selected, backend: backendOf(selected),
        error: interruptedMsg, log, updatedAt: Date.now(),
      });
    }
    abort?.abort();
    this.installer?.kill(true);
    await this.installation;
  }

  private rejectPending(message: string) {
    for (const request of this.pending.values()) request.reject(new Error(message));
    this.pending.clear();
  }

  private start() {
    if (this.disposed || !this.active || (this.currentState !== 'stopped' && this.currentState !== 'failed')) return;
    this.runningModelId = this.model();
    const backend = backendOf(this.runningModelId);
    this.set('starting');
    this.note(`启动模型 ${this.runningModelId} · ${BACKENDS[backend].label}`);
    const run = startChild(this.pythonOf(backend), this.modelArgs(this.runningModelId, backend), {
      cwd: this.dir,
      env: backend === 'mlx' ? { ...this.modelEnv(backend), HF_HUB_OFFLINE: '1' } : undefined,
      onLine: (line) => {
        if (this.child !== run || !this.active) return;
        let data: { ready?: boolean; dim?: number; id?: number; vectors?: number[][]; error?: string };
        try {
          data = JSON.parse(line);
        } catch {
          this.note(line);
          return;
        }
        if (data?.ready && Number.isInteger(data.dim) && data.dim! > 0) {
          this.dimensions = data.dim!;
          this.set('running');
          this.note(`模型已启动 · ${this.dimensions} 维`);
          this.onReady?.();
        } else if (typeof data?.id === 'number') {
          const request = this.pending.get(data.id);
          if (!request) return;
          this.pending.delete(data.id);
          const vectors = data.vectors;
          if (Array.isArray(vectors) && vectors.length === request.size &&
              vectors.every((vector) => Array.isArray(vector) && vector.length === this.dimensions && vector.every(Number.isFinite))) {
            request.resolve(vectors);
          } else {
            request.reject(new Error(data.error ?? this.text('invalidVector')));
          }
        }
      },
    });
    this.child = run;
    void run.exited.then(({ code, stderr }) => {
      if (this.child !== run || !this.active) return;
      this.child = undefined;
      this.rejectPending(this.text('exited'));
      const problem = stderr.trim().split('\n').slice(-3).join('\n') || this.text('exitCode', { code });
      this.note(problem);
      this.set('failed', problem);
    });
  }

  private stop(): Child | undefined {
    const run = this.child;
    this.child = undefined;
    run?.kill(true);
    this.rejectPending(this.text('stopped'));
    if (this.currentState === 'starting' || this.currentState === 'running' || this.currentState === 'failed') {
      this.set('stopped');
    }
    if (run) this.note(this.text('stopped'));
    return run;
  }

  async embed(texts: string[], role: 'query' | 'passage'): Promise<Float32Array[]> {
    const run = this.child;
    if (!run || this.currentState !== 'running') throw new Error(this.text('stopped'));
    let input = texts;
    if (this.runningModelId === E5_MODEL) input = texts.map((text) => `${role}: ${text}`);
    else if (role === 'query' && /^(mlx-community|Qwen)\/Qwen3-Embedding-/.test(this.runningModelId)) {
      input = texts.map((text) => 'Instruct: Given a search query, retrieve relevant passages that answer the query.\nQuery: ' + text);
    }
    const raw = await new Promise<number[][]>((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { size: texts.length, resolve, reject });
      run.write(JSON.stringify({ id, texts: input }));
    });
    return raw.map((vec) => normalizeVector(vec));
  }

  statusSnapshot(vectorized: number, total: number): EmbedStatus {
    const selected = this.model();
    const backend = backendOf(selected);
    const { label: backendLabel, runtime } = BACKENDS[backend];
    const [label, tone] = MODEL_STATES[this.currentState];
    const canUninstall = [this.venvOf('fastembed'), this.venvOf('mlx'), this.modelsDir, this.marker].some(existsSync);
    return {
      state: this.currentState,
      label,
      tone,
      model: selected,
      vectorModel: this.vectorModel(),
      backend,
      backendLabel,
      runtime,
      dir: this.dir,
      dim: this.dimensions,
      vectorized,
      total,
      canUninstall,
      ...(this.installProgress ? { progress: this.installProgress } : {}),
      ...(this.installInterrupted ? { interrupted: true } : {}),
      log: this.lines,
      error: this.lastError,
    };
  }
}
