import test from 'node:test';
import assert from 'node:assert/strict';
import { GitHubApiClient, GitHubApiError, resolveCommitActor } from '../src/github-api.ts';
import { GitHubStore } from '../src/store.ts';

function jsonResponse(body: unknown, opts: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(body === null ? null : JSON.stringify(body), {
    status: opts.status ?? 200,
    headers: { 'content-type': 'application/json', ...(opts.headers ?? {}) },
  });
}

test('github-api: createIssue publishes once and returns an initial snapshot from the response', async () => {
  const body = { title: 'Fixture issue', body: 'Steps\n\n1. Open **the board**' };
  let posts = 0;
  const api = new GitHubApiClient({
    getConfigToken: () => 'test-token',
    fetchImpl: async (input, init) => {
      posts++;
      assert.equal(String(input), 'https://api.github.com/repos/acme/demo/issues');
      assert.equal(init?.method, 'POST');
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer test-token');
      assert.deepEqual(JSON.parse(String(init?.body)), body);
      return jsonResponse({
        ...body, number: 73, user: { login: 'reporter' }, state: 'open',
        html_url: 'https://github.com/acme/demo/issues/73', closed_at: null,
      }, { status: 201 });
    },
  });

  const issue = await api.createIssue('acme/demo', body);
  assert.equal(posts, 1);
  assert.equal(issue.subjectKey, 'issue:acme/demo#73');
  assert.equal(issue.author, 'reporter');
  assert.equal(issue.url, 'https://github.com/acme/demo/issues/73');
  assert.equal(issue.state, 'open');
  assert.equal(issue.closedAt, null);
  assert.deepEqual(issue.conversationComments, []);
});

test('github-api: a failed issue creation is not retried on network error', async () => {
  let attempts = 0;
  const api = new GitHubApiClient({
    getConfigToken: () => 'test-token',
    fetchImpl: async () => {
      attempts++;
      throw new Error('connection dropped');
    },
  });
  await assert.rejects(() => api.createIssue('acme/demo', { title: 'Fixture issue' }), /connection dropped.*确认 Issue 是否已创建/);
  assert.equal(attempts, 1);
});

test('github-api: tailOnly baseline jumps straight to rel="last" page on huge comment threads', async () => {
  const urls: string[] = [];
  const api = new GitHubApiClient({
    getConfigToken: () => 'ghp_testtoken1234567890',
    fetchImpl: async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith('&page=1')) {
        return jsonResponse(
          [{ id: 1, user: { login: 'old' }, body: 'first', created_at: '2026-01-01T00:00:00Z' }],
          { headers: { link: '<https://api.github.com/repos/a/b/issues/1/comments?per_page=100&page=25>; rel="last"' } },
        );
      }
      if (url.endsWith('&page=25')) {
        return jsonResponse([
          { id: 2499, user: { login: 'alice' }, body: 'recent', created_at: '2026-11-27T01:00:00Z' },
          { id: 2500, user: { login: 'bob' }, body: 'latest', created_at: '2026-11-27T02:00:00Z' },
        ]);
      }
      throw new Error(`unexpected url: ${url}`);
    },
  });

  const res = await api.fetchCommentsBounded('/repos/a/b/issues/1/comments', 'a/b', 'pr', 1, 'conversation', { tailOnly: true });
  assert.equal(res.pagesFetched, 2);
  assert.equal(urls.length, 2);
  assert.equal(res.comments.at(-1)?.id, 2500);
});

test('github-api: incremental comments enforce since=(created_at-1s), id>sinceId, and maxPages cap', async () => {
  const urls: string[] = [];
  const api = new GitHubApiClient({
    getConfigToken: () => 'ghp_testtoken1234567890',
    fetchImpl: async (input) => {
      const url = String(input);
      urls.push(url);
      const page = Number(/page=(\d+)/.exec(url)?.[1] ?? 1);
      const rows = Array.from({ length: 100 }, (_, i) => ({
        id: (page - 1) * 100 + i + 100,
        user: { login: 'alice' },
        body: `msg-${page}-${i}`,
        created_at: '2026-11-27T02:00:00Z',
      }));
      return jsonResponse(rows);
    },
  });

  const res = await api.fetchCommentsBounded('/repos/a/b/pulls/9/comments', 'a/b', 'pr', 9, 'inline', {
    sinceId: 150,
    sinceIso: '2026-11-27T02:00:05.000Z',
    maxPages: 2,
  });
  assert.equal(res.pagesFetched, 2);
  assert.equal(res.reachedEnd, false);
  assert.ok(urls[0]!.includes('since=2026-11-27T02%3A00%3A04.000Z'));
  assert.ok(res.comments.every((c) => c.id > 150));
});

test('github-api: a closed Issue pulls the latest comments within the pagination limit', async () => {
  const pages: number[] = [];
  const api = new GitHubApiClient({
    getConfigToken: () => 'test-token',
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      if (!url.pathname.endsWith('/comments')) {
        return jsonResponse({ number: 11, state: 'closed', closed_at: '2026-12-06T11:00:00Z' });
      }
      const page = Number(url.searchParams.get('page'));
      pages.push(page);
      const count = page === 10 ? 1 : 100;
      const rows = Array.from({ length: count }, (_, index) => ({
        id: (page - 1) * 100 + index + 1,
        body: page === 10 ? 'Final repair note' : 'Earlier reply',
        created_at: '2026-12-06T11:01:00Z',
      }));
      return jsonResponse(rows, { headers: { link: '<https://api.github.com/repos/acme/demo/issues/11/comments?per_page=100&page=10>; rel="last"' } });
    },
  });

  const snapshot = await api.fetchSubjectSnapshot('acme/demo', 'issue', 11, { conversationCursor: 1 });
  assert.deepEqual(pages, [1, 7, 8, 9, 10]);
  assert.equal(snapshot.conversationComments.at(-1)?.body, 'Final repair note');
  assert.equal(snapshot.closedAt, Date.parse('2026-12-06T11:00:00Z'));

  // Continuing to follow an already-closed Issue keeps sequential incremental pagination instead of skipping pages.
  pages.length = 0;
  const followSnapshot = await api.fetchSubjectSnapshot('acme/demo', 'issue', 11, {
    conversationCursor: 1,
    includeLatestOnClose: false,
  });
  assert.deepEqual(pages, [1, 2, 3, 4, 5]);
  assert.equal(followSnapshot.conversationComments[0]?.id, 2);
});

test('github-api: the repo list includes PR state, draft, author and discussion count and honors 304', async () => {
  const store = new GitHubStore(':memory:');
  let call = 0;
  let sawIfNoneMatch: string | null = null;
  const api = new GitHubApiClient({
    store,
    getConfigToken: () => 'ghp_testtoken1234567890',
    fetchImpl: async (input, init) => {
      assert.match(String(input), /\/issues\?state=all/);
      call++;
      const headers = new Headers(init?.headers);
      if (headers.get('if-none-match')) sawIfNoneMatch = headers.get('if-none-match');
      if (call === 1) {
        return jsonResponse([
          { number: 1, state: 'closed', pull_request: { merged_at: '2026-11-27T00:01:02Z' }, comments: 4, user: { login: 'alice' } },
          { number: 2, state: 'open', pull_request: { merged_at: null }, draft: true, comments: 3, user: { login: 'bob' } },
          { number: 3, state: 'closed', comments: 1, user: { login: 'carol' } },
        ], { headers: { etag: 'W/"abc123"' } });
      }
      return new Response(null, { status: 304 });
    },
  });

  const first = await api.fetchRepoBoardItems('a/b', { maxPages: 1 });
  assert.equal(first.notModified, false);
  assert.deepEqual(first.items.map(({ kind, state, draft, author, commentCount }) => [kind, state, draft, author, commentCount]), [
    ['pr', 'merged', false, 'alice', 4],
    ['pr', 'open', true, 'bob', 3],
    ['issue', 'closed', false, 'carol', 1],
  ]);
  const second = await api.fetchRepoBoardItems('a/b', { maxPages: 1 });
  assert.equal(second.notModified, true);
  assert.equal(sawIfNoneMatch, 'W/"abc123"');
  assert.equal(call, 2);
  store.close();
});

test('github-api: classifies 401/403/404 permanent vs 403-ratelimit/429/503 transient errors', async () => {
  const make = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new GitHubApiClient({
      getConfigToken: () => 'ghp_testtoken1234567890',
      fetchImpl: async () => jsonResponse(body, { status, headers }),
    });

  await assert.rejects(
    () => make(401, { message: 'Bad credentials' }).getJson('/user'),
    (e: unknown) => e instanceof GitHubApiError && e.kind === 'permanent' && e.code === 'unauthorized',
  );
  await assert.rejects(
    () => make(404, { message: 'Not Found' }).getJson('/repos/a/b'),
    (e: unknown) => e instanceof GitHubApiError && e.kind === 'permanent' && e.code === 'not_found',
  );
  await assert.rejects(
    () => make(403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0' }).getJson('/repos/a/b'),
    (e: unknown) => e instanceof GitHubApiError && e.kind === 'transient' && e.code === 'rate_limited',
  );
  await assert.rejects(
    () => make(503, { message: 'Service Unavailable' }).getJson('/repos/a/b'),
    (e: unknown) => e instanceof GitHubApiError && e.kind === 'transient' && e.code === 'server_error',
  );
});

test('github-api: createPullRequest posts to /pulls and maps PR snapshot with retry guidance on 5xx', async () => {
  let seenUrl = '';
  let seenMethod = '';
  let seenBody: Record<string, unknown> | null = null;
  const api = new GitHubApiClient({
    getConfigToken: () => 'ghp_testtoken1234567890',
    fetchImpl: async (input, init) => {
      seenUrl = String(input);
      seenMethod = init?.method ?? 'GET';
      seenBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return jsonResponse({
        number: 77,
        title: 'Add pr_create',
        body: 'Implements github.pr_create',
        html_url: 'https://github.com/acme/demo/pull/77',
        state: 'open',
        draft: true,
        user: { login: 'mindfn' },
        head: { sha: 'deadbeef1234' },
        comments: 0,
        review_comments: 0,
        created_at: '2026-12-08T10:00:00Z',
        updated_at: '2026-12-08T10:00:00Z',
      });
    },
  });

  const snap = await api.createPullRequest('acme/demo', {
    title: 'Add pr_create',
    head: 'feat/pr-create',
    base: 'main',
    body: 'Implements github.pr_create',
    draft: true,
  });
  assert.equal(seenMethod, 'POST');
  assert.match(seenUrl, /\/repos\/acme\/demo\/pulls$/);
  assert.deepEqual(seenBody, {
    title: 'Add pr_create',
    head: 'feat/pr-create',
    base: 'main',
    body: 'Implements github.pr_create',
    draft: true,
  });
  assert.equal(snap.subjectKey, 'pr:acme/demo#77');
  assert.equal(snap.kind, 'pr');
  assert.equal(snap.draft, true);
  assert.equal(snap.headSha, 'deadbeef1234');
  assert.equal(snap.url, 'https://github.com/acme/demo/pull/77');

  const flaky = new GitHubApiClient({
    getConfigToken: () => 'ghp_testtoken1234567890',
    fetchImpl: async () => jsonResponse({ message: 'Bad Gateway' }, { status: 502 }),
  });
  await assert.rejects(
    () => flaky.createPullRequest('acme/demo', { title: 'x', head: 'feat/x', base: 'main' }),
    /请先在目标仓库确认 PR 是否已创建/,
  );
});

test('github-api: resolveCommitActor, GraphQL headCommit extraction, and REST fetchCommitActor fallback', async () => {
  assert.equal(resolveCommitActor('octocat', 'octocat'), 'octocat');
  assert.equal(resolveCommitActor('octocat', 'web-flow'), 'octocat');
  assert.equal(resolveCommitActor('alice', 'octocat'), 'octocat');
  assert.equal(resolveCommitActor('octocat', 'bob'), 'bob');
  assert.equal(resolveCommitActor(null, null), null);

  let commitRestCalls = 0;
  const api = new GitHubApiClient({
    getConfigToken: () => 'ghp_testtoken1234567890',
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.endsWith('/graphql')) {
        return jsonResponse({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: { nodes: [] },
                commits: {
                  nodes: [{
                    commit: {
                      oid: '22223333444455556666777788889999aaaabbbb',
                      author: { user: { login: 'octocat' } },
                      committer: { user: { login: 'web-flow' } },
                    },
                  }],
                },
              },
            },
          },
        });
      }
      if (url.includes('/commits/')) {
        commitRestCalls++;
        if (url.includes('deadbeef')) {
          return jsonResponse({ author: { login: 'alice' }, committer: { login: 'octocat' } });
        }
        return jsonResponse({ message: 'Not Found' }, { status: 404 });
      }
      return jsonResponse({});
    },
  });

  const threadsRes = await api.fetchPrReviewThreads('acme/demo', 2);
  assert.deepEqual(threadsRes.headCommit, {
    oid: '22223333444455556666777788889999aaaabbbb',
    actor: 'octocat',
  });
  assert.equal(await api.fetchCommitActor('acme/demo', 'deadbeef'), 'octocat');
  assert.equal(await api.fetchCommitActor('acme/demo', 'missing000'), null);
  assert.equal(commitRestCalls, 2);
});
