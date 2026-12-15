import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startHost } from '../../../hostlet/src/main.ts';

process.env.HOSTLET_PORT = '0';
process.env.HOSTLET_HOST = '127.0.0.1';
process.env.HOSTLET_LOG = 'silent';

const pkg = realpathSync(new URL('..', import.meta.url));

async function until(check: () => boolean, what: string, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('external adapter-echo installs into a clean host, runs directives and append, and unregisters on uninstall', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'hostlet-echo-ext-'));
  const host = await startHost(['--home', home]);
  t.after(async () => {
    await host.stop();
    rmSync(home, { recursive: true, force: true });
  });

  const entry = host.runtime.get('entry');
  const instances = host.runtime.get('instances');
  const members = host.runtime.get('members');
  const topics = host.runtime.get('topics');
  const a2a = host.runtime.get('a2a');
  const messages = host.runtime.get('messages');

  const before = await entry.invoke('host.plugins', {}) as { name: string; external?: boolean }[];
  const wasBuiltin = before.some((one) => one.name === 'adapter-echo' && !one.external);

  await entry.invoke('host.plugin_install', {
    source: { kind: 'local-directory', path: pkg },
    ...(wasBuiltin ? { replace: true } : {}),
  });
  const plugins = await entry.invoke('host.plugins', {}) as { name: string; state: string; external?: boolean }[];
  const installed = plugins.find((one) => one.name === 'adapter-echo');
  assert.equal(installed?.state, 'started');
  assert.equal(installed?.external, true);

  const echo = instances.adapters().find((adapter) => adapter.name === 'echo')?.adapter;
  assert.ok(echo);
  assert.equal(echo.memberTemplate?.name, 'Echo');
  assert.equal(echo.append, true);

  const member = members.save({ name: 'Echo', handle: 'echo', adapter: 'echo' });
  const topic = topics.create({ title: 'External Echo' });

  a2a.send({
    topicId: topic.id,
    from: { kind: 'member', id: 'owner' },
    content: '!tool\n!context 250 1000\n!say Hello from external echo',
    targets: [member.id],
  });
  await until(() => a2a.turns(topic.id, { memberId: member.id }).some((turn) => turn.status === 'completed'), 'first echo turn');
  const first = a2a.turns(topic.id, { memberId: member.id })[0]!;
  const firstMsg = messages.get(first.replyId)!;
  assert.equal(firstMsg.content, 'Hello from external echo');
  assert.ok(first.trace?.parts.some((part) => part.type === 'tool' && part.name === 'echo.tool'));
  assert.equal(first.usage?.contextUsed, 250);
  assert.equal(first.usage?.contextSize, 1000);

  a2a.send({
    topicId: topic.id,
    from: { kind: 'member', id: 'owner' },
    content: '!fail\n!say Failing turn',
    targets: [member.id],
  });
  await until(() => a2a.turns(topic.id, { memberId: member.id }).length === 2 && a2a.turns(topic.id, { memberId: member.id })[0]!.status === 'failed', 'failed echo turn');
  assert.match(a2a.turns(topic.id, { memberId: member.id })[0]!.error ?? '', /按要求失败/);

  await entry.invoke('host.plugin_uninstall', { name: 'adapter-echo' });
  const after = await entry.invoke('host.plugins', {}) as { name: string; external?: boolean }[];
  const remaining = after.find((one) => one.name === 'adapter-echo');
  if (wasBuiltin) {
    assert.ok(remaining && !remaining.external);
  } else {
    assert.equal(remaining, undefined);
    assert.equal(instances.adapters().some((adapter) => adapter.name === 'echo'), false);
  }
});
