import { createHash, randomUUID } from 'node:crypto';
import { mentions, type Ctx, type Message, type PluginMember, type PluginMemberAttachment } from 'hostlet/sdk';
import {
  ApiError, FEISHU_FILE_MAX_BYTES, FEISHU_IMAGE_MAX_BYTES, inboundText, inferFeishuFileType, namespace, parseMessage,
  type Account, type Binding, type FeishuApi, type Inbound, type InboundMedia,
} from './feishu.ts';
import { isImageName, readTopicAttachment } from '../../shared/im-media.mts';
import { TopicRouter } from '../../shared/im-routing.mts';
import type { BridgeStore, IncomingRow, OutgoingRow } from './store.ts';

type Route = { binding: Binding; member: PluginMember; router: TopicRouter; tail: Promise<void> };
/** An approval card asked on a member's behalf (no turn permission `ask`), still waiting: its text form can be answered. */
const isApproval = (part: Message['parts'][number]) => part.type === 'card' && part.ask === undefined
  && typeof part.kind === 'string' && part.kind.split('.')[0] === 'approval' && part.state === 'pending' && typeof part.by === 'string';
type OutboundPart = { kind: 'text'; text: string } | { kind: 'attachment'; path: string };
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const inboundHash = (content: string, attachments: number) => attachments ? hash(content + '\0att:' + attachments) : hash(content);
const isPublic = (m: Message) => m.visibility === undefined || m.visibility === 'all';
const published = (m: Message) => m.seq !== null && !m.deletedAt && (m.status === null || m.status === 'completed')
  && (!!m.content.trim() || m.attachments.length > 0);

function downloadFailureText(media: InboundMedia): string {
  if (media.kind === 'image') return '［图片下载失败］';
  if (media.kind === 'audio') return '［语音下载失败］';
  return '［文件下载失败］' + (media.name ? ' ' + media.name : '');
}

function chunks(text: string): string[] {
  // 8,000 Unicode scalars leave room for double JSON escaping within Feishu's 150 KB request limit.
  return text.match(/[\s\S]{1,8000}/gu) ?? [];
}

function availableLabel(owners: Map<string, string>, memberId: string, base: string, suffix: (n: number) => string) {
  let label = base;
  for (let n = 2; owners.has(label) && owners.get(label) !== memberId; n++) label = base + suffix(n);
  return label;
}

export class Bridge {
  private readonly ctx: Ctx;
  private readonly store: BridgeStore;
  private readonly api: FeishuApi;
  private readonly allowProactivePush: boolean;
  private readonly appId: string;
  private readonly byChat = new Map<string, Route>();
  private readonly byMember = new Map<string, Route>();
  private readonly direct?: Route;
  private stopped = false;
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;

  constructor(ctx: Ctx, store: BridgeStore, api: FeishuApi, account: Account, bindings: Binding[], allowProactivePush: boolean) {
    this.ctx = ctx; this.store = store; this.api = api; this.appId = account.appId;
    this.allowProactivePush = allowProactivePush;
    const host = { topics: ctx.get('topics'), a2a: ctx.get('a2a'), members: ctx.get('members'), config: ctx.get('config') };
    const profiles = [...host.members.list(), ...host.members.people()];
    const handles = new Map(profiles.map(({ id, handle }) => [handle, id]));
    const sessionIds = new Set(bindings.map((binding) => ctx.name + ':' + namespace(account, binding.recipient.id)));
    const names = new Map(profiles.filter(({ id }) => sessionIds.has(id)).map(({ id, name }) => [name, id]));
    for (const binding of bindings) {
      const ns = namespace(account, binding.recipient.id);
      const id = ctx.name + ':' + ns;
      const slug = binding.name.toLowerCase().replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^-+|-+$/g, '') || 'chat';
      const base = binding.recipient.type === 'open_id' ? account.region : account.region + '-' + slug;
      const name = availableLabel(names, id, binding.name, (n) => '（' + n + '）');
      const handle = availableLabel(handles, id, base, (n) => '-' + n);
      const member = host.members.register(ctx, {
        namespace: ns, name, handle, color: { primary: '#176b85' },
        needsHandling: true, suggest: false, ...(binding.owner && { ownerChannel: true as const }),
        receive: ({ message, credential }) => this.queue(route, message, credential),
      });
      const profile = host.members.get(member.id)!;
      handles.set(profile.handle, member.id);
      names.set(profile.name, member.id);
      const state = store.routes.open(member.id, binding.topicId);
      // A new topic starts with nothing pushed: an unquoted reply there answers nothing until something is sent.
      const discard = (oldTopic: string) => { store.forgetPushed(member.id); return store.discard(member.id, oldTopic); };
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
      if (!published(message)) return;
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

  private canForward(route: Route, message: Message, credential?: string | null) {
    const memberId = route.member.id;
    if (!this.active(route, message.topicId) || !published(message) || message.from.kind !== 'member' ||
        this.byMember.has(message.from.id)) return false;
    if (!isPublic(message) && !(Array.isArray(message.visibility) && message.visibility.includes(memberId))) return false;
    if (this.allowProactivePush && credential && message.to.includes(memberId)) return true;
    // An approval card waiting for the owner is a push to the scanned owner's own chat, whatever floor it is in:
    // it goes only when push is on, and never on another route.
    if (message.parts.some(isApproval)) return this.allowProactivePush && !!route.binding.owner;
    const head = message.thread && this.reader(route).get(message.thread);
    return !!head && !head.deletedAt && head.topicId === message.topicId && head.thread === null && head.from.id === memberId;
  }

  private source(route: Route, row: OutgoingRow) {
    const message = this.reader(route).get(row.host);
    if (message?.topicId === row.topic && this.canForward(route, message, row.credential)) return message;
  }

  // A send is synchronous. Reserve its next channel position before calling it. Only this
  // plugin can publish under its identity; reconcile on load, before accepting any new input.
  private reconcile(route: Route, row: IncomingRow) {
    const found = this.reader(route).page(row.topic, { from: row.seq, limit: 1 })[0];
    if (found?.seq === row.seq && found.from.id === row.member && inboundHash(found.content, found.attachments.length) === row.hash) {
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
      if (text !== undefined) await this.accept(route, input, text);
    });
  }

  private async accept(route: Route, input: Inbound, text: string) {
    const { member, router } = route;
    const existing = this.store.inbound(member.id, input.id);
    if (existing) {
      if (!existing.host) throw new Error('飞书入站回执待核对');
      return;
    }
    if (this.store.hasControl(member.id, input.id)) return;
    const topic = router.current();
    const canSwitch = route === this.direct;
    const command = !input.media.length ? router.command({ id: input.id, text, canSwitch }) : undefined;
    if (command !== undefined || !topic) {
      this.notify(route, command ?? router.unavailable(canSwitch), 'im:' + input.id);
      return;
    }
    const anchor = input.parent ? this.store.anchor(member.id, input.parent) : undefined;
    // An unbridged Feishu parent has no Hostlet floor. A known foreign or unsettled parent must stay scoped.
    if (input.parent && !anchor && this.store.knowsExternal(input.parent)) return;
    if (anchor && anchor.topic !== topic.id) return;
    const source = anchor && this.reader(route).get(anchor.host);
    if (anchor && (!source || source.topicId !== topic.id)) return;
    const attachments: PluginMemberAttachment[] = [];
    const fallbacks: string[] = [];
    for (const item of input.media) {
      try {
        attachments.push(await this.api.downloadResource(input.id, item));
      } catch (error) {
        if (this.stopped) throw error;
        fallbacks.push(downloadFailureText(item));
      }
    }
    if (this.stopped) throw new Error('飞书正在重载');
    const currentTopic = router.current();
    if (!currentTopic) {
      this.notify(route, router.unavailable(canSwitch), 'im:' + input.id);
      return;
    }
    if (anchor && anchor.topic !== currentTopic.id) return;
    const quotedSource = anchor && this.reader(route).get(anchor.host);
    if (anchor && (!quotedSource || quotedSource.topicId !== currentTopic.id)) return;
    // No quote: the reply answers the latest message pushed to this chat in this topic.
    const latest = !input.parent ? this.store.lastPushed(member.id, currentTopic.id) : undefined;
    const pushedSource = latest ? this.reader(route).get(latest) : undefined;
    const currentSource = quotedSource || (pushedSource?.topicId === currentTopic.id ? pushedSource : undefined);
    const body = [text, ...fallbacks].filter(Boolean).join('\n');
    const content = input.group ? [body, '（飞书群成员 ' + input.sender + '）'].filter(Boolean).join('\n\n') : body;
    if (!content && !attachments.length) return;
    const credential = anchor?.credential && (!anchor.used || anchor.used === input.id) ? anchor.credential : undefined;
    const candidates = router.topicMembers(currentTopic.id).map(({ id, handle }) => ({ memberId: id, handle }));
    const { targets } = mentions.parse(text, candidates);
    this.store.reserve(member.id, input.id, currentTopic.id, this.ctx.get('messages').lastSeq(currentTopic.id) + 1, inboundHash(content, attachments.length));
    // Only the scanned owner's own single chat, typed text: the owner's own words for the host.
    const owner = route.binding.owner && !input.group && input.sender === route.binding.recipient.id && input.typed
      && !attachments.length && !fallbacks.length
      ? { binding: this.appId + ':' + route.binding.recipient.id, event: input.id, ...(input.at !== undefined ? { at: input.at } : {}) } : undefined;
    let message: Message;
    try {
      if (credential && anchor) {
        this.store.useGrant(member.id, anchor.host, input.id);
        message = member.reply({ credential, content, targets, ...(attachments.length && { attachments }), ...(owner && { owner }) });
      } else {
        message = member.send({ topicId: currentTopic.id, content, targets, threadable: true,
          ...(attachments.length && { attachments }), ...(owner && { owner }),
          ...(currentSource && { replyTo: currentSource.id, visibility: currentSource.visibility }) }).message;
      }
    } catch (error) {
      this.reconcile(route, this.store.inbound(member.id, input.id)!);
      throw error;
    }
    this.store.received(member.id, input.id, message.id);
  }

  private queue(route: Route, message: Message, credential?: string) {
    if (!this.canForward(route, message, credential)) return;
    const author = this.ctx.get('members').get(message.from.id)?.name ?? message.from.id;
    const text = message.content.trim() ? author + '\n' + message.content : '';
    this.store.enqueue(route.member.id, message.topicId, message.id, text, credential);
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
    const parts: OutboundPart[] = [
      ...(row.text.trim() ? chunks(row.text).map((text): OutboundPart => ({ kind: 'text', text })) : []),
      ...(source?.attachments.map((path): OutboundPart => ({ kind: 'attachment', path })) ?? []),
    ];
    const parent = (source?.replyTo && this.store.external(row.member, source.replyTo))
      || (source?.thread && this.store.external(row.member, source.thread)) || undefined;
    for (let i = this.store.partCount(row); i < parts.length; i++) {
      if (this.stopped || (source && i > 0 && !this.source(route, row))) {
        if (!this.stopped) this.store.finish(row, 'skipped');
        return;
      }
      const part = parts[i]!;
      const uuid = hash([row.member, row.host, i].join('\0')).slice(0, 40);
      let id: string;
      if (part.kind === 'text') {
        id = await this.api.send(route.binding.recipient, part.text, uuid, parent);
      } else {
        let file: string | undefined;
        if (source) {
          try {
            file = this.ctx.get('messages').attachment(source.topicId, part.path)?.file;
          } catch {
            file = undefined;
          }
        }
        const loaded = await readTopicAttachment(file, part.path, FEISHU_FILE_MAX_BYTES);
        if (!loaded.ok) {
          id = await this.api.send(route.binding.recipient, `［附件未发送：${loaded.name}（${loaded.reason}）］`, uuid, parent);
        } else if (isImageName(loaded.name) && loaded.data.byteLength <= FEISHU_IMAGE_MAX_BYTES) {
          const imageKey = await this.api.uploadImage(loaded.data, loaded.name);
          id = await this.api.sendMessage(route.binding.recipient, 'image', { image_key: imageKey }, uuid, parent);
        } else if (loaded.name.toLowerCase().endsWith('.opus')) {
          const fileKey = await this.api.uploadFile(loaded.data, loaded.name, 'opus');
          id = await this.api.sendMessage(route.binding.recipient, 'audio', { file_key: fileKey }, uuid, parent);
        } else {
          const fileKey = await this.api.uploadFile(loaded.data, loaded.name, inferFeishuFileType(loaded.name));
          id = await this.api.sendMessage(route.binding.recipient, 'file', { file_key: fileKey }, uuid, parent);
        }
      }
      this.store.savePart(row, i, id);
    }
    this.store.finish(row, 'sent');
    // The latest message this chat was shown in its topic: an unquoted reply answers it.
    if (source) this.store.pushed(row.member, source.topicId, source.id);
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
