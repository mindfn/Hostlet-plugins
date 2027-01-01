import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { testDirectory, until } from '../../../hostlet/tests/helpers.ts';
import { fixtureHost, fixtureRepo } from './review-host.ts';
import { realTool, withTool } from './worktree-host.ts';
import { openLedger, reviewLedger } from '../src/ledger.ts';

const folder = () => realpathSync(testDirectory('health-'));
const changes = "import '../billing/use.js';\nexport const calc = (x: number) => {\n" + '  x++;\n'.repeat(85) + '  return x;\n}\n';
const example = (dir: string) => {
  for (const name of ['shared', 'catalog', 'billing', 'reader']) mkdirSync(join(dir, name));
  writeFileSync(join(dir, '.software-dev.json'), JSON.stringify({ deny: [['shared', 'billing']] }));
  writeFileSync(join(dir, 'shared/package.json'), JSON.stringify({ name: '@local/shared' }));
  writeFileSync(join(dir, 'shared/common.ts'), 'export const a = 0;\n');
  for (const name of ['catalog', 'billing', 'reader']) writeFileSync(join(dir, name, 'use.ts'), "import '@local/shared';\n");
};

test('ordinary folders work without Git, membership follows references, and a change report never enters the step', async (suite) => {
  const dir = folder(), other = folder();
  example(dir);
  mkdirSync(join(dir, '.svn'));
  const t = await fixtureHost(dir);
  suite.after(() => t.stop());
  const topic = t.topic.id, api = t.entry;
  const fromAnn = t.caller(t.ann);
  const names = api.ops(topic).ops.map((op) => op.name);
  assert.deepEqual(names.filter((name) => name.startsWith('review.')).sort(), ['review.list','review.request','review.revoke']);
  assert.ok(!names.includes('worktree.merged'));
  const child = t.topics.create({ title: 'child', parentId: topic, refs: [{ path: other }] });
  const narrow = t.topics.create({ title: 'restricted', refs: [{ path: join(dir, 'billing') }] });
  const list = (id: string) => api.invoke('health.projects', { topic: id }) as Promise<{ items: { dir: string; at: number | null }[] }>;
  const manage = (action: string, path = dir) => api.invoke('health.manage', { topic, dir: path, action });
  assert.deepEqual((await list(topic)).items, [{ dir, at: null }]);
  await assert.rejects(manage('register', t.topic.dir), /引用/);
  await assert.rejects(api.invoke('health.manage', { dir, action: 'register' }, fromAnn));
  symlinkSync(other, join(dir, 'linked'), 'junction');
  await assert.rejects(manage('register', join(dir, 'linked')), /引用/);
  const mark = join(other, 'called');
  await withTool('git', 'touch "$MARK"; exit 1', { MARK: mark }, async () => {
    await manage('register');
    assert.equal((await list(child.id)).items.length, 2);
    assert.ok((await list(child.id)).items.find((i) => i.dir === dir)?.at);
    assert.deepEqual((await list(narrow.id)).items, [{ dir: join(dir, 'billing'), at: null }]);
    await assert.rejects(api.invoke('health.scan', { topic: narrow.id, dir }), /引用/);
    await assert.rejects(api.invoke('worktree.create', { dir, name: 'invalid' }, fromAnn), /Git/);
    writeFileSync(join(dir, 'shared/more.ts'), changes);
    writeFileSync(join(other, 'secret.ts'), changes);
    const report = await api.invoke('health.scan', { dir }, fromAnn) as { changes: string[]; title: string };
    assert.match(report.title, /本机观察.*基线/);
    assert.match(report.changes.join(' '), /共享模块 shared · 3 个下游.*\+89/);
    assert.match(report.changes.join(' '), /长函数 shared\/more.ts:2/);
    assert.match(report.changes.join(' '), /越界依赖 shared\/more.ts → billing\/use.ts/);
    assert.doesNotMatch(JSON.stringify(report), /secret.ts|export const/);
    await t.request('version:2.0');
    const card = t.latest();
    const impact = JSON.stringify(t.card(card).items);
    assert.match(impact, /本机观察.*长函数/);
    assert.doesNotMatch(JSON.stringify(t.card(card).data), /长函数|本机观察/);
    await manage('baseline');
    await t.request('version:2.0');
    assert.equal(t.latest(), card);
    assert.equal(JSON.stringify(t.card(card).items), impact);
    await t.approve(card);
    assert.equal((await t.check('version:2.0')).ok, true);
    await t.request('https://forge.example/p/merge_requests/12#rev2', { fixes: { commit: 'version:2.0', stage: '实现', missed: true } });
    const fix = t.latest();
    await assert.rejects(api.invoke('review.revoke', { card, text: 'cancel' }, t.caller(t.bob)), /后续修复/);
    await t.approve(fix);
    await assert.rejects(api.invoke('review.revoke', { card, text: 'cancel' }, t.caller(t.bob)), /后续修复/);
    await api.invoke('review.revoke', { card, text: 'owner correction' });
    t.topics.update(topic, { refs: [] }, 'owner');
    assert.deepEqual((await list(topic)).items, []);
    await assert.rejects(api.invoke('health.scan', { dir }, fromAnn), /引用/);
    assert.deepEqual(await api.invoke('review.list', { card }, fromAnn), { items: [], next: null });
    t.topics.update(topic, { refs: [{ path: dir }] }, 'owner');
    await manage('remove');
    assert.equal((await list(topic)).items[0]?.at, null);
    assert.ok(existsSync(join(dir, 'shared/more.ts')));
  });
  assert.ok(!existsSync(mark));
});

test('review with no folder stays in the requesting topic, patch identity is computed and checked again', async (suite) => {
  const dir = folder(), t = await fixtureHost(dir);
  suite.after(() => t.stop());
  const send = (commit: string) => t.entry.say('review.request', { commit, reviewer: '@bob', plan: t.plan.id }, t.caller(t.ann));
  await assert.rejects(send('abcdef0123'), /完整提交号/);
  await send('https://example.org/pr/13#v2');
  const link = t.latest();
  await t.approve(link);
  const other = t.topics.create({ title: 'different', refs: [{ path: dir }] });
  const fromOther = { ...t.caller(t.bob), topicId: other.id };
  assert.deepEqual(await t.entry.invoke('review.list', { card: link }, fromOther), { items: [], next: null });
  await assert.rejects(t.entry.invoke('review.revoke', { card: link, text: 'not mine' }, fromOther));
  const visible = await t.entry.invoke('review.list', { limit: 1 }, t.caller(t.bob)) as { items: { card: string }[] };
  assert.deepEqual(visible.items.map((item) => item.card), [link]);
  const row = t.host.runtime.get('review').list().items[0]!;
  assert.equal(row.repo, 'topic:' + t.topic.id);
  assert.equal(row.branch, '');
  const path = join(t.topic.dir, 'artifacts', 'fix.diff');
  const resource = `res:topic/${t.topic.id}/artifacts/fix.diff`;
  writeFileSync(path, '+ fixed\n');
  await send(resource);
  const patch = t.latest();
  assert.match(JSON.stringify(t.card(patch).data), /#sha256=[a-f0-9]{64}/);
  writeFileSync(path, '+ changed\n');
  await t.entry.invoke('cards.answer', { id: patch, rev: t.card(patch).rev, approved: true });
  await until(() => !!t.card(patch).outcome, 'approval completed');
  assert.equal(t.card(patch).outcome?.ok, false);
  assert.match(t.card(patch).outcome!.text!, /补丁已变化/);
  const original = (t.card(patch).data!.steps as { args: { commit: string } }[])[0]!.args.commit;
  await assert.rejects(send(original), /补丁已变化/);
  await send(resource);
  await t.approve(t.latest());
});

test('patch identifiers use canonical resource addresses and frozen digests in both fields', async (suite) => {
  const r = fixtureRepo(), t = await fixtureHost(r.dir);
  suite.after(() => t.stop());
  const path = join(t.topic.dir, 'artifacts', 'change.patch');
  const resource = `res:topic/${t.topic.id}/artifacts/change.patch`;
  writeFileSync(path, '+ ok\n');
  const announce = (commit: string, fixes?: string) => t.entry.say('review.request', {
    plan: t.plan.id, reviewer: '@bob', commit, ...(fixes && { fixes: { commit: fixes, stage: '实现' } }),
  }, t.caller(t.ann));
  const other = t.topics.create({ title: 'other' });
  await assert.rejects(announce(resource.replace(t.topic.id, other.id)), { status: 400 });
  for (const scheme of ['RES:', 'Res:', 'rEs:']) {
    const noncanonical = resource.replace('res:', scheme);
    await assert.rejects(announce(noncanonical), { status: 400 });
    await assert.rejects(t.request(noncanonical), { status: 400 });
    await assert.rejects(announce('v1.2', noncanonical), { status: 400 });
  }
  assert.equal(t.cards.pending({ topicId: t.topic.id }).length, 0);
  await announce(resource);
  const id = t.latest();
  const args = (t.card(id).data!.steps as { args: { commit: string } }[])[0]!.args;
  assert.match(args.commit, /#sha256=[a-f0-9]{64}$/);
  const op = t.entry.ops().ops.find((one) => one.name === 'review.request')!;
  for (const commit of [resource, args.commit.replace('res:', 'Res:'), resource + '#sha256=abc']) {
    assert.throws(() => op.normalize!({ ...args, commit }, t.caller(t.ann)), { status: 400 });
    assert.throws(() => op.normalize!({ ...args, fixes: { commit, stage: '实现' } }, t.caller(t.ann)), { status: 400 });
  }
  await t.approve(id);
  await t.request('GIT:' + r.base);
  await t.approve(t.latest());
  assert.equal((await t.check(r.base)).ok, true);
});

test('missing files give a public argument error, removal during approval gives a conflict without local paths', async (suite) => {
  const t = await fixtureHost(folder());
  suite.after(() => t.stop());
  const path = join(t.topic.dir, 'artifacts', 'change.diff');
  const resource = `res:topic/${t.topic.id}/artifacts/change.diff`;
  const op = t.entry.ops().ops.find((one) => one.name === 'review.request')!;
  await assert.rejects(t.request(resource), { status: 400, message: '补丁不存在或无法读取' });
  for (const asFix of [false, true]) {
    writeFileSync(path, '+ content\n');
    if (asFix) await t.request('version:2', { fixes: { commit: resource, stage: '实现' } });
    else await t.request(resource);
    const id = t.latest();
    const args = (t.card(id).data!.steps as { args: unknown }[])[0]!.args;
    unlinkSync(path);
    if (asFix) {
      const copy = join(t.topic.dir, 'artifacts', 'copy.diff');
      writeFileSync(copy, '+ content\n');
      symlinkSync(copy, path);
    }
    const message = '补丁已变化，请按新内容提审';
    await assert.rejects(op.run(args, t.caller(t.ann)), { status: 409, message });
    await t.entry.invoke('cards.answer', { id, rev: t.card(id).rev, approved: true });
    await until(() => !!t.card(id).outcome, 'approval completed');
    const result = t.card(id).outcome!;
    assert.equal(result.ok, false);
    assert.ok(result.text?.includes(message));
    assert.ok(!JSON.stringify(result).includes(t.topic.dir));
    assert.doesNotMatch(JSON.stringify(result), /ENOENT/);
  }
});

test('candidate report uses the fork point, never the target tip, uncommitted files or the workdir baseline', async (suite) => {
  const r = fixtureRepo();
  example(r.dir);
  r.git('add', '.');
  r.git('commit', '-m', 'common files');
  const base = r.git('rev-parse', 'HEAD');
  r.git('switch', '-c', 'candidate');
  const head = r.add('shared/more.ts', changes);
  r.git('switch', 'main');
  r.add('shared/main.ts', changes.repeat(2));
  writeFileSync(join(r.dir, 'shared/dirty.ts'), changes);
  const t = await fixtureHost(r.dir);
  suite.after(() => t.stop());
  await t.entry.invoke('health.manage', { topic: t.topic.id, dir: r.dir, action: 'register' });
  await t.request('candidate');
  const card = t.latest();
  const impact = JSON.stringify(t.card(card).items);
  assert.ok(impact.includes(base + ' → ' + head), impact);
  assert.match(impact, /shared\/more.ts.*共享模块 shared · 3 个下游.*\+89/);
  assert.doesNotMatch(impact, /dirty.ts|main.ts|本机观察/);
  await t.approve(card);
  await t.entry.say('review.request', { dir: r.dir, commit: base, reviewer: '@bob', plan: t.plan.id }, t.caller(t.ann));
  assert.match(JSON.stringify(t.card(t.latest()).items), /未给目标分支/);
});

test('simultaneous review cards keep their respective directory reports, with a bounded preview', async (suite) => {
  const one = folder(), two = folder(), t = await fixtureHost(one);
  suite.after(() => t.stop());
  const topic = t.topic.id;
  t.topics.update(topic, { refs: [{ path: one }, { path: two }] }, 'owner');
  for (const dir of [one, two]) {
    example(dir);
    await t.entry.invoke('health.manage', { topic, dir, action: 'register' });
    const name = dir === one ? 'first' : 'second';
    for (let i = 0; i < 10; i++) writeFileSync(join(dir, 'shared', name + '名称'.repeat(30) + i + '.ts'), changes);
  }
  await Promise.all([t.request('v2.0'), t.request('v2.0', { dir: two })]);
  const pending = t.cards.pending({ topicId: topic });
  assert.equal(pending.length, 2);
  for (const { id } of pending) {
    const card = t.card(id);
    const args = (card.data!.steps as { args: { dir: string } }[])[0]!.args;
    const impact = card.items![0]!.fields!.find((field) => field.label === '影响')!.value;
    assert.ok(Buffer.byteLength(impact.slice(impact.indexOf('\n') + 1)) <= 2048);
    assert.match(impact, args.dir === one ? /first/ : /second/);
    assert.doesNotMatch(impact, args.dir === one ? /second/ : /first/);
  }
});

test('a stalled Git comparison cannot block the host or prevent a review', { timeout: 30_000 }, async (suite) => {
  const r = fixtureRepo(), t = await fixtureHost(r.dir);
  suite.after(() => t.stop());
  await t.entry.invoke('health.manage', { topic: t.topic.id, dir: r.dir, action: 'register' });
  const mark = join(r.root, 'started');
  await withTool('git', 'case "$*" in *"merge-base --all"*) touch "$MARK"; exec sleep 15;; esac\nexec "$REAL" "$@"',
    { MARK: mark, REAL: realTool('git') }, async () => {
      const pending = t.request(r.base);
      await until(() => existsSync(mark), 'worker started');
      assert.equal((await fetch(t.host.url + '/api/plugins')).status, 200);
      await pending;
    });
  const id = t.latest();
  assert.match(JSON.stringify(t.card(id).items), /体检超时/);
  await t.approve(id);
});

test('migration preserves all receipts, skips unfinished transactions, and imports new JSON cards after rollback', async (suite) => {
  const dir = folder(), file = join(dir, 'reviews.json');
  const card = { card: 'a', at: 10, repo: dir, dir, commit: 'v1', author: 'a', topicId: 't', plan: 'plan', branch: 'main',
    decision: { resolution: 'approved' }, reviewer: 'b', source: { message: 'a' } };
  const updates = [{ card: 'a', new: 'first' }, { card: 'a', new: 'second' }];
  const history = { reviews: [card], updates, intents: [{ id: 'secret' }], prepared: [{ card: 'a' }] };
  writeFileSync(file, JSON.stringify(history));
  const db = openLedger(dir);
  const ledger = reviewLedger(db);
  assert.deepEqual(ledger.get('a')?.updates, updates);
  ledger.put({ ...ledger.get('a')!, card: 'b', at: 11, updates: [] });
  db.close();
  history.reviews.push({ ...card, card: 'c', at: 12 });
  writeFileSync(file, JSON.stringify(history));
  for (let i = 0; i < 2; i++) {
    const next = openLedger(dir);
    const rows = [...reviewLedger(next).after()];
    assert.deepEqual(rows.map((r) => r.card), ['a', 'b', 'c']);
    assert.deepEqual(rows[0]?.updates, updates);
    assert.doesNotMatch(JSON.stringify(rows), /secret|prepared/);
    next.close();
  }
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).reviews.length, 2);
  writeFileSync(file, JSON.stringify({ ...history, reviews: [{ ...card, commit: 'changed' }] }));
  assert.throws(() => openLedger(dir), /冲突/);
});
