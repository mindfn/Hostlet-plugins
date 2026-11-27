import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Ctx, Home, Op, Topic } from 'hostlet/sdk';
import githubPlugin from '../index.ts';
import type { GitHubApiClient, RepoItemSummary, SubjectSnapshot } from '../src/github-api.ts';

test('plugin end-to-end: repo sync, board grouping, paginated comments, explicit a2a targets, and subtopic discussion', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hostlet-gh-test-'));
  try {
    const topicsMap = new Map<string, Topic>();
    let seq = 1;
    const ops = new Map<string, Op>();
    const sentMessages: Array<{ topicId: string; targets?: string[]; content: string }> = [];
    const linkedWorks: Array<{ topicId: string; url: string }> = [];
    const disposers: Array<() => void> = [];

    const makeTopic = (input: { title: string; parentId?: string; defaultMember?: string }): Topic => {
      const id = `top_${seq++}`;
      const topic: Topic = {
        id,
        title: input.title,
        parentId: input.parentId ?? null,
        tags: [],
        refs: [],
        pinned: false,
        caps: {},
        view: null,
        dir: join(dir, id),
        createdAt: Date.now(),
        lastActiveAt: Date.now(),
        archivedAt: null,
        deletedAt: null,
      };
      topicsMap.set(id, topic);
      return topic;
    };

    const repoItems: RepoItemSummary[] = [
      {
        repo: 'acme/demo', kind: 'pr', number: 12, subjectKey: 'pr:acme/demo#12',
        title: 'Add streaming parser', body: 'PR body', url: 'https://github.com/acme/demo/pull/12',
        author: 'alice', state: 'open', draft: false, labels: ['enhancement'], headSha: '11112222',
        commentCount: 3, createdAt: 1000, updatedAt: 5000,
      },
      {
        repo: 'acme/demo', kind: 'issue', number: 7, subjectKey: 'issue:acme/demo#7',
        title: 'Crash on huge PR comments', body: 'Issue body', url: 'https://github.com/acme/demo/issues/7',
        author: 'bob', state: 'open', draft: false, labels: ['bug'], headSha: null,
        commentCount: 0, createdAt: 1000, updatedAt: 4000,
      },
    ];

    let pollCount = 0;
    const fakeApi = {
      getSelfLogin: async () => ({ login: 'mindfn', source: 'gh' as const }),
      fetchRepoBoardItems: async () => ({ items: repoItems, notModified: false }),
      fetchSubjectSnapshot: async (repo: string, kind: 'pr' | 'issue', number: number): Promise<SubjectSnapshot> => {
        pollCount++;
        const now = Date.now();
        const comments = Array.from({ length: pollCount === 1 ? 25 : 26 }, (_, i) => ({
          id: i + 1,
          subjectKey: `${kind}:${repo.toLowerCase()}#${number}`,
          repo,
          kind,
          number,
          surface: 'conversation' as const,
          author: i === 25 ? 'bob' : 'alice',
          actorType: 'User',
          body: i === 25 ? '@all please check this update' : `comment #${i + 1}`,
          url: `https://github.com/${repo}/issues/${number}#issuecomment-${i + 1}`,
          path: null,
          line: null,
          diffHunk: null,
          inReplyToId: null,
          reviewId: null,
          reviewState: null,
          createdAt: 1000 + i * 100,
          updatedAt: 1000 + i * 100,
        }));
        return {
          repo, kind, number,
          subjectKey: `${kind}:${repo.toLowerCase()}#${number}`,
          title: number === 12 ? 'Add streaming parser' : 'Crash on huge PR comments',
          body: 'Detailed body',
          url: `https://github.com/${repo}/${kind === 'pr' ? 'pull' : 'issues'}/${number}`,
          author: 'alice',
          state: 'open',
          draft: false,
          labels: [],
          headSha: kind === 'pr' ? '11112222' : null,
          mergeableState: kind === 'pr' ? 'DIRTY' : null,
          ciStatus: kind === 'pr' ? 'fail' : 'unknown',
          ciBlockers: kind === 'pr' ? 2 : 0,
          ciFingerprint: kind === 'pr' ? '11112222:fail:2' : null,
          reviewDecision: null,
          reviews: [],
          reviewThreads: {},
          unresolvedThreads: kind === 'pr' ? 1 : 0,
          conversationComments: comments,
          inlineComments: [],
          commentCount: comments.length,
          createdAt: 1000,
          updatedAt: now,
          observedAt: now,
        };
      },
    } as unknown as GitHubApiClient;

    const services: Record<string, unknown> = {
      entry: {
        group: () => () => {},
        op: (def: Op) => {
          ops.set(def.name, def);
          return () => { ops.delete(def.name); };
        },
      },
      topics: {
        get: (id: string) => topicsMap.get(id),
        create: (input: { title: string; parentId?: string; defaultMember?: string }) => makeTopic(input),
        update: (id: string, patch: Partial<Topic>) => {
          const cur = topicsMap.get(id)!;
          topicsMap.set(id, { ...cur, ...patch });
        },
      },
      members: {
        people: () => [{ id: '@lang', name: 'lang', handle: 'lang', kind: 'person', adapter: '', options: {}, enabled: true }],
        owner: () => ({ name: 'lang', handle: 'lang' }),
        get: (id: string) => (id === '@agy' ? { id: '@agy', name: 'Pollux', handle: 'agy', kind: 'agent', adapter: 'agy', options: {}, enabled: true } : undefined),
      },
      a2a: {
        worksIn: () => true,
        send: (msg: { topicId: string; targets?: string[]; content: string }) => {
          sentMessages.push(msg);
          return { message: {}, targets: msg.targets ?? [] };
        },
      },
      push: { send: () => {} },
      notices: { add: () => {} },
      tools: {},
      works: {
        link: (topic: Topic, item: { url: string }) => { linkedWorks.push({ topicId: topic.id, url: item.url }); },
      },
      console: {
        register: () => () => {},
      },
    };

    const ctx = {
      name: 'github',
      runtime: { has: (name: string) => name in services },
      get: (name: string) => services[name],
      effect: (fn: () => void) => { disposers.push(fn); },
      on: () => () => {},
      hook: () => () => {},
    } as unknown as Ctx;

    const home = {
      path: (...parts: string[]) => join(dir, ...parts),
    } as unknown as Home;

    const plugin = githubPlugin(home, undefined, { apiClient: fakeApi, disableTimers: true });
    await plugin.start(ctx);

    const caller = {
      topicId: 'top_1',
      member: { id: '@agy', kind: 'agent' as const, name: 'Pollux', handle: 'agy', adapter: 'agy', options: {}, enabled: true },
    };

    // 1. Add repo & sync
    const addRes = await ops.get('github.repo_add')!.run({ repo: 'acme/demo', defaultMember: '@agy', syncNow: true }, caller) as { syncResult: { synced: number } };
    assert.equal(addRes.syncResult.synced, 2);

    // 2. Check board view has PR and Issue grouped properly
    const boardView = await ops.get('github.board_view')!.run({ topicId: 'top_1', scope: 'all' }, caller) as {
      counts: { prs: number; issues: number };
      prGroups: Array<{ state: string; items: unknown[] }>;
      issueGroups: Array<{ state: string; items: unknown[] }>;
    };
    assert.equal(boardView.counts.prs, 1);
    assert.equal(boardView.counts.issues, 1);
    assert.equal(boardView.issueGroups[0]!.state, 'unreplied');

    // 3. Track PR #12 -> loads 25 baseline comments, updates PR conflict/CI state
    const trackRes = await ops.get('github.track_pr')!.run({ repo: 'acme/demo', number: 12 }, caller) as { subscription: { id: string } };
    assert.ok(trackRes.subscription.id);

    // 4. Paginate comments (25 total, page size 10 -> 10 + 10 + 5)
    const p1 = await ops.get('github.item_comments')!.run({ subjectKey: 'pr:acme/demo#12', limit: 10 }, caller) as { items: unknown[]; nextCursor: string | null; total: number };
    assert.equal(p1.total, 25);
    assert.equal(p1.items.length, 10);
    assert.ok(p1.nextCursor);
    const p2 = await ops.get('github.item_comments')!.run({ subjectKey: 'pr:acme/demo#12', limit: 10, cursor: p1.nextCursor }, caller) as { items: unknown[]; nextCursor: string | null };
    assert.equal(p2.items.length, 10);
    assert.ok(p2.nextCursor);
    const p3 = await ops.get('github.item_comments')!.run({ subjectKey: 'pr:acme/demo#12', limit: 10, cursor: p2.nextCursor }, caller) as { items: unknown[]; nextCursor: string | null };
    assert.equal(p3.items.length, 5);
    assert.equal(p3.nextCursor, null);

    // 5. Poll -> comment #26 has "@all", verify a2a.send locked targets strictly to ['@agy']
    await ops.get('github.poll_now')!.run({ id: trackRes.subscription.id }, caller);
    assert.equal(sentMessages.length, 1);
    assert.deepEqual(sentMessages[0]!.targets, ['@agy']);
    assert.ok(sentMessages[0]!.content.includes('@all please check this update'));

    // 6. Discuss creates linked subtopic and registers works link
    const discussRes = await ops.get('github.discuss')!.run({ subjectKey: 'issue:acme/demo#7', autoTrack: false }, caller) as { topicId: string };
    assert.ok(discussRes.topicId);
    assert.equal(linkedWorks.some((w) => w.topicId === discussRes.topicId && w.url.includes('/issues/7')), true);

    for (const d of disposers) d();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
