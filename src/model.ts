export type ItemKind = 'pr' | 'issue';
export type ProviderState = 'open' | 'closed' | 'merged';
export type CiStatus = 'pass' | 'fail' | 'pending' | 'unknown';
export type AutoTrackMode = 'manual' | 'new_items';

export type PrBoardState = 'has_conflict' | 'needs_review' | 'in_review' | 'awaiting_external' | 'merged' | 'closed';
export type IssueBoardState = 'unreplied' | 'discussing' | 'awaiting_external' | 'accepted' | 'closed';
export type BoardState = PrBoardState | IssueBoardState;

export type EventKind =
  | 'conversation_comment'
  | 'inline_comment'
  | 'review_decision'
  | 'review_thread'
  | 'head_changed'
  | 'ci_terminal'
  | 'conflict'
  | 'issue_comment'
  | 'state_changed';

export const ALL_EVENT_KINDS: readonly EventKind[] = [
  'conversation_comment',
  'inline_comment',
  'review_decision',
  'review_thread',
  'head_changed',
  'ci_terminal',
  'conflict',
  'issue_comment',
  'state_changed',
];

export const PR_BOARD_STATES: readonly PrBoardState[] = [
  'has_conflict',
  'needs_review',
  'in_review',
  'awaiting_external',
  'merged',
  'closed',
];

export const ISSUE_BOARD_STATES: readonly IssueBoardState[] = [
  'unreplied',
  'discussing',
  'awaiting_external',
  'accepted',
  'closed',
];

export interface IgnoreRulePatch {
  ignoreAuthors?: string[];
  allowAuthors?: string[];
  ignoreBots?: boolean;
  botAllowlist?: string[];
  ignoreSelf?: boolean;
  ignorePatterns?: string[];
  ignoreEventKinds?: EventKind[];
}

export interface EffectiveIgnoreRules {
  ignoreAuthors: string[];
  allowAuthors: string[];
  ignoreBots: boolean;
  botAllowlist: string[];
  ignoreSelf: boolean;
  ignorePatterns: string[];
  ignoreEventKinds: EventKind[];
}

export interface RepoConfig {
  repo: string;
  topicId: string;
  defaultMember: string | null;
  autoTrack: AutoTrackMode;
  pollIntervalSec: number;
  enabled: boolean;
  ignore: IgnoreRulePatch;
  lastSyncedAt: number | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface TrackedItem {
  subjectKey: string;
  repo: string;
  kind: ItemKind;
  number: number;
  title: string;
  body: string;
  url: string;
  author: string;
  state: ProviderState;
  draft: boolean;
  labels: string[];
  headSha: string | null;
  mergeableState: string | null;
  ciStatus: CiStatus;
  ciBlockers: number;
  reviewDecision: string | null;
  unresolvedThreads: number;
  commentCount: number;
  boardState: BoardState;
  manualBoardState: BoardState | null;
  linkedTopicId: string | null;
  assigneeMember: string | null;
  createdAt: number;
  updatedAt: number;
  syncedAt: number;
}

export type SubscriptionStatus = 'active' | 'paused' | 'backing_off' | 'completed' | 'canceled';

export interface ReviewThreadSnapshot {
  resolved: boolean;
  lastCommentId: string | null;
}

export interface TrackingBaseline {
  state: ProviderState;
  conversationCommentCursor: number;
  conversationCommentSince: string | null;
  inlineCommentCursor: number;
  inlineCommentSince: string | null;
  headSha: string | null;
  reviewStates: Record<string, string>;
  ciStatus: CiStatus;
  ciFingerprint: string | null;
  mergeableState: string | null;
  reviewThreads: Record<string, ReviewThreadSnapshot>;
}

export interface TrackingError {
  kind: 'transient' | 'permanent';
  status: number | null;
  code: string;
  message: string;
  at: number;
}

export interface Subscription {
  id: string;
  subjectKey: string;
  repo: string;
  kind: ItemKind;
  number: number;
  topicId: string;
  memberId: string | null;
  status: SubscriptionStatus;
  autoRenew: boolean;
  coalesceHeadWithCi: boolean;
  ignore: IgnoreRulePatch;
  nextStep: string | null;
  baseline: TrackingBaseline;
  nextPollAt: number;
  consecutiveFailures: number;
  lastPolledAt: number | null;
  lastError: TrackingError | null;
  createdAt: number;
  updatedAt: number;
}

export type CommentSurface = 'conversation' | 'inline' | 'review';

export interface CachedComment {
  id: number;
  subjectKey: string;
  repo: string;
  kind: ItemKind;
  number: number;
  surface: CommentSurface;
  author: string;
  actorType: string;
  body: string;
  url: string;
  path: string | null;
  line: number | null;
  diffHunk: string | null;
  inReplyToId: number | null;
  reviewId: number | null;
  reviewState: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ObservationEvent {
  id: number;
  subjectKey: string;
  repo: string;
  kind: ItemKind;
  number: number;
  eventType: EventKind;
  actor: string;
  summary: string;
  excerpt: string | null;
  url: string | null;
  path: string | null;
  line: number | null;
  sourceRef: string;
  delivered: boolean;
  ignoredReason: string | null;
  createdAt: number;
}

export const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
export const SUBJECT_RE = /^(pr|issue):([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([1-9][0-9]*)$/;

export function normalizeRepo(repo: string): string {
  const trimmed = repo.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
  if (!REPO_RE.test(trimmed)) throw new Error(`无效仓库名（应为 owner/repo）：${repo}`);
  return trimmed;
}

export function subjectKeyOf(kind: ItemKind, repo: string, number: number): string {
  if (!Number.isSafeInteger(number) || number < 1) throw new Error(`无效编号：${number}`);
  return `${kind}:${normalizeRepo(repo).toLowerCase()}#${number}`;
}

export function parseSubjectKey(subjectKey: string): { kind: ItemKind; repo: string; number: number } {
  const match = SUBJECT_RE.exec(subjectKey.trim());
  if (!match) throw new Error(`无效 subjectKey（应为 pr:owner/repo#123 或 issue:owner/repo#123）：${subjectKey}`);
  return { kind: match[1] as ItemKind, repo: match[2]!, number: Number(match[3]!) };
}

export function splitTokens(raw: string | string[] | undefined | null): string[] {
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : raw.split(/[\s,]+/);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of list) {
    const clean = entry.trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

export function splitPatterns(raw: string | string[] | undefined | null): string[] {
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : raw.split(/[\r\n,]+/);
  return list.map((s) => s.trim()).filter(Boolean);
}

/**
 * Strip ANSI escape sequences, bidirectional spoofing chars, and non-printable control chars
 * while preserving readable plain text (newlines & tabs).
 */
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

export function sanitizeExternalText(input: string | null | undefined): string {
  if (!input) return '';
  return input
    .replace(/\r\n?/g, '\n')
    .replace(ANSI_RE, '')
    .replace(CONTROL_RE, '')
    .trim();
}

export function truncateText(input: string, maxChars: number): { text: string; truncated: boolean } {
  if (input.length <= maxChars) return { text: input, truncated: false };
  return { text: input.slice(0, Math.max(0, maxChars - 1)).trimEnd() + '…', truncated: true };
}

export function safeExternalUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.href;
  } catch {
    return null;
  }
  return null;
}

export function redactErrorMessage(input: unknown, maxChars = 1200): string {
  const raw = input instanceof Error ? input.message : String(input ?? 'unknown error');
  const redacted = sanitizeExternalText(raw)
    .replace(/\b(gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,})\b/g, '[REDACTED_TOKEN]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]');
  return truncateText(redacted, maxChars).text;
}

/**
 * Enforce a strict UTF-8 byte budget on paginated arrays returned to LLM tools.
 * Always emits at least 1 item if items is non-empty (unless empty) so pagination can progress.
 */
export function fitByteBudget<T>(
  items: readonly T[],
  cursorOf: (item: T) => string,
  maxBytes = 64 * 1024,
  overheadBytes = 1024,
): { items: T[]; nextCursor: string | null; budgetHit: boolean } {
  const budget = Math.max(2048, maxBytes - overheadBytes);
  const kept: T[] = [];
  let used = 2; // []
  for (let i = 0; i < items.length; i++) {
    const entry = items[i]!;
    const size = Buffer.byteLength(JSON.stringify(entry), 'utf8') + 1;
    if (kept.length > 0 && used + size > budget) {
      return {
        items: kept,
        nextCursor: cursorOf(kept[kept.length - 1]!),
        budgetHit: true,
      };
    }
    kept.push(entry);
    used += size;
  }
  return { items: kept, nextCursor: null, budgetHit: false };
}

export function emptyBaseline(state: ProviderState = 'open'): TrackingBaseline {
  return {
    state,
    conversationCommentCursor: 0,
    conversationCommentSince: null,
    inlineCommentCursor: 0,
    inlineCommentSince: null,
    headSha: null,
    reviewStates: {},
    ciStatus: 'unknown',
    ciFingerprint: null,
    mergeableState: null,
    reviewThreads: {},
  };
}
