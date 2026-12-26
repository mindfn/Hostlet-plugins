import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { testHost, until } from '../../../hostlet/tests/helpers.ts';
import { readAccountToken } from '../credentials.ts';

const runExec = promisify(execFile);
const pkg = realpathSync(new URL('..', import.meta.url));
const fixture = realpathSync(new URL('fake-dsh.mjs', import.meta.url));
const accountCli = realpathSync(new URL('../account-cli.ts', import.meta.url));

async function installedHost(t: TestContext) {
  const h = await testHost();
  t.after(() => h.close());
  const entry = h.host.runtime.get('entry');
  await entry.invoke('host.plugin_install', { source: { kind: 'local-directory', path: pkg } });
  return { h, entry };
}

test('installs the external DeepSeek adapter with account and API key capabilities', async (t) => {
  const { h, entry } = await installedHost(t);
  const plugins = await entry.invoke('host.plugins', {}) as { name: string; state: string; external?: boolean; icon?: string }[];
  const plugin = plugins.find(({ name }) => name === 'adapter-deepseek');
  assert.equal(plugin?.state, 'started');
  assert.equal(plugin.external, true);
  assert.match(plugin.icon ?? '', /^\/api\/plugins\/adapter-deepseek\/icon(?:\?|$)/);

  const response = await fetch(`${h.host.url}/api/adapters`);
  assert.equal(response.status, 200);
  const clients = await response.json() as { name: string; icon?: string; capabilities: { accountMethods?: unknown[] } }[];
  const deepseekClient = clients.find(({ name }) => name === 'deepseek');
  assert.deepEqual(deepseekClient?.capabilities.accountMethods, [
    { id: 'login', name: 'DeepSeek 账号登录' },
  ]);
  assert.match(deepseekClient?.icon ?? '', /^\/api\/plugins\/adapter-deepseek\/icon(?:\?|$)/);
  const iconResponse = await fetch(`${h.host.url}${deepseekClient!.icon}`);
  assert.equal(iconResponse.status, 200);
  assert.match(iconResponse.headers.get('content-type') ?? '', /^image\/svg\+xml\b/);
  assert.match(await iconResponse.text(), /<title>DeepSeek<\/title>/);

  const adapter = h.instances.adapters().find(({ name }) => name === 'deepseek')?.adapter;
  assert.ok(adapter);
  assert.equal(adapter.command, 'dsh --profile acp');
  assert.equal(adapter.memberTemplate?.name, 'DeepSeek');
  assert.equal(adapter.skillsDir, '.dsh/skills');
  assert.equal(adapter.append, false);
  assert.equal(adapter.quota, undefined);
  assert.equal(adapter.sessions, undefined);
  assert.deepEqual(adapter.protocols, ['openai', 'openai-responses', 'anthropic', 'gemini']);
  assert.ok(adapter.account);
  const [method] = adapter.account.methods;
  assert.ok(method);
  assert.equal(method.credentialFile?.('/tmp/acct'), '/tmp/acct/.credentials.yaml');
  assert.equal(method.logout, undefined);
  assert.deepEqual(
    adapter.account.storage?.('/tmp/acct'),
    [
      { path: 'cache', kind: 'cache' },
      { path: 'llm-deepseek', kind: 'cache' },
      { path: 'sessions', kind: 'sessions' },
    ],
  );

  await entry.invoke('host.plugin_uninstall', { name: 'adapter-deepseek' });
  assert.equal(h.instances.adapters().some(({ name }) => name === 'deepseek'), false);
});

test('resumes the topic, recovers a missing session, and reports dsh errors as the client said them', async (t) => {
  const { h } = await installedHost(t);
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
  const steps = first.trace?.parts.flatMap((part) => part.type === 'tool' ? [{ name: part.name, input: part.input, output: part.output }] : []);
  assert.deepEqual(steps, [{ name: 'mcp__fixture__add', input: '{"a":2,"b":3}', output: '5' }]);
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
  assert.equal(remoteError.failure, undefined);
  const missingKey = await run('fixture-missing-key', 'failed');
  assert.match(missingKey.error ?? '', /no API key for provider route/);
  assert.equal(missingKey.failure, undefined);
  const missingAccount = await run('fixture-missing-account', 'failed');
  assert.match(missingAccount.error ?? '', /Sign in to DeepSeek/);
  assert.equal(missingAccount.failure, undefined);
  const missingPiAi = await run('fixture-missing-piai-key', 'failed');
  assert.match(missingPiAi.error ?? '', /llm-pi-ai: no credential/);
  assert.equal(missingPiAi.failure, undefined);
});

test('manages isolated DeepSeek accounts: login detection, account route patch, and credentialFile logout', async (t) => {
  const { h, entry } = await installedHost(t);
  const previousDeepSeekKey = process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY = 'sk-host-ambient-should-not-leak';
  t.after(() => {
    if (previousDeepSeekKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = previousDeepSeekKey;
  });

  const created = await entry.invoke('keys.account_add', { name: 'DS 账号', adapter: 'deepseek' }) as {
    id: string; dir: string; method: string; loggedIn: boolean;
  };
  assert.equal(created.method, 'login');
  assert.equal(created.loggedIn, false);

  // A non-account grant (such as dsh web's browser-session record) must not count as signed in.
  const credFile = join(created.dir, '.credentials.yaml');
  writeFileSync(
    credFile,
    [
      'version: 1',
      'records:',
      '  client-connection/browser-session:',
      '    kind: grant',
      '    payload:',
      '      token: browser_only_token',
      '',
    ].join('\n'),
    { mode: 0o600 },
  );
  chmodSync(credFile, 0o600);
  const browserOnly = await entry.invoke('keys.credential_status', { id: created.id }) as { loggedIn?: boolean };
  assert.equal(browserOnly.loggedIn, false);

  // Write a simulated dsh web account login grant alongside the browser-session record.
  writeFileSync(
    credFile,
    [
      'version: 1',
      'records:',
      '  client-connection/browser-session:',
      '    kind: grant',
      '    payload:',
      '      token: browser_only_token',
      '  deepseek-account-platform/default:',
      '    kind: grant',
      '    payload:',
      '      version: 1',
      '      token: dsh_live_account_token',
      '      issuer: https://platform.deepseek.com',
      '',
    ].join('\n'),
    { mode: 0o600 },
  );
  chmodSync(credFile, 0o600);

  const listed = await entry.invoke('keys.credential_status', { id: created.id }) as { loggedIn?: boolean };
  assert.equal(listed.loggedIn, true);

  const member = h.members.save({
    name: 'DS Account Member', handle: 'dsacct', adapter: 'deepseek', key: created.id,
    options: { command: `"${process.execPath}" "${fixture}" --profile acp` },
  });
  const topic = h.topics.create({ title: 'DeepSeek managed account' });
  h.a2a.send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: 'fixture-inspect', targets: [member.id] });
  await until(() => h.a2a.turns(topic.id, { memberId: member.id })[0]?.status === 'completed', 'account turn');
  const turn = h.a2a.turns(topic.id, { memberId: member.id })[0]!;
  const info = JSON.parse(h.messages.get(turn.replyId)!.content) as {
    provider: string; model: string; patchCount: number; dshHome: string; hasDeepSeekApiKey: boolean;
  };
  assert.equal(info.provider, 'deepseek-account');
  assert.equal(info.model, 'deepseek-flash');
  assert.equal(info.patchCount, 1);
  assert.equal(info.dshHome, created.dir);
  assert.equal(info.hasDeepSeekApiKey, false);

  // Logout via Hostlet keys plugin removes credentialFile directly without rewriting dsh's store.
  await entry.invoke('keys.account_logout', { id: created.id });
  const afterLogout = await entry.invoke('keys.credential_status', { id: created.id }) as { loggedIn?: boolean };
  assert.equal(afterLogout.loggedIn, false);
  assert.equal(existsSync(credFile), false);
});

test('account-cli launches dsh --profile web --port 0, watches DSH_HOME for grant, and exits cleanly', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-login-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binDir = join(dir, 'bin');
  mkdirSync(binDir);
  const fakeDsh = join(binDir, 'dsh');
  writeFileSync(
    fakeDsh,
    [
      `#!${process.execPath}`,
      "import { writeFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      "if (process.argv.slice(2).join(' ') !== '--profile web --port 0') {",
      "  process.stderr.write(`unexpected args: ${process.argv.slice(2).join(' ')}\\n`);",
      '  process.exit(2);',
      '}',
      'setTimeout(() => {',
      "  writeFileSync(join(process.env.DSH_HOME, '.credentials.yaml'),",
      "    'version: 1\\nrecords:\\n  deepseek-account-platform/default:\\n    kind: grant\\n    payload:\\n      version: 1\\n      token: fresh_oauth_tok\\n      issuer: https://platform.deepseek.com\\n',",
      '    { mode: 0o600 });',
      '}, 150);',
      'setInterval(() => {}, 1000);',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  chmodSync(fakeDsh, 0o755);

  const { stdout } = await runExec(process.execPath, [accountCli], {
    env: {
      ...process.env,
      DSH_HOME: dir,
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
    },
    timeout: 10_000,
  });
  assert.match(stdout, /检测到 DeepSeek 账号登录已完成/);
  assert.equal(readAccountToken(dir), 'fresh_oauth_tok');
});

test('routes Hostlet API keys via ephemeral patch without writing secrets to disk', async (t) => {
  const { h, entry } = await installedHost(t);
  const officialKey = await entry.invoke('keys.save', {
    name: 'DS Official Key', protocol: 'anthropic', endpoint: 'https://api.deepseek.com/anthropic', apiKey: 'sk-ds-official-secret',
  }) as { id: string };
  const openaiKey = await entry.invoke('keys.save', {
    name: 'OpenAI Key', protocol: 'openai', endpoint: 'https://gateway.example/v1', apiKey: 'sk-oai-secret',
  }) as { id: string };
  const thirdPartyAnthropic = await entry.invoke('keys.save', {
    name: 'Anthropic Proxy', protocol: 'anthropic', endpoint: 'https://proxy.example/v1', apiKey: 'sk-ant-proxy-secret',
  }) as { id: string };

  const topic = h.topics.create({ title: 'DeepSeek managed API keys' });

  const inspectKeyMember = async (handle: string, keyId: string, model: string, contextWindow?: string) => {
    const member = h.members.save({
      name: handle, handle, adapter: 'deepseek', key: keyId,
      options: {
        command: `"${process.execPath}" "${fixture}" --profile acp`,
        model,
        ...(contextWindow ? { contextWindow } : {}),
      },
    });
    h.a2a.send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content: 'fixture-inspect', targets: [member.id] });
    await until(() => h.a2a.turns(topic.id, { memberId: member.id })[0]?.status === 'completed', handle);
    const turn = h.a2a.turns(topic.id, { memberId: member.id })[0]!;
    const info = JSON.parse(h.messages.get(turn.replyId)!.content) as {
      provider: string; model: string; patchPaths: string[]; patchRaw: string[]; hostletKey: string | null;
    };
    await h.instances.stop({ topicId: topic.id, memberId: member.id }, { force: false });
    await until(() => info.patchPaths.every((p) => !existsSync(p)), `${handle} temp patch cleanup`);
    return info;
  };

  // 1. Official DeepSeek Anthropic endpoint -> deepseek-official native route
  const dsInfo = await inspectKeyMember('dskey', officialKey.id, 'deepseek-v4-flash');
  assert.equal(dsInfo.provider, 'deepseek-official');
  assert.equal(dsInfo.model, 'deepseek-v4-flash');
  assert.equal(dsInfo.hostletKey, 'sk-ds-official-secret');
  assert.doesNotMatch(dsInfo.patchRaw.join('\n'), /sk-ds-official-secret/);
  assert.match(dsInfo.patchRaw.join('\n'), /HOSTLET_DSH_API_KEY/);

  // 2. OpenAI key -> hostlet pi-ai route with contextWindow
  const oaiInfo = await inspectKeyMember('oaikey', openaiKey.id, 'gpt-4.1', '128000');
  assert.equal(oaiInfo.provider, 'hostlet');
  assert.equal(oaiInfo.model, 'gpt-4.1');
  assert.equal(oaiInfo.hostletKey, 'sk-oai-secret');
  assert.doesNotMatch(oaiInfo.patchRaw.join('\n'), /sk-oai-secret/);
  const oaiPatch = JSON.parse(oaiInfo.patchRaw[0]!) as { id: string; config: { providers?: { hostlet?: { api?: string; baseURL?: string; models?: { id: string; contextWindow?: number }[] } } } }[];
  assert.equal(oaiPatch[0]?.config.providers?.hostlet?.api, 'openai-completions');
  assert.equal(oaiPatch[0]?.config.providers?.hostlet?.baseURL, 'https://gateway.example/v1');
  assert.equal(oaiPatch[0]?.config.providers?.hostlet?.models?.[0]?.contextWindow, 128000);

  // 3. Third-party Anthropic endpoint with trailing /v1 -> hostlet pi-ai route with normalized baseURL
  const antInfo = await inspectKeyMember('antkey', thirdPartyAnthropic.id, 'claude-sonnet-4-5');
  assert.equal(antInfo.provider, 'hostlet');
  assert.equal(antInfo.hostletKey, 'sk-ant-proxy-secret');
  assert.doesNotMatch(antInfo.patchRaw.join('\n'), /sk-ant-proxy-secret/);
  const antPatch = JSON.parse(antInfo.patchRaw[0]!) as { id: string; config: { providers?: { hostlet?: { api?: string; baseURL?: string } } } }[];
  assert.equal(antPatch[0]?.config.providers?.hostlet?.api, 'anthropic-messages');
  assert.equal(antPatch[0]?.config.providers?.hostlet?.baseURL, 'https://proxy.example');
});
