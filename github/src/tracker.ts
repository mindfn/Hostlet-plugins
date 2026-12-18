import type { Part } from 'hostlet/sdk';
import {
  emptyBaseline,
  normalizeRepo,
  redactErrorMessage,
  singleLine,
  subjectKeyOf,
  type AutoTrackRule,
  type CachedComment,
  type EffectiveIgnoreRules,
  type EventKind,
  type ItemKind,
  type ObservationEvent,
  type PendingDigestEntry,
  type TrackingBaseline,
  type TrackingBinding,
  type TrackingError,
} from './model.ts';
import { evaluateIgnore, mergeIgnoreRules } from './ignore.ts';
import { GitHubApiClient, GitHubApiError, type SubjectSnapshot } from './github-api.ts';
import type { GitHubStore } from './store.ts';

export interface DetectedDelta {
  eventType: EventKind;
  actor: string;
  actorType: string;
  summary: string;
  body: string | null;
  url: string | null;
  path: string | null;
  line: number | null;
  sourceRef: string;
}

type NotificationBody = { content: string; parts: Part[] };

export interface TrackerDelivery {
  sendTopicMessage(input: {
    topicId: string;
    memberId: string | null;
    noticeKey: string;
    noticeText: string;
    repo?: string;
    kind?: ItemKind;
    inboxOverrides?: readonly (boolean | null)[];
  } & NotificationBody): void;
  notifyPaused(input: {
    binding: TrackingBinding;
    error: TrackingError;
  }): void;
  onChanged?(): void;
}

const PERMANENT_PAUSE_THRESHOLD = 3;
const MAX_BACKOFF_MS = 15 * 60_000;
const ISSUE_CLOSE_GRACE_MS = 2 * 60_000;

export function baselineFromSnapshot(snapshot: SubjectSnapshot, prev?: TrackingBaseline): TrackingBaseline {
  const base = prev
    ? { ...prev, reviewStates: { ...prev.reviewStates }, reviewThreads: { ...prev.reviewThreads } }
    : emptyBaseline(snapshot.state);
  base.state = snapshot.state;
  base.headSha = snapshot.headSha;
  base.mergeableState = snapshot.mergeableState;
  if (snapshot.ciStatus !== 'unknown') {
    base.ciStatus = snapshot.ciStatus;
    base.ciFingerprint = snapshot.ciFingerprint;
  }

  for (const c of snapshot.conversationComments) {
    if (c.id > base.conversationCommentCursor) {
      base.conversationCommentCursor = c.id;
      base.conversationCommentSince = new Date(c.createdAt).toISOString();
    }
  }
  for (const c of snapshot.inlineComments) {
    if (c.id > base.inlineCommentCursor) {
      base.inlineCommentCursor = c.id;
      base.inlineCommentSince = new Date(c.createdAt).toISOString();
    }
  }
  for (const r of snapshot.reviews) {
    base.reviewStates[String(r.id)] = r.state;
  }
  if (Object.keys(snapshot.reviewThreads).length > 0) {
    base.reviewThreads = { ...snapshot.reviewThreads };
  }
  return base;
}

export function diffSnapshot(baseline: TrackingBaseline, snapshot: SubjectSnapshot): DetectedDelta[] {
  const deltas: DetectedDelta[] = [];

  if (snapshot.state !== baseline.state) {
    deltas.push({
      eventType: 'state_changed',
      actor: snapshot.author,
      actorType: 'User',
      summary: `${snapshot.kind.toUpperCase()} 状态变为 ${snapshot.state}（原 ${baseline.state}）`,
      body: null,
      url: snapshot.url,
      path: null,
      line: null,
      sourceRef: `state:${snapshot.state}`,
    });
  }

  if (snapshot.kind === 'pr') {
    if (snapshot.headSha && baseline.headSha && snapshot.headSha !== baseline.headSha) {
      deltas.push({
        eventType: 'head_changed',
        actor: snapshot.headActor?.trim() || 'unknown',
        actorType: 'User',
        summary: `推送新提交 HEAD ${baseline.headSha.slice(0, 7)} → ${snapshot.headSha.slice(0, 7)}`,
        body: null,
        url: snapshot.url,
        path: null,
        line: null,
        sourceRef: `head:${snapshot.headSha}`,
      });
    }

    const wasConflicting = baseline.mergeableState === 'DIRTY' || baseline.mergeableState === 'CONFLICTING';
    const isConflicting = snapshot.mergeableState === 'DIRTY' || snapshot.mergeableState === 'CONFLICTING';
    if (!wasConflicting && isConflicting) {
      deltas.push({
        eventType: 'conflict',
        actor: snapshot.author,
        actorType: 'User',
        summary: `出现合并冲突（${snapshot.mergeableState}）`,
        body: null,
        url: snapshot.url,
        path: null,
        line: null,
        sourceRef: `conflict:${snapshot.headSha ?? 'unknown'}`,
      });
    }

    if (
      (snapshot.ciStatus === 'pass' || snapshot.ciStatus === 'fail') &&
      snapshot.ciFingerprint &&
      snapshot.ciFingerprint !== baseline.ciFingerprint
    ) {
      deltas.push({
        eventType: 'ci_terminal',
        actor: 'github-actions',
        actorType: 'Bot',
        summary: snapshot.ciStatus === 'pass'
          ? 'CI 检查全部通过'
          : `CI 检查失败（${snapshot.ciBlockers} 个阻塞项）`,
        body: null,
        url: snapshot.url,
        path: null,
        line: null,
        sourceRef: `ci:${snapshot.ciFingerprint}`,
      });
    }

    const formalStates = new Set(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED']);
    for (const review of snapshot.reviews) {
      const prevState = baseline.reviewStates[String(review.id)];
      if (prevState === review.state) continue;
      if (review.state === 'COMMENTED') {
        if (!review.body.trim()) continue;
        deltas.push({
          eventType: 'conversation_comment',
          actor: review.author,
          actorType: review.actorType,
          summary: `${review.author} 提交了审查评论`,
          body: review.body,
          url: review.url || snapshot.url,
          path: null,
          line: null,
          sourceRef: `review:${review.id}:COMMENTED`,
        });
        continue;
      }
      if (!formalStates.has(review.state)) continue;
      if (prevState === undefined && review.state === 'DISMISSED') continue;
      const transition = prevState ? `${prevState} → ${review.state}` : review.state;
      deltas.push({
        eventType: 'review_decision',
        actor: review.author,
        actorType: review.actorType,
        summary: `${review.author} 提交审查决定：${transition}`,
        body: review.body || null,
        url: review.url || snapshot.url,
        path: null,
        line: null,
        sourceRef: `review:${review.id}:${review.state}`,
      });
    }

    const sortedInline = [...snapshot.inlineComments].sort((a, b) => a.id - b.id);
    for (const c of sortedInline) {
      if (c.id <= baseline.inlineCommentCursor) continue;
      const loc = c.path ? `${c.path}${c.line ? `:${c.line}` : ''}` : '代码行内';
      deltas.push({
        eventType: 'inline_comment',
        actor: c.author,
        actorType: c.actorType,
        summary: `${c.author} 在 ${loc} 添加了行内评论`,
        body: c.body || null,
        url: c.url || snapshot.url,
        path: c.path,
        line: c.line,
        sourceRef: `inline:${c.id}`,
      });
    }

    for (const [threadId, cur] of Object.entries(snapshot.reviewThreads)) {
      const prev = baseline.reviewThreads[threadId];
      if (!prev) continue;
      if (prev.resolved !== cur.resolved) {
        deltas.push({
          eventType: 'review_thread',
          actor: snapshot.author,
          actorType: 'User',
          summary: `审查讨论串 ${threadId.slice(0, 12)} 状态变为 ${cur.resolved ? '已解决 (resolved)' : '重新打开 (unresolved)'}`,
          body: null,
          url: snapshot.url,
          path: null,
          line: null,
          sourceRef: `thread:${threadId}:${cur.resolved ? 'resolved' : 'open'}`,
        });
      }
    }
  }

  const sortedConv = [...snapshot.conversationComments].sort((a, b) => a.id - b.id);
  for (const c of sortedConv) {
    if (c.id <= baseline.conversationCommentCursor) continue;
    deltas.push({
      eventType: snapshot.kind === 'pr' ? 'conversation_comment' : 'issue_comment',
      actor: c.author,
      actorType: c.actorType,
      summary: `${c.author} 发表了新评论`,
      body: c.body || null,
      url: c.url || snapshot.url,
      path: null,
      line: null,
      sourceRef: `comment:${c.id}`,
    });
  }

  return deltas;
}

export function formatTrackingNotification(input: {
  snapshot: SubjectSnapshot;
  binding: TrackingBinding;
  events: readonly Pick<ObservationEvent, 'summary' | 'excerpt' | 'actor' | 'url' | 'path' | 'line'>[];
  terminal: boolean;
}): NotificationBody {
  const { snapshot, binding, events, terminal } = input;
  const label = snapshot.kind === 'pr' ? 'PR' : 'Issue';
  const item = `[${snapshot.repo}#${snapshot.number} ${singleLine(snapshot.title)}](${singleLine(snapshot.url)})`;
  const heading = terminal
    ? `GitHub ${label} 已${snapshot.state === 'merged' ? '合并' : '关闭'}（跟踪自动结束）：${item}`
    : `GitHub ${label} 有 ${events.length} 条新动态：${item}`;

  const lines: string[] = [heading, ''];
  const parts: Part[] = [];

  for (const ev of events) {
    const loc = ev.path ? ` \`${singleLine(ev.path)}${ev.line ? `:${ev.line}` : ''}\`` : '';
    const link = ev.url ? `（[查看](${singleLine(ev.url)})）` : '';
    const summary = singleLine(ev.summary);
    lines.push(`- **${summary}**${loc}${link}`);
    if (ev.excerpt) parts.push({ type: 'excerpt', title: summary, author: ev.actor, text: ev.excerpt, url: ev.url ?? snapshot.url });
  }

  if (parts.length) lines.push('', `完整评论可用 \`github.item_comments\`（\`subjectKey: "${snapshot.subjectKey}"\`）分页查看。`);
  if (binding.note) {
    lines.push('', `备注：${singleLine(binding.note)}`);
  }
  if (binding.autoReply && !terminal) {
    lines.push('', '已开启自动回复：请评估以上动态并结合上下文在 GitHub 做出合适的回复，完成后同步结果。');
  }
  return { content: lines.join('\n'), parts };
}

export function formatDigestNotification(
  repo: string,
  kind: ItemKind,
  entries: readonly PendingDigestEntry[],
): NotificationBody {
  const label = kind === 'pr' ? 'PR' : 'Issue';
  const anyAutoReply = entries.some((e) => e.autoReply);
  const lines: string[] = [
    `GitHub 聚合动态（${repo} · ${label} · 共 ${entries.length} 条）：`,
    '',
  ];
  const parts: Part[] = [];
  for (const e of entries) {
    const title = singleLine(e.title);
    lines.push(`- [${title}](${singleLine(e.url)}) · **${singleLine(e.summary)}**`);
    if (e.excerpt) parts.push({ type: 'excerpt', title, author: e.actor, text: e.excerpt, url: e.url });
  }
  if (anyAutoReply) {
    lines.push('', '已开启自动回复：请统一梳理本批动态并按需回复，完成后汇报结果。');
  } else {
    lines.push('', '> 可在看板查看详情，或调用 `github.item_comments` 分页查阅完整评论。');
  }
  return { content: lines.join('\n'), parts };
}

export function terminalTrackingError(input: {
  kind: ItemKind;
  repo: string;
  number: number;
  state: 'closed' | 'merged';
}): Error {
  const kindLabel = input.kind === 'pr' ? 'PR' : 'Issue';
  const stateLabel = input.state === 'merged' ? '已合并（merged）' : '已关闭（closed）';
  const hint = input.state === 'merged' ? '' : '；若后续重新打开可再登记';
  return new Error(`${kindLabel} ${input.repo}#${input.number} ${stateLabel}，无法开启跟踪${hint}。`);
}

export class GitHubTracker {
  private readonly store: GitHubStore;
  private readonly api: GitHubApiClient;
  private readonly getDefaultIgnore: () => EffectiveIgnoreRules;
  private readonly delivery: TrackerDelivery;
  private pollingInFlight = false;
  private readonly pollingBindings = new Set<string>();
  private lastBindCreatedAt = 0;

  constructor(opts: {
    store: GitHubStore;
    api: GitHubApiClient;
    getDefaultIgnore: () => EffectiveIgnoreRules;
    delivery: TrackerDelivery;
  }) {
    this.store = opts.store;
    this.api = opts.api;
    this.getDefaultIgnore = opts.getDefaultIgnore;
    this.delivery = opts.delivery;
  }

  persistSnapshotToBoard(snapshot: SubjectSnapshot): void {
    const reviewComments: CachedComment[] = snapshot.reviews
      .filter((r) => r.body.trim().length > 0)
      .map((r) => ({
        id: r.id,
        subjectKey: snapshot.subjectKey,
        repo: snapshot.repo,
        kind: snapshot.kind,
        number: snapshot.number,
        surface: 'review',
        author: r.author,
        actorType: r.actorType,
        body: r.body,
        url: r.url,
        path: null,
        line: null,
        diffHunk: null,
        inReplyToId: null,
        reviewId: r.id,
        reviewState: r.state,
        createdAt: r.submittedAt,
        updatedAt: r.submittedAt,
      }));
    this.store.upsertComments([
      ...snapshot.conversationComments,
      ...snapshot.inlineComments,
      ...reviewComments,
    ]);

    this.store.upsertItem({
      ...snapshot,
      detailSyncedAt: snapshot.observedAt,
      syncedAt: snapshot.observedAt,
    });
  }

  async prepareOpenSnapshot(
    repo: string,
    kind: ItemKind,
    number: number,
    signal?: AbortSignal,
  ): Promise<SubjectSnapshot> {
    const canonical = normalizeRepo(repo);
    const snapshot = await this.api.fetchSubjectSnapshot(canonical, kind, number, {
      tailOnly: true,
      signal,
    });
    this.persistSnapshotToBoard(snapshot);
    if (snapshot.state !== 'open') {
      this.delivery.onChanged?.();
      throw terminalTrackingError({ kind: snapshot.kind, repo: snapshot.repo, number: snapshot.number, state: snapshot.state });
    }
    return snapshot;
  }

  async bind(input: {
    repo: string;
    kind: ItemKind;
    number: number;
    topicId: string;
    memberId?: string | null;
    note?: string | null;
    onlyMentioned?: boolean | null;
    mentionAccounts?: string[] | null;
    autoReply?: boolean;
    sendInboxNotices?: boolean | null;
    coalesceHeadWithCi?: boolean;
    snapshot?: SubjectSnapshot;
    signal?: AbortSignal;
  }): Promise<{ binding: TrackingBinding; snapshot: SubjectSnapshot | null; created: boolean }> {
    const repo = normalizeRepo(input.repo);
    const subjectKey = subjectKeyOf(input.kind, repo, input.number);
    const existing = this.store.getTracking(subjectKey);
    const now = Date.now();

    if (existing) {
      const updated = this.store.saveTracking({
        ...existing,
        topicId: input.topicId,
        memberId: input.memberId !== undefined ? (input.memberId || null) : existing.memberId,
        note: input.note !== undefined ? (input.note || null) : existing.note,
        onlyMentioned: input.onlyMentioned !== undefined ? input.onlyMentioned : existing.onlyMentioned,
        mentionAccounts: input.mentionAccounts !== undefined ? input.mentionAccounts : existing.mentionAccounts,
        autoReply: input.autoReply !== undefined ? input.autoReply : existing.autoReply,
        sendInboxNotices: input.sendInboxNotices !== undefined ? input.sendInboxNotices : existing.sendInboxNotices,
        coalesceHeadWithCi: input.coalesceHeadWithCi ?? existing.coalesceHeadWithCi,
        updatedAt: now,
      });
      this.delivery.onChanged?.();
      return { binding: updated, snapshot: null, created: false };
    }

    const snapshot = input.snapshot ?? await this.prepareOpenSnapshot(repo, input.kind, input.number, input.signal);
    if (input.snapshot) {
      this.persistSnapshotToBoard(snapshot);
      if (snapshot.state !== 'open') {
        this.delivery.onChanged?.();
        throw terminalTrackingError({ kind: snapshot.kind, repo: snapshot.repo, number: snapshot.number, state: snapshot.state });
      }
    }

    const createdAt = Math.max(now, this.lastBindCreatedAt + 1);
    this.lastBindCreatedAt = createdAt;
    const binding: TrackingBinding = {
      subjectKey,
      repo,
      kind: input.kind,
      number: input.number,
      topicId: input.topicId,
      memberId: input.memberId || null,
      note: input.note || null,
      onlyMentioned: input.onlyMentioned !== undefined ? input.onlyMentioned : null,
      mentionAccounts: input.mentionAccounts !== undefined ? input.mentionAccounts : null,
      autoReply: input.autoReply ?? false,
      sendInboxNotices: input.sendInboxNotices !== undefined ? input.sendInboxNotices : null,
      status: 'active',
      coalesceHeadWithCi: input.coalesceHeadWithCi ?? true,
      baseline: baselineFromSnapshot(snapshot),
      nextPollAt: now,
      consecutiveFailures: 0,
      lastPolledAt: now,
      lastError: null,
      createdAt,
      updatedAt: now,
    };
    const saved = this.store.saveTracking(binding);
    this.delivery.onChanged?.();
    return { binding: saved, snapshot, created: true };
  }

  unbind(subjectKey: string): boolean {
    const removed = this.store.deleteTracking(subjectKey);
    if (removed) this.delivery.onChanged?.();
    return removed;
  }

  retry(subjectKey: string): TrackingBinding {
    const existing = this.store.getTracking(subjectKey);
    if (!existing) throw new Error(`该条目当前未开启跟踪：${subjectKey}`);
    const updated = this.store.saveTracking({
      ...existing,
      status: 'active',
      consecutiveFailures: 0,
      lastError: null,
      nextPollAt: Date.now(),
      updatedAt: Date.now(),
    });
    this.delivery.onChanged?.();
    return updated;
  }

  private repoRuleFor(binding: Pick<TrackingBinding, 'repo' | 'kind'>): AutoTrackRule | null {
    const repoCfg = this.store.getRepo(binding.repo);
    if (!repoCfg) return null;
    return binding.kind === 'issue' ? repoCfg.issueRule : repoCfg.prRule;
  }

  async pollOne(binding: TrackingBinding, signal?: AbortSignal): Promise<{
    binding: TrackingBinding | null;
    delivered: number;
    queuedDigest: number;
    ignored: number;
  }> {
    const bindingKey = `${binding.subjectKey.toLowerCase()}@${binding.createdAt}`;
    if (this.pollingBindings.has(bindingKey)) {
      return { binding: this.store.getTracking(binding.subjectKey), delivered: 0, queuedDigest: 0, ignored: 0 };
    }
    this.pollingBindings.add(bindingKey);
    const now = Date.now();
    try {
      const snapshot = await this.api.fetchSubjectSnapshot(binding.repo, binding.kind, binding.number, {
        conversationCursor: binding.baseline.conversationCommentCursor,
        conversationSince: binding.baseline.conversationCommentSince,
        inlineCursor: binding.baseline.inlineCommentCursor,
        inlineSince: binding.baseline.inlineCommentSince,
        signal,
      });
      const selfLogin = await this.api.getSelfLogin(signal).then((r) => r.login).catch(() => null);

      const current = this.store.getTracking(binding.subjectKey);
      if (!current || current.createdAt !== binding.createdAt) {
        return { binding: current, delivered: 0, queuedDigest: 0, ignored: 0 };
      }

      if (snapshot.kind === 'issue' && snapshot.state === 'closed' && snapshot.closedAt !== null) {
        const finishAfter = snapshot.closedAt + ISSUE_CLOSE_GRACE_MS;
        if (snapshot.observedAt < finishAfter) {
          // Keep the cursor so the terminal message includes comments from both sides of the close.
          this.persistSnapshotToBoard(snapshot);
          const updated = this.store.saveTracking({
            ...current,
            status: 'active',
            nextPollAt: finishAfter,
            consecutiveFailures: 0,
            lastPolledAt: now,
            lastError: null,
            updatedAt: now,
          });
          this.delivery.onChanged?.();
          return { binding: updated, delivered: 0, queuedDigest: 0, ignored: 0 };
        }
      }

      const repoCfg = this.store.getRepo(current.repo);
      const itemOverride = current.onlyMentioned !== null || current.mentionAccounts !== null
        ? {
            ...(current.onlyMentioned !== null ? { onlyMentioned: current.onlyMentioned } : {}),
            ...(current.mentionAccounts !== null ? { mentionAccounts: current.mentionAccounts } : {}),
          }
        : undefined;
      const effectiveRules = mergeIgnoreRules(this.getDefaultIgnore(), repoCfg?.ignore, itemOverride);
      const kindRule = this.repoRuleFor(current);

      if (
        snapshot.kind === 'pr' &&
        snapshot.headSha &&
        current.baseline.headSha &&
        snapshot.headSha !== current.baseline.headSha &&
        snapshot.headActor === undefined &&
        typeof this.api.fetchCommitActor === 'function'
      ) {
        snapshot.headActor = await this.api.fetchCommitActor(current.repo, snapshot.headSha, signal).catch(() => null);
      }

      const deltas = diffSnapshot(current.baseline, snapshot);
      const deliverable: DetectedDelta[] = [];
      const ignoredDeltas: Array<{ delta: DetectedDelta; reason: string }> = [];

      for (const delta of deltas) {
        const verdict = evaluateIgnore(
          { eventType: delta.eventType, actor: delta.actor, actorType: delta.actorType, body: delta.body },
          effectiveRules,
          selfLogin,
        );
        if (verdict.ignored) {
          ignoredDeltas.push({ delta, reason: verdict.reason ?? 'ignored' });
          continue;
        }
        deliverable.push(delta);
      }

      const terminal = snapshot.state !== 'open';
      if (terminal) {
        this.flushDigests({ force: true, subjectKey: current.subjectKey });
        const notifyEvents = deliverable.map((d) => ({
          summary: d.summary,
          excerpt: d.body,
          actor: d.actor,
          url: d.url,
          path: d.path,
          line: d.line,
        }));

        if (notifyEvents.length > 0) {
          const message = formatTrackingNotification({ snapshot, binding: current, events: notifyEvents, terminal: true });
          const noticeText = `${snapshot.repo}#${snapshot.number}：${notifyEvents[0]!.summary}${notifyEvents.length > 1 ? ` 等 ${notifyEvents.length} 条动态` : ''}`;
          this.delivery.sendTopicMessage({
            topicId: current.topicId,
            memberId: current.memberId,
            noticeKey: `github:${current.subjectKey}`,
            noticeText,
            repo: current.repo,
            kind: current.kind,
            inboxOverrides: [current.sendInboxNotices],
            ...message,
          });
        }

        this.persistSnapshotToBoard(snapshot);
        for (const d of deliverable) {
          this.store.recordEvent({
            subjectKey: snapshot.subjectKey,
            repo: snapshot.repo,
            kind: snapshot.kind,
            number: snapshot.number,
            eventType: d.eventType,
            actor: d.actor,
            summary: d.summary,
            excerpt: d.body,
            url: d.url,
            path: d.path,
            line: d.line,
            sourceRef: d.sourceRef,
            delivered: true,
            ignoredReason: null,
            createdAt: now,
          });
        }
        for (const { delta: d, reason } of ignoredDeltas) {
          this.store.recordEvent({
            subjectKey: snapshot.subjectKey,
            repo: snapshot.repo,
            kind: snapshot.kind,
            number: snapshot.number,
            eventType: d.eventType,
            actor: d.actor,
            summary: d.summary,
            excerpt: d.body,
            url: d.url,
            path: d.path,
            line: d.line,
            sourceRef: d.sourceRef,
            delivered: false,
            ignoredReason: reason,
            createdAt: now,
          });
        }
        this.store.deleteTracking(current.subjectKey, current.createdAt);
        this.delivery.onChanged?.();
        return { binding: null, delivered: notifyEvents.length, queuedDigest: 0, ignored: ignoredDeltas.length };
      }

      const shouldDeferHeadOnly =
        current.coalesceHeadWithCi &&
        snapshot.kind === 'pr' &&
        snapshot.state === 'open' &&
        snapshot.ciStatus === 'pending' &&
        deliverable.length === 1 &&
        deliverable[0]!.eventType === 'head_changed';

      this.persistSnapshotToBoard(snapshot);
      const nextBaseline = baselineFromSnapshot(snapshot, current.baseline);
      if (shouldDeferHeadOnly) nextBaseline.headSha = current.baseline.headSha;

      const recordedDelivered: ObservationEvent[] = [];
      if (!shouldDeferHeadOnly) {
        for (const d of deliverable) {
          recordedDelivered.push(this.store.recordEvent({
            subjectKey: snapshot.subjectKey,
            repo: snapshot.repo,
            kind: snapshot.kind,
            number: snapshot.number,
            eventType: d.eventType,
            actor: d.actor,
            summary: d.summary,
            excerpt: d.body,
            url: d.url,
            path: d.path,
            line: d.line,
            sourceRef: d.sourceRef,
            delivered: true,
            ignoredReason: null,
            createdAt: now,
          }));
        }
      }
      for (const { delta: d, reason } of ignoredDeltas) {
        this.store.recordEvent({
          subjectKey: snapshot.subjectKey,
          repo: snapshot.repo,
          kind: snapshot.kind,
          number: snapshot.number,
          eventType: d.eventType,
          actor: d.actor,
          summary: d.summary,
          excerpt: d.body,
          url: d.url,
          path: d.path,
          line: d.line,
          sourceRef: d.sourceRef,
          delivered: false,
          ignoredReason: reason,
          createdAt: now,
        });
      }

      const updated = this.store.saveTracking({
        ...current,
        status: 'active',
        baseline: nextBaseline,
        consecutiveFailures: 0,
        lastPolledAt: now,
        lastError: null,
        nextPollAt: now,
        updatedAt: now,
      });

      let deliveredCount = 0;
      let queuedDigestCount = 0;

      if (recordedDelivered.length > 0) {
        const useDigest = kindRule?.notifyMode === 'digest';
        if (useDigest) {
          for (const ev of recordedDelivered) {
            this.store.enqueueDigest({
              repo: snapshot.repo,
              kind: snapshot.kind,
              topicId: updated.topicId,
              memberId: updated.memberId,
              subjectKey: snapshot.subjectKey,
              title: `${snapshot.repo}#${snapshot.number} ${snapshot.title}`,
              url: ev.url ?? snapshot.url,
              summary: ev.summary,
              excerpt: ev.excerpt,
              actor: ev.actor,
              autoReply: updated.autoReply,
              createdAt: now,
            });
            queuedDigestCount++;
          }
        } else {
          const message = formatTrackingNotification({ snapshot, binding: updated, events: recordedDelivered, terminal: false });
          const noticeText = `${snapshot.repo}#${snapshot.number}：${recordedDelivered[0]!.summary}${recordedDelivered.length > 1 ? ` 等 ${recordedDelivered.length} 条动态` : ''}`;
          this.delivery.sendTopicMessage({
            topicId: updated.topicId,
            memberId: updated.memberId,
            noticeKey: `github:${updated.subjectKey}`,
            noticeText,
            repo: updated.repo,
            kind: updated.kind,
            inboxOverrides: [updated.sendInboxNotices],
            ...message,
          });
          deliveredCount = recordedDelivered.length;
        }
      }

      this.delivery.onChanged?.();
      return { binding: updated, delivered: deliveredCount, queuedDigest: queuedDigestCount, ignored: ignoredDeltas.length };
    } catch (error) {
      const current = this.store.getTracking(binding.subjectKey);
      if (!current || current.createdAt !== binding.createdAt) {
        return { binding: current, delivered: 0, queuedDigest: 0, ignored: 0 };
      }
      const apiErr = error instanceof GitHubApiError
        ? error
        : new GitHubApiError({ status: null, kind: 'transient', code: 'unexpected_error', message: redactErrorMessage(error) });
      const errRecord: TrackingError = {
        kind: apiErr.kind,
        status: apiErr.status,
        code: apiErr.code,
        message: apiErr.message,
        at: now,
      };
      if (apiErr.kind === 'transient') {
        const streak = current.consecutiveFailures + 1;
        const backoffMs = apiErr.retryAfterSec
          ? Math.min(MAX_BACKOFF_MS, apiErr.retryAfterSec * 1000)
          : Math.min(MAX_BACKOFF_MS, 60_000 * 2 ** Math.min(4, streak - 1));
        const updated = this.store.saveTracking({
          ...current,
          status: 'backing_off',
          consecutiveFailures: streak,
          lastPolledAt: now,
          lastError: errRecord,
          nextPollAt: now + backoffMs,
          updatedAt: now,
        });
        this.delivery.onChanged?.();
        return { binding: updated, delivered: 0, queuedDigest: 0, ignored: 0 };
      }

      const streak = current.consecutiveFailures + 1;
      const pause = streak >= PERMANENT_PAUSE_THRESHOLD;
      const updated = this.store.saveTracking({
        ...current,
        status: pause ? 'paused' : 'active',
        consecutiveFailures: streak,
        lastPolledAt: now,
        lastError: errRecord,
        nextPollAt: now,
        updatedAt: now,
      });
      if (pause) this.delivery.notifyPaused({ binding: updated, error: errRecord });
      this.delivery.onChanged?.();
      return { binding: updated, delivered: 0, queuedDigest: 0, ignored: 0 };
    } finally {
      this.pollingBindings.delete(bindingKey);
    }
  }

  flushDigests(opts: { force?: boolean; now?: number; subjectKey?: string } = {}): { flushedGroups: number; flushedEntries: number } {
    const now = opts.now ?? Date.now();
    const pending = opts.subjectKey
      ? this.store.listPendingDigestsBySubject(opts.subjectKey)
      : this.store.listPendingDigests();
    if (!pending.length) return { flushedGroups: 0, flushedEntries: 0 };

    const groups = new Map<string, PendingDigestEntry[]>();
    for (const entry of pending) {
      const key = `${entry.repo.toLowerCase()}|${entry.kind}|${entry.topicId}|${entry.memberId ?? ''}`;
      const list = groups.get(key) ?? [];
      list.push(entry);
      groups.set(key, list);
    }

    let flushedGroups = 0;
    let flushedEntries = 0;

    for (const entries of groups.values()) {
      const sample = entries[0]!;
      const repoCfg = this.store.getRepo(sample.repo);
      const rule = repoCfg ? (sample.kind === 'issue' ? repoCfg.issueRule : repoCfg.prRule) : null;
      const windowMs = (rule?.digestMinutes ?? 30) * 60_000;
      const maxItems = rule?.digestMaxItems ?? 10;
      const oldestAge = now - sample.createdAt;
      const shouldFlush = opts.force === true || entries.length >= maxItems || oldestAge >= windowMs;
      if (!shouldFlush) continue;

      const trackingByKey = this.store.listTrackingByKeys(entries.map((e) => e.subjectKey));
      const message = formatDigestNotification(sample.repo, sample.kind, entries);
      const noticeText = `${sample.repo} 聚合推送 ${entries.length} 条 ${sample.kind.toUpperCase()} 动态`;
      this.delivery.sendTopicMessage({
        topicId: sample.topicId,
        memberId: sample.memberId,
        noticeKey: `github:digest:${sample.repo}:${sample.kind}:${sample.topicId}`,
        noticeText,
        repo: sample.repo,
        kind: sample.kind,
        inboxOverrides: entries.map((e) => trackingByKey.get(e.subjectKey)?.sendInboxNotices ?? null),
        ...message,
      });
      this.store.deletePendingDigests(entries.map((e) => e.id));
      flushedGroups++;
      flushedEntries += entries.length;
    }

    if (flushedGroups > 0) this.delivery.onChanged?.();
    return { flushedGroups, flushedEntries };
  }

  async pollDueBatch(opts: { maxItems?: number; budgetMs?: number; signal?: AbortSignal } = {}): Promise<{
    polled: number;
    delivered: number;
    queuedDigest: number;
    flushedDigests: number;
    skippedBecauseBusy?: boolean;
  }> {
    if (this.pollingInFlight) return { polled: 0, delivered: 0, queuedDigest: 0, flushedDigests: 0, skippedBecauseBusy: true };
    this.pollingInFlight = true;
    const started = Date.now();
    const budgetMs = opts.budgetMs ?? 45_000;
    let polled = 0;
    let delivered = 0;
    let queuedDigest = 0;
    try {
      const due = this.store.listDueTracking(Date.now(), opts.maxItems ?? 25);
      for (const binding of due) {
        if (opts.signal?.aborted) break;
        if (Date.now() - started >= budgetMs) break;
        const repoCfg = this.store.getRepo(binding.repo);
        if (repoCfg && !repoCfg.enabled) continue;
        const res = await this.pollOne(binding, opts.signal);
        polled++;
        delivered += res.delivered;
        queuedDigest += res.queuedDigest;
      }
      const flushed = this.flushDigests();
      return { polled, delivered, queuedDigest, flushedDigests: flushed.flushedEntries };
    } finally {
      this.pollingInFlight = false;
    }
  }
}
