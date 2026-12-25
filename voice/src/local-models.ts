import { spawn, execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir, totalmem } from 'node:os';
import { fileURLToPath } from 'node:url';
import { HttpError, onPath } from 'hostlet/sdk';
import { audioExt, type Audio } from './providers.ts';

export type Service = 'asr' | 'tts' | 'polish';
type Backend = 'qwen-asr' | 'whisper' | 'kokoro' | 'piper' | 'mlx-lm' | 'transformers';
type Model = { id: string; label: string; service: Service; backend: Backend; repo: string; size: string; memory: number; disk: number };
export const models: Model[] = [
  { id: 'qwen-asr-8bit', label: 'Qwen3-ASR 1.7B 8bit', service: 'asr', backend: 'qwen-asr', repo: 'mlx-community/Qwen3-ASR-1.7B-8bit', size: '2.5 GB', memory: 4, disk: 3 },
  { id: 'qwen-asr-4bit', label: 'Qwen3-ASR 1.7B 4bit', service: 'asr', backend: 'qwen-asr', repo: 'mlx-community/Qwen3-ASR-1.7B-4bit', size: '1.5 GB', memory: 2, disk: 2 },
  { id: 'whisper-base', label: 'faster-whisper base', service: 'asr', backend: 'whisper', repo: 'Systran/faster-whisper-base', size: '150 MB', memory: 2, disk: 1 },
  { id: 'whisper-turbo', label: 'faster-whisper large-v3-turbo', service: 'asr', backend: 'whisper', repo: 'mobiuslabsgmbh/faster-whisper-large-v3-turbo', size: '1.6 GB', memory: 4, disk: 2 },
  { id: 'kokoro', label: 'Kokoro 82M · 中文音色', service: 'tts', backend: 'kokoro', repo: 'mlx-community/Kokoro-82M-bf16', size: '160 MB', memory: 2, disk: 1 },
  { id: 'piper', label: 'Piper · 花言（普通话）', service: 'tts', backend: 'piper', repo: 'rhasspy/piper-voices', size: '64 MB', memory: 1, disk: 1 },
  { id: 'qwen-polish-7b', label: 'Qwen2.5 7B 4bit', service: 'polish', backend: 'mlx-lm', repo: 'mlx-community/Qwen2.5-7B-Instruct-4bit', size: '4 GB', memory: 12, disk: 5 },
  { id: 'qwen-polish-14b', label: 'Qwen2.5 14B 4bit', service: 'polish', backend: 'mlx-lm', repo: 'mlx-community/Qwen2.5-14B-Instruct-4bit', size: '8 GB', memory: 24, disk: 9 },
  { id: 'qwen-polish-35b', label: 'Qwen3.5 35B-A3B 4bit', service: 'polish', backend: 'mlx-lm', repo: 'mlx-community/Qwen3.5-35B-A3B-4bit', size: '20 GB', memory: 48, disk: 22 },
  { id: 'qwen-polish-3b', label: 'Qwen2.5 3B', service: 'polish', backend: 'transformers', repo: 'Qwen/Qwen2.5-3B-Instruct', size: '6 GB', memory: 8, disk: 7 },
];

const pythonScript = fileURLToPath(new URL('../runtime/local-model.py', import.meta.url));
const wheels: Record<Backend, string[]> = {
  'qwen-asr': ['mlx-audio==0.6.4'],
  whisper: ['faster-whisper>=1.1,<2', 'av>=14,<17'],
  kokoro: ['mlx-audio==0.6.4', 'misaki[zh]>=0.9,<1', 'spacy>=3.8,<4'],
  piper: ['piper-tts>=1.3,<2', 'huggingface-hub>=0.29,<2'],
  'mlx-lm': ['mlx-lm>=0.30,<1'],
  transformers: ['transformers>=4.50,<5', 'torch>=2.4', 'accelerate>=1,<2'],
};
export interface LocalModelsOptions {
  onPath?: (command: string) => Promise<boolean>;
  probePython?: (executable: string, code: string, signal: AbortSignal) => Promise<string>;
  platform?: NodeJS.Platform;
  arch?: string;
}

const supported = (m: Model, nativeMlx: boolean, platform: NodeJS.Platform, arch: string) => {
  if (['qwen-asr', 'kokoro', 'mlx-lm'].includes(m.backend)) return nativeMlx;
  return !(platform === 'win32' && arch === 'arm64');
};

function command(exe: string, args: string[], signal: AbortSignal, log: (s: string) => void, env: NodeJS.ProcessEnv = {}) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawn(exe, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      detached: process.platform !== 'win32', env: { ...process.env, PYTHONUNBUFFERED: '1', ...env } });
    let tail = '';
    const append = (b: Buffer) => { const s = b.toString(); tail = (tail + s).slice(-1200); log(s); };
    child.stderr.on('data', append);
    child.stdout.on('data', append);
    const stop = () => {
      if (!child.pid) return;
      try {
        if (process.platform === 'win32') child.kill();
        else process.kill(-child.pid, 'SIGKILL');
      } catch { /* Already exited. */ }
    };
    signal.addEventListener('abort', stop, { once: true });
    child.once('error', reject);
    child.once('close', (code) => {
      signal.removeEventListener('abort', stop);
      if (signal.aborted) reject(signal.reason);
      else if (code === 0) resolve();
      else reject(new Error(tail.trim() || exe + ' 退出 ' + code));
    });
  });
}

function weightBytes(dir: string): number {
  try {
    return readdirSync(dir, { withFileTypes: true }).reduce((total, file) => {
      const path = join(dir, file.name);
      if (file.isDirectory()) return total + weightBytes(path);
      if (!file.isFile() || file.name.endsWith('.lock') || file.name.endsWith('.metadata')) return total;
      return total + (statSync(path, { throwIfNoEntry: false })?.size ?? 0);
    }, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
}

/** Only directories named by the built-in catalogue are ever created or removed. */
export class LocalModels {
  private readonly root: string;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly mlx: boolean;
  private readonly checkOnPath: (command: string) => Promise<boolean>;
  private readonly probePython?: (executable: string, code: string, signal: AbortSignal) => Promise<string>;
  private nativeMlx: boolean;
  private cuda = false;
  private deviceTask: Promise<void>;
  get deviceReady() { return this.deviceTask; }
  private pythonProbe(executable: string, code: string) {
    if (this.probePython) return this.probePython(executable, code, this.stop.signal);
    return new Promise<string>(resolve => execFile(executable, ['-c', code], { timeout: 4000, windowsHide: true, signal: this.stop.signal },
      (err, out) => resolve(err ? '' : out.trim())));
  }
  private async detectDevice() {
    if (this.stop.signal.aborted) return;
    const python = this.platform === 'win32' ? 'python' : 'python3';
    if (this.mlx) {
      const hasMlx = await this.checkOnPath('uv') ||
        (await this.pythonProbe(python, 'import platform; print(platform.machine())')) === 'arm64';
      if (!this.stop.signal.aborted) this.nativeMlx = hasMlx;
    }
    if (this.stop.signal.aborted || !['win32', 'linux'].includes(this.platform)) return;
    // A display driver alone does not establish that CTranslate2 can run on its GPU.
    const whisper = models.find(m => m.backend === 'whisper' && this.ready(m.id));
    const runtime = whisper ? this.python(whisper) : python;
    const probe = 'import ctranslate2 as ct; print(int(ct.get_cuda_device_count() > 0 and bool(ct.get_supported_compute_types("cuda"))))';
    const hasCuda = (await this.pythonProbe(runtime, probe)) === '1';
    if (!this.stop.signal.aborted) this.cuda = hasCuda;
  }
  refreshDevice() {
    const next = this.deviceTask.catch(() => {}).then(() => this.stop.signal.aborted ? undefined : this.detectDevice());
    this.deviceTask = next;
    return next;
  }
  async recommendations() {
    const available = this.describe().filter(m => m.ready || m.fits);
    const pick = (order: string[]) => order.find(id => available.some(m => m.id === id));
    const asr = this.nativeMlx ? ['qwen-asr-8bit', 'qwen-asr-4bit', 'whisper-base'] :
      (this.cuda || this.platform === 'darwin' ? ['whisper-turbo', 'whisper-base'] : ['whisper-base']);
    return new Set([pick(asr), pick(this.nativeMlx ? ['kokoro', 'piper'] : ['piper']),
      pick(this.nativeMlx ? ['qwen-polish-35b', 'qwen-polish-14b', 'qwen-polish-7b'] : ['qwen-polish-3b'])]);
  }
  device() {
    const fs = statfsSync(this.root);
    return [this.platform + ' / ' + this.arch, Math.round(totalmem() / 1024 ** 3) + ' GiB 内存',
      Math.floor(fs.bavail * fs.bsize / 1024 ** 3) + ' GiB 可用空间'].join(' · ');
  }
  private readonly stop = new AbortController();
  private readonly installs = new Map<string, Promise<void>>();
  private readonly steps = new Map<string, number>();
  private readonly logs = new Map<string, string>();
  private readonly running = new Map<string, number>();
  private readonly changed: () => void;
  constructor(root: string, changed: () => void = () => {}, opts: LocalModelsOptions = {}) {
    this.root = root; this.changed = changed;
    this.platform = opts.platform ?? process.platform;
    this.arch = opts.arch ?? process.arch;
    this.mlx = this.platform === 'darwin' && this.arch === 'arm64';
    this.nativeMlx = this.mlx;
    this.checkOnPath = opts.onPath ?? onPath;
    this.probePython = opts.probePython;
    mkdirSync(root, { recursive: true }); this.deviceTask = this.detectDevice();
  }

  model(id: string) { return models.find(m => m.id === id); }
  private dir(m: Model) { return join(this.root, m.id); }
  private python(m: Model) {
    return join(this.dir(m), 'venv', ...(this.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python']));
  }
  private weights(m: Model) { return join(this.dir(m), m.repo.split('/')[1]!); }
  ready(id: string) {
    const m = this.model(id);
    return !!m && existsSync(join(this.dir(m), 'ready')) && existsSync(this.python(m)) && existsSync(this.weights(m));
  }
  firstReady(service: Service) {
    return models.find(m => m.service === service && this.ready(m.id))?.id;
  }
  describe() {
    const fs = statfsSync(this.root);
    const disk = fs.bavail * fs.bsize / 1024 ** 3;
    const memory = totalmem() / 1024 ** 3;
    return models.filter(m => supported(m, this.nativeMlx, this.platform, this.arch) || this.ready(m.id)).map(m => ({
      id: m.id, label: m.label, service: m.service, size: m.size, backend: m.backend,
      fits: supported(m, this.nativeMlx, this.platform, this.arch) && disk >= m.disk && memory >= m.memory, memory: m.memory, disk: m.disk,
      ready: this.ready(m.id), busy: this.installs.has(m.id), inUse: !!this.running.get(m.id),
      log: this.logs.get(m.id) || '', step: this.steps.get(m.id) ?? 0,
      bytes: this.steps.get(m.id) === 3 ? weightBytes(this.weights(m)) : 0,
    }));
  }
  install(id: string) {
    const m = this.model(id);
    if (!m || !supported(m, this.nativeMlx, this.platform, this.arch)) throw new HttpError(400, '此设备不支持该模型');
    if (this.ready(id) || this.installs.has(id)) return;
    if (!this.describe().find(x => x.id === id)?.fits) throw new HttpError(409, '本机内存或模型目录可用空间不足');
    this.logs.set(id, '准备安装 ' + m.label + '\n');
    const append = (s: string) => this.logs.set(id, ((this.logs.get(id) || '') + s).slice(-4500));
    const job = this.prepare(m, append).catch((error: Error) => {
      append('\n安装失败：' + error.message);
      rmSync(this.dir(m), { recursive: true, force: true });
    }).finally(() => {
      this.installs.delete(id);
      this.steps.delete(id);
      if (!this.stop.signal.aborted) this.changed();
    });
    this.installs.set(id, job);
    this.changed();
  }
  private async prepare(m: Model, log: (s: string) => void) {
    const dir = this.dir(m);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const py = this.python(m);
    const signal = AbortSignal.any([this.stop.signal, AbortSignal.timeout(30 * 60_000)]);
    const run = (exe: string, args: string[]) => command(exe, args, signal, log);
    this.steps.set(m.id, 1);
    const uv = await this.checkOnPath('uv');
    if (uv) {
      const python = this.mlx ? 'cpython-3.12-macos-aarch64-none' : '3.12';
      await run('uv', ['venv', '--python', python, join(dir, 'venv')]);
    } else {
      const exe = this.platform === 'win32' ? 'python' : 'python3';
      await run(exe, ['-m', 'venv', join(dir, 'venv')]);
    }
    this.steps.set(m.id, 2);
    if (uv) await run('uv', ['pip', 'install', '--python', py, ...wheels[m.backend], 'socksio>=1,<2']);
    else await run(py, ['-m', 'pip', 'install', ...wheels[m.backend]]);
    this.steps.set(m.id, 3);
    log('\n准备模型权重并检查是否可用…\n');
    await run(py, [pythonScript, 'install', m.backend, m.repo, this.weights(m)]);
    writeFileSync(join(dir, 'ready.tmp'), m.repo + '\n');
    renameSync(join(dir, 'ready.tmp'), join(dir, 'ready'));
    if (m.backend === 'whisper') await this.refreshDevice();
  }
  remove(id: string) {
    const m = this.model(id);
    if (!m) throw new HttpError(400, '只能卸载插件管理的模型');
    if (this.installs.has(id) || this.running.get(id)) throw new HttpError(409, '模型正在安装或处理请求，请稍后再卸载');
    rmSync(this.dir(m), { recursive: true, force: true });
    this.logs.delete(id);
  }
  async infer(id: string, data: { audio?: Audio; hints?: string[]; language?: string; text?: string; voice?: string; speed?: number }, cancel?: AbortSignal) {
    const m = this.model(id);
    if (!m || !this.ready(id)) throw new HttpError(409, '请先在「设置 → 语音」安装这个模型');
    const dir = mkdtempSync(join(tmpdir(), 'hostlet-voice-job-'));
    this.running.set(id, (this.running.get(id) || 0) + 1);
    try {
      const { audio, ...rest } = data;
      const job = { ...rest, input: join(dir, 'input.' + (audio ? audioExt(audio.mime) : 'bin')), output: join(dir, 'out.wav'), result: join(dir, 'result') };
      if (audio) writeFileSync(job.input, audio.bytes);
      writeFileSync(join(dir, 'job.json'), JSON.stringify(job));
      const signal = AbortSignal.any([this.stop.signal, AbortSignal.timeout(180_000), ...(cancel ? [cancel] : [])]);
      await command(this.python(m), [pythonScript, 'run', m.backend, m.repo, this.weights(m), join(dir, 'job.json')], signal, () => {},
        { HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1' });
      return { text: readFileSync(job.result, 'utf8'), audio: m.service === 'tts' ? readFileSync(job.output) : undefined };
    } finally {
      this.running.set(id, this.running.get(id)! - 1);
      rmSync(dir, { recursive: true, force: true });
    }
  }
  async close() { this.stop.abort(); await Promise.allSettled([this.deviceTask, ...this.installs.values()]); }
}
