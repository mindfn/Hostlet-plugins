import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpError, OWNER_ID, messageGist, requireTopic, type ApiKey, type Caller, type ExternalPluginContext,
  type Home, type Message, type Plugin, type Setting, type Topic } from 'hostlet/sdk';
import { applyGlossary, buildGlossary, type GlossaryRecord } from './src/glossary.ts';
import { audioExt, defaultExec, mimeOfExt, openaiLive, OPENAI_LIVE_RATE, polish, speak, transcribe,
  type Audio, type Exec, type Fetch, type ProviderEnv, type LiveTranscription } from './src/providers.ts';
import { speechText } from './src/speech-text.ts';
import { destination, publishAudio, readRecording } from './src/audio-files.ts';
import { LocalModels, type Service } from './src/local-models.ts';
import { vendorOf } from './src/cloud.ts';
import { NativeSpeech } from './src/native.ts';
import { VoiceManagement } from './src/management.ts';
import { API, registerPanel } from './src/panel-api.ts';
import { registerRecordings } from './src/recordings.ts';

const str = { type: 'string' } as const;
const MAX_TEXT = 4000;
export interface VoiceOptions { fetch?: Fetch; exec?: Exec; resolveKey?: (id: string) => Promise<ApiKey> }
type SpeakInput = { topicId: string; text?: string; messageId?: string; sourceMessageId?: string; name?: string; purpose?: string };

function protectedWords(text: string) {
  return (text.match(/@[\w-]+|\d+(?:[.,]\d+)*|[零〇一二三四五六七八九十百千万两]+(?:点[零〇一二三四五六七八九]+)?|不要|不用|不能|未|没|别|不/gu) || []).join('|');
}
export default function voicePlugin(home: Home, ext?: ExternalPluginContext, opts: VoiceOptions = {}): Plugin {
  return {
    name: 'voice', title: '语音输入与朗读', group: '扩展', needs: ['entry', 'topics', 'members', 'messages', 'push'],
    start(ctx) {
      const entry = ctx.get('entry'), members = ctx.get('members'), topics = ctx.get('topics'), messages = ctx.get('messages');
      const memory = new Map<string, Setting>();
      const config: ExternalPluginContext['config'] = ext?.config ?? { get: (k: string) => memory.get(k), all: () => Object.fromEntries(memory),
        set(k: string, value: Setting | null) { if (value === null) memory.delete(k); else memory.set(k, value); },
        declare: () => () => {}, applyOperation: async () => ({ saved: true, scope: 'plugin:voice' }) };
      const read = <T>(name: string, fallback: T) => (config.get(name) ?? fallback) as T;
      const local = new LocalModels(home.path('data', 'voice', 'models'),
        () => ctx.get('push').send('voice.settings.changed', { stop: false }));
      const native = new NativeSpeech(home.path('data', 'voice', 'native'), opts.exec);
      const manager = new VoiceManagement(config, members, local, native,
        () => entry.invoke('keys.list', {}) as Promise<{ id: string; protocol?: string }[]>);
      ctx.effect(() => local.close());
      if (ext) ctx.hook('skills.dirs', () => join(ext.dir, 'skills'));

      async function resolveKey(id: string, provider: string) {
        if (!id) throw new HttpError(409, '请在语音设置中为所选服务商选择 API 密钥');
        const resolved = opts.resolveKey ? await opts.resolveKey(id) : (await ctx.runtime.serial('key.resolve', { id }))[0];
        if (!resolved || !('apiKey' in resolved) || vendorOf(resolved.protocol) !== vendorOf(provider)) {
          throw new HttpError(409, '所选密钥已移除或与服务商不匹配，请在语音设置中重新选择');
        }
        return resolved;
      }
      function environment(service: Service, provider: string) {
        const keyId = manager.keyId(service, provider);
        let lookup: Promise<ApiKey> | undefined;
        return { keyId, key: () => lookup ??= resolveKey(keyId, provider), exec: opts.exec ?? defaultExec, fetch: opts.fetch ?? fetch };
      }
      async function dictation() {
        const provider = await manager.effective('asr');
        if (provider === 'off') throw new HttpError(409, '语音转文字没有开启，请到「设置 → 语音」选择服务');
        const useTerms = manager.enabled('polish') && read('glossary', true);
        const terms = buildGlossary(members.list().filter(m => m.enabled && m.kind === 'agent'),
          read<GlossaryRecord[]>('glossaryRecords', []));
        const hints = useTerms ? terms.words.slice(0, 80) : [];
        const language = read('language', 'zh');
        const expand = (p: string) => p.replace(/^~(?=[/\\])/, process.env.HOME || '');
        const asr = provider === 'openai-live' ? { provider: 'openai', model: 'gpt-transcribe' } :
          { provider, model: read('asrModel', ''), whisperCli: expand(read('whisperCli', 'whisper-cli')),
            whisperModel: expand(read('whisperModel', '')) };
        const polishProvider = manager.selected('polish');
        const polishModel = read('polishModel', '');
        const asrEnv = environment('asr', provider), polishEnv = environment('polish', polishProvider);
        return {
          provider, language, hints, asrEnv,
          async recognize(audio: Audio) {
            if (provider === 'apple') return native.transcribe(audio, language);
            if (local.model(provider)) return (await local.infer(provider, { audio, language, hints })).text;
            return transcribe({ audio, language, hints }, asr, asrEnv);
          },
          async calibrate(raw: string) {
            let text = useTerms ? applyGlossary(raw, terms) : raw;
            let warning = '', polished = false;
            if (polishProvider !== 'off' && text.trim()) {
              const signal = AbortSignal.timeout(12_000);
              try {
                const result = local.model(polishProvider)
                  ? (await local.infer(polishProvider, { text: '只校正错字、标点和断句。保留点名、数字、否定，只返回原文的修订。\n' + text }, signal)).text
                  : await polish(text, hints, { model: polishModel }, { ...polishEnv,
                    fetch: (url, init) => polishEnv.fetch(url, { ...init, signal }) });
                if (!result.trim() || protectedWords(result) !== protectedWords(text)) throw Error('润色改变了点名、数字或否定，或未返回文字');
                text = result.trim(); polished = true;
              } catch (error) { warning = '已保留润色前的文字：' + (error as Error).message; }
            }
            return { raw, text, provider, calibrated: { glossary: useTerms, polish: polished }, ...(warning && { warning }) };
          },
        };
      }

      async function synthesize(text: string, provider: string, voice: string, env: ProviderEnv = environment('tts', provider)): Promise<Audio> {
        if (provider === 'off') throw new HttpError(409, '朗读已停用，请到「设置 → 语音」启用');
        if (local.model(provider)) {
          const result = await local.infer(provider, { text, voice });
          return { bytes: result.audio!, mime: 'audio/wav' };
        }
        if (provider === 'sapi') return native.windowsSpeak(text, voice);
        return speak({ text }, { provider, voice, model: read('ttsModel', ''), rate: read('ttsRate', 0) || undefined }, env);
      }

      const pending = new Map<string, Promise<{ file: string; mime: string }>>();
      async function cached(topic: Topic, text: string, member?: string) {
        const provider = await manager.effective('tts');
        if (provider === 'off') throw new HttpError(409, '朗读已停用');
        const voice = await manager.resolvedVoice(provider, member);
        const env = environment('tts', provider);
        const connection = vendorOf(provider) ? [env.keyId, (await env.key()).endpoint || ''] : [];
        const identity = [provider, voice, read('ttsModel', ''), read('ttsRate', 0), text, ...connection];
        const digest = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
        const base = join(destination(topic, 'tmp/voice'), digest);
        for (const suffix of ['m4a', 'mp3', 'wav']) {
          if (lstatSync(base + '.' + suffix, { throwIfNoEntry: false })?.isFile()) return { file: base + '.' + suffix, mime: mimeOfExt(suffix) };
        }
        let task = pending.get(base);
        if (!task) {
          task = synthesize(text, provider, voice, env).then(audio => {
            const file = base + '.' + audioExt(audio.mime), stage = base + '.' + randomUUID() + '.tmp';
            try { writeFileSync(stage, audio.bytes, { flag: 'wx' }); renameSync(stage, file); }
            finally { rmSync(stage, { force: true }); }
            return { file, mime: audio.mime };
          }).finally(() => pending.delete(base));
          pending.set(base, task);
        }
        return task;
      }
      function topicFor(id: string, caller?: Caller) {
        if (caller?.member && caller.topicId !== id) throw new HttpError(403, '成员只能处理当前主题的音频');
        return requireTopic(topics, id);
      }
      function visible(topic: Topic, id: string, caller?: Caller): Message {
        const message = messages.forMember(caller?.member?.id ?? OWNER_ID).get(id);
        if (!message || message.topicId !== topic.id) throw new HttpError(404, '这个主题里没有这条可见消息');
        return message;
      }
      async function speakFor(input: SpeakInput, caller?: Caller) {
        const topic = topicFor(input.topicId, caller);
        const sourceId = input.messageId || input.sourceMessageId;
        const message = sourceId ? visible(topic, sourceId, caller) : undefined;
        if (input.sourceMessageId && (input.purpose !== 'preview' || input.messageId || !message || input.text !== messageGist(message))) {
          throw new HttpError(400, '自动朗读需要当前消息的原始结论');
        }
        const raw = input.messageId && message ? speechText(message) : speechText(input.text || '');
        if (!raw) throw new HttpError(400, '请填写要读的文字或消息编号');
        const said = [...raw].slice(0, MAX_TEXT).join('');
        const author = message?.from?.kind === 'member' ? message.from.id : message ? undefined : caller?.member?.id;
        const { file, mime } = await cached(topic, said, author);
        return publishAudio(topic, file, input.name || 'speech-' + Date.now(), input.purpose === 'preview', mime, [...said].length);
      }
      ctx.effect(entry.group('voice', '主题语音输入、朗读与服务设置'));
      registerRecordings(ctx, API + '/topics/:topicId/recordings', async publish => {
        const job = await dictation();
        const rate = job.provider === 'openai-live' ? OPENAI_LIVE_RATE : 16000;
        let stream: LiveTranscription | undefined;
        if (job.provider === 'apple') stream = await native.stream(job.language, rate, publish).catch(() => undefined);
        else if (job.provider === 'openai-live') stream = await openaiLive(job.language, job.hints, job.asrEnv, publish);
        return {
          rate, stream,
          async transcribe(audio) {
            let raw: string;
            if (!stream) raw = await job.recognize(audio);
            else if (job.provider === 'apple') raw = await stream.finish().catch(() => job.recognize(audio));
            else raw = await stream.finish();
            return job.calibrate(raw);
          },
        };
      });
      ctx.effect(entry.op({
        name: 'voice.transcribe', about: '转写当前主题的录音，返回原文和校准结果', topic: 'topicId', agent: true,
        http: ['POST', API + '/topics/:topicId/transcribe'],
        input: { type: 'object', properties: { topicId: str, file: str }, required: ['topicId', 'file'], additionalProperties: false },
        async run({ topicId, file }: { topicId: string; file: string }, caller) {
          const audio = readRecording(topicFor(topicId, caller), file);
          const job = await dictation();
          return job.calibrate(await job.recognize(audio));
        },
        text: (v: { text: string; raw: string; warning?: string }) => [v.text, v.warning, v.text !== v.raw && '原始转写：' + v.raw].filter(Boolean).join('\n'),
      }));
      ctx.effect(entry.op({
        name: 'voice.speak', about: '按作者声线朗读文字或消息，生成当前主题的音频产物', topic: 'topicId', agent: true,
        http: ['POST', API + '/topics/:topicId/speak'],
        input: { type: 'object', properties: { topicId: str, text: str, messageId: str, sourceMessageId: str, name: str,
          purpose: { type: 'string', enum: ['work', 'preview'] } }, required: ['topicId'], additionalProperties: false },
        run: speakFor, text: (v: { path: string; chars: number }) => '已生成音频 ' + v.path + '（' + v.chars + ' 字）',
      }));
      registerPanel(ctx, manager, config, (p, v) => synthesize('语音服务已就绪，草稿等你确认后再发送。', p, v));
      ctx.effect(entry.route('GET', API + '/state', async () => ({
        asr: await manager.effective('asr') !== 'off', tts: await manager.effective('tts') !== 'off', autoRead: read('autoRead', false),
      })));
    },
  };
}
