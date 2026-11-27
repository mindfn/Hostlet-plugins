import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultGlobalIgnoreRules } from '../src/ignore.ts';
import { fitByteBudget, sanitizeExternalText } from '../src/model.ts';
import { GitHubApiClient, GitHubApiError, type SubjectSnapshot } from '../src/github-api.ts';
import { GitHubStore } from '../src/store.ts';
import { GitHubTracker } from '../src/tracker.ts';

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
    observedAt: now,
    ...overrides,
  };
}

test('tracker: independent conversation/inline cursors, inline excerpt sanitization, review transitions, and ignore cursor advancement', async () => {
  const store = new GitHubStore(':memory:');
  const deliveredNotifications: Array<{ message: string; count: number }> = [];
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
    getGlobalIgnore: () => defaultGlobalIgnoreRules({ ignoreAuthors: 'noisy-bot', ignoreBots: true }),
    getPollIntervalSec: () => 60,
    delivery: {
      notify({ message, events }) {
        deliveredNotifications.push({ message, count: events.length });
      },
      notifyPaused() {},
    },
  });

  // 1. Register establishes baseline without notifying
  const { subscription } = await tracker.register({
    repo: 'acme/demo',
    kind: 'pr',
    number: 42,
    topicId: 'top_test',
    memberId: '@agy',
  });
  assert.equal(deliveredNotifications.length, 0);
  assert.equal(subscription.baseline.conversationCommentCursor, 500);
  assert.equal(subscription.baseline.inlineCommentCursor, 10);

  // 2. Next poll: new inline comment (id=11 < conversation cursor 500!), PENDING->CHANGES_REQUESTED review,
  //    plus an ignored bot comment (id=501) whose cursor MUST still advance!
  current = baseSnapshot({
    conversationComments: [
      {
        id: 501, subjectKey: 'pr:acme/demo#42', repo: 'acme/demo', kind: 'pr', number: 42,
        surface: 'conversation', author: 'noisy-bot', actorType: 'User', body: 'spam message', url: 'https://github.com/acme/demo/pull/42#issuecomment-501',
        path: null, line: null, diffHunk: null, inReplyToId: null, reviewId: null, reviewState: null, createdAt: 2000, updatedAt: 2000,
      },
    ],
    inlineComments: [
      {
        id: 11, subjectKey: 'pr:acme/demo#42', repo: 'acme/demo', kind: 'pr', number: 42,
        surface: 'inline', author: 'reviewer', actorType: 'User',
        body: '\u001b[31mFix\u001b[0m \u202enull check\n' + 'x'.repeat(600),
        url: 'https://github.com/acme/demo/pull/42#discussion_r11',
        path: 'src/pagination.ts', line: 88, diffHunk: null, inReplyToId: null, reviewId: 90, reviewState: null, createdAt: 2100, updatedAt: 2100,
      },
    ],
    reviews: [
      { id: 90, author: 'reviewer', actorType: 'User', state: 'CHANGES_REQUESTED', body: 'Please fix null check', commitId: 'aaaa1111', url: 'https://github.com/acme/demo/pull/42#pullrequestreview-90', submittedAt: 2100 },
      // Pure COMMENTED review shell must NOT double wake
      { id: 91, author: 'reviewer', actorType: 'User', state: 'COMMENTED', body: '', commitId: 'aaaa1111', url: '', submittedAt: 2101 },
    ],
  });

  const pollRes = await tracker.pollOne(subscription);
  assert.equal(pollRes.delivered, 2); // review_decision + inline_comment aggregated into 1 notification
  assert.equal(pollRes.ignored, 1); // noisy-bot ignored
  assert.equal(deliveredNotifications.length, 1);
  assert.ok(deliveredNotifications[0]!.message.includes('src/pagination.ts:88'));
  assert.ok(deliveredNotifications[0]!.message.includes('外部引文'));
  assert.ok(deliveredNotifications[0]!.message.includes('github_item_comments')); // truncated hint
  assert.ok(!deliveredNotifications[0]!.message.includes('\u001b'));
  assert.ok(!deliveredNotifications[0]!.message.includes('\u202e'));

  // Ignored comment STILL advanced conversation cursor!
  assert.equal(pollRes.subscription.baseline.conversationCommentCursor, 501);
  assert.equal(pollRes.subscription.baseline.inlineCommentCursor, 11);

  // 3. Review dismissed + PR merged -> notifies & auto-completes subscription
  current = baseSnapshot({
    state: 'merged',
    reviews: [
      { id: 90, author: 'reviewer', actorType: 'User', state: 'DISMISSED', body: '', commitId: 'aaaa1111', url: '', submittedAt: 3000 },
    ],
  });
  const termRes = await tracker.pollOne(pollRes.subscription);
  assert.equal(termRes.subscription.status, 'completed');
  assert.equal(deliveredNotifications.length, 2);
  assert.ok(deliveredNotifications[1]!.message.includes('已合并'));

  store.close();
});

test('tracker: transient network failures enter backing_off without pausing; permanent 404 pauses after 3 failures and retry preserves cursor', async () => {
  const store = new GitHubStore(':memory:');
  let mode: 'ok' | 'transient' | 'permanent' = 'ok';
  let pausedCount = 0;

  const fakeApi = {
    fetchSubjectSnapshot: async () => {
      if (mode === 'transient') {
        throw new GitHubApiError({ status: null, kind: 'transient', code: 'network_error', message: 'ETIMEDOUT' });
      }
      if (mode === 'permanent') {
        throw new GitHubApiError({ status: 404, kind: 'permanent', code: 'not_found', message: 'Not Found' });
      }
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
    getGlobalIgnore: () => defaultGlobalIgnoreRules({}),
    getPollIntervalSec: () => 60,
    delivery: {
      notify() {},
      notifyPaused() { pausedCount++; },
    },
  });

  let { subscription } = await tracker.register({ repo: 'acme/demo', kind: 'pr', number: 42, topicId: 'top_1' });
  mode = 'transient';
  for (let i = 0; i < 5; i++) {
    subscription = (await tracker.pollOne(subscription)).subscription;
    assert.equal(subscription.status, 'backing_off');
  }
  assert.equal(pausedCount, 0);
  assert.equal(subscription.baseline.conversationCommentCursor, 77);

  // Now permanent 404 pauses on 3rd strike
  mode = 'permanent';
  subscription = tracker.retry(subscription.id);
  subscription = (await tracker.pollOne(subscription)).subscription;
  assert.equal(subscription.status, 'active');
  subscription = (await tracker.pollOne(subscription)).subscription;
  assert.equal(subscription.status, 'active');
  subscription = (await tracker.pollOne(subscription)).subscription;
  assert.equal(subscription.status, 'paused');
  assert.equal(pausedCount, 1);

  // Retry preserves cursor 77
  const resumed = tracker.retry(subscription.id);
  assert.equal(resumed.status, 'active');
  assert.equal(resumed.baseline.conversationCommentCursor, 77);
  assert.equal(resumed.consecutiveFailures, 0);

  store.close();
});

test('model: sanitizeExternalText and 64KB byte budget pagination', () => {
  assert.equal(sanitizeExternalText('\u001b[1mHello\u001b[0m\u202e World\u200b'), 'Hello World');
  const rows = Array.from({ length: 40 }, (_, i) => ({ id: i + 1, body: 'a'.repeat(3000) }));
  const fit = fitByteBudget(rows, (r) => String(r.id), 64 * 1024);
  assert.equal(fit.budgetHit, true);
  assert.ok(fit.items.length < rows.length);
  assert.ok(fit.items.length >= 15);
  assert.equal(fit.nextCursor, String(fit.items.at(-1)!.id));
});
