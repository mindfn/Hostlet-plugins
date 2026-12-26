import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  acpClientPlugin, createClientSetup, detectCommand, isUpdateAvailable, parseSemver,
  type AcpRpcError, type ClientSetup, type ClientSetupController, type ClientUpdateInfo,
} from 'hostlet/adapter-kit';
import type { ApiKey, Ctx, ExternalPluginContext, Home, Plugin } from 'hostlet/sdk';
import * as sdk from 'hostlet/sdk';
import { CREDENTIALS_FILE, readAccountToken } from './credentials.ts';

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));
const ACCOUNT_CLI = join(PLUGIN_DIR, 'account-cli.ts');
const ACCOUNT_ROUTE_PATCH = join(PLUGIN_DIR, 'account-route.yml');
const HOSTLET_API_KEY_ENV = 'HOSTLET_DSH_API_KEY';
const DSH_PACKAGE = '@deepseek-ai/dsh';
const NPM_REGISTRY = 'https://registry.npmjs.org';

/**
 * dsh ships from npm, and its `latest` tag currently points at release candidates.
 * The check reads the same `latest` tag that install and upgrade use, so a notice always names a version
 * the upgrade command will actually reach (never the separate `alpha` channel).
 */
export const deepseekClientSetup: ClientSetup = {
  command: 'dsh',
  install() {
    return { command: ['npm', 'install', '-g', `${DSH_PACKAGE}@latest`], summary: `npm install -g ${DSH_PACKAGE}@latest` };
  },
  upgrade({ source }) {
    const pkg = source?.kind === 'npm' ? (source.packageName ?? DSH_PACKAGE) : DSH_PACKAGE;
    return { command: ['npm', 'install', '-g', `${pkg}@latest`], summary: `npm install -g ${pkg}@latest`, latest: dshLatest };
  },
};

/** What `npm install -g @deepseek-ai/dsh@latest` installs: the npm `latest` tag only, never a newer prerelease tag. */
async function dshLatest({ currentVersion, signal }: { currentVersion: string; signal: AbortSignal }): Promise<ClientUpdateInfo | undefined> {
  const current = parseSemver(currentVersion);
  if (!current) return undefined;
  const response = await fetch(`${NPM_REGISTRY}/${encodeURIComponent(DSH_PACKAGE)}/latest`, {
    headers: { accept: 'application/json' }, signal,
  });
  if (!response.ok) return undefined;
  const payload = await response.json() as { version?: unknown };
  const latest = typeof payload.version === 'string' ? parseSemver(payload.version)?.normalized : undefined;
  if (!latest || !isUpdateAvailable(current.normalized, latest)) return undefined;
  return { current: current.normalized, latest, releaseUrl: `https://www.npmjs.com/package/${DSH_PACKAGE}` };
}

/** Clears inherited DeepSeek auth variables when running inside an isolated managed account directory. */
const CLEAN_ACCOUNT_ENV: NodeJS.ProcessEnv = {
  DEEPSEEK_API_KEY: undefined,
  DEEPSEEK_BASE_URL: undefined,
  DSH_WEB_URL: undefined,
};

const PIAI_PROTOCOL: Record<ApiKey['protocol'], { api: string; defaultBaseURL: string }> = {
  openai: { api: 'openai-completions', defaultBaseURL: 'https://api.openai.com/v1' },
  'openai-responses': { api: 'openai-responses', defaultBaseURL: 'https://api.openai.com/v1' },
  anthropic: { api: 'anthropic-messages', defaultBaseURL: 'https://api.anthropic.com' },
  gemini: { api: 'google-generative-ai', defaultBaseURL: 'https://generativelanguage.googleapis.com/v1beta' },
};

/** Extract bare model id whether a member stored `"model"` or an opaque ACP tuple `'["provider","model"]'`. */
function bareModelId(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[1] === 'string' && parsed[1].trim()) {
        return parsed[1].trim();
      }
    } catch { /* treat as plain model id */ }
  }
  return trimmed;
}

function isOfficialDeepSeekEndpoint(endpoint?: string): boolean {
  const trimmed = endpoint?.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'api.deepseek.com') return false;
    const path = parsed.pathname.replace(/\/+$/, '');
    return path === '' || path === '/anthropic' || path === '/anthropic/v1';
  } catch {
    return false;
  }
}

function normalizePiAiBaseURL(protocol: ApiKey['protocol'], endpoint?: string): string {
  const trimmed = endpoint?.trim();
  if (!trimmed) return PIAI_PROTOCOL[protocol].defaultBaseURL;
  const clean = trimmed.replace(/\/+$/, '');
  if (protocol === 'anthropic') return clean.replace(/\/v1$/i, '');
  return clean;
}

function buildKeyPatch(key: ApiKey, modelId: string, contextWindow?: number): { provider: string; patch: unknown[] } {
  if (key.protocol === 'anthropic' && isOfficialDeepSeekEndpoint(key.endpoint)) {
    return {
      provider: 'deepseek-official',
      patch: [
        {
          id: 'llm-deepseek',
          config: {
            apiKeyEnv: HOSTLET_API_KEY_ENV,
            baseURL: 'https://api.deepseek.com/anthropic',
            ...(contextWindow === undefined ? {} : { defaultContextWindow: contextWindow }),
          },
        },
        {
          id: 'acp',
          config: { provider: 'deepseek-official', model: modelId },
        },
      ],
    };
  }

  const target = PIAI_PROTOCOL[key.protocol];
  return {
    provider: 'hostlet',
    patch: [
      {
        id: 'llm-pi-ai',
        config: {
          providers: {
            hostlet: {
              displayName: 'Hostlet',
              apiKeyEnv: HOSTLET_API_KEY_ENV,
              api: target.api,
              baseURL: normalizePiAiBaseURL(key.protocol, key.endpoint),
              models: [
                {
                  id: modelId,
                  name: modelId,
                  ...(contextWindow === undefined ? {} : { contextWindow }),
                },
              ],
            },
          },
        },
      },
      {
        id: 'acp',
        config: { provider: 'hostlet', model: modelId },
      },
    ],
  };
}

export function deepseekAdapterPlugin(home: Home, ext?: ExternalPluginContext): Plugin {
  const pluginId = ext?.id ?? 'adapter-deepseek';
  const version = ext?.manifest?.version;
  const icon = `/api/plugins/${encodeURIComponent(pluginId)}/icon${version ? `?v=${encodeURIComponent(version)}` : ''}`;
  const plugin = acpClientPlugin(
    sdk,
    {
      id: 'deepseek',
      title: 'DeepSeek',
      icon,
      command: 'dsh',
      args: ['--profile', 'acp'],
      memberTemplate: { name: 'DeepSeek' },
      skillsDir: '.dsh/skills',
      textBeforeTools: 'progress',
      // Read in dsh-acp (0.2.2-rc.5 and 0.3.0-rc.4): it leaves out ACP's `name`, and the title of a call is the tool's name.
      toolCall: ({ title }) => (title ? { name: title } : undefined),
      account: {
        env: (dir) => ({ ...CLEAN_ACCOUNT_ENV, DSH_HOME: dir }),
        methods: [{
          id: 'login', name: 'DeepSeek 账号登录',
          credentialFile: (dir) => join(dir, CREDENTIALS_FILE),
          checkLogin: (dir) => readAccountToken(dir) !== undefined,
          login: [process.execPath, ACCOUNT_CLI],
        }],
        storage: () => [
          { path: 'cache', kind: 'cache' },
          { path: 'llm-deepseek', kind: 'cache' },
          { path: 'sessions', kind: 'sessions' },
        ],
      },
      accountArgs(env, args) {
        if (!env.DSH_HOME) return [];
        const insertAt = args.findIndex((arg) => arg === '--patch' || arg.startsWith('--patch='));
        if (insertAt === -1) return ['--patch', ACCOUNT_ROUTE_PATCH];
        return { args: [...args.slice(0, insertAt), '--patch', ACCOUNT_ROUTE_PATCH, ...args.slice(insertAt)] };
      },
      keys: { protocols: ['openai', 'openai-responses', 'anthropic', 'gemini'], contextWindow: true },
      prepare({ command, key, model, contextWindow }) {
        if (!key || !model) return {};
        const modelId = bareModelId(model);
        const { provider, patch } = buildKeyPatch(key, modelId, contextWindow);
        const temp = home.storage.temporary('deepseek-key');
        const patchPath = join(temp.path, 'patch.yml');
        try {
          writeFileSync(patchPath, `${JSON.stringify(patch, null, 2)}\n`, { mode: 0o600 });
        } catch (error) {
          temp.release();
          throw error;
        }
        return {
          command: [...command, '--patch', patchPath],
          env: { [HOSTLET_API_KEY_ENV]: key.apiKey },
          model: JSON.stringify([provider, modelId]),
          temp,
        };
      },
      loadError(_data: Record<string, unknown>, error?: AcpRpcError) {
        if (error?.code === -32602 && error.message?.startsWith('Invalid params: session is not resumable: ')) {
          return new sdk.SessionGoneError(error.message);
        }
      },
    },
    '通过 dsh --profile acp 接入官方 DeepSeek Harness。支持本机 dsh 凭据、Hostlet 托管 DeepSeek 账号登录与 Hostlet API 密钥。',
  );
  return {
    ...plugin,
    start(ctx) {
      plugin.start!(ctx);
      if (!ext) return;
      clientSetupOps(ctx, createClientSetup(ctx, {
        host: sdk, home, ext, id: 'deepseek', title: 'DeepSeek', command: 'dsh',
        detect: () => detectCommand('dsh', sdk), setup: deepseekClientSetup,
      }), 'DeepSeek');
    },
  };
}

/** Wires the client install/upgrade control declared in this plugin's `plugin.yaml` to the shared kit flow. */
function clientSetupOps(ctx: Ctx, client: ClientSetupController, title: string): void {
  const entry = ctx.when('entry');
  if (!entry) return;
  const base = '/api/plugins/adapter-deepseek/client/';
  ctx.effect(entry.op({ name: 'adapter_deepseek.client_status', about: `读取 ${title} 客户端的安装、版本和升级任务状态。`, http: ['POST', base + 'status'], run: client.status }));
  ctx.effect(entry.op({ name: 'adapter_deepseek.client_install', about: `在本地控制台终端安装 ${title} 客户端。`, http: ['POST', base + 'install'], localPage: true, run: client.install }));
  ctx.effect(entry.op({ name: 'adapter_deepseek.client_upgrade', about: `在本地控制台终端升级 ${title} 客户端。`, http: ['POST', base + 'upgrade'], localPage: true, run: client.upgrade }));
  ctx.effect(entry.op({ name: 'adapter_deepseek.client_progress', about: `重新打开正在运行的 ${title} 安装/升级终端。`, http: ['POST', base + 'progress'], localPage: true, run: client.progress }));
  if (client.check) ctx.effect(entry.op({ name: 'adapter_deepseek.client_check', about: `立即检查 ${title} 客户端是否有新版本。`, http: ['POST', base + 'check'], run: client.check }));
}

export default deepseekAdapterPlugin;
