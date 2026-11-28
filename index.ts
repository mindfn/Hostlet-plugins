import { Worker } from 'node:worker_threads';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ConsoleFragment, ExternalPluginContext, Home, Plugin } from 'hostlet/sdk';
import { Bridge } from './src/bridge.ts';
import { BridgeStore } from './src/store.ts';
import { bindingsFrom, FeishuApi, type Account } from './src/feishu.ts';
import { registerLogin, type ScannedApp } from './src/login.ts';
import { listenWebhook } from './src/webhook.ts';

export default function feishu(home: Home, ext: ExternalPluginContext): Plugin {
  const fragment = JSON.parse(readFileSync(join(ext.dir, 'console/pdl.json'), 'utf8')) as ConsoleFragment;
  fragment.components = { module: readFileSync(join(ext.dir, 'console/view.mjs'), 'utf8') };
  return {
    name: ext.id, title: '飞书 / Lark', group: '协作',
    needs: ['a2a', 'members', 'messages', 'topics', 'entry'],
    async start(ctx) {
      const entry = ctx.get('entry');
      const config = ext.config.all();
      const bindings = bindingsFrom(config.bindings ?? []);
      const registered = ext.secrets.get('registeredApp');
      const scanned: ScannedApp | undefined = registered ? JSON.parse(registered) : undefined;
      if (scanned) bindings.push({ topicId: scanned.topicId, name: scanned.region === 'lark' ? 'Lark 单聊' : '飞书单聊',
        recipient: { type: 'open_id', id: scanned.openId } });
      const mode = config.mode === 'webhook' ? 'webhook' : 'websocket';
      let state = 'unconfigured';
      let bridge: Bridge | undefined;
      let unregister: (() => void) | undefined;
      function registerView() {
        unregister?.();
        unregister = ctx.runtime.has('console') ? ctx.get('console').register(ctx.name, fragment) : undefined;
      }
      ctx.on('plugin.changed', ({ name }) => { if (name === 'console') registerView(); });
      ctx.effect(() => unregister?.());
      registerView();
      ctx.hook('skills.dirs', () => join(ext.dir, 'skills'));
      ctx.effect(entry.group('feishu', '已绑定的飞书 / Lark 会话'));
      registerLogin(ctx, ext, scanned);
      ctx.effect(entry.op({
        name: 'feishu.status', about: '查看连接状态和当前主题内的绑定、收发及失败计数',
        http: ['GET', '/api/plugins/feishu/status'], agent: true, topic: 'topicId',
        input: { type: 'object', properties: { topicId: { type: 'string' } }, additionalProperties: false },
        run: ({ topicId }) => ({ mode, state, bindings: bridge?.status(topicId) ?? [] }),
      }));
      const appId = scanned?.appId ?? (typeof config.appId === 'string' ? config.appId.trim() : '');
      const appSecret = ext.secrets.get('appSecret');
      if (!appId || !appSecret) return;
      const account: Account = { appId, appSecret, region: scanned?.region ?? (config.region === 'lark' ? 'lark' : 'feishu') };
      const token = ext.secrets.get('verificationToken');
      if (mode === 'webhook' && !token) throw new Error('Webhook 接入需要 Verification Token');
      const controller = new AbortController();
      const store = new BridgeStore(home.path('data', ext.id));
      ctx.effect(() => store.close());
      const active = new Bridge(ctx, store, new FeishuApi(account, controller.signal), account, bindings);
      bridge = active;
      ctx.effect(async () => { controller.abort(); await active.stop(); });
      if (mode === 'webhook') {
        const port = Number(config.port);
        if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('飞书回调端口无效');
        ctx.effect(await listenWebhook(port, { appId, token: token!, encryptKey: ext.secrets.get('encryptKey') }, (event) => active.receive(event)));
        state = 'listening';
      } else {
        // Terminating the worker also stops handshakes and SDK reconnect timers during a reload.
        const worker = new Worker(join(ext.dir, 'dist/socket.cjs'), { workerData: account });
        state = 'connecting';
        worker.on('message', (packet: { id?: number; event?: unknown; state?: string }) => {
          if (packet.state) { state = packet.state; return; }
          void active.receive(packet.event).then(() => worker.postMessage({ id: packet.id, ok: true }),
            () => worker.postMessage({ id: packet.id, ok: false }));
        });
        worker.on('error', () => { state = 'failed'; });
        worker.on('exit', (code) => { state = code === 0 ? 'disconnected' : 'failed'; });
        ctx.effect(async () => { await worker.terminate(); });
      }
    },
  };
}
