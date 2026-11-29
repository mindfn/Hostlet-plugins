import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { HttpError, HANDLED, requireTopic } from 'hostlet/sdk';
import type { ApiKey, ConsoleFragment, Disposer, ExternalPluginContext, Home, Message, Plugin, Schema, Services, Topic } from 'hostlet/sdk';
import { applyGlossary, buildGlossary } from './src/glossary.ts';
import { audioExt, defaultExec, mimeOfExt, polish, speak, transcribe, type Audio, type Exec, type Fetch, type ProviderEnv } from './src/providers.ts';
import { speechText } from './src/speech-text.ts';

const API = '/api/plugins/voice';
const MAX_AUDIO = 25 * 1024 * 1024;
const MAX_SPEAK = 4000;

const string = { type: 'string' } as const;
const describe = <S extends Schema>(schema: S, description: string) => ({ ...schema, description });

export interface VoiceOptions {
  fetch?: Fetch;
  exec?: Exec;
  /** Tests resolve keys without the key page. */
  resolveKey?: (name: string) => Promise<ApiKey>;
}

interface Settings {
  asrProvider: string; asrModel?: string; whisperModel?: string; whisperCli?: string; language?: string;
  terms: string[]; glossary: boolean; polish: boolean; polishModel?: string;
  ttsProvider: string; ttsVoice?: string; ttsModel?: string; ttsRate?: number;
  autoRead: boolean; cloudKey?: string;
}

const expandHome = (p?: string) => (p && p.startsWith('~/') ? join(process.env.HOME ?? '', p.slice(2)) : p);

export default function voicePlugin(home: Home, ext?: ExternalPluginContext, opts: VoiceOptions = {}): Plugin {
  return {
    name: 'voice',
    title: '语音输入与朗读',
    about: '语音转文字（带术语校准）和文字转语音，给输入框、消息和成员使用。',
    group: '扩展',
    needs: ['entry', 'topics', 'members', 'messages'],
    start(ctx) {
      const entry = ctx.get('entry');
      const topics = ctx.get('topics');
      const members = ctx.get('members');
      const messages = ctx.get('messages');
      const cacheDir = home.path('data', ext?.id ?? 'voice', 'speech');

      const setting = <T>(key: string, fallback: T): T => {
        const v = ext?.config.get(key);
        return (v === undefined || v === null || v === '' ? fallback : v) as T;
      };
      const settings = (): Settings => ({
        asrProvider: setting('asrProvider', 'off'),
        asrModel: setting<string | undefined>('asrModel', undefined),
        whisperModel: expandHome(setting<string | undefined>('whisperModel', undefined)),
        whisperCli: expandHome(setting<string | undefined>('whisperCli', undefined)),
        language: setting<string | undefined>('language', 'zh'),
        terms: (setting<unknown>('terms', []) as unknown[]).map(String),
        glossary: setting('glossary', true),
        polish: setting('polish', false),
        polishModel: setting<string | undefined>('polishModel', undefined),
        ttsProvider: setting('ttsProvider', 'system'),
        ttsVoice: setting<string | undefined>('ttsVoice', undefined),
        ttsModel: setting<string | undefined>('ttsModel', undefined),
        ttsRate: setting<number | undefined>('ttsRate', undefined),
        autoRead: setting('autoRead', false),
        cloudKey: setting<string | undefined>('cloudKey', undefined),
      });

      // Cloud keys live on the key page; the settings name one.
      const resolveKey = opts.resolveKey ?? (async (name: string): Promise<ApiKey> => {
        const listed = await entry.invoke('keys.list', {}) as { id: string; name: string; protocol?: string }[];
        const hit = listed.find((k) => k.protocol && (k.name === name || k.id === name));
        if (!hit) throw new Error(`密钥页里没有名为「${name}」的 API 密钥`);
        const [key] = await ctx.runtime.serial('key.resolve', { id: hit.id });
        if (!key || !('apiKey' in key)) throw new Error(`密钥「${name}」没有可用的 API 密钥`);
        return key;
      });
      const env = (s: Settings): ProviderEnv => ({
        fetch: opts.fetch ?? fetch,
        exec: opts.exec ?? defaultExec,
        key: () => {
          if (!s.cloudKey) throw new Error('云端服务需要在插件设置里填「云端密钥」（密钥页里一条密钥的名字）');
          return resolveKey(s.cloudKey);
        },
      });

      const glossaryNow = (s: Settings) => buildGlossary(
        members.list().filter((m) => m.enabled !== false && m.kind !== 'plugin').map((m) => ({ name: m.name, handle: m.handle })),
        s.terms,
      );

      /** Speech to text, then the two calibration steps, each one switchable. */
      async function dictate(audio: Audio) {
        const s = settings();
        const glossary = glossaryNow(s);
        const raw = await transcribe({ audio, language: s.language || undefined, hints: glossary.words.slice(0, 80) },
          { provider: s.asrProvider, model: s.asrModel, whisperCli: s.whisperCli, whisperModel: s.whisperModel }, env(s));
        let text = raw;
        if (s.glossary) text = applyGlossary(text, glossary);
        if (s.polish && text.trim()) {
          text = await polish(text, glossary.words, { model: s.polishModel }, env(s));
          if (s.glossary) text = applyGlossary(text, glossary);
        }
        return { text, raw, provider: s.asrProvider, calibrated: { glossary: s.glossary, polish: s.polish } };
      }

      /** Text to speech, cached by what was said and how, so reading one message twice costs once. */
      async function voice(text: string): Promise<{ file: string; mime: string }> {
        const s = settings();
        const said = text.trim().slice(0, MAX_SPEAK);
        if (!said) throw new HttpError(400, '没有可朗读的文字');
        const how = { p: s.ttsProvider, v: s.ttsVoice, m: s.ttsModel, r: s.ttsRate };
        const hash = createHash('sha256').update(JSON.stringify([how, said])).digest('hex').slice(0, 24);
        mkdirSync(cacheDir, { recursive: true });
        for (const e of ['m4a', 'mp3']) {
          const hit = join(cacheDir, `${hash}.${e}`);
          if (existsSync(hit)) return { file: hit, mime: mimeOfExt(e) };
        }
        const audio = await speak({ text: said }, { provider: s.ttsProvider, voice: s.ttsVoice, model: s.ttsModel, rate: s.ttsRate }, env(s));
        const file = join(cacheDir, `${hash}.${audioExt(audio.mime)}`);
        writeFileSync(file, audio.bytes);
        return { file, mime: audio.mime };
      }

      const messageIn = (topic: Topic, id: string): Message => {
        const found = messages.get(id);
        if (!found || found.topicId !== topic.id) throw new HttpError(404, '这个主题里没有这条消息');
        return found;
      };
      const topicFile = (topic: Topic, path: string) => {
        const file = resolve(topic.dir, path);
        const rel = relative(topic.dir, file);
        if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new HttpError(400, '文件要在当前主题目录里');
        if (!existsSync(file)) throw new HttpError(404, `没有这个文件：${path}`);
        return file;
      };
      const saveInTopic = (topic: Topic, zone: 'attachments' | 'files', name: string, bytes: Buffer) => {
        const dir = join(topic.dir, zone);
        mkdirSync(dir, { recursive: true });
        const dot = name.lastIndexOf('.');
        const [stem, suffix] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
        let file = name;
        for (let n = 2; existsSync(join(dir, file)); n++) file = `${stem} (${n})${suffix}`;
        writeFileSync(join(dir, file), bytes);
        return `${zone}/${file}`;
      };
      const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');

      ctx.effect(entry.group('voice', '语音转文字（带术语校准）和文字转语音'));

      ctx.effect(entry.op({
        name: 'voice.transcribe',
        about: '把主题里的一段录音转成文字，并按成员名和术语表校准。返回校准后的文字和原始转写。',
        http: ['POST', `${API}/topics/:topicId/transcribe`],
        topic: 'topicId',
        agent: true,
        input: {
          type: 'object',
          properties: {
            topicId: describe(string, '录音所在的主题'),
            file: describe(string, '录音文件在主题目录里的相对路径，例如 attachments/voice.m4a'),
          },
          required: ['topicId', 'file'],
          additionalProperties: false,
        },
        async run({ topicId, file }: { topicId: string; file: string }) {
          const topic = requireTopic(topics, topicId);
          const path = topicFile(topic, file);
          return dictate({ bytes: readFileSync(path), mime: mimeOfExt(extname(path)) });
        },
        text: (r: { text: string; raw: string }) => (r.text === r.raw ? r.text : `${r.text}\n\n（原始转写：${r.raw}）`),
      }));

      ctx.effect(entry.op({
        name: 'voice.speak',
        about: '把一段文字或一条消息的结论读成音频，存进主题的 files/ 作为音频产物。返回文件路径。',
        http: ['POST', `${API}/topics/:topicId/speak`],
        topic: 'topicId',
        agent: true,
        input: {
          type: 'object',
          properties: {
            topicId: describe(string, '音频存放的主题'),
            text: describe(string, `要读的文字，最多 ${MAX_SPEAK} 字`),
            messageId: describe(string, '要读的消息编号；给了它就读这条消息的结论，不用再给 text'),
            name: describe(string, '文件名（不含扩展名），默认 speech-<时间>'),
          },
          required: ['topicId'],
          additionalProperties: false,
        },
        async run({ topicId, text, messageId, name }: { topicId: string; text?: string; messageId?: string; name?: string }) {
          const topic = requireTopic(topics, topicId);
          const said = messageId ? speechText(messageIn(topic, messageId)) : speechText(text ?? '');
          if (!said) throw new HttpError(400, '给 text 或 messageId 其中一个');
          const { file, mime } = await voice(said);
          const stem = basename(name || `speech-${stamp()}`).replace(/[\u0000-\u001f/\\]/g, '') || 'speech';
          const path = saveInTopic(topic, 'files', `${stem}.${audioExt(mime)}`, readFileSync(file));
          return { path, chars: said.length };
        },
        text: (r: { path: string; chars: number }) => `已生成音频 ${r.path}（${r.chars} 字）`,
      }));

      // The console: a recording arrives as it is, is kept with the topic's attachments, and comes back as words.
      ctx.effect(entry.route('POST', `${API}/topics/:topicId/dictate`, async ({ params, query, body }) => {
        const topic = requireTopic(topics, params.topicId!);
        if (!Buffer.isBuffer(body)) throw new HttpError(400, '录音要原样传（application/octet-stream）');
        if (!body.length) throw new HttpError(400, '录音是空的');
        if (body.length > MAX_AUDIO) throw new HttpError(413, '录音太长了');
        const mime = query.get('type') || 'audio/webm';
        const path = saveInTopic(topic, 'attachments', `voice-${stamp()}.${audioExt(mime)}`, body);
        return { ...(await dictate({ bytes: body, mime })), path };
      }));
      ctx.effect(entry.route('GET', `${API}/topics/:topicId/messages/:messageId/speech`, async ({ params, res }) => {
        const topic = requireTopic(topics, params.topicId!);
        const said = speechText(messageIn(topic, params.messageId!));
        if (!said) throw new HttpError(400, '这条消息没有可朗读的文字');
        const { file, mime } = await voice(said);
        const bytes = readFileSync(file);
        res.writeHead(200, { 'content-type': mime, 'cache-control': 'private, max-age=3600', 'content-length': bytes.length });
        res.end(bytes);
        return HANDLED;
      }));
      ctx.effect(entry.route('GET', `${API}/state`, () => {
        const s = settings();
        return { asr: s.asrProvider !== 'off', tts: s.ttsProvider !== 'off', autoRead: s.autoRead && s.ttsProvider !== 'off' };
      }));

      // Console fragment: the mic beside the composer's attach button, "read aloud" on the message bar.
      const fragment = (): ConsoleFragment => {
        const pdl = JSON.parse(readFileSync(new URL('./console/pdl.json', import.meta.url), 'utf8')) as ConsoleFragment;
        return { ...pdl, components: { module: readFileSync(new URL('./console/view.mjs', import.meta.url), 'utf8') } };
      };
      let registered: Services['console'] | undefined;
      let unregister: Disposer | undefined;
      const bindConsole = () => {
        const registry = ctx.runtime.has('console') ? ctx.get('console') : undefined;
        if (registry === registered) return;
        unregister?.();
        registered = registry;
        unregister = registry?.register(ctx.name, fragment());
      };
      ctx.on('plugin.changed', bindConsole);
      bindConsole();
      ctx.effect(() => unregister?.());
    },
  };
}

