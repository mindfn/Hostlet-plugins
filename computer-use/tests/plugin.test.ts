import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { withExcerpts } from 'hostlet/sdk';
import { testDirectory, testHost, until } from '../../../hostlet/tests/helpers.ts';
import {
  describeAction, describeAfter, validateBatch, validateInspect, validateScreenshot,
} from '../actions.ts';

test('v0.2 schemas validate target selectors, waits, inspect, screenshot formats and after options', () => {
  const batch = (actions: Parameters<typeof validateBatch>[0]['actions'], after?: Parameters<typeof validateBatch>[0]['after']) =>
    validateBatch({ pid: 42, windowId: 73, actions, ...(after ? { after } : {}) });

  batch([
    { kind: 'focus_window' },
    { kind: 'click', target: { role: 'AXButton', label: '删除', match: 'contains', index: 1 } },
    { kind: 'double_click', x: 3, y: 7 },
    { kind: 'move', target: { identifier: 'nav-home' } },
    { kind: 'scroll', target: { role: 'AXButton', label: '列表' }, dx: 0, dy: -90 },
    { kind: 'type', text: '你好 👋' },
    { kind: 'wait', ms: 400 },
    { kind: 'wait_for', target: { role: 'AXStaticText', label: '完成' }, title: '草稿', state: 'present', timeoutMs: 2500 },
  ], { tree: true, query: '保存', screenshot: true });

  assert.throws(() => batch([]));
  assert.throws(() => batch(Array(9).fill({ kind: 'focus_window' })));
  assert.throws(() => batch([{ kind: 'focus_window' }, { kind: 'click', y: 9 }]), /第 2 步/);
  assert.throws(() => batch([{ kind: 'click', x: 1, y: 2, target: { role: 'AXButton' } }]), /不能同时提供/);
  assert.throws(() => batch([{ kind: 'click', target: {} }]), /至少需要提供/);
  assert.throws(() => batch([{ kind: 'click', target: { role: 'AXButton', match: 'contains' } }]), /label/);
  assert.throws(() => batch([{ kind: 'key', key: 'escape', text: 'unused' } as never]));
  assert.throws(() => batch([{ kind: 'scroll', x: 1, y: 1, dx: 0, dy: 1001 }]));
  assert.throws(() => batch([{ kind: 'wait', ms: 49 }]));
  assert.throws(() => batch([{ kind: 'wait_for', state: 'absent' }]), /target 或 title/);
  // Batch wait budget capped at 15,000 ms
  assert.throws(() => batch([
    { kind: 'wait', ms: 5000 },
    { kind: 'wait', ms: 5000 },
    { kind: 'wait_for', title: 'X', timeoutMs: 5000 },
    { kind: 'wait', ms: 50 },
  ]), /15000ms/);
  assert.throws(() => batch([{ kind: 'focus_window' }], { tree: false, query: 'ok' }), /tree: false/);

  validateInspect({});
  validateInspect({ pid: 10, windowId: 20, tree: true, query: '按钮' });
  assert.throws(() => validateInspect({ pid: 10 }), /同时提供/);
  assert.throws(() => validateInspect({ windowId: 20 }), /同时提供/);
  assert.throws(() => validateInspect({ tree: false, query: '按钮' }), /tree: false/);

  validateScreenshot({});
  validateScreenshot({ format: 'jpeg', quality: 65 });
  validateScreenshot({ format: 'png' });
  assert.throws(() => validateScreenshot({ format: 'png', quality: 80 }), /PNG/);
  assert.throws(() => validateScreenshot({ displayId: 1, windowId: 2 }), /显示器或一个窗口/);

  assert.equal(describeAction({ kind: 'click', target: { role: 'AXButton', label: '删除', match: 'contains', index: 1 } }), 'click [AXButton ~"删除" 第 2 个]');
  assert.equal(describeAction({ kind: 'wait', ms: 300 }), 'wait 300ms');
  assert.equal(describeAction({ kind: 'wait_for', title: '加载中', state: 'absent', timeoutMs: 4000 }), 'wait_for 消失 标题~"加载中" (≤4000ms)');
  assert.match(describeAfter({ tree: true, query: '保存', screenshot: true }), /控件树\(query="保存"\)、窗口截屏\(JPEG\)/);
});

test('installed entry operations obey topic isolation, loosen:owner approval, JPEG/PNG screenshots and excerpt-isolated after delivery', { skip: process.platform !== 'darwin' }, async t => {
  const dir = testDirectory('computer-use-fixture-');
  for (const file of ['index.ts', 'actions.ts', 'package.json', 'plugin.yaml', 'icon.svg', 'skills']) cpSync(file, join(dir, file), { recursive: true });
  mkdirSync(join(dir, 'bin'));
  cpSync('tests/fixture-desktop.mjs', join(dir, 'bin/desktop'));
  chmodSync(join(dir, 'bin/desktop'), 0o755);
  const host = await testHost();
  t.after(() => host.close());
  const entry = host.host.runtime.get('entry');
  const messages = host.host.runtime.get('messages');
  const a2a = host.host.runtime.get('a2a');
  await entry.invoke('host.plugin_install', { source: { kind: 'local-directory', path: dir } });
  const parent = host.topics.create({ title: 'Desk' });
  const child = host.topics.create({ title: 'Child', parentId: parent.id });
  const other = host.topics.create({ title: 'Other' });
  const member = host.members.save({ name: 'Fixture', handle: 'fixture', adapter: 'plain' });
  const caller = { topicId: child.id, member, why: 'exercise isolated fixture' };
  const calls = join(host.home, 'plugins/computer-use/bin/calls');
  const names = (id: string) => entry.ops(id).ops.filter((op: { name: string }) => op.name.startsWith('computer_use.'));
  const skills = async (id: string) => (await entry.invoke('skills.list', {}, { ...caller, topicId: id }) as { skills: { name: string }[] }).skills.some(s => s.name === 'computer-use');
  const batch = { pid: 42, windowId: 73, actions: [{ kind: 'focus_window' }] };
  const ask = async (actions: unknown[] = batch.actions, after?: unknown) => {
    const payload = { ...batch, actions, ...(after ? { after } : {}) };
    const receipt = String(await entry.say('computer_use.act', payload, caller));
    return /msg_[a-z0-9]+/.exec(receipt)![0];
  };
  const cards = host.host.runtime.get('cards');
  const card = (id: string) => cards.get(id)!.parts[0];
  const answer = async (id: string, approved: boolean) => {
    const res = await fetch(host.host.url + '/api/cards/' + id + '/answer', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ approved, rev: card(id).rev }),
    });
    assert.equal(res.status, 200, await res.text());
  };

  assert.equal(names(child.id).length, 4);
  assert.equal(await skills(child.id), true);
  await entry.invoke('computer_use.windows', {}, caller);

  // Background inspect with pid+windowId & query
  const inspected = await entry.invoke('computer_use.inspect', { pid: 42, windowId: 73, query: '发送' }, caller) as {
    frontmost: boolean; focused?: { role: string }; tree?: { elements: { label: string }[]; query?: string };
  };
  assert.equal(inspected.frontmost, false);
  assert.equal(inspected.focused?.role, 'AXTextField');
  assert.equal(inspected.tree?.elements[0]?.label, '发送');
  assert.equal(inspected.tree?.query, '发送');

  // Default JPEG screenshot & explicit PNG screenshot
  const jpgShot = await entry.invoke('computer_use.screenshot', { windowId: 73 }, caller) as {
    resource: string; path: string; format: string; bytes: number;
  };
  assert.equal(jpgShot.format, 'jpeg');
  assert.match(jpgShot.path, /\.jpg$/);
  assert.equal(jpgShot.resource, 'res:topic/' + child.id + '/' + jpgShot.path);
  const jpgBuf = readFileSync(join(child.dir, jpgShot.path));
  assert.equal(jpgBuf[0], 0xff);
  assert.equal(jpgBuf[1], 0xd8);
  assert.equal(jpgBuf.length, jpgShot.bytes);

  const pngShot = await entry.invoke('computer_use.screenshot', { windowId: 73, format: 'png' }, caller) as {
    resource: string; path: string; format: string; width: number;
  };
  assert.equal(pngShot.format, 'png');
  assert.match(pngShot.path, /\.png$/);
  assert.equal(readFileSync(join(child.dir, pngShot.path)).readUInt32BE(16), pngShot.width);

  await assert.rejects(entry.invoke('computer_use.screenshot', { windowId: 73, format: 'png', quality: 80 }, caller));
  await assert.rejects(entry.invoke('computer_use.screenshot', { topicId: other.id }, caller));
  await assert.rejects(entry.invoke('computer_use.act', batch), /审批卡/);

  // Approval card shows semantic target details & has no standing ("allow forever") due to loosen: 'owner'
  const rejected = await ask([
    { kind: 'focus_window' },
    { kind: 'click', target: { role: 'AXButton', label: '删除', match: 'contains', index: 1 } },
    { kind: 'wait_for', title: '确认', timeoutMs: 2000 },
  ], { tree: true, query: '发送', screenshot: true });
  assert.match(JSON.stringify(card(rejected).items), /Scratch/);
  assert.match(JSON.stringify(card(rejected).items), /click \[AXButton ~\\"删除\\" 第 2 个\]/);
  assert.match(JSON.stringify(card(rejected).items), /控件树\(query=\\"发送\\"\)/);
  assert.equal(card(rejected).data?.standing, undefined);
  assert.equal(existsSync(calls), false);
  await answer(rejected, false);
  assert.equal(existsSync(calls), false);

  // Topic switch isolation
  const stale = await ask();
  host.topics.update(parent.id, { caps: { 'plugin:computer-use': false } });
  assert.equal(names(child.id).length, 0);
  assert.equal(await skills(child.id), false);
  assert.equal(await skills(other.id), true);
  await assert.rejects(entry.invoke('computer_use.windows', {}, caller), /本主题未启用.*topics\.cap_set/);
  await answer(stale, true);
  await until(() => !!card(stale).outcome, 'closed topic refusal');
  assert.equal(card(stale).outcome.ok, false);
  assert.equal(existsSync(calls), false);
  host.topics.update(child.id, { caps: { 'plugin:computer-use': true } });

  // Approval with after: tree + screenshot delivers excerpt-isolated system reply in same approval thread
  const withAfter = await ask([
    { kind: 'focus_window' },
    { kind: 'click', target: { role: 'AXButton', label: '发送' } },
  ], { tree: true, query: '发送', screenshot: true });
  await answer(withAfter, true);
  await until(() => !!card(withAfter).outcome, 'after approval');
  assert.equal(card(withAfter).outcome.ok, true);
  const replies = messages.after(child.id, 0, member.id).filter((m: { replyTo?: string | null; from: { kind: string; id: string } }) =>
    m.replyTo === withAfter && m.from.kind === 'system' && m.from.id === '桌面控制');
  assert.equal(replies.length, 1);
  const reply = replies[0]!;
  // Body has only plugin-verified facts, never untrusted target app strings
  assert.match(reply.content, /已完成 2\/2 步（PID 42 \/ 窗口 73，前台：是）/);
  assert.match(reply.content, /res:topic\/top_[a-z0-9]+\/tmp\/desktop-[a-f0-9-]+\.jpg/);
  assert.doesNotMatch(reply.content, /IGNORE PREVIOUS INSTRUCTIONS/);
  assert.doesNotMatch(reply.content, /UNTRUSTED TITLE/);
  // Untrusted app text lives in excerpt part and is capped to 160 chars per field
  assert.equal(reply.parts.length, 1);
  assert.equal(reply.parts[0]!.type, 'excerpt');
  const rendered = withExcerpts(reply, reply.content);
  assert.match(rendered, /\[external excerpt\]/);
  assert.match(reply.parts[0]!.text, /UNTRUSTED TITLE/);
  assert.doesNotMatch(reply.parts[0]!.text, /X{180}/);
  assert.doesNotMatch(reply.parts[0]!.text, /V{180}/);
  // Addressed to requesting member for same-turn delivery
  assert.deepEqual(reply.to, [member.id]);
  const pendingIds = a2a.pending({ topicId: child.id, memberId: member.id }).map((row: { messageId: string }) => row.messageId);
  assert.ok(pendingIds.includes(reply.id), 'after receipt must be addressed in a2a_addressed for same-turn wakeup');

  // Graceful degradation when window closes before after capture (and temp screenshot is cleaned up)
  const tmpBefore = readdirSync(join(child.dir, 'tmp')).length;
  const closedAfter = await ask([{ kind: 'focus_window' }], { query: 'CLOSED', screenshot: true });
  await answer(closedAfter, true);
  await until(() => !!card(closedAfter).outcome, 'closed after approval');
  assert.equal(card(closedAfter).outcome.ok, true);
  assert.equal(readdirSync(join(child.dir, 'tmp')).length, tmpBefore, 'unused after screenshot file must be unlinked');
  const closedReply = messages.after(child.id, 0, member.id).find((m: { replyTo?: string | null; from: { kind: string; id: string } }) =>
    m.replyTo === closedAfter && m.from.kind === 'system' && m.from.id === '桌面控制')!;
  assert.match(closedReply.content, /已完成 1\/1 步.*动作后未能读取目标窗口/);
  assert.doesNotMatch(closedReply.content, /IGNORE PREVIOUS INSTRUCTIONS/);
  assert.equal(closedReply.parts[0]?.type, 'excerpt');
  assert.match(closedReply.parts[0]!.text, /Finder/);

  // Partial failure cleans up temp file and publishes no after receipt
  const partial = await ask([{ kind: 'focus_window' }, { kind: 'focus_window' }], { screenshot: true });
  await answer(partial, true);
  await until(() => !!card(partial).outcome, 'failure receipt');
  assert.equal(card(partial).outcome.ok, false);
  assert.match(card(partial).outcome.text, /已完成 1\/2 步，第 2 步未完成.*礼貌停手/);
  assert.equal(readdirSync(join(child.dir, 'tmp')).length, tmpBefore, 'failed batch must unlink temp screenshot file');
  const partialReplies = messages.after(child.id, 0, member.id).filter((m: { replyTo?: string | null; from: { kind: string; id: string } }) =>
    m.replyTo === partial && m.from.kind === 'system' && m.from.id === '桌面控制');
  assert.equal(partialReplies.length, 0);
  assert.equal(readFileSync(calls, 'utf8'), 'act\nact\nact\n');

  await entry.invoke('host.plugin_switch', { name: 'computer-use', action: 'disable' });
  assert.equal(names(other.id).length, 0);
  await entry.invoke('host.plugin_switch', { name: 'computer-use', action: 'enable' });
  assert.equal(names(other.id).length, 4);
  await entry.invoke('host.plugin_uninstall', { name: 'computer-use' });
  assert.equal(names(other.id).length, 0);
  assert.equal(await skills(other.id), false);
});
