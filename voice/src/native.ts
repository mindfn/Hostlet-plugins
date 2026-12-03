import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, release } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { audioExt, defaultExec, type Audio, type Exec, type LiveTranscription } from './providers.ts';

const source = fileURLToPath(new URL('../runtime/apple-speech.swift', import.meta.url));
const bundled = fileURLToPath(new URL('../runtime/apple-speech-' + process.arch, import.meta.url));
const sapi = fileURLToPath(new URL('../runtime/windows-speech.ps1', import.meta.url));
const powershell = ['-NoProfile', '-NonInteractive', '-File', sapi];
export type VoiceChoice = { id: string; locale: string };

export class NativeSpeech {
  private probe?: { until: number; result: Promise<string[]> };
  private voices?: { until: number; result: Promise<VoiceChoice[]> };
  private build?: Promise<string>;
  private readonly dir: string;
  private readonly exec: Exec;
  constructor(dir: string, exec: Exec = defaultExec) { this.dir = dir; this.exec = exec; }
  private helper() {
    if (existsSync(bundled)) return Promise.resolve(bundled);
    const name = 'apple-speech-' + createHash('sha256').update(readFileSync(source)).digest('hex').slice(0, 12) + '-' + process.arch;
    mkdirSync(this.dir, { recursive: true });
    const output = join(this.dir, name);
    if (existsSync(output)) return Promise.resolve(output);
    if (!this.build) {
      const stage = mkdtempSync(join(this.dir, '.build-'));
      const target = (process.arch === 'arm64' ? 'arm64' : 'x86_64') + '-apple-macosx26.0';
      this.build = this.exec('/usr/bin/swiftc', ['-O', '-target', target, source, '-o', join(stage, name)])
        .then(() => { renameSync(join(stage, name), output); return output; })
        .finally(() => { this.build = undefined; rmSync(stage, { recursive: true, force: true }); });
    }
    return this.build;
  }
  appleLocales() {
    if (process.platform !== 'darwin' || Number(release().split('.')[0]) < 25) return Promise.resolve<string[]>([]);
    if (!this.probe || this.probe.until < Date.now()) {
      this.probe = { until: Date.now() + 60_000, result: this.helper().then(bin => this.exec(bin, ['locales']))
        .then(r => r.stdout.trim().split(/\s+/).filter(Boolean)).catch(() => []) };
    }
    return this.probe.result;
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
  systemVoices() {
    if (this.voices && this.voices.until > Date.now()) return this.voices.result;
    const result = this.readVoices().catch(() => []);
    this.voices = { until: Date.now() + 60_000, result };
    return result;
  }
  private async readVoices(): Promise<VoiceChoice[]> {
    if (process.platform === 'win32') return JSON.parse((await this.exec('powershell.exe', [...powershell, 'voices'])).stdout);
    if (process.platform !== 'darwin') return [];
    const { stdout } = await this.exec('/usr/bin/say', ['-v', '?']);
    const voices = new Map<string, VoiceChoice>();
    for (const line of stdout.split('\n')) {
      const match = /^(.+?)\s+([a-z]{2,3}[_-][A-Za-z_]+)\s+#/.exec(line);
      if (match) voices.set(match[1]!.trim(), { id: match[1]!.trim(), locale: match[2]! });
    }
    return [...voices.values()].sort((a, b) => Number(/^zh/.test(b.locale)) - Number(/^zh/.test(a.locale)) || a.id.localeCompare(b.id));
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
