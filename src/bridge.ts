import { setTimeout as delay } from 'node:timers/promises';
import type { Message, PluginMember, Services, Topic } from 'hostlet/sdk';
import { getUpdates, ILinkError, sendText } from './ilink.ts';
import type { Account } from './ilink.ts';
import type { Store } from './store.ts';

const SEND_RETRY_DELAY_MS = 1_000;

export interface Binding extends Account {
  sessionId: string;
  topicId: string;
}

interface Host {
  a2a: Services['a2a'];
  topics: Services['topics'];
  members: Services['members'];
  messages: Services['messages'];
}

function canForward(message: Message, memberId: string): boolean {
  return message.from.kind === 'member' && message.from.id !== memberId &&
    (message.visibility === undefined || message.visibility === 'all') &&
    message.seq !== null && (message.status === null || message.status === 'completed') &&
    !!message.content.trim() && !message.parts.some((part) => part.type === 'card');
}

export function bridge(binding: Binding, member: PluginMember, host: Host, store: Store) {
  const controller = new AbortController();
  const { signal } = controller;
  let expired: string | undefined;
  let pollingError: string | undefined;
  let sendingError: string | undefined;

  function activeTopic(): Topic | undefined {
    const topic = host.topics.get(binding.topicId);
    if (topic?.archivedAt === null && topic.deletedAt === null && host.a2a.worksIn(topic.id, member.id)) return topic;
  }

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
      if (!activeTopic()) {
        await sleep(1_000);
        continue;
      }
      try {
        const update = await getUpdates(binding, store.session().cursor, signal);
        signal.throwIfAborted();
        const topic = activeTopic();
        if (!topic) continue;
        pollingError = undefined;
        for (const inbound of update.messages) {
          if (store.seen(inbound.id)) continue;
          const quoted = inbound.quote ? store.quoted(inbound.quote) : undefined;
          const source = quoted && host.messages.get(quoted.id);
          // Let Hostlet resolve admission and availability of the topic's default agent.
          const target = topic.defaultMember && host.members.get(topic.defaultMember);
          const credential = source?.to.includes(member.id) ? quoted?.credential : undefined;
          const message = credential
            ? member.reply({ credential, content: inbound.text })
            : member.send({
              topicId: topic.id, threadable: true, content: inbound.text, replyTo: source?.id,
              targets: target && target.kind === 'agent' ? [target.id] : [],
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
    let transportBackoff = SEND_RETRY_DELAY_MS;
    while (!signal.aborted) {
      const item = activeTopic() && store.pending();
      if (!item) {
        await sleep(500);
        continue;
      }
      const message = host.messages.get(item.id);
      if (!message || !canForward(message, member.id) || (item.floor && !host.messages.get(item.floor))) {
        store.settle(item.id);
        sendingError = undefined;
        transportBackoff = SEND_RETRY_DELAY_MS;
        continue;
      }
      const { context } = store.session();
      if (!context) {
        await sleep(500);
        continue;
      }
      const name = host.members.get(message.from.id)?.name ?? message.from.id;
      let providerId: string | undefined;
      try {
        providerId = await sendText(binding, 'hostlet-' + item.id, `【${name}】\n${message.content.trim()}`, context, signal);
      } catch (error) {
        if (signal.aborted || expire(error)) return;
        if (!(error instanceof ILinkError)) throw error;
        if (error.kind === 'transport') {
          sendingError = error.message;
          await sleep(transportBackoff);
          transportBackoff = Math.min(transportBackoff * 2, 30_000);
          continue;
        }
        transportBackoff = SEND_RETRY_DELAY_MS;
        if (error.kind === 'retryable' && !item.retryScheduled) {
          store.scheduleRetry(item.id);
          sendingError = error.message;
          await sleep(SEND_RETRY_DELAY_MS);
        } else {
          store.settle(item.id, { state: 'failed', reason: `微信消息 ${item.id} 发送失败（${error.message}）` });
          sendingError = undefined;
        }
        continue;
      }
      store.settle(item.id, { state: 'sent', providerId });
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
    queue(message: Message, credential?: string) {
      if (signal.aborted || message.topicId !== binding.topicId || !activeTopic() || !canForward(message, member.id)) return;
      if (!credential && message.to.includes(member.id)) return; // Explicit deliveries enter through the registered receiver.
      const floor = message.thread ?? message.replyTo;
      if (floor && store.hasFloor(floor) && host.messages.get(floor)) store.queue(message.id, floor, credential);
      else if (credential) store.queue(message.id, null, credential);
    },
    status() {
      return {
        state: expired ? 'expired' : !activeTopic() ? 'topic_unavailable' : pollingError || sendingError ? 'recovering' : 'bound',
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
