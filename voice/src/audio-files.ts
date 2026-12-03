import { randomUUID } from 'node:crypto';
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { HttpError, parseResource, readJson, topicPathResource, type Messages, type Topic } from 'hostlet/sdk';
import { mimeOfExt } from './providers.ts';

export const recordingId = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;
export const MAX_AUDIO_BYTES = 25 * 1024 ** 2;
const RECORDING_PREFIX = 'tmp/voice/recording-';
function recordingPath(id: string) { return RECORDING_PREFIX + id + '.wav'; }

const belongs = (root: string, file: string) => {
  const rel = relative(root, file);
  return !!rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
};
export function readRecording(topic: Topic, name: string) {
  const ref = name.startsWith('res:') ? parseResource(name) : undefined;
  if (name.startsWith('res:') && (ref?.kind !== 'topic' || ref.topicId !== topic.id)) throw new HttpError(400, '音频资源应来自当前主题');
  const path = ref?.kind === 'topic' ? ref.path : name;
  const zone = path.split('/')[0];
  const recorded = path.startsWith(RECORDING_PREFIX) && path.endsWith('.wav') && recordingId.test(path.slice(RECORDING_PREFIX.length, -4));
  if (!recorded && zone !== 'attachments' && zone !== 'artifacts') throw new HttpError(400, '请选择当前主题的临时录音或主题目录 attachments/、artifacts/ 里的音频');
  const root = realpathSync(topic.dir), file = resolve(root, path), area = join(root, recorded ? 'tmp/voice' : zone!);
  if (!belongs(area, file) || !existsSync(file)) throw new HttpError(404, '这个主题目录里没有这段录音');
  const real = realpathSync(file);
  if (!belongs(area, real) || (recorded && real !== file)) throw new HttpError(400, '音频超出当前主题目录');
  const stat = statSync(real);
  if (!stat.isFile() || stat.size === 0 || stat.size > MAX_AUDIO_BYTES) throw new HttpError(400, '音频为空或超过 25 MiB');
  const mime = mimeOfExt(extname(file));
  if (!mime.startsWith('audio/')) throw new HttpError(400, '请选择 WAV、M4A、MP3、WebM 等音频文件');
  const bytes = readFileSync(real);
  const head = bytes.toString('latin1', 0, 12);
  const valid = mime === 'audio/wav' ? head.startsWith('RIFF') && head.endsWith('WAVE') :
    mime === 'audio/aiff' ? head.startsWith('FORM') && /AIF[FC]$/.test(head) :
    mime === 'audio/webm' ? bytes.length >= 4 && bytes.readUInt32BE(0) === 0x1a45dfa3 :
    mime === 'audio/mp4' ? head.slice(4, 8) === 'ftyp' : mime === 'audio/ogg' ? head.startsWith('OggS') :
    (mime === 'audio/mpeg' && head.startsWith('ID3')) || (bytes[0] === 0xff && ((bytes[1] || 0) & 0xe0) === 0xe0);
  if (!valid) throw new HttpError(400, '文件内容与标注的音频格式不符');
  return { bytes, mime };
}
export function saveRecording(topic: Topic, id: string, rate: number, chunks: Buffer[], size: number) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(size + 36, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(size, 40);
  const path = recordingPath(id);
  const bytes = Buffer.concat([header, ...chunks], size + header.length);
  const file = join(destination(topic, 'tmp/voice'), basename(path));
  writeAtomic(file, bytes);
  return { path, resource: topicPathResource(topic.id, path), audio: { bytes, mime: 'audio/wav' } };
}

function writeAtomic(file: string, content: string | Buffer) {
  const stage = file + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(stage, content, { flag: 'wx' });
    renameSync(stage, file);
  } finally { rmSync(stage, { force: true }); }
}

export function attachRecording(topic: Topic, id: string, messages: Messages) {
  const source = recordingPath(id), { bytes } = readRecording(topic, source);
  const index = join(topic.dir, dirname(source), 'attachment-names.json');
  const names = readJson<Record<string, string>>(index, {});
  let name = names[id];
  const previous = name ?? basename(source);
  const path = 'attachments/' + previous;
  if (existsSync(join(topic.dir, path))) {
    if (!readRecording(topic, path).bytes.equals(bytes)) throw new HttpError(409, '同名附件的内容与录音不一致');
    return { name: previous, path, size: bytes.length };
  }

  if (!name) {
    const reserved = new Set(Object.values(names));
    let number = 1;
    do { name = '录音' + number++ + '.wav'; }
    while (reserved.has(name) || messages.attachment(topic.id, 'attachments/' + name)?.file);
    // Remember the association before publishing so a retry or plugin reload uses the same name.
    names[id] = name;
    writeAtomic(index, JSON.stringify(names));
  }
  const saved = messages.saveAttachment(topic.id, name, bytes);
  if (saved.name !== name) {
    names[id] = saved.name;
    writeAtomic(index, JSON.stringify(names));
  }
  return saved;
}
export function destination(topic: Topic, folder: 'artifacts/voice' | 'tmp/voice') {
  const root = realpathSync(topic.dir), directory = join(root, folder);
  for (const target of [join(root, folder.split('/')[0]!), directory]) {
    if (existsSync(target) && realpathSync(target) !== target) throw new HttpError(400, '音频输出目录必须在当前主题中');
    mkdirSync(target, { recursive: true });
  }
  return directory;
}
export function publishAudio(topic: Topic, cached: string, name: string, preview: boolean, mime: string, chars: number) {
  let path = 'tmp/voice/' + basename(cached);
  if (!preview) {
    const stem = basename(name).replace(/[\u0000-\u001f/\\]/g, '').slice(0, 100) || 'speech';
    const folder = destination(topic, 'artifacts/voice');
    for (let n = 1; ; n++) {
      const leaf = stem + (n === 1 ? '' : ' (' + n + ')') + extname(cached);
      try { copyFileSync(cached, join(folder, leaf), constants.COPYFILE_EXCL); path = 'artifacts/voice/' + leaf; break; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
  }
  return { path, chars, resource: topicPathResource(topic.id, path), mime, size: statSync(cached).size };
}
