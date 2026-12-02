import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { HttpError, parseResource, topicPathResource, type Topic } from 'hostlet/sdk';
import { mimeOfExt } from './providers.ts';

const belongs = (root: string, file: string) => {
  const rel = relative(root, file);
  return !!rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
};
export function readRecording(topic: Topic, name: string) {
  const ref = name.startsWith('res:') ? parseResource(name) : undefined;
  if (name.startsWith('res:') && (ref?.kind !== 'topic' || ref.topicId !== topic.id)) throw new HttpError(400, '音频资源应来自当前主题');
  const path = ref?.kind === 'topic' ? ref.path : name;
  const zone = path.split('/')[0];
  if (!zone || !['attachments', 'artifacts'].includes(zone) || isAbsolute(path)) throw new HttpError(400, '请选择主题目录 attachments/ 或 artifacts/ 里的音频');
  const root = realpathSync(topic.dir), file = resolve(root, path), area = join(root, zone);
  if (!belongs(area, file) || !existsSync(file)) throw new HttpError(404, '这个主题目录里没有这段录音');
  const real = realpathSync(file);
  if (!belongs(area, real)) throw new HttpError(400, '音频超出当前主题目录');
  const stat = statSync(real);
  if (!stat.isFile() || stat.size === 0 || stat.size > 25 * 1024 ** 2) throw new HttpError(400, '音频为空或超过 25 MiB');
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
