import { createHash, randomUUID } from 'node:crypto';
import type { Ctx, Message, PluginMember } from 'hostlet/sdk';
import { ApiError, inboundText, namespace, parseMessage, type Account, type Binding, type FeishuApi, type Inbound } from './feishu.ts';
import { TopicRouter } from '../../shared/im-routing.mts';
import type { BridgeStore, IncomingRow, OutgoingRow } from './store.ts';

type Route = { binding: Binding; member: PluginMember; router: TopicRouter; tail: Promise<void> };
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
    const host = { topics: ctx.get('topics'), a2a: ctx.get('a2a'), members: ctx.get('members') };
    for (const binding of bindings) {
      const ns = namespace(account, binding.recipient.id);
      const member = host.members.register(ctx, {
        namespace: ns, name: binding.name, handle: 'feishu-' + ns.slice(0, 10), color: { primary: '#176b85' },
        suggest: false,
        receive: ({ message, credential }) => this.queue(route, message, credential),
      });
      const state = store.routes.open(member.id, binding.topicId);
      const discard = (oldTopic: string) => store.discard(member.id, oldTopic);
      const router = new TopicRouter(host, member.id, state, discard);
      const route: Route = { binding, member, router, tail: Promise.resolve() };
      if (binding.recipient.type === 'chat_id' && binding.topicId) {
        const topicId = binding.topicId;
        store.syncTableTopic(member.id, topicId, state.activeTopicId, (previousWasConfigured) => {
          if (!previousWasConfigured) {
            // Restore the owner's binding without disclosing a different route saved by an older version.
            state.select(topicId, (old) => { if (old) discard(old); });
            return;
          }
          const result = router.select(topicId, (notice) => this.notify(route, notice));
          // The owner can configure a group before its member is admitted to the destination.
          if (!result.ok && state.activeTopicId !== topicId) state.select(topicId, (old) => {
            const oldTitle = old && host.topics.get(old)?.title;
            const dropped = old ? '「' + (oldTitle || old) + '」中未送达的 ' + discard(old) + ' 条回信已丢弃。' : '';
            this.notify(route, '设置的当前主题不可用。' + dropped);
          });
        });
      }
      if (binding.recipient.type === 'open_id') this.direct = route;
      else this.byChat.set(binding.recipient.id, route);
      this.byMember.set(member.id, route);
      for (const row of store.unsettled(member.id)) this.reconcile(route, row);
    }
    const observe = ({ message }: { message: Message }) => {
      if (!isPublic(message) || !published(message)) return;
      for (const route of this.byMember.values()) {
        if (!message.to.includes(route.member.id)) this.queue(route, message);
      }
    };
    ctx.on('message.appended', observe);
    ctx.on('message.changed', observe);
    this.wake();
  }

  private active(route: Route, topicId: string) {
    return !this.stopped && route.router.current()?.id === topicId;
  }

  // Serialize route switches with provider sends, including any in-flight chunk.
  private serial<T>(route: Route, work: () => T | Promise<T>): Promise<T> {
    const result = route.tail.then(work);
    route.tail = result.then(() => {}, () => {});
    return result;
  }

  private controlTopic(route: Route) { return route === this.direct ? '' : route.binding.topicId; }

  private notify(route: Route, text: string, key = 'settings:' + randomUUID()) {
    const scope = this.controlTopic(route);
    if (scope === undefined) return;
    this.store.enqueue(route.member.id, scope, key, text);
    this.wake();
  }

  private reader(route: Route) { return this.ctx.get('messages').forMember(route.member.id); }

  private source(route: Route, row: OutgoingRow) {
    if (!this.active(route, row.topic)) return;
    const message = this.reader(route).get(row.host);
    if (!message || !published(message)) return;
    if (isPublic(message) || (row.credential && Array.isArray(message.visibility) && message.visibility.includes(row.member))) return message;
  }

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
    if (!route) return;
    await this.serial(route, async () => {
      const bot = input.group ? await this.api.botId() : undefined;
      if (this.stopped) throw new Error('飞书正在重载');
      const text = inboundText(input, bot);
      if (text) this.accept(route, input, text);
    });
  }

  private accept(route: Route, input: Inbound, text: string) {
    const { member, binding, router } = route;
    const existing = this.store.inbound(member.id, input.id);
    if (existing) {
      if (!existing.host) throw new Error('飞书入站回执待核对');
      return;
    }
    if (this.store.hasControl(member.id, input.id)) return;
    const topic = router.current();
    const canSwitch = route === this.direct;
    const command = router.command({ id: input.id, text, canSwitch,
      defaultMember: binding.target ?? topic?.defaultMember ?? undefined });
    if (command !== undefined || !topic) {
      this.notify(route, command ?? router.unavailable(canSwitch), 'im:' + input.id);
      return;
    }
    const content = input.group ? text + '\n\n（飞书群成员 ' + input.sender + '）' : text;
    const anchor = input.parent ? this.store.anchor(member.id, input.parent) : undefined;
    // An unbridged Feishu parent has no Hostlet floor. A known foreign or unsettled parent must stay scoped.
    if (input.parent && !anchor && this.store.knowsExternal(input.parent)) return;
    if (anchor && anchor.topic !== topic.id) return;
    const source = anchor && this.reader(route).get(anchor.host);
    if (anchor && (!source || source.topicId !== topic.id)) return;
    const credential = anchor?.credential && (!anchor.used || anchor.used === input.id) ? anchor.credential : undefined;
    this.store.reserve(member.id, input.id, topic.id, this.ctx.get('messages').lastSeq(topic.id) + 1, hash(content));
    let message: Message;
    try {
      if (credential && anchor) {
        this.store.useGrant(member.id, anchor.host, input.id);
        message = member.reply({ credential, content });
      } else {
        const target = binding.target || topic.defaultMember;
        message = member.send({ topicId: topic.id, content, threadable: true,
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
        this.byMember.has(message.from.id) || message.visibility === 'shadow') return;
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
      if (!route) { this.store.finish(row, 'skipped'); continue; }
      const next = row;
      await this.serial(route, () => this.sendQueued(route, next));
    }
  }

  private async sendQueued(route: Route, row: OutgoingRow) {
    if (this.stopped || !this.store.queued(row)) return;
    const fromIm = row.host.startsWith('im:');
    const control = fromIm || row.host.startsWith('settings:');
    const source = control ? undefined : this.source(route, row);
    // Settings-managed replies must still belong to the configured context, including after an upgrade.
    if (control ? row.topic !== this.controlTopic(route) : !source) {
      this.store.finish(row, 'skipped');
      return;
    }
    const now = Date.now();
    // Provider UUIDs deduplicate for one hour. An ambiguous send outside that window needs inspection.
    if (row.firstTry !== null && now - row.firstTry > 55 * 60_000) {
      this.store.finish(row, 'failed', '飞书发送去重时限已过，请核对对端回执');
      return;
    }
    this.store.started(row, now);
    try {
      const unavailable = fromIm && route !== this.direct && !route.router.current();
      await this.deliver(route, source, unavailable ? { ...row, text: route.router.unavailable(false) } : row);
    } catch (error) {
      if (this.stopped) return;
      const detail = error instanceof ApiError ? error.message : '飞书网络或回执错误';
      if (error instanceof ApiError && !error.retryable) this.store.finish(row, 'failed', detail);
      else this.store.retry(row, now + Math.min(60_000, 1000 * 2 ** Math.min(row.attempts, 6)), detail);
    }
  }

  private async deliver(route: Route, source: Message | undefined, row: OutgoingRow) {
    const texts = chunks(row.text);
    const answerTo = source?.replyTo ?? source?.thread;
    const parent = answerTo ? this.store.external(row.member, answerTo) : undefined;
    for (let i = this.store.partCount(row); i < texts.length; i++) {
      if (this.stopped || (source && i > 0 && !this.source(route, row))) {
        if (!this.stopped) this.store.finish(row, 'skipped');
        return;
      }
      const uuid = hash([row.member, row.host, i].join('\0')).slice(0, 40);
      const id = await this.api.send(route.binding.recipient, texts[i]!, uuid, parent);
      this.store.savePart(row, i, id);
    }
    this.store.finish(row, 'sent');
  }

  conversations() {
    return [...this.byMember.values()].map(({ binding, member, router }) => ({
      memberId: member.id, name: this.ctx.get('members').get(member.id)?.name ?? binding.name,
      binding, current: router.current(), activeTopicId: router.activeTopicId,
    }));
  }

  select(memberId: string, topicId: string) {
    const route = this.byMember.get(memberId)!;
    return this.serial(route, () => route.router.select(topicId, (notice) => this.notify(route, notice)));
  }

  status(topicId?: string) {
    return this.conversations().filter((item) => !topicId || item.current?.id === topicId)
      .map(({ name, memberId, activeTopicId }) => ({ name, memberId, topicId: activeTopicId, ...this.store.stats(memberId, activeTopicId) }));
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    await Promise.all([this.running, ...[...this.byMember.values()].map((route) => route.tail)]);
  }
}
