import { createHash } from 'node:crypto';
import { fetchBoundedBytes, MediaSizeError, sniffImageExt } from '../../shared/im-media.mts';

export type Region = 'feishu' | 'lark';
export type Account = { region: Region; appId: string; appSecret: string };
export type Recipient = { type: 'chat_id' | 'open_id'; id: string };
/** `owner`: the single chat of the person who scanned the app into this host (verified), not a hand-filled id. */
export type Binding = { recipient: Recipient; topicId?: string; name: string; owner?: true };
export const domain = (region: Region) => region === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn';
export const FEISHU_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const FEISHU_FILE_MAX_BYTES = 30 * 1024 * 1024;

export function inferFeishuFileType(fileName: string): string {
  const ext = fileName.split('.').pop()?.toLowerCase() ?? '';
  switch (ext) {
    case 'opus': return 'opus';
    case 'mp4': return 'mp4';
    case 'pdf': return 'pdf';
    case 'doc': case 'docx': return 'doc';
    case 'xls': case 'xlsx': return 'xls';
    case 'ppt': case 'pptx': return 'ppt';
    default: return 'stream';
  }
}

export function namespace(account: Account, recipientId: string): string {
  return createHash('sha256').update([account.region, account.appId, recipientId].join('\0')).digest('hex').slice(0, 24);
}

export function record(input: unknown): Record<string, unknown> {
  return input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {};
}

export function bindingsFrom(value: unknown): Binding[] {
  if (!Array.isArray(value)) throw new Error('飞书会话绑定必须是记录数组');
  const used = new Set<string>();
  return value.map((item) => {
    const row = record(item);
    const text = (key: string) => typeof row[key] === 'string' ? row[key].trim() : '';
    const chatId = text('chatId'), topicId = text('topicId'), name = text('name');
    if (!/^oc_[a-zA-Z0-9_-]+$/.test(chatId) || !topicId || !name) throw new Error('每个绑定需要 chat_id（oc_ 开头）、主题编号和会话成员姓名');
    if (used.has(chatId)) throw new Error('同一飞书会话只能绑定一次');
    used.add(chatId);
    return { recipient: { type: 'chat_id', id: chatId }, topicId, name };
  });
}

type Mention = { key: string; openId: string; name?: string };
export type InboundMedia = { kind: 'image' | 'file' | 'audio'; key: string; name?: string };
export type Inbound = {
  id: string; chat: string; group: boolean; sender: string; parent?: string;
  text: string; media: InboundMedia[]; mentions: Mention[];
  /** A plain text message: what the sender typed (not rich text that may quote others, not a voice note). */
  typed: boolean; at?: number;
};

function postContent(raw: Record<string, unknown>): { text: string; media: InboundMedia[] } {
  const post = Array.isArray(raw.content) ? raw : record(raw.zh_cn ?? raw.en_us ?? Object.values(raw)[0]);
  const lines = typeof post.title === 'string' && post.title.trim() ? [post.title] : [];
  const media: InboundMedia[] = [];
  if (Array.isArray(post.content)) for (const paragraph of post.content) {
    if (!Array.isArray(paragraph)) continue;
    const parts: string[] = [];
    for (const value of paragraph) {
      const node = record(value);
      if (node.tag === 'img') {
        if (typeof node.image_key === 'string' && node.image_key) media.push({ kind: 'image', key: node.image_key });
        else parts.push('［图片］');
      } else if (node.tag === 'at' && typeof node.user_name === 'string') {
        parts.push('@' + node.user_name);
      } else if (typeof node.text === 'string') {
        parts.push(node.text);
      }
    }
    const line = parts.join('');
    if (line) lines.push(line);
  }
  return { text: lines.join('\n').trim(), media };
}

// Message types, the localized post shape and group mention handling follow connector-feishu.
export function parseMessage(event: unknown): Inbound | undefined {
  const input = record(event), m = record(input.message), sender = record(input.sender);
  const openId = record(sender.sender_id).open_id;
  if (sender.sender_type !== 'user' || typeof openId !== 'string' || !openId ||
      typeof m.message_id !== 'string' || !m.message_id || typeof m.chat_id !== 'string' ||
      !['p2p', 'group'].includes(String(m.chat_type)) || typeof m.content !== 'string') return;
  let content: Record<string, unknown>;
  try { content = record(JSON.parse(m.content)); } catch { return; }
  let text = '';
  const media: InboundMedia[] = [];
  switch (m.message_type) {
    case 'text':
      text = typeof content.text === 'string' ? content.text : '';
      break;
    case 'post': {
      const parsed = postContent(content);
      text = parsed.text;
      media.push(...parsed.media);
      break;
    }
    case 'image':
      if (typeof content.image_key === 'string' && content.image_key) media.push({ kind: 'image', key: content.image_key });
      else text = '［图片］';
      break;
    case 'file': {
      const fileName = typeof content.file_name === 'string' && content.file_name.trim() ? content.file_name.trim() : undefined;
      if (typeof content.file_key === 'string' && content.file_key) media.push({ kind: 'file', key: content.file_key, name: fileName });
      else text = '［文件］' + (fileName ? ' ' + fileName : '');
      break;
    }
    case 'audio':
      if (typeof content.file_key === 'string' && content.file_key) media.push({ kind: 'audio', key: content.file_key, name: 'audio.opus' });
      else text = '［语音］';
      break;
    default: return;
  }
  if (!text.trim() && !media.length) return;
  const mentions: Mention[] = [];
  for (const raw of Array.isArray(m.mentions) ? m.mentions : []) {
    const mention = record(raw), id = record(mention.id).open_id;
    if (typeof mention.key === 'string' && mention.key && typeof id === 'string') {
      mentions.push({ key: mention.key, openId: id, name: typeof mention.name === 'string' ? mention.name : undefined });
    }
  }
  const created = Number(m.create_time);
  return { id: m.message_id, chat: m.chat_id, sender: openId, group: m.chat_type === 'group',
    parent: typeof m.parent_id === 'string' && m.parent_id || undefined, text, media, mentions,
    typed: m.message_type === 'text', ...(Number.isFinite(created) && created > 0 ? { at: created } : {}) };
}

export function inboundText(message: Inbound, botId?: string): string | undefined {
  if (message.group && !message.mentions.some((m) => m.openId === botId && m.key !== '@_all')) return;
  // A single pass also distinguishes @_user_1 from @_user_10.
  const keys = new Map(message.mentions.map((m) => [m.key, m]));
  const body = message.text.replace(/@_user_\d+/g, (key) => {
    const mention = keys.get(key);
    if (mention?.openId === botId) return '';
    return mention?.name ? '@' + mention.name : key;
  }).trim();
  return body || message.media.length ? body : undefined;
}

export class ApiError extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable: boolean) { super(message); this.retryable = retryable; }
}

export class FeishuApi {
  private readonly account: Account;
  private readonly signal: AbortSignal;
  private tokenCache?: { token: string; until: number };
  private pendingToken?: Promise<string>;
  private bot?: Promise<string>;

  constructor(account: Account, signal: AbortSignal) { this.account = account; this.signal = signal; }

  private async request(path: string, init: RequestInit) {
    const url = domain(this.account.region) + '/open-apis/' + path;
    const response = await fetch(url, { ...init, redirect: 'error',
      signal: AbortSignal.any([this.signal, AbortSignal.timeout(12_000)]) });
    if (!response.ok) throw new ApiError('飞书接口 HTTP ' + response.status, response.status >= 500 || [408, 429].includes(response.status));
    const payload = record(await response.json());
    if (payload.code !== 0) {
      const code = typeof payload.code === 'number' ? payload.code : 'invalid';
      // Report only the provider code; response bodies may contain credentials or message text.
      throw new ApiError('飞书接口返回 ' + code, [99991400, 230020, 230021].includes(Number(code)));
    }
    return payload;
  }

  private token(): Promise<string> {
    if (this.tokenCache && this.tokenCache.until > Date.now()) return Promise.resolve(this.tokenCache.token);
    if (!this.pendingToken) {
      this.pendingToken = this.request('auth/v3/tenant_access_token/internal', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ app_id: this.account.appId, app_secret: this.account.appSecret }),
      }).then((result) => {
        if (typeof result.tenant_access_token !== 'string' || !result.tenant_access_token ||
            typeof result.expire !== 'number' || result.expire <= 0) throw new Error('飞书未返回有效的租户令牌');
        const { tenant_access_token: token, expire } = result;
        this.tokenCache = { token, until: Date.now() + Math.max(0, expire - Math.min(300, expire / 2)) * 1000 };
        return token;
      }).finally(() => { this.pendingToken = undefined; });
    }
    return this.pendingToken;
  }

  private async authenticated(path: string, body?: Record<string, unknown>) {
    return this.request(path, { method: body ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + await this.token(), 'content-type': 'application/json' },
      ...(body && { body: JSON.stringify(body) }) });
  }

  private async authenticatedForm(path: string, form: FormData) {
    return this.request(path, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + await this.token() },
      body: form,
    });
  }

  botId(): Promise<string> {
    this.bot ??= this.authenticated('bot/v3/info/').then((response) => {
      const id = record(response.bot).open_id;
      if (typeof id !== 'string' || !id) throw new Error('飞书未返回机器人的 open_id');
      return id;
    }).catch((e) => { this.bot = undefined; throw e; });
    return this.bot;
  }

  async downloadResource(messageId: string, media: InboundMedia): Promise<{ name: string; data: Buffer }> {
    const type = media.kind === 'image' ? 'image' : 'file';
    const url = domain(this.account.region) + '/open-apis/im/v1/messages/' + encodeURIComponent(messageId) +
      '/resources/' + encodeURIComponent(media.key) + '?type=' + type;
    let response: Response;
    let bytes: Buffer;
    try {
      ({ response, bytes } = await fetchBoundedBytes(url, {
        method: 'GET',
        headers: { authorization: 'Bearer ' + await this.token() },
        signal: AbortSignal.any([this.signal, AbortSignal.timeout(30_000)]),
      }, FEISHU_FILE_MAX_BYTES));
    } catch (error) {
      if (error instanceof MediaSizeError) throw new ApiError(error.message, false);
      throw error;
    }
    if (!response.ok) {
      throw new ApiError('飞书下载附件 HTTP ' + response.status, response.status >= 500 || [408, 429].includes(response.status));
    }
    const name = media.kind === 'image'
      ? 'image' + sniffImageExt(bytes, response.headers.get('content-type'))
      : media.kind === 'audio'
        ? (media.name || 'audio.opus')
        : (media.name || 'file');
    return { name, data: bytes };
  }

  async uploadImage(data: Buffer, name: string): Promise<string> {
    const form = new FormData();
    form.append('image_type', 'message');
    form.append('image', new Blob([new Uint8Array(data)]), name);
    const response = await this.authenticatedForm('im/v1/images', form);
    const key = record(response.data).image_key;
    if (typeof key !== 'string' || !key) throw new Error('飞书未返回图片标识');
    return key;
  }

  async uploadFile(data: Buffer, name: string, fileType: string): Promise<string> {
    const form = new FormData();
    form.append('file_type', fileType);
    form.append('file_name', name);
    form.append('file', new Blob([new Uint8Array(data)]), name);
    const response = await this.authenticatedForm('im/v1/files', form);
    const key = record(response.data).file_key;
    if (typeof key !== 'string' || !key) throw new Error('飞书未返回文件标识');
    return key;
  }

  async sendMessage(recipient: Recipient, msgType: string, content: Record<string, unknown>, uuid: string, parent?: string): Promise<string> {
    const path = parent ? 'im/v1/messages/' + encodeURIComponent(parent) + '/reply'
      : 'im/v1/messages?receive_id_type=' + recipient.type;
    const response = await this.authenticated(path, {
      ...(!parent && { receive_id: recipient.id }), msg_type: msgType, content: JSON.stringify(content), uuid,
    });
    const id = record(response.data).message_id;
    if (typeof id !== 'string' || !id) throw new Error('飞书未返回消息编号');
    return id;
  }

  async send(recipient: Recipient, text: string, uuid: string, parent?: string): Promise<string> {
    return this.sendMessage(recipient, 'text', { text }, uuid, parent);
  }
}
