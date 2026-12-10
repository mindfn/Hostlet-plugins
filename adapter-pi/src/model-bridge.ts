import type { StreamFn } from '@earendil-works/pi-agent-core';
import type { Api, Model, ProviderId } from '@earendil-works/pi-ai';
import { streamSimple as streamAnthropic } from '@earendil-works/pi-ai/api/anthropic-messages';
import { streamSimple as streamGoogle } from '@earendil-works/pi-ai/api/google-generative-ai';
import { streamSimple as streamOpenAICompletions } from '@earendil-works/pi-ai/api/openai-completions';
import { streamSimple as streamOpenAIResponses } from '@earendil-works/pi-ai/api/openai-responses';
import { ANTHROPIC_MODELS } from '@earendil-works/pi-ai/providers/anthropic.models';
import { GOOGLE_MODELS } from '@earendil-works/pi-ai/providers/google.models';
import { OPENAI_MODELS } from '@earendil-works/pi-ai/providers/openai.models';
import type { ApiKey } from 'hostlet/sdk';

export type SupportedPiApi =
  | 'openai-completions'
  | 'openai-responses'
  | 'anthropic-messages'
  | 'google-generative-ai';

export const DEFAULT_CONTEXT_WINDOW = 128_000;
export const DEFAULT_MAX_TOKENS = 16_384;

const PROTOCOL_CONFIG: Record<ApiKey['protocol'], { api: SupportedPiApi; provider: ProviderId; defaultBaseUrl: string }> = {
  openai: { api: 'openai-completions', provider: 'openai', defaultBaseUrl: 'https://api.openai.com/v1' },
  'openai-responses': { api: 'openai-responses', provider: 'openai', defaultBaseUrl: 'https://api.openai.com/v1' },
  anthropic: { api: 'anthropic-messages', provider: 'anthropic', defaultBaseUrl: 'https://api.anthropic.com' },
  gemini: { api: 'google-generative-ai', provider: 'google', defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta' },
};

type CatalogModel = Model<Api>;

function buildCatalogIndex(catalog: Record<string, unknown>): Map<string, CatalogModel> {
  const index = new Map<string, CatalogModel>();
  for (const entry of Object.values(catalog)) {
    if (!entry || typeof entry !== 'object') continue;
    const model = entry as Partial<CatalogModel>;
    if (typeof model.id === 'string' && typeof model.contextWindow === 'number') {
      index.set(model.id, model as CatalogModel);
    }
  }
  return index;
}

const CATALOG_BY_PROTOCOL: Record<ApiKey['protocol'], Map<string, CatalogModel>> = {
  openai: buildCatalogIndex(OPENAI_MODELS as unknown as Record<string, unknown>),
  'openai-responses': buildCatalogIndex(OPENAI_MODELS as unknown as Record<string, unknown>),
  anthropic: buildCatalogIndex(ANTHROPIC_MODELS as unknown as Record<string, unknown>),
  gemini: buildCatalogIndex(GOOGLE_MODELS as unknown as Record<string, unknown>),
};

export function lookupCatalogModel(protocol: ApiKey['protocol'], modelId: string): CatalogModel | undefined {
  const direct = CATALOG_BY_PROTOCOL[protocol].get(modelId);
  if (direct) return direct;
  // Fall back to searching the other catalogs for gateway-proxied models (e.g. Claude over OpenAI-compatible gateway).
  for (const [proto, map] of Object.entries(CATALOG_BY_PROTOCOL)) {
    if (proto === protocol) continue;
    const hit = map.get(modelId);
    if (hit) return hit;
  }
  return undefined;
}

export function normalizeBaseUrl(protocol: ApiKey['protocol'], endpoint?: string): string {
  const trimmed = endpoint?.trim().replace(/\/+$/, '');
  const base = trimmed || PROTOCOL_CONFIG[protocol].defaultBaseUrl;
  if (protocol === 'anthropic') {
    // @anthropic-ai/sdk appends `/v1/messages` internally; strip trailing `/v1` to avoid `/v1/v1/messages`.
    return base.replace(/\/v1$/i, '');
  }
  if (protocol === 'gemini') {
    // pi-ai sets `httpOptions.apiVersion = ""` expecting the version segment in `baseUrl`.
    return /\/v1(?:beta|alpha)?$/i.test(base) ? base : `${base}/v1beta`;
  }
  return base;
}

export function buildPiModel(input: {
  key: ApiKey;
  modelId: string;
  configuredContextWindow?: number;
}): Model<SupportedPiApi> {
  const { api, provider } = PROTOCOL_CONFIG[input.key.protocol];
  const catalog = lookupCatalogModel(input.key.protocol, input.modelId);
  const baseUrl = normalizeBaseUrl(input.key.protocol, input.key.endpoint);
  const contextWindow = input.configuredContextWindow ?? catalog?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
  const maxTokens = Math.min(catalog?.maxTokens ?? DEFAULT_MAX_TOKENS, contextWindow);

  const model: Model<SupportedPiApi> = {
    id: input.modelId,
    name: catalog?.name ?? input.modelId,
    api,
    provider,
    baseUrl,
    reasoning: catalog?.reasoning ?? false,
    input: catalog?.input ? [...catalog.input] : ['text'],
    cost: catalog?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens,
    ...(catalog?.thinkingLevelMap ? { thinkingLevelMap: catalog.thinkingLevelMap } : {}),
    ...(catalog?.promptCache ? { promptCache: catalog.promptCache } : {}),
    ...(catalog?.inputLimits ? { inputLimits: catalog.inputLimits } : {}),
  };

  // Only inherit API-specific compat hints when the catalog entry uses the exact same wire API.
  if (catalog && catalog.api === api && catalog.compat) {
    (model as { compat?: unknown }).compat = catalog.compat;
  }

  return model;
}

/**
 * Direct four-protocol `StreamFn` router using `@earendil-works/pi-ai/api/*` subpaths.
 * Importing exact protocol modules keeps Bedrock (`@aws-sdk/*` / `@smithy/*`), Vertex,
 * and image/classifier code completely out of the esbuild bundle.
 */
export const fourProtocolStreamFn: StreamFn = (model, context, options) => {
  switch (model.api) {
    case 'openai-completions':
      return streamOpenAICompletions(model as Model<'openai-completions'>, context, options);
    case 'openai-responses':
      return streamOpenAIResponses(model as Model<'openai-responses'>, context, options);
    case 'anthropic-messages':
      return streamAnthropic(model as Model<'anthropic-messages'>, context, {
        cacheRetention: 'short',
        ...options,
      });
    case 'google-generative-ai':
      return streamGoogle(model as Model<'google-generative-ai'>, context, options);
    default:
      throw new Error(`adapter-pi 不支持的协议：${String(model.api)}`);
  }
};
