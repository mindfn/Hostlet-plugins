import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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

test('readTopicAttachment validates alias, resolved path, symlinks, special files and size limit without throwing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'im-media-'));
  const outside = mkdtempSync(join(tmpdir(), 'im-media-out-'));
  try {
    mkdirSync(join(dir, 'attachments', 'nested'), { recursive: true });
    const okPath = join(dir, 'attachments', 'ok.txt');
    const exactPath = join(dir, 'attachments', 'exact.bin');
    const bigPath = join(dir, 'attachments', 'big.bin');
    const outsideOriginal = join(outside, 'notes.txt');
    const linkPath = join(dir, 'attachments', 'link.txt');
    writeFileSync(okPath, 'hello');
    writeFileSync(exactPath, Buffer.alloc(10, 0x41));
    writeFileSync(bigPath, Buffer.alloc(11, 0x42));
    writeFileSync(outsideOriginal, 'v1-live');
    symlinkSync(outsideOriginal, linkPath);

    const ok = await readTopicAttachment(okPath, 'attachments/ok.txt', 10);
    assert.deepEqual(ok, { ok: true, name: 'ok.txt', data: Buffer.from('hello') });
    const exact = await readTopicAttachment(exactPath, 'attachments/exact.bin', 10);
    assert.deepEqual(exact, { ok: true, name: 'exact.bin', data: Buffer.alloc(10, 0x41) });

    // Local original outside topicDir keeps the topic alias name and follows live edits.
    const liveV1 = await readTopicAttachment(outsideOriginal, 'attachments/notes (2).txt', 16);
    assert.deepEqual(liveV1, { ok: true, name: 'notes (2).txt', data: Buffer.from('v1-live') });
    writeFileSync(outsideOriginal, 'v2-edited');
    const liveV2 = await readTopicAttachment(outsideOriginal, 'attachments/notes (2).txt', 16);
    assert.deepEqual(liveV2, { ok: true, name: 'notes (2).txt', data: Buffer.from('v2-edited') });

    assert.equal((await readTopicAttachment(okPath, '../secret.txt', 10)).ok, false);
    assert.equal((await readTopicAttachment(okPath, 'files/ok.txt', 10)).ok, false);
    assert.equal((await readTopicAttachment(okPath, 'attachments/..', 10)).ok, false);
    assert.equal((await readTopicAttachment(undefined, 'attachments/missing.txt', 10)).ok, false);
    assert.equal((await readTopicAttachment('relative/ok.txt', 'attachments/ok.txt', 10)).ok, false);
    assert.equal((await readTopicAttachment(join(dir, 'attachments', 'missing.txt'), 'attachments/missing.txt', 10)).ok, false);
    assert.equal((await readTopicAttachment(bigPath, 'attachments/big.bin', 10)).ok, false);
    assert.equal((await readTopicAttachment(join(dir, 'attachments', 'nested'), 'attachments/nested', 10)).ok, false);

    const fileLink = await readTopicAttachment(linkPath, 'attachments/link.txt', 10);
    assert.equal(fileLink.ok, false);
    assert.match(fileLink.reason, /符号链接/);

    if (process.platform !== 'win32') {
      const fifo = join(dir, 'attachments', 'pipe.fifo');
      execFileSync('mkfifo', [fifo]);
      const fifoRes = await readTopicAttachment(fifo, 'attachments/pipe.fifo', 10);
      assert.equal(fifoRes.ok, false);
      assert.match(fifoRes.reason, /普通文件/);
    }

    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const locked = join(dir, 'attachments', 'locked.txt');
      writeFileSync(locked, 'nope');
      chmodSync(locked, 0o000);
      try {
        const res = await readTopicAttachment(locked, 'attachments/locked.txt', 10);
        assert.equal(res.ok, false);
        assert.match(res.reason, /无法读取/);
      } finally {
        chmodSync(locked, 0o600);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
