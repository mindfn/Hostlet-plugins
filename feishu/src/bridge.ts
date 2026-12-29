import { createHash, randomUUID } from 'node:crypto';
import { cleanExternalText, mentions, OWNER_ID, type Ctx, type Message, type PluginMember, type PluginMemberAttachment } from 'hostlet/sdk';
import {
  ApiError, FEISHU_FILE_MAX_BYTES, FEISHU_IMAGE_MAX_BYTES, inboundText, inferFeishuFileType, namespace, parseMessage,
  type Account, type Binding, type FeishuApi, type Inbound, type InboundMedia,
} from './feishu.ts';
import { approvalSummary, awaitingSigners, isApproval, isOwnerApproval } from '../../shared/im-cards.mts';
import { isImageName, readTopicAttachment } from '../../shared/im-media.mts';
import { discardedRepliesNotice, TopicRouter } from '../../shared/im-routing.mts';
import type { BridgeStore, IncomingRow, OutgoingRow } from './store.ts';

type Route = { id: string; binding: Binding; member?: PluginMember; router: TopicRouter; tail: Promise<void> };
const owner = { kind: 'member', id: OWNER_ID } as const;
const ownerSource = 'feishu';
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
  private readonly routes = new Map<string, Route>();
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
    const sessionIds = new Set(bindings.filter((binding) => !binding.owner).map((binding) => ctx.name + ':' + namespace(account, binding.recipient.id)));
    const names = new Map(profiles.filter(({ id }) => sessionIds.has(id)).map(({ id, name }) => [name, id]));
    for (const binding of bindings) {
      const ns = namespace(account, binding.recipient.id);
      const id = ctx.name + ':' + ns;
      let member: PluginMember | undefined;
      if (!binding.owner) {
        const slug = binding.name.toLowerCase().replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^-+|-+$/g, '') || 'chat';
        const name = availableLabel(names, id, binding.name, (n) => '（' + n + '）');
        const handle = availableLabel(handles, id, account.region + '-' + slug, (n) => '-' + n);
        member = host.members.register(ctx, {
          namespace: ns, name, handle, color: { primary: '#176b85' },
          needsHandling: true, suggest: false,
          receive: ({ message, credential }) => this.queue(route, message, credential),
        });
        const profile = host.members.get(member.id)!;
        handles.set(profile.handle, id);
        names.set(profile.name, id);
      }
      const state = store.routes.open(id, binding.topicId);
      // A new topic starts with nothing pushed: an unquoted reply there answers nothing until something is sent.
      const discard = (oldTopic: string) => { store.forgetPushed(id); return store.discard(id, oldTopic); };
      const router = new TopicRouter(host, member?.id ?? OWNER_ID, state, discard);
      const route: Route = { binding, id, member, router, tail: Promise.resolve() };
      if (binding.recipient.type === 'chat_id' && binding.topicId) {
        const topicId = binding.topicId;
        store.syncTableTopic(id, topicId, state.activeTopicId, (previousWasConfigured) => {
          if (!previousWasConfigured) {
            // Restore the owner's binding without disclosing a different route saved by an older version.
            state.select(topicId, (old) => { if (old) discard(old); });
            return;
          }
          const result = router.select(topicId, (notice) => this.notify(route, notice));
          // The owner can configure a group before its member is admitted to the destination.
          if (!result.ok && state.activeTopicId !== topicId) state.select(topicId, (old) => {
            const dropped = old ? discardedRepliesNotice(host.topics.get(old)?.title || old, discard(old)) : '';
            this.notify(route, '设置的当前主题不可用。' + dropped);
          });
        });
      }
      if (binding.recipient.type === 'open_id') this.direct = route;
      else this.byChat.set(binding.recipient.id, route);
      this.routes.set(id, route);
      for (const row of store.unsettled(id)) this.reconcile(route, row);
    }
    const observe = ({ message }: { message: Message }) => {
      if (!published(message)) return;
      for (const route of this.routes.values()) {
        if (!route.member || !message.to.includes(route.id)) this.queue(route, message);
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
    this.store.enqueue(route.id, scope, key, text);
    this.wake();
  }

  private reader(route: Route) { return this.ctx.get('messages').forMember(route.member?.id ?? OWNER_ID); }

  private fromConversation(route: Route, message: Message) {
    return message.from.kind === 'member' && (message.from.id === route.id ||
      (!route.member && message.from.id === OWNER_ID && message.source === ownerSource));
  }

  private canForward(route: Route, message: Message, credential?: string | null) {
    const recipient = route.member?.id ?? OWNER_ID;
    if (!this.active(route, message.topicId) || !published(message) || message.from.kind !== 'member' ||
        this.routes.has(message.from.id) || message.source === ownerSource) return false;
    if (!isPublic(message) && !(Array.isArray(message.visibility) && message.visibility.includes(recipient))) return false;
    // Keep signing checks on the approval path even for directly addressed messages.
    if (message.parts.some(isApproval)) return this.allowProactivePush && !!route.binding.owner &&
      message.parts.every((part) => !isApproval(part) || isOwnerApproval(part));
    const directed = credential ? message.to.includes(route.id)
      : !route.member && !message.thread && message.to.includes(OWNER_ID);
    if (this.allowProactivePush && directed) return true;
    const head = message.thread && this.reader(route).get(message.thread);
    return !!head && head.topicId === message.topicId && head.thread === null &&
      (this.fromConversation(route, head) || (!route.member && !!this.store.external(route.id, head.id)));
  }

  private source(route: Route, row: OutgoingRow) {
    const message = this.reader(route).get(row.host);
    if (message?.topicId === row.topic && this.canForward(route, message, row.credential)) return message;
  }

  // Reserve the next channel position before publishing. Reconcile on load before accepting another input.
  private reconcile(route: Route, row: IncomingRow) {
    const found = this.reader(route).page(row.topic, { from: row.seq, limit: 1 })[0];
    if (found?.seq === row.seq && this.fromConversation(route, found) && inboundHash(found.content, found.attachments.length) === row.hash) {
      this.store.received(row.member, row.external, found.id);
    } else if ((found?.seq === row.seq && !this.fromConversation(route, found)) || this.ctx.get('messages').lastSeq(row.topic) < row.seq) {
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
    const { id, member, router } = route;
    const existing = this.store.inbound(id, input.id);
    if (existing) {
      if (!existing.host) throw new Error('飞书入站回执待核对');
      return;
    }
    if (this.store.hasControl(id, input.id)) return;
    const topic = router.current();
    const canSwitch = route === this.direct;
    const command = !input.media.length ? router.command({ id: input.id, text, canSwitch }) : undefined;
    if (command !== undefined || !topic) {
      this.notify(route, command ?? router.unavailable(canSwitch), 'im:' + input.id);
      return;
    }
    const anchor = input.parent ? this.store.anchor(id, input.parent) : undefined;
    // An unbridged Feishu parent has no Hostlet floor. A known foreign or unsettled parent must stay scoped.
    if (input.parent && !anchor && this.store.knowsExternal(input.parent)) return;
    if (anchor && anchor.topic !== topic.id) return;
    const initialParent = anchor && this.reader(route).get(anchor.host);
    if (anchor && initialParent?.topicId !== topic.id) return;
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
    const latest = !input.parent ? this.store.lastPushed(id, currentTopic.id) : undefined;
    const pushedSource = latest ? this.reader(route).get(latest) : undefined;
    const currentSource = quotedSource || (pushedSource?.topicId === currentTopic.id ? pushedSource : undefined);
    const body = cleanExternalText([text, ...fallbacks].filter(Boolean).join('\n'));
    const content = input.group ? [body, '（飞书群成员 ' + input.sender + '）'].filter(Boolean).join('\n\n') : body;
    if (!content && !attachments.length) return;
    const credential = member && anchor?.credential && (!anchor.used || anchor.used === input.id) ? anchor.credential : undefined;
    const candidates = router.topicMembers(currentTopic.id).map(({ id, handle }) => ({ memberId: id, handle }));
    const { targets } = mentions.parse(body, candidates);
    this.store.reserve(id, input.id, currentTopic.id, this.ctx.get('messages').lastSeq(currentTopic.id) + 1, inboundHash(content, attachments.length));
    let message: Message;
    try {
      if (member && credential && anchor) {
        this.store.useGrant(id, anchor.host, input.id);
        message = member.reply({ credential, content, targets, attachments });
      } else {
        const draft = { topicId: currentTopic.id, content, attachments,
          ...(currentSource && { replyTo: currentSource.id, visibility: currentSource.visibility }) };
        message = member ? member.send({ ...draft, targets, threadable: true }).message
          : this.ctx.get('a2a').send({ ...draft, from: owner, source: ownerSource, targets: targets.length ? targets : undefined }).message;
      }
    } catch (error) {
      this.reconcile(route, this.store.inbound(id, input.id)!);
      throw error;
    }
    this.store.received(id, input.id, message.id);
  }

  private queue(route: Route, message: Message, credential?: string) {
    if (!this.canForward(route, message, credential)) return;
    const author = this.ctx.get('members').get(message.from.id)?.name ?? message.from.id;
    // Resolve approvals from the current card at delivery. Never persist the host's full card text.
    const text = !message.parts.some(isApproval) && message.content.trim() ? author + '\n' + message.content : '';
    this.store.enqueue(route.id, message.topicId, message.id, text, credential);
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
      const route = this.routes.get(row.member);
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
      if (!control && this.reader(route).get(row.host)?.parts.some(awaitingSigners)) this.store.holdForSigners(row);
      else this.store.finish(row, 'skipped');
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
    // This also replaces full-text snapshots left in the outbox by older versions.
    const card = source?.parts.find(isOwnerApproval);
    const text = card ? approvalSummary(card, this.ctx.get('members').get(card.by)?.name ?? card.by) : row.text;
    const parts: OutboundPart[] = [
      ...(text.trim() ? chunks(text).map((text): OutboundPart => ({ kind: 'text', text })) : []),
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
    return [...this.routes.values()].map(({ binding, id, member, router }) => ({
      memberId: id, name: (member && this.ctx.get('members').get(member.id)?.name) ?? binding.name,
      binding, current: router.current(), activeTopicId: router.activeTopicId,
    }));
  }

  select(memberId: string, topicId: string) {
    const route = this.routes.get(memberId)!;
    return this.serial(route, () => route.router.select(topicId, (notice) => this.notify(route, notice)));
  }

  status(topicId?: string) {
    return this.conversations().filter((item) => !topicId || item.current?.id === topicId)
      .map(({ name, memberId, activeTopicId }) => ({ name, memberId, topicId: activeTopicId, ...this.store.stats(memberId, activeTopicId) }));
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    await Promise.all([this.running, ...[...this.routes.values()].map((route) => route.tail)]);
  }
}
