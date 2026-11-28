import { createHash } from 'node:crypto';

export type Region = 'feishu' | 'lark';
export type Account = { region: Region; appId: string; appSecret: string };
export type Recipient = { type: 'chat_id' | 'open_id'; id: string };
export type Binding = { recipient: Recipient; topicId: string; name: string; target?: string };
export const domain = (region: Region) => region === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn';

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
    return { recipient: { type: 'chat_id', id: chatId }, topicId, name, target: text('target') || undefined };
  });
}

type Mention = { key: string; openId: string; name?: string };
export type Inbound = {
  id: string; chat: string; group: boolean; sender: string; parent?: string;
  text: string; mentions: Mention[];
};

function postText(raw: Record<string, unknown>): string {
  const post = Array.isArray(raw.content) ? raw : record(raw.zh_cn ?? raw.en_us ?? Object.values(raw)[0]);
  const lines = typeof post.title === 'string' ? [post.title] : [];
  if (Array.isArray(post.content)) for (const paragraph of post.content) {
    if (!Array.isArray(paragraph)) continue;
    lines.push(paragraph.map((value) => {
      const node = record(value);
      if (node.tag === 'img') return '［图片］';
      if (node.tag === 'at' && typeof node.user_name === 'string') return '@' + node.user_name;
      if (typeof node.text === 'string') return node.text;
      return '';
    }).join(''));
  }
  return lines.join('\n').trim();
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
  let text: string;
  switch (m.message_type) {
    case 'text': text = typeof content.text === 'string' ? content.text : ''; break;
    case 'post': text = postText(content); break;
    case 'image': text = '［图片］'; break;
    case 'file': text = '［文件］' + (typeof content.file_name === 'string' ? ' ' + content.file_name : ''); break;
    case 'audio': text = '［语音］'; break;
    default: return;
  }
  if (!text.trim()) return;
  const mentions: Mention[] = [];
  for (const raw of Array.isArray(m.mentions) ? m.mentions : []) {
    const mention = record(raw), id = record(mention.id).open_id;
    if (typeof mention.key === 'string' && mention.key && typeof id === 'string') {
      mentions.push({ key: mention.key, openId: id, name: typeof mention.name === 'string' ? mention.name : undefined });
    }
  }
  return { id: m.message_id, chat: m.chat_id, sender: openId, group: m.chat_type === 'group',
    parent: typeof m.parent_id === 'string' && m.parent_id || undefined, text, mentions };
}

export function inboundContent(message: Inbound, botId?: string): string | undefined {
  if (message.group && !message.mentions.some((m) => m.openId === botId && m.key !== '@_all')) return;
  // A single pass also distinguishes @_user_1 from @_user_10.
  const keys = new Map(message.mentions.map((m) => [m.key, m]));
  const body = message.text.replace(/@_user_\d+/g, (key) => {
    const mention = keys.get(key);
    if (mention?.openId === botId) return '';
    return mention?.name ? '@' + mention.name : key;
  }).trim();
  if (!body) return;
  return message.group ? body + '\n\n（飞书群成员 ' + message.sender + '）' : body;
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

  botId(): Promise<string> {
    this.bot ??= this.authenticated('bot/v3/info/').then((response) => {
      const id = record(response.bot).open_id;
      if (typeof id !== 'string' || !id) throw new Error('飞书未返回机器人的 open_id');
      return id;
    }).catch((e) => { this.bot = undefined; throw e; });
    return this.bot;
  }

  async send(recipient: Recipient, text: string, uuid: string, parent?: string): Promise<string> {
    const path = parent ? 'im/v1/messages/' + encodeURIComponent(parent) + '/reply'
      : 'im/v1/messages?receive_id_type=' + recipient.type;
    const response = await this.authenticated(path, {
      ...(!parent && { receive_id: recipient.id }), msg_type: 'text', content: JSON.stringify({ text }), uuid,
    });
    const id = record(response.data).message_id;
    if (typeof id !== 'string' || !id) throw new Error('飞书未返回消息编号');
    return id;
  }
}
