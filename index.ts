import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Caller, ConsoleFragment, ExternalPluginContext, Home, Plugin } from 'hostlet/sdk';
import QRCode from 'qrcode';
import { bridge } from './src/bridge.ts';
import type { Binding } from './src/bridge.ts';
import { checkCode, getCode, ILinkError, providerOrigin } from './src/ilink.ts';
import { Store } from './src/store.ts';

const QR_TTL = 5 * 60_000;
const path = '/api/weixin';
const theme = JSON.parse(readFileSync(new URL('./console/pdl.json', import.meta.url), 'utf8')) as ConsoleFragment;
const fragment = { ...theme, components: { module: readFileSync(new URL('./console/view.mjs', import.meta.url), 'utf8') } };
const str = { type: 'string', minLength: 1 } as const;

type Attempt = {
  id: string;
  topicId: string;
  expiresAt: number;
  controller: AbortController;
  code?: Awaited<ReturnType<typeof getCode>>;
  image?: string;
  state: 'generating' | 'waiting' | 'scanned' | 'pin' | 'saving';
  polling?: boolean;
};

function loadBinding(raw: string): Binding {
  const value = JSON.parse(raw) as Binding;
  if (!value || ![value.sessionId, value.topicId, value.origin, value.botId, value.peerId, value.token]
    .every((item) => typeof item === 'string' && item.trim())) throw new Error('Invalid iLink account');
  return { ...value, origin: providerOrigin(value.origin) };
}

function sessionView(attempt: Attempt) {
  return { state: attempt.state, id: attempt.id, expiresAt: attempt.expiresAt };
}

export default function weixin(home: Home, ext: ExternalPluginContext): Plugin {
  let stop: (() => Promise<void>) | undefined;
  return {
    name: ext.id,
    group: '连接器',
    needs: ['entry', 'topics', 'members', 'messages', 'a2a'],
    start(ctx) {
      const entry = ctx.get('entry');
      const topics = ctx.get('topics');
      const members = ctx.get('members');
      const host = { topics, members, messages: ctx.get('messages'), a2a: ctx.get('a2a') };

      const saved = ext.secrets.get('account');
      let binding: Binding | undefined;
      if (saved) {
        try {
          binding = loadBinding(saved);
        } catch {
          console.warn('[weixin] saved account is invalid');
        }
      }
      const store = new Store(home.path('data', ext.id), binding?.sessionId ?? '');
      ctx.effect(() => store.close());
      let live: ReturnType<typeof bridge> | undefined;
      const namespace = binding && createHash('sha256').update(binding.botId + '\0' + binding.peerId).digest('hex').slice(0, 16);
      const member = namespace && ctx.member({
        namespace, name: '微信', handle: 'weixin-' + namespace.slice(0, 8), color: { primary: '#16845a' },
        receive: ({ message, credential }) => {
          if (member && binding && message.topicId !== binding.topicId) {
            member.reply({ credential, content: '请在微信已绑定的主题发送。' });
            return;
          }
          live?.queue(message, credential);
        },
      });
      ctx.on('message.appended', ({ message }) => live?.queue(message));
      ctx.on('message.changed', ({ message }) => live?.queue(message));

      let attempt: Attempt | undefined;
      function cancel() {
        attempt?.controller.abort();
        attempt = undefined;
      }
      const active = (id: string) => {
        const topic = topics.get(id);
        return topic?.deletedAt === null && topic.archivedAt === null;
      };
      async function save(account: Binding | null, caller: Caller) {
        await entry.invoke('host.plugin_config_set', {
          name: ext.id, updates: { account: account ? JSON.stringify(account) : null },
        }, caller);
      }

      ctx.effect(entry.group('weixin', '把微信个人号私聊绑定到 Hostlet 主题。'));
      ctx.effect(entry.op({
        name: 'weixin.status', about: '查看微信插件的连接、绑定主题与发信状态。',
        http: ['GET', path + '/status'],
        run: () => ({
          ...(live ? live.status() : { state: saved ? 'invalid' : 'idle' }),
          ...(binding ? { topicId: binding.topicId, topicTitle: topics.get(binding.topicId)?.title } : {}),
          ...(member ? { handle: members.get(member.id)?.handle } : {}),
          ...(attempt && attempt.expiresAt > Date.now() ? { loginTopicId: attempt.topicId } : {}),
        }),
      }));
      ctx.effect(entry.op({
        name: 'weixin.login_start', about: '为指定主题生成微信扫码挑战。',
        input: { type: 'object', properties: { topicId: str }, required: ['topicId'], additionalProperties: false },
        http: ['POST', path + '/login'], localPage: true,
        async run({ topicId }) {
          if (!active(topicId)) return { state: 'error', error: '请选择一个活跃主题' };
          if (saved) return { state: 'error', error: '请先断开当前微信连接' };
          if (attempt && (attempt.expiresAt > Date.now() || attempt.state === 'saving')) {
            if (attempt.topicId !== topicId) return { state: 'error', error: '已有另一个主题正在等待扫码' };
            return { ...sessionView(attempt), image: attempt.image };
          }

          cancel();
          const current: Attempt = {
            id: randomUUID(), topicId, expiresAt: Date.now() + QR_TTL,
            controller: new AbortController(), state: 'generating',
          };
          attempt = current;
          const { signal } = current.controller;
          try {
            current.code = await getCode(signal);
            current.image = await QRCode.toDataURL(current.code.content, { width: 248, margin: 3 });
            signal.throwIfAborted();
            current.state = 'waiting';
            return { ...sessionView(current), image: current.image };
          } catch (error) {
            if (!signal.aborted && !(error instanceof ILinkError)) console.warn('[weixin] QR rendering failed');
            if (attempt === current) cancel();
            return { state: 'error', error: error instanceof ILinkError ? error.message : '未能生成微信登录二维码' };
          }
        },
      }));
      ctx.effect(entry.op({
        name: 'weixin.login_poll', about: '检查二维码状态并在确认后保存扫码凭据。',
        input: { type: 'object', properties: { id: str, pin: { type: 'string', pattern: '^[0-9]{4,8}$' } }, required: ['id'], additionalProperties: false },
        http: ['POST', path + '/login/poll'], localPage: true,
        async run({ id, pin }, caller) {
          const current = attempt;
          if (!current || current.id !== id) return { state: 'expired' };
          if (current.state === 'saving') return sessionView(current);
          if (current.expiresAt < Date.now()) {
            cancel();
            return { state: 'expired' };
          }
          if (!current.code || current.polling || (current.state === 'pin' && !pin)) return sessionView(current);

          current.polling = true;
          const { signal } = current.controller;
          try {
            const result = await checkCode(current.code, pin, signal);
            if (signal.aborted) return { state: 'expired' };
            switch (result.state) {
              case 'redirect':
                current.code.origin = result.origin;
                current.state = 'scanned';
                return sessionView(current);
              case 'confirmed':
                if (!active(current.topicId)) {
                  cancel();
                  return { state: 'error', error: '接入主题已归档或删除' };
                }
                current.state = 'saving';
                await save({ ...result.account, sessionId: current.id, topicId: current.topicId }, caller);
                return { state: 'confirmed' };
              case 'expired': case 'already_bound':
                cancel();
                return { state: result.state };
              default:
                current.state = result.state;
                return sessionView(current);
            }
          } catch (error) {
            if (signal.aborted) return { state: 'expired' };
            if (current.state === 'saving') {
              cancel();
              console.error('[weixin] account could not be saved:', error);
              return { state: 'error', error: '微信扫码凭据未能保存' };
            }
            return { ...sessionView(current), error: error instanceof ILinkError ? error.message : '未能获取微信扫码状态' };
          } finally {
            current.polling = false;
          }
        },
      }));
      ctx.effect(entry.op({
        name: 'weixin.disconnect', about: '取消正在进行的扫码，或清除微信登录凭据和绑定。',
        http: ['POST', path + '/disconnect'], localPage: true,
        async run(_input, caller) {
          if (attempt?.state === 'saving') return { state: 'saving' };
          cancel();
          if (saved) await save(null, caller);
          return { state: 'idle' };
        },
      }));

      let unregister: (() => void) | undefined;
      function registerConsole() {
        unregister?.();
        unregister = ctx.runtime.has('console') ? ctx.get('console').register(ctx.name, fragment) : undefined;
      }
      ctx.on('plugin.changed', ({ name }) => { if (name === 'console') registerConsole(); });
      ctx.effect(() => unregister?.());
      registerConsole();

      if (binding && member) live = bridge(binding, member, host, store);
      stop = async () => {
        cancel();
        await live?.stop();
      };
    },
    async stop() { await stop?.(); },
  };
}
