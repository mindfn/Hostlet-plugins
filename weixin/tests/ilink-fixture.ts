import assert from 'node:assert/strict';
import { createDecipheriv } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

export const peer = 'test-owner@im.wechat';
export const token = 'fixture-bot-token';
export const pin = '246810';
export const inbound = (id: string, text: string, context: string, extra: object = {}) => ({
  message_id: id, from_user_id: peer, message_type: 1, message_state: 2, context_token: context,
  item_list: [{ type: 1, text_item: { text } }], ...extra,
});

interface SentItem {
  type?: number;
  text_item?: { text: string };
  image_item?: { media: { encrypt_query_param: string; aes_key: string; encrypt_type: number }; mid_size: number };
  file_item?: { media: { encrypt_query_param: string; aes_key: string; encrypt_type: number }; file_name: string; len?: string };
}

interface Sent {
  client_id: string;
  to_user_id: string;
  context_token: string;
  item_list: SentItem[];
}

type SendResponse = { ret?: number; errcode?: number; errmsg?: string } | number | 'disconnect' | 'timeout' | 'truncated' | 'without-receipt';

export async function ilinkFixture() {
  const realFetch = globalThis.fetch;
  const cursors: string[] = [];
  const attempts: Sent[] = [];
  const sent: Sent[] = [];
  const receipts = new Map<string, string>();
  const batches = new Map<string, { cursor: string; messages: ReturnType<typeof inbound>[] }>();
  const sendResponses = new Map<string, SendResponse | SendResponse[]>();
  const cdnFiles = new Map<string, Buffer>();
  const cdnHooks = new Map<string, () => Promise<void> | void>();
  const uploaded = new Map<string, { mediaType: number; plaintext: Buffer }>();
  const pendingUploads = new Map<string, { aeskey: string; mediaType: number }>();
  const faults: unknown[] = [];
  let paused = false;
  let expired = false;
  let scans = 0;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://fixture');
    function json(value: unknown) {
      const encoded = JSON.stringify(value).replace(/"(message_id|svr_id)":"(\d+)"/g, '"$1":$2');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(encoded);
    }
    try {
      const content = [];
      for await (const chunk of req) content.push(chunk);
      const raw = Buffer.concat(content);
      if (url.pathname === '/c2c/download') {
        const param = url.searchParams.get('encrypted_query_param') ?? '';
        await cdnHooks.get(param)?.();
        const bytes = cdnFiles.get(param);
        if (!bytes) return res.writeHead(404).end();
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        return res.end(bytes);
      }
      if (url.pathname === '/c2c/upload') {
        const filekey = url.searchParams.get('filekey') ?? '';
        const meta = pendingUploads.get(filekey);
        assert.ok(meta, 'getuploadurl preceded CDN upload');
        const decipher = createDecipheriv('aes-128-ecb', Buffer.from(meta.aeskey, 'hex'), null);
        const plaintext = Buffer.concat([decipher.update(raw), decipher.final()]);
        const downloadParam = 'dl_' + filekey;
        uploaded.set(downloadParam, { mediaType: meta.mediaType, plaintext });
        res.writeHead(200, { 'x-encrypted-param': downloadParam });
        return res.end();
      }
      const body = raw.length ? JSON.parse(raw.toString()) : undefined;
      assert.equal(req.headers['ilink-app-id'], 'bot');
      switch (url.pathname) {
        case '/ilink/bot/get_bot_qrcode':
          assert.equal(req.method, 'POST');
          assert.equal(req.headers.authorization, undefined);
          assert.deepEqual(body, { local_token_list: [] });
          return json({ qrcode: 'fixture-challenge', qrcode_img_content: 'https://liteapp.weixin.qq.com/q/fixture' });
        case '/ilink/bot/get_qrcode_status':
          assert.equal(req.method, 'GET');
          assert.equal(url.searchParams.get('qrcode'), 'fixture-challenge');
          if (url.searchParams.get('verify_code') === pin) {
            return json({
              status: 'confirmed', bot_token: token, ilink_bot_id: 'fixture@im.bot',
              ilink_user_id: peer, baseurl: 'https://api.weixin.qq.com',
            });
          }
          scans++;
          if (scans === 1) return json({ status: 'wait' });
          if (scans === 2) return json({ status: 'scaned_but_redirect', redirect_host: 'api.weixin.qq.com' });
          if (scans === 3) await delay(1_500); // Let the browser display the QR before asking for the PIN.
          return json({ status: 'scaned_but_need_verifycode' });
        case '/ilink/bot/getupdates': {
          assert.equal(req.headers.authorization, 'Bearer ' + token);
          await delay(65);
          if (expired) return json({ ret: 0, errcode: -14 });
          const cursor = body.get_updates_buf as string;
          cursors.push(cursor);
          const batch = batches.get(cursor);
          return json({ ret: 0, msgs: batch?.messages ?? [], get_updates_buf: batch?.cursor ?? cursor });
        }
        case '/ilink/bot/getuploadurl': {
          assert.equal(req.headers.authorization, 'Bearer ' + token);
          assert.equal(body.to_user_id, peer);
          pendingUploads.set(body.filekey, { aeskey: body.aeskey, mediaType: body.media_type });
          return json({ ret: 0, upload_param: 'up_' + body.filekey });
        }
        case '/ilink/bot/sendmessage': {
          const message = body.msg as Sent;
          assert.equal(req.headers.authorization, 'Bearer ' + token);
          assert.equal(message.to_user_id, peer);
          attempts.push(message);
          const text = message.item_list[0]?.text_item?.text ?? '';
          const programmed = text ? sendResponses.get(text.slice(text.indexOf('\n') + 1)) : undefined;
          const reply = Array.isArray(programmed) ? programmed.shift() : programmed;
          if (typeof reply === 'object') return json(reply);
          if (typeof reply === 'number') return res.writeHead(reply).end();
          if (reply === 'disconnect') return res.destroy();
          if (reply === 'timeout') return;
          if (reply === 'truncated') {
            res.writeHead(200, { 'content-type': 'application/json', 'content-length': 30 });
            res.flushHeaders();
            await delay(25);
            return res.destroy();
          }
          if (paused) return json({ ret: -2 });
          sent.push(message);
          if (reply === 'without-receipt') return json({ ret: 0 });
          const id = receipts.get(message.client_id) ?? String(18446744073709551000n + BigInt(receipts.size));
          receipts.set(message.client_id, id);
          return json({ ret: 0, message_id: id });
        }
        default: throw new Error('Unexpected iLink path');
      }
    } catch (error) {
      faults.push(error);
      res.writeHead(500).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname.endsWith('.weixin.qq.com') && (url.pathname.startsWith('/ilink/bot/') || url.pathname.startsWith('/c2c/'))) {
      return realFetch(new URL(url.pathname + url.search, base), init);
    }
    return realFetch(input, init);
  };
  return {
    batches, attempts, sent, receipts, cursors, faults, sendResponses, cdnFiles, cdnHooks, uploaded,
    pause(value: boolean) { paused = value; },
    expire() { expired = true; },
    async close() {
      globalThis.fetch = realFetch;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
