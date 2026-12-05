export type ItemKind = 'pr' | 'issue';
export type ProviderState = 'open' | 'closed' | 'merged';
export const ITEM_STATES = ['open', 'draft', 'merged', 'closed'] as const;
export type ItemState = (typeof ITEM_STATES)[number];
export type CiStatus = 'pass' | 'fail' | 'pending' | 'unknown';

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

export interface IgnoreRulePatch {
  ignoreAuthors?: string[];
  allowAuthors?: string[];
  ignoreBots?: boolean;
  botAllowlist?: string[];
  ignoreSelf?: boolean;
  ignorePatterns?: string[];
  ignoreEventKinds?: EventKind[];
  onlyMentioned?: boolean;
  mentionAccounts?: string[];
}

export interface EffectiveIgnoreRules {
  ignoreAuthors: string[];
  allowAuthors: string[];
  ignoreBots: boolean;
  botAllowlist: string[];
  ignoreSelf: boolean;
  ignorePatterns: string[];
  ignoreEventKinds: EventKind[];
  onlyMentioned: boolean;
  mentionAccounts: string[];
}

export type TopicRouteMode = 'linked_topic' | 'new_topic';
export type MentionMode = 'all' | 'mention_only';
export type NotifyMode = 'immediate' | 'digest';

/**
 * Independent notification & auto-tracking rule for newly opened Issues or PRs.
 * Issue and PR each have their own target linked topic, member, mention filter, notify strategy, and auto-reply flag.
 */
export interface AutoTrackRule {
  enabled: boolean;
  topicMode: TopicRouteMode;
  topicId: string | null;
  defaultMember: string | null;
  mentionMode: MentionMode;
  mentionAccounts: string[];
  notifyMode: NotifyMode;
  digestMinutes: number;
  digestMaxItems: number;
  autoReply: boolean;
  sendInboxNotices: boolean | null;
}

export type AutoTrackRulePatch = Partial<AutoTrackRule>;

export function defaultIssueRule(selfLogin?: string | null, topicId?: string | null): AutoTrackRule {
  return {
    enabled: false,
    topicMode: 'linked_topic',
    topicId: topicId ?? null,
    defaultMember: null,
    mentionMode: 'all',
    mentionAccounts: selfLogin ? [selfLogin] : [],
    notifyMode: 'immediate',
    digestMinutes: 30,
    digestMaxItems: 10,
    autoReply: false,
    sendInboxNotices: null,
  };
}

export function defaultPrRule(selfLogin?: string | null, topicId?: string | null): AutoTrackRule {
  return {
    enabled: false,
    topicMode: 'linked_topic',
    topicId: topicId ?? null,
    defaultMember: null,
    mentionMode: 'mention_only',
    mentionAccounts: selfLogin ? [selfLogin] : [],
    notifyMode: 'immediate',
    digestMinutes: 30,
    digestMaxItems: 10,
    autoReply: false,
    sendInboxNotices: null,
  };
}

export function normalizeAutoTrackRule(
  base: AutoTrackRule,
  patch?: AutoTrackRulePatch | null,
): AutoTrackRule {
  if (!patch) return { ...base, mentionAccounts: [...base.mentionAccounts], sendInboxNotices: base.sendInboxNotices ?? null };
  const minutes = patch.digestMinutes !== undefined ? Number(patch.digestMinutes) : base.digestMinutes;
  const maxItems = patch.digestMaxItems !== undefined ? Number(patch.digestMaxItems) : base.digestMaxItems;
  return {
    enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : base.enabled,
    topicMode: patch.topicMode === undefined ? base.topicMode : patch.topicMode === 'new_topic' ? 'new_topic' : 'linked_topic',
    topicId: patch.topicId !== undefined ? (patch.topicId ? patch.topicId.trim() : null) : base.topicId,
    defaultMember: patch.defaultMember !== undefined ? (patch.defaultMember ? patch.defaultMember.trim() : null) : base.defaultMember,
    mentionMode: patch.mentionMode === 'mention_only' ? 'mention_only' : patch.mentionMode === 'all' ? 'all' : base.mentionMode,
    mentionAccounts: patch.mentionAccounts !== undefined ? splitTokens(patch.mentionAccounts) : [...base.mentionAccounts],
    notifyMode: patch.notifyMode === 'digest' ? 'digest' : patch.notifyMode === 'immediate' ? 'immediate' : base.notifyMode,
    digestMinutes: Number.isFinite(minutes) ? Math.max(5, Math.min(1440, Math.round(minutes))) : base.digestMinutes,
    digestMaxItems: Number.isFinite(maxItems) ? Math.max(1, Math.min(100, Math.round(maxItems))) : base.digestMaxItems,
    autoReply: patch.autoReply !== undefined ? Boolean(patch.autoReply) : base.autoReply,
    sendInboxNotices: patch.sendInboxNotices === undefined
      ? (base.sendInboxNotices ?? null)
      : (patch.sendInboxNotices === null ? null : Boolean(patch.sendInboxNotices)),
  };
}

export interface RepoConfig {
  repo: string;
  enabled: boolean;
  issueRule: AutoTrackRule;
  prRule: AutoTrackRule;
  ignore: IgnoreRulePatch;
  lastIssueNumber: number;
  lastPrNumber: number;
  lastSyncedAt: number | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface TopicInboxNoticeOverride {
  topicId: string;
  enabled: boolean;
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
  detailSyncedAt: number | null;
  createdAt: number;
  updatedAt: number;
  syncedAt: number;
}

export function itemState(item: Pick<TrackedItem, 'kind' | 'state' | 'draft'>): ItemState {
  return item.kind === 'pr' && item.state === 'open' && item.draft ? 'draft' : item.state;
}

export type TrackingStatus = 'active' | 'backing_off' | 'paused';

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

/**
 * Single canonical tracking binding per PR/Issue (`subjectKey` is PRIMARY KEY).
 * Supports per-item overrides for `onlyMentioned`, `mentionAccounts`, `autoReply`, and `sendInboxNotices`.
 */
export interface TrackingBinding {
  subjectKey: string;
  repo: string;
  kind: ItemKind;
  number: number;
  topicId: string;
  memberId: string | null;
  note: string | null;
  onlyMentioned: boolean | null;
  mentionAccounts: string[] | null;
  autoReply: boolean;
  sendInboxNotices: boolean | null;
  status: TrackingStatus;
  coalesceHeadWithCi: boolean;
  baseline: TrackingBaseline;
  nextPollAt: number;
  consecutiveFailures: number;
  lastPolledAt: number | null;
  lastError: TrackingError | null;
  createdAt: number;
  updatedAt: number;
}

export interface PendingDigestEntry {
  id: number;
  repo: string;
  kind: ItemKind;
  topicId: string;
  memberId: string | null;
  subjectKey: string;
  title: string;
  url: string;
  summary: string;
  excerpt: string | null;
  actor: string;
  autoReply: boolean;
  createdAt: number;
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
  const trimmed = repo
    .trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/^git@github\.com:/i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '')
    .split('/')
    .slice(0, 2)
    .join('/');
  if (!REPO_RE.test(trimmed)) throw new Error(`无效仓库地址（示例：https://github.com/xx/xxx.git 或 owner/repo）：${repo}`);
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

export function parseSubjectUrl(value: string): { kind: ItemKind; repo: string; number: number } {
  const url = URL.parse(value.trim());
  const match = url && /^https?:\/\/github\.com$/.test(url.origin) && !url.username && !url.password
    && /^\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/(pull|issues)\/([1-9][0-9]*)(?:\/|$)/.exec(url.pathname);
  const number = match ? Number(match[3]) : NaN;
  if (!match || !Number.isSafeInteger(number)) {
    throw new Error('请输入完整的 GitHub PR 或 Issue 链接，例如 https://github.com/owner/repo/pull/123 或 https://github.com/owner/repo/issues/456');
  }
  return { kind: match[2] === 'pull' ? 'pr' : 'issue', repo: match[1]!, number };
}

export function splitTokens(raw: string | string[] | undefined | null): string[] {
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : raw.split(/[\s,]+/);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of list) {
    const clean = entry.trim().replace(/^@/, '');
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

export function mentionsAnyAccount(text: string | null | undefined, accounts: readonly string[]): boolean {
  if (!text || !accounts.length) return false;
  const targets = new Set(accounts.map((a) => a.trim().replace(/^@/, '').toLowerCase()).filter(Boolean));
  if (!targets.size) return false;
  const re = /(?:^|[^A-Za-z0-9_-])@([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\[bot\])?)(?![A-Za-z0-9_-])/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (targets.has(match[1]!.toLowerCase())) return true;
  }
  return false;
}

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

export function singleLine(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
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

export function fitByteBudget<T>(
  items: readonly T[],
  cursorOf: (item: T) => string,
  maxBytes = 64 * 1024,
  overheadBytes = 1024,
): { items: T[]; nextCursor: string | null; budgetHit: boolean } {
  const budget = Math.max(2048, maxBytes - overheadBytes);
  const kept: T[] = [];
  let used = 2;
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
