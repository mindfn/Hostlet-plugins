import { readFile, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';

const RASTER_IMAGE = /\.(png|jpe?g|gif|webp|bmp)$/i;

export function isImageName(name: string): boolean {
  return RASTER_IMAGE.test(name);
}

export function sniffImageExt(bytes: Uint8Array, contentType?: string | null): string {
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return '.png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return '.jpg';
  if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return '.gif';
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return '.webp';
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return '.bmp';
  const mime = (contentType ?? '').split(';', 1)[0]?.trim().toLowerCase();
  if (mime === 'image/jpeg' || mime === 'image/jpg') return '.jpg';
  if (mime === 'image/gif') return '.gif';
  if (mime === 'image/webp') return '.webp';
  if (mime === 'image/bmp') return '.bmp';
  return '.png';
}

export class MediaSizeError extends Error {
  constructor(message: string) {
    super(message);
  }
}

export async function fetchBoundedBytes(url: string | URL, init: RequestInit, maxBytes: number): Promise<{ response: Response; bytes: Buffer }> {
  const response = await fetch(url, { ...init, redirect: 'error' });
  if (!response.ok) return { response, bytes: Buffer.alloc(0) };
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new MediaSizeError(`附件超过大小上限（${Math.round(maxBytes / (1024 * 1024))} MB）`);
  }
  if (!response.body) return { response, bytes: Buffer.alloc(0) };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new MediaSizeError(`附件超过大小上限（${Math.round(maxBytes / (1024 * 1024))} MB）`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return { response, bytes: Buffer.concat(chunks, total) };
}

export type TopicAttachmentResult =
  | { ok: true; name: string; data: Buffer }
  | { ok: false; name: string; reason: string };

export async function readTopicAttachment(topicDir: string, relPath: string, maxBytes: number): Promise<TopicAttachmentResult> {
  const name = basename(relPath);
  if (!name || relPath !== `attachments/${name}`) return { ok: false, name: name || 'file', reason: '附件路径无效' };
  const full = join(topicDir, relPath);
  let info;
  try {
    info = await stat(full);
  } catch {
    return { ok: false, name, reason: '附件文件不存在' };
  }
  if (!info.isFile()) return { ok: false, name, reason: '附件不是普通文件' };
  if (info.size > maxBytes) return { ok: false, name, reason: `超过大小上限（${Math.round(maxBytes / (1024 * 1024))} MB）` };
  return { ok: true, name, data: await readFile(full) };
}
