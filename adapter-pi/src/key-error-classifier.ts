import { upstreamCode, upstreamRateLimited, upstreamRetryAt, upstreamStatus } from 'hostlet/adapter-kit';
import type { TurnFailure } from 'hostlet/sdk';

export interface ProviderFailureInput {
  error?: unknown;
  status?: number;
  headers?: Record<string, string>;
  message?: string;
  apiKey?: string;
}

export interface ClassifiedFailure {
  failure?: TurnFailure;
  retryAt?: number;
  message: string;
}

export function redactSecret(text: string, apiKey?: string): string {
  if (!apiKey) return text;
  let output = text.replaceAll(apiKey, '[已隐藏]');
  const encoded = encodeURIComponent(apiKey);
  if (encoded && encoded !== apiKey) {
    output = output.replaceAll(encoded, '[已隐藏]');
  }
  return output;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseEmbeddedJson(text: string): Record<string, unknown> | undefined {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try {
    const parsed: unknown = JSON.parse(text.slice(start, end + 1));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function extractNumericStatus(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 100 && value < 600) return value;
  return undefined;
}

function extractErrorEnvelope(input: ProviderFailureInput): {
  status?: number;
  codes: unknown[];
  retrySources: Record<string, unknown>[];
  rawMessage: string;
} {
  const err = input.error;
  const rawMessage = input.message
    ?? (err instanceof Error ? err.message : typeof err === 'string' ? err : err ? String(err) : '模型调用失败');

  let status = extractNumericStatus(input.status);
  const codes: unknown[] = [];
  const retrySources: Record<string, unknown>[] = [];

  if (input.headers) retrySources.push({ headers: input.headers });

  const inspectObject = (obj: unknown, depth = 0) => {
    if (!isRecord(obj) || depth > 4) return;
    if (status === undefined) {
      status = extractNumericStatus(obj.status) ?? extractNumericStatus(obj.statusCode);
    }
    if (obj.code !== undefined) codes.push(obj.code);
    if (obj.type !== undefined) codes.push(obj.type);
    if (obj.errorCode !== undefined) codes.push(obj.errorCode);
    retrySources.push(obj);
    if (isRecord(obj.error)) inspectObject(obj.error, depth + 1);
    if (isRecord(obj.cause)) inspectObject(obj.cause, depth + 1);
    if (isRecord(obj.response)) inspectObject(obj.response, depth + 1);
  };

  inspectObject(err);

  const embedded = parseEmbeddedJson(rawMessage);
  if (embedded) inspectObject(embedded);

  if (status === undefined) {
    const statusMatch = /\b(?:HTTP\s+|status[:=\s]+)?(401|402|407|429|5\d\d)\b/i.exec(rawMessage);
    if (statusMatch) status = Number(statusMatch[1]);
  }

  return { status, codes, retrySources, rawMessage };
}

/**
 * Classifies upstream LLM failures to Hostlet's `TurnFailure` vocabulary using
 * `@hostlet/adapter-kit` helpers and redacts any leaked API key material.
 *
 * Unknown errors and ordinary 400 validation errors intentionally return
 * `failure: undefined` so Hostlet routes them to `recovery` instead of falsely
 * raising `member-health` account/provider cards.
 */
export function classifyProviderFailure(input: ProviderFailureInput, now = Date.now()): ClassifiedFailure {
  const { status, codes, retrySources, rawMessage } = extractErrorEnvelope(input);
  const message = redactSecret(rawMessage, input.apiKey);

  let retryAt: number | undefined;
  for (const source of retrySources) {
    retryAt = upstreamRetryAt(source, now);
    if (retryAt !== undefined) break;
  }

  // 1. Explicit structured upstream codes (quota/auth/network/provider) take precedence.
  for (const code of codes) {
    const mapped = upstreamCode(code);
    if (mapped === 'account') return { failure: 'account', ...(retryAt !== undefined ? { retryAt } : {}), message };
  }

  // 2. HTTP 401 / 402 -> account; 407 -> network; 5xx -> provider.
  const statusFailure = upstreamStatus(status);
  if (statusFailure) {
    return { failure: statusFailure, ...(retryAt !== undefined ? { retryAt } : {}), message };
  }

  // 3. Explicit rate-limit without an account/quota depletion code -> provider.
  const rateLimited = status === 429 || retrySources.some((source) => upstreamRateLimited(source));
  if (rateLimited) {
    return { failure: 'provider', ...(retryAt !== undefined ? { retryAt } : {}), message };
  }

  // 4. Other structured provider / network codes.
  for (const code of codes) {
    const mapped = upstreamCode(code);
    if (mapped) return { failure: mapped, ...(retryAt !== undefined ? { retryAt } : {}), message };
  }

  // 5. Transport / socket errors surfaced only in error message (e.g. fetch failed / ECONNRESET).
  const netCode = /\b(ECONNRESET|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_SOCKET)\b/.exec(rawMessage)?.[1];
  if (netCode) {
    const mapped = upstreamCode(netCode);
    if (mapped) return { failure: mapped, ...(retryAt !== undefined ? { retryAt } : {}), message };
  }
  if (/\b(?:fetch failed|network error|socket hang up|connection reset|timed out)\b/i.test(rawMessage)) {
    return { failure: 'network', ...(retryAt !== undefined ? { retryAt } : {}), message };
  }

  return { ...(retryAt !== undefined ? { retryAt } : {}), message };
}
