import { parentPort, workerData } from 'node:worker_threads';
import { Domain, EventDispatcher, LoggerLevel, WSClient } from '@larksuiteoapi/node-sdk';
import type { Account } from './feishu.ts';

const port = parentPort!;
const account = workerData as Account;
let sequence = 0;
const pending = new Map<number, ReturnType<typeof Promise.withResolvers<void>>>();
port.on('message', ({ id, ok }: { id: number; ok: boolean }) => {
  const request = pending.get(id);
  if (!request) return;
  pending.delete(id);
  if (ok) request.resolve();
  else request.reject(new Error('Hostlet delivery unavailable'));
});

// Only publish connection state. The SDK's debug messages can contain the entire incoming event.
const logger = {
  error() {}, warn() {}, info() {}, trace() {},
  debug(parts: unknown) {
    if (!Array.isArray(parts)) return;
    const [tag, detail] = parts;
    if (tag !== '[ws]') return;
    if (detail === 'ws connect success') port.postMessage({ state: 'connected' });
    if (detail === 'client closed') port.postMessage({ state: 'connecting' });
  },
};
const dispatcher = new EventDispatcher({ logger, loggerLevel: LoggerLevel.error }).register({
  'im.message.receive_v1': async (event) => {
    if (event.app_id !== account.appId) return;
    const id = ++sequence;
    const ack = Promise.withResolvers<void>();
    pending.set(id, ack);
    port.postMessage({ id, event });
    await ack.promise;
  },
});
const client = new WSClient({ appId: account.appId, appSecret: account.appSecret,
  domain: account.region === 'lark' ? Domain.Lark : Domain.Feishu, logger, loggerLevel: LoggerLevel.debug });
void client.start({ eventDispatcher: dispatcher });
