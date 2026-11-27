// Weixin Personal iLink transport adapted from the Clowder AI connector (MIT).
import { randomInt } from 'node:crypto';

const ORIGIN = 'https://ilinkai.weixin.qq.com';
const VERSION = '2.4.8';
const BASE_INFO = { channel_version: VERSION, bot_agent: 'Hostlet/0.1.2' };
const APP_HEADERS = { 'iLink-App-Id': 'bot', 'iLink-App-ClientVersion': String(0x020408) };
const ID_FIELDS = new Set(['message_id', 'svr_id']);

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
interface ProviderMessage {
  message_id?: string;
  client_id?: string;
  from_user_id?: string;
  context_token?: string;
  group_id?: string;
  message_type?: number;
  message_state?: number;
  delete_time_ms?: number;
  item_list?: { type?: number; text_item?: { text?: string }; ref_msg?: { svr_id?: string } }[];
}
interface UpdateResponse extends ProviderError { get_updates_buf?: string; msgs?: ProviderMessage[] }
interface SendResponse extends ProviderError { message_id?: string }

export interface Account {
  origin: string;
  botId: string;
  peerId: string;
  token: string;
}

export interface Inbound {
  id: string;
  context: string;
  text: string;
  quote?: string;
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
    const text = (message.item_list ?? []).flatMap((item) =>
      (item.type === 1 || item.type === undefined) && present(item.text_item?.text) ? [item.text_item.text] : [],
    ).join('\n').trim();
    if (!text) continue;
    const id = present(message.message_id) ? 'message:' + message.message_id :
      present(message.client_id) ? 'client:' + message.client_id : `batch:${next}:${index}`;
    const quote = message.item_list?.find((item) => present(item.ref_msg?.svr_id))?.ref_msg?.svr_id;
    messages.push({ id, text, context: message.context_token, quote });
  }
  return { cursor: next, messages };
}

export async function sendText(account: Account, clientId: string, text: string, context: string, signal: AbortSignal) {
  const result = await request<SendResponse>(api(account.origin, 'sendmessage'), {
    method: 'POST', headers: postHeaders(account.token),
    body: JSON.stringify({
      msg: {
        from_user_id: '', to_user_id: account.peerId, client_id: clientId, context_token: context,
        message_type: 2, message_state: 2, item_list: [{ type: 1, text_item: { text } }],
      },
      base_info: BASE_INFO,
    }),
  }, signal, 15_000);
  return present(result.message_id) ? result.message_id : undefined;
}
