import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Card, Member, ReviewRecord } from 'hostlet/sdk';
import { ProfilesStore } from '../../../hostlet/src/plugins/model-profiles/storage.ts';
import type { Observation, ProfileRecord } from '../../../hostlet/src/plugins/model-profiles/types.ts';
import { mention, pauseTurnInput, testDirectory, until } from '../../../hostlet/tests/helpers.ts';
import { devHost, installDev } from './dev-host.ts';

// How model-profiles reads this plugin's review records end to end. Moved from hostlet's model-profiles tests.
type Host = Awaited<ReturnType<typeof devHost>>;

function withIndex<T>(t: Host, read: (store: ProfilesStore) => T): T {
  const topic = t.topics.list().find((item) => item.plugin === 'model-profiles')!;
  const store = new ProfilesStore(join(t.home, 'topics', topic.id), join(t.home, 'data', 'model-profiles'));
  try { return read(store); } finally { store.close(); }
}

function indexedReviews(t: Host) {
  return withIndex(t, (store) => [...store.readObservationsIndex().values()].filter((o) => o.source === 'review'));
}

function seedTurn(
  t: Host,
  opts: {
    id: string;
    topicId: string;
    memberId: string;
    replyId: string;
    model: string | null;
    status?: 'completed' | 'failed' | 'canceled';
    startedAt: number;
    endedAt: number;
    client?: string;
    failure?: 'network' | 'account' | 'provider';
    modelMismatch?: string;
  },
) {
  const db = t.host.runtime.get('store').db;
  const trace = {
    parts: [],
    read: [],
    ...(opts.failure ? { failure: opts.failure } : {}),
    ...(opts.modelMismatch ? { modelMismatch: opts.modelMismatch } : {}),
  };
  db.prepare(`INSERT INTO a2a_turns
    (id, topic_id, member_id, status, origin, reply_id, started_at, ended_at, session_id, model, trace, usage)
    VALUES (?, ?, ?, ?, 'host', ?, ?, ?, ?, ?, ?, NULL)`).run(
    opts.id, opts.topicId, opts.memberId, opts.status ?? 'completed', opts.replyId,
    opts.startedAt, opts.endedAt, 'sess-' + opts.memberId, opts.model, JSON.stringify(trace),
  );
  if (opts.client) {
    db.prepare('INSERT INTO a2a_turn_clients (turn_id, client) VALUES (?, ?)').run(opts.id, opts.client);
  }
}

function createReviewFixtureRepo() {
  const root = realpathSync(testDirectory('mp-review-git-'));
  const dir = join(root, 'repo');
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const gitWithEnv = (env: Record<string, string>, ...args: string[]) =>
    execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env },
    }).trim();
  mkdirSync(dir);
  git('init', '--initial-branch=main');
  git('config', 'user.name', 'Model Profiles Fixture');
  git('config', 'user.email', 'mp@example.invalid');
  git('config', 'core.logAllRefUpdates', 'true');
  const commit = (file: string, content: string) => {
    writeFileSync(join(dir, file), content);
    git('add', file);
    git('commit', '-m', `update ${file}`);
    return git('rev-parse', 'HEAD');
  };
  const base = commit('base.txt', 'base\n');
  return { dir, base, git, gitWithEnv, commit };
}

test('review source attributes full responsibility chain, handles withdraw/supersedes/revoke, merge turns, fixes, and matches rebuild', { timeout: 180_000 }, async (suite) => {
  const repo = createReviewFixtureRepo();
  const t = await devHost();
  const resume = pauseTurnInput(t);
  suite.after(async () => {
    resume();
    await t.close();
  });

  const entry = t.host.runtime.get('entry');
  const cards = t.host.runtime.get('cards');
  const models = t.host.runtime.get('models');

  const rootTopic = t.topics.create({ title: 'Hostlet Dev' });
  const domainTopic = t.topics.create({ title: 'Review Chain Domain', parentId: rootTopic.id, refs: [{ path: repo.dir }] });
  const workTopic = t.topics.create({ title: 'Feature Work', parentId: domainTopic.id });

  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const geo = t.members.save({ name: 'Geo', handle: 'geo', adapter: 'echo' });
  const eve = t.members.save({ name: 'Eve', handle: 'eve', adapter: 'echo' });

  const modelByMember: Record<string, string> = {
    [ann.id]: 'claude-opus-5-5',
    [bob.id]: 'gpt-6.2-sol',
    [geo.id]: 'gemini-4-neon',
    [eve.id]: 'claude-sonnet-4',
  };
  await entry.invoke('profiles.write', { model: 'claude-opus-5-5', baseVersion: 0, families: ['anthropic'] });
  await entry.invoke('profiles.write', { model: 'gpt-6.2-sol', baseVersion: 0, families: ['openai'] });
  await entry.invoke('profiles.write', { model: 'gemini-4-neon', baseVersion: 0, families: ['google'] });
  await entry.invoke('profiles.write', { model: 'claude-sonnet-4', baseVersion: 0, families: ['anthropic'] });
  const ownerOfTurn = (turnId: string): string | undefined => {
    for (const tid of [domainTopic.id, workTopic.id]) {
      const live = t.a2a.live(tid).find((row) => row.turnId === turnId);
      if (live) return live.memberId;
      const ended = t.a2a.turns(tid).find((row) => row.id === turnId);
      if (ended) return ended.memberId;
    }
    return undefined;
  };
  Object.assign(models, {
    memberModel: (id: string) => ({ model: modelByMember[id] ?? null, turnId: `turn_${id}`, at: Date.now() }),
    turnModel: (turnId: string) => {
      const memberId = ownerOfTurn(turnId);
      return memberId ? (modelByMember[memberId] ?? null) : null;
    },
  });

  // Give all four members live turns in workTopic and bob a live turn in domainTopic (for cross-topic relay).
  t.say(domainTopic.id, `${mention(bob.handle)} 整理交办`);
  t.say(workTopic.id, [ann, bob, geo, eve].map((m) => mention(m.handle)).join(' ') + ' 协同实现与复核');
  await until(() => t.a2a.live(domainTopic.id).length === 1 && t.a2a.live(workTopic.id).length === 4, 'live turns ready');

  const caller = (member: Member, topicId = workTopic.id) => ({ member, topicId, why: '阶段提交复核' });
  const cardPart = (id: string) => cards.get(id)!.parts.find((p): p is Card & { type: 'card' } => p.type === 'card')!;
  const latestPendingCard = () => cards.pending({ topicId: workTopic.id }).at(-1)!.id;

  const submitReview = async (author: Member, args: Record<string, unknown>) => {
    await entry.say('review.request', { dir: repo.dir, branch: 'main', ...args }, caller(author));
    return latestPendingCard();
  };

  const signCard = async (
    cardId: string,
    signer: Member,
    approved: boolean,
    text: string,
    values: Record<string, string>,
  ) => {
    await entry.invoke('cards.answer', {
      id: cardId,
      rev: cardPart(cardId).rev,
      approved,
      text,
      values,
    }, caller(signer));
    if (approved) {
      await until(() => cardPart(cardId).outcome?.ok === true, `approved card ${cardId} outcome`);
    } else {
      await until(() => cardPart(cardId).state === 'answered', `rejected card ${cardId} answered`);
    }
  };

  const reviewObs = async (filter: { model?: string; limit?: number } = {}) => {
    const res = await entry.invoke('profiles.evidence', { source: 'review', limit: 200, ...filter }) as {
      sources: Record<string, boolean>;
      observations: Observation[];
    };
    return res;
  };

  const waitForObs = async (predicate: (list: Observation[]) => boolean, label: string) => {
    await until(() => predicate(indexedReviews(t)), label);
    return (await reviewObs()).observations;
  };

  // ── 1. Plan P1: relayed by Bob (gpt-6.2-sol) from domainTopic -> Ann (claude-opus-5-5) in workTopic ──
  const demandMsg1 = t.say(domainTopic.id, '实现模块一，边界要清晰').message;
  const plan1 = await entry.invoke('plans.note', {
    title: '模块一', message: demandMsg1.id,
  }, caller(bob, domainTopic.id)) as { id: string };
  await entry.invoke('plans.start', {
    id: plan1.id, topic: workTopic.id, member: '@ann',
  }, caller(bob, domainTopic.id));

  // Commit C1 on branch c1 -> approved first-pass by Bob WITH highlight.
  repo.git('switch', '-c', 'c1', repo.base);
  const c1 = repo.commit('m1.txt', 'module 1\n');
  const cardC1 = await submitReview(ann, { commit: c1, plan: plan1.id, reviewer: '@bob' });
  await signCard(cardC1, bob, true, '结构清晰', { tests: 'passed', highlight: '边界划分清晰' });

  const afterC1 = await waitForObs(
    (list) => list.some((o) => o.id === `review:${cardC1}:highlight:${bob.id}`),
    'C1 highlight recorded',
  );
  const c1Sub = afterC1.find((o) => o.id === `review:${cardC1}:submission`)!;
  assert.equal(c1Sub.member, ann.id);
  assert.equal(c1Sub.model, 'claude-opus-5-5');
  assert.equal(c1Sub.domain, domainTopic.id);
  assert.equal(c1Sub.meta?.submitted, true);
  assert.equal(c1Sub.meta?.firstPassApproved, true);
  assert.equal(c1Sub.meta?.reviewerTestsPassed, true);

  const c1Highlight = afterC1.find((o) => o.id === `review:${cardC1}:highlight:${bob.id}`)!;
  assert.equal(c1Highlight.sign, '+');
  assert.equal(c1Highlight.model, 'claude-opus-5-5');
  assert.equal(c1Highlight.note, '边界划分清晰');
  assert.equal(c1Highlight.workId, cardC1);
  assert.deepEqual(c1Highlight.judge, { member: bob.id, model: 'gpt-6.2-sol' });

  // As the hook reports it: Git holds the lock of main while it asks.
  const prepared = async (update: object) => {
    const lock = join(repo.dir, '.git/refs/heads/main.lock');
    writeFileSync(lock, '');
    try { await entry.invoke('review.updated', { dir: repo.dir, phase: 'prepared', ...update }); } finally { rmSync(lock); }
  };
  // Merge C1 WITH review.intent by Geo (gemini-4-neon) -> merger model is recorded from intent turnId.
  const intentC1 = await entry.invoke('review.intent', {
    dir: repo.dir, old: repo.base, new: c1,
  }, caller(geo)) as { id: string; token: string };
  await prepared({ old: repo.base, new: c1, transaction: '101', token: intentC1.token });
  repo.git('switch', 'main');
  repo.gitWithEnv({ GIT_REFLOG_ACTION: `hostlet-review:${intentC1.id}` }, 'merge', '--ff-only', c1);
  await entry.invoke('review.updated', {
    dir: repo.dir, old: repo.base, new: c1, phase: 'committed', transaction: '101', token: intentC1.token,
  });

  const afterMerge1 = await waitForObs(
    (list) => list.some((o) => o.id.startsWith(`review:${cardC1}:merged:`)),
    'C1 merged receipt recorded',
  );
  const merge1 = afterMerge1.find((o) => o.id.startsWith(`review:${cardC1}:merged:`))!;
  assert.equal(merge1.role, '发起合入');
  assert.equal(merge1.member, geo.id);
  assert.equal(merge1.model, 'gemini-4-neon');

  // ── 2. Plan P2: NO handoff step (无独立转述) + plain approval WITHOUT highlight + manual merge WITHOUT turnId ──
  const demandMsg2 = t.say(workTopic.id, '实现模块二').message;
  const plan2 = await entry.invoke('plans.note', {
    title: '模块二', message: demandMsg2.id,
  }, caller(ann)) as { id: string };

  repo.git('switch', '-c', 'c2', c1);
  const c2 = repo.commit('m2.txt', 'module 2\n');
  const cardC2 = await submitReview(ann, { commit: c2, plan: plan2.id, reviewer: '@geo' });
  await signCard(cardC2, geo, true, '看着没问题', { tests: 'passed' });

  const afterC2 = await waitForObs(
    (list) => list.some((o) => o.id === `review:${cardC2}:submission`),
    'C2 plain approval recorded',
  );
  const c2Sub = afterC2.find((o) => o.id === `review:${cardC2}:submission`)!;
  assert.equal(c2Sub.meta?.relayer, '无独立转述');
  assert.equal(c2Sub.meta?.firstPassApproved, true);
  assert.equal(afterC2.some((o) => o.id.startsWith(`review:${cardC2}:highlight:`)), false);

  // Plain approval without highlight MUST NOT support '擅长' in profiles.write.
  await assert.rejects(
    () => entry.invoke('profiles.write', {
      model: 'claude-opus-5-5',
      baseVersion: 1,
      lines: {
        strengths: [{ text: '模块划分清晰', role: '实现', domain: domainTopic.id, evidence: [c1Highlight.id, c2Sub.id] }],
        cautions: [],
        review: [],
      },
    }, caller(bob)),
    /正面观察/,
  );

  // Manual merge of C2 WITHOUT review.intent -> review.merged has no turnId -> merger model is null (unknown).
  await prepared({ old: c1, new: c2, transaction: '102' });
  repo.git('switch', 'main');
  repo.git('merge', '--ff-only', c2);
  await entry.invoke('review.updated', {
    dir: repo.dir, old: c1, new: c2, phase: 'committed', transaction: '102',
  });
  const afterMerge2 = await waitForObs(
    (list) => list.some((o) => o.id.startsWith(`review:${cardC2}:merged:`)),
    'C2 manual merge recorded',
  );
  const merge2 = afterMerge2.find((o) => o.id.startsWith(`review:${cardC2}:merged:`))!;
  assert.equal(merge2.role, '发起合入');
  assert.equal(merge2.member, 'unknown');
  assert.equal(merge2.model, null);

  // ── 3. Proxy submission (代交) & Reassignment (转派) ──
  const demandMsg3 = t.say(domainTopic.id, '实现模块三').message;
  const plan3 = await entry.invoke('plans.note', {
    title: '模块三', message: demandMsg3.id,
  }, caller(bob, domainTopic.id)) as { id: string };
  await entry.invoke('plans.start', {
    id: plan3.id, topic: workTopic.id, member: '@ann',
  }, caller(bob, domainTopic.id));

  // Eve submits on Ann's assigned plan (proxy!) -> implementer MUST be unknown (model: null), NOT Eve!
  repo.git('switch', '-c', 'c3-proxy', c2);
  const c3Proxy = repo.commit('m3-proxy.txt', 'proxy work\n');
  const cardProxy = await submitReview(eve, { commit: c3Proxy, plan: plan3.id, reviewer: '@bob' });
  await signCard(cardProxy, bob, false, '漏测边界', { tests: 'failed', reason: '漏测试', stage: '实现' });

  const afterProxy = await waitForObs(
    (list) => list.some((o) => o.id === `review:${cardProxy}:reject:${bob.id}`),
    'proxy rejection recorded',
  );
  const proxyReject = afterProxy.find((o) => o.id === `review:${cardProxy}:reject:${bob.id}`)!;
  assert.equal(proxyReject.member, 'unknown');
  assert.equal(proxyReject.model, null);

  // Reassign plan3 to Geo -> Geo submits and gets rejected -> attributed to Geo (gemini-4-neon), not Ann.
  await entry.invoke('plans.set', { id: plan3.id, member: '@geo' }, caller(bob, domainTopic.id));
  repo.git('switch', '-c', 'c3-geo', c2);
  const c3Geo = repo.commit('m3-geo.txt', 'geo work\n');
  const cardReassigned = await submitReview(geo, { commit: c3Geo, plan: plan3.id, reviewer: '@bob', supersedes: cardProxy });
  await signCard(cardReassigned, bob, false, '有空指针缺陷', { tests: 'failed', reason: '缺陷', stage: '实现' });

  const afterReassigned = await waitForObs(
    (list) => list.some((o) => o.id === `review:${cardReassigned}:reject:${bob.id}`),
    'reassigned rejection recorded',
  );
  const reassignedReject = afterReassigned.find((o) => o.id === `review:${cardReassigned}:reject:${bob.id}`)!;
  assert.equal(reassignedReject.member, geo.id);
  assert.equal(reassignedReject.model, 'gemini-4-neon');
  assert.equal(reassignedReject.workId, cardProxy); // Supersedes chain shares root card workId!

  // ── 4. Rejection staging: 转述 (missing source -> fallback 实现, valid source -> relayer), 需求, 未知, 无独立转述 ──
  // 4a. stage: 转述 WITHOUT source -> falls back to 实现 (Ann).
  repo.git('switch', '-c', 'rej-nosrc', c2);
  const cRejNoSrc = repo.commit('rej1.txt', 'rej1\n');
  const cardRejNoSrc = await submitReview(ann, { commit: cRejNoSrc, plan: plan1.id, reviewer: '@geo' });
  await signCard(cardRejNoSrc, geo, false, '说不清出处', { tests: 'passed', reason: '需求理解偏', stage: '转述' });

  // 4b. stage: 转述 WITH valid source -> attributed to relayer Bob (gpt-6.2-sol)!
  repo.git('switch', '-c', 'rej-relay', c2);
  const cRejRelay = repo.commit('rej2.txt', 'rej2\n');
  const cardRejRelay = await submitReview(ann, { commit: cRejRelay, plan: plan1.id, reviewer: '@geo' });
  await signCard(cardRejRelay, geo, false, '交办把边界条件漏写了', {
    tests: 'passed', reason: '需求理解偏', stage: '转述', source: demandMsg1.id,
  });

  // 4c. stage: 需求 WITH valid source -> neutral demand fact, no model blamed.
  repo.git('switch', '-c', 'rej-demand', c2);
  const cRejDemand = repo.commit('rej3.txt', 'rej3\n');
  const cardRejDemand = await submitReview(ann, { commit: cRejDemand, plan: plan1.id, reviewer: '@geo' });
  await signCard(cardRejDemand, geo, false, '原需求本身冲突', {
    tests: 'passed', reason: '需求理解偏', stage: '需求', source: demandMsg1.id,
  });

  // 4d. stage: 未知 -> neutral fact, no model blamed.
  repo.git('switch', '-c', 'rej-unknown', c2);
  const cRejUnknown = repo.commit('rej4.txt', 'rej4\n');
  const cardRejUnknown = await submitReview(ann, { commit: cRejUnknown, plan: plan1.id, reviewer: '@geo' });
  await signCard(cardRejUnknown, geo, false, '原因尚不确定', {
    tests: 'passed', reason: '其他', stage: '未知',
  });

  // 4e. stage: 转述 on plan2 (无独立转述) WITH valid source -> member '无独立转述', model: null.
  repo.git('switch', '-c', 'rej-norelay', c2);
  const cRejNoRelay = repo.commit('rej5.txt', 'rej5\n');
  const cardRejNoRelay = await submitReview(ann, { commit: cRejNoRelay, plan: plan2.id, reviewer: '@geo' });
  await signCard(cardRejNoRelay, geo, false, '无独立转述', {
    tests: 'passed', reason: '需求理解偏', stage: '转述', source: demandMsg2.id,
  });

  const afterStaging = await waitForObs(
    (list) => list.some((o) => o.id === `review:${cardRejNoRelay}:reject:${geo.id}`),
    'all staging rejections recorded',
  );
  const obsNoSrc = afterStaging.find((o) => o.id === `review:${cardRejNoSrc}:reject:${geo.id}`)!;
  assert.equal(obsNoSrc.role, '实现');
  assert.equal(obsNoSrc.member, ann.id);
  assert.equal(obsNoSrc.model, 'claude-opus-5-5');
  assert.equal(obsNoSrc.sign, '-');

  const obsRelay = afterStaging.find((o) => o.id === `review:${cardRejRelay}:reject:${geo.id}`)!;
  assert.equal(obsRelay.role, '转述');
  assert.equal(obsRelay.member, bob.id);
  assert.equal(obsRelay.model, 'gpt-6.2-sol');
  assert.equal(obsRelay.sign, '-');
  assert.deepEqual(obsRelay.judge, { member: geo.id, model: 'gemini-4-neon' });

  const obsDemand = afterStaging.find((o) => o.id === `review:${cardRejDemand}:reject:${geo.id}`)!;
  assert.equal(obsDemand.role, '需求');
  assert.equal(obsDemand.member, 'owner');
  assert.equal(obsDemand.model, null);
  assert.equal(obsDemand.sign, '·');
  assert.equal(obsDemand.kind, '需求理解偏');

  const obsUnknown = afterStaging.find((o) => o.id === `review:${cardRejUnknown}:reject:${geo.id}`)!;
  assert.equal(obsUnknown.model, null);
  assert.equal(obsUnknown.sign, '·');
  assert.equal(obsUnknown.kind, '未知');

  const obsNoRelay = afterStaging.find((o) => o.id === `review:${cardRejNoRelay}:reject:${geo.id}`)!;
  assert.equal(obsNoRelay.member, '无独立转述');
  assert.equal(obsNoRelay.model, null);
  assert.equal(obsNoRelay.sign, '·');

  // ── 5. withdraw (void), supersedes (prior rejection kept, 2nd card not firstPass), revoke (drops approval & highlight) ──
  // 5a. withdraw -> void, produces ZERO observations.
  repo.git('switch', '-c', 'wd', c2);
  const cWd = repo.commit('wd.txt', 'withdraw\n');
  const cardWd = await submitReview(ann, { commit: cWd, plan: plan2.id, reviewer: '@bob' });
  await entry.invoke('cards.withdraw', { id: cardWd, note: '提错了提交' }, caller(ann));
  await until(() => cardPart(cardWd).state === 'closed', 'withdrawn card closed');

  // 5b. supersedes: R1 rejected -> R2 supersedes R1 and approved -> R1 rejection still counts, R2 is NOT firstPassApproved.
  repo.git('switch', '-c', 'sup1', c2);
  const cSup1 = repo.commit('sup1.txt', 'v1\n');
  const cardSup1 = await submitReview(ann, { commit: cSup1, plan: plan2.id, reviewer: '@bob' });
  await signCard(cardSup1, bob, false, '过度防御', { tests: 'passed', reason: '过度防御', stage: '实现' });

  const cSup2 = repo.commit('sup1.txt', 'v2\n');
  const cardSup2 = await submitReview(ann, { commit: cSup2, plan: plan2.id, reviewer: '@bob', supersedes: cardSup1 });
  await signCard(cardSup2, bob, true, '修干净了', { tests: 'passed', highlight: '重构到位' });

  const afterSup = await waitForObs(
    (list) => list.some((o) => o.id === `review:${cardSup2}:highlight:${bob.id}`),
    'supersedes chain recorded',
  );
  assert.equal(afterSup.some((o) => o.id.includes(cardWd)), false, 'withdrawn card must produce zero observations');
  assert.ok(afterSup.some((o) => o.id === `review:${cardSup1}:reject:${bob.id}` && o.kind === '过度防御'));
  const sup2Sub = afterSup.find((o) => o.id === `review:${cardSup2}:submission`)!;
  assert.equal(sup2Sub.workId, cardSup1);
  assert.equal(sup2Sub.meta?.firstPassApproved, undefined); // NOT first-pass!
  assert.equal(sup2Sub.meta?.reviewerTestsPassed, true);

  // 5c. revoke: V1 approved with highlight -> live recorded -> then review.revoke -> approval & highlight removed live!
  repo.git('switch', '-c', 'rev-card', c2);
  const cRev = repo.commit('rev.txt', 'rev\n');
  const cardRev = await submitReview(ann, { commit: cRev, plan: plan2.id, reviewer: '@bob' });
  await signCard(cardRev, bob, true, '先通过', { tests: 'passed', highlight: '简洁' });
  await waitForObs((list) => list.some((o) => o.id === `review:${cardRev}:highlight:${bob.id}`), 'V1 highlight live');

  await entry.invoke('review.revoke', { card: cardRev, text: '发现漏测，撤销通过' }, caller(bob));
  const afterRevoke = await waitForObs(
    (list) => !list.some((o) => o.id === `review:${cardRev}:highlight:${bob.id}`),
    'revoked highlight removed live',
  );
  const revSub = afterRevoke.find((o) => o.id === `review:${cardRev}:submission`)!;
  assert.equal(revSub.kind, 'revoked');
  assert.equal(revSub.meta?.firstPassApproved, undefined);
  assert.equal(revSub.meta?.reviewerTestsPassed, undefined);
  assert.equal(afterRevoke.filter((o) => o.id.startsWith(`review:${cardRev}:`)).length, 1, 'no extra observation for revocation');

  // ── 6. Post-merge fixes (`fixes`): unapproved ignored; 实现 (missed=false vs missed=true), 转述, 需求, 未知 ──
  // 6a. Unapproved (rejected) fix card -> ZERO fix blame recorded.
  repo.git('switch', '-c', 'fix-rej', c2);
  const cFixRej = repo.commit('fix-rej.txt', 'bad fix\n');
  const cardFixRej = await submitReview(ann, {
    commit: cFixRej, plan: plan1.id, reviewer: '@geo',
    fixes: { commit: c1, stage: '实现', missed: true },
  });
  await signCard(cardFixRej, geo, false, '没修对', { tests: 'failed', reason: '缺陷', stage: '实现' });

  // 6b. Approved fix: stage=实现, missed=false -> 实现·事后 on Ann, NO 复核·漏检 on Bob!
  repo.git('switch', '-c', 'fix-nomiss', c2);
  const cFixNoMiss = repo.commit('fix-nomiss.txt', 'fix1\n');
  const cardFixNoMiss = await submitReview(ann, {
    commit: cFixNoMiss, plan: plan1.id, reviewer: '@geo',
    fixes: { commit: c1, stage: '实现', missed: false },
  });
  await signCard(cardFixNoMiss, geo, true, '修好了', { tests: 'passed' });

  // 6c. Approved fix: stage=实现, missed=true -> 实现·事后 on Ann AND 复核·漏检 on Bob!
  repo.git('switch', '-c', 'fix-missed', c2);
  const cFixMissed = repo.commit('fix-missed.txt', 'fix2\n');
  const cardFixMissed = await submitReview(ann, {
    commit: cFixMissed, plan: plan1.id, reviewer: '@geo',
    fixes: { commit: c1, stage: '实现', missed: true },
  });
  await signCard(cardFixMissed, geo, true, '确认原复核应发现', { tests: 'passed' });

  // 6d. Approved fix: stage=转述 with valid source -> 转述·事后 on Bob (relayer of C1)!
  repo.git('switch', '-c', 'fix-relay', c2);
  const cFixRelay = repo.commit('fix-relay.txt', 'fix3\n');
  const cardFixRelay = await submitReview(ann, {
    commit: cFixRelay, plan: plan1.id, reviewer: '@geo',
    fixes: { commit: c1, stage: '转述', source: demandMsg1.id },
  });
  await signCard(cardFixRelay, geo, true, '交办偏差已修', { tests: 'passed' });

  // 6e. Approved fix: stage=需求 with valid source -> ZERO blame!
  repo.git('switch', '-c', 'fix-demand', c2);
  const cFixDemand = repo.commit('fix-demand.txt', 'fix4\n');
  const cardFixDemand = await submitReview(ann, {
    commit: cFixDemand, plan: plan1.id, reviewer: '@geo',
    fixes: { commit: c1, stage: '需求', source: demandMsg1.id },
  });
  await signCard(cardFixDemand, geo, true, '按新需求调整', { tests: 'passed' });

  // 6f. Approved fix: stage=未知 -> neutral 事后修复 fact only, no blame / no 漏检!
  repo.git('switch', '-c', 'fix-unknown', c2);
  const cFixUnknown = repo.commit('fix-unknown.txt', 'fix5\n');
  const cardFixUnknown = await submitReview(ann, {
    commit: cFixUnknown, plan: plan1.id, reviewer: '@geo',
    fixes: { commit: c1, stage: '未知', missed: true },
  });
  await signCard(cardFixUnknown, geo, true, '环境变动', { tests: 'passed' });

  const afterFixes = await waitForObs(
    (list) => list.some((o) => o.id === `review:${cardFixUnknown}:fix:unknown`),
    'all fix scenarios recorded',
  );

  // Unapproved fix produces no fix blame.
  assert.equal(afterFixes.some((o) => o.id.startsWith(`review:${cardFixRej}:fix:`)), false);

  // missed=false produces 实现·事后 on Ann, NO 复核·漏检 on Bob.
  const noMissImpl = afterFixes.find((o) => o.id === `review:${cardFixNoMiss}:fix:impl`)!;
  assert.equal(noMissImpl.member, ann.id);
  assert.equal(noMissImpl.model, 'claude-opus-5-5');
  assert.equal(noMissImpl.role, '实现');
  assert.equal(noMissImpl.kind, '事后');
  assert.equal(noMissImpl.sign, '-');
  assert.equal(afterFixes.some((o) => o.id.startsWith(`review:${cardFixNoMiss}:fix:missed:`)), false);

  // missed=true produces 实现·事后 on Ann AND 复核·漏检 on Bob.
  const missedImpl = afterFixes.find((o) => o.id === `review:${cardFixMissed}:fix:impl`)!;
  assert.equal(missedImpl.member, ann.id);
  assert.equal(missedImpl.model, 'claude-opus-5-5');
  const missedRev = afterFixes.find((o) => o.id === `review:${cardFixMissed}:fix:missed:${bob.id}`)!;
  assert.equal(missedRev.member, bob.id);
  assert.equal(missedRev.model, 'gpt-6.2-sol');
  assert.equal(missedRev.role, '复核');
  assert.equal(missedRev.kind, '漏检');
  assert.equal(missedRev.sign, '-');
  assert.deepEqual(missedRev.judge, { member: geo.id, model: 'gemini-4-neon' });

  // stage=转述 fix blames relayer Bob.
  const relayFix = afterFixes.find((o) => o.id === `review:${cardFixRelay}:fix:relay`)!;
  assert.equal(relayFix.member, bob.id);
  assert.equal(relayFix.model, 'gpt-6.2-sol');
  assert.equal(relayFix.role, '转述');
  assert.equal(relayFix.kind, '事后');
  assert.equal(relayFix.sign, '-');

  // stage=需求 fix produces zero fix blame.
  assert.equal(afterFixes.some((o) => o.id.startsWith(`review:${cardFixDemand}:fix:`)), false);

  // stage=未知 fix produces neutral fact only, no 漏检 even if missed was passed.
  const unknownFix = afterFixes.find((o) => o.id === `review:${cardFixUnknown}:fix:unknown`)!;
  assert.equal(unknownFix.model, null);
  assert.equal(unknownFix.sign, '·');
  assert.equal(unknownFix.kind, '事后修复');
  assert.equal(afterFixes.some((o) => o.id.startsWith(`review:${cardFixUnknown}:fix:missed:`)), false);

  // ── 7. Clear the observation index and run profiles.rebuild -> review observations match live 100%! ──
  const liveReviewSnapshot = [...afterFixes].sort((a, b) => a.id.localeCompare(b.id));
  withIndex(t, (store) => store.replaceAllObservations(new Map()));
  assert.deepEqual(indexedReviews(t), []);
  await entry.invoke('profiles.rebuild', { since: 0 });
  const rebuiltReviewSnapshot = [...(await reviewObs()).observations].sort((a, b) => a.id.localeCompare(b.id));
  assert.deepEqual(rebuiltReviewSnapshot, liveReviewSnapshot);
  assert.deepEqual(indexedReviews(t).sort((a, b) => a.id.localeCompare(b.id)), liveReviewSnapshot);
});

test('model-profiles attaches to review live when software-dev is installed without restarting model-profiles', { timeout: 120_000 }, async (suite) => {
  const repo = createReviewFixtureRepo();
  const t = await devHost({ install: false });
  const resume = pauseTurnInput(t);
  suite.after(async () => {
    resume();
    await t.close();
  });

  const entry = t.host.runtime.get('entry');
  const cards = t.host.runtime.get('cards');
  const models = t.host.runtime.get('models');

  // Start without the plugin.
  const before = await entry.invoke('profiles.evidence', { source: 'turn' }) as { sources: Record<string, boolean> };
  assert.equal(before.sources.review, false);

  // Dynamically enable review plugin WITHOUT reloading/restarting model-profiles!
  await installDev(t);
  const afterEnable = await entry.invoke('profiles.evidence', { source: 'turn' }) as { sources: Record<string, boolean> };
  assert.equal(afterEnable.sources.review, true);

  const topic = t.topics.create({ title: 'Dynamic Review', refs: [{ path: repo.dir }] });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const modelMap: Record<string, string> = { [ann.id]: 'claude-opus-5-5', [bob.id]: 'gpt-6.2-sol' };
  await entry.invoke('profiles.write', { model: 'claude-opus-5-5', baseVersion: 0, families: ['anthropic'] });
  await entry.invoke('profiles.write', { model: 'gpt-6.2-sol', baseVersion: 0, families: ['openai'] });
  Object.assign(models, {
    memberModel: (id: string) => ({ model: modelMap[id] ?? null, turnId: `t_${id}`, at: Date.now() }),
    turnModel: (turnId: string) => {
      const m = t.a2a.live(topic.id).find((r) => r.turnId === turnId)?.memberId
        ?? t.a2a.turns(topic.id).find((r) => r.id === turnId)?.memberId;
      return m ? (modelMap[m] ?? null) : null;
    },
  });

  t.say(topic.id, `${mention(ann.handle)} ${mention(bob.handle)} 开始`);
  await until(() => t.a2a.live(topic.id).length === 2, 'live turns ready');

  const src = t.say(topic.id, '动态启用复核后提审').message;
  const plan = await entry.invoke('plans.note', { title: '动态接入', message: src.id }, { member: ann, topicId: topic.id }) as { id: string };
  repo.git('switch', '-c', 'dyn', repo.base);
  const sha = repo.commit('dyn.txt', 'dynamic\n');
  await entry.say('review.request', {
    dir: repo.dir, branch: 'main', commit: sha, plan: plan.id, reviewer: '@bob',
  }, { member: ann, topicId: topic.id, why: '动态复核测试' });
  const cardId = cards.pending({ topicId: topic.id }).at(-1)!.id;
  const card = cards.get(cardId)!.parts.find((p): p is Card & { type: 'card' } => p.type === 'card')!;
  await entry.invoke('cards.answer', {
    id: cardId, rev: card.rev, approved: true, text: '通过', values: { tests: 'passed', highlight: '热接入成功' },
  }, { member: bob, topicId: topic.id });

  await until(() => {
    const list = indexedReviews(t);
    return list.some((o) => o.id === `review:${cardId}:highlight:${bob.id}`);
  }, 'review observation ingested live after dynamic enable');
  const dynEvidence = await entry.invoke('profiles.evidence', { model: 'claude-opus-5-5', source: 'review' }) as {
    sources: Record<string, boolean>;
    observations: Observation[];
  };
  assert.equal(dynEvidence.sources.review, true);
  assert.ok(dynEvidence.observations.some((o) => o.id === `review:${cardId}:highlight:${bob.id}`));
});

test('review source syncs missed reviews on startup without manual rebuild and ignores highlights on rejected cards', { timeout: 120_000 }, async (suite) => {
  const repo = createReviewFixtureRepo();
  const t = await devHost();
  const resume = pauseTurnInput(t);
  suite.after(async () => {
    resume();
    await t.close();
  });

  const entry = t.host.runtime.get('entry');
  const cards = t.host.runtime.get('cards');
  const models = t.host.runtime.get('models');

  const topic = t.topics.create({ title: 'Startup Sync', refs: [{ path: repo.dir }] });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' });
  const bob = t.members.save({ name: 'Bob', handle: 'bob', adapter: 'echo' });
  const geo = t.members.save({ name: 'Geo', handle: 'geo', adapter: 'echo' });
  const modelMap: Record<string, string> = {
    [ann.id]: 'claude-opus-5-5',
    [bob.id]: 'gpt-6.2-sol',
    [geo.id]: 'gemini-4-neon',
  };
  const familyTag: Record<string, string[]> = {
    'claude-opus-5-5': ['anthropic'],
    'gpt-6.2-sol': ['openai'],
    'gemini-4-neon': ['google'],
  };
  t.registerFamilyResolver((m) => familyTag[m]);
  Object.assign(models, {
    memberModel: (id: string) => ({ model: modelMap[id] ?? null, turnId: `t_${id}`, at: Date.now() }),
    turnModel: (turnId: string) => {
      const m = t.a2a.live(topic.id).find((r) => r.turnId === turnId)?.memberId
        ?? t.a2a.turns(topic.id).find((r) => r.id === turnId)?.memberId;
      return m ? (modelMap[m] ?? null) : null;
    },
  });

  t.say(topic.id, `${mention(ann.handle)} ${mention(bob.handle)} ${mention(geo.handle)} 开始`);
  await until(() => t.a2a.live(topic.id).length === 3, 'live turns ready');

  // 1. Disable model-profiles, settle a review while it is disabled, then re-enable model-profiles.
  await entry.invoke('host.plugin_switch', { name: 'model-profiles', action: 'disable' });

  const src = t.say(topic.id, '插件停用期间产生的复核').message;
  const plan = await entry.invoke('plans.note', { title: '停用期复核', message: src.id }, { member: ann, topicId: topic.id }) as { id: string };
  repo.git('switch', '-c', 'offline-review', repo.base);
  const sha = repo.commit('offline.txt', 'created while disabled\n');
  await entry.say('review.request', {
    dir: repo.dir, branch: 'main', commit: sha, plan: plan.id, reviewer: '@bob',
  }, { member: ann, topicId: topic.id, why: '停用期间交单' });
  const cardId = cards.pending({ topicId: topic.id }).at(-1)!.id;
  const card = cards.get(cardId)!.parts.find((p): p is Card & { type: 'card' } => p.type === 'card')!;
  await entry.invoke('cards.answer', {
    id: cardId, rev: card.rev, approved: true, text: '通过', values: { tests: 'passed', highlight: '停用期间签名通过' },
  }, { member: bob, topicId: topic.id });
  await until(() => (cards.get(cardId)!.parts[0] as Card).outcome?.ok === true, 'offline review settled');

  // Re-enable model-profiles -> MUST sync automatically without calling profiles.rebuild!
  await entry.invoke('host.plugin_switch', { name: 'model-profiles', action: 'enable' });
  await until(() => {
    const list = indexedReviews(t);
    return list.some((o) => o.id === `review:${cardId}:highlight:${bob.id}`);
  }, 'review settled while disabled is synced automatically on startup');

  const synced = await entry.invoke('profiles.evidence', { model: 'claude-opus-5-5', source: 'review' }) as {
    observations: Observation[];
  };
  assert.ok(synced.observations.some((o) => o.id === `review:${cardId}:submission` && o.meta?.firstPassApproved === true));
  assert.ok(synced.observations.some((o) => o.id === `review:${cardId}:highlight:${bob.id}` && o.sign === '+'));

  // 2. An approving signature with highlight on an overall-rejected card MUST NOT emit a positive observation.
  const reviewSvc = t.host.runtime.get('review');
  const now = Date.now();
  const rejectedWithPartialApprove: ReviewRecord = {
    dir: repo.dir,
    repo: 'repo-partial',
    branch: 'main',
    commit: '1'.repeat(40),
    plan: plan.id,
    reviewer: bob.id,
    card: 'msg_rejected_mixed',
    author: ann.id,
    topicId: topic.id,
    turnId: t.a2a.live(topic.id).find((r) => r.memberId === ann.id)!.turnId,
    at: now - 1000,
    source: { message: `chat-${topic.id}/${src.id}` },
    status: 'rejected',
    signatures: [
      {
        by: bob.id, at: now - 900,
        turnId: t.a2a.live(topic.id).find((r) => r.memberId === bob.id)!.turnId,
        approved: true, text: '局部不错', values: { tests: 'passed', highlight: '不该计入正面' },
      },
      {
        by: geo.id, at: now - 800,
        turnId: t.a2a.live(topic.id).find((r) => r.memberId === geo.id)!.turnId,
        approved: false, text: '整体有缺陷', values: { tests: 'failed', reason: '缺陷', stage: '实现' },
      },
    ],
    updates: [],
  };
  Object.assign(reviewSvc, {
    list() {
      return { items: [rejectedWithPartialApprove], next: null };
    },
  });
  await entry.invoke('profiles.rebuild', { since: 0 });
  const mixed = await entry.invoke('profiles.evidence', { model: 'claude-opus-5-5', source: 'review' }) as {
    observations: Observation[];
  };
  assert.equal(mixed.observations.some((o) => o.id.startsWith('review:msg_rejected_mixed:highlight:')), false);
  assert.ok(mixed.observations.some((o) => o.id === `review:msg_rejected_mixed:reject:${geo.id}` && o.sign === '-'));
});

test('cold-start bootstrap and composite model family tagging unblock cross-family review and persist across reload', { timeout: 120_000 }, async (suite) => {
  const repo = createReviewFixtureRepo();
  const t = await devHost();
  const resume = pauseTurnInput(t);
  suite.after(async () => {
    resume();
    await t.close();
  });

  const entry = t.host.runtime.get('entry');
  const cards = t.host.runtime.get('cards');
  const models = t.host.runtime.get('models');
  const profiles = t.host.runtime.get('modelProfiles');
  const topic = t.topics.create({ title: 'Composite Model Review', refs: [{ path: repo.dir }] });

  const pinion = t.members.save({ name: 'Pinion', handle: 'pinion', adapter: 'echo' });
  const clay = t.members.save({ name: 'Clay', handle: 'clay', adapter: 'echo' });
  const sprocket = t.members.save({ name: 'Sprocket', handle: 'sprocket', adapter: 'echo' });
  const dex = t.members.save({ name: 'Dex', handle: 'dex', adapter: 'echo' });
  const pollux = t.members.save({ name: 'Pollux', handle: 'pollux', adapter: 'echo' });

  const fusionModel = 'fusion-claude-opus-5-5-medium-sidekick-swe-2-1-medium';
  const modelMap: Record<string, string> = {
    [pinion.id]: fusionModel,
    [clay.id]: 'claude-opus-5-5',
    [sprocket.id]: 'swe-2-high',
    [dex.id]: 'gpt-6.2-sol',
    [pollux.id]: 'gemini-4-neon',
  };
  const memberOfTurn = (turnId: string) => t.a2a.live(topic.id).find((r) => r.turnId === turnId)?.memberId
    ?? t.a2a.turns(topic.id).find((r) => r.id === turnId)?.memberId;
  Object.assign(models, {
    memberModel: (id: string) => ({ model: modelMap[id] ?? null, turnId: `t_${id}`, at: Date.now() }),
    turnModel: (turnId: string) => {
      const m = memberOfTurn(turnId);
      return m ? (modelMap[m] ?? null) : null;
    },
  });

  // Start live turns for review.request / cards.answer.
  t.say(topic.id, [pinion, clay, sprocket, dex, pollux].map((m) => mention(m.handle)).join(' ') + ' 联调复核');
  await until(() => t.a2a.live(topic.id).length === 5, 'all 5 live turns ready');

  // 0. Empty home starts with ZERO hardcoded model families -> cold-start bootstrap first 3 base models!
  assert.deepEqual(models.familiesOf('claude-opus-5-5'), []);
  assert.deepEqual(models.familiesOf('gpt-6.2-sol'), []);
  assert.deepEqual(models.familiesOf('gemini-4-neon'), []);

  // Bootstrap claude-opus-5-5 (self-proposed by clay, confirmed by dex + pollux using 2 distinct models).
  await entry.invoke('profiles.write', { model: 'claude-opus-5-5', baseVersion: 0, families: ['anthropic'] }, { member: clay, topicId: topic.id });
  assert.deepEqual(models.familiesOf('claude-opus-5-5'), []);
  await entry.invoke('profiles.write', { model: 'claude-opus-5-5', baseVersion: 1, families: ['anthropic'] }, { member: dex, topicId: topic.id });
  assert.deepEqual(models.familiesOf('claude-opus-5-5'), []);
  await entry.invoke('profiles.write', { model: 'claude-opus-5-5', baseVersion: 2, families: ['anthropic'] }, { member: pollux, topicId: topic.id });
  assert.deepEqual(models.familiesOf('claude-opus-5-5'), ['anthropic']);

  // Bootstrap gpt-6.2-sol (confirmed by clay + pollux -> host now has 2 mutually disjoint verified families!).
  await entry.invoke('profiles.write', { model: 'gpt-6.2-sol', baseVersion: 0, families: ['openai'] }, { member: clay, topicId: topic.id });
  await entry.invoke('profiles.write', { model: 'gpt-6.2-sol', baseVersion: 1, families: ['openai'] }, { member: pollux, topicId: topic.id });
  assert.deepEqual(models.familiesOf('gpt-6.2-sol'), ['openai']);

  // Steady state active: tag gemini-4-neon via 2 verified cross-family members (clay anthropic + dex openai).
  await entry.invoke('profiles.write', { model: 'gemini-4-neon', baseVersion: 0, families: ['google'] }, { member: clay, topicId: topic.id });
  await entry.invoke('profiles.write', { model: 'gemini-4-neon', baseVersion: 1, families: ['google'] }, { member: dex, topicId: topic.id });
  assert.deepEqual(models.familiesOf('gemini-4-neon'), ['google']);

  const src = t.say(topic.id, '修复复合模型跨系列复核').message;
  const plan = await entry.invoke('plans.note', { title: '复合模型复核', message: src.id }, { member: pinion, topicId: topic.id }) as { id: string };
  repo.git('switch', '-c', 'fusion-fix', repo.base);
  const sha = repo.commit('fusion.txt', 'hello\n');

  // 1. Before tagging: fusionModel has no verified families -> permissive fallback allows a different member,
  //    while self-nomination is still rejected.
  assert.deepEqual(models.familiesOf(fusionModel), []);
  await assert.rejects(
    () => entry.say('review.request', {
      dir: repo.dir, branch: 'main', commit: sha, plan: plan.id, reviewer: '@pinion',
    }, { member: pinion, topicId: topic.id, why: '不能点名自己' }),
    /不能为这件事签名/,
  );
  await entry.say('review.request', {
    dir: repo.dir, branch: 'main', commit: sha, plan: plan.id, reviewer: '@clay',
  }, { member: pinion, topicId: topic.id, why: '未知系列降级按不同成员放行' });
  const preTagCard = cards.pending({ topicId: topic.id }).at(-1)!.id;
  await entry.invoke('cards.withdraw', { id: preTagCard, note: '继续测试打标' }, { member: pinion, topicId: topic.id });

  // 2. Pinion self-initializes profile with proposed families -> pending, still NOT active in models.familiesOf!
  const v1 = await entry.invoke('profiles.write', {
    model: fusionModel,
    baseVersion: 0,
    families: ['anthropic', 'cognition'],
    lines: {
      strengths: [],
      cautions: [],
      review: [{ text: 'Claude Opus 5.5 + SWE-2.1 复合模型', evidence: [] }],
    },
  }, { member: pinion, topicId: topic.id }) as ProfileRecord;
  assert.equal(v1.version, 1);
  assert.deepEqual(v1.families, []);
  assert.deepEqual(v1.pendingFamilies?.families, ['anthropic', 'cognition']);
  assert.equal(v1.pendingFamilies?.confirmers.length, 0);
  assert.deepEqual(models.familiesOf(fusionModel), []);

  // Pending tags do not take effect before 2 confirmations: Clay is not yet blocked as overlapping anthropic.
  await entry.say('review.request', {
    dir: repo.dir, branch: 'main', commit: sha, plan: plan.id, reviewer: '@clay',
  }, { member: pinion, topicId: topic.id, why: '待确认标签尚未生效' });
  const pendingTagCard = cards.pending({ topicId: topic.id }).at(-1)!.id;
  await entry.invoke('cards.withdraw', { id: pendingTagCard, note: '等待跨系列确认' }, { member: pinion, topicId: topic.id });

  // 3. Verifier #1 (Dex, openai) confirms families WITHOUT needing to resend lines -> still 1/2 pending.
  const v2 = await entry.invoke('profiles.write', {
    model: fusionModel,
    baseVersion: 1,
    families: ['anthropic', 'cognition'],
  }, { member: dex, topicId: topic.id }) as ProfileRecord;
  assert.equal(v2.version, 2);
  assert.deepEqual(v2.families, []);
  assert.equal(v2.pendingFamilies?.confirmers.length, 1);
  assert.deepEqual(v2.lines.review, v1.lines.review);
  assert.deepEqual(models.familiesOf(fusionModel), []);

  // 4. Verifier #2 (Pollux, google) confirms -> promoted to verified!
  const v3 = await entry.invoke('profiles.write', {
    model: fusionModel,
    baseVersion: 2,
    families: ['anthropic', 'cognition'],
  }, { member: pollux, topicId: topic.id }) as ProfileRecord;
  assert.equal(v3.version, 3);
  assert.deepEqual(v3.families, ['anthropic', 'cognition']);
  assert.deepEqual(v3.verifiedFamilies, ['anthropic', 'cognition']);
  assert.equal(v3.pendingFamilies, undefined);
  assert.deepEqual(models.familiesOf(fusionModel), ['anthropic', 'cognition']);

  // Owner directly tags swe-2-high as ['cognition'].
  const sweProfile = await entry.invoke('profiles.write', {
    model: 'swe-2-high',
    baseVersion: 0,
    families: ['cognition'],
  }) as ProfileRecord;
  assert.deepEqual(sweProfile.families, ['cognition']);
  assert.deepEqual(models.familiesOf('swe-2-high'), ['cognition']);

  // 5. Composite cross-family enforcement: Clay (anthropic) and Sprocket (cognition) are BOTH rejected!
  await assert.rejects(
    () => entry.say('review.request', {
      dir: repo.dir, branch: 'main', commit: sha, plan: plan.id, reviewer: '@clay',
    }, { member: pinion, topicId: topic.id, why: '点名同 anthropic 系列应被拒' }),
    /同属 anthropic 系列/,
  );
  await assert.rejects(
    () => entry.say('review.request', {
      dir: repo.dir, branch: 'main', commit: sha, plan: plan.id, reviewer: '@sprocket',
    }, { member: pinion, topicId: topic.id, why: '点名同 cognition 系列应被拒' }),
    /同属 cognition 系列/,
  );

  // 6. Disjoint family (Dex, openai) succeeds end-to-end through cards.answer and review.check!
  await entry.say('review.request', {
    dir: repo.dir, branch: 'main', commit: sha, plan: plan.id, reviewer: '@dex',
  }, { member: pinion, topicId: topic.id, why: '跨系列复核应放行' });
  const cardId = cards.pending({ topicId: topic.id }).at(-1)!.id;
  const card = cards.get(cardId)!.parts.find((p): p is Card & { type: 'card' } => p.type === 'card')!;
  await entry.invoke('cards.answer', {
    id: cardId, rev: card.rev, approved: true, text: '复合模型跨系列复核通过',
    values: { tests: 'passed', highlight: '边界清晰' },
  }, { member: dex, topicId: topic.id });
  await until(() => (cards.get(cardId)?.parts.find((p): p is Card & { type: 'card' } => p.type === 'card'))?.outcome?.ok === true, 'approved review outcome');
  const checked = await entry.invoke('review.check', { dir: repo.dir, branch: 'main', commit: sha }) as { ok: boolean };
  assert.equal(checked.ok, true);

  // 7. Wakeup picks an idle verified member from a disjoint family when pendingFamilies exists,
  //    and immediately wakes a second member from a mutually disjoint family once 1/2 confirms!
  const idleTopic = t.topics.create({ title: 'Idle Family Wakeup' });
  const nova = t.members.save({ name: 'Nova', handle: 'nova', adapter: 'echo' });
  const orion = t.members.save({ name: 'Orion', handle: 'orion', adapter: 'echo' });
  const now = Date.now();
  seedTurn(t, { id: 't_nova', topicId: idleTopic.id, memberId: nova.id, replyId: 'm_nova', model: 'gpt-6.2-sol', startedAt: now - 2000, endedAt: now - 1000 });
  seedTurn(t, { id: 't_orion', topicId: idleTopic.id, memberId: orion.id, replyId: 'm_orion', model: 'claude-opus-5-5', startedAt: now - 2000, endedAt: now - 1000 });
  modelMap[nova.id] = 'gpt-6.2-sol';
  modelMap[orion.id] = 'claude-opus-5-5';
  const pendingModel = 'fusion-claude-new-model';
  await entry.invoke('profiles.write', {
    model: pendingModel,
    baseVersion: 0,
    families: ['anthropic', 'cognition'],
    lines: { strengths: [], cautions: [], review: [{ text: '待确认自述', evidence: [] }] },
  }, { member: pinion, topicId: topic.id });
  const wake1 = await profiles.checkWakeup(now + 1000);
  const famWake1 = wake1.woke.find((item) => item.model === pendingModel && item.reason === 'family');
  assert.ok(famWake1, 'pendingFamilies should wake an independent cross-family verifier');
  const wake1Fams = models.familiesOf(modelMap[famWake1.memberId]);
  assert.ok(wake1Fams.length > 0 && !wake1Fams.includes('anthropic') && !wake1Fams.includes('cognition'),
    `verifier #1 must be disjoint from anthropic & cognition, got ${wake1Fams.join(',')}`);

  // Stage unchanged -> cooled down within 24h.
  const wakeCooldown = await profiles.checkWakeup(now + 2000);
  assert.ok(wakeCooldown.deferred.includes(pendingModel), 'same pending stage respects 24h cooldown');

  // Dex (openai) submits 1/2 confirmation -> stage advances -> immediately wakes a google member (pollux), skipping openai & anthropic!
  await entry.invoke('profiles.write', {
    model: pendingModel,
    baseVersion: 1,
    families: ['anthropic', 'cognition'],
  }, { member: dex, topicId: topic.id });
  const wake2 = await profiles.checkWakeup(now + 3000);
  const famWake2 = wake2.woke.find((item) => item.model === pendingModel && item.reason === 'family');
  assert.ok(famWake2, 'advancing from 0/2 to 1/2 should immediately wake a second disjoint verifier');
  assert.equal(famWake2.memberId, pollux.id, 'must pick google (pollux), skipping openai (dex/nova) and anthropic (clay/orion)');

  // 8. Verified tags persist across model-profiles reload and cleanly unregister on disable (zero hardcoded fallback)!
  await entry.invoke('host.plugin_reload', { name: 'model-profiles' });
  assert.deepEqual(models.familiesOf(fusionModel), ['anthropic', 'cognition']);
  assert.deepEqual(models.familiesOf('swe-2-high'), ['cognition']);

  // 8b. If saving profiles.json fails, verifiedTagsByModel must NOT diverge from disk!
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const pluginTopic = t.topics.list().find((item) => item.plugin === 'model-profiles')!;
    const dataDir = join(t.home, 'topics', pluginTopic.id, 'data');
    chmodSync(dataDir, 0o555);
    try {
      await assert.rejects(
        () => entry.invoke('profiles.write', {
          model: 'failed-persist-model',
          baseVersion: 0,
          families: ['new-vendor'],
        }),
        /EACCES|EPERM/,
      );
      assert.deepEqual(
        models.familiesOf('failed-persist-model'),
        [],
        'failed saveBook must not leak unpersisted family tags into memory',
      );
    } finally {
      chmodSync(dataDir, 0o755);
    }
  }

  await entry.invoke('host.plugin_switch', { name: 'model-profiles', action: 'disable' });
  assert.deepEqual(models.familiesOf(fusionModel), []);
  assert.deepEqual(models.familiesOf('claude-opus-5-5'), []);
});

