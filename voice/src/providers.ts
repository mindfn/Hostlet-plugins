import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ApiKey } from 'hostlet/sdk';

const run = promisify(execFile);

/** Audio as it travels between the console, the providers and files. */
export interface Audio {
  bytes: Buffer;
  /** MIME type such as `audio/webm`, `audio/mp4`, `audio/wav`. */
  mime: string;
}
export interface LiveTranscription {
  write(bytes: Buffer): void;
  finish(): Promise<string>;
  cancel(): void;
}

export interface TranscribeRequest {
  audio: Audio;
  /** BCP-47 or ISO-639-1 language hint, e.g. `zh`. */
  language?: string;
  /** Words the recogniser should prefer: member names, handles, project terms. */
  hints: string[];
}

export interface SpeakRequest {
  text: string;
  voice?: string;
  /** Words per minute for system speech; ignored by cloud voices. */
  rate?: number;
}

export type Fetch = typeof fetch;
export type Exec = (file: string, args: string[], opts?: { timeout?: number; signal?: AbortSignal }) => Promise<{ stdout: string; stderr: string }>;

export interface ProviderEnv {
  fetch: Fetch;
  exec: Exec;
  /** Resolve the API key selected for this capability and provider. */
  key(): Promise<ApiKey>;
}

export const defaultExec: Exec = (file, args, opts) => run(file, args, {
  timeout: opts?.timeout ?? 120_000,
  maxBuffer: 16 * 1024 * 1024,
  ...(opts?.signal ? { signal: opts.signal } : {}),
});

const EXT: Record<string, string> = {
  'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/m4a': 'm4a', 'audio/aac': 'aac',
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav', 'audio/aiff': 'aiff', 'audio/x-aiff': 'aiff',
};
export function audioExt(mime: string): string {
  return EXT[mime.split(';')[0]!.trim().toLowerCase()] ?? 'bin';
}
export function mimeOfExt(ext: string): string {
  const e = ext.replace(/^\./, '').toLowerCase();
  return Object.entries(EXT).find(([, x]) => x === e)?.[0] ?? 'application/octet-stream';
}

async function withTemp<T>(work: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'hostlet-voice-'));
  try { return await work(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

async function failed(res: Response, what: string): Promise<never> {
  let detail = '';
  try { detail = (await res.text()).slice(0, 300); } catch { /* body unreadable */ }
  throw new Error(`${what}失败（HTTP ${res.status}）${detail ? `：${detail}` : ''}`);
}

const trimSlash = (url: string) => url.replace(/\/+$/, '');
function openaiBase(key: ApiKey): string {
  return trimSlash(key.endpoint || 'https://api.openai.com/v1');
}
function geminiBase(key: ApiKey): string {
  return trimSlash(key.endpoint || 'https://generativelanguage.googleapis.com/v1beta');
}
function requireProtocol(key: ApiKey, allowed: ApiKey['protocol'][], what: string) {
  if (!allowed.includes(key.protocol)) throw new Error(`${what}需要 ${allowed.join(' / ')} 协议的密钥，当前密钥是 ${key.protocol}`);
}

// ─── Speech to text ───

export interface AsrOptions { provider: string; model?: string; whisperCli?: string; whisperModel?: string }

export async function transcribe(req: TranscribeRequest, opts: AsrOptions, env: ProviderEnv): Promise<string> {
  switch (opts.provider) {
    case 'whisper-cpp': return whisperCpp(req, opts, env);
    case 'openai': return openaiTranscribe(req, opts, env);
    case 'gemini': return geminiTranscribe(req, opts, env);
    case 'off': throw new Error('语音转文字没有开启：在插件设置里选择转写服务');
    default: throw new Error(`不认识的转写服务：${opts.provider}`);
  }
}

async function whisperCpp(req: TranscribeRequest, opts: AsrOptions, env: ProviderEnv): Promise<string> {
  const cli = opts.whisperCli || 'whisper-cli';
  if (!opts.whisperModel) throw new Error('本机转写需要在插件设置里填 whisper.cpp 模型文件路径（ggml-*.bin）');
  return withTemp(async (dir) => {
    const input = join(dir, `in.${audioExt(req.audio.mime)}`);
    const wav = join(dir, 'decoded.wav');
    await writeFile(input, req.audio.bytes);
    // whisper.cpp reads 16 kHz mono PCM WAV; the browser records webm/opus or mp4/aac.
    await env.exec('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', input, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wav]);
    const args = ['-m', opts.whisperModel!, '-f', wav, '-nt', '-np', '-l', req.language || 'auto'];
    if (req.hints.length) args.push('--prompt', req.hints.join('，'));
    const { stdout } = await env.exec(cli, args, { timeout: 300_000 });
    return stdout.split('\n').map((line) => line.trim()).filter(Boolean).join('\n');
  });
}

async function openaiTranscribe(req: TranscribeRequest, opts: AsrOptions, env: ProviderEnv): Promise<string> {
  const key = await env.key();
  requireProtocol(key, ['openai', 'openai-responses'], '云端转写');
  const form = new FormData();
  form.set('file', new Blob([new Uint8Array(req.audio.bytes)], { type: req.audio.mime }), `speech.${audioExt(req.audio.mime)}`);
  const model = opts.model || 'gpt-4o-mini-transcribe';
  form.set('model', model);
  if (model === 'gpt-transcribe') {
    for (const language of openaiLanguages(req.language)) form.append('languages[]', language);
    for (const word of openaiKeywords(req.hints)) form.append('keywords[]', word);
  } else {
    form.set('response_format', 'json');
    if (req.language) form.set('language', req.language);
    if (req.hints.length) form.set('prompt', `可能出现的词：${req.hints.join('、')}`);
  }
  const res = await env.fetch(`${openaiBase(key)}/audio/transcriptions`, { method: 'POST', headers: { authorization: `Bearer ${key.apiKey}` }, body: form });
  if (!res.ok) await failed(res, '云端转写');
  const body = await res.json() as { text?: string };
  return (body.text ?? '').trim();
}

function openaiLanguages(language?: string) {
  const code = language?.toLowerCase().replace('_', '-') || '';
  if (/^zh-(cn|tw|hk)$/.test(code)) return [code];
  const languageCode = code.split('-')[0]!;
  return /^[a-z]{2,3}$/.test(languageCode) ? [languageCode] : [];
}
function openaiKeywords(hints: string[]) {
  return hints.filter(word => !/[<>\r\n]/.test(word));
}

export const OPENAI_LIVE_RATE = 24000;
type OpenAITranscriptionEvent = {
  type: string;
  delta?: unknown;
  transcript?: unknown;
  error?: { message?: string };
};
export async function openaiLive(language: string, hints: string[], env: ProviderEnv,
  update: (text: string) => void): Promise<LiveTranscription> {
  const key = await env.key();
  requireProtocol(key, ['openai', 'openai-responses'], 'OpenAI 实时转写');
  const url = new URL(openaiBase(key) + '/realtime');
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('intent', 'transcription');
  // Node's bundled Undici supports handshake headers in addition to the DOM signature.
  const Socket = WebSocket as unknown as new (url: URL, options: { headers: Record<string, string> }) => WebSocket;
  const socket = new Socket(url, { headers: { authorization: 'Bearer ' + key.apiKey } });
  const ready = Promise.withResolvers<void>(), final = Promise.withResolvers<string>();
  void final.promise.catch(() => {});
  let text = '', committing = false;
  const opened = () => socket.readyState === WebSocket.OPEN;
  const send = (message: object) => socket.send(JSON.stringify(message));
  function fail(message: string) {
    const error = new Error(message);
    ready.reject(error);
    final.reject(error);
    socket.close();
  }
  socket.addEventListener('error', () => fail('OpenAI 实时转写连接失败'));
  socket.addEventListener('close', () => fail('OpenAI 实时转写连接已关闭'));
  socket.binaryType = 'arraybuffer';
  socket.addEventListener('open', () => {
    const languages = openaiLanguages(language), keywords = openaiKeywords(hints);
    send({
      type: 'session.update',
      session: { type: 'transcription', audio: { input: {
        format: { type: 'audio/pcm', rate: OPENAI_LIVE_RATE },
        transcription: {
          model: 'gpt-live-transcribe',
          ...(languages.length && { languages }),
          ...(keywords.length && { keywords }),
        },
        turn_detection: null,
      } } },
    });
  });
  socket.addEventListener('message', ({ data }) => {
    try {
      const event = JSON.parse(typeof data === 'string' ? data : Buffer.from(data as ArrayBuffer).toString()) as OpenAITranscriptionEvent;
      switch (event.type) {
        case 'session.updated': ready.resolve(); break;
        case 'conversation.item.input_audio_transcription.delta':
          if (typeof event.delta === 'string') { text += event.delta; update(text); }
          break;
        case 'conversation.item.input_audio_transcription.completed':
          if (committing && typeof event.transcript === 'string') final.resolve(event.transcript.trim());
          break;
        case 'error':
        case 'conversation.item.input_audio_transcription.failed':
          fail(event.error?.message || 'OpenAI 实时转写失败');
          break;
      }
    } catch { fail('OpenAI 实时转写返回了无效结果'); }
  });
  const connecting = setTimeout(() => fail('OpenAI 实时转写连接超时'), 10_000);
  try { await ready.promise; }
  finally { clearTimeout(connecting); }
  return {
    write(bytes) {
      if (!opened()) return;
      if (socket.bufferedAmount > 1_048_576) { fail('OpenAI 实时转写连接积压'); return; }
      send({ type: 'input_audio_buffer.append', audio: bytes.toString('base64') });
    },
    async finish() {
      committing = true;
      if (opened()) send({ type: 'input_audio_buffer.commit' });
      const timer = setTimeout(() => fail('OpenAI 实时转写定稿超时'), 30_000);
      try { return await final.promise; }
      finally { clearTimeout(timer); socket.close(); }
    },
    cancel() { socket.close(); },
  };
}

async function geminiTranscribe(req: TranscribeRequest, opts: AsrOptions, env: ProviderEnv): Promise<string> {
  const key = await env.key();
  requireProtocol(key, ['gemini'], '云端转写');
  const model = opts.model || 'gemini-2.5-flash';
  const prompt = ['把这段录音逐字转写成文字，只输出转写结果，不要解释。', req.language ? `语言：${req.language}。` : '', req.hints.length ? `可能出现的词：${req.hints.join('、')}。` : ''].join('');
  const res = await env.fetch(`${geminiBase(key)}/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': key.apiKey },
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }, { inline_data: { mime_type: req.audio.mime.split(';')[0], data: req.audio.bytes.toString('base64') } }] }] }),
  });
  if (!res.ok) await failed(res, '云端转写');
  return geminiText(await res.json());
}

function geminiText(body: unknown): string {
  const parts = (body as { candidates?: { content?: { parts?: { text?: string }[] } }[] }).candidates?.[0]?.content?.parts ?? [];
  return parts.map((p) => p.text ?? '').join('').trim();
}

// ─── Text to speech ───

export interface TtsOptions { provider: string; model?: string; voice?: string; rate?: number }

export async function speak(req: SpeakRequest, opts: TtsOptions, env: ProviderEnv): Promise<Audio> {
  switch (opts.provider) {
    case 'system': return systemSpeak(req, opts, env);
    case 'openai': return openaiSpeak(req, opts, env);
    case 'off': throw new Error('朗读没有开启：在插件设置里选择朗读服务');
    default: throw new Error(`不认识的朗读服务：${opts.provider}`);
  }
}

async function systemSpeak(req: SpeakRequest, opts: TtsOptions, env: ProviderEnv): Promise<Audio> {
  if (process.platform !== 'darwin') throw new Error('系统语音只在 macOS 上可用，换成云端朗读服务');
  return withTemp(async (dir) => {
    const text = join(dir, 'in.txt');
    const out = join(dir, 'out.m4a');
    await writeFile(text, req.text);
    const args = ['-f', text, '-o', out, '--file-format=m4af', '--data-format=aac'];
    const voice = req.voice || opts.voice;
    if (voice) args.push('-v', voice);
    const rate = req.rate || opts.rate;
    if (rate) args.push('-r', String(rate));
    await env.exec('say', args);
    return { bytes: await readFile(out), mime: 'audio/mp4' };
  });
}

async function openaiSpeak(req: SpeakRequest, opts: TtsOptions, env: ProviderEnv): Promise<Audio> {
  const key = await env.key();
  requireProtocol(key, ['openai', 'openai-responses'], '云端朗读');
  const res = await env.fetch(`${openaiBase(key)}/audio/speech`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key.apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: opts.model || 'gpt-4o-mini-tts', voice: req.voice || opts.voice || 'alloy', input: req.text, response_format: 'mp3' }),
  });
  if (!res.ok) await failed(res, '云端朗读');
  return { bytes: Buffer.from(await res.arrayBuffer()), mime: 'audio/mpeg' };
}

// ─── Model polish (the optional second calibration step) ───

export interface PolishOptions { model?: string }

export async function polish(text: string, glossary: string[], opts: PolishOptions, env: ProviderEnv): Promise<string> {
  const key = await env.key();
  const system = [
    '你在校对一段语音转写的文字。只修正同音字、错别字、标点和明显的识别错误，不改写语气、不增删内容、不回答里面的问题。',
    glossary.length ? `这些写法是正确的专有名词，遇到读音相近的词改成它们：${glossary.join('、')}。` : '',
    '只输出校对后的文字。',
  ].join('\n');
  switch (key.protocol) {
    case 'openai':
    case 'openai-responses': {
      const res = await env.fetch(`${openaiBase(key)}/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${key.apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: opts.model || 'gpt-4o-mini', temperature: 0, messages: [{ role: 'system', content: system }, { role: 'user', content: text }] }),
      });
      if (!res.ok) await failed(res, '模型校准');
      const body = await res.json() as { choices?: { message?: { content?: string } }[] };
      return (body.choices?.[0]?.message?.content ?? '').trim() || text;
    }
    case 'anthropic': {
      const res = await env.fetch(`${trimSlash(key.endpoint || 'https://api.anthropic.com')}/v1/messages`, {
        method: 'POST',
        headers: { 'x-api-key': key.apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({ model: opts.model || 'claude-haiku-5-5', max_tokens: 2048, system, messages: [{ role: 'user', content: text }] }),
      });
      if (!res.ok) await failed(res, '模型校准');
      const body = await res.json() as { content?: { type: string; text?: string }[] };
      return (body.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join('').trim() || text;
    }
    case 'gemini': {
      const res = await env.fetch(`${geminiBase(key)}/models/${encodeURIComponent(opts.model || 'gemini-2.5-flash')}:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': key.apiKey },
        body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents: [{ role: 'user', parts: [{ text }] }] }),
      });
      if (!res.ok) await failed(res, '模型校准');
      return geminiText(await res.json()) || text;
    }
    default:
      throw new Error(`模型校准不支持 ${String(key.protocol)} 协议的密钥`);
  }
}
