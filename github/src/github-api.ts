import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  redactErrorMessage,
  safeExternalUrl,
  sanitizeExternalText,
  subjectKeyOf,
  type CachedComment,
  type CiStatus,
  type CommentSurface,
  type ItemKind,
  type ProviderState,
  type ReviewThreadSnapshot,
} from './model.ts';
import type { GitHubStore } from './store.ts';

const execFileAsync = promisify(execFile);

export class GitHubApiError extends Error {
  readonly kind: 'transient' | 'permanent';
  readonly status: number | null;
  readonly code: string;
  readonly retryAfterSec: number | null;

  constructor(opts: {
    message: string;
    kind: 'transient' | 'permanent';
    status: number | null;
    code: string;
    retryAfterSec?: number | null;
  }) {
    super(redactErrorMessage(opts.message));
    this.name = 'GitHubApiError';
    this.kind = opts.kind;
    this.status = opts.status;
    this.code = opts.code;
    this.retryAfterSec = opts.retryAfterSec ?? null;
  }
}

export interface ReviewFact {
  id: number;
  author: string;
  actorType: string;
  state: string;
  body: string;
  commitId: string | null;
  url: string;
  submittedAt: number;
}

export interface SubjectSnapshot {
  repo: string;
  kind: ItemKind;
  number: number;
  subjectKey: string;
  title: string;
  body: string;
  url: string;
  author: string;
  state: ProviderState;
  draft: boolean;
  labels: string[];
  headSha: string | null;
  headActor?: string | null;
  mergeableState: string | null;
  ciStatus: CiStatus;
  ciBlockers: number;
  ciFingerprint: string | null;
  reviewDecision: string | null;
  reviews: ReviewFact[];
  reviewThreads: Record<string, ReviewThreadSnapshot>;
  unresolvedThreads: number;
  conversationComments: CachedComment[];
  inlineComments: CachedComment[];
  commentCount: number;
  createdAt: number;
  updatedAt: number;
  closedAt: number | null;
  observedAt: number;
}

export interface RepoItemSummary {
  repo: string;
  kind: ItemKind;
  number: number;
  subjectKey: string;
  title: string;
  body: string;
  url: string;
  author: string;
  state: ProviderState;
  draft: boolean;
  labels: string[];
  commentCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface GitHubApiClientOptions {
  store?: GitHubStore;
  getConfigToken?: () => string | undefined;
  fetchImpl?: typeof fetch;
  execToken?: () => Promise<string | undefined>;
  apiBase?: string;
  requestTimeoutMs?: number;
}

interface RawComment {
  id: number;
  user?: { login?: string; type?: string };
  body?: string;
  html_url?: string;
  path?: string;
  line?: number | null;
  original_line?: number | null;
  diff_hunk?: string;
  in_reply_to_id?: number;
  pull_request_review_id?: number;
  created_at?: string;
  updated_at?: string;
}

interface RawReview {
  id: number;
  user?: { login?: string; type?: string };
  state?: string;
  body?: string;
  commit_id?: string;
  html_url?: string;
  submitted_at?: string;
}

interface RawItem {
  number: number;
  title?: string;
  body?: string;
  html_url?: string;
  state?: string;
  draft?: boolean;
  closed_at?: string | null;
  merged_at?: string | null;
  mergeable?: boolean | null;
  mergeable_state?: string | null;
  comments?: number;
  review_comments?: number;
  user?: { login?: string };
  labels?: Array<{ name?: string }>;
  head?: { sha?: string };
  created_at?: string;
  updated_at?: string;
}

function parseTime(iso: string | null | undefined, fallback = Date.now()): number {
  if (!iso) return fallback;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : fallback;
}

function snapshotFromMetadata(repo: string, kind: ItemKind, meta: RawItem, observedAt: number): SubjectSnapshot {
  const number = meta.number;
  return {
    repo,
    kind,
    number,
    subjectKey: subjectKeyOf(kind, repo, number),
    title: sanitizeExternalText(meta.title) || `#${number}`,
    body: sanitizeExternalText(meta.body),
    url: safeExternalUrl(meta.html_url) ?? `https://github.com/${repo}/${kind === 'pr' ? 'pull' : 'issues'}/${number}`,
    author: meta.user?.login ?? 'unknown',
    state: meta.merged_at ? 'merged' : meta.state === 'closed' ? 'closed' : 'open',
    draft: meta.draft === true,
    labels: (meta.labels ?? []).map((l) => l.name ?? '').filter(Boolean),
    headSha: kind === 'pr' ? (meta.head?.sha ?? null) : null,
    mergeableState: meta.mergeable == null ? meta.mergeable_state?.toUpperCase() ?? null : meta.mergeable ? 'CLEAN' : 'DIRTY',
    ciStatus: 'unknown',
    ciBlockers: 0,
    ciFingerprint: null,
    reviewDecision: null,
    reviews: [],
    reviewThreads: {},
    unresolvedThreads: 0,
    conversationComments: [],
    inlineComments: [],
    commentCount: (meta.comments ?? 0) + (meta.review_comments ?? 0),
    createdAt: parseTime(meta.created_at, observedAt),
    updatedAt: parseTime(meta.updated_at, observedAt),
    closedAt: parseTime(meta.closed_at, 0) || null,
    observedAt,
  };
}

function parseLastPage(linkHeader: string | null): number | null {
  if (!linkHeader) return null;
  const match = /[?&]page=(\d+)[^>]*>;\s*rel="last"/i.exec(linkHeader);
  return match ? Number(match[1]) : null;
}

function classifyHttpError(status: number, bodyText: string, headers: Headers): GitHubApiError {
  const remaining = headers.get('x-ratelimit-remaining');
  const retryAfterRaw = headers.get('retry-after');
  const retryAfter = retryAfterRaw && /^\d+$/.test(retryAfterRaw) ? Number(retryAfterRaw) : null;
  let apiMessage = bodyText;
  try {
    const parsed = JSON.parse(bodyText) as { message?: string };
    if (parsed.message) apiMessage = parsed.message;
  } catch {
    // keep text
  }

  if (status === 401) {
    return new GitHubApiError({ status, kind: 'permanent', code: 'unauthorized', message: `GitHub 认证失败（401）：${apiMessage}` });
  }
  if (status === 403 && (remaining === '0' || /rate limit|secondary rate|abuse/i.test(apiMessage))) {
    const resetHeader = headers.get('x-ratelimit-reset');
    const resetSec = resetHeader && /^\d+$/.test(resetHeader)
      ? Math.max(30, Number(resetHeader) - Math.floor(Date.now() / 1000))
      : retryAfter ?? 120;
    return new GitHubApiError({
      status,
      kind: 'transient',
      code: 'rate_limited',
      retryAfterSec: Math.min(900, resetSec),
      message: `GitHub API 触发限流（403）：${apiMessage}`,
    });
  }
  if (status === 403) {
    return new GitHubApiError({ status, kind: 'permanent', code: 'forbidden', message: `GitHub 拒绝访问（403）：${apiMessage}` });
  }
  if (status === 404 || status === 410) {
    return new GitHubApiError({ status, kind: 'permanent', code: 'not_found', message: `GitHub 资源不存在或无权查看（${status}）：${apiMessage}` });
  }
  if (status === 429 || status >= 500) {
    return new GitHubApiError({
      status,
      kind: 'transient',
      code: status === 429 ? 'rate_limited' : 'server_error',
      retryAfterSec: retryAfter ?? 60,
      message: `GitHub 服务暂时不可用（${status}）：${apiMessage}`,
    });
  }
  return new GitHubApiError({ status, kind: 'permanent', code: `http_${status}`, message: `GitHub API 请求失败（${status}）：${apiMessage}` });
}

function mapRawComment(
  raw: RawComment,
  repo: string,
  kind: ItemKind,
  number: number,
  surface: CommentSurface,
): CachedComment {
  const createdAt = parseTime(raw.created_at);
  return {
    id: raw.id,
    subjectKey: subjectKeyOf(kind, repo, number),
    repo,
    kind,
    number,
    surface,
    author: raw.user?.login ?? 'unknown',
    actorType: raw.user?.type ?? 'User',
    body: sanitizeExternalText(raw.body),
    url: safeExternalUrl(raw.html_url) ?? '',
    path: raw.path ?? null,
    line: raw.line ?? raw.original_line ?? null,
    diffHunk: raw.diff_hunk ? sanitizeExternalText(raw.diff_hunk).slice(0, 1000) : null,
    inReplyToId: raw.in_reply_to_id ?? null,
    reviewId: raw.pull_request_review_id ?? null,
    reviewState: null,
    createdAt,
    updatedAt: parseTime(raw.updated_at, createdAt),
  };
}

export function resolveCommitActor(
  authorLogin?: string | null,
  committerLogin?: string | null,
): string | null {
  const committer = committerLogin?.trim() || null;
  const author = authorLogin?.trim() || null;
  // GitHub signs web-UI / "Update branch" commits as synthetic committer `web-flow`.
  if (committer && committer.toLowerCase() !== 'web-flow') return committer;
  return author ?? committer;
}

export class GitHubApiClient {
  private readonly store?: GitHubStore;
  private readonly getConfigToken: () => string | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly execToken: () => Promise<string | undefined>;
  private readonly apiBase: string;
  private readonly requestTimeoutMs: number;
  private cachedGhToken: { value: string; expiresAt: number } | null = null;
  private cachedSelfLogin: { tokenKey: string; login: string } | null = null;

  constructor(opts: GitHubApiClientOptions = {}) {
    this.store = opts.store;
    this.getConfigToken = opts.getConfigToken ?? (() => undefined);
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.execToken = opts.execToken ?? (async () => {
      try {
        const { stdout } = await execFileAsync('gh', ['auth', 'token'], { timeout: 5000 });
        const token = stdout.trim();
        return token || undefined;
      } catch {
        return undefined;
      }
    });
    this.apiBase = (opts.apiBase ?? 'https://api.github.com').replace(/\/+$/, '');
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 15_000;
  }

  async resolveToken(forceRefresh = false): Promise<{ token: string; source: 'config' | 'gh' }> {
    const configured = this.getConfigToken()?.trim();
    if (configured) return { token: configured, source: 'config' };

    const now = Date.now();
    if (!forceRefresh && this.cachedGhToken && this.cachedGhToken.expiresAt > now) {
      return { token: this.cachedGhToken.value, source: 'gh' };
    }
    const token = await this.execToken();
    if (!token) {
      throw new GitHubApiError({
        status: 401,
        kind: 'permanent',
        code: 'missing_credentials',
        message: '未检测到 GitHub 凭据：请先在本机执行 `gh auth login`，或在插件设置中填写 GitHub 访问令牌。',
      });
    }
    this.cachedGhToken = { value: token, expiresAt: now + 5 * 60_000 };
    return { token, source: 'gh' };
  }

  async getJson<T>(
    path: string,
    opts: { signal?: AbortSignal; etagKey?: string; method?: string; body?: unknown } = {},
  ): Promise<{ data: T | null; notModified: boolean; headers: Headers }> {
    const attempt = async (forceRefresh: boolean) => {
      const { token, source } = await this.resolveToken(forceRefresh);
      const url = path.startsWith('http://') || path.startsWith('https://')
        ? path
        : `${this.apiBase}${path.startsWith('/') ? '' : '/'}${path}`;
      const headers: Record<string, string> = {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'user-agent': 'hostlet-plugin-github/0.1.0',
        'x-github-api-version': '2022-11-28',
      };
      if (opts.etagKey && this.store) {
        const etag = this.store.getEtag(opts.etagKey);
        if (etag) headers['if-none-match'] = etag;
      }
      if (opts.body !== undefined) headers['content-type'] = 'application/json';

      const signal = opts.signal
        ? AbortSignal.any([opts.signal, AbortSignal.timeout(this.requestTimeoutMs)])
        : AbortSignal.timeout(this.requestTimeoutMs);

      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          method: opts.method ?? 'GET',
          headers,
          ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
          signal,
        });
      } catch (error) {
        if (opts.signal?.aborted) throw error;
        throw new GitHubApiError({
          status: null,
          kind: 'transient',
          code: 'network_error',
          message: `连接 GitHub 失败：${error instanceof Error ? error.message : String(error)}`,
        });
      }

      if (res.status === 401 && source === 'gh' && !forceRefresh) {
        this.cachedGhToken = null;
        return attempt(true);
      }
      if (res.status === 304) {
        return { data: null, notModified: true, headers: res.headers };
      }
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw classifyHttpError(res.status, text, res.headers);
      }
      const etag = res.headers.get('etag');
      if (etag && opts.etagKey && this.store) {
        this.store.setEtag(opts.etagKey, etag);
      }
      const data = (await res.json()) as T;
      return { data, notModified: false, headers: res.headers };
    };

    return attempt(false);
  }

  async getSelfLogin(signal?: AbortSignal): Promise<{ login: string; source: 'config' | 'gh' }> {
    const { token, source } = await this.resolveToken();
    const tokenKey = `${source}:${token.slice(-10)}`;
    if (this.cachedSelfLogin?.tokenKey === tokenKey) {
      return { login: this.cachedSelfLogin.login, source };
    }
    const { data } = await this.getJson<{ login?: string }>('/user', { signal });
    const login = data?.login?.trim();
    if (!login) {
      throw new GitHubApiError({
        status: 401,
        kind: 'permanent',
        code: 'invalid_user',
        message: '无法识别当前 GitHub 登录账号。',
      });
    }
    this.cachedSelfLogin = { tokenKey, login };
    return { login, source };
  }

  async createIssue(repo: string, input: { title: string; body?: string }): Promise<SubjectSnapshot> {
    const { data } = await this.getJson<RawItem>(`/repos/${repo}/issues`, { method: 'POST', body: input }).catch((error: unknown) => {
      if (error instanceof GitHubApiError && (error.status === null || error.status >= 500)) {
        throw new Error(`${error.message}。请先在目标仓库确认 Issue 是否已创建，再提交。`, { cause: error });
      }
      throw error;
    });
    if (!data) {
      throw new Error('GitHub 未返回创建结果，请先到仓库确认 Issue 是否已创建。');
    }
    return snapshotFromMetadata(repo, 'issue', data, Date.now());
  }

  async createPullRequest(
    repo: string,
    input: { title: string; head: string; base: string; body?: string; draft?: boolean },
  ): Promise<SubjectSnapshot> {
    const body = {
      title: input.title,
      head: input.head,
      base: input.base,
      ...(input.body !== undefined ? { body: input.body } : {}),
      ...(input.draft !== undefined ? { draft: input.draft } : {}),
    };
    const { data } = await this.getJson<RawItem>(`/repos/${repo}/pulls`, { method: 'POST', body }).catch((error: unknown) => {
      if (error instanceof GitHubApiError && (error.status === null || error.status >= 500)) {
        throw new Error(`${error.message}。请先在目标仓库确认 PR 是否已创建，再提交。`, { cause: error });
      }
      throw error;
    });
    if (!data) {
      throw new Error('GitHub 未返回创建结果，请先到仓库确认 PR 是否已创建。');
    }
    return snapshotFromMetadata(repo, 'pr', data, Date.now());
  }

  /**
   * True bounded pagination for comment endpoints:
   * - Incremental mode (sinceId > 0): sends `since=(sinceIso - 1s)` when available and scans up to `maxPages`.
   * - Initial baseline mode (sinceId === 0 & tailOnly): jumps directly to the last page via Link header
   *   so huge PRs with 2,000+ comments only require at most 2 HTTP calls to establish a fresh baseline.
   */
  async fetchCommentsBounded(
    endpoint: string,
    repo: string,
    kind: ItemKind,
    number: number,
    surface: CommentSurface,
    opts: {
      sinceId?: number;
      sinceIso?: string | null;
      maxPages?: number;
      tailOnly?: boolean;
      includeLatest?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<{ comments: CachedComment[]; reachedEnd: boolean; pagesFetched: number }> {
    const sinceId = opts.sinceId ?? 0;
    const maxPages = Math.max(1, Math.min(10, opts.maxPages ?? 5));
    const sep = endpoint.includes('?') ? '&' : '?';
    let sinceQuery = '';
    if (sinceId > 0 && opts.sinceIso) {
      const ms = Date.parse(opts.sinceIso);
      if (Number.isFinite(ms)) {
        sinceQuery = `&since=${encodeURIComponent(new Date(Math.max(0, ms - 1000)).toISOString())}`;
      }
    }

    // Fast baseline tail jump for huge threads: inspect page 1 Link header and jump to last page if needed.
    if (opts.tailOnly && sinceId === 0) {
      const first = await this.getJson<RawComment[]>(`${endpoint}${sep}per_page=100&page=1`, { signal: opts.signal });
      const firstRows = first.data ?? [];
      const lastPage = parseLastPage(first.headers.get('link'));
      if (!lastPage || lastPage <= 1) {
        return {
          comments: firstRows.map((c) => mapRawComment(c, repo, kind, number, surface)),
          reachedEnd: true,
          pagesFetched: 1,
        };
      }
      const tail = await this.getJson<RawComment[]>(`${endpoint}${sep}per_page=100&page=${lastPage}`, { signal: opts.signal });
      return {
        comments: (tail.data ?? []).map((c) => mapRawComment(c, repo, kind, number, surface)),
        reachedEnd: true,
        pagesFetched: 2,
      };
    }

    const collected: CachedComment[] = [];
    let pagesFetched = 0;
    let reachedEnd = false;
    let pageOffset = 0;
    for (let page = 1; page <= maxPages; page++) {
      const requestedPage = page + pageOffset;
      const path = `${endpoint}${sep}per_page=100&page=${requestedPage}${sinceQuery}`;
      const { data, headers } = await this.getJson<RawComment[]>(path, { signal: opts.signal });
      if (page === 1 && opts.includeLatest) {
        // Closing drops the cursor. Use the remaining budget for the pages with the newest replies.
        pageOffset = Math.max(0, (parseLastPage(headers.get('link')) ?? 0) - maxPages);
      }
      pagesFetched++;
      const rows = data ?? [];
      for (const raw of rows) {
        if (sinceId > 0 && raw.id <= sinceId) continue;
        collected.push(mapRawComment(raw, repo, kind, number, surface));
      }
      if (rows.length < 100) {
        reachedEnd = true;
        break;
      }
    }
    return { comments: collected, reachedEnd, pagesFetched };
  }

  async fetchReviewsBounded(
    repo: string,
    number: number,
    opts: { maxPages?: number; signal?: AbortSignal } = {},
  ): Promise<ReviewFact[]> {
    const maxPages = Math.max(1, Math.min(10, opts.maxPages ?? 5));
    const all: ReviewFact[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const { data } = await this.getJson<RawReview[]>(
        `/repos/${repo}/pulls/${number}/reviews?per_page=100&page=${page}`,
        { signal: opts.signal },
      );
      const rows = data ?? [];
      for (const r of rows) {
        all.push({
          id: r.id,
          author: r.user?.login ?? 'unknown',
          actorType: r.user?.type ?? 'User',
          state: (r.state ?? 'COMMENTED').toUpperCase(),
          body: sanitizeExternalText(r.body),
          commitId: r.commit_id ?? null,
          url: safeExternalUrl(r.html_url) ?? '',
          submittedAt: parseTime(r.submitted_at),
        });
      }
      if (rows.length < 100) break;
    }
    return all;
  }

  async fetchCiSummary(
    repo: string,
    headSha: string,
    signal?: AbortSignal,
  ): Promise<{ ciStatus: CiStatus; ciBlockers: number; ciFingerprint: string }> {
    const [checksRes, statusRes] = await Promise.all([
      this.getJson<{ check_runs?: Array<{ name?: string; status?: string; conclusion?: string | null }> }>(
        `/repos/${repo}/commits/${headSha}/check-runs?per_page=100`,
        { signal },
      ),
      this.getJson<{ state?: string; statuses?: Array<{ context?: string; state?: string }> }>(
        `/repos/${repo}/commits/${headSha}/status`,
        { signal },
      ),
    ]);

    const runs = checksRes.data?.check_runs ?? [];
    const statuses = statusRes.data?.statuses ?? [];
    if (!runs.length && !statuses.length) {
      return { ciStatus: 'unknown', ciBlockers: 0, ciFingerprint: `${headSha}:unknown:0` };
    }

    let pending = 0;
    let blockers = 0;
    const failConclusions = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure']);
    for (const run of runs) {
      if (run.status !== 'completed') {
        pending++;
      } else if (run.conclusion && failConclusions.has(run.conclusion.toLowerCase())) {
        blockers++;
      }
    }
    for (const st of statuses) {
      const s = (st.state ?? '').toLowerCase();
      if (s === 'pending') pending++;
      else if (s === 'failure' || s === 'error') blockers++;
    }

    const ciStatus: CiStatus = blockers > 0 ? 'fail' : pending > 0 ? 'pending' : 'pass';
    return { ciStatus, ciBlockers: blockers, ciFingerprint: `${headSha}:${ciStatus}:${blockers}` };
  }

  async fetchCommitActor(
    repo: string,
    sha: string,
    signal?: AbortSignal,
  ): Promise<string | null> {
    try {
      const { data } = await this.getJson<{
        author?: { login?: string | null } | null;
        committer?: { login?: string | null } | null;
      }>(`/repos/${repo}/commits/${encodeURIComponent(sha)}`, { signal });
      return resolveCommitActor(data?.author?.login, data?.committer?.login);
    } catch {
      return null;
    }
  }

  async fetchPrReviewThreads(
    repo: string,
    number: number,
    signal?: AbortSignal,
  ): Promise<{
    threads: Record<string, ReviewThreadSnapshot>;
    unresolvedThreads: number;
    headCommit?: { oid: string; actor: string | null };
  }> {
    const [owner, name] = repo.split('/');
    const query = `query($owner:String!,$name:String!,$number:Int!){
      repository(owner:$owner,name:$name){
        pullRequest(number:$number){
          reviewThreads(last:50){
            nodes{ id isResolved comments(last:1){ nodes{ id } } }
          }
          commits(last:1){
            nodes{ commit{ oid author{ user{ login } } committer{ user{ login } } } }
          }
        }
      }
    }`;
    try {
      const { data } = await this.getJson<{
        data?: {
          repository?: {
            pullRequest?: {
              reviewThreads?: {
                nodes?: Array<{ id?: string; isResolved?: boolean; comments?: { nodes?: Array<{ id?: string }> } }>;
              };
              commits?: {
                nodes?: Array<{
                  commit?: {
                    oid?: string;
                    author?: { user?: { login?: string | null } | null } | null;
                    committer?: { user?: { login?: string | null } | null } | null;
                  } | null;
                }>;
              };
            };
          };
        };
      }>('/graphql', { method: 'POST', body: { query, variables: { owner, name, number } }, signal });
      const prData = data?.data?.repository?.pullRequest;
      const nodes = prData?.reviewThreads?.nodes ?? [];
      const threads: Record<string, ReviewThreadSnapshot> = {};
      let unresolvedThreads = 0;
      for (const n of nodes) {
        if (!n?.id) continue;
        const resolved = n.isResolved === true;
        if (!resolved) unresolvedThreads++;
        threads[n.id] = { resolved, lastCommentId: n.comments?.nodes?.at(-1)?.id ?? null };
      }
      const headNode = prData?.commits?.nodes?.at(-1)?.commit;
      const headCommit = headNode?.oid
        ? { oid: headNode.oid, actor: resolveCommitActor(headNode.author?.user?.login, headNode.committer?.user?.login) }
        : undefined;
      return { threads, unresolvedThreads, headCommit };
    } catch {
      // GraphQL thread inspection is optional enrichment; never fail a poll if GraphQL is unavailable.
      return { threads: {}, unresolvedThreads: 0 };
    }
  }

  async fetchSubjectSnapshot(
    repo: string,
    kind: ItemKind,
    number: number,
    opts: {
      conversationCursor?: number;
      conversationSince?: string | null;
      inlineCursor?: number;
      inlineSince?: string | null;
      includeLatestOnClose?: boolean;
      tailOnly?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<SubjectSnapshot> {
    const observedAt = Date.now();
    const endpoint = kind === 'pr' ? `/repos/${repo}/pulls/${number}` : `/repos/${repo}/issues/${number}`;
    const { data: meta } = await this.getJson<RawItem>(endpoint, { signal: opts.signal });

    if (!meta) {
      throw new GitHubApiError({ status: 404, kind: 'permanent', code: 'not_found', message: `未找到 ${repo}#${number}` });
    }

    const snapshot = snapshotFromMetadata(repo, kind, meta, observedAt);
    const convRes = await this.fetchCommentsBounded(
      `/repos/${repo}/issues/${number}/comments`,
      repo,
      kind,
      number,
      'conversation',
      {
        sinceId: opts.conversationCursor ?? 0,
        sinceIso: opts.conversationSince ?? null,
        tailOnly: opts.tailOnly,
        includeLatest: kind === 'issue' && snapshot.state === 'closed' && opts.includeLatestOnClose !== false,
        signal: opts.signal,
      },
    );

    snapshot.conversationComments = convRes.comments;

    if (kind === 'pr') {
      const [inlineRes, fetchedReviews, ciRes, threadsRes] = await Promise.all([
        this.fetchCommentsBounded(
          `/repos/${repo}/pulls/${number}/comments`,
          repo,
          'pr',
          number,
          'inline',
          {
            sinceId: opts.inlineCursor ?? 0,
            sinceIso: opts.inlineSince ?? null,
            tailOnly: opts.tailOnly,
            signal: opts.signal,
          },
        ),
        this.fetchReviewsBounded(repo, number, { signal: opts.signal }),
        snapshot.headSha
          ? this.fetchCiSummary(repo, snapshot.headSha, opts.signal)
          : Promise.resolve({ ciStatus: 'unknown' as CiStatus, ciBlockers: 0, ciFingerprint: '' }),
        this.fetchPrReviewThreads(repo, number, opts.signal),
      ]);
      snapshot.inlineComments = inlineRes.comments;
      snapshot.reviews = fetchedReviews;
      snapshot.ciStatus = ciRes.ciStatus;
      snapshot.ciBlockers = ciRes.ciBlockers;
      snapshot.ciFingerprint = ciRes.ciFingerprint || null;
      snapshot.reviewThreads = threadsRes.threads;
      snapshot.unresolvedThreads = threadsRes.unresolvedThreads;
      if (
        threadsRes.headCommit &&
        snapshot.headSha &&
        threadsRes.headCommit.oid.toLowerCase() === snapshot.headSha.toLowerCase()
      ) {
        snapshot.headActor = threadsRes.headCommit.actor;
      }

      // Derive latest formal review decision per reviewer.
      const latestByReviewer = new Map<string, string>();
      for (const r of fetchedReviews) {
        if (r.state === 'APPROVED' || r.state === 'CHANGES_REQUESTED' || r.state === 'DISMISSED') {
          latestByReviewer.set(r.author.toLowerCase(), r.state);
        }
      }
      const states = [...latestByReviewer.values()];
      if (states.includes('CHANGES_REQUESTED')) snapshot.reviewDecision = 'CHANGES_REQUESTED';
      else if (states.includes('APPROVED')) snapshot.reviewDecision = 'APPROVED';
    }

    return snapshot;
  }

  // The Issues endpoint lists both kinds and includes the conversation comment count for PRs.
  async fetchRepoBoardItems(
    repo: string,
    opts: { maxPages?: number; signal?: AbortSignal } = {},
  ): Promise<{ items: RepoItemSummary[]; notModified: boolean }> {
    const maxPages = Math.max(1, Math.min(4, opts.maxPages ?? 4));
    const items: RepoItemSummary[] = [];
    let anyModified = false;

    for (let page = 1; page <= maxPages; page++) {
      const endpoint = `/repos/${repo}/issues?state=all&sort=updated&direction=desc&per_page=50&page=${page}`;
      const etagKey = page === 1 ? `board:${repo.toLowerCase()}:items:p1` : undefined;
      const res = await this.getJson<Array<{
        number: number;
        title?: string;
        body?: string;
        html_url?: string;
        state?: string;
        draft?: boolean;
        pull_request?: { merged_at?: string | null };
        comments?: number;
        user?: { login?: string };
        labels?: Array<{ name?: string }>;
        created_at?: string;
        updated_at?: string;
      }>>(endpoint, { etagKey, signal: opts.signal });

      if (res.notModified) break;
      anyModified = true;
      const rows = res.data ?? [];
      for (const row of rows) {
        const kind = row.pull_request ? 'pr' : 'issue';
        const state: ProviderState = row.pull_request?.merged_at ? 'merged' : row.state === 'closed' ? 'closed' : 'open';
        items.push({
          repo,
          kind,
          number: row.number,
          subjectKey: subjectKeyOf(kind, repo, row.number),
          title: sanitizeExternalText(row.title) || `#${row.number}`,
          body: sanitizeExternalText(row.body),
          url: safeExternalUrl(row.html_url) ?? `https://github.com/${repo}/${kind === 'pr' ? 'pull' : 'issues'}/${row.number}`,
          author: row.user?.login ?? 'unknown',
          state,
          draft: kind === 'pr' && row.draft === true,
          labels: (row.labels ?? []).map((l) => l.name ?? '').filter(Boolean),
          commentCount: row.comments ?? 0,
          createdAt: parseTime(row.created_at),
          updatedAt: parseTime(row.updated_at),
        });
      }
      if (rows.length < 50) break;
    }

    return { items, notModified: !anyModified };
  }
}
