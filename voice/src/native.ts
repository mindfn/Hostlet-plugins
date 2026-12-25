import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, release } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createReadCache, type ReadCache } from 'hostlet/sdk';
import { audioExt, defaultExec, type Audio, type Exec, type LiveTranscription } from './providers.ts';

const source = fileURLToPath(new URL('../runtime/apple-speech.swift', import.meta.url));
const bundled = fileURLToPath(new URL('../runtime/apple-speech-' + process.arch, import.meta.url));
const sapi = fileURLToPath(new URL('../runtime/windows-speech.ps1', import.meta.url));
const powershell = ['-NoProfile', '-NonInteractive', '-File', sapi];
const PROBE_TTL_MS = 10 * 60_000;
const PROBE_BACKOFF = { initialMs: 15_000, maxMs: 5 * 60_000 };
export type VoiceChoice = { id: string; locale: string };
export interface NativeSpeechOptions {
  exec?: Exec;
  ttlMs?: number;
  backoff?: { initialMs: number; maxMs: number };
  onChanged?: () => void;
  platform?: NodeJS.Platform;
  osRelease?: string;
}

function sortVoices(items: VoiceChoice[]): VoiceChoice[] {
  const voices = new Map<string, VoiceChoice>();
  for (const item of items) {
    const id = item.id.trim();
    if (id) voices.set(id, { id, locale: item.locale });
  }
  return [...voices.values()].sort((a, b) => Number(/^zh/.test(b.locale)) - Number(/^zh/.test(a.locale)) || a.id.localeCompare(b.id));
}

export class NativeSpeech {
  private readonly stop = new AbortController();
  private readonly probes: ReadCache;
  private readonly last = new Map<string, { value: unknown; sig: string }>();
  private readonly coldFailed = new Set<string>();
  private readonly onChanged?: () => void;
  private readonly platform: NodeJS.Platform;
  private readonly osRelease: string;
  private build?: Promise<string>;
  private readonly dir: string;
  private readonly exec: Exec;
  constructor(dir: string, opts: NativeSpeechOptions = {}) {
    this.dir = dir;
    this.exec = opts.exec ?? defaultExec;
    this.onChanged = opts.onChanged;
    this.platform = opts.platform ?? process.platform;
    this.osRelease = opts.osRelease ?? release();
    this.probes = createReadCache({ ttlMs: opts.ttlMs ?? PROBE_TTL_MS, backoff: opts.backoff ?? PROBE_BACKOFF });
  }
  close() {
    this.stop.abort();
    this.probes.clear();
  }
  private helper() {
    if (existsSync(bundled)) return Promise.resolve(bundled);
    if (this.stop.signal.aborted) return Promise.reject(this.stop.signal.reason ?? new Error('语音插件已停用'));
    const name = 'apple-speech-' + createHash('sha256').update(readFileSync(source)).digest('hex').slice(0, 12) + '-' + process.arch;
    mkdirSync(this.dir, { recursive: true });
    const output = join(this.dir, name);
    if (existsSync(output)) return Promise.resolve(output);
    if (!this.build) {
      const stage = mkdtempSync(join(this.dir, '.build-'));
      const target = (process.arch === 'arm64' ? 'arm64' : 'x86_64') + '-apple-macosx26.0';
      this.build = this.exec('/usr/bin/swiftc', ['-O', '-target', target, source, '-o', join(stage, name)], { signal: this.stop.signal })
        .then(() => {
          this.stop.signal.throwIfAborted();
          renameSync(join(stage, name), output);
          return output;
        })
        .finally(() => { this.build = undefined; rmSync(stage, { recursive: true, force: true }); });
    }
    return this.build;
  }
  private readProbe<T>(key: string, produce: () => Promise<T>, empty: T, fresh = false): Promise<T> {
    const saved = this.last.get(key);
    if (this.stop.signal.aborted) return Promise.resolve(saved ? structuredClone(saved.value as T) : empty);
    const { failure, refreshing } = this.probes.peek(key);
    if (fresh && failure && !refreshing) this.probes.invalidate(k => k === key);
    const run = async () => {
      const value = await produce();
      if (!this.stop.signal.aborted) {
        const sig = JSON.stringify(value);
        const previous = this.last.get(key);
        const recovered = this.coldFailed.delete(key) && sig !== JSON.stringify(empty);
        this.last.set(key, { value: structuredClone(value), sig });
        if ((previous && previous.sig !== sig) || (!previous && recovered)) this.onChanged?.();
      }
      return value;
    };
    const result = this.probes.read<T>(key, fresh, run);
    if (saved && !fresh) {
      void result.catch(() => {});
      return Promise.resolve(structuredClone(saved.value as T));
    }
    return result.catch(() => {
      if (!saved && !this.stop.signal.aborted) this.coldFailed.add(key);
      const fallback = this.last.get(key);
      return fallback ? structuredClone(fallback.value as T) : empty;
    });
  }
  appleLocales(opts: { fresh?: boolean } = {}) {
    if (this.platform !== 'darwin' || Number(this.osRelease.split('.')[0]) < 25) return Promise.resolve<string[]>([]);
    return this.readProbe('appleLocales', async () => {
      const bin = await this.helper();
      const r = await this.exec(bin, ['locales'], { signal: this.stop.signal });
      return r.stdout.trim().split(/\s+/).filter(Boolean).sort();
    }, [], opts.fresh);
  }
  async transcribe(audio: Audio, language: string) {
    const dir = mkdtempSync(join(tmpdir(), 'hostlet-apple-speech-'));
    try {
      let input = join(dir, 'source.' + audioExt(audio.mime));
      writeFileSync(input, audio.bytes);
      if (!['wav', 'aiff', 'm4a', 'mp3'].includes(audioExt(audio.mime))) {
        const wav = join(dir, 'audio.wav');
        await this.exec('ffmpeg', ['-v', 'error', '-i', input, '-ac', '1', '-ar', '16000', wav]);
        input = wav;
      }
      const result = await this.exec(await this.helper(), [input, language || 'zh']);
      return result.stdout.trim();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  async stream(language: string, rate: number, update: (text: string) => void): Promise<LiveTranscription> {
    const child = spawn(await this.helper(), ['stream', language || 'zh', String(rate)], { stdio: ['pipe', 'pipe', 'pipe'] });
    const lines = createInterface({ input: child.stdout });
    let final: string | undefined;
    let detail = '';
    const done = new Promise<string>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => {
        lines.close();
        if (code === 0 && final !== undefined) resolve(final.trim());
        else reject(new Error(detail.trim() || 'Apple Speech 没有返回定稿'));
      });
    });
    // The helper may fail while the browser is still recording. Finish can retry the saved WAV.
    void done.catch(() => {});
    child.stderr.setEncoding('utf8').on('data', data => { detail = (detail + data).slice(-4096); });
    child.stdin.on('error', () => child.kill());
    lines.on('line', line => {
      try {
        const result = JSON.parse(line);
        if (typeof result.text !== 'string' || typeof result.final !== 'boolean') throw new Error('无效的转写结果');
        if (result.final) final = result.text;
        else update(result.text);
      } catch (error) {
        detail = (error as Error).message;
        child.kill();
      }
    });
    return {
      write(bytes) { if (child.stdin.writable) child.stdin.write(bytes); },
      async finish() {
        child.stdin.end();
        const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
        try { return await done; }
        finally { clearTimeout(timer); }
      },
      cancel() { child.kill(); },
    };
  }
  systemVoices(opts: { fresh?: boolean } = {}) {
    if (this.platform !== 'darwin' && this.platform !== 'win32') return Promise.resolve<VoiceChoice[]>([]);
    return this.readProbe('systemVoices', () => this.readVoices(), [], opts.fresh);
  }
  private async readVoices(): Promise<VoiceChoice[]> {
    if (this.platform === 'win32') {
      const parsed = JSON.parse((await this.exec('powershell.exe', [...powershell, 'voices'], { signal: this.stop.signal })).stdout) as VoiceChoice[];
      return sortVoices(parsed);
    }
    if (this.platform !== 'darwin') return [];
    const { stdout } = await this.exec('/usr/bin/say', ['-v', '?'], { signal: this.stop.signal });
    const items: VoiceChoice[] = [];
    for (const line of stdout.split('\n')) {
      const match = /^(.+?)\s+([a-z]{2,3}[_-][A-Za-z_]+)\s+#/.exec(line);
      if (match) items.push({ id: match[1]!.trim(), locale: match[2]! });
    }
    return sortVoices(items);
  }
  async windowsSpeak(text: string, voice: string): Promise<Audio> {
    const dir = mkdtempSync(join(tmpdir(), 'hostlet-sapi-'));
    try {
      const input = join(dir, 'text.txt'), output = join(dir, 'speech.wav');
      writeFileSync(input, text, 'utf8');
      await this.exec('powershell.exe', [...powershell, 'speak', input, output, voice]);
      return { bytes: readFileSync(output), mime: 'audio/wav' };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
}
