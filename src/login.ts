// Feishu app registration follows the device flow used by Clowder AI's MIT connector.
import QRCode from 'qrcode';
import type { Caller, ConfigurationOperationResult, Ctx, ExternalPluginContext, Home } from 'hostlet/sdk';
import type { Region } from './feishu.ts';

const registration = {
  feishu: 'https://accounts.feishu.cn/oauth/v1/app/registration',
  lark: 'https://accounts.larksuite.com/oauth/v1/app/registration',
};
const path = '/api/plugins/feishu/qr';
const field = 'feishu_qr_login';
const timeout = 600_000;

interface RegistrationReply {
  supported_auth_methods?: unknown;
  verification_uri_complete?: unknown;
  device_code?: unknown;
  interval?: unknown;
  expire_in?: unknown;
  error?: unknown;
  client_id?: unknown;
  client_secret?: unknown;
}

interface Challenge {
  code: string;
  image: string;
  expiresAt: number;
  interval: number;
  nextPoll: number;
  checking: boolean;
  saving?: true;
}

const seconds = (value: unknown, fallback: number) => {
  const n = typeof value === 'string' || typeof value === 'number' ? Number(value) : NaN;
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

async function request(region: Region, params: Record<string, string>, signal: AbortSignal): Promise<RegistrationReply> {
  const response = await fetch(registration[region], {
    method: 'POST', body: new URLSearchParams(params), redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
  });
  const reply = await response.json() as RegistrationReply;
  if (!response.ok && typeof reply.error !== 'string') throw new Error('飞书授权服务暂不可用');
  return reply;
}

async function createChallenge(region: Region, signal: AbortSignal): Promise<Challenge> {
  const init = await request(region, { action: 'init' }, signal);
  if (!Array.isArray(init.supported_auth_methods) || !init.supported_auth_methods.includes('client_secret')) {
    throw new Error('当前应用平台不支持扫码授权');
  }
  const start = await request(region, {
    action: 'begin', archetype: 'PersonalAgent', auth_method: 'client_secret', request_user_info: 'open_id',
  }, signal);
  if (typeof start.verification_uri_complete !== 'string' || typeof start.device_code !== 'string' || !start.device_code) {
    throw new Error('飞书未返回扫码挑战');
  }
  const uri = new URL(start.verification_uri_complete), domain = region === 'lark' ? 'larksuite.com' : 'feishu.cn';
  if (uri.protocol !== 'https:' || (uri.hostname !== domain && !uri.hostname.endsWith('.' + domain))) {
    throw new Error('飞书返回了无效的授权地址');
  }
  uri.searchParams.set('from', 'onboard');
  const interval = Math.max(1000, seconds(start.interval, 5) * 1000);
  const expiresAt = Date.now() + Math.min(timeout, seconds(start.expire_in, 600) * 1000);
  const image = await QRCode.toDataURL(uri.toString(), { width: 320, margin: 2 });
  return { code: start.device_code, image, interval, expiresAt, nextPoll: Date.now() + interval, checking: false };
}

export function registerLogin(ctx: Ctx, home: Home, ext: ExternalPluginContext): void {
  const entry = ctx.get('entry');
  const region: Region = ext.config.get('region') === 'lark' ? 'lark' : 'feishu';
  const configured = !!ext.config.get('appId') && !!ext.secrets.get('appSecret');
  const cache = home.storage.cacheFile<Challenge>('plugin-qr', [ext.id, region]);
  const previous = cache.read();
  let attempt: { controller: AbortController; challenge?: Challenge } | undefined;
  if (!configured && previous && previous.expiresAt > Date.now()) {
    attempt = { controller: new AbortController(), challenge: previous };
  } else if (previous) cache.discard();
  const cancel = () => {
    attempt?.controller.abort();
    attempt = undefined;
    cache.discard();
  };
  ctx.effect(() => {
    attempt?.controller.abort();
    if (attempt && !attempt.challenge) cache.discard();
  });

  const save = (updates: Record<string, string | null>, caller: Caller) => entry.invoke('host.plugin_config_set', {
    name: ext.id, operation: field, updates,
  }, caller);
  const expired: ConfigurationOperationResult = { state: 'error', label: '二维码已过期，请重新生成' };
  const waiting = (challenge: Challenge): ConfigurationOperationResult => ({
    state: 'pending', label: '请用飞书或 Lark 扫码授权', expiresAt: challenge.expiresAt, pollAfter: challenge.interval,
  });
  const image = (challenge: Challenge): ConfigurationOperationResult => ({
    ...waiting(challenge), render: 'img', data: { url: challenge.image },
  });

  ctx.effect(entry.op({
    name: 'feishu.login_state', about: '读取插件设置中的飞书授权状态。',
    http: ['POST', path + '/state'], localPage: true,
    run(): ConfigurationOperationResult {
      if (configured) return { state: 'done', step: 'disconnect', label: '应用凭据已设置' };
      const challenge = attempt?.challenge;
      if (challenge && challenge.expiresAt > Date.now()) return { ...image(challenge), step: 'qr-status' };
      if (challenge) cancel();
      return { state: 'done', step: 'qr-generate' };
    },
  }));
  ctx.effect(entry.op({
    name: 'feishu.qr_generate', about: '生成飞书应用扫码授权二维码。',
    http: ['POST', path + '/generate'], localPage: true,
    async run(): Promise<ConfigurationOperationResult> {
      if (configured) return { state: 'error', step: 'disconnect', label: '请先断开当前连接' };
      if (attempt && !attempt.challenge) return { state: 'error', label: '二维码正在生成' };
      if (attempt?.challenge && attempt.challenge.expiresAt > Date.now()) return { ...image(attempt.challenge), state: 'done' };
      cancel();
      const current: NonNullable<typeof attempt> = { controller: new AbortController() };
      attempt = current;
      try {
        current.challenge = await cache.refresh(() => createChallenge(region, current.controller.signal));
        current.controller.signal.throwIfAborted();
        return { ...image(current.challenge), state: 'done' };
      } catch {
        if (attempt === current) cancel();
        return { state: 'error', label: '未能生成飞书授权二维码，请确认应用平台与网络连接' };
      }
    },
  }));
  ctx.effect(entry.op({
    name: 'feishu.qr_status', about: '轮询飞书授权状态，确认后保存凭据。',
    http: ['POST', path + '/status'], localPage: true,
    async run(_input, caller): Promise<ConfigurationOperationResult> {
      const current = attempt, challenge = current?.challenge;
      if (!current || !challenge) return expired;
      if (challenge.expiresAt <= Date.now()) { cancel(); return expired; }
      if (challenge.checking || Date.now() < challenge.nextPoll) return waiting(challenge);
      challenge.checking = true;
      const { signal } = current.controller;
      try {
        const reply = await request(region, { action: 'poll', device_code: challenge.code }, signal);
        if (signal.aborted || challenge.expiresAt <= Date.now()) return expired;
        if (typeof reply.client_id === 'string' && reply.client_id && typeof reply.client_secret === 'string' && reply.client_secret) {
          challenge.saving = true;
          cache.discard();
          await save({ appId: reply.client_id, appSecret: reply.client_secret, mode: 'websocket' }, caller);
          return { state: 'done', label: '已授权', render: 'status', saved: true };
        }
        if (reply.error === 'slow_down') challenge.interval += 5000;
        else if (reply.error === 'expired_token') { cancel(); return expired; }
        else if (reply.error && reply.error !== 'authorization_pending') {
          cancel();
          return { state: 'error', label: reply.error === 'access_denied' ? '授权已拒绝' : '飞书未完成授权，请重新生成二维码' };
        }
        return waiting(challenge);
      } catch {
        if (challenge.saving) { cancel(); return { state: 'error', label: '飞书应用凭据未能保存' }; }
        return signal.aborted ? expired : { ...waiting(challenge), label: '暂未读到授权状态，正在重试' };
      } finally {
        challenge.checking = false;
        challenge.nextPoll = Date.now() + challenge.interval;
      }
    },
  }));
  ctx.effect(entry.op({
    name: 'feishu.disconnect', about: '断开飞书连接并清除应用凭据。',
    http: ['POST', path + '/disconnect'], localPage: true,
    async run(_input, caller): Promise<ConfigurationOperationResult> {
      if (attempt?.challenge?.saving) return { state: 'error', label: '正在保存，请稍候' };
      cancel();
      if (configured) await save({ appId: null, appSecret: null }, caller);
      return { state: 'done', label: '已断开', render: 'status', saved: true };
    },
  }));
}
