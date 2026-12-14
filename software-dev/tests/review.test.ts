import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';
import type { Card, Events, Member } from 'hostlet/sdk';
import { mention, pauseTurnInput, testDirectory, until } from '../../../hostlet/tests/helpers.ts';
import { devHost } from './dev-host.ts';

const exec = promisify(execFile);
const helper = realpathSync(new URL('../scripts/hooks/review-gate.mjs', import.meta.url));
// The merge script lives with the repository it verifies; this one is the sibling hostlet checkout's.
const mergeLoop = realpathSync(new URL('../../../hostlet/scripts/merge-loop.sh', import.meta.url));
const main = 'refs/heads/main';

function fixtureRepo() {
  const root = realpathSync(testDirectory('review-git-'));
  const dir = join(root, 'review repo');
  const remote = join(root, 'origin.git');
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  mkdirSync(dir);
  git('init', '--initial-branch=main');
  git('config', 'user.name', 'Review fixture');
  git('config', 'user.email', 'review@example.invalid');
  git('config', 'core.logAllRefUpdates', 'true');
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    type: 'commonjs',
    scripts: { typecheck: 'node --check src/main.ts', test: 'node --test src/main.ts' },
  }));
  const kit = join(dir, 'packages/adapter-kit');
  mkdirSync(kit, { recursive: true });
  writeFileSync(join(kit, 'package.json'), '{"name":"@hostlet/adapter-kit"}\n');
  writeFileSync(join(dir, '.gitignore'), 'node_modules/\n');
  mkdirSync(join(dir, 'node_modules/shared'), { recursive: true });
  writeFileSync(join(dir, 'node_modules/shared/marker'), 'shared directory');
  writeFileSync(join(dir, 'node_modules/.marker'), 'shared file');
  writeFileSync(join(dir, 'src/main.ts'), `
const assert = require('node:assert/strict');
const { readFileSync, realpathSync } = require('node:fs');
assert.equal(realpathSync.native('node_modules/@hostlet/adapter-kit'), realpathSync.native('packages/adapter-kit'));
assert.equal(readFileSync('node_modules/shared/marker', 'utf8'), 'shared directory');
assert.equal(readFileSync('node_modules/.marker', 'utf8'), 'shared file');
`.trimStart());
  git('add', 'src/main.ts', 'package.json', '.gitignore', 'packages/adapter-kit');
  const add = (path: string, content: string) => {
    writeFileSync(join(dir, path), content);
    git('add', path);
    git('commit', '-m', path);
    return git('rev-parse', 'HEAD');
  };
  const base = add('base', 'base\n');
  execFileSync('git', ['init', '--bare', '--initial-branch=main', remote], { stdio: 'ignore' });
  git('remote', 'add', 'origin', remote);
  git('push', '-u', 'origin', 'main');
  return { root, dir, remote, base, git, add };
}

test('review checks and hook callbacks close their HTTP connections', async (suite) => {
  const r = fixtureRepo();
  const next = r.add('local', 'unpublished\n');
  const requests: [string | undefined, string | undefined][] = [];
  const server = createServer((request, response) => {
    requests.push([request.method, request.headers.connection]);
    request.resume();
    response.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
  }).listen(0, '127.0.0.1');
  suite.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const env = { ...process.env, HOSTLET_REVIEW_URL: `http://127.0.0.1:${address.port}`, HOSTLET_REVIEW_TOKEN: undefined };
  await exec(process.execPath, [helper, 'check', r.dir, next, r.base], { env });
  await exec(process.execPath, [helper, 'hook', 'prepared', r.base, next], { env, cwd: r.dir });
  assert.deepEqual(requests, [['GET', 'close'], ['POST', 'close']]);
});

async function fixtureHost(dir: string) {
  const t = await devHost();
  const topic = t.topics.create({ title: '复核', refs: [{ path: dir }] });
  const save = (name: string) => t.members.save({ name, handle: name.toLowerCase(), adapter: 'echo' });
  const [ann, bob, eve] = ['Ann', 'Bob', 'Eve'].map(save) as [Member, Member, Member];
  const family: Record<string, string> = { [ann.id]: 'claude-x', [bob.id]: 'gpt-x', [eve.id]: 'claude-y' };
  const models = t.host.runtime.get('models');
  const memberOf = (turn: string) => t.a2a.live(topic.id).find((row) => row.turnId === turn)?.memberId
    ?? t.a2a.turns(topic.id).find((row) => row.id === turn)?.memberId;
  const familyTag: Record<string, string[]> = { 'claude-x': ['anthropic'], 'claude-y': ['anthropic'], 'gpt-x': ['openai'] };
  models.registerFamilyResolver((model) => familyTag[model]);
  Object.assign(models, {
    memberModel: (id: string) => ({ model: family[id], turnId: 'seen', at: Date.now() }),
    turnModel: (turn: string) => family[memberOf(turn) ?? ''],
  });
  const entry = t.host.runtime.get('entry');
  const cards = t.host.runtime.get('cards');
  const source = t.say(topic.id, '实现这个需求').message;
  const note = (title: string) => entry.invoke('plans.note', { title, topic: topic.id, message: source.id }) as Promise<{ id: string }>;
  const caller = (member: Member) => ({ member, topicId: topic.id, why: '当前候选已交单' });
  const plan = await note('本次交付');
  const resume = pauseTurnInput(t);
  t.say(topic.id, [ann, bob, eve].map((one) => mention(one.handle)).join(' ') + ' 核对提交');
  await until(() => t.a2a.live(topic.id).length === 3, 'the members to have live turns');
  const request = (commit: string, extra: object = {}) => entry.say('review.request',
    { dir, branch: 'main', commit, plan: plan.id, reviewer: '@bob', ...extra }, caller(ann)) as Promise<string>;
  const card = (id: string) => cards.get(id)!.parts[0] as Card;
  const latest = () => cards.pending({ topicId: topic.id }).at(-1)!.id;
  const check = (commit: string, old?: string) => entry.invoke('review.check', { dir, branch: 'main', commit, ...(old ? { old } : {}) }) as Promise<{ ok: boolean; card?: string }>;
  const approve = async (id: string, byOwner = false, approved = true) => {
    await entry.invoke('cards.answer', { id, rev: card(id).rev, approved, text: '独立复核',
      ...(!byOwner ? { values: { tests: 'passed', ...(approved ? { highlight: '范围明确' } : { reason: '缺陷', stage: '实现' }) } } : {}),
    }, byOwner ? {} : caller(bob));
    if (approved) {
      await until(() => !!card(id).outcome, 'the approved request to complete');
      assert.equal(card(id).outcome!.ok, true, card(id).outcome!.text);
    }
  };
  return { ...t, entry, cards, ann, bob, eve, topic, source, note, plan, caller, request, card, latest, approve, check,
    async stop() { resume(); await t.close(); } };
}

test('a failed approval stays ineligible and only an identical resubmission can link it and earn a fresh signature', async (suite) => {
  const r = fixtureRepo();
  r.git('switch', '-c', 'candidate');
  const commit = r.add('feature', 'reviewed\n');
  r.git('switch', 'main');
  const t = await fixtureHost(r.dir);
  suite.after(() => t.stop());
  const env = { ...process.env, HOSTLET_REVIEW_URL: t.host.url, HOSTLET_DEV_PLUGIN: t.installed,
    HOSTLET_REPO: r.dir, HOSTLET_REVIEW_TMP: r.root, HOSTLET_REVIEW_TOKEN: undefined, NODE_TEST_CONTEXT: undefined };
  await exec(process.execPath, [helper, 'install', r.dir], { env });
  const update = { dir: r.dir, old: r.base, new: commit };
  const intent = () => t.entry.invoke('review.intent', update, t.caller(t.bob)) as Promise<{ token: string }>;
  const state = () => [r.git('rev-parse', 'HEAD'), r.git('write-tree'), r.git('diff'), r.git('status', '--porcelain')];
  const op = t.entry.ops().ops.find((one) => one.name === 'review.request')!;
  const run = op.run.bind(op);
  await t.request(commit);
  const failed = t.latest();
  const retry = { supersedes: failed };
  await assert.rejects(t.request(commit, retry), /supersedes/);
  // Sign normally. Only the explicit replay source is wrong, despite a genuine quorum credential.
  const conflict = suite.mock.method(op, 'run', (args, caller) => run(args, { ...caller, approvalCard: 'another-card' }));
  await t.entry.invoke('cards.answer', { id: failed, rev: t.card(failed).rev, approved: true,
    text: '独立复核', values: { tests: 'passed' } }, t.caller(t.bob));
  await until(() => !!t.card(failed).outcome, 'failed replay');
  conflict.mock.restore();
  const original = structuredClone(t.card(failed));
  assert.equal(original.answer?.via, 'quorum');
  assert.equal(original.outcome?.ok, false);
  assert.match(original.outcome!.text!, /原审批卡/);
  const history = async () => (await t.entry.invoke('review.list', {}) as {
    items: { card: string; status: string; outcome?: { ok: boolean }; supersedes?: string }[];
  }).items;
  const [first] = await history();
  assert.equal(first!.status, 'approved');
  assert.equal(first!.outcome?.ok, false);
  // A missing report or an interrupted operation is not a confirmed failure.
  for (const outcome of [undefined, { ok: false, unconfirmed: true }]) {
    const get = t.cards.get.bind(t.cards);
    const incomplete = suite.mock.method(t.cards, 'get', (id) => id === failed
      ? { ...get(id)!, parts: [{ ...original, outcome }] } : get(id));
    await assert.rejects(t.request(commit, retry), /supersedes/);
    incomplete.mock.restore();
  }
  assert.equal((await t.check(commit)).ok, false);
  assert.equal((await t.check(commit, r.base)).ok, false);
  await assert.rejects(intent(), /复核签名/);
  await assert.rejects(t.entry.invoke('review.revoke', { card: failed, text: '失败' }, t.caller(t.bob)), /只有已批准/);
  const before = state();
  await assert.rejects(exec('bash', [mergeLoop, '--prepare', commit], { env }), /复核签名/);
  assert.deepEqual(state(), before);
  assert.equal(readdirSync(r.root).some((name) => name.startsWith('hostlet-review.')), false);
  await assert.rejects(t.request(r.base, retry), /supersedes/);
  await assert.rejects(t.request(commit, { ...retry, branch: 'other' }), /supersedes/);
  await assert.rejects(t.request(commit, { ...retry, plan: (await t.note('另一项')).id }), /supersedes/);
  await assert.rejects(t.request(commit, { ...retry, reviewer: '@eve' }), /supersedes/);
  await assert.rejects(t.entry.say('review.request', { dir: r.dir, branch: 'main', commit, plan: t.plan.id,
    reviewer: '@bob', ...retry }, t.caller(t.eve)), /supersedes/);
  await t.request(commit, retry);
  const fresh = t.latest();
  assert.notEqual(fresh, failed);
  assert.equal((await t.check(commit)).ok, false);
  assert.equal(t.card(fresh).signs?.length ?? 0, 0);
  // A host without approvalCard still identifies THIS quorum in approved.
  const legacy = suite.mock.method(op, 'run', (args, { approvalCard, ...caller }) => run(args, caller));
  await t.approve(fresh);
  legacy.mock.restore();
  assert.deepEqual(t.card(failed), original);
  assert.deepEqual((await history())[0], first);
  assert.equal((await history())[1]!.supersedes, failed);
  assert.equal((await t.check(commit)).card, fresh);
  assert.equal((await t.check(commit, r.base)).card, fresh);
  await assert.rejects(t.request(commit, { supersedes: fresh }), /supersedes/);
  const prep = await exec('bash', [mergeLoop, '--prepare', commit], { env });
  const file = prep.stdout.split(/\r?\n/).find((line) => line.startsWith('验收文件 '))!.slice('验收文件 '.length);
  const { token } = await intent();
  await t.entry.invoke('review.revoke', { card: fresh, text: '合入前撤销' }, t.caller(t.bob));
  await assert.rejects(exec('bash', [mergeLoop, '--apply', file], { env: { ...env, HOSTLET_REVIEW_TOKEN: token } }), /复核签名/);
  assert.deepEqual(state(), before);
  assert.equal((await t.check(commit)).ok, false, 'no fallback to the failed card');
});

test('owner identity alone does not identify the original approval', async (suite) => {
  const r = fixtureRepo();
  const t = await fixtureHost(r.dir);
  suite.after(() => t.stop());
  const op = t.entry.ops().ops.find((one) => one.name === 'review.request')!;
  const run = op.run.bind(op);
  await t.request(r.base);
  const id = t.latest();
  suite.mock.method(op, 'run', (args, { approvalCard, ...caller }) => run(args, caller));
  await t.entry.invoke('cards.answer', { id, rev: t.card(id).rev, approved: true });
  await until(() => !!t.card(id).outcome, 'owner replay without a source');
  assert.equal(t.card(id).answer?.via, 'owner');
  assert.equal(t.card(id).outcome?.ok, false);
  assert.match(t.card(id).outcome!.text!, /原审批卡/);
  assert.equal((await t.check(r.base)).ok, false);
});

test('review binds the resolved SHA and plan, and gates Git updates on the signed candidate and exact merge tree', { timeout: 180_000 }, async (suite) => {
  const r = fixtureRepo();
  r.git('switch', '-c', 'candidate');
  const candidate = r.add('feature', 'reviewed\n');
  r.git('switch', 'main');
  const old = r.add('other', 'parallel work\n');
  const tree = r.git('merge-tree', '--write-tree', old, candidate);
  const mechanical = r.git('commit-tree', tree, '-p', old, '-p', candidate, '-m', 'Mechanical merge');
  const changed = r.git('commit-tree', r.git('rev-parse', old + '^{tree}'), '-p', old, '-p', candidate, '-m', 'Changed merge');
  const conflict = r.add('feature', 'conflicting main change\n');
  r.git('reset', '--hard', old);
  const conflictTree = spawnSync('git', ['-C', r.dir, 'merge-tree', '--write-tree', conflict, candidate], { encoding: 'utf8' });
  assert.equal(conflictTree.status, 1);
  const conflictResult = r.git('commit-tree', conflictTree.stdout.split('\n')[0]!, '-p', conflict, '-p', candidate, '-m', 'Conflict result');
  const ref = join(r.root, 'topic ref');
  symlinkSync(r.dir, ref, 'junction');
  const t = await fixtureHost(ref);
  suite.after(() => t.stop());
  const events: Events['review.merged'][] = [];
  t.host.runtime._listen('review.merged', (event) => { events.push(event as Events['review.merged']); });
  await assert.rejects(t.request('candidate', { reviewer: '@eve' }), /系列/);
  await assert.rejects(t.request('candidate', { dir: r.remote }), /引用/);
  await assert.rejects(t.entry.say('review.request', {
    dir: r.dir, branch: 'main', plan: t.plan.id, reviewer: '@bob',
  }, t.caller(t.ann), { fill: [{ path: '/commit' }] }), /复核提请须先给出完整参数/);
  const asked = await t.request('candidate');
  const card = t.latest();
  assert.match(asked, new RegExp(card));
  assert.deepEqual(t.card(card).quorum?.who, [t.bob.id]);
  assert.equal(t.cards.get(card)?.to.includes('owner'), false);
  assert.equal((t.card(card).data?.steps as { args: { commit: string } }[])[0]!.args.commit, candidate);
  r.git('branch', '-f', 'candidate', changed);
  const env = { ...process.env, HOSTLET_REVIEW_URL: t.host.url, HOSTLET_DEV_PLUGIN: t.installed, HOSTLET_REPO: r.dir, HOSTLET_REVIEW_TMP: r.root, NODE_TEST_CONTEXT: undefined };
  await exec(process.execPath, [helper, 'install', r.dir], { env });
  const installed = realpathSync.native(r.git('rev-parse', '--path-format=absolute', '--git-path', 'hooks/reference-transaction'));
  assert.ok(installed.startsWith(join(realpathSync.native(r.dir), '.git', 'hostlet-review-')));
  await assert.rejects(exec('git', ['-C', r.dir, 'update-ref', main, mechanical, old], { env }), /复核签名/);
  await t.approve(card);
  assert.equal((await t.check(candidate)).card, card);
  assert.equal((await t.check(changed, old)).ok, false);
  assert.equal((await t.check(conflictResult, conflict)).ok, false);
  const prepared = await exec('bash', [mergeLoop, '--prepare', candidate], { env });
  const preparedFile = prepared.stdout.split(/\r?\n/).find((line) => line.startsWith('验收文件 '))!.slice('验收文件 '.length);
  const { new: next, tests } = JSON.parse(readFileSync(preparedFile, 'utf8')) as { new: string; tests: string[] };
  assert.equal(r.git('rev-parse', next + '^{tree}'), tree);
  assert.ok(tests.includes('ℹ pass 1'));
  assert.equal(r.git('rev-parse', main), old);
  const args = { dir: r.dir, old, new: next };
  await assert.rejects(t.entry.invoke('review.intent', args, t.caller(t.ann)), /独立复核/);
  const intent = await t.entry.invoke('review.intent', args, t.caller(t.bob)) as { token: string; id: string };
  const turn = t.a2a.live(t.topic.id).find((row) => row.memberId === t.bob.id)!.turnId;
  const applyEnv = { ...env, HOSTLET_REVIEW_TOKEN: intent.token };
  await exec('bash', [mergeLoop, '--apply', preparedFile], { env: applyEnv });
  assert.equal(r.git('rev-parse', main), next);
  assert.equal(r.git('rev-parse', 'refs/remotes/origin/main'), next);
  assert.equal(JSON.parse(r.git('notes', '--ref=review', 'show', next)).card, card);
  assert.deepEqual(
    execFileSync('git', ['-C', r.remote, 'for-each-ref', '--format=%(refname)'], { encoding: 'utf8' }).trim().split('\n'),
    [main],
  );
  assert.equal(events.length, 1);
  assert.deepEqual([events[0]!.by, events[0]!.turnId, events[0]!.old, events[0]!.new], [t.bob.id, turn, old, next]);
  r.git('config', 'hostlet.pushReviewNotes', 'true');
  await exec('bash', [mergeLoop, '--apply', preparedFile], { env: applyEnv });
  assert.equal(events.length, 1);
  assert.deepEqual(
    execFileSync('git', ['-C', r.remote, 'for-each-ref', '--format=%(refname)'], { encoding: 'utf8' }).trim().split('\n').sort(),
    [main, 'refs/notes/review'],
  );
  const manual = r.git('commit-tree', tree, '-p', next, '-m', 'A second reviewed change');
  await t.request(manual);
  const manualCard = t.latest();
  await t.approve(manualCard, true);
  const abort = spawn('git', ['-C', r.dir, 'update-ref', '--stdin'], { env, stdio: ['pipe', 'ignore', 'pipe'] });
  const aborted = once(abort, 'close');
  let stderr = '';
  abort.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  abort.stdin.end(`start\nupdate ${main} ${manual} ${next}\nprepare\nabort\n`);
  assert.deepEqual(await aborted, [0, null], stderr);
  assert.equal(r.git('rev-parse', main), next);
  assert.equal(events.length, 1);
  await exec('git', ['-C', r.dir, 'merge', '--ff-only', manual], { env });
  assert.equal(r.git('rev-parse', main), manual);
  assert.deepEqual(events.map((event) => [event.card, event.by, event.new]), [[card, t.bob.id, next], [manualCard, undefined, manual]]);
  await assert.rejects(t.entry.invoke('review.merged', args, t.caller(t.eve)), /合入凭据/);
  assert.deepEqual(await t.entry.invoke('review.merged', args, t.caller(t.bob)), events[0]);
  const offline = { ...env, HOSTLET_REVIEW_URL: 'http://127.0.0.1:1' };
  await exec('git', ['-C', r.dir, 'reset', '--hard', r.base], { env: offline });
  await exec('git', ['-C', r.dir, 'pull', '--ff-only'], { env: offline });
  assert.equal(r.git('rev-parse', main), next);
});

test('review keeps refusals, withdrawals, owner approvals and revocations on the same paged history', async (suite) => {
  const r = fixtureRepo();
  r.git('switch', '-c', 'candidate');
  const first = r.add('a', 'first'), second = r.add('b', 'second'), third = r.add('c', 'third'), fourth = r.add('d', 'fourth');
  const t = await fixtureHost(r.dir);
  suite.after(() => t.stop());
  await t.request(first);
  const refused = t.latest();
  await t.approve(refused, false, false);
  assert.equal((await t.check(first)).ok, false);
  await assert.rejects(t.request(first), /已被打回/);
  const other = await t.note('另一个计划');
  await assert.rejects(t.request(second, { supersedes: refused, plan: other.id }), /同仓库同规划/);
  await t.request(second, { supersedes: refused, fixes: { commit: r.base, stage: '实现', missed: true } });
  const withdrawn = t.latest();
  await t.entry.invoke('cards.withdraw', { id: withdrawn }, t.caller(t.ann));
  await t.request(third);
  const approved = t.latest();
  await t.approve(approved, true);
  assert.equal((await t.check(third)).card, approved);
  await assert.rejects(t.entry.invoke('review.revoke', { card: approved, text: '原因' }, t.caller(t.bob)), /只有签名人或机主/);
  await t.entry.invoke('review.revoke', { card: approved, text: '状态已变' });
  assert.equal((await t.check(third)).ok, false);
  await t.request(fourth);
  const expired = t.latest();
  const now = suite.mock.method(Date, 'now', () => t.card(expired).expiresAt! + 1);
  try {
    assert.throws(() => t.cards.answer(expired, 'owner', { rev: t.card(expired).rev, approved: true }), /过期/);
  } finally {
    now.mock.restore();
  }
  const firstPage = await t.entry.invoke('review.list', { limit: 2 }) as {
    items: { card: string; status: string; source: { message: string } }[]; next: string | null;
  };
  assert.deepEqual(t.host.runtime.get('review').list({ limit: 2 }), firstPage);
  assert.deepEqual(firstPage.items.map((row) => [row.card, row.status]), [[refused, 'rejected'], [withdrawn, 'withdrawn']]);
  assert.equal(firstPage.items[0]!.source.message, 'chat-' + t.topic.id + '/' + t.source.id);
  const last = await t.entry.invoke('review.list', { after: firstPage.next }) as typeof firstPage;
  assert.deepEqual(last.items.map((row) => [row.card, row.status]), [[approved, 'revoked'], [expired, 'expired']]);
  assert.equal(last.next, null);
  const stored = readFileSync(join(t.home, 'data/software-dev/reviews.json'), 'utf8');
  assert.match(stored, new RegExp(refused));
});

test('review.check resolves configured and recent models mid-turn, catches post-turn reroutes, and allows distinct members when families are unknown', async (suite) => {
  const r = fixtureRepo();
  r.git('switch', '-c', 'candidate');
  const first = r.add('m1', 'first\n');
  const second = r.add('m2', 'second\n');
  const t = await fixtureHost(r.dir);
  suite.after(() => t.stop());

  const models = t.host.runtime.get('models');
  const reportedByTurn: Record<string, string | null> = {};
  const lastByMember: Record<string, string | null> = {};
  Object.assign(models, {
    turnModel: (turnId: string) => reportedByTurn[turnId] ?? null,
    memberModel: (id: string) => (lastByMember[id] ? { model: lastByMember[id]!, turnId: 'prev', at: Date.now() } : null),
  });

  // 1. Mid-turn (turnModel is null): Ann uses configured model (claude-x -> anthropic), Bob uses latest reported (gpt-x -> openai).
  t.members.save({ ...t.ann, options: { model: 'claude-x' } });
  lastByMember[t.bob.id] = 'gpt-x';
  await t.request(first);
  const card1 = t.latest();
  await t.approve(card1);
  assert.equal((await t.check(first)).ok, true, 'review.check passes via configured + recent model fallback');

  // 2. If Bob's signing turn later reports a rerouted same-family model, review.check catches it.
  const bobSignTurn = t.card(card1).answer!.signs![0]!.turnId!;
  reportedByTurn[bobSignTurn] = 'claude-y';
  assert.equal((await t.check(first)).ok, false, 'reported reroute to same family invalidates review.check');
  delete reportedByTurn[bobSignTurn];
  assert.equal((await t.check(first)).ok, true);

  // 3. When a participant has an untagged model (families []), distinct reviewer still passes review.check.
  t.members.save({ ...t.ann, options: { model: 'brand-new-untagged' } });
  delete lastByMember[t.bob.id];
  await t.request(second);
  const card2 = t.latest();
  await t.approve(card2);
  assert.equal((await t.check(second)).ok, true, 'unknown family downgrades to distinct-member approval in review.check');
});
