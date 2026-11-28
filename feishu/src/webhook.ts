import { createHash, createDecipheriv, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import { once } from 'node:events';
import { record } from './feishu.ts';

type Config = { appId: string; token: string; encryptKey?: string };
class Rejected extends Error {
  readonly status: number;
  constructor(status: number) { super('飞书回调未通过校验'); this.status = status; }
}
const digest = (s: string) => createHash('sha256').update(s).digest();
const matches = (left: unknown, right: string) => typeof left === 'string' && timingSafeEqual(digest(left), digest(right));
const parse = (body: Buffer) => {
  try { return record(JSON.parse(body.toString('utf8'))); } catch { throw new Rejected(400); }
};

export function decodeWebhook(raw: Buffer, headers: IncomingHttpHeaders, config: Config) {
  let body = parse(raw);
  if (config.encryptKey) {
    if (typeof body.encrypt !== 'string') throw new Rejected(403);
    // Feishu's encrypted URL challenge carries the token but may omit the signature.
    const data = Buffer.from(body.encrypt, 'base64');
    try {
      const decrypt = createDecipheriv('aes-256-cbc', digest(config.encryptKey), data.subarray(0, 16));
      body = parse(Buffer.concat([decrypt.update(data.subarray(16)), decrypt.final()]));
    } catch { throw new Rejected(403); }
    if (body.type !== 'url_verification' || headers['x-lark-signature'] !== undefined) {
      const time = headers['x-lark-request-timestamp'], nonce = headers['x-lark-request-nonce'];
      if (typeof time !== 'string' || !/^\d+$/.test(time) || Math.abs(Date.now() / 1000 - Number(time)) > 300 ||
          typeof nonce !== 'string' || !nonce) throw new Rejected(403);
      const signature = createHash('sha256').update(time + nonce + config.encryptKey).update(raw).digest('hex');
      if (!matches(headers['x-lark-signature'], signature)) throw new Rejected(403);
    }
  }
  const header = record(body.header);
  if (!matches(body.type === 'url_verification' ? body.token : header.token, config.token)) throw new Rejected(403);
  if (body.type === 'url_verification') {
    if (typeof body.challenge !== 'string' || !body.challenge) throw new Rejected(400);
    return { challenge: body.challenge };
  }
  if (header.app_id !== config.appId) throw new Rejected(403);
  return { event: header.event_type === 'im.message.receive_v1' ? body.event : undefined };
}

async function readBody(request: IncomingMessage) {
  if (Number(request.headers['content-length']) > 1024 * 1024) throw new Rejected(413);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.from(chunk);
    if ((size += bytes.length) > 1024 * 1024) throw new Rejected(413);
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

export async function listenWebhook(port: number, config: Config, receive: (event: unknown) => Promise<void>) {
  const server = createServer(async (request, response) => {
    let status = 200, result: object = {};
    try {
      if (request.url !== '/feishu/events') throw new Rejected(404);
      if (request.method !== 'POST') throw new Rejected(405);
      const decoded = decodeWebhook(await readBody(request), request.headers, config);
      if (decoded.challenge !== undefined) result = { challenge: decoded.challenge };
      else if (decoded.event) await receive(decoded.event);
    } catch (error) {
      status = error instanceof Rejected ? error.status : 503;
      result = { error: status === 503 ? 'delivery unavailable' : 'request rejected' };
    }
    response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(result));
  });
  server.requestTimeout = 10_000;
  const listening = once(server, 'listening');
  server.listen(port, '127.0.0.1');
  await listening;
  return async () => {
    const stopped = new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    server.closeAllConnections();
    await stopped;
  };
}
