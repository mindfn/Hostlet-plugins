import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { quotaEnvironment } from 'hostlet/adapter-kit';
import type { QuotaContext, QuotaWindow } from 'hostlet/sdk';

const DEFAULT_API_SERVER_URL = 'https://server.codeium.com';
const USER_STATUS_PATH = '/exa.seat_management_pb.SeatManagementService/GetUserStatus';
const TIMEOUT_MS = 10_000;
const FALLBACK_TTL_MS = 5 * 60_000;
const UNAVAILABLE = 'Devin 暂时无法读取账号额度';
const METADATA_CLIENT = { ideName: 'devin-cli', ideVersion: '0.0.0', extensionVersion: '0.0.0' };

function record(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
}

export function parseDevinCredentials(toml: string): { apiKey?: string; apiServerUrl?: string } {
  const result: { apiKey?: string; apiServerUrl?: string } = {};
  for (const line of toml.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('[')) break;
    const match = /^(windsurf_api_key|api_server_url)\s*=\s*/.exec(trimmed);
    if (!match) continue;
    const rest = trimmed.slice(match[0].length);
    const quote = rest[0];
    if (quote !== '"' && quote !== "'") continue;
    let end = -1;
    if (quote === "'") {
      end = rest.indexOf("'", 1);
    } else {
      for (let index = 1; index < rest.length; index++) {
        if (rest[index] === '\\') index++;
        else if (rest[index] === '"') {
          end = index;
          break;
        }
      }
    }
    if (end === -1) continue;
    if (!/^\s*(?:#.*)?$/.test(rest.slice(end + 1))) continue;
    let value: string;
    try {
      value = quote === '"' ? JSON.parse(rest.slice(0, end + 1)) as string : rest.slice(1, end);
    } catch {
      continue;
    }
    value = value.trim();
    if (!value) continue;
    if (match[1] === 'windsurf_api_key') result.apiKey = value;
    else result.apiServerUrl = value;
  }
  return result;
}

function credentialsFilePath(env: NodeJS.ProcessEnv): string {
  if (env.XDG_DATA_HOME?.trim()) return join(env.XDG_DATA_HOME.trim(), 'devin', 'credentials.toml');
  if (process.platform === 'win32' && env.LOCALAPPDATA?.trim()) return join(env.LOCALAPPDATA.trim(), 'devin', 'credentials.toml');
  const home = env.HOME?.trim() || (process.platform === 'win32' ? env.USERPROFILE?.trim() : undefined) || homedir();
  return join(home, '.local', 'share', 'devin', 'credentials.toml');
}

function userStatusUrl(serverUrl: string | undefined): string | undefined {
  const url = URL.parse(serverUrl ?? DEFAULT_API_SERVER_URL);
  if (!url || url.username || url.password || url.search || url.hash) return;
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) return;
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}${USER_STATUS_PATH}`;
}

async function resolveCredentials(env?: NodeJS.ProcessEnv): Promise<{ apiKey: string; url: string } | undefined> {
  const effective = env ? { ...process.env, ...env } : process.env;
  if (effective.WINDSURF_API_KEY?.trim()) {
    return { apiKey: effective.WINDSURF_API_KEY.trim(), url: userStatusUrl(DEFAULT_API_SERVER_URL)! };
  }
  let content: string;
  try {
    content = await readFile(credentialsFilePath(effective), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new Error(UNAVAILABLE);
  }
  const parsed = parseDevinCredentials(content);
  if (!parsed.apiKey) throw new Error(UNAVAILABLE);
  const url = userStatusUrl(parsed.apiServerUrl);
  if (!url) throw new Error(UNAVAILABLE);
  return { apiKey: parsed.apiKey, url };
}

export function devinQuotaWindows(data: unknown): QuotaWindow[] {
  const userStatus = record(record(data)?.userStatus);
  if (!userStatus) throw new Error(UNAVAILABLE);
  const planStatus = record(userStatus.planStatus);
  if (!planStatus) return [];
  const planInfo = record(planStatus.planInfo);
  const isQuotaBilling = planInfo?.billingStrategy === 'BILLING_STRATEGY_QUOTA';
  const parsePercent = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  const clampPercent = (value: number) => Math.min(100, Math.max(0, Math.round(value)));
  const parseUnixSeconds = (value: unknown) => {
    const seconds = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
    return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : undefined;
  };
  const buildWindow = (label: string, remainingRaw: unknown, resetRaw: unknown): QuotaWindow | undefined => {
    const remaining = parsePercent(remainingRaw);
    const resetsAt = parseUnixSeconds(resetRaw);
    if (remaining === undefined && resetsAt === undefined) return;
    const window: QuotaWindow = { label };
    if (remaining !== undefined) window.usedPercent = clampPercent(100 - remaining);
    else if (isQuotaBilling && resetsAt !== undefined) window.usedPercent = 100;
    if (resetsAt !== undefined) window.resetsAt = resetsAt;
    return window;
  };

  const windows: QuotaWindow[] = [];
  const weekly = buildWindow('每周', planStatus.weeklyQuotaRemainingPercent, planStatus.weeklyQuotaResetAtUnix);
  if (weekly) windows.push(weekly);
  if (planInfo?.hideDailyQuota !== true) {
    const daily = buildWindow('每日', planStatus.dailyQuotaRemainingPercent, planStatus.dailyQuotaResetAtUnix);
    if (daily) windows.push(daily);
  }
  if (windows.length) return windows;

  const available = planStatus.availablePromptCredits;
  if (typeof available === 'number' && Number.isFinite(available) && available > 0) {
    const usedRaw = planStatus.usedPromptCredits;
    const used = typeof usedRaw === 'number' && Number.isFinite(usedRaw) && usedRaw >= 0 ? usedRaw : 0;
    const usedPercent = clampPercent((used / available) * 100);
    const resetsAt = typeof planStatus.planEnd === 'string' ? Date.parse(planStatus.planEnd) : NaN;
    return [{ label: '月度额度', usedPercent, ...(Number.isFinite(resetsAt) ? { resetsAt } : {}) }];
  }
  return [];
}

class TemporaryQuotaError extends Error {}

async function queryUserStatus(url: string, apiKey: string): Promise<QuotaWindow[]> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'connect-protocol-version': '1' },
      body: JSON.stringify({ metadata: { apiKey, ...METADATA_CLIENT } }),
      redirect: 'manual',
      signal,
    });
  } catch {
    throw new TemporaryQuotaError(signal.aborted ? 'Devin 额度查询超时' : UNAVAILABLE);
  }
  if (!response.ok) {
    const status = response.status;
    // The HTTP status already identifies the failure even if closing the body fails too.
    await response.body?.cancel().catch(() => {});
    const message = `Devin 额度查询失败（HTTP ${status}）`;
    if (status === 408 || status === 429 || status >= 500) throw new TemporaryQuotaError(message);
    throw new Error(message);
  }
  let raw: unknown;
  try {
    raw = await response.json();
  } catch (error) {
    if (signal.aborted) throw new TemporaryQuotaError('Devin 额度查询超时');
    if (error instanceof SyntaxError) throw new Error(UNAVAILABLE);
    throw new TemporaryQuotaError(UNAVAILABLE);
  }
  return devinQuotaWindows(raw);
}

const pending = new Map<string, Promise<QuotaWindow[]>>();
const samples = new Map<string, { at: number; windows: QuotaWindow[] }>();

export async function devinQuota(ctx?: QuotaContext): Promise<QuotaWindow[]> {
  if (ctx?.key) return [];
  const creds = await resolveCredentials(quotaEnvironment(ctx));
  if (!creds) return [];
  const id = createHash('sha256').update(JSON.stringify([creds.url, creds.apiKey])).digest('hex');
  const running = pending.get(id);
  if (running) return running;
  const now = Date.now();
  for (const [key, sample] of samples) {
    if (now - sample.at >= FALLBACK_TTL_MS) samples.delete(key);
  }
  const query = queryUserStatus(creds.url, creds.apiKey).then(windows => {
    if (windows.length) samples.set(id, { at: Date.now(), windows: windows.map(w => ({ ...w })) });
    else samples.delete(id);
    return windows;
  }, error => {
    if (error instanceof TemporaryQuotaError) {
      const sample = samples.get(id);
      const at = Date.now();
      if (sample && at - sample.at < FALLBACK_TTL_MS) {
        const valid = sample.windows.filter(w => w.resetsAt === undefined || w.resetsAt > at);
        if (valid.length) return valid.map(w => ({ ...w, cachedAt: sample.at }));
      }
    }
    samples.delete(id);
    throw error;
  }).finally(() => pending.delete(id));
  pending.set(id, query);
  return query;
}
