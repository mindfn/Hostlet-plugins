import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultGlobalIgnoreRules } from '../src/ignore.ts';
import { fitByteBudget, mentionsAnyAccount, sanitizeExternalText } from '../src/model.ts';
import { GitHubApiClient, GitHubApiError, type SubjectSnapshot } from '../src/github-api.ts';
import { GitHubBoardService } from '../src/board.ts';
import { GitHubStore } from '../src/store.ts';
import { GitHubTracker, type TrackerDelivery } from '../src/tracker.ts';

type TopicNotification = Parameters<TrackerDelivery['sendTopicMessage']>[0];

function baseSnapshot(overrides: Partial<SubjectSnapshot> = {}): SubjectSnapshot {
  const now = Date.now();
  return {
    repo: 'acme/demo',
    kind: 'pr',
    number: 42,
    subjectKey: 'pr:acme/demo#42',
    title: 'Fix pagination',
    body: 'Initial description',
    url: 'https://github.com/acme/demo/pull/42',
    author: 'mindfn',
    state: 'open',
    draft: false,
    labels: [],
    headSha: 'aaaa1111bbbb2222cccc3333dddd4444eeee5555',
    mergeableState: 'CLEAN',
    ciStatus: 'pass',
    ciBlockers: 0,
    ciFingerprint: 'aaaa1111bbbb2222cccc3333dddd4444eeee5555:pass:0',
    reviewDecision: null,
    reviews: [],
    reviewThreads: {},
    unresolvedThreads: 0,
    conversationComments: [],
    inlineComments: [],
    commentCount: 0,
    createdAt: now - 10_000,
    updatedAt: now,
    closedAt: null,
    observedAt: now,
    ...overrides,
  };
}

test('tracker: single canonical binding per subject, dual cursors, structured inline excerpts, review transitions, and ignore cursor advancement', async () => {
  const store = new GitHubStore(':memory:');
  store.upsertRepo({
    repo: 'acme/demo',
    ignore: { ignoreAuthors: ['noisy-bot'], ignoreBots: true },
  });
  const sent: TopicNotification[] = [];
  let current = baseSnapshot({
    conversationComments: [{
      id: 500, subjectKey: 'pr:acme/demo#42', repo: 'acme/demo', kind: 'pr', number: 42,
      surface: 'conversation', author: 'alice', actorType: 'User', body: 'old conv', url: 'https://github.com/acme/demo/pull/42#issuecomment-500',
      path: null, line: null, diffHunk: null, inReplyToId: null, reviewId: null, reviewState: null, createdAt: 1000, updatedAt: 1000,
    }],
    inlineComments: [{
      id: 10, subjectKey: 'pr:acme/demo#42', repo: 'acme/demo', kind: 'pr', number: 42,
      surface: 'inline', author: 'alice', actorType: 'User', body: 'old inline', url: 'https://github.com/acme/demo/pull/42#discussion_r10',
      path: 'src/a.ts', line: 5, diffHunk: null, inReplyToId: null, reviewId: 1, reviewState: null, createdAt: 1000, updatedAt: 1000,
    }],
    reviews: [{
      id: 90, author: 'reviewer', actorType: 'User', state: 'PENDING', body: '', commitId: 'aaaa1111', url: '', submittedAt: 1000,
    }],
  });

  const fakeApi = {
    fetchSubjectSnapshot: async () => current,
    getSelfLogin: async () => ({ login: 'mindfn', source: 'gh' as const }),
  } as unknown as GitHubApiClient;

  const tracker = new GitHubTracker({
    store,
    api: fakeApi,
    getDefaultIgnore: () => defaultGlobalIgnoreRules({}),
    delivery: {
      sendTopicMessage(input) { sent.push(input); },
      notifyPaused() {},
    },
  });

  // 1. Bind establishes baseline without notifying
  const { binding } = await tracker.bind({
    repo: 'acme/demo', kind: 'pr', number: 42, topicId: 'top_a', memberId: '@agy', note: 'first pass',
  });
  assert.equal(sent.length, 0);
  assert.equal(binding.baseline.conversationCommentCursor, 500);
  assert.equal(binding.baseline.inlineCommentCursor, 10);

  // Re-binding updates the SAME single record (never creates a second duplicate tracking target)
  const rebound = await tracker.bind({
    repo: 'acme/demo', kind: 'pr', number: 42, topicId: 'top_b', memberId: '@codex', note: 'handed over',
  });
  assert.equal(rebound.created, false);
  assert.equal(rebound.binding.topicId, 'top_b');
  assert.equal(rebound.binding.memberId, '@codex');
  assert.equal(rebound.binding.baseline.conversationCommentCursor, 500);

  // 2. Poll: inline comment id=11 (< conv cursor 500), PENDING->CHANGES_REQUESTED, plus ignored noisy-bot id=501
  current = baseSnapshot({
    conversationComments: [{
      id: 501, subjectKey: 'pr:acme/demo#42', repo: 'acme/demo', kind: 'pr', number: 42,
      surface: 'conversation', author: 'noisy-bot', actorType: 'User', body: 'spam message', url: 'https://github.com/acme/demo/pull/42#issuecomment-501',
      path: null, line: null, diffHunk: null, inReplyToId: null, reviewId: null, reviewState: null, createdAt: 2000, updatedAt: 2000,
    }],
    inlineComments: [{
      id: 11, subjectKey: 'pr:acme/demo#42', repo: 'acme/demo', kind: 'pr', number: 42,
      surface: 'inline', author: 'reviewer', actorType: 'User',
      body: '\u001b[31mFix\u001b[0m \u202enull check\n' + 'x'.repeat(600),
      url: 'https://github.com/acme/demo/pull/42#discussion_r11',
      path: 'src/pagination.ts', line: 88, diffHunk: null, inReplyToId: null, reviewId: 90, reviewState: null, createdAt: 2100, updatedAt: 2100,
    }],
    reviews: [
      { id: 90, author: 'reviewer', actorType: 'User', state: 'CHANGES_REQUESTED', body: 'Please fix null check', commitId: 'aaaa1111', url: 'https://github.com/acme/demo/pull/42#pullrequestreview-90', submittedAt: 2100 },
      { id: 91, author: 'reviewer', actorType: 'User', state: 'COMMENTED', body: '', commitId: 'aaaa1111', url: '', submittedAt: 2101 },
    ],
  });

  const pollRes = await tracker.pollOne(rebound.binding);
  assert.equal(pollRes.delivered, 2);
  assert.equal(pollRes.ignored, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.topicId, 'top_b');
  assert.equal(sent[0]!.memberId, '@codex');
  assert.match(sent[0]!.content, /src\/pagination\.ts:88/);
  assert.doesNotMatch(sent[0]!.content, /\u001b|\u202e|null check/);
  assert.deepEqual(sent[0]!.parts.map((part) => part.type), ['excerpt', 'excerpt']);
  assert.ok(sent[0]!.parts.some((part) => part.type === 'excerpt' && part.author === 'reviewer' && part.url?.endsWith('#discussion_r11') && part.text.includes('null check')));
  assert.ok(pollRes.binding);
  assert.equal(pollRes.binding.baseline.conversationCommentCursor, 501);
  assert.equal(pollRes.binding.baseline.inlineCommentCursor, 11);

  // 3. Review dismissed + PR merged -> notifies once and auto-untracks binding
  current = baseSnapshot({
    state: 'merged',
    reviews: [{ id: 90, author: 'reviewer', actorType: 'User', state: 'DISMISSED', body: '', commitId: 'aaaa1111', url: '', submittedAt: 3000 }],
  });
  const termRes = await tracker.pollOne(pollRes.binding!);
  assert.equal(termRes.binding, null);
  assert.equal(store.getTracking('pr:acme/demo#42'), null);
  assert.equal(store.listDueTracking(Date.now()).length, 0);
  assert.equal(sent.length, 2);
  assert.ok(sent[1]!.content.includes('已合并'));

  store.close();
});

test('tracker: auto-ends tracking on open -> closed/merged transition and allows re-tracking closed/merged items for follow-up comments', async () => {
  const store = new GitHubStore(':memory:');
  store.upsertRepo({
    repo: 'acme/demo',
    issueRule: { enabled: true, topicMode: 'linked_topic', topicId: 'top_repo', notifyMode: 'digest', digestMinutes: 30, digestMaxItems: 5 },
  });
  const sent: TopicNotification[] = [];
  let issueState: 'open' | 'closed' = 'open';
  let issueClosedAt: number | null = null;
  let issueComments: SubjectSnapshot['conversationComments'] = [];
  let prComments: SubjectSnapshot['conversationComments'] = [];
  let prInlineComments: SubjectSnapshot['inlineComments'] = [];
  let prReviews: SubjectSnapshot['reviews'] = [];
  const fakeApi = {
    fetchSubjectSnapshot: async (_repo: string, kind: 'pr' | 'issue', number: number) => baseSnapshot({
      kind,
      number,
      subjectKey: `${kind}:acme/demo#${number}`,
      url: `https://github.com/acme/demo/${kind === 'pr' ? 'pull' : 'issues'}/${number}`,
      state: kind === 'pr' ? 'merged' : issueState,
      closedAt: kind === 'pr' ? Date.now() - 10 * 60_000 : issueClosedAt,
      headSha: kind === 'pr' ? 'aaaa1111' : null,
      ciStatus: kind === 'pr' ? 'pass' : 'unknown',
      ciFingerprint: kind === 'pr' ? 'aaaa1111:pass:0' : null,
      conversationComments: kind === 'pr' ? prComments : issueComments,
      inlineComments: kind === 'pr' ? prInlineComments : [],
      reviews: kind === 'pr' ? prReviews : [],
    }),
    getSelfLogin: async () => ({ login: 'mindfn', source: 'gh' as const }),
  } as unknown as GitHubApiClient;

  const tracker = new GitHubTracker({
    store,
    api: fakeApi,
    getDefaultIgnore: () => defaultGlobalIgnoreRules({}),
    delivery: { sendTopicMessage(input) { sent.push(input); }, notifyPaused() {} },
  });

  // 1. Open Issue transitioning to closed still auto-ends and unbinds cleanly.
  const { binding } = await tracker.bind({ repo: 'acme/demo', kind: 'issue', number: 15, topicId: 'top_repo' });
  issueState = 'closed';
  issueClosedAt = Date.now() - 10 * 60_000;
  const closedRes = await tracker.pollOne(binding);
  assert.equal(closedRes.binding, null);
  assert.equal(closedRes.delivered, 1);
  assert.equal(closedRes.queuedDigest, 0);
  assert.equal(store.getTracking('issue:acme/demo#15'), null);
  assert.equal(sent.length, 1);
  assert.ok(sent[0]!.content.includes('已关闭'));

  // 2. Binding an already-merged PR succeeds with baseline.state='merged' and follows post-merge comments until manually unbound.
  prComments = [{
    id: 10, subjectKey: 'pr:acme/demo#16', repo: 'acme/demo', kind: 'pr', number: 16,
    surface: 'conversation', author: 'mindfn', actorType: 'User', body: 'baseline comment',
    url: 'https://github.com/acme/demo/pull/16#issuecomment-10',
    path: null, line: null, diffHunk: null, inReplyToId: null, reviewId: null, reviewState: null, createdAt: 1000, updatedAt: 1000,
  }];
  const mergedBind = await tracker.bind({ repo: 'acme/demo', kind: 'pr', number: 16, topicId: 'top_post', memberId: '@pollux' });
  assert.equal(mergedBind.created, true);
  assert.equal(mergedBind.binding.baseline.state, 'merged');
  assert.equal(mergedBind.binding.baseline.conversationCommentCursor, 10);
  assert.equal(store.getItem('pr:acme/demo#16')?.state, 'merged');

  // Poll with no new comments -> stays active (does not auto-unbind).
  const idleMergedPoll = await tracker.pollOne(mergedBind.binding);
  assert.ok(idleMergedPoll.binding);
  assert.equal(idleMergedPoll.delivered, 0);
  assert.equal(store.getTracking('pr:acme/demo#16')?.baseline.state, 'merged');

  // Post-merge comment + inline comment + non-empty COMMENTED review + self-echo comment (filtered).
  prComments = [
    ...prComments,
    {
      id: 11, subjectKey: 'pr:acme/demo#16', repo: 'acme/demo', kind: 'pr', number: 16,
      surface: 'conversation', author: 'mindfn', actorType: 'User', body: 'my own follow-up',
      url: 'https://github.com/acme/demo/pull/16#issuecomment-11',
      path: null, line: null, diffHunk: null, inReplyToId: null, reviewId: null, reviewState: null, createdAt: 2000, updatedAt: 2000,
    },
    {
      id: 12, subjectKey: 'pr:acme/demo#16', repo: 'acme/demo', kind: 'pr', number: 16,
      surface: 'conversation', author: 'author2', actorType: 'User', body: 'Windows verification passed',
      url: 'https://github.com/acme/demo/pull/16#issuecomment-12',
      path: null, line: null, diffHunk: null, inReplyToId: null, reviewId: null, reviewState: null, createdAt: 2100, updatedAt: 2100,
    },
  ];
  prInlineComments = [{
    id: 21, subjectKey: 'pr:acme/demo#16', repo: 'acme/demo', kind: 'pr', number: 16,
    surface: 'inline', author: 'reviewer2', actorType: 'User', body: 'Post-merge follow-up note',
    url: 'https://github.com/acme/demo/pull/16#discussion_r21',
    path: 'src/acp.ts', line: 44, diffHunk: null, inReplyToId: null, reviewId: 30, reviewState: null, createdAt: 2200, updatedAt: 2200,
  }];
  prReviews = [{
    id: 30, author: 'reviewer2', actorType: 'User', state: 'COMMENTED', body: 'Looks solid on Windows too',
    commitId: 'aaaa1111', url: 'https://github.com/acme/demo/pull/16#pullrequestreview-30', submittedAt: 2200,
  }];

  const activeMergedPoll = await tracker.pollOne(idleMergedPoll.binding!);
  assert.ok(activeMergedPoll.binding, 'merged PR tracking must remain active after delivering follow-up comments');
  assert.equal(activeMergedPoll.delivered, 3);
  assert.equal(activeMergedPoll.ignored, 1);
  assert.equal(activeMergedPoll.binding.baseline.conversationCommentCursor, 12);
  assert.equal(activeMergedPoll.binding.baseline.inlineCommentCursor, 21);
  assert.equal(sent.length, 2);
  assert.equal(sent[1]!.topicId, 'top_post');
  assert.equal(sent[1]!.memberId, '@pollux');
  assert.doesNotMatch(sent[1]!.content, /跟踪自动结束/);
  assert.equal(sent[1]!.parts.length, 3);

  // Manual unbind cleanly stops post-merge tracking.
  assert.equal(tracker.unbind('pr:acme/demo#16'), true);
  assert.equal(store.getTracking('pr:acme/demo#16'), null);

  // 3. Re-tracking a recently closed Issue skips the close grace window and delivers comments immediately;
  //    if reopened and closed again, the open -> closed transition auto-ends normally.
  issueState = 'closed';
  issueClosedAt = Date.now() - 10_000; // within 2-minute window, but already closed at bind time
  issueComments = [{
    id: 100, subjectKey: 'issue:acme/demo#15', repo: 'acme/demo', kind: 'issue', number: 15,
    surface: 'conversation', author: 'maintainer', actorType: 'User', body: 'closing note',
    url: 'https://github.com/acme/demo/issues/15#issuecomment-100',
    path: null, line: null, diffHunk: null, inReplyToId: null, reviewId: null, reviewState: null, createdAt: 1000, updatedAt: 1000,
  }];
  // Use immediate mode (disable digest repo rule) for direct delivery assertion.
  store.upsertRepo({ repo: 'acme/demo', issueRule: { enabled: false, notifyMode: 'immediate' } });
  const closedBind = await tracker.bind({ repo: 'acme/demo', kind: 'issue', number: 15, topicId: 'top_repo' });
  assert.equal(closedBind.binding.baseline.state, 'closed');

  issueComments = [
    ...issueComments,
    {
      id: 101, subjectKey: 'issue:acme/demo#15', repo: 'acme/demo', kind: 'issue', number: 15,
      surface: 'conversation', author: 'reporter', actorType: 'User', body: 'Regression still reproduces on 1.2.3',
      url: 'https://github.com/acme/demo/issues/15#issuecomment-101',
      path: null, line: null, diffHunk: null, inReplyToId: null, reviewId: null, reviewState: null, createdAt: 2000, updatedAt: 2000,
    },
  ];
  const closedFollowPoll = await tracker.pollOne(closedBind.binding);
  assert.ok(closedFollowPoll.binding, 'already-closed Issue must not enter grace wait or auto-unbind');
  assert.equal(closedFollowPoll.delivered, 1);
  assert.equal(closedFollowPoll.binding.baseline.conversationCommentCursor, 101);
  assert.equal(sent.length, 3);
  assert.ok(sent[2]!.parts.some((p) => p.type === 'excerpt' && p.text.includes('Regression still reproduces')));

  // Reopen: baseline transitions closed -> open (not auto-ended).
  issueState = 'open';
  issueClosedAt = null;
  const reopenPoll = await tracker.pollOne(closedFollowPoll.binding);
  assert.ok(reopenPoll.binding);
  assert.equal(reopenPoll.binding.baseline.state, 'open');
  assert.equal(reopenPoll.delivered, 1);
  assert.equal(sent.length, 4);
  assert.match(sent[3]!.content, /状态变为 open（原 closed）/);

  // Close again past grace window: open -> closed transition auto-ends normally.
  issueState = 'closed';
  issueClosedAt = Date.now() - 10 * 60_000;
  const reclosePoll = await tracker.pollOne(reopenPoll.binding);
  assert.equal(reclosePoll.binding, null);
  assert.equal(store.getTracking('issue:acme/demo#15'), null);
  assert.equal(sent.length, 5);
  assert.match(sent[4]!.content, /已关闭（跟踪自动结束）/);

  store.close();
});

test('tracker: keeps recently closed Issue until it can include the fix comment in the terminal message', async (t) => {
  let now = Date.parse('2026-12-06T12:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const iso = () => new Date(now).toISOString();
  const store = new GitHubStore(':memory:');
  t.after(() => store.close());
  const sent: TopicNotification[] = [];
  let closedAt: string | null = null;
  let commentReadMs = 0;
  const comments = [{ id: 100, body: 'Already seen', created_at: iso(), user: { login: 'maintainer' } }];
  const api = new GitHubApiClient({
    getConfigToken: () => 'test-token',
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/user') return Response.json({ login: 'reporter' });
      if (url.pathname === '/repos/acme/demo/issues/42/comments') {
        now += commentReadMs;
        return Response.json(comments);
      }
      assert.equal(url.pathname, '/repos/acme/demo/issues/42');
      return Response.json({ number: 42, state: closedAt ? 'closed' : 'open', closed_at: closedAt, comments: comments.length });
    },
  });
  const tracker = new GitHubTracker({
    store, api,
    getDefaultIgnore: () => defaultGlobalIgnoreRules({}),
    delivery: { sendTopicMessage(input) { sent.push(input); }, notifyPaused() {} },
  });
  const key = 'issue:acme/demo#42';
  await tracker.bind({ repo: 'acme/demo', kind: 'issue', number: 42, topicId: 'top_report', memberId: '@reporter' });

  now += 1000;
  comments.push({ id: 101, body: 'Merged the fix', created_at: iso(), user: { login: 'maintainer' } });
  closedAt = iso();
  assert.equal((await tracker.pollDueBatch()).polled, 1);
  assert.equal(store.getItem(key)?.state, 'closed');
  assert.equal(store.getTracking(key)?.baseline.conversationCommentCursor, 100);
  assert.equal(sent.length, 0);
  now += 60_000;
  comments.push({ id: 102, body: 'Fixed in release 1.2.3', created_at: iso(), user: { login: 'maintainer' } });
  assert.equal((await tracker.pollDueBatch()).polled, 0);
  now += 59_999;
  commentReadMs = 1_000;
  const beforeDeadline = store.getTracking(key);
  assert.ok(beforeDeadline);
  assert.equal((await tracker.pollOne(beforeDeadline)).delivered, 0, 'read again if the request started before the window ended');
  commentReadMs = 0;
  assert.equal((await tracker.pollDueBatch()).delivered, 3);
  assert.equal(store.getTracking(key), null);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.topicId, 'top_report');
  assert.equal(sent[0]!.memberId, '@reporter');
  assert.match(sent[0]!.content, /已关闭（跟踪自动结束）/);
  assert.deepEqual(sent[0]!.parts.map((part) => part.type === 'excerpt' && part.text), ['Merged the fix', 'Fixed in release 1.2.3']);
  assert.equal((await tracker.pollDueBatch()).polled, 0);
});

test('tracker: stale poll after unbind/rebind does not delete new binding, overwrite open state, or notify old topic; concurrent polls send terminal notice once', async () => {
  const store = new GitHubStore(':memory:');
  const sent: TopicNotification[] = [];
  let resolveStale!: (snap: SubjectSnapshot) => void;
  let callIndex = 0;

  const fakeApi = {
    fetchSubjectSnapshot: async () => {
      callIndex++;
      if (callIndex === 1) return baseSnapshot({ state: 'open' });
      if (callIndex === 2) {
        return new Promise<SubjectSnapshot>((resolve) => { resolveStale = resolve; });
      }
      if (callIndex === 3) return baseSnapshot({ state: 'open' });
      return baseSnapshot({ state: 'merged' });
    },
    getSelfLogin: async () => ({ login: 'mindfn', source: 'gh' as const }),
  } as unknown as GitHubApiClient;

  const tracker = new GitHubTracker({
    store,
    api: fakeApi,
    getDefaultIgnore: () => defaultGlobalIgnoreRules({}),
    delivery: { sendTopicMessage(input) { sent.push(input); }, notifyPaused() {} },
  });

  // 1. Bind to top_old, start a poll that will resolve with stale 'closed' snapshot
  const oldBinding = (await tracker.bind({ repo: 'acme/demo', kind: 'pr', number: 42, topicId: 'top_old' })).binding;
  const stalePollPromise = tracker.pollOne(oldBinding);

  // While stale poll is in-flight, unbind and rebind reopened PR to top_new
  assert.equal(tracker.unbind('pr:acme/demo#42'), true);
  const newBinding = (await tracker.bind({ repo: 'acme/demo', kind: 'pr', number: 42, topicId: 'top_new' })).binding;
  assert.ok(newBinding.createdAt > oldBinding.createdAt);

  // Stale poll completes with closed snapshot -> must be discarded completely
  resolveStale(baseSnapshot({ state: 'closed' }));
  const staleRes = await stalePollPromise;
  assert.equal(staleRes.delivered, 0);
  assert.equal(staleRes.binding?.topicId, 'top_new');
  assert.equal(store.getTracking('pr:acme/demo#42')?.topicId, 'top_new');
  assert.equal(store.getItem('pr:acme/demo#42')?.state, 'open');
  assert.equal(sent.length, 0);

  // 2. Concurrent polls on the same active binding reaching terminal state must emit only one notification
  const [c1, c2] = await Promise.all([tracker.pollOne(newBinding), tracker.pollOne(newBinding)]);
  assert.equal(c1.delivered + c2.delivered, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.topicId, 'top_new');
  assert.equal(store.getTracking('pr:acme/demo#42'), null);

  store.close();
});

test('tracker: terminal poll flushes subject digests to original route, sends terminal notice to current route, leaves sibling digests intact, and unbinds only after delivery succeeds', async () => {
  const store = new GitHubStore(':memory:');
  store.upsertRepo({
    repo: 'acme/demo',
    issueRule: { enabled: true, topicMode: 'linked_topic', topicId: 'top_a', notifyMode: 'digest', digestMinutes: 30, digestMaxItems: 5 },
  });
  const sent: TopicNotification[] = [];
  let failDelivery = false;
  let issue18State: 'open' | 'closed' = 'open';
  let issue18Comments: SubjectSnapshot['conversationComments'] = [];
  let issue19Comments: SubjectSnapshot['conversationComments'] = [];

  const fakeApi = {
    fetchSubjectSnapshot: async (_repo: string, _kind: 'pr' | 'issue', number: number) => baseSnapshot({
      kind: 'issue',
      number,
      subjectKey: `issue:acme/demo#${number}`,
      url: `https://github.com/acme/demo/issues/${number}`,
      state: number === 18 ? issue18State : 'open',
      headSha: null,
      ciStatus: 'unknown',
      ciFingerprint: null,
      conversationComments: number === 18 ? issue18Comments : issue19Comments,
    }),
    getSelfLogin: async () => ({ login: 'mindfn', source: 'gh' as const }),
  } as unknown as GitHubApiClient;

  const tracker = new GitHubTracker({
    store,
    api: fakeApi,
    getDefaultIgnore: () => defaultGlobalIgnoreRules({}),
    delivery: {
      sendTopicMessage(input) {
        if (failDelivery) throw new Error('delivery failed');
        sent.push(input);
      },
      notifyPaused() {},
    },
  });

  let b18 = (await tracker.bind({ repo: 'acme/demo', kind: 'issue', number: 18, topicId: 'top_a', memberId: '@mem_a' })).binding;
  const b19 = (await tracker.bind({ repo: 'acme/demo', kind: 'issue', number: 19, topicId: 'top_a', memberId: '@mem_a' })).binding;

  // Queue one comment each for #18 and #19 under (top_a, @mem_a)
  issue18Comments = [{
    id: 301, subjectKey: 'issue:acme/demo#18', repo: 'acme/demo', kind: 'issue', number: 18,
    surface: 'conversation', author: 'alice', actorType: 'User', body: 'queued digest comment for #18',
    url: 'https://github.com/acme/demo/issues/18#issuecomment-301',
    path: null, line: null, diffHunk: null, inReplyToId: null, reviewId: null, reviewState: null,
    createdAt: 1000, updatedAt: 1000,
  }];
  issue19Comments = [{
    id: 401, subjectKey: 'issue:acme/demo#19', repo: 'acme/demo', kind: 'issue', number: 19,
    surface: 'conversation', author: 'bob', actorType: 'User', body: 'sibling digest comment for #19',
    url: 'https://github.com/acme/demo/issues/19#issuecomment-401',
    path: null, line: null, diffHunk: null, inReplyToId: null, reviewId: null, reviewState: null,
    createdAt: 1100, updatedAt: 1100,
  }];
  b18 = (await tracker.pollOne(b18)).binding!;
  await tracker.pollOne(b19);
  assert.equal(store.listPendingDigests().length, 2);
  assert.equal(sent.length, 0);

  // Reassign #18 to (top_b, @mem_b)
  b18 = (await tracker.bind({ repo: 'acme/demo', kind: 'issue', number: 18, topicId: 'top_b', memberId: '@mem_b' })).binding;

  // Close #18, fail delivery first -> binding and both pending digests must remain intact
  issue18State = 'closed';
  failDelivery = true;
  const failedRes = await tracker.pollOne(b18);
  assert.equal(failedRes.binding?.status, 'backing_off');
  assert.ok(store.getTracking('issue:acme/demo#18'));
  assert.equal(store.listPendingDigests().length, 2);
  assert.equal(sent.length, 0);

  // Retry succeeds -> (top_a, @mem_a) gets #18's old digest, (top_b, @mem_b) gets #18's terminal notice, #19 stays queued
  failDelivery = false;
  const retryRes = await tracker.pollOne(tracker.retry('issue:acme/demo#18'));
  assert.equal(retryRes.binding, null);
  assert.equal(retryRes.delivered, 1);
  assert.equal(store.getTracking('issue:acme/demo#18'), null);
  assert.equal(sent.length, 2);

  assert.equal(sent[0]!.topicId, 'top_a');
  assert.equal(sent[0]!.memberId, '@mem_a');
  assert.ok(sent[0]!.content.includes('聚合动态'));
  assert.ok(sent[0]!.content.includes('acme/demo#18'));
  assert.ok(!sent[0]!.content.includes('acme/demo#19'));
  assert.ok(sent[0]!.parts.some((p) => p.type === 'excerpt' && p.text.includes('queued digest comment for #18')));

  assert.equal(sent[1]!.topicId, 'top_b');
  assert.equal(sent[1]!.memberId, '@mem_b');
  assert.ok(sent[1]!.content.includes('已关闭'));
  assert.ok(!sent[1]!.parts.some((p) => p.type === 'excerpt' && p.text.includes('queued digest comment for #18')));

  // Only #19 remains in pending digests and flushes normally to (top_a, @mem_a)
  assert.deepEqual(store.listPendingDigests().map((d) => d.subjectKey), ['issue:acme/demo#19']);
  assert.deepEqual(tracker.flushDigests({ force: true }), { flushedGroups: 1, flushedEntries: 1 });
  assert.equal(sent.length, 3);
  assert.equal(sent[2]!.topicId, 'top_a');
  assert.equal(sent[2]!.memberId, '@mem_a');
  assert.ok(sent[2]!.content.includes('acme/demo#19'));
  assert.ok(!sent[2]!.content.includes('acme/demo#18'));

  store.close();
});

test('tracker: notifies non-empty COMMENTED PR reviews once, skips empty bodies, and honors self/mention ignore rules', async () => {
  const store = new GitHubStore(':memory:');
  const sent: TopicNotification[] = [];
  let reviews: SubjectSnapshot['reviews'] = [
    { id: 100, author: 'alice', actorType: 'User', state: 'COMMENTED', body: 'Existing review before bind', commitId: 'aaaa1111', url: 'https://github.com/acme/demo/pull/42#pullrequestreview-100', submittedAt: 1000 },
  ];
  const fakeApi = {
    fetchSubjectSnapshot: async () => baseSnapshot({ reviews }),
    getSelfLogin: async () => ({ login: 'mindfn', source: 'gh' as const }),
  } as unknown as GitHubApiClient;

  const tracker = new GitHubTracker({
    store,
    api: fakeApi,
    getDefaultIgnore: () => defaultGlobalIgnoreRules({}),
    delivery: { sendTopicMessage(input) { sent.push(input); }, notifyPaused() {} },
  });

  let binding = (await tracker.bind({ repo: 'acme/demo', kind: 'pr', number: 42, topicId: 'top_pr' })).binding;

  reviews = [
    ...reviews,
    { id: 101, author: 'alice', actorType: 'User', state: 'COMMENTED', body: '   ', commitId: 'aaaa1111', url: 'https://github.com/acme/demo/pull/42#pullrequestreview-101', submittedAt: 2000 },
    { id: 102, author: 'mindfn', actorType: 'User', state: 'COMMENTED', body: 'My own review comment', commitId: 'aaaa1111', url: 'https://github.com/acme/demo/pull/42#pullrequestreview-102', submittedAt: 2001 },
    { id: 103, author: 'bob', actorType: 'User', state: 'COMMENTED', body: 'Looks good overall, one minor note', commitId: 'aaaa1111', url: 'https://github.com/acme/demo/pull/42#pullrequestreview-103', submittedAt: 2002 },
  ];
  const r1 = await tracker.pollOne(binding);
  binding = r1.binding!;
  assert.equal(r1.delivered, 1);
  assert.equal(r1.ignored, 1);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.content, /bob 提交了审查评论/);
  assert.deepEqual(sent[0]!.parts, [{
    type: 'excerpt',
    title: 'bob 提交了审查评论',
    author: 'bob',
    text: 'Looks good overall, one minor note',
    url: 'https://github.com/acme/demo/pull/42#pullrequestreview-103',
  }]);

  // Polling again with the same reviews must not duplicate notifications.
  const r2 = await tracker.pollOne(binding);
  binding = r2.binding!;
  assert.equal(r2.delivered, 0);
  assert.equal(r2.ignored, 0);
  assert.equal(sent.length, 1);

  // Per-item onlyMentioned applies to COMMENTED reviews as well.
  binding = (await tracker.bind({
    repo: 'acme/demo', kind: 'pr', number: 42, topicId: 'top_pr', onlyMentioned: true, mentionAccounts: ['mindfn'],
  })).binding;
  reviews = [
    ...reviews,
    { id: 104, author: 'carol', actorType: 'User', state: 'COMMENTED', body: 'General remark without ping', commitId: 'aaaa1111', url: 'https://github.com/acme/demo/pull/42#pullrequestreview-104', submittedAt: 3000 },
    { id: 105, author: 'dave', actorType: 'User', state: 'COMMENTED', body: 'cc @mindfn please check this part', commitId: 'aaaa1111', url: 'https://github.com/acme/demo/pull/42#pullrequestreview-105', submittedAt: 3001 },
  ];
  const r3 = await tracker.pollOne(binding);
  assert.equal(r3.delivered, 1);
  assert.equal(r3.ignored, 1);
  assert.equal(sent.length, 2);
  assert.match(sent[1]!.content, /dave 提交了审查评论/);

  store.close();
});

test('tracker: delayed digest mode batches notifications until count OR time threshold to save tokens', async () => {
  const store = new GitHubStore(':memory:');
  store.upsertRepo({
    repo: 'acme/demo',
    issueRule: { enabled: true, topicMode: 'linked_topic', topicId: 'top_repo', notifyMode: 'digest', digestMinutes: 30, digestMaxItems: 2, mentionMode: 'all', autoReply: true },
  });
  const sent: TopicNotification[] = [];
  let comments: SubjectSnapshot['conversationComments'] = [];

  const fakeApi = {
    fetchSubjectSnapshot: async () => baseSnapshot({
      kind: 'issue', number: 7, subjectKey: 'issue:acme/demo#7',
      url: 'https://github.com/acme/demo/issues/7', headSha: null, ciStatus: 'unknown', ciFingerprint: null,
      conversationComments: comments,
    }),
    getSelfLogin: async () => ({ login: 'mindfn', source: 'gh' as const }),
  } as unknown as GitHubApiClient;

  const tracker = new GitHubTracker({
    store,
    api: fakeApi,
    getDefaultIgnore: () => defaultGlobalIgnoreRules({}),
    delivery: {
      sendTopicMessage(input) { sent.push(input); },
      notifyPaused() {},
    },
  });

  let { binding } = await tracker.bind({ repo: 'acme/demo', kind: 'issue', number: 7, topicId: 'top_repo', autoReply: true });

  // 1st comment -> queued in digest, NOT sent yet
  comments = [{
    id: 1, subjectKey: 'issue:acme/demo#7', repo: 'acme/demo', kind: 'issue', number: 7,
    surface: 'conversation', author: 'alice', actorType: 'User', body: 'first comment', url: 'https://github.com/acme/demo/issues/7#issuecomment-1',
    path: null, line: null, diffHunk: null, inReplyToId: null, reviewId: null, reviewState: null, createdAt: 1000, updatedAt: 1000,
  }];
  const r1 = await tracker.pollOne(binding);
  binding = r1.binding!;
  assert.equal(r1.delivered, 0);
  assert.equal(r1.queuedDigest, 1);
  assert.equal(tracker.flushDigests({ now: Date.now() }).flushedEntries, 0);
  assert.equal(sent.length, 0);

  // 2nd comment -> reaches digestMaxItems = 2 -> flushes 1 aggregated message!
  comments = [{
    id: 2, subjectKey: 'issue:acme/demo#7', repo: 'acme/demo', kind: 'issue', number: 7,
    surface: 'conversation', author: 'bob', actorType: 'User', body: 'second comment', url: 'https://github.com/acme/demo/issues/7#issuecomment-2',
    path: null, line: null, diffHunk: null, inReplyToId: null, reviewId: null, reviewState: null, createdAt: 2000, updatedAt: 2000,
  }];
  const r2 = await tracker.pollOne(binding);
  assert.equal(r2.queuedDigest, 1);
  const flushed = tracker.flushDigests({ now: Date.now() });
  assert.equal(flushed.flushedEntries, 2);
  assert.equal(sent.length, 1);
  assert.ok(sent[0]!.content.includes('聚合动态'));
  assert.ok(sent[0]!.content.includes('自动回复'));
  assert.deepEqual(sent[0]!.parts.map((part) => part.type === 'excerpt' && part.text), ['first comment', 'second comment']);
  assert.equal(store.listPendingDigests().length, 0);

  store.close();
});

test('tracker: per-item onlyMentioned override supersedes repo default and autoReply adds reply prompt', async () => {
  const store = new GitHubStore(':memory:');
  store.upsertRepo({
    repo: 'acme/demo',
    ignore: { onlyMentioned: false },
  });
  const sent: TopicNotification[] = [];
  let comments: SubjectSnapshot['conversationComments'] = [];
  const fakeApi = {
    fetchSubjectSnapshot: async () => baseSnapshot({
      kind: 'issue', number: 9, subjectKey: 'issue:acme/demo#9',
      url: 'https://github.com/acme/demo/issues/9', headSha: null, ciStatus: 'unknown', ciFingerprint: null,
      conversationComments: comments,
    }),
    getSelfLogin: async () => ({ login: 'mindfn', source: 'gh' as const }),
  } as unknown as GitHubApiClient;

  const tracker = new GitHubTracker({
    store,
    api: fakeApi,
    getDefaultIgnore: () => defaultGlobalIgnoreRules({}),
    delivery: { sendTopicMessage(input) { sent.push(input); }, notifyPaused() {} },
  });

  let { binding } = await tracker.bind({
    repo: 'acme/demo', kind: 'issue', number: 9, topicId: 'top_issue',
    onlyMentioned: true, mentionAccounts: ['mindfn'], autoReply: true,
  });

  // Comment without @mindfn -> ignored by per-item override, cursor still advances
  comments = [{
    id: 101, subjectKey: 'issue:acme/demo#9', repo: 'acme/demo', kind: 'issue', number: 9,
    surface: 'conversation', author: 'alice', actorType: 'User', body: 'chatter without mention', url: '',
    path: null, line: null, diffHunk: null, inReplyToId: null, reviewId: null, reviewState: null, createdAt: 1000, updatedAt: 1000,
  }];
  const r1 = await tracker.pollOne(binding);
  binding = r1.binding!;
  assert.equal(r1.delivered, 0);
  assert.equal(r1.ignored, 1);
  assert.equal(binding.baseline.conversationCommentCursor, 101);

  // Comment with @mindfn -> delivered with autoReply guidance
  comments = [{
    id: 102, subjectKey: 'issue:acme/demo#9', repo: 'acme/demo', kind: 'issue', number: 9,
    surface: 'conversation', author: 'bob', actorType: 'User', body: 'hey @mindfn thoughts?', url: '',
    path: null, line: null, diffHunk: null, inReplyToId: null, reviewId: null, reviewState: null, createdAt: 2000, updatedAt: 2000,
  }];
  const r2 = await tracker.pollOne(binding);
  assert.equal(r2.delivered, 1);
  assert.equal(sent.length, 1);
  assert.ok(sent[0]!.content.includes('自动回复'));
  store.close();
});

test('tracker: transient failures enter backing_off; permanent 404 pauses after 3 strikes and retry keeps cursor', async () => {
  const store = new GitHubStore(':memory:');
  let mode: 'ok' | 'transient' | 'permanent' = 'ok';
  let pausedCount = 0;

  const fakeApi = {
    fetchSubjectSnapshot: async () => {
      if (mode === 'transient') throw new GitHubApiError({ status: null, kind: 'transient', code: 'network_error', message: 'ETIMEDOUT' });
      if (mode === 'permanent') throw new GitHubApiError({ status: 404, kind: 'permanent', code: 'not_found', message: 'Not Found' });
      return baseSnapshot({
        conversationComments: [{
          id: 77, subjectKey: 'pr:acme/demo#42', repo: 'acme/demo', kind: 'pr', number: 42,
          surface: 'conversation', author: 'alice', actorType: 'User', body: 'baseline', url: '',
          path: null, line: null, diffHunk: null, inReplyToId: null, reviewId: null, reviewState: null, createdAt: 1000, updatedAt: 1000,
        }],
      });
    },
    getSelfLogin: async () => ({ login: 'mindfn', source: 'gh' as const }),
  } as unknown as GitHubApiClient;

  const tracker = new GitHubTracker({
    store,
    api: fakeApi,
    getDefaultIgnore: () => defaultGlobalIgnoreRules({}),
    delivery: {
      sendTopicMessage() {},
      notifyPaused() { pausedCount++; },
    },
  });

  let { binding } = await tracker.bind({ repo: 'acme/demo', kind: 'pr', number: 42, topicId: 'top_1' });
  mode = 'transient';
  for (let i = 0; i < 4; i++) {
    binding = (await tracker.pollOne(binding)).binding!;
    assert.equal(binding.status, 'backing_off');
  }
  assert.equal(pausedCount, 0);

  mode = 'permanent';
  binding = tracker.retry('pr:acme/demo#42');
  binding = (await tracker.pollOne(binding)).binding!;
  binding = (await tracker.pollOne(binding)).binding!;
  binding = (await tracker.pollOne(binding)).binding!;
  assert.equal(binding.status, 'paused');
  assert.equal(pausedCount, 1);

  const resumed = tracker.retry('pr:acme/demo#42');
  assert.equal(resumed.status, 'active');
  assert.equal(resumed.baseline.conversationCommentCursor, 77);
  store.close();
});

test('tracker: silently ignores self PR pushes under ignoreSelf while still notifying CI/conflict and collaborator pushes', async () => {
  const store = new GitHubStore(':memory:');
  const sent: TopicNotification[] = [];
  let snap = baseSnapshot({
    repo: 'acme/demo',
    subjectKey: 'pr:acme/demo#2',
    number: 2,
    author: 'octocat',
    headSha: '1111111000000000000000000000000000000001',
    headActor: 'octocat',
    ciStatus: 'unknown',
    ciFingerprint: null,
  });
  let restFallbackCalls = 0;
  let fallbackActor: string | null = 'octocat';

  const fakeApi = {
    fetchSubjectSnapshot: async () => snap,
    fetchCommitActor: async () => {
      restFallbackCalls++;
      return fallbackActor;
    },
    getSelfLogin: async () => ({ login: 'octocat', source: 'gh' as const }),
  } as unknown as GitHubApiClient;

  const tracker = new GitHubTracker({
    store,
    api: fakeApi,
    getDefaultIgnore: () => defaultGlobalIgnoreRules({ defaultIgnoreSelf: true }),
    delivery: {
      sendTopicMessage(input) { sent.push(input); },
      notifyPaused() {},
    },
  });

  let { binding } = await tracker.bind({ repo: 'acme/demo', kind: 'pr', number: 2, topicId: 'top_demo' });

  // 1. Self push (headActor resolved from GraphQL) -> silently advances headSha, no topic message.
  snap = baseSnapshot({
    ...snap,
    headSha: '2222222000000000000000000000000000000002',
    headActor: 'octocat',
    ciStatus: 'pending',
    ciFingerprint: '2222222000000000000000000000000000000002:pending:0',
  });
  const r1 = await tracker.pollOne(binding);
  binding = r1.binding!;
  assert.equal(r1.delivered, 0);
  assert.equal(r1.ignored, 1);
  assert.equal(sent.length, 0);
  assert.equal(restFallbackCalls, 0);
  assert.equal(binding.baseline.headSha, '2222222000000000000000000000000000000002');
  assert.equal(store.listEvents('pr:acme/demo#2').items[0]?.ignoredReason, 'self_echo');

  // 2. Subsequent CI failure + conflict on that self push MUST still notify!
  snap = baseSnapshot({
    ...snap,
    ciStatus: 'fail',
    ciBlockers: 1,
    ciFingerprint: '2222222000000000000000000000000000000002:fail:1',
    mergeableState: 'CONFLICTING',
  });
  const r2 = await tracker.pollOne(binding);
  binding = r2.binding!;
  assert.equal(r2.delivered, 2);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.content, /CI 检查失败/);
  assert.match(sent[0]!.content, /合并冲突/);

  // 3. Collaborator pushes to octocat's own PR -> MUST notify!
  snap = baseSnapshot({
    ...snap,
    headSha: 'bbbb222200000000000000000000000000000002',
    headActor: 'bob',
    ciStatus: 'pass',
    ciBlockers: 0,
    ciFingerprint: 'bbbb222200000000000000000000000000000002:pass:0',
    mergeableState: 'CLEAN',
  });
  const r3 = await tracker.pollOne(binding);
  binding = r3.binding!;
  assert.equal(r3.delivered, 2); // head_changed + ci_terminal
  assert.equal(sent.length, 2);
  assert.match(sent[1]!.content, /推送新提交 HEAD 2222222 → bbbb222/);

  // 4. GraphQL missed headActor (undefined) -> falls back once to fetchCommitActor and suppresses self push.
  snap = baseSnapshot({
    ...snap,
    headSha: 'cccc333300000000000000000000000000000003',
    headActor: undefined,
  });
  fallbackActor = 'octocat';
  const r4 = await tracker.pollOne(binding);
  binding = r4.binding!;
  assert.equal(restFallbackCalls, 1);
  assert.equal(r4.delivered, 0);
  assert.equal(r4.ignored, 1);
  assert.equal(sent.length, 2);
  assert.equal(binding.baseline.headSha, 'cccc333300000000000000000000000000000003');

  // 5. Explicitly disabling ignoreSelf on the repo allows self push notifications.
  store.upsertRepo({ repo: 'acme/demo', ignore: { ignoreSelf: false } });
  snap = baseSnapshot({
    ...snap,
    headSha: 'dddd444400000000000000000000000000000004',
    headActor: 'octocat',
    ciStatus: 'unknown',
    ciFingerprint: null,
  });
  const r5 = await tracker.pollOne(binding);
  assert.equal(r5.delivered, 1);
  assert.equal(sent.length, 3);
  assert.match(sent[2]!.content, /推送新提交 HEAD cccc333 → dddd444/);

  store.close();
});

test('tracker: concurrent unbind, rebind, reassignment, and ignoreSelf changes during fetchCommitActor wait are preserved', async () => {
  const store = new GitHubStore(':memory:');
  const sent: TopicNotification[] = [];
  let snap = baseSnapshot({
    repo: 'acme/demo',
    subjectKey: 'pr:acme/demo#99',
    number: 99,
    author: 'octocat',
    headSha: '1111000000000000000000000000000000000001',
    headActor: undefined,
    ciStatus: 'unknown',
    ciFingerprint: null,
  });

  let releaseCommit: ((actor: string | null) => void) | null = null;
  let commitStarted: (() => void) | null = null;
  const fakeApi = {
    fetchSubjectSnapshot: async () => snap,
    fetchCommitActor: async () => new Promise<string | null>((resolve) => {
      releaseCommit = resolve;
      commitStarted?.();
    }),
    getSelfLogin: async () => ({ login: 'octocat', source: 'gh' as const }),
  } as unknown as GitHubApiClient;

  const tracker = new GitHubTracker({
    store,
    api: fakeApi,
    getDefaultIgnore: () => defaultGlobalIgnoreRules({ defaultIgnoreSelf: true }),
    delivery: {
      sendTopicMessage(input) { sent.push(input); },
      notifyPaused() {},
    },
  });

  // Case 1: Unbind + rebind to top_b while fetchCommitActor is suspended on a stale closed snapshot.
  const oldBinding = (await tracker.bind({ repo: 'acme/demo', kind: 'pr', number: 99, topicId: 'top_a' })).binding;
  snap = baseSnapshot({
    ...snap,
    state: 'closed',
    headSha: '2222000000000000000000000000000000000002',
    headActor: undefined,
  });
  let startedPromise = new Promise<void>((resolve) => { commitStarted = resolve; });
  const stalePoll = tracker.pollOne(oldBinding);
  await startedPromise;

  tracker.unbind('pr:acme/demo#99');
  const freshOpenSnap = baseSnapshot({
    ...snap,
    state: 'open',
    headSha: '3333000000000000000000000000000000000003',
    headActor: 'bob',
  });
  const newBinding = (await tracker.bind({
    repo: 'acme/demo', kind: 'pr', number: 99, topicId: 'top_b', snapshot: freshOpenSnap,
  })).binding;

  releaseCommit!('bob');
  await stalePoll;
  assert.equal(store.getTracking('pr:acme/demo#99')?.topicId, 'top_b');
  assert.equal(store.getTracking('pr:acme/demo#99')?.createdAt, newBinding.createdAt);
  assert.equal(store.getItem('pr:acme/demo#99')?.state, 'open');
  assert.equal(sent.length, 0);

  // Case 2: Same-binding reassignment (top_b -> top_c) AND repo ignoreSelf=false while fetchCommitActor is suspended.
  snap = baseSnapshot({
    ...freshOpenSnap,
    headSha: '4444000000000000000000000000000000000004',
    headActor: undefined,
  });
  startedPromise = new Promise<void>((resolve) => { commitStarted = resolve; });
  const activePoll = tracker.pollOne(newBinding);
  await startedPromise;

  await tracker.bind({ repo: 'acme/demo', kind: 'pr', number: 99, topicId: 'top_c', memberId: '@mem_c' });
  store.upsertRepo({ repo: 'acme/demo', ignore: { ignoreSelf: false } });

  releaseCommit!('octocat');
  const res = await activePoll;
  assert.equal(res.delivered, 1);
  assert.equal(store.getTracking('pr:acme/demo#99')?.topicId, 'top_c');
  assert.equal(store.getTracking('pr:acme/demo#99')?.memberId, '@mem_c');
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.topicId, 'top_c');
  assert.equal(sent[0]!.memberId, '@mem_c');

  store.close();
});

test('board: repo auto-track skips items that closed/merged before snapshot preparation', async () => {
  const store = new GitHubStore(':memory:');
  let syncCount = 0;
  let newItemNotified = 0;
  const fakeApi = {
    getSelfLogin: async () => ({ login: 'mindfn', source: 'gh' as const }),
    fetchRepoBoardItems: async () => {
      syncCount++;
      if (syncCount === 1) return { items: [], notModified: false };
      return {
        items: [{
          repo: 'acme/demo',
          kind: 'pr' as const,
          number: 77,
          subjectKey: 'pr:acme/demo#77',
          title: 'Fast-merged PR',
          body: '',
          url: 'https://github.com/acme/demo/pull/77',
          author: 'alice',
          state: 'open' as const,
          draft: false,
          labels: [],
          commentCount: 0,
          createdAt: 1000,
          updatedAt: 2000,
        }],
        notModified: false,
      };
    },
    fetchSubjectSnapshot: async () => baseSnapshot({
      kind: 'pr',
      number: 77,
      subjectKey: 'pr:acme/demo#77',
      url: 'https://github.com/acme/demo/pull/77',
      state: 'merged',
    }),
  } as unknown as GitHubApiClient;

  const tracker = new GitHubTracker({
    store,
    api: fakeApi,
    getDefaultIgnore: () => defaultGlobalIgnoreRules({}),
    delivery: { sendTopicMessage() {}, notifyPaused() {} },
  });
  const board = new GitHubBoardService({
    store,
    api: fakeApi,
    tracker,
    callbacks: {
      fallbackTopicId: () => 'top_hub',
      createTopicForItem: () => 'top_created',
      sendNewItemNotification: () => { newItemNotified++; },
    },
  });

  store.upsertRepo({
    repo: 'acme/demo',
    prRule: { enabled: true, topicMode: 'linked_topic', topicId: 'top_pr', mentionMode: 'all' },
  });
  await board.syncRepo('acme/demo'); // baseline
  const second = await board.syncRepo('acme/demo');
  assert.equal(second.autoTracked, 0);
  assert.equal(newItemNotified, 0);
  assert.equal(store.getTracking('pr:acme/demo#77'), null);
  assert.equal(store.getItem('pr:acme/demo#77')?.state, 'merged');
  store.close();
});

test('model: mentionsAnyAccount, sanitizeExternalText, and 64KB byte budget', () => {
  assert.equal(mentionsAnyAccount('cc @mindfn please review', ['mindfn']), true);
  assert.equal(mentionsAnyAccount('email test@mindfn.com should not match', ['mindfn']), false);
  assert.equal(mentionsAnyAccount('ping @teammate', ['mindfn', 'teammate']), true);
  assert.equal(sanitizeExternalText('\u001b[1mHello\u001b[0m\u202e World\u200b'), 'Hello World');
  const rows = Array.from({ length: 40 }, (_, i) => ({ id: i + 1, body: 'a'.repeat(3000) }));
  const fit = fitByteBudget(rows, (r) => String(r.id), 64 * 1024);
  assert.equal(fit.budgetHit, true);
  assert.ok(fit.items.length < rows.length);
});
