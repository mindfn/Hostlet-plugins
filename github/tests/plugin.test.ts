import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Ctx, ExternalPluginContext, Home, Op, PluginMemberRegistration, PluginMemberSend, Schema, Services, Topic } from 'hostlet/sdk';
import githubPlugin from '../index.ts';
import { GitHubApiError, type GitHubApiClient, type RepoItemSummary, type SubjectSnapshot } from '../src/github-api.ts';

test('plugin end-to-end: native schedule, maintainer Issue/PR auto-track rules, single binding, paginated comments & explicit targets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hostlet-gh-v2-test-'));
  try {
    const topicsMap = new Map<string, Topic>();
    let seq = 1;
    const ops = new Map<string, Op>();
    const sentMessages: PluginMemberSend[] = [];
    type ScheduledTask = Parameters<Services['schedule']['register']>[0];
    const registeredSchedules: ScheduledTask[] = [];
    const disposers: Array<() => void> = [];

    const makeTopic = (input: { title: string; parentId?: string; routing?: Topic['routing'] }): Topic => {
      const id = `top_${seq++}`;
      const topic: Topic = {
        id,
        title: input.title,
        parentId: input.parentId ?? null,
        tags: [],
        refs: [],
        caps: {},
        view: null,
        dir: join(dir, id),
        createdAt: Date.now(),
        lastActiveAt: Date.now(),
        archivedAt: null,
        deletedAt: null,
        ...(input.routing ? { routing: input.routing } : {}),
      };
      topicsMap.set(id, topic);
      return topic;
    };

    let boardFetchRound = 0;
    let detailLoads = 0;
    let createdDetailLoads = 0;
    let issuePosts = 0;
    let prPosts = 0;
    let archiveAfterCreate: Topic | null = null;
    const phaseHooks = new Map<string, Array<{ phase: string; handle(ctx: any): unknown; get(): { title: string; when?: string; content?: string } }>>();
    const disabledCaps = new Map<string, Set<string>>();
    const disableCap = (topicId: string, cap: string) => {
      const set = disabledCaps.get(topicId) ?? new Set<string>();
      set.add(cap);
      disabledCaps.set(topicId, set);
    };
    const enableCap = (topicId: string, cap: string) => {
      disabledCaps.get(topicId)?.delete(cap);
    };
    let toolServers: Array<{ server: string; url: string; tools: Array<{ name: string }> }> | null = [
      { server: 'hostlet', url: 'http://127.0.0.1:0/mcp/hostlet', tools: [{ name: 'host_apis' }, { name: 'host_api_info' }, { name: 'host_invoke' }] },
    ];
    let currentLang: 'zh' | 'en' = 'zh';
    const fakeApi = {
      getSelfLogin: async () => ({ login: 'mindfn', source: 'gh' as const }),
      createIssue: async (repo: string, { title, body }: { title: string; body?: string }): Promise<SubjectSnapshot> => {
        const now = Date.now();
        const number = ++issuePosts;
        if (archiveAfterCreate) archiveAfterCreate.archivedAt = now;
        return {
          repo, kind: 'issue', number, subjectKey: `issue:${repo.toLowerCase()}#${number}`,
          title, body: body ?? '', url: `https://github.com/${repo}/issues/${number}`, author: 'mindfn',
          state: 'open', draft: false, labels: [], headSha: null, mergeableState: null,
          ciStatus: 'unknown', ciBlockers: 0, ciFingerprint: null, reviewDecision: null,
          reviews: [], reviewThreads: {}, unresolvedThreads: 0, conversationComments: [], inlineComments: [],
          commentCount: 0, createdAt: now, updatedAt: now, closedAt: null, observedAt: now,
        };
      },
      createPullRequest: async (
        repo: string,
        { title, head, base, body, draft }: { title: string; head: string; base: string; body?: string; draft?: boolean },
      ): Promise<SubjectSnapshot> => {
        const now = Date.now();
        const number = ++prPosts;
        if (archiveAfterCreate) archiveAfterCreate.archivedAt = now;
        return {
          repo, kind: 'pr', number, subjectKey: `pr:${repo.toLowerCase()}#${number}`,
          title, body: body ?? `${head}->${base}`, url: `https://github.com/${repo}/pull/${number}`, author: 'mindfn',
          state: 'open', draft: draft === true, labels: [], headSha: `sha_${head}_${number}`, mergeableState: 'CLEAN',
          ciStatus: 'unknown', ciBlockers: 0, ciFingerprint: null, reviewDecision: null,
          reviews: [], reviewThreads: {}, unresolvedThreads: 0, conversationComments: [], inlineComments: [],
          commentCount: 0, createdAt: now, updatedAt: now, closedAt: null, observedAt: now,
        };
      },
      fetchRepoBoardItems: async (repo: string): Promise<{ items: RepoItemSummary[]; notModified: boolean }> => {
        if (repo === 'acme/paged') {
          const items: RepoItemSummary[] = Array.from({ length: 42 }, (_, index) => ({
            repo, kind: 'pr', number: index + 1, subjectKey: `pr:${repo}#${index + 1}`,
            title: `Paged PR ${index + 1}`, body: 'Body', url: `https://github.com/${repo}/pull/${index + 1}`,
            author: 'alice', state: index === 0 ? 'merged' : index === 1 ? 'closed' : 'open',
            draft: index < 3, labels: [], commentCount: index, createdAt: 1000, updatedAt: 1000 + index,
          }));
          return { items, notModified: false };
        }
        boardFetchRound++;
        const base: RepoItemSummary[] = [
          {
            repo: 'acme/demo', kind: 'pr', number: 12, subjectKey: 'pr:acme/demo#12',
            title: 'Existing PR', body: 'Initial', url: 'https://github.com/acme/demo/pull/12',
            author: 'alice', state: 'open', draft: false, labels: [],
            commentCount: 2, createdAt: 1000, updatedAt: 5000,
          },
        ];
        if (boardFetchRound >= 2) {
          // Newly arrived Issue (all mode -> auto-tracks in new subtopic!)
          base.push({
            repo: 'acme/demo', kind: 'issue', number: 20, subjectKey: 'issue:acme/demo#20',
            title: 'New community bug', body: 'Steps to reproduce...', url: 'https://github.com/acme/demo/issues/20',
            author: 'bob', state: 'open', draft: false, labels: ['bug'],
            commentCount: 0, createdAt: 6000, updatedAt: 6000,
          });
          // Newly arrived PR WITHOUT @mindfn (PR rule is mention_only -> must NOT auto-track)
          base.push({
            repo: 'acme/demo', kind: 'pr', number: 21, subjectKey: 'pr:acme/demo#21',
            title: 'Unmentioned PR', body: 'No ping here', url: 'https://github.com/acme/demo/pull/21',
            author: 'carol', state: 'open', draft: false, labels: [],
            commentCount: 0, createdAt: 6100, updatedAt: 6100,
          });
          // Newly arrived PR WITH @mindfn -> MUST auto-track!
          base.push({
            repo: 'acme/demo', kind: 'pr', number: 22, subjectKey: 'pr:acme/demo#22',
            title: 'Mentioned PR', body: '@mindfn please review this\n@agy comment text', url: 'https://github.com/acme/demo/pull/22',
            author: 'dave', state: 'open', draft: false, labels: [],
            commentCount: 0, createdAt: 6200, updatedAt: 6200,
          });
          // Newly arrived Issue whose board list says open, but detail snapshot is already closed -> must NOT create an orphan topic
          base.push({
            repo: 'acme/demo', kind: 'issue', number: 23, subjectKey: 'issue:acme/demo#23',
            title: 'Already closed before detail fetch', body: 'Stale open summary', url: 'https://github.com/acme/demo/issues/23',
            author: 'eve', state: 'open', draft: false, labels: [],
            commentCount: 0, createdAt: 6300, updatedAt: 6300,
          });
        }
        return { items: base, notModified: false };
      },
      fetchSubjectSnapshot: async (repo: string, kind: 'pr' | 'issue', number: number): Promise<SubjectSnapshot> => {
        if (repo === 'acme/demo' && number === 12) detailLoads++;
        if (repo === 'acme/submissions') createdDetailLoads++;
        const now = Date.now();
        const comments = number === 12
          ? Array.from({ length: 25 }, (_, i) => ({
              id: i + 1, subjectKey: `${kind}:${repo.toLowerCase()}#${number}`, repo, kind, number,
              surface: 'conversation' as const, author: 'alice', actorType: 'User', body: `comment #${i + 1}`,
              url: `https://github.com/${repo}/issues/${number}#issuecomment-${i + 1}`,
              path: null, line: null, diffHunk: null, inReplyToId: null, reviewId: null, reviewState: null,
              createdAt: 1000 + i * 100, updatedAt: 1000 + i * 100,
            }))
          : [];
        return {
          repo, kind, number, subjectKey: `${kind}:${repo.toLowerCase()}#${number}`,
          title: `Item #${number}`, body: 'Body', url: `https://github.com/${repo}/${kind === 'pr' ? 'pull' : 'issues'}/${number}`,
          author: 'alice', state: repo === 'acme/paged' && number === 1 ? 'merged' : (repo === 'acme/paged' && number === 2) || (repo === 'acme/demo' && number === 23) ? 'closed' : 'open', draft: false, labels: [],
          headSha: kind === 'pr' ? '11112222' : null, mergeableState: kind === 'pr' ? 'DIRTY' : null,
          ciStatus: kind === 'pr' ? 'pass' : 'unknown', ciBlockers: 0,
          ciFingerprint: kind === 'pr' ? '11112222:pass:0' : null,
          reviewDecision: null, reviews: [], reviewThreads: {}, unresolvedThreads: 0,
          conversationComments: comments, inlineComments: [], commentCount: comments.length,
          createdAt: 1000, updatedAt: now, closedAt: null, observedAt: now,
        };
      },
    } as unknown as GitHubApiClient;

    const services: Record<string, unknown> = {
      a2a: { handoffRecipient: () => undefined },
      entry: {
        group: () => () => {},
        op: (def: Op) => { ops.set(def.name, def); return () => { ops.delete(def.name); }; },
        invoke: async (name: string) => {
          assert.equal(name, 'schedule.tasks');
          return registeredSchedules;
        },
      },
      topics: {
        get: (id: string) => topicsMap.get(id),
        scopeIds: (id: string) => topicsMap.has(id) ? [id] : [],
        create: (input: { title: string; parentId?: string; routing?: Topic['routing'] }) => makeTopic(input),
        update: (id: string, patch: Partial<Topic>) => { topicsMap.set(id, { ...topicsMap.get(id)!, ...patch }); },
        uses: (id: string, cap: string, fallback: boolean) => (disabledCaps.get(id)?.has(cap) ? false : fallback),
      },
      i18n: { lang: () => currentLang },
      members: {
        people: () => [{ id: '@lang', name: 'lang', handle: 'lang', kind: 'person', adapter: '', options: {}, enabled: true }],
        owner: () => ({ name: 'lang', handle: 'lang' }),
        get: (id: string) => (id === '@agy' ? { id: '@agy', name: 'Pollux', handle: 'agy', kind: 'agent', adapter: 'agy', options: {}, enabled: true } : undefined),
        register: (_ctx: Ctx, declaration: PluginMemberRegistration) => {
          assert.equal(declaration.needsHandling, true);
          return {
            sender: { kind: 'member', id: 'github' },
            send: (msg: PluginMemberSend) => { sentMessages.push(msg); },
          };
        },
      },
      push: { scoped: (_name: string, spec: { list: (scope: string) => unknown }) => ({ sync: () => {}, read: async (scope: string) => spec.list(scope) }) },
      notices: { add: () => {} },
      tools: {
        servers: (_topicId?: string) => toolServers ?? [],
      },
      works: { link: () => {} },
      schedule: {
        register: (task: ScheduledTask) => {
          registeredSchedules.push(task);
          return () => {};
        },
      },
      console: { register: () => () => {} },
    };

    const ctx = {
      name: 'github',
      runtime: { has: (name: string) => name in services },
      get: (name: string) => {
        assert.ok(!['works', 'schedule', 'console'].includes(name), 'only core services use get');
        return services[name];
      },
      when(name: string, use?: (service: unknown) => () => void) {
        const svc = name === 'tools' && toolServers === null ? undefined : services[name];
        if (!use) return svc;
        if (svc) disposers.push(use(svc));
      },
      effect: (fn: () => void) => { disposers.push(fn); },
      on: () => () => {},
      use: (hook: { phase: string; handle(ctx: any): unknown; get(): { title: string; when?: string; content?: string } }) => {
        const list = phaseHooks.get(hook.phase) ?? [];
        list.push(hook);
        phaseHooks.set(hook.phase, list);
        return () => {};
      },
    } as unknown as Ctx;

    const home = { path: (...parts: string[]) => join(dir, ...parts) } as unknown as Home;
    const ext = {
      id: 'github', dir,
      config: {
        get: () => undefined,
        all: () => ({}),
        set: () => {},
        declare: () => () => {},
        applyOperation: async () => ({ saved: true as const, scope: 'plugin:github' }),
      },
      secrets: { get: () => undefined },
      reload: () => {},
      topicOptions: () => { throw new Error('unexpected topic options registration'); },
      topic: () => {
        const bound = [...topicsMap.values()].find((topic) => topic.plugin === 'github' && topic.deletedAt === null);
        if (bound) return bound;
        const created = (services.topics as { create(input: { title: string }): Topic }).create({ title: 'GitHub' });
        created.plugin = 'github';
        created.view = { main: 'github.board', panel: 'chat' };
        return created;
      },
    } as ExternalPluginContext;
    const plugin = githubPlugin(home, ext, { apiClient: fakeApi, disableAutoBoardRefresh: true });
    await plugin.start(ctx);
    const hub = [...topicsMap.values()].find((topic) => topic.plugin === 'github');
    assert.ok(hub, 'the hub topic comes from ext.topic()');

    const agentOps = [...ops.values()].filter((op) => op.agent);
    const checkDescriptions = (schema: Schema) => {
      for (const [name, field] of Object.entries(schema.properties ?? {})) {
        assert.ok(field.description && field.type, name);
        checkDescriptions(field);
      }
    };
    assert.equal(agentOps.length, 10);
    for (const op of agentOps) {
      assert.equal(op.tool, undefined, `${op.name} should be exposed via host_invoke only`);
      checkDescriptions(op.input!);
    }
    const updateInput = ops.get('github.item_update')!.input!.properties!;
    assert.deepEqual(updateInput.note?.type, ['string', 'null']);
    assert.deepEqual(updateInput.onlyMentioned?.type, ['boolean', 'null']);
    assert.deepEqual(updateInput.mentionAccounts?.type, ['array', 'null']);
    assert.equal(updateInput.boardState, undefined);
    const repoUpdate = ops.get('github.repo_update')!;
    assert.equal(repoUpdate.agent, true);
    const issueRuleInput = repoUpdate.input!.properties!.issueRule!.properties!;
    assert.deepEqual(issueRuleInput.topicMode?.enum, ['linked_topic', 'new_topic']);

    assert.deepEqual(registeredSchedules.map(({ key, op, args, when }) => ({ key, op, args, when })), [
      { key: 'plugin:github:sync', op: 'github.sync', args: { scope: 'repos' }, when: { kind: 'every', minutes: 30 } },
      { key: 'plugin:github:tracking', op: 'github.sync', args: { scope: 'tracking' }, when: { kind: 'every', minutes: 5 } },
    ]);
    const [scanJob, trackingJob] = registeredSchedules;
    const sync = ops.get('github.sync')!;

    const caller = {
      topicId: 'top_1',
      member: { id: '@agy', kind: 'agent' as const, name: 'Pollux', handle: 'agy', adapter: 'agy', options: {}, enabled: true },
    };

    // 1. Save repo with independent Issue (all + new_topic + autoReply) & PR (mention_only + linked_topic top_1) rules
    await repoUpdate.run({
      repo: 'acme/demo',
      issueRule: { enabled: true, topicMode: 'new_topic', topicId: 'top_1', defaultMember: '@agy', mentionMode: 'all', notifyMode: 'immediate', autoReply: true },
      prRule: { enabled: true, topicMode: 'linked_topic', topicId: 'top_1', defaultMember: null, mentionMode: 'mention_only', notifyMode: 'digest', digestMaxItems: 1, autoReply: false },
      ignore: { onlyMentioned: false },
      syncNow: true,
    }, caller);
    // Initial sync establishes lastIssueNumber / lastPrNumber cursors -> no flood notifications
    assert.equal(sentMessages.length, 0);

    // 2. Second sync discovers Issue #20 (auto-tracked in new subtopic), PR #21 (skipped - no @mindfn), PR #22 (auto-tracked in linked topic top_1),
    // and Issue #23 (list says open, detail says closed -> must NOT create an orphan topic or tracking row).
    const topicsBeforeSync = topicsMap.size;
    const scan = await sync.run(scanJob!.args, caller) as { repos: { syncedRepos: number }; tracking: null; flushedDigests: number };
    assert.equal(scan.repos.syncedRepos, 1);
    assert.equal(scan.tracking, null);
    assert.equal(scan.flushedDigests, 1);
    assert.equal(topicsMap.size, topicsBeforeSync + 1); // Only Issue #20 created a new topic
    const q = await ops.get('github.items_query')!.run({ tracked: 'tracked' }, caller) as {
      items: Array<{ subjectKey: string; tracking: { topicId: string; memberId: string | null; autoReply: boolean } | null }>;
    };
    const trackedKeys = q.items.map((i) => i.subjectKey).sort();
    assert.deepEqual(trackedKeys, ['issue:acme/demo#20', 'pr:acme/demo#22']);
    const issue23 = await ops.get('github.item_get')!.run({ subjectKey: 'issue:acme/demo#23' }, caller) as {
      item: { state: string; tracking: unknown };
    };
    assert.equal(issue23.item.state, 'closed');
    assert.equal(issue23.item.tracking, null);
    const issue20 = q.items.find((i) => i.subjectKey === 'issue:acme/demo#20')!;
    const pr22 = q.items.find((i) => i.subjectKey === 'pr:acme/demo#22')!;
    assert.notEqual(issue20.tracking!.topicId, 'top_1'); // Created dedicated new topic!
    assert.equal(issue20.tracking!.autoReply, true);
    assert.deepEqual(topicsMap.get(issue20.tracking!.topicId)?.routing, { mode: 'fix', target: '@agy' });
    assert.equal(pr22.tracking!.topicId, 'top_1');       // Bound to PR rule linked topic!
    assert.equal(pr22.tracking!.autoReply, false);
    assert.equal(sentMessages.length, 2);
    assert.deepEqual(sentMessages[0]!.targets, ['@agy']);
    assert.equal(sentMessages[1]!.targets, undefined);
    assert.doesNotMatch(sentMessages[1]!.content, /@agy comment text/);
    assert.deepEqual(sentMessages[1]!.parts, [{ type: 'excerpt', title: 'acme/demo#22 Mentioned PR', author: 'dave', text: '@mindfn please review this\n@agy comment text', url: 'https://github.com/acme/demo/pull/22' }]);
    assert.ok(sentMessages.some((m) => m.content.includes('自动回复')));

    const countBeforePolling = boardFetchRound;
    const tracking = await sync.run(trackingJob!.args, caller) as { repos: null; tracking: { polled: number } };
    assert.equal(tracking.repos, null);
    assert.equal(tracking.tracking.polled, 2);
    assert.equal(boardFetchRound, countBeforePolling);

    const combined = await sync.run({}, caller) as { repos: { syncedRepos: number }; tracking: { polled: number } };
    assert.equal(combined.repos.syncedRepos, 1);
    assert.equal(combined.tracking.polled, 2);
    assert.equal(boardFetchRound, countBeforePolling + 1);

    const boardView = ops.get('github.board_view')!;
    const repositoryView = await boardView.run({ tab: 'repos' }, caller) as {
      management: { task: ScheduledTask; trackingTask: ScheduledTask };
    };
    assert.equal(repositoryView.management.task, scanJob);
    assert.equal(repositoryView.management.trackingTask, trackingJob);
    const scopedKeys = async (args: { repo: string; topicId?: string }) => {
      const result = await boardView.run({ ...args, state: 'open' }, caller) as {
        groups: Array<{ items: Array<{ subjectKey: string }> }>;
      };
      return result.groups.flatMap(({ items }) => items.map(({ subjectKey }) => subjectKey)).sort();
    };
    assert.deepEqual(await scopedKeys({ repo: 'acme/demo' }), ['pr:acme/demo#12', 'pr:acme/demo#21', 'pr:acme/demo#22']);
    assert.deepEqual(await scopedKeys({ repo: 'acme/demo', topicId: issue20.tracking!.topicId }), ['issue:acme/demo#20']);

    // Verify repo cursors advanced to #23 (issue) and #22 (pr)
    const reposList = await ops.get('github.repos_list')!.run({}, caller) as {
      repos: Array<{ repo: string; lastIssueNumber: number; lastPrNumber: number }>;
      schedule: ScheduledTask;
      trackingSchedule: ScheduledTask;
    };
    assert.equal(reposList.schedule, scanJob);
    assert.equal(reposList.trackingSchedule, trackingJob);
    assert.equal(reposList.repos[0]!.lastIssueNumber, 23);
    assert.equal(reposList.repos[0]!.lastPrNumber, 22);

    // 3. A pasted URL resolves the kind, repository and defaults used by the shared editor.
    const get = ops.get('github.item_get')!;
    const update = ops.get('github.item_update')!;
    const prByUrl = await get.run({ url: ' https://github.com/acme/demo/pull/12/files?diff=split#diff-abc ' }, caller) as {
      item: { subjectKey: string; repoDefaults: { onlyMentioned: boolean }; mergeableState: string; ciStatus: string; commentCount: number };
    };
    assert.equal(prByUrl.item.subjectKey, 'pr:acme/demo#12');
    assert.equal(prByUrl.item.repoDefaults.onlyMentioned, false);
    assert.deepEqual([prByUrl.item.mergeableState, prByUrl.item.ciStatus, prByUrl.item.commentCount], ['DIRTY', 'pass', 25]);
    assert.equal(detailLoads, 1);
    await get.run({ subjectKey: prByUrl.item.subjectKey }, caller);
    assert.equal(detailLoads, 1);
    await get.run({ subjectKey: prByUrl.item.subjectKey, refresh: true }, caller);
    assert.equal(detailLoads, 2);
    await assert.rejects(async () => get.run({ url: 'https://github.com.example.org/acme/demo/pull/12' }, caller), /完整的 GitHub PR 或 Issue 链接/);
    await assert.rejects(async () => get.run({ url: 'https://github.com/acme/demo/issues/9007199254740992' }, caller), /完整的 GitHub PR 或 Issue 链接/);

    // 4. Manual item_update binds PR #12 and paginates 25 comments (10 + 10 + 5).
    await ops.get('github.item_update')!.run({
      subjectKey: 'pr:acme/demo#12', tracking: true, topicId: 'top_1', memberId: '@agy', note: 'manual track',
      onlyMentioned: true, mentionAccounts: ['mindfn'], autoReply: true,
    }, caller);
    const p1 = await ops.get('github.item_comments')!.run({ subjectKey: 'pr:acme/demo#12', limit: 10 }, caller) as { items: unknown[]; nextCursor: string | null; total: number };
    assert.equal(p1.total, 25);
    assert.equal(p1.items.length, 10);
    const p2 = await ops.get('github.item_comments')!.run({ subjectKey: 'pr:acme/demo#12', limit: 10, cursor: p1.nextCursor }, caller) as { items: unknown[]; nextCursor: string | null };
    const p3 = await ops.get('github.item_comments')!.run({ subjectKey: 'pr:acme/demo#12', limit: 10, cursor: p2.nextCursor }, caller) as { items: unknown[]; nextCursor: string | null };
    assert.equal(p2.items.length, 10);
    assert.equal(p3.items.length, 5);
    assert.equal(p3.nextCursor, null);

    // 5. Pause and delete the repository, then register an individual Issue without adding a repository.
    const paused = await repoUpdate.run({ repo: 'acme/demo', enabled: false, syncNow: false }, caller) as { repo: { enabled: boolean } };
    assert.equal(paused.repo.enabled, false);
    const del = await ops.get('github.repo_delete')!.run({ repo: 'acme/demo' }, caller) as { deleted: boolean };
    assert.equal(del.deleted, true);

    const standalone = 'https://github.com/acme/standalone/issues/31#issuecomment-42';
    const issueByUrl = await get.run({ url: standalone }, caller) as { item: { subjectKey: string; tracking: null } };
    assert.equal(issueByUrl.item.subjectKey, 'issue:acme/standalone#31');
    assert.equal(issueByUrl.item.tracking, null);
    await get.run({ url: 'https://github.com/acme/standalone/issues/32' }, caller);
    await update.run({ url: standalone, tracking: true, topicId: 'top_1', note: 'standalone' }, caller);
    const updated = await get.run({ subjectKey: issueByUrl.item.subjectKey }, caller) as {
      item: { tracking: { topicId: string; note: string } };
    };
    assert.equal(updated.item.tracking.topicId, 'top_1');
    assert.equal(updated.item.tracking.note, 'standalone');
    for (const scope of ['topic', 'all']) {
      const standaloneBoard = await ops.get('github.board_view')!.run({ scope, repo: 'acme/standalone', kind: 'issue' }, caller) as {
        totalItems: number; repoOptions: string[];
      };
      assert.equal(standaloneBoard.totalItems, 1);
      assert.ok(standaloneBoard.repoOptions.includes('acme/standalone'));
    }

    // 6. The board pages globally within the result set and the public state filter agrees.
    await repoUpdate.run({
      repo: 'acme/paged',
      prRule: { enabled: false, topicMode: 'linked_topic', topicId: 'top_1' },
    }, caller);
    const itemsOnPages = [];
    for (const page of [1, 2, 3]) {
      const viewPage = await boardView.run({ scope: 'all', repo: 'acme/paged', page }, caller) as {
        page: number; totalPages: number; totalItems: number; groups: Array<{ state: string; items: Array<{ subjectKey: string }> }>;
      };
      assert.deepEqual([viewPage.page, viewPage.totalPages, viewPage.totalItems], [page, 3, 42]);
      const rows = viewPage.groups.flatMap((group) => group.items);
      assert.equal(rows.length, page === 3 ? 2 : 20);
      itemsOnPages.push(...rows.map((row) => row.subjectKey));
    }
    assert.equal(new Set(itemsOnPages).size, 42);
    const draft = await ops.get('github.items_query')!.run({ repo: 'acme/paged', state: 'draft' }, caller) as {
      items: Array<{ subjectKey: string; state: string; author: string; commentCount: number }>;
    };
    assert.deepEqual(draft.items.map((item) => [item.subjectKey, item.state, item.author, item.commentCount]), [['pr:acme/paged#3', 'draft', 'alice', 2]]);
    const merged = await boardView.run({ scope: 'all', repo: 'acme/paged', state: 'merged', page: 3 }, caller) as {
      page: number; totalItems: number; groups: Array<{ state: string }>;
    };
    assert.equal(merged.page, 1);
    assert.equal(merged.totalItems, 1);
    assert.equal(merged.groups[0]?.state, 'merged');
    await update.run({ subjectKey: 'pr:acme/paged#42', tracking: true, topicId: 'top_1' }, caller);
    assert.deepEqual(await scopedKeys({ repo: 'acme/paged' }), ['pr:acme/paged#42']);

    // 7. Merged and closed items can be tracked directly for follow-up discussion and manually unbound.
    const mergedTracked = await update.run({ subjectKey: 'pr:acme/paged#1', tracking: true, topicId: 'top_1' }, caller) as {
      item: { state: string; tracking: { topicId: string; baseline: { state: string } } | null };
    };
    assert.equal(mergedTracked.item.state, 'merged');
    assert.equal(mergedTracked.item.tracking?.topicId, 'top_1');
    assert.equal(mergedTracked.item.tracking?.baseline.state, 'merged');

    const closedTracked = await update.run({ subjectKey: 'pr:acme/paged#2', tracking: true, topicId: 'top_1' }, caller) as {
      item: { state: string; tracking: { topicId: string; baseline: { state: string } } | null };
    };
    assert.equal(closedTracked.item.state, 'closed');
    assert.equal(closedTracked.item.tracking?.topicId, 'top_1');
    assert.equal(closedTracked.item.tracking?.baseline.state, 'closed');

    const closedGet = await get.run({ subjectKey: 'pr:acme/paged#2' }, caller) as {
      item: { tracking: { topicId: string; baseline: { state: string } } | null };
    };
    assert.equal(closedGet.item.tracking?.topicId, 'top_1');
    assert.equal(closedGet.item.tracking?.baseline.state, 'closed');

    // Manual unbind cleans up tracking on merged/closed items without side effects.
    await update.run({ subjectKey: 'pr:acme/paged#1', tracking: false }, caller);
    await update.run({ subjectKey: 'pr:acme/paged#2', tracking: false }, caller);
    const closedAfterUnbind = await get.run({ subjectKey: 'pr:acme/paged#2' }, caller) as { item: { tracking: unknown } };
    assert.equal(closedAfterUnbind.item.tracking, null);

    const create = ops.get('github.issue_create')!;
    assert.equal(create.agent, 'approve');
    assert.equal(create.topic, 'topicId');
    assert.deepEqual(create.http, ['POST', '/api/plugins/github/issues']);
    const project = makeTopic({ title: 'Issue reports', routing: { mode: 'fix', target: '@agy' } });
    const agent = { ...caller, topicId: project.id };
    const issueArgs = { repo: 'https://github.com/acme/submissions.git', title: '  New bug  ', body: 'Reproduction steps' };
    const normalized = create.normalize!(issueArgs, agent);
    const receipt = create.approval!(normalized, issueArgs, agent);
    assert.equal(receipt?.target, 'acme/submissions');
    assert.match(receipt?.impact ?? '', /New bug/);
    assert.throws(() => create.normalize!({ ...issueArgs, title: '  ' }, agent), /请填写 Issue 标题/);
    assert.throws(() => create.normalize!({ ...issueArgs, repo: 'acme/..' }, agent), /无效仓库地址/);
    assert.throws(() => create.validate!({ ...normalized, topicId: 'top_missing' }, agent), /没有这个主题/);
    assert.equal(issuePosts, 0);

    create.validate!(normalized, agent);
    const created = await create.run(normalized, agent) as { subjectKey: string; url: string; tracking: unknown };
    assert.equal(created.url, 'https://github.com/acme/submissions/issues/1');
    assert.deepEqual(created.tracking, { topicId: project.id, memberId: '@agy' });
    const cached = await get.run({ subjectKey: created.subjectKey }, agent) as {
      item: { title: string; body: string; tracking: { onlyMentioned: boolean } };
    };
    assert.equal(cached.item.title, 'New bug');
    assert.equal(cached.item.body, 'Reproduction steps');
    assert.equal(cached.item.tracking.onlyMentioned, false);
    assert.equal(createdDetailLoads, 0, 'the created Issue response is the initial tracking snapshot');

    const owner = await create.run({ ...normalized, topicId: project.id }, {}) as { tracking: unknown };
    assert.deepEqual(owner.tracking, { topicId: project.id, memberId: '@agy' });
    const optedOut = await create.run({ ...normalized, topicId: project.id, tracking: false }, {}) as { tracking: unknown };
    assert.equal(optedOut.tracking, null);

    archiveAfterCreate = project;
    create.validate!(normalized, agent);
    const partial = await create.run(normalized, agent) as { subjectKey: string; url: string; tracking: unknown; localError: string };
    assert.equal(partial.url, 'https://github.com/acme/submissions/issues/4');
    assert.equal(partial.tracking, null);
    assert.match(partial.localError, /关联主题已不可用/);
    const stillCached = await get.run({ subjectKey: partial.subjectKey }, {}) as { item: { tracking: unknown } };
    assert.equal(stillCached.item.tracking, null);
    assert.equal(issuePosts, 4);
    assert.equal(createdDetailLoads, 0);

    // 8. github.pr_create: symmetric approval, minimal gh-aligned args, auto-tracking & partial failure receipt.
    archiveAfterCreate = null;
    const prCreate = ops.get('github.pr_create')!;
    assert.equal(prCreate.agent, 'approve');
    assert.equal(prCreate.workload, 'external');
    assert.equal(prCreate.topic, 'topicId');
    assert.deepEqual(prCreate.http, ['POST', '/api/plugins/github/pulls']);
    const prProject = makeTopic({ title: 'PR submissions', routing: { mode: 'fix', target: '@agy' } });
    const prAgent = { ...caller, topicId: prProject.id };
    const prArgs = {
      repo: 'https://github.com/acme/submissions.git',
      head: '  feat/pr-create  ',
      base: '  main  ',
      title: '  Add github.pr_create  ',
      body: 'Summary of changes',
      draft: true,
    };
    const prNorm = prCreate.normalize!(prArgs, prAgent);
    const prReceipt = prCreate.approval!(prNorm, prArgs, prAgent);
    assert.equal(prReceipt?.title, '在 GitHub 创建草稿 PR');
    assert.equal(prReceipt?.target, 'acme/submissions');
    assert.match(prReceipt?.impact ?? '', /feat\/pr-create.*main.*Add github\.pr_create/);
    assert.throws(() => prCreate.normalize!({ ...prArgs, head: ' ' }, prAgent), /请填写源分支 head/);
    assert.throws(() => prCreate.normalize!({ ...prArgs, base: ' ' }, prAgent), /请填写目标分支 base/);
    assert.throws(() => prCreate.normalize!({ ...prArgs, title: ' ' }, prAgent), /请填写 PR 标题/);
    assert.throws(() => prCreate.validate!({ ...prNorm, topicId: 'top_missing' }, prAgent), /没有这个主题/);
    assert.equal(prPosts, 0);

    prCreate.validate!(prNorm, prAgent);
    const createdPr = await prCreate.run(prNorm, prAgent) as {
      subjectKey: string; url: string; draft: boolean; tracking: unknown;
    };
    assert.equal(createdPr.url, 'https://github.com/acme/submissions/pull/1');
    assert.equal(createdPr.draft, true);
    assert.deepEqual(createdPr.tracking, { topicId: prProject.id, memberId: '@agy' });
    const cachedPr = await get.run({ subjectKey: createdPr.subjectKey }, prAgent) as {
      item: { title: string; draft: boolean; headSha: string | null; tracking: { onlyMentioned: boolean } };
    };
    assert.equal(cachedPr.item.title, 'Add github.pr_create');
    assert.equal(cachedPr.item.draft, true);
    assert.equal(cachedPr.item.headSha, 'sha_feat/pr-create_1');
    assert.equal(cachedPr.item.tracking.onlyMentioned, false);
    assert.equal(createdDetailLoads, 0, 'the created PR response is the initial tracking snapshot');

    const prOptedOut = await prCreate.run({ ...prNorm, topicId: prProject.id, tracking: false, draft: false }, {}) as {
      draft: boolean; tracking: unknown;
    };
    assert.equal(prOptedOut.draft, false);
    assert.equal(prOptedOut.tracking, null);

    archiveAfterCreate = prProject;
    prCreate.validate!(prNorm, prAgent);
    const partialPr = await prCreate.run(prNorm, prAgent) as {
      subjectKey: string; url: string; tracking: unknown; localError: string;
    };
    assert.equal(partialPr.url, 'https://github.com/acme/submissions/pull/3');
    assert.equal(partialPr.tracking, null);
    assert.match(partialPr.localError, /关联主题已不可用.*PR/);
    assert.equal(prPosts, 3);
    assert.equal(createdDetailLoads, 0);

    // 9. session.init standing prompt hint respects plugin:github, tools:hostlet, host_invoke availability, and i18n language.
    const sessionInitHooks = phaseHooks.get('session.init') ?? [];
    assert.equal(sessionInitHooks.length, 1);
    const runSessionHint = (topicId: string) => {
      const appended: string[] = [];
      sessionInitHooks[0]!.handle({ topicId, lang: currentLang, systemPrompt: { append(text: string) { appended.push(text); } } });
      return appended[0];
    };
    assert.deepEqual(prProject.refs, [], 'hint does not require local repository refs');
    const zhHint = runSessionHint(prProject.id)!;
    assert.match(zhHint, /github\.issue_create/);
    assert.match(zhHint, /github\.pr_create/);
    assert.match(zhHint, /github\.item_update/);
    assert.equal(sessionInitHooks[0]!.get().content, zhHint);
    currentLang = 'en';
    const enHint = runSessionHint(prProject.id)!;
    assert.match(enHint, /github\.issue_create/);
    assert.match(enHint, /github\.pr_create/);
    assert.match(enHint, /github\.item_update/);
    assert.equal(sessionInitHooks[0]!.get().content, enHint);
    currentLang = 'zh';

    // Disabled plugin:github suppresses the hint.
    disableCap(prProject.id, 'plugin:github');
    assert.equal(runSessionHint(prProject.id), undefined);
    enableCap(prProject.id, 'plugin:github');

    // Disabled tools:hostlet suppresses the hint even when host_invoke is registered.
    disableCap(prProject.id, 'tools:hostlet');
    assert.equal(runSessionHint(prProject.id), undefined);
    enableCap(prProject.id, 'tools:hostlet');

    // Missing host_invoke in hostlet server (e.g., host-api disabled) suppresses the hint.
    toolServers = [
      { server: 'hostlet', url: 'http://127.0.0.1:0/mcp/hostlet', tools: [{ name: 'topic_read' }, { name: 'post_message' }] },
    ];
    assert.equal(runSessionHint(prProject.id), undefined);

    // Another tool group exposing host_invoke does not satisfy the hostlet tool group gate.
    toolServers = [
      { server: 'other', url: 'http://127.0.0.1:0/mcp/other', tools: [{ name: 'host_invoke' }] },
    ];
    assert.equal(runSessionHint(prProject.id), undefined);

    // Absent tools service suppresses the hint cleanly without throwing.
    toolServers = null;
    assert.equal(runSessionHint(prProject.id), undefined);

    // Restoring hostlet + host_invoke restores the hint.
    toolServers = [
      { server: 'hostlet', url: 'http://127.0.0.1:0/mcp/hostlet', tools: [{ name: 'host_invoke' }] },
    ];
    assert.equal(runSessionHint(prProject.id), zhHint);

    for (const d of disposers) d();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('inbox notice settings: global default, repo rule & per-item precedence, paused alerts always delivered, and config.changed sync', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hostlet-gh-inbox-test-'));
  try {
    const topicsMap = new Map<string, Topic>();
    let seq = 1;
    const ops = new Map<string, Op>();
    const sentMessages: PluginMemberSend[] = [];
    const sentNotices: Array<{ key?: string; open?: string; text: string }> = [];
    const pushedEvents: string[] = [];
    const boardScopes: string[] = [];
    const configListeners: Array<(payload: { scope: string; key?: string }) => void> = [];
    const configStore = new Map<string, unknown>();
    const disposers: Array<() => void> = [];

    const makeTopic = (input: { title: string; parentId?: string }): Topic => {
      const id = `top_${seq++}`;
      const topic: Topic = {
        id,
        title: input.title,
        parentId: input.parentId ?? null,
        tags: [],
        refs: [],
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

    let commentId = 100;
    let failPermanently = false;
    const fakeApi = {
      getSelfLogin: async () => ({ login: 'mindfn', source: 'gh' as const }),
      fetchRepoBoardItems: async () => ({ items: [], notModified: false }),
      fetchSubjectSnapshot: async (repo: string, kind: 'pr' | 'issue', number: number): Promise<SubjectSnapshot> => {
        if (failPermanently) {
          throw new GitHubApiError({ status: 404, kind: 'permanent', code: 'not_found', message: 'Not Found' });
        }
        const now = Date.now();
        const subjectKey = `${kind}:${repo.toLowerCase()}#${number}`;
        return {
          repo, kind, number, subjectKey,
          title: `PR #${number}`, body: 'Body', url: `https://github.com/${repo}/pull/${number}`,
          author: 'alice', state: 'open', draft: false, labels: [],
          headSha: 'aaaa1111', mergeableState: 'CLEAN',
          ciStatus: 'pass', ciBlockers: 0, ciFingerprint: 'aaaa1111:pass:0',
          reviewDecision: null, reviews: [], reviewThreads: {}, unresolvedThreads: 0,
          conversationComments: [{
            id: commentId, subjectKey, repo, kind, number,
            surface: 'conversation', author: 'bob', actorType: 'User', body: `comment ${commentId}`,
            url: `https://github.com/${repo}/pull/${number}#issuecomment-${commentId}`,
            path: null, line: null, diffHunk: null, inReplyToId: null, reviewId: null, reviewState: null,
            createdAt: now, updatedAt: now,
          }],
          inlineComments: [], commentCount: 1,
          createdAt: 1000, updatedAt: now, closedAt: null, observedAt: now,
        };
      },
    } as unknown as GitHubApiClient;

    const services: Record<string, unknown> = {
      a2a: { handoffRecipient: () => undefined },
      entry: {
        group: () => () => {},
        op: (def: Op) => { ops.set(def.name, def); return () => { ops.delete(def.name); }; },
        invoke: async () => [],
      },
      topics: {
        get: (id: string) => topicsMap.get(id),
        scopeIds: (id: string) => (topicsMap.has(id) ? [id] : []),
        create: (input: { title: string; parentId?: string }) => makeTopic(input),
      },
      members: {
        people: () => [{ id: '@lang', name: 'lang', handle: 'lang', kind: 'person', adapter: '', options: {}, enabled: true }],
        owner: () => ({ name: 'lang', handle: 'lang' }),
        get: () => undefined,
        register: () => ({
          sender: { kind: 'member', id: 'github' },
          send: (msg: PluginMemberSend) => { sentMessages.push(msg); },
        }),
      },
      push: {
        scoped: (name: string, spec: { list: (scope: string) => unknown }) => ({
          sync: () => { pushedEvents.push(name); },
          read: async (scope: string) => { boardScopes.push(scope); return spec.list(scope); },
        }),
      },
      notices: { add: (notice: { key?: string; open?: string; text: string }) => { sentNotices.push(notice); } },
      works: { link: () => {} },
      schedule: { register: () => () => {} },
      console: { register: () => () => {} },
    };

    const ctx = {
      name: 'github',
      runtime: { has: (name: string) => name in services },
      get: (name: string) => {
        assert.ok(!['works', 'schedule', 'console'].includes(name), 'only core services use get');
        return services[name];
      },
      when(name: string, use?: (service: unknown) => () => void) {
        if (!use) return services[name];
        if (services[name]) disposers.push(use(services[name]));
      },
      effect: (fn: () => void) => { disposers.push(fn); },
      on: (event: string, fn: (payload: { scope: string; key?: string }) => void) => {
        if (event === 'config.changed') configListeners.push(fn);
        return () => {};
      },
      use: () => () => {},
    } as unknown as Ctx;

    const home = { path: (...parts: string[]) => join(dir, ...parts) } as unknown as Home;
    const ext = {
      id: 'github', dir,
      config: {
        get: (key: string) => configStore.get(key) as never,
        all: () => Object.fromEntries(configStore.entries()) as never,
        set: (key: string, value: unknown) => {
          if (value === null) configStore.delete(key);
          else configStore.set(key, value);
          for (const listener of configListeners) listener({ scope: 'plugin:github', key });
        },
        declare: () => () => {},
        applyOperation: async () => ({ saved: true as const, scope: 'plugin:github' }),
      },
      secrets: { get: () => undefined },
      reload: () => {},
      topicOptions: () => { throw new Error('unexpected topic options registration'); },
      topic: () => {
        const bound = [...topicsMap.values()].find((topic) => topic.plugin === 'github');
        if (bound) return bound;
        const created = makeTopic({ title: 'GitHub' });
        created.plugin = 'github';
        return created;
      },
    } as ExternalPluginContext;

    const plugin = githubPlugin(home, ext, { apiClient: fakeApi, disableAutoBoardRefresh: true });
    await plugin.start(ctx);

    const parentTopic = makeTopic({ title: 'Project Parent' });
    const childTopic = makeTopic({ title: 'PR Subtopic', parentId: parentTopic.id });
    const caller = { topicId: parentTopic.id };

    const repoUpdate = ops.get('github.repo_update')!;
    const itemUpdate = ops.get('github.item_update')!;
    const sync = ops.get('github.sync')!;
    const setInbox = ops.get('github.inbox_notices_set')!;
    const boardView = ops.get('github.board_view')!;
    const reposList = ops.get('github.repos_list')!;

    await repoUpdate.run({ repo: 'acme/demo', syncNow: false }, caller);
    await itemUpdate.run({ subjectKey: 'pr:acme/demo#1', tracking: true, topicId: childTopic.id }, caller);

    const triggerPoll = async () => {
      commentId++;
      const msgBefore = sentMessages.length;
      const noticeBefore = sentNotices.length;
      await sync.run({ scope: 'tracking' }, caller);
      return {
        messagesAdded: sentMessages.length - msgBefore,
        noticesAdded: sentNotices.length - noticeBefore,
      };
    };

    // 1. Default global=true -> both topic message and inbox notice are sent.
    assert.deepEqual(await triggerPoll(), { messagesAdded: 1, noticesAdded: 1 });

    // 2. Global=false -> topic message STILL sent, inbox notice suppressed.
    await setInbox.run({ global: false }, caller);
    assert.deepEqual(await triggerPoll(), { messagesAdded: 1, noticesAdded: 0 });

    // Inspect board_view management.inbox & repos_list inboxNotices (same global switch everywhere).
    const childBoard = await boardView.run({ tab: 'repos', topicId: childTopic.id }, caller) as {
      inboxNotices: { global: boolean };
      management: { inbox: { global: boolean } };
    };
    assert.equal(childBoard.inboxNotices.global, false);
    assert.equal(childBoard.management.inbox.global, false);
    const listed = await reposList.run({}, caller) as { inboxNotices: { global: boolean } };
    assert.equal(listed.inboxNotices.global, false);

    // 3. Per-item sendInboxNotices=true beats global=false.
    await itemUpdate.run({ subjectKey: 'pr:acme/demo#1', sendInboxNotices: true }, caller);
    assert.deepEqual(await triggerPoll(), { messagesAdded: 1, noticesAdded: 1 });

    const detailBoard = await boardView.run({ tab: 'board', topicId: childTopic.id, selected: 'pr:acme/demo#1' }, caller) as {
      inboxNotices: { global: boolean };
      detail: {
        tracking: {
          sendInboxNotices: boolean | null;
          effectiveInboxNotices: boolean;
          inheritedInboxNotices: { source: string; enabled: boolean };
        };
      };
    };
    assert.equal(detailBoard.inboxNotices.global, false);
    assert.equal(detailBoard.detail.tracking.sendInboxNotices, true);
    assert.equal(detailBoard.detail.tracking.effectiveInboxNotices, true);
    assert.equal(detailBoard.detail.tracking.inheritedInboxNotices.source, 'global');
    assert.equal(detailBoard.detail.tracking.inheritedInboxNotices.enabled, false);

    // 4. Per-item sendInboxNotices=false beats global=true.
    await setInbox.run({ global: true }, caller);
    await itemUpdate.run({ subjectKey: 'pr:acme/demo#1', sendInboxNotices: false }, caller);
    assert.deepEqual(await triggerPoll(), { messagesAdded: 1, noticesAdded: 0 });

    // 5. Clear per-item override (null) -> falls back to global=true.
    await itemUpdate.run({ subjectKey: 'pr:acme/demo#1', sendInboxNotices: null }, caller);
    assert.deepEqual(await triggerPoll(), { messagesAdded: 1, noticesAdded: 1 });

    // 6. Repo rule (prRule.sendInboxNotices) sits between per-item and global when enabled.
    await setInbox.run({ global: false }, caller);
    await repoUpdate.run({
      repo: 'acme/demo',
      syncNow: false,
      prRule: { enabled: true, sendInboxNotices: true },
    }, caller);
    assert.deepEqual(await triggerPoll(), { messagesAdded: 1, noticesAdded: 1 });
    const repoRuleBoard = await boardView.run({ tab: 'board', topicId: childTopic.id, selected: 'pr:acme/demo#1' }, caller) as {
      detail: {
        tracking: {
          sendInboxNotices: boolean | null;
          effectiveInboxNotices: boolean;
          inheritedInboxNotices: { source: string; enabled: boolean };
        };
      };
    };
    assert.equal(repoRuleBoard.detail.tracking.sendInboxNotices, null);
    assert.equal(repoRuleBoard.detail.tracking.effectiveInboxNotices, true);
    assert.equal(repoRuleBoard.detail.tracking.inheritedInboxNotices.source, 'repo_rule');
    assert.equal(repoRuleBoard.detail.tracking.inheritedInboxNotices.enabled, true);

    // Per-item false beats repo rule true.
    await itemUpdate.run({ subjectKey: 'pr:acme/demo#1', sendInboxNotices: false }, caller);
    assert.deepEqual(await triggerPoll(), { messagesAdded: 1, noticesAdded: 0 });
    await itemUpdate.run({ subjectKey: 'pr:acme/demo#1', sendInboxNotices: null }, caller);

    // Disabling prRule stops applying its sendInboxNotices override (falls back to global=false).
    await repoUpdate.run({
      repo: 'acme/demo',
      syncNow: false,
      prRule: { enabled: false },
    }, caller);
    assert.deepEqual(await triggerPoll(), { messagesAdded: 1, noticesAdded: 0 });

    // Resetting global with null restores default true.
    await setInbox.run({ global: null }, caller);
    assert.equal((await reposList.run({}, caller) as { inboxNotices: { global: boolean } }).inboxNotices.global, true);

    // 7. Digest mode respects per-item override when global is off.
    await repoUpdate.run({
      repo: 'acme/demo',
      syncNow: false,
      prRule: { enabled: true, sendInboxNotices: null, notifyMode: 'digest', digestMinutes: 60, digestMaxItems: 1 },
    }, caller);
    await setInbox.run({ global: false }, caller);
    await itemUpdate.run({ subjectKey: 'pr:acme/demo#1', sendInboxNotices: true }, caller);
    assert.deepEqual(await triggerPoll(), { messagesAdded: 1, noticesAdded: 1 });
    await itemUpdate.run({ subjectKey: 'pr:acme/demo#1', sendInboxNotices: null }, caller);
    assert.deepEqual(await triggerPoll(), { messagesAdded: 1, noticesAdded: 0 });
    await repoUpdate.run({
      repo: 'acme/demo',
      syncNow: false,
      prRule: { enabled: true, notifyMode: 'immediate' },
    }, caller);

    // 8. Permanent failure pause alert ALWAYS sends an inbox notice even when global, repo rule, and item are all false.
    await setInbox.run({ global: false }, caller);
    await repoUpdate.run({ repo: 'acme/demo', syncNow: false, prRule: { enabled: true, sendInboxNotices: false } }, caller);
    await itemUpdate.run({ subjectKey: 'pr:acme/demo#1', sendInboxNotices: false }, caller);
    failPermanently = true;
    const noticesBeforePause = sentNotices.length;
    await sync.run({ scope: 'tracking' }, caller);
    await sync.run({ scope: 'tracking' }, caller);
    await sync.run({ scope: 'tracking' }, caller);
    assert.equal(sentNotices.length, noticesBeforePause + 1);
    assert.equal(sentNotices.at(-1)!.key, 'github:paused:pr:acme/demo#1');

    // 9. External config.changed for plugin:github syncs the pushed board.
    const pushedBefore = pushedEvents.length;
    for (const listener of configListeners) listener({ scope: 'plugin:github', key: 'sendInboxNotices' });
    assert.equal(pushedEvents.length, pushedBefore + 1);
    assert.equal(pushedEvents.at(-1), 'github.board');

    // 10. The board is read through the pushed view, keyed by the console's query scope, with ids only.
    const boardBefore = boardScopes.length;
    const pushedBoard = await boardView.run({ topicId: parentTopic.id, tab: 'board', page: 1 }, caller) as { groups: Array<{ items: Array<{ tracking: Record<string, unknown> | null }> }> };
    assert.equal(boardScopes.length, boardBefore + 1);
    assert.equal(boardScopes.at(-1), `page=1&tab=board&topicId=${parentTopic.id}`);
    for (const item of pushedBoard.groups.flatMap((g) => g.items)) assert.equal(item.tracking && 'topicTitle' in item.tracking, false);

    for (const d of disposers) d();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
