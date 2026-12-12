// Weixin Personal iLink transport adapted from the Clowder AI connector (MIT).
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomInt } from 'node:crypto';
import { fetchBoundedBytes, MediaSizeError, sniffImageExt } from '../../shared/im-media.mts';

const ORIGIN = 'https://ilinkai.weixin.qq.com';
const CDN_ORIGIN = 'https://novac2c.cdn.weixin.qq.com/c2c';
const VERSION = '2.4.8';
const BASE_INFO = { channel_version: VERSION, bot_agent: 'Hostlet/0.2.0' };
const APP_HEADERS = { 'iLink-App-Id': 'bot', 'iLink-App-ClientVersion': String(0x020408) };
const ID_FIELDS = new Set(['message_id', 'svr_id']);
export const WEIXIN_MEDIA_MAX_BYTES = 30 * 1024 * 1024;

interface ProviderError { ret?: number; errcode?: number; errmsg?: string }
interface CodeResponse extends ProviderError { qrcode?: string; qrcode_img_content?: string }
interface ScanResponse extends ProviderError {
  status?: string | number;
  bot_token?: string;
  ilink_bot_id?: string;
  ilink_user_id?: string;
  baseurl?: string;
  redirect_host?: string;
}
interface ILinkMediaRef {
  encrypt_query_param?: string;
  full_url?: string;
  aes_key?: string;
}
interface ProviderItem {
  type?: number;
  text_item?: { text?: string };
  image_item?: { media?: ILinkMediaRef; aeskey?: string };
  voice_item?: { text?: string; media?: ILinkMediaRef };
  file_item?: { file_name?: string; media?: ILinkMediaRef };
  video_item?: { media?: ILinkMediaRef };
  ref_msg?: { svr_id?: string };
}
interface ProviderMessage {
  message_id?: string;
  client_id?: string;
  from_user_id?: string;
  context_token?: string;
  group_id?: string;
  message_type?: number;
  message_state?: number;
  delete_time_ms?: number;
  create_time_ms?: number;
  item_list?: ProviderItem[];
}
interface UpdateResponse extends ProviderError { get_updates_buf?: string; msgs?: ProviderMessage[] }
interface SendResponse extends ProviderError { message_id?: string }
interface UploadUrlResponse extends ProviderError { upload_param?: string; upload_full_url?: string }

export interface Account {
  origin: string;
  botId: string;
  peerId: string;
  token: string;
}

export interface InboundMedia {
  kind: 'image' | 'file' | 'voice' | 'video';
  encryptQueryParam?: string;
  fullUrl?: string;
  aesKey?: string;
  fileName?: string;
}

export interface Inbound {
  id: string;
  context: string;
  text: string;
  media: InboundMedia[];
  quote?: string;
  /** Only typed text: no voice (its transcript is not the sender's own words), media or file. */
  typed: boolean;
  /** When the platform says it was sent; absent when it does not say. */
  at?: number;
}

export type Scan =
  | { state: 'waiting' | 'scanned' | 'pin' | 'expired' | 'already_bound' }
  | { state: 'redirect'; origin: string }
  | { state: 'confirmed'; account: Account };

type ErrorKind = 'expired' | 'transport' | 'retryable' | 'rejected';

export class ILinkError extends Error {
  readonly kind: ErrorKind;

  constructor(message: string, kind: ErrorKind = 'rejected') {
    super(message);
    this.kind = kind;
  }
}

function postHeaders(token?: string) {
  return {
    ...APP_HEADERS,
    'Content-Type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    'X-WECHAT-UIN': Buffer.from(String(randomInt(2 ** 32))).toString('base64'),
    ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
  };
}

export function providerOrigin(input: string): string {
  if (!URL.canParse(input)) throw new ILinkError('iLink 返回了无法使用的服务地址');
  const url = new URL(input);
  if (url.protocol !== 'https:' || !url.hostname.endsWith('.weixin.qq.com') ||
      url.port || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new ILinkError('iLink 返回了无法使用的服务地址');
  }
  return url.origin;
}

async function request<T extends ProviderError>(url: URL, init: RequestInit, signal: AbortSignal, timeout: number): Promise<T> {
  const operation = url.pathname.split('/').at(-1);
  let response: Response;
  let raw: string;
  try {
    response = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]) });
    raw = response.ok ? await response.text() : '';
  } catch {
    signal.throwIfAborted();
    throw new ILinkError(`iLink ${operation} 请求未完成`, 'transport');
  }
  if (!response.ok) {
    const kind = response.status === 401 || response.status === 403 ? 'expired' : 'transport';
    throw new ILinkError(`iLink ${operation} HTTP ${response.status}`, kind);
  }
  let data: T;
  try {
    data = JSON.parse(raw, (key: string, value: unknown, context?: { source?: string }) =>
      // iLink message IDs are uint64. JSON numbers can lose precision before reaching the connector.
      ID_FIELDS.has(key) && typeof value === 'number' ? context?.source ?? String(value) : value,
    ) as T;
  } catch {
    throw new ILinkError(`iLink ${operation} 返回了无效响应`, 'transport');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new ILinkError(`iLink ${operation} 返回了无效响应`, 'transport');
  }
  const code = data.errcode || data.ret;
  if (code) {
    if (typeof code !== 'number') throw new ILinkError(`iLink ${operation} 返回了无效响应`, 'transport');
    let kind: ErrorKind = 'rejected';
    if (data.errcode === -14 || data.ret === -14) kind = 'expired';
    else if (operation === 'sendmessage' && code === -2) {
      kind = typeof data.errmsg === 'string' && /unknown error/i.test(data.errmsg) ? 'expired' : 'retryable';
    }
    throw new ILinkError(`iLink ${operation} 返回错误 ${Number(code)}`, kind);
  }
  return data;
}

const api = (origin: string, path: string) => new URL('/ilink/bot/' + path, origin);
const present = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

export async function getCode(signal: AbortSignal) {
  const data = await request<CodeResponse>(api(ORIGIN, 'get_bot_qrcode?bot_type=3'), {
    method: 'POST', headers: postHeaders(), body: JSON.stringify({ local_token_list: [] }),
  }, signal, 12_000);
  if (!present(data.qrcode) || !present(data.qrcode_img_content)) throw new ILinkError('iLink 未返回登录二维码');
  return { payload: data.qrcode, content: data.qrcode_img_content, origin: ORIGIN };
}

export async function checkCode(code: { origin: string; payload: string }, pin: string | undefined, signal: AbortSignal): Promise<Scan> {
  const url = api(code.origin, 'get_qrcode_status');
  url.searchParams.set('qrcode', code.payload);
  if (pin) url.searchParams.set('verify_code', pin);
  const data = await request<ScanResponse>(url, { headers: APP_HEADERS }, signal, 40_000);
  const status = data.status;
  if (typeof status === 'string' && status.includes('need_verifycode')) return { state: 'pin' };
  switch (status) {
    case 'wait': case 0: return { state: 'waiting' };
    case 'scaned': case 'scanned': case 1: return { state: 'scanned' };
    case 'expired': case 'verify_code_blocked': case 3: return { state: 'expired' };
    case 'binded_redirect': return { state: 'already_bound' };
    case 'scaned_but_redirect':
      if (!present(data.redirect_host)) throw new ILinkError('iLink 未返回扫码跳转地址');
      return { state: 'redirect', origin: providerOrigin('https://' + data.redirect_host) };
    case 'confirmed': case 2:
      if (!present(data.bot_token) || !present(data.ilink_bot_id) || !present(data.ilink_user_id)) {
        throw new ILinkError('iLink 未返回机器人凭据或扫码账号');
      }
      return { state: 'confirmed', account: {
        token: data.bot_token, botId: data.ilink_bot_id, peerId: data.ilink_user_id,
        origin: providerOrigin(data.baseurl || code.origin),
      } };
    default: throw new ILinkError('iLink 返回了未知的扫码状态');
  }
}

function cdnFullUrl(input: string, field: 'full_url' | 'upload_full_url'): string {
  if (!URL.canParse(input)) throw new ILinkError(`iLink 返回了无法使用的 ${field}`);
  const url = new URL(input);
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || (host !== 'cdn.weixin.qq.com' && !host.endsWith('.cdn.weixin.qq.com'))) {
    throw new ILinkError(`iLink 返回了非微信 CDN 的 ${field}`);
  }
  return url.toString();
}

export function decodeAesKey(aesKey: string): Buffer {
  if (/^[0-9a-f]{32}$/i.test(aesKey)) return Buffer.from(aesKey, 'hex');
  let normalized = aesKey.replace(/-/g, '+').replace(/_/g, '/');
  const pad = normalized.length % 4;
  if (pad === 2) normalized += '==';
  else if (pad === 3) normalized += '=';
  const key = Buffer.from(normalized, 'base64');
  if (key.length === 16) return key;
  if (key.length === 32) {
    const hex = key.toString('ascii');
    if (/^[0-9a-f]{32}$/i.test(hex)) return Buffer.from(hex, 'hex');
  }
  throw new ILinkError('微信附件密钥格式无效');
}

export function encryptAesEcb(plaintext: Buffer, key: Buffer): Buffer {
  const cipher = createCipheriv('aes-128-ecb', key, null);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

export function decryptAesEcb(ciphertext: Buffer, key: Buffer): Buffer {
  const decipher = createDecipheriv('aes-128-ecb', key, null);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function mediaRefFrom(
  media: ILinkMediaRef | undefined,
  options?: { preferredKey?: string; allowPlaintext?: boolean },
): Omit<InboundMedia, 'kind' | 'fileName'> | undefined {
  const fullUrl = present(media?.full_url) ? media.full_url : undefined;
  const encryptQueryParam = present(media?.encrypt_query_param) ? media.encrypt_query_param : undefined;
  if (!fullUrl && !encryptQueryParam) return;
  const aesKey = present(options?.preferredKey)
    ? options.preferredKey
    : present(media?.aes_key)
      ? media.aes_key
      : undefined;
  if (!aesKey && !options?.allowPlaintext) return;
  return { ...(aesKey && { aesKey }), ...(fullUrl && { fullUrl }), ...(encryptQueryParam && { encryptQueryParam }) };
}

export async function getUpdates(account: Account, cursor: string, signal: AbortSignal) {
  const data = await request<UpdateResponse>(api(account.origin, 'getupdates'), {
    method: 'POST', headers: postHeaders(account.token),
    body: JSON.stringify({ get_updates_buf: cursor, base_info: BASE_INFO }),
  }, signal, 45_000);
  const next = present(data.get_updates_buf) ? data.get_updates_buf : cursor;
  const messages: Inbound[] = [];
  for (const [index, message] of (data.msgs ?? []).entries()) {
    if (message.from_user_id !== account.peerId || message.group_id || message.delete_time_ms ||
        (message.message_type !== undefined && message.message_type !== 1) ||
        message.message_state === 1 || !present(message.context_token)) continue;
    const texts: string[] = [];
    const media: InboundMedia[] = [];
    for (const item of message.item_list ?? []) {
      const type = item.type ?? 1;
      if (type === 1) {
        if (present(item.text_item?.text)) texts.push(item.text_item.text);
      } else if (type === 2) {
        const ref = mediaRefFrom(item.image_item?.media, { preferredKey: item.image_item?.aeskey, allowPlaintext: true });
        if (ref) media.push({ kind: 'image', ...ref });
      } else if (type === 3) {
        if (present(item.voice_item?.text)) texts.push(item.voice_item.text);
        const ref = mediaRefFrom(item.voice_item?.media);
        if (ref) media.push({ kind: 'voice', ...ref });
      } else if (type === 4) {
        const fileName = present(item.file_item?.file_name) ? item.file_item.file_name.trim() : undefined;
        const ref = mediaRefFrom(item.file_item?.media);
        if (ref) media.push({ kind: 'file', ...ref, ...(fileName && { fileName }) });
        else if (fileName) texts.push(`[文件] ${fileName}`);
      } else if (type === 5) {
        const ref = mediaRefFrom(item.video_item?.media);
        if (ref) media.push({ kind: 'video', ...ref });
      }
    }
    const text = texts.join('\n').trim();
    if (!text && !media.length) continue;
    const id = present(message.message_id) ? 'message:' + message.message_id :
      present(message.client_id) ? 'client:' + message.client_id : `batch:${next}:${index}`;
    const quote = message.item_list?.find((item) => present(item.ref_msg?.svr_id))?.ref_msg?.svr_id;
    const typed = (message.item_list ?? []).every((item) => (item.type ?? 1) === 1);
    const at = typeof message.create_time_ms === 'number' && Number.isFinite(message.create_time_ms) && message.create_time_ms > 0 ? message.create_time_ms : undefined;
    messages.push({ id, text, media, context: message.context_token, quote, typed, ...(at !== undefined && { at }) });
  }
  return { cursor: next, messages };
}

export async function downloadMedia(media: InboundMedia, signal: AbortSignal): Promise<{ name: string; data: Buffer }> {
  const url = media.fullUrl
    ? cdnFullUrl(media.fullUrl, 'full_url')
    : `${CDN_ORIGIN}/download?encrypted_query_param=${encodeURIComponent(media.encryptQueryParam!)}`;
  let response: Response;
  let ciphertext: Buffer;
  try {
    ({ response, bytes: ciphertext } = await fetchBoundedBytes(url, {
      method: 'GET',
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    }, WEIXIN_MEDIA_MAX_BYTES + 32));
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof MediaSizeError) throw new ILinkError(error.message, 'rejected');
    throw new ILinkError('微信 CDN 下载请求未完成', 'transport');
  }
  if (!response.ok) throw new ILinkError(`微信 CDN 下载 HTTP ${response.status}`, response.status >= 500 ? 'transport' : 'rejected');
  const data = media.aesKey ? decryptAesEcb(ciphertext, decodeAesKey(media.aesKey)) : ciphertext;
  const name = media.kind === 'image'
    ? 'image' + sniffImageExt(data)
    : media.kind === 'voice'
      ? 'voice.silk'
      : media.kind === 'video'
        ? 'video.mp4'
        : (media.fileName || 'file');
  return { name, data };
}

export interface UploadedMedia {
  downloadParam: string;
  aesKeyBase64: string;
  fileSize: number;
  fileSizeCiphertext: number;
}

export async function uploadMedia(account: Account, data: Buffer, mediaType: 1 | 3, signal: AbortSignal): Promise<UploadedMedia> {
  const rawsize = data.length;
  const rawfilemd5 = createHash('md5').update(data).digest('hex');
  const filesize = Math.ceil((rawsize + 1) / 16) * 16;
  const filekey = randomBytes(16).toString('hex');
  const aeskey = randomBytes(16);
  const aesKeyHex = aeskey.toString('hex');
  const meta = await request<UploadUrlResponse>(api(account.origin, 'getuploadurl'), {
    method: 'POST', headers: postHeaders(account.token),
    body: JSON.stringify({
      filekey, media_type: mediaType, to_user_id: account.peerId, rawsize, rawfilemd5, filesize,
      no_need_thumb: true, aeskey: aesKeyHex, base_info: BASE_INFO,
    }),
  }, signal, 15_000);
  const cdnUrl = present(meta.upload_full_url)
    ? cdnFullUrl(meta.upload_full_url, 'upload_full_url')
    : present(meta.upload_param)
      ? `${CDN_ORIGIN}/upload?encrypted_query_param=${encodeURIComponent(meta.upload_param)}&filekey=${encodeURIComponent(filekey)}`
      : '';
  if (!cdnUrl) throw new ILinkError('iLink 未返回附件上传地址');
  const ciphertext = encryptAesEcb(data, aeskey);
  let response: Response;
  try {
    response = await fetch(cdnUrl, {
      method: 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array(ciphertext),
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    });
  } catch {
    signal.throwIfAborted();
    throw new ILinkError('微信 CDN 上传请求未完成', 'transport');
  }
  if (!response.ok) {
    throw new ILinkError(`微信 CDN 上传 HTTP ${response.status}`, response.status >= 500 || response.status === 429 ? 'transport' : 'rejected');
  }
  const downloadParam = response.headers.get('x-encrypted-param');
  if (!present(downloadParam)) throw new ILinkError('微信 CDN 未返回附件下载参数', 'transport');
  return {
    downloadParam,
    aesKeyBase64: Buffer.from(aesKeyHex).toString('base64'),
    fileSize: rawsize,
    fileSizeCiphertext: filesize,
  };
}

async function sendItem(account: Account, clientId: string, item: Record<string, unknown>, context: string, signal: AbortSignal) {
  const result = await request<SendResponse>(api(account.origin, 'sendmessage'), {
    method: 'POST', headers: postHeaders(account.token),
    body: JSON.stringify({
      msg: {
        from_user_id: '', to_user_id: account.peerId, client_id: clientId, context_token: context,
        message_type: 2, message_state: 2, item_list: [item],
      },
      base_info: BASE_INFO,
    }),
  }, signal, 15_000);
  return present(result.message_id) ? result.message_id : undefined;
}

export async function sendText(account: Account, clientId: string, text: string, context: string, signal: AbortSignal) {
  return sendItem(account, clientId, { type: 1, text_item: { text } }, context, signal);
}

export async function sendImage(account: Account, clientId: string, uploaded: UploadedMedia, context: string, signal: AbortSignal) {
  return sendItem(account, clientId, {
    type: 2,
    image_item: {
      media: { encrypt_query_param: uploaded.downloadParam, aes_key: uploaded.aesKeyBase64, encrypt_type: 1 },
      mid_size: uploaded.fileSizeCiphertext,
    },
  }, context, signal);
}

export async function sendFile(account: Account, clientId: string, uploaded: UploadedMedia, fileName: string, context: string, signal: AbortSignal) {
  return sendItem(account, clientId, {
    type: 4,
    file_item: {
      media: { encrypt_query_param: uploaded.downloadParam, aes_key: uploaded.aesKeyBase64, encrypt_type: 1 },
      file_name: fileName,
      len: String(uploaded.fileSize),
    },
  }, context, signal);
}
