import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { HttpError, requireTopic, type Ctx } from 'hostlet/sdk';
import { MAX_AUDIO_BYTES, readRecording, recordingId, recordingPath, saveRecording } from './audio-files.ts';
import type { Audio, LiveTranscription } from './providers.ts';

type Dictation<T> = { rate: number; stream?: LiveTranscription; transcribe(audio: Audio): Promise<T> };
type Result<T> = { path: string; resource: string; transcript?: T; error?: string };
type Recording<T> = {
  topicId: string;
  dictation: Dictation<T>;
  chunks: Buffer[];
  bytes: number;
  expires: number;
  finished?: Promise<Result<T> | null>;
};
const IDLE_MS = 120_000;
const MAX_ACTIVE_SESSIONS = 4;
const MAX_CHUNKS = 8192;

export function registerRecordings<T>(ctx: Ctx, path: string,
  open: (publish: (text: string) => void) => Promise<Dictation<T>>) {
  const entry = ctx.get('entry'), topics = ctx.get('topics'), messages = ctx.get('messages'), push = ctx.get('push');
  const sessions = new Map<string, Recording<T>>();
  let starting = 0, unloaded = false;
  const expire = () => Date.now() + IDLE_MS;
  function close(id: string, recording: Recording<T>) {
    sessions.delete(id);
    recording.dictation.stream?.cancel();
  }
  const sweep = setInterval(() => {
    for (const [id, recording] of sessions) if (recording.expires <= Date.now()) close(id, recording);
  }, IDLE_MS / 4).unref();
  ctx.effect(() => {
    unloaded = true;
    clearInterval(sweep);
    for (const [id, recording] of sessions) close(id, recording);
  });

  function activeTopic(id: string) {
    const topic = requireTopic(topics, id);
    if (topic.archivedAt !== null) throw new HttpError(409, '主题已归档');
    return topic;
  }
  function find(topicId: string, id: string) {
    const recording = sessions.get(id);
    if (!recording || recording.topicId !== topicId) throw new HttpError(404, '录音会话已结束');
    return recording;
  }

  ctx.effect(entry.route('POST', path, async ({ params }) => {
    const topicId = activeTopic(params.topicId!).id;
    const active = [...sessions.values()].filter(r => !r.finished || r.expires === Infinity).length;
    if (active + starting >= MAX_ACTIVE_SESSIONS) throw new HttpError(409, '录音会话过多，请稍后再试');
    const id = randomUUID();
    starting++;
    try {
      const dictation = await open(text => {
        if (sessions.has(id)) push.send('voice.recording.partial', { id, text });
      });
      if (unloaded) {
        dictation.stream?.cancel();
        throw new HttpError(409, '语音插件已停用');
      }
      sessions.set(id, { topicId, dictation, chunks: [], bytes: 0, expires: expire() });
      return { id, rate: dictation.rate };
    } finally { starting--; }
  }, { maxBody: 1024 }));

  const session = path + '/:id';
  ctx.effect(entry.route('POST', session + '/chunk', ({ params, query, body }) => {
    const recording = find(params.topicId!, params.id!);
    const chunk = recording.chunks.length, seq = Number(query.get('seq') ?? NaN);
    if (recording.finished) throw new HttpError(409, '录音已结束');
    if (!Number.isInteger(seq) || seq < 0 || seq > chunk || !Buffer.isBuffer(body) || !body.length || body.length % 2) {
      throw new HttpError(400, '录音分块无效或顺序不正确');
    }
    recording.expires = expire();
    if (seq < chunk) {
      if (!recording.chunks[seq]!.equals(body)) throw new HttpError(409, '录音分块内容不一致');
      return { ok: true };
    }
    if (chunk >= MAX_CHUNKS || recording.bytes + body.length + 44 > MAX_AUDIO_BYTES) throw new HttpError(413, '录音超过长度限制');
    recording.chunks.push(body);
    recording.bytes += body.length;
    recording.dictation.stream?.write(body);
    return { ok: true };
  }, { maxBody: 32 * 1024 }));

  ctx.effect(entry.route('POST', session + '/finish', ({ params }) => {
    const topic = activeTopic(params.topicId!), id = params.id!;
    const recording = find(topic.id, id);
    if (recording.finished) return recording.finished;
    if (!recording.bytes) {
      close(id, recording);
      return null;
    }
    const { path, resource, audio } = saveRecording(topic, id, recording.dictation.rate, recording.chunks, recording.bytes);
    recording.chunks = [];
    recording.expires = Infinity;
    recording.finished = recording.dictation.transcribe(audio)
      .then(transcript => ({ path, resource, transcript }), error => ({ path, resource, error: (error as Error).message }))
      .finally(() => { recording.expires = expire(); });
    return recording.finished;
  }, { maxBody: 1024 }));

  ctx.effect(entry.route('DELETE', session, ({ params }) => {
    const id = params.id!, recording = sessions.get(id);
    if (recording && recording.topicId === params.topicId && !recording.finished) close(id, recording);
  }));

  ctx.effect(entry.route('POST', session + '/attachment', ({ params }) => {
    const topic = activeTopic(params.topicId!), id = params.id!;
    if (!recordingId.test(id)) throw new HttpError(400, '无效的录音编号');
    const source = recordingPath(id), { bytes } = readRecording(topic, source);
    const name = basename(source), path = 'attachments/' + name;
    if (existsSync(join(topic.dir, path))) {
      if (!readRecording(topic, path).bytes.equals(bytes)) throw new HttpError(409, '同名附件的内容与录音不一致');
      return { name, path, size: bytes.length };
    }
    return messages.saveAttachment(topic.id, name, bytes);
  }, { maxBody: 1024 }));
}
