import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import type { Caller, ConfigurationOperationResult, ExternalPluginContext, Home, Plugin } from 'hostlet/sdk';
import { bridge } from './src/bridge.ts';
import { checkCode, getCode, ILinkError, providerOrigin } from './src/ilink.ts';
import type { Account } from './src/ilink.ts';
import { Store } from './src/store.ts';

// Resolve this CommonJS dependency anew after the external package is replaced.
const QRCode: typeof import('qrcode') = createRequire(import.meta.url)('qrcode');
const QR_TTL = 5 * 60_000;
const loginPath = '/api/plugins/weixin/qr';
const topicPath = '/api/plugins/weixin/topic';

type Binding = Account & { sessionId: string; topicId?: string };
type Attempt = {
  id: string;
  expiresAt: number;
  controller: AbortController;
  code?: Awaited<ReturnType<typeof getCode>>;
  image?: string;
  state: 'generating' | 'waiting' | 'scanned' | 'pin' | 'saving';
  polling?: boolean;
};
type SavedAttempt = Pick<Attempt, 'id' | 'expiresAt' | 'code' | 'image' | 'state'>;

function loadBinding(raw: string): Binding {
  const value = JSON.parse(raw) as Binding;
  if (!value || ![value.sessionId, value.origin, value.botId, value.peerId, value.token, ...(value.topicId === undefined ? [] : [value.topicId])]
    .every((item) => typeof item === 'string' && item.trim())) throw new Error('Invalid iLink account');
  return { ...value, origin: providerOrigin(value.origin) };
}

function challenge(attempt: Attempt, showImage = false): ConfigurationOperationResult {
  const label = attempt.state === 'pin' ? '请输入微信显示的验证码' :
    attempt.state === 'scanned' ? '已扫码，请在微信上确认' : '请使用微信扫码并确认';
  return {
    state: 'pending', label, expiresAt: attempt.expiresAt,
    ...(attempt.state === 'pin' ? { step: 'verify-code' } : {}),
    ...(showImage && attempt.image ? { render: 'img', data: { url: attempt.image } } : {}),
  };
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
      const store = new Store(home.path('data', ext.id), binding?.sessionId ?? '', binding?.topicId);
      ctx.effect(() => store.close());
      let live: ReturnType<typeof bridge> | undefined;
      const namespace = binding && createHash('sha256').update(binding.botId + '\0' + binding.peerId).digest('hex').slice(0, 16);
      const member = namespace && ctx.member({
        namespace, name: '微信', handle: 'weixin-' + namespace.slice(0, 8), color: { primary: '#16845a' },
        receive: ({ message, credential }) => {
          if (member && live && message.topicId !== store.route.activeTopicId) {
            member.reply({ credential, content: '请在微信已绑定的主题发送。' });
            return;
          }
          live?.queue(message, credential);
        },
      });
      ctx.on('message.appended', ({ message }) => live?.queue(message));
      ctx.on('message.changed', ({ message }) => live?.queue(message));

      const active = (id: string) => {
        const topic = topics.get(id);
        return topic?.deletedAt === null && topic.archivedAt === null ? topic : undefined;
      };
      const cache = home.storage.cacheFile<SavedAttempt>('plugin-qr', [ext.id]);
      const previous = cache.read();
      let attempt: Attempt | undefined;
      if (!saved && previous && previous.expiresAt > Date.now()) {
        attempt = { ...previous, controller: new AbortController() };
      } else if (previous) cache.discard();
      function cancel() {
        attempt?.controller.abort();
        attempt = undefined;
        cache.discard();
      }
      function remember({ id, expiresAt, code, image, state }: Attempt) {
        return cache.refresh(async () => ({ id, expiresAt, code, image, state }));
      }
      async function save(account: (Account & { sessionId: string }) | null, caller: Caller) {
        await entry.invoke('host.plugin_config_set', {
          name: ext.id, operation: 'weixin_qr_login', updates: { account: account ? JSON.stringify(account) : null },
        }, caller);
      }

      ctx.effect(entry.group('weixin', '把微信个人号私聊接到当前 Hostlet 主题。'));
      ctx.effect(entry.op({
        name: 'weixin.status', about: '查看微信插件的连接、绑定主题与发信状态。',
        http: ['GET', '/api/weixin/status'],
        run: () => {
          const topicId = store.route.activeTopicId;
          return {
            ...(live ? live.status() : { state: saved ? 'invalid' : 'idle' }),
            ...(binding && topicId ? { topicId, topicTitle: topics.get(topicId)?.title } : {}),
            ...(member ? { handle: members.get(member.id)?.handle } : {}),
            ...(attempt && attempt.expiresAt > Date.now() && topicId ? { loginTopicId: topicId } : {}),
          };
        },
      }));
      ctx.effect(entry.op({
        name: 'weixin.topic_state', about: '读取当前主题和扫码前可选的初始主题。',
        http: ['POST', topicPath + '/state'], localPage: true,
        run(): ConfigurationOperationResult {
          if (saved && !binding) return { state: 'error', label: '扫码凭据无效，请断开后重新扫码' };
          if (!live) {
            const id = store.route.activeTopicId;
            const picked = id ? active(id) : undefined;
            return { state: 'done', label: '初始主题（可选）' + (picked ? ' · ' + picked.title : '') };
          }
          const current = live.currentTopic();
          return { state: 'done', label: current?.title ?? '当前主题不可用，请选择主题' };
        },
      }));
      ctx.effect(entry.op({
        name: 'weixin.select_topic', about: '在插件设置中选择初始主题或切换当前主题。', topic: 'topicId',
        input: { type: 'object', properties: { topicId: { type: 'string', description: '主题' } }, required: ['topicId'], additionalProperties: false },
        http: ['POST', topicPath + '/select'], localPage: true,
        run({ topicId }): ConfigurationOperationResult {
          if (live) {
            const result = live.selectTopic(topicId);
            return { state: result.ok ? 'done' : 'error', label: result.text };
          }
          const picked = active(topicId);
          if (!picked) return { state: 'error', label: '请选择一个活跃主题' };
          store.route.select(topicId, () => undefined);
          return { state: 'done', label: '初始主题（可选） · ' + picked.title };
        },
      }));
      ctx.effect(entry.op({
        name: 'weixin.login_state', about: '读取微信设置中当前的扫码步骤。',
        http: ['POST', loginPath + '/state'], localPage: true,
        run(): ConfigurationOperationResult {
          if (saved) return {
            state: 'done', step: 'disconnect', label: binding ? '已连接微信' : '凭据无效，请断开后重新扫码',
          };
          if (attempt?.image && attempt.expiresAt > Date.now()) {
            return { step: 'qr-status', ...challenge(attempt, true) };
          }
          if (attempt?.image) cancel();
          return { state: 'done', step: 'qr-generate' };
        },
      }));
      ctx.effect(entry.op({
        name: 'weixin.qr_generate', about: '生成微信扫码挑战，可指定初始主题。', topic: 'topicId',
        input: { type: 'object', properties: { topicId: { type: 'string', description: '初始主题（可选）' } }, additionalProperties: false },
        http: ['POST', loginPath + '/generate'], localPage: true,
        async run({ topicId }): Promise<ConfigurationOperationResult> {
          if (saved) return { state: 'error', label: '请先断开当前微信连接', step: 'disconnect' };
          if (topicId !== undefined) {
            if (!active(topicId)) return { state: 'error', label: '请选择一个活跃主题' };
            store.route.select(topicId, () => undefined);
          }
          if (attempt && (attempt.expiresAt > Date.now() || attempt.state === 'saving')) {
            if (!attempt.image) return { state: 'error', label: '二维码正在生成' };
            return { ...challenge(attempt, true), state: 'done' };
          }

          cancel();
          const current: Attempt = {
            id: randomUUID(), expiresAt: Date.now() + QR_TTL,
            controller: new AbortController(), state: 'generating',
          };
          attempt = current;
          const { signal } = current.controller;
          try {
            current.code = await getCode(signal);
            current.image = await QRCode.toDataURL(current.code.content, { width: 248, margin: 3 });
            signal.throwIfAborted();
            current.state = 'waiting';
            await remember(current);
            return { ...challenge(current, true), state: 'done' };
          } catch (error) {
            if (!signal.aborted && !(error instanceof ILinkError)) console.warn('[weixin] QR rendering failed');
            if (attempt === current) cancel();
            return { state: 'error', label: error instanceof ILinkError ? error.message : '未能生成微信登录二维码' };
          }
        },
      }));
      async function poll(caller: Caller, pin?: string): Promise<ConfigurationOperationResult> {
        const expired: ConfigurationOperationResult = { state: 'error', label: '二维码已过期，请重新生成', step: 'qr-generate' };
        const current = attempt;
        if (!current) return expired;
        if (current.state === 'saving') return { state: 'pending', label: '正在保存' };
        if (current.expiresAt < Date.now()) {
          cancel();
          return expired;
        }
        if (pin && current.state !== 'pin') return { state: 'error', label: '当前扫码步骤无需验证码' };
        if (!current.code || current.polling || (current.state === 'pin' && !pin)) return challenge(current);

        current.polling = true;
        const { signal } = current.controller;
        try {
          const result = await checkCode(current.code, pin, signal);
          if (signal.aborted || current.expiresAt <= Date.now()) return expired;
          switch (result.state) {
            case 'redirect':
              current.code.origin = result.origin;
              current.state = 'scanned';
              await remember(current);
              return { state: 'pending', step: 'qr-status', label: '已扫码，请在微信上确认', expiresAt: current.expiresAt };
            case 'confirmed':
              current.state = 'saving';
              cache.discard();
              await save({ ...result.account, sessionId: current.id }, caller);
              return { state: 'done', render: 'status', label: '已连接微信', saved: true };
            case 'expired':
              cancel();
              return expired;
            case 'already_bound':
              cancel();
              return { state: 'error', label: '该微信已在别处绑定', step: 'qr-generate' };
            default:
              const changed = current.state !== result.state;
              current.state = result.state;
              if (changed) await remember(current);
              return { step: 'qr-status', ...challenge(current) };
          }
        } catch (error) {
          if (current.state === 'saving') {
            cancel();
            return { state: 'error', label: '微信扫码凭据未能保存', step: 'qr-generate' };
          }
          if (signal.aborted) return expired;
          return { ...challenge(current), label: error instanceof ILinkError ? error.message : '未能获取微信扫码状态' };
        } finally {
          current.polling = false;
        }
      }
      ctx.effect(entry.op({
        name: 'weixin.qr_status', about: '查询二维码状态并在确认后保存扫码凭据。',
        http: ['POST', loginPath + '/status'], localPage: true,
        run: (_input, caller) => poll(caller),
      }));
      ctx.effect(entry.op({
        name: 'weixin.verify_code', about: '提交当前扫码的微信验证码。',
        input: { type: 'object', properties: { pin: { type: 'string', description: '微信验证码' } }, required: ['pin'], additionalProperties: false },
        http: ['POST', loginPath + '/verify'], localPage: true,
        run({ pin }, caller) {
          if (!/^[0-9]{4,8}$/.test(pin)) throw new Error('请输入 4 至 8 位数字验证码');
          return poll(caller, pin);
        },
      }));
      ctx.effect(entry.op({
        name: 'weixin.disconnect', about: '取消正在进行的扫码，或清除微信登录凭据和绑定。',
        http: ['POST', loginPath + '/disconnect'], localPage: true,
        async run(_input, caller): Promise<ConfigurationOperationResult> {
          if (attempt?.state === 'saving') return { state: 'error', label: '正在保存，请稍候' };
          cancel();
          if (saved) await save(null, caller);
          return { state: 'done', render: 'status', label: '已断开', saved: true };
        },
      }));

      if (binding && member) live = bridge(binding, member, host, store);
      stop = async () => {
        attempt?.controller.abort();
        await live?.stop();
      };
    },
    async stop() { await stop?.(); },
  };
}
