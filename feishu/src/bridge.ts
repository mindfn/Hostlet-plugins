import { createHash } from 'node:crypto';
import type { Ctx, Message, PluginMember } from 'hostlet/sdk';
import { ApiError, inboundContent, namespace, parseMessage, type Account, type Binding, type FeishuApi } from './feishu.ts';
import { type BridgeStore, type IncomingRow, type OutgoingRow } from './store.ts';

type Route = { binding: Binding; member: PluginMember };
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const isPublic = (m: Message) => m.visibility === undefined || m.visibility === 'all';
const published = (m: Message) => m.seq !== null && !m.deletedAt && (m.status === null || m.status === 'completed') && !!m.content.trim();

function chunks(text: string): string[] {
  // 8,000 Unicode scalars leave room for double JSON escaping within Feishu's 150 KB request limit.
  return text.match(/[\s\S]{1,8000}/gu) ?? [];
}

export class Bridge {
  private readonly ctx: Ctx;
  private readonly store: BridgeStore;
  private readonly api: FeishuApi;
  private readonly byChat = new Map<string, Route>();
  private readonly byMember = new Map<string, Route>();
  private readonly direct?: Route;
  private stopped = false;
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;

  constructor(ctx: Ctx, store: BridgeStore, api: FeishuApi, account: Account, bindings: Binding[]) {
    this.ctx = ctx; this.store = store; this.api = api;
    for (const binding of bindings) {
      const ns = namespace(account, binding.recipient.id);
      const member = ctx.member({
        namespace: ns, name: binding.name, handle: 'feishu-' + ns.slice(0, 10), color: { primary: '#176b85' },
        receive: ({ message, credential }) => this.queue(route, message, credential),
      });
      const route: Route = { binding, member };
      if (binding.recipient.type === 'open_id') this.direct = route;
      else this.byChat.set(binding.recipient.id, route);
      this.byMember.set(member.id, route);
      for (const row of store.unsettled(member.id)) this.reconcile(route, row);
    }
    const observe = ({ message }: { message: Message }) => {
      if (!isPublic(message) || !published(message)) return;
      for (const route of this.byMember.values()) {
        if (route.binding.topicId === message.topicId && !message.to.includes(route.member.id)) this.queue(route, message);
      }
    };
    ctx.on('message.appended', observe);
    ctx.on('message.changed', observe);
    this.wake();
  }

  private active(route: Route, topicId: string) {
    if (this.stopped || route.binding.topicId !== topicId) return false;
    const topic = this.ctx.get('topics').get(topicId);
    return !!topic && !topic.deletedAt && !topic.archivedAt && this.ctx.get('a2a').worksIn(topicId, route.member.id);
  }
  private reader(route: Route) { return this.ctx.get('messages').forMember(route.member.id); }

  // A send is synchronous. Reserve its next channel position before calling it. Only this
  // plugin can publish under its identity; reconcile on load, before accepting any new input.
  private reconcile(route: Route, row: IncomingRow) {
    const found = this.reader(route).page(row.topic, { from: row.seq, limit: 1 })[0];
    if (found?.seq === row.seq && found.from.id === row.member && hash(found.content) === row.hash) {
      this.store.received(row.member, row.external, found.id);
    } else if ((found?.seq === row.seq && found.from.id !== row.member) || this.ctx.get('messages').lastSeq(row.topic) < row.seq) {
      this.store.release(row.member, row.external);
    }
    // A withdrawn or hidden record cannot prove non-delivery. Keep the reservation visible in status.
  }

  async receive(event: unknown) {
    const input = parseMessage(event);
    if (!input) return;
    const route = !input.group && this.direct?.binding.recipient.id === input.sender
      ? this.direct : this.byChat.get(input.chat);
    if (!route || !this.active(route, route.binding.topicId)) return;
    const bot = input.group ? await this.api.botId() : undefined;
    const content = inboundContent(input, bot);
    if (!content || !this.active(route, route.binding.topicId)) return;
    const { member, binding } = route;
    const existing = this.store.inbound(member.id, input.id);
    if (existing) {
      if (!existing.host) throw new Error('飞书入站回执待核对');
      return;
    }
    const anchor = input.parent ? this.store.anchor(member.id, input.parent) : undefined;
    // An unbridged Feishu parent has no Hostlet floor. A known foreign or unsettled parent must stay scoped.
    if (input.parent && !anchor && this.store.knowsExternal(input.parent)) return;
    if (anchor && anchor.topic !== binding.topicId) return;
    const source = anchor && this.reader(route).get(anchor.host);
    if (anchor && (!source || source.topicId !== binding.topicId)) return;
    const credential = anchor?.credential && (!anchor.used || anchor.used === input.id) ? anchor.credential : undefined;
    this.store.reserve(member.id, input.id, binding.topicId, this.ctx.get('messages').lastSeq(binding.topicId) + 1, hash(content));
    let message: Message;
    try {
      if (credential && anchor) {
        this.store.useGrant(member.id, anchor.host, input.id);
        message = member.reply({ credential, content });
      } else {
        const target = binding.target || this.ctx.get('topics').get(binding.topicId)?.defaultMember;
        message = member.send({ topicId: binding.topicId, content, threadable: true,
          ...(target && { targets: [target] }), ...(source && { replyTo: source.id, visibility: source.visibility }) }).message;
      }
    } catch (error) {
      this.reconcile(route, this.store.inbound(member.id, input.id)!);
      throw error;
    }
    this.store.received(member.id, input.id, message.id);
  }

  private queue(route: Route, message: Message, credential?: string) {
    if (!this.active(route, message.topicId) || !published(message) || message.from.kind !== 'member' ||
        message.from.id.startsWith(this.ctx.name + ':') || message.visibility === 'shadow') return;
    if (!isPublic(message) && !(credential && Array.isArray(message.visibility) && message.visibility.includes(route.member.id))) return;
    const author = this.ctx.get('members').get(message.from.id)?.name ?? message.from.id;
    this.store.enqueue(route.member.id, message.topicId, message.id, author + '\n' + message.content, credential);
    this.wake();
  }

  private wake() {
    if (this.stopped || this.running) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.running = this.drain().catch((error) => console.error('[feishu] 发送队列异常', error instanceof Error ? error.name : 'Error')).finally(() => {
        this.running = undefined;
        if (this.stopped) return;
        const next = this.store.nextTime();
        if (next !== null) this.timer = setTimeout(() => this.wake(), Math.max(10, next - Date.now()));
      });
    }, 0);
  }

  private async drain() {
    for (let row; !this.stopped && (row = this.store.next(Date.now()));) {
      const route = this.byMember.get(row.member);
      if (!route || !this.active(route, row.topic)) { this.store.finish(row, 'skipped'); continue; }
      const source = this.reader(route).get(row.host);
      if (!source || !published(source) || (!isPublic(source) && !row.credential)) { this.store.finish(row, 'skipped'); continue; }
      const now = Date.now();
      // Provider UUIDs deduplicate for one hour. An ambiguous send outside that window needs inspection.
      if (row.firstTry !== null && now - row.firstTry > 55 * 60_000) {
        this.store.finish(row, 'failed', '飞书发送去重时限已过，请核对对端回执');
        continue;
      }
      this.store.started(row, now);
      try {
        await this.deliver(route, source, row);
      } catch (error) {
        if (this.stopped) return;
        const detail = error instanceof ApiError ? error.message : '飞书网络或回执错误';
        if (error instanceof ApiError && !error.retryable) this.store.finish(row, 'failed', detail);
        else this.store.retry(row, now + Math.min(60_000, 1000 * 2 ** Math.min(row.attempts, 6)), detail);
      }
    }
  }

  private async deliver(route: Route, source: Message, row: OutgoingRow) {
    const texts = chunks(row.text);
    const answerTo = source.replyTo ?? source.thread;
    const parent = answerTo ? this.store.external(row.member, answerTo) : undefined;
    for (let i = this.store.partCount(row); i < texts.length; i++) {
      if (!this.active(route, row.topic) || !this.reader(route).get(row.host)) {
        if (!this.stopped) this.store.finish(row, 'skipped');
        return;
      }
      const uuid = hash([row.member, row.host, i].join('\0')).slice(0, 40);
      const id = await this.api.send(route.binding.recipient, texts[i]!, uuid, parent);
      this.store.savePart(row, i, id);
    }
    this.store.finish(row, 'sent');
  }

  status(topicId?: string) {
    return [...this.byMember.values()].filter(({ binding }) => !topicId || binding.topicId === topicId)
      .map(({ binding, member }) => ({ name: this.ctx.get('members').get(member.id)?.name, memberId: member.id, topicId: binding.topicId,
        ...this.store.stats(member.id, binding.topicId) }));
  }

  async stop() { this.stopped = true; clearTimeout(this.timer); await this.running; }
}
