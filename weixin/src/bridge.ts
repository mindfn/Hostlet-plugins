import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { mentions } from 'hostlet/sdk';
import type { Message, PluginMember, PluginMemberAttachment, Services } from 'hostlet/sdk';
import { isImageName, readTopicAttachment } from '../../shared/im-media.mts';
import { TopicRouter } from '../../shared/im-routing.mts';
import { downloadMedia, getUpdates, ILinkError, sendFile, sendImage, sendText, uploadMedia, WEIXIN_MEDIA_MAX_BYTES } from './ilink.ts';
import type { Account, InboundMedia } from './ilink.ts';
import type { Store } from './store.ts';

const SEND_RETRY_DELAY_MS = 1_000;
type OutboundPart = { kind: 'text'; text: string } | { kind: 'attachment'; path: string };

interface Host {
  a2a: Services['a2a'];
  config: Services['config'];
  topics: Services['topics'];
  members: Services['members'];
  messages: Services['messages'];
}

function canForward(message: Message, memberId: string): boolean {
  return message.from.kind === 'member' && message.from.id !== memberId &&
    (message.visibility === undefined || message.visibility === 'all') &&
    message.seq !== null && (message.status === null || message.status === 'completed') &&
    (!!message.content.trim() || message.attachments.length > 0) && message.parts.every((part) => part.type !== 'card' || isApproval(part));
}

/** An approval card asked on a member's behalf (no turn permission `ask`): its text form can be shown and answered. */
function isApproval(part: Message['parts'][number]): boolean {
  return part.type === 'card' && part.ask === undefined && typeof part.kind === 'string' && part.kind.split('.')[0] === 'approval'
    && part.state === 'pending' && typeof part.by === 'string';
}
/** The version of the approval card a message carries, when it carries one. */
function cardRev(message: Message): number | undefined {
  const part = message.parts.find((one) => one.type === 'card');
  return part?.type === 'card' ? part.rev : undefined;
}

function downloadFailureText(media: InboundMedia): string {
  if (media.kind === 'image') return '［图片下载失败］';
  if (media.kind === 'voice') return '［语音下载失败］';
  if (media.kind === 'video') return '［视频下载失败］';
  return '［文件下载失败］' + (media.fileName ? ' ' + media.fileName : '');
}

export function bridge(account: Account, member: PluginMember, host: Host, store: Store, allowProactivePush: boolean) {
  const controller = new AbortController();
  const { signal } = controller;
  let expired: string | undefined;
  let pollingError: string | undefined;
  let sendingError: string | undefined;
  let transmitting: AbortController | undefined;
  let transportBackoff = SEND_RETRY_DELAY_MS;
  const router = new TopicRouter(host, member.id, store.route, () => {
    const discarded = store.discardPending();
    transmitting?.abort();
    sendingError = undefined;
    transportBackoff = SEND_RETRY_DELAY_MS;
    return discarded;
  });

  const sleep = (ms: number) => delay(ms, undefined, { signal });
  const describe = (error: unknown, fallback: string) => error instanceof ILinkError ? error.message : fallback;

  function expire(error: unknown): boolean {
    if (!(error instanceof ILinkError) || error.kind !== 'expired') return false;
    expired = error.message;
    controller.abort();
    return true;
  }

  async function receive() {
    let backoff = 1_000;
    while (!signal.aborted) {
      try {
        const update = await getUpdates(account, store.session().cursor, signal);
        signal.throwIfAborted();
        pollingError = undefined;
        for (const inbound of update.messages) {
          if (store.seen(inbound.id)) continue;
          const response = !inbound.media.length ? router.command({ id: inbound.id, text: inbound.text }) : undefined;
          const topic = router.current();
          if (response !== undefined || !topic) {
            store.respond(inbound.id, inbound.context, response ?? router.unavailable());
            continue;
          }
          const attachments: PluginMemberAttachment[] = [];
          const fallbacks: string[] = [];
          for (const media of inbound.media) {
            try {
              attachments.push(await downloadMedia(media, signal));
            } catch (error) {
              if (signal.aborted) throw error;
              fallbacks.push(downloadFailureText(media));
            }
          }
          signal.throwIfAborted();
          const currentTopic = router.current();
          if (!currentTopic) {
            store.respond(inbound.id, inbound.context, router.unavailable());
            continue;
          }
          const content = [inbound.text, ...fallbacks].filter(Boolean).join('\n');
          if (!content && !attachments.length) continue;
          const candidates = router.topicMembers(currentTopic.id).map(({ id, handle }) => ({ memberId: id, handle }));
          const { targets } = mentions.parse(inbound.text, candidates);
          const quoted = inbound.quote ? store.quoted(inbound.quote) : undefined;
          const source = quoted && host.messages.get(quoted.id);
          const anchor = source?.topicId === currentTopic.id ? source : undefined;
          const credential = anchor?.to.includes(member.id) ? quoted?.credential : undefined;
          // The bot only hears the bound owner's private chat: typed text there is the owner's own words.
          const owner = inbound.typed && !attachments.length && !fallbacks.length
            ? { binding: account.botId + ':' + account.peerId, event: inbound.id, ...(inbound.at !== undefined && { at: inbound.at }) } : undefined;
          const message = credential
            ? member.reply({ credential, content, targets, ...(attachments.length && { attachments }), ...(owner && { owner }) })
            : member.send({
              topicId: currentTopic.id, threadable: true, content, replyTo: anchor?.id,
              targets, ...(attachments.length && { attachments }), ...(owner && { owner }),
            }).message;
          store.remember(inbound.id, message.thread ?? message.id, inbound.context, credential ? quoted?.id : undefined);
        }
        store.advance(update.cursor);
        backoff = 1_000;
      } catch (error) {
        if (signal.aborted || expire(error)) return;
        pollingError = describe(error, '微信消息未能投递到主题');
        if (!(error instanceof ILinkError)) console.error('[weixin] inbound delivery:', error);
        await sleep(backoff);
        backoff = Math.min(backoff * 2, 30_000);
      }
    }
  }

  async function deliver() {
    while (!signal.aborted) {
      const topic = router.current();
      const item = store.pending(!!topic);
      if (!item) {
        await sleep(500);
        continue;
      }
      const parts: OutboundPart[] = [];
      let topicId: string | undefined;
      /** The card version in the text being sent: what the owner will have been shown. */
      let shownRev: number | undefined;
      if (item.control !== null) {
        parts.push({ kind: 'text', text: item.control });
      } else {
        const message = host.messages.get(item.id);
        // An approval card is a push to the owner whatever floor it is in: it goes only when push is on.
        const allowed = message?.parts.some(isApproval) ? allowProactivePush : item.floor ? !!host.messages.get(item.floor) : allowProactivePush;
        if (!allowed || !message || message.topicId !== topic?.id || !canForward(message, member.id)) {
          store.settle(item.id);
          sendingError = undefined;
          transportBackoff = SEND_RETRY_DELAY_MS;
          continue;
        }
        topicId = message.topicId;
        shownRev = cardRev(message);
        if (message.content.trim()) {
          const name = host.members.get(message.from.id)?.name ?? message.from.id;
          parts.push({ kind: 'text', text: `【${name}】\n${message.content.trim()}` });
        }
        for (const path of message.attachments) parts.push({ kind: 'attachment', path });
      }
      const { context } = store.session();
      if (!context) {
        await sleep(500);
        continue;
      }
      const work = item.control === null ? new AbortController() : undefined;
      const sendSignal = work ? AbortSignal.any([signal, work.signal]) : signal;
      const retryDelay = (ms: number) => delay(ms, undefined, { signal: sendSignal }).catch((error: unknown) => {
        if (!work?.signal.aborted) throw error;
      });
      transmitting = work;
      let providerId: string | undefined;
      let failed = false;
      try {
        for (let i = store.sentParts(item.id); i < parts.length; i++) {
          const part = parts[i]!;
          const clientId = i === 0 ? 'hostlet-' + item.id : `hostlet-${item.id}-p${i}`;
          let sentId: string | undefined;
          if (part.kind === 'text') {
            sentId = await sendText(account, clientId, part.text, context, sendSignal);
          } else {
            let file: string | undefined;
            if (topicId) {
              try {
                file = host.messages.attachment(topicId, part.path)?.file;
              } catch {
                file = undefined;
              }
            }
            const loaded = await readTopicAttachment(file, part.path, WEIXIN_MEDIA_MAX_BYTES);
            if (!loaded.ok) {
              sentId = await sendText(account, clientId, `［附件未发送：${loaded.name}（${loaded.reason}）］`, context, sendSignal);
            } else if (isImageName(loaded.name)) {
              const uploaded = await uploadMedia(account, loaded.data, 1, sendSignal);
              sentId = await sendImage(account, clientId, uploaded, context, sendSignal);
            } else {
              const uploaded = await uploadMedia(account, loaded.data, 3, sendSignal);
              sentId = await sendFile(account, clientId, uploaded, loaded.name, context, sendSignal);
            }
          }
          if (work?.signal.aborted) break;
          store.recordPart(item.id, i, item.control === null ? sentId : undefined);
        }
        providerId = item.control === null ? store.firstProviderId(item.id) : undefined;
      } catch (error) {
        failed = true;
        if (signal.aborted || expire(error)) return;
        if (work?.signal.aborted) continue;
        if (!(error instanceof ILinkError)) throw error;
        if (error.kind === 'transport') {
          sendingError = error.message;
          const wait = transportBackoff;
          transportBackoff = Math.min(transportBackoff * 2, 30_000);
          await retryDelay(wait);
          continue;
        }
        transportBackoff = SEND_RETRY_DELAY_MS;
        if (error.kind === 'retryable' && !item.retryScheduled) {
          store.scheduleRetry(item.id);
          sendingError = error.message;
          await retryDelay(SEND_RETRY_DELAY_MS);
        } else {
          store.settle(item.id, { state: 'failed', reason: `微信消息 ${item.id} 发送失败（${error.message}）` });
          sendingError = undefined;
        }
        continue;
      } finally {
        transmitting = undefined;
      }
      if (failed || work?.signal.aborted) continue;
      store.settle(item.id, { state: 'sent', providerId });
      // The platform took it: the owner's chat shows this message, so a short reply there can answer it.
      if (item.control === null) {
        member.delivered({ message: item.id, binding: account.botId + ':' + account.peerId, ...(shownRev !== undefined && { rev: shownRev }) });
      }
      sendingError = undefined;
      transportBackoff = SEND_RETRY_DELAY_MS;
    }
  }

  async function run(loop: () => Promise<void>) {
    try {
      await loop();
    } catch (error) {
      if (!signal.aborted) {
        console.error('[weixin] connector stopped:', error);
        pollingError = '连接器已停止，请重新加载插件';
        controller.abort();
      }
    }
  }

  const done = Promise.all([run(receive), run(deliver)]);
  return {
    currentTopic: () => router.current(),
    selectTopic(topicId: string) {
      return router.select(topicId, (notice) => store.queueControl('im-' + randomUUID(), notice));
    },
    queue(message: Message, credential?: string) {
      if (signal.aborted || message.topicId !== router.current()?.id || !canForward(message, member.id)) return;
      if (!credential && message.to.includes(member.id)) return; // Explicit deliveries enter through the registered receiver.
      const floor = message.thread ?? message.replyTo;
      if (floor && store.hasFloor(floor) && host.messages.get(floor)) store.queue(message.id, floor, credential);
      // An approval card waiting for the owner is pushed to the owner's chat as text, to be answered there.
      else if (allowProactivePush && (credential || message.parts.some(isApproval))) store.queue(message.id, null, credential);
    },
    status() {
      return {
        state: expired ? 'expired' : !router.current() ? 'topic_unavailable' : pollingError || sendingError ? 'recovering' : 'bound',
        contextReady: !!store.session().context,
        error: expired ?? pollingError ?? sendingError ?? store.lastFailure(),
      };
    },
    async stop() {
      controller.abort();
      await done;
    },
  };
}
