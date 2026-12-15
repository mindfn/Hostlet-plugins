import { join } from 'node:path';
import { acpClientPlugin, catalogOutput, windowTokens } from 'hostlet/adapter-kit';
import type { AcpClient, AcpRpcError } from 'hostlet/adapter-kit';
import { devinQuota } from './quota.ts';
import * as sdk from 'hostlet/sdk';

const inProcess = ['--process-model', 'in-process'];

const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const modelReset = /^ Please try again later or switch to a different model\. Your limit will reset in [^().\r\n]+ \(at (?:([A-Z][a-z]{2}) ([1-9]|[12]\d|3[01]) )?([01]\d|2[0-3]):([0-5]\d) UTC\)\.(?: \(trace ID: [\da-f]+\))?$/;
const modelLimit = 'You have reached the rate limit for this model.';

function modelLimitDetail(error?: AcpRpcError): string | undefined {
  if (error?.code !== -32010 || error.data?.['cognition.ai/errorKind'] !== 'unavailable'
    || error.data['cognition.ai/retryable'] !== true || !error.message?.startsWith(modelLimit)) return;
  return error.message.slice(modelLimit.length);
}

export const devinRetryAt: NonNullable<AcpClient['retryAt']> = (error, now) => {
  const match = modelReset.exec(modelLimitDetail(error) ?? '');
  if (!match) return;
  // Devin includes the month and day when this short window ends on the next UTC date.
  const date = new Date(now);
  if (match[1] && (months[date.getUTCMonth()] !== match[1] || date.getUTCDate() !== Number(match[2]))) {
    date.setUTCDate(date.getUTCDate() + 1);
    if (months[date.getUTCMonth()] !== match[1] || date.getUTCDate() !== Number(match[2])) return;
  }
  const at = date.setUTCHours(Number(match[3]), Number(match[4]), 0, 0);
  return at > now ? at : undefined;
};

function accountConfigArgs(env: NodeJS.ProcessEnv): string[] {
  return env.XDG_DATA_HOME ? ['--config', join(env.XDG_DATA_HOME, '..', 'config', 'devin', 'config.json')] : [];
}

function accountCommand(env: NodeJS.ProcessEnv, ...args: string[]): [string, ...string[]] {
  return ['devin', ...accountConfigArgs(env), ...args, ...inProcess];
}

/**
 * Devin over ACP. Measured: a prompt sent while a turn runs joins that turn (both calls resolve with the same result), so input can be appended.
 * Measured (3000.14.30821): it lists its sessions by directory, and one made in a terminal in another directory loads here and remembers what was said;
 * while another process has it open the load is refused.
 */
export const devinAdapterPlugin = acpClientPlugin(
  sdk,
  {
    id: 'devin', title: 'Devin', command: 'devin', args: ['acp'], append: true, sessions: true,
    textBeforeTools: 'progress', requireModelConfirmation: true,
    quotaAccountEnv: ['HOME', 'USERPROFILE', 'XDG_DATA_HOME', 'LOCALAPPDATA', 'WINDSURF_API_KEY'],
    account: {
      env: (dir) => ({
        // Devin uses XDG for credentials, sessions and cache. Keep the developer's home and config for its tools.
        XDG_DATA_HOME: join(dir, 'data'), XDG_CACHE_HOME: join(dir, 'cache'),
        DEVIN_SESSIONS_DIR: undefined, DEVIN_SESSION_STORE: undefined, CHISEL_SESSION_DB: undefined,
        DEVIN_API_KEY: undefined, WINDSURF_API_KEY: undefined,
      }),
      // Under XDG_DATA_HOME and XDG_CACHE_HOME above: the session store (SQLite with its WAL), summaries, logs and cache.
      storage: () => [
        { path: 'data/devin/cli/sessions.db', kind: 'sessions' },
        { path: 'data/devin/cli/sessions.db-wal', kind: 'sessions' },
        { path: 'data/devin/cli/sessions.db-shm', kind: 'sessions' },
        { path: 'data/devin/cli/summaries', kind: 'sessions' },
        { path: 'data/devin/cli/logs', kind: 'log' },
        { path: 'cache/devin', kind: 'cache' },
      ],
      methods: [{
        id: 'login',
        name: 'Devin 登录',
        credentialFile: (dir) => join(dir, 'data', 'devin', 'credentials.toml'),
        login: (env) => accountCommand(env, 'auth', 'login', '--force-manual-token-flow'),
        logout: (env) => accountCommand(env, 'auth', 'logout'),
        loginBrowser: { endpoint: 'https://app.devin.ai/auth/cli/continue' },
      }],
    },
    quota: devinQuota,
    accountArgs(env, args) {
      const subcommand = Math.max(args.indexOf('acp'), 0);
      const global = args.slice(0, subcommand);
      const config = global.some((arg) => arg === '--config' || arg.startsWith('--config=')) ? [] : accountConfigArgs(env);
      const end = args.at(-1) === '--' ? args.length - 1 : args.length;
      return { args: [...global, ...config, ...args.slice(subcommand, end), ...inProcess, ...args.slice(end)] };
    },
    skillsDir: '.agents/skills',   // `devin skills paths`: project skills are read from here
    memberTemplate: { name: 'Cog', color: { primary: '#FFD389' }, avatarPath: '/avatars/devin.svg', options: { handoffAt: 0.85 } },
    icon: '/clients/devin.svg',
    async modelWindows(env) {
      const args = ['models', 'list', '--format', 'json'];
      const [command, ...flags] = env ? accountCommand(env, ...args) : ['devin', ...args];
      const listing = JSON.parse(await catalogOutput(command, flags, env)) as {
        families: { variants: { model_uid: string; max_context_tokens?: number }[] }[];
      };
      return new Map(listing.families.flatMap(({ variants }) =>
        variants.map(({ model_uid, max_context_tokens }) => [model_uid, windowTokens(max_context_tokens)] as const),
      ));
    },
    sessionMeta(meta) {
      if (meta['cognition.ai/hasUserMessages'] === false) return false;
      if (!meta['cognition.ai/isLocked']) return {};
      const pid = meta['cognition.ai/lockHolderPid'];
      return { held: typeof pid === 'number' ? { pid } : {} };
    },
    loadError(data) {
      const kind = data['cognition.ai/errorKind'];
      if (kind === 'session_not_found') return new sdk.SessionGoneError('客户端里没有这个会话（没说过话的空会话也接不上）');
      if (kind === 'session_locked') {
        const pid = data['cognition.ai/lockHolderPid'];
        return `这个会话在别的进程里开着${pid ? `（pid ${pid}）` : ''}，先把那边关掉再接`;
      }
    },
    failure(data, error) {
      const kind = data['cognition.ai/errorKind'];
      if (kind === 'resource_exhausted' || kind === 'permission_denied') return 'account';
      if (kind === 'unavailable') return modelLimitDetail(error) === undefined ? 'provider' : 'account';
    },
    retryAt: devinRetryAt,
    tokenFromMeta(meta, field) {
      return meta[`cognition.ai/${field}`];
    },
  },
  '通过 devin acp 接 Devin。实测：回合进行中再发的输入会并入当前这一轮，所以支持追加。',
);

export default devinAdapterPlugin;
