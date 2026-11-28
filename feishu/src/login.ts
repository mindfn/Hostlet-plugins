// Feishu app registration follows the device flow used by Clowder AI's MIT connector.
import QRCode from 'qrcode';
import type { Caller, ConfigurationOperationResult, Ctx, ExternalPluginContext } from 'hostlet/sdk';
import { record, type Region } from './feishu.ts';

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
  user_info?: unknown;
}

interface ScannedApp {
  appId: string;
  region: Region;
  openId: string;
  topicId: string;
}

function isOpenId(value: unknown): value is string {
  return typeof value === 'string' && /^ou_[a-zA-Z0-9_-]+$/.test(value);
}

export function readScannedApp(raw: string | undefined): ScannedApp | undefined {
  if (!raw) return;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return; }
  const { appId, region, openId, topicId } = record(value);
  if (typeof appId !== 'string' || !/^\S+$/.test(appId) || typeof topicId !== 'string' || !/^\S+$/.test(topicId) ||
      (region !== 'feishu' && region !== 'lark') || !isOpenId(openId)) return;
  return { appId, region, openId, topicId };
}

interface Challenge {
  region: Region;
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

async function createChallenge(signal: AbortSignal): Promise<Challenge> {
  const init = await request('feishu', { action: 'init' }, signal);
  if (!Array.isArray(init.supported_auth_methods) || !init.supported_auth_methods.includes('client_secret')) {
    throw new Error('当前应用平台不支持扫码授权');
  }
  const start = await request('feishu', {
    action: 'begin', archetype: 'PersonalAgent', auth_method: 'client_secret', request_user_info: 'open_id',
  }, signal);
  if (typeof start.verification_uri_complete !== 'string' || typeof start.device_code !== 'string' || !start.device_code) {
    throw new Error('飞书未返回扫码挑战');
  }
  const uri = new URL(start.verification_uri_complete);
  if (uri.protocol !== 'https:' || !['feishu.cn', 'larksuite.com'].some((d) => uri.hostname === d || uri.hostname.endsWith('.' + d))) {
    throw new Error('飞书返回了无效的授权地址');
  }
  uri.searchParams.set('from', 'onboard');
  const interval = Math.max(1000, seconds(start.interval, 5) * 1000);
  const expiresAt = Date.now() + Math.min(timeout, seconds(start.expire_in, 600) * 1000);
  const image = await QRCode.toDataURL(uri.toString(), { width: 320, margin: 2 });
  return { region: 'feishu', code: start.device_code, image, interval, expiresAt, nextPoll: Date.now() + interval, checking: false };
}

export function registerLogin(ctx: Ctx, ext: ExternalPluginContext, configured: boolean, scanned?: ScannedApp): void {
  const entry = ctx.get('entry');
  const topics = ctx.get('topics');
  const available = (id: string) => {
    const topic = topics.get(id);
    return topic && !topic.archivedAt && !topic.deletedAt;
  };
  let attempt: { topicId: string; controller: AbortController; challenge?: Challenge } | undefined;
  const cancel = () => {
    attempt?.controller.abort();
    attempt = undefined;
  };
  ctx.effect(cancel);

  const save = (updates: Record<string, string | null>, caller: Caller) => entry.invoke('host.plugin_config_set', {
    name: ext.id, operation: field, updates,
  }, caller);
  const expired: ConfigurationOperationResult = { state: 'error', step: 'qr-generate', label: '二维码已过期，请重新生成' };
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
      if (configured) {
        const label = scanned ? '扫码人的单聊已绑定到「' + (topics.get(scanned.topicId)?.title ?? scanned.topicId) + '」' : '已设置应用凭据';
        return { state: 'done', step: 'disconnect', label };
      }
      const challenge = attempt?.challenge;
      if (challenge?.saving) return { state: 'pending', step: 'qr-status', label: '正在保存单聊绑定' };
      if (challenge && challenge.expiresAt > Date.now()) return { ...image(challenge), step: 'qr-status' };
      if (challenge) cancel();
      return { state: 'done', step: 'qr-generate' };
    },
  }));
  ctx.effect(entry.op({
    name: 'feishu.qr_generate', about: '生成二维码，将扫码人的单聊绑定到所选主题。', topic: 'topicId',
    input: { type: 'object', properties: { topicId: { type: 'string', minLength: 1, description: '接入扫码人单聊的主题' } },
      required: ['topicId'], additionalProperties: false },
    http: ['POST', path + '/generate'], localPage: true,
    async run({ topicId }): Promise<ConfigurationOperationResult> {
      if (!available(topicId)) return { state: 'error', label: '请选择一个活跃主题' };
      if (configured) return { state: 'error', step: 'disconnect', label: '请先断开当前连接' };
      if (attempt?.challenge?.saving) return { state: 'pending', step: 'qr-status', label: '正在保存单聊绑定' };
      if (attempt?.challenge && attempt.challenge.expiresAt <= Date.now()) cancel();
      if (attempt && attempt.topicId !== topicId) return { state: 'error', label: '另一主题正在等待扫码，请先完成或取消本次授权' };
      if (attempt && !attempt.challenge) return { state: 'error', label: '二维码正在生成' };
      if (attempt?.challenge) return { ...image(attempt.challenge), state: 'done' };
      const current: NonNullable<typeof attempt> = { topicId, controller: new AbortController() };
      attempt = current;
      try {
        current.challenge = await createChallenge(current.controller.signal);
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
      if (challenge.saving) return waiting(challenge);
      if (challenge.expiresAt <= Date.now()) { cancel(); return expired; }
      if (challenge.checking || Date.now() < challenge.nextPoll) return waiting(challenge);
      challenge.checking = true;
      const { signal } = current.controller;
      try {
        const form = { action: 'poll', device_code: challenge.code };
        let reply = await request(challenge.region, form, signal);
        if (challenge.region === 'feishu' && record(reply.user_info).tenant_brand === 'lark' && !reply.client_secret) {
          challenge.region = 'lark';
          reply = await request('lark', form, signal);
        }
        if (signal.aborted || challenge.expiresAt <= Date.now()) return expired;
        if (typeof reply.client_id === 'string' && reply.client_id && typeof reply.client_secret === 'string' && reply.client_secret) {
          const user = record(reply.user_info);
          if (!isOpenId(user.open_id)) {
            cancel();
            return { state: 'error', label: '飞书未返回扫码人的 open_id，无法绑定单聊，请重新授权' };
          }
          if (!available(current.topicId)) {
            cancel();
            return { state: 'error', label: '所选主题已归档或删除，请选择其他主题重新扫码' };
          }
          const registered: ScannedApp = { appId: reply.client_id, region: user.tenant_brand === 'lark' ? 'lark' : challenge.region,
            openId: user.open_id, topicId: current.topicId };
          challenge.saving = true;
          await save({ registeredApp: JSON.stringify(registered), appSecret: reply.client_secret,
            region: registered.region, mode: 'websocket' }, caller);
          return { state: 'done', label: '已授权并绑定扫码人的单聊', render: 'status', saved: true };
        }
        if (reply.error === 'slow_down') challenge.interval += 5000;
        else if (reply.error === 'expired_token' || reply.error === 'invalid_grant') { cancel(); return expired; }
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
      if (configured) await save({ appId: null, appSecret: null, registeredApp: null }, caller);
      return { state: 'done', label: '已断开', render: 'status', saved: true };
    },
  }));
}
