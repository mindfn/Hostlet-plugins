import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isImageName, readTopicAttachment, sniffImageExt } from './im-media.mts';

test('sniffImageExt detects magic bytes and falls back to content-type or png', () => {
  assert.equal(sniffImageExt(Buffer.from('89504e470d0a1a0a', 'hex')), '.png');
  assert.equal(sniffImageExt(Buffer.from('ffd8ffe00010', 'hex')), '.jpg');
  assert.equal(sniffImageExt(Buffer.from('474946383961', 'hex')), '.gif');
  assert.equal(sniffImageExt(Buffer.from('524946460000000057454250', 'hex')), '.webp');
  assert.equal(sniffImageExt(Buffer.from('424d0000', 'hex')), '.bmp');
  assert.equal(sniffImageExt(Buffer.from('0000', 'hex'), 'image/jpeg; charset=binary'), '.jpg');
  assert.equal(sniffImageExt(Buffer.from('0000', 'hex')), '.png');
});

test('isImageName accepts raster images and excludes svg/documents', () => {
  for (const name of ['a.png', 'B.JPG', 'c.jpeg', 'd.gif', 'e.webp', 'f.bmp']) assert.equal(isImageName(name), true);
  for (const name of ['a.svg', 'b.pdf', 'c.opus', 'README']) assert.equal(isImageName(name), false);
});

test('readTopicAttachment validates topic attachments path, existence and size limit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'im-media-'));
  try {
    mkdirSync(join(dir, 'attachments'), { recursive: true });
    writeFileSync(join(dir, 'attachments', 'ok.txt'), 'hello');
    writeFileSync(join(dir, 'attachments', 'big.bin'), Buffer.alloc(16));
    const ok = await readTopicAttachment(dir, 'attachments/ok.txt', 10);
    assert.deepEqual(ok, { ok: true, name: 'ok.txt', data: Buffer.from('hello') });
    assert.equal((await readTopicAttachment(dir, '../secret.txt', 10)).ok, false);
    assert.equal((await readTopicAttachment(dir, 'files/ok.txt', 10)).ok, false);
    assert.equal((await readTopicAttachment(dir, 'attachments/missing.txt', 10)).ok, false);
    assert.equal((await readTopicAttachment(dir, 'attachments/big.bin', 10)).ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
