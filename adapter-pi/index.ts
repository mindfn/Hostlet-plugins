import { contextWindowOption, keyedOptions, modelWindowFill } from 'hostlet/adapter-kit';
import type { Adapter, ApiKey, ConfigField, ExternalPluginContext, Home, Plugin } from 'hostlet/sdk';
import { lookupCatalogModel } from './src/model-bridge.ts';
import { createPiInstance, type PiInstanceDependencies } from './src/pi-instance.ts';

const SUPPORTED_PROTOCOLS: ApiKey['protocol'][] = ['openai', 'openai-responses', 'anthropic', 'gemini'];

function formatTokens(n: number): string {
  const unit = n % 1024 === 0 ? 1024 : 1000;
  return n >= unit * unit ? `${+(n / (unit * unit)).toFixed(1)}M` : `${Math.round(n / unit)}K`;
}

async function piOptions(_fresh?: boolean, key?: ApiKey): Promise<ConfigField[]> {
  if (!key) return [];
  const fields = await keyedOptions(key, contextWindowOption(true));
  const modelField = fields[0];
  if (modelField?.suggestions) {
    for (const suggestion of modelField.suggestions) {
      if (!suggestion.value || suggestion.fill?.contextWindow) continue;
      const catalog = lookupCatalogModel(key.protocol, suggestion.value);
      if (catalog?.contextWindow) {
        suggestion.fill = modelWindowFill(catalog.contextWindow);
        if (typeof suggestion.label === 'string' && !suggestion.label.includes('上下文')) {
          suggestion.label = `${suggestion.label} · ${formatTokens(catalog.contextWindow)} 上下文`;
        }
      }
    }
  }
  return fields;
}

export function createPiAdapter(deps: PiInstanceDependencies, options?: { icon?: string }): Adapter {
  return {
    title: 'Pi（内置）',
    ...(options?.icon ? { icon: options.icon } : {}),
    memberTemplate: {
      name: 'Pi',
      color: { primary: '#6E7BF2' },
      options: { handoffAt: 0.85 },
    },
    detect: async () => ({ installed: true }),
    protocols: [...SUPPORTED_PROTOCOLS],
    options: piOptions,
    applies: { tools: 'restart', prompt: 'restart', model: 'restart', options: 'restart' },
    open: (ctx) => createPiInstance(ctx, deps),
  };
}

export default function adapterPiPlugin(home: Home, ext?: ExternalPluginContext): Plugin {
  const pluginId = ext?.id ?? 'adapter-pi';
  const version = ext?.manifest?.version;
  const icon = `/api/plugins/${encodeURIComponent(pluginId)}/icon${version ? `?v=${encodeURIComponent(version)}` : ''}`;
  const sessionsDir = home.path('data', pluginId, 'sessions');
  const adapter = createPiAdapter({ sessionsDir }, { icon });
  return {
    name: pluginId,
    title: 'Pi（内置）',
    about: '基于 pi 分层内核（pi-agent-core / pi-ai / pi-mcp）的进程内 Agent Loop 适配器。持 API Key 即可使用，无需外部 CLI；只接宿主 MCP（外部 MCP 经 ask 审批）。',
    group: '客户端',
    caution: '关掉后，用它的成员正在跑的回合会跑完再结束实例，空闲实例立即结束；这些成员也收不到新消息了。',
    needs: ['instances'],
    start(ctx) {
      ctx.effect(ctx.get('instances').registerAdapter('pi', adapter));
    },
  };
}
