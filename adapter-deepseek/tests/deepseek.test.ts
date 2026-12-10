import assert from 'node:assert/strict';
import { realpathSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { testHost, until } from '../../../hostlet/tests/helpers.ts';

const pkg = realpathSync(new URL('..', import.meta.url));

async function installedHost(t: TestContext) {
  const h = await testHost();
  t.after(() => h.close());
  const entry = h.host.runtime.get('entry');
  await entry.invoke('host.plugin_install', { source: { kind: 'local-directory', path: pkg } });
  return { h, entry };
}

test('installs the external DeepSeek adapter and unregisters it on uninstall', async (t) => {
  const { h, entry } = await installedHost(t);
  const plugins = await entry.invoke('host.plugins', {}) as { name: string; state: string; external?: boolean }[];
  const plugin = plugins.find(({ name }) => name === 'adapter-deepseek');
  assert.equal(plugin?.state, 'started');
  assert.equal(plugin.external, true);

  const adapter = h.instances.adapters().find(({ name }) => name === 'deepseek')?.adapter;
  assert.ok(adapter);
  assert.equal(adapter.command, 'dsh --profile acp');
  assert.equal(adapter.memberTemplate?.name, 'DeepSeek');
  assert.equal(adapter.skillsDir, '.dsh/skills');
  assert.equal(adapter.append, false);
  assert.equal(adapter.quota, undefined);
  assert.equal(adapter.sessions, undefined);

  await entry.invoke('host.plugin_uninstall', { name: 'adapter-deepseek' });
  assert.equal(h.instances.adapters().some(({ name }) => name === 'deepseek'), false);
});

test('resumes the topic, recovers a missing session, and classifies known dsh errors', async (t) => {
  const { h } = await installedHost(t);
  const fixture = realpathSync(new URL('fake-dsh.mjs', import.meta.url));
  const member = h.members.save({
    name: 'DeepSeek', handle: 'deepseek', adapter: 'deepseek',
    options: { command: `"${process.execPath}" "${fixture}" --profile acp` },
  });
  const topic = h.topics.create({ title: 'DeepSeek ACP fixture' });
  const turns = () => h.a2a.turns(topic.id, { memberId: member.id });
  const stop = () => h.instances.stop({ topicId: topic.id, memberId: member.id }, { force: false });
  const run = async (text: string, status: 'completed' | 'failed' = 'completed') => {
    const count = turns().length + 1;
    h.a2a.send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: text, targets: [member.id] });
    await until(() => turns().length === count && turns()[0]?.status === status, `${text} (${status})`);
    return turns()[0]!;
  };

  const first = await run('First prompt');
  const sessionId = h.instances.session(topic.id, member.id);
  assert.ok(sessionId);
  const reply = h.messages.get(first.replyId);
  assert.equal(reply?.content, 'Started');
  assert.ok(first.trace?.parts.some((part) => part.type === 'tool' && part.name === 'mcp__fixture__add'));
  assert.equal(first.usage?.contextUsed, 100);
  assert.equal(first.usage?.contextSize, 1000);
  assert.equal(first.usage?.inputTokens, undefined);

  await stop();
  const resumed = await run('Second prompt');
  assert.equal(h.instances.session(topic.id, member.id), sessionId);
  assert.equal(h.messages.get(resumed.replyId)?.content, 'Remembered');

  await stop();
  unlinkSync(join(topic.dir, '.fixture-dsh-session'));
  const restarted = await run('Missing saved session');
  assert.notEqual(h.instances.session(topic.id, member.id), sessionId);
  assert.equal(h.messages.get(restarted.replyId)?.content, 'Started');

  const remoteError = await run('fixture-provider-error', 'failed');
  assert.match(remoteError.error ?? '', /fixture HTTP 402/);
  assert.notEqual(remoteError.failure, 'account');
  const missingKey = await run('fixture-missing-key', 'failed');
  assert.match(missingKey.error ?? '', /no API key for provider route/);
  assert.equal(missingKey.failure, 'account');
});
