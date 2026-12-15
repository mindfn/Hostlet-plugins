import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { inspect } from 'node:util';
import type { QuotaWindow } from 'hostlet/sdk';
import { mention, testHost, until } from '../../../hostlet/tests/helpers.ts';
import { devinQuota, devinQuotaWindows, parseDevinCredentials } from '../quota.ts';
import modelLimits from './model-limit.json' with { type: 'json' };

const pkg = realpathSync(new URL('..', import.meta.url));
const userStatusPath = '/exa.seat_management_pb.SeatManagementService/GetUserStatus';
const unavailable = 'Devin 暂时无法读取账号额度';

function payload(planStatus: Record<string, unknown>) {
  return { userStatus: { planStatus } };
}

function credentialToml(url: string, apiKey: string) {
  return `windsurf_api_key = "${apiKey}"\napi_server_url = "${url}"\n`;
}

function writeCredentials(dir: string, content: string) {
  const target = join(dir, 'data', 'devin');
  mkdirSync(target, { recursive: true });
  const file = join(target, 'credentials.toml');
  writeFileSync(file, content, { mode: 0o600 });
  chmodSync(file, 0o600);
}

async function installedHost(t: TestContext) {
  const h = await testHost();
  t.after(() => h.close());
  const entry = h.host.runtime.get('entry');
  const before = await entry.invoke('host.plugins', {}) as { name: string; external?: boolean }[];
  const wasBuiltin = before.some((one) => one.name === 'adapter-devin' && !one.external);
  await entry.invoke('host.plugin_install', {
    source: { kind: 'local-directory', path: pkg },
    ...(wasBuiltin ? { replace: true } : {}),
  });
  const plugins = await entry.invoke('host.plugins', {}) as { name: string; state: string; external?: boolean }[];
  const installed = plugins.find((one) => one.name === 'adapter-devin');
  assert.equal(installed?.state, 'started');
  assert.equal(installed?.external, true);
  return { h, entry, wasBuiltin };
}

async function quotaServer(t: TestContext, respond: (apiKey: string, count: number) => { status?: number; body?: unknown }) {
  const requests: { apiKey?: string; path?: string }[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      let apiKey: string | undefined;
      try {
        apiKey = (JSON.parse(Buffer.concat(chunks).toString()) as { metadata?: { apiKey?: string } }).metadata?.apiKey;
      } catch {}
      requests.push({ apiKey, path: request.url });
      const result = respond(apiKey ?? '', requests.length);
      response.statusCode = result.status ?? 200;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(result.body ?? payload({ weeklyQuotaRemainingPercent: 50, weeklyQuotaResetAtUnix: '1796544000' })));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    await once(server, 'close').catch(() => {});
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return { server, requests, url: `http://127.0.0.1:${address.port}` };
}

function accountDir(t: TestContext, name: string) {
  const dir = mkdtempSync(join(tmpdir(), `hostlet-devin-${name}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function quotaEnv(dir: string) {
  return {
    HOME: dir, USERPROFILE: dir, XDG_CONFIG_HOME: join(dir, 'config'), XDG_DATA_HOME: join(dir, 'data'),
    XDG_CACHE_HOME: join(dir, 'cache'), XDG_STATE_HOME: join(dir, 'state'), WINDSURF_API_KEY: undefined,
  };
}

test('Devin keeps tool preambles out of replies and compares the actual model with the requested value', async (t) => {
  const { h } = await installedHost(t);
  const script = realpathSync(new URL('./turn-client.mjs', import.meta.url));
  for (const [model, expected] of [
    ['rejected', 'original'], ['retained', 'original'], ['empty-ack', 'original'], ['applied', 'applied'],
  ] as const) {
    const member = h.members.save({ name: model, adapter: 'devin', options: { command: `"${process.execPath}" "${script}"`, model } });
    const topic = h.topics.create({ title: 'Model selection' }).id;
    h.say(topic, mention(member.handle) + '\n!plain');
    await until(() => !!h.a2a.turns(topic)[0]?.endedAt, 'Devin to reply');
    const turn = h.a2a.turns(topic)[0]!;
    const message = await (await fetch(h.host.url + '/api/topics/' + topic + '/messages/' + turn.replyId)).json();
    assert.deepEqual([turn.status, turn.model, message.model, message.modelMismatch],
      ['completed', expected, expected, model === expected ? undefined : model]);
    assert.equal(message.content, 'An English answer.\n\n第二段 [link](/part%20one).');
    assert.deepEqual(turn.trace!.parts.map(part => part.type), ['thinking', 'tool', 'text']);
    assert.deepEqual(turn.trace!.parts[0], { type: 'thinking', text: 'Checking the result.\n\nA later thought.' });
    h.say(topic, mention(member.handle) + '\n!quiet');
    await until(() => h.a2a.turns(topic).filter(row => row.endedAt).length === 2, 'the quiet reply to settle');
    const quiet = h.a2a.turns(topic)[0]!;
    assert.equal(quiet.status, 'completed');
    assert.deepEqual(quiet.trace!.parts.map(part => part.type), ['thinking', 'tool']);
  }
});

test('multiple appends separate interrupted drafts even without an echoed user message, and rejection preserves the original answer', async (t) => {
  const { h } = await installedHost(t);
  const script = realpathSync(new URL('./turn-client.mjs', import.meta.url));
  const member = h.members.save({ name: 'Drafts', adapter: 'devin', options: { command: `"${process.execPath}" "${script}"` } });
  for (const last of ['!finish', '!echo', '!refuse']) {
    const topic = h.topics.create({ title: 'Append ' + last }).id;
    const say = (body: string, replyTo?: string) => h.a2a.send({
      topicId: topic, from: { kind: 'member', id: 'owner' },
      content: mention(member.handle) + '\n' + body, ...(replyTo ? { replyTo } : {}),
    }).message;
    const first = say('!draft');
    const turns = () => h.a2a.turns(topic);
    await until(() => turns()[0]?.usage?.contextUsed === 1, 'the first draft to arrive');
    if (last !== '!refuse') {
      say('!further', first.id);
      await until(() => turns()[0]?.usage?.contextUsed === 2, 'the second draft to arrive');
    }
    say(last, first.id);
    await until(() => !!turns()[0]?.endedAt, 'the appended turn to settle');
    assert.equal(turns().length, 1);
    const turn = turns()[0]!;
    assert.equal(turn.status, 'completed');
    const message = h.messages.get(turn.replyId)!;
    if (last === '!refuse') {
      assert.equal(message.content, '草稿 [link](/part%20one)');
    } else {
      assert.equal(message.content, 'An English answer.\n\n第二段 [link](/part%20one).');
      assert.deepEqual(turn.trace!.parts[0], { type: 'thinking', text: '草稿 [link](/part%\n\nAnother unfinished sentence' });
    }
  }
});

test('a registered Devin adapter retries a model rate limit at its recorded UTC reset', async (t) => {
  const { h } = await installedHost(t);
  const reset = Date.parse(modelLimits[0]!.reset);
  t.mock.timers.enable({ apis: ['Date'], now: reset - 1500 });
  try {
    const script = realpathSync(new URL('./turn-client.mjs', import.meta.url));
    const member = h.members.save({ name: 'Rate limited', adapter: 'devin', options: { command: `"${process.execPath}" "${script}"` } });
    const topic = h.topics.create({ title: 'Model rate limit' }).id;
    h.say(topic, mention(member.handle) + '\n!model-limit');
    await t.waitFor(() => assert.ok(h.a2a.turns(topic)[0]?.endedAt), { interval: 10, timeout: 5000 });
    const turn = h.a2a.turns(topic)[0]!;
    assert.equal(turn.status, 'failed');
    assert.equal(turn.failure, 'account');
    assert.equal(turn.retryAt, reset);
    assert.equal(h.host.runtime.get('recovery').waiting(turn.replyId, turn.id), true);

    t.mock.timers.tick(1499);
    assert.equal(h.a2a.turns(topic).length, 1);
    t.mock.timers.tick(1);
    await t.waitFor(() => assert.ok(h.a2a.turns(topic).some((row) => row.status === 'completed')), { interval: 10, timeout: 6000 });

    const turns = h.a2a.turns(topic);
    assert.equal(turns.length, 2);
    const retried = turns.find((row) => row.status === 'completed')!;
    assert.equal(retried.replyId, turn.replyId);
    assert.notEqual(retried.id, turn.id);
    assert.ok(retried.startedAt >= reset, `${retried.startedAt} >= ${reset}`);
    assert.equal(h.host.runtime.get('recovery').waiting(turn.replyId, turn.id), false);
    const reply = h.messages.get(turn.replyId)!;
    assert.equal(reply.status, 'completed');
    assert.equal(reply.content, 'An English answer.\n\n第二段 [link](/part%20one).');
  } finally {
    t.mock.timers.reset();
  }
});

test('a registered Devin adapter does not schedule ordinary provider failures or model limits without a usable reset', async (t) => {
  const { h } = await installedHost(t);
  const script = realpathSync(new URL('./turn-client.mjs', import.meta.url));
  const member = h.members.save({ name: 'Failure kinds', adapter: 'devin', options: { command: `"${process.execPath}" "${script}"` } });
  for (const [command, failure] of [['!provider-down', 'provider'], ['!limit-no-time', 'account']] as const) {
    const topic = h.topics.create({ title: command }).id;
    h.say(topic, mention(member.handle) + '\n' + command);
    await until(() => !!h.a2a.turns(topic)[0]?.endedAt, command + ' to settle');
    const turn = h.a2a.turns(topic)[0]!;
    assert.equal(turn.status, 'failed');
    assert.equal(turn.failure, failure);
    assert.equal(turn.retryAt, undefined);
    assert.equal(h.host.runtime.get('recovery').waiting(turn.replyId, turn.id), false);
  }
});

test('devinQuotaWindows reads Devin Max weekly quota and hides the daily window', () => {
  assert.deepEqual(devinQuotaWindows(payload({
    planInfo: { billingStrategy: 'BILLING_STRATEGY_QUOTA', hideDailyQuota: true },
    dailyQuotaRemainingPercent: 100,
    dailyQuotaResetAtUnix: '1796457600',
    weeklyQuotaRemainingPercent: 99,
    weeklyQuotaResetAtUnix: '1796544000',
  })), [{ label: '每周', usedPercent: 1, resetsAt: 1796544000000 }]);
});

test('devinQuotaWindows orders weekly before daily, parses timestamps and clamps percentages', () => {
  assert.deepEqual(devinQuotaWindows(payload({
    planInfo: { billingStrategy: 'BILLING_STRATEGY_QUOTA' },
    dailyQuotaRemainingPercent: 150,
    dailyQuotaResetAtUnix: 1796457600,
    weeklyQuotaRemainingPercent: -20,
    weeklyQuotaResetAtUnix: '1796544000',
  })), [
    { label: '每周', usedPercent: 100, resetsAt: 1796544000000 },
    { label: '每日', usedPercent: 0, resetsAt: 1796457600000 },
  ]);
});

test('devinQuotaWindows handles proto3 zero values without inventing percentages for non-quota billing', () => {
  assert.deepEqual(devinQuotaWindows(payload({
    planInfo: { billingStrategy: 'BILLING_STRATEGY_QUOTA' },
    dailyQuotaRemainingPercent: 0,
    dailyQuotaResetAtUnix: '1796457600',
    weeklyQuotaResetAtUnix: '1796544000',
  })), [
    { label: '每周', usedPercent: 100, resetsAt: 1796544000000 },
    { label: '每日', usedPercent: 100, resetsAt: 1796457600000 },
  ]);
  assert.deepEqual(devinQuotaWindows(payload({
    planInfo: { billingStrategy: 'BILLING_STRATEGY_SEAT' },
    weeklyQuotaResetAtUnix: '1796544000',
  })), [{ label: '每周', resetsAt: 1796544000000 }]);
});

test('devinQuotaWindows falls back to legacy prompt credits only without quota windows', () => {
  const planEnd = '2026-12-31T00:00:00.000Z';
  assert.deepEqual(devinQuotaWindows(payload({
    availablePromptCredits: 500,
    usedPromptCredits: 125,
    planEnd,
  })), [{ label: '月度额度', usedPercent: 25, resetsAt: Date.parse(planEnd) }]);
  assert.deepEqual(devinQuotaWindows(payload({ availablePromptCredits: 500, planEnd })), [
    { label: '月度额度', usedPercent: 0, resetsAt: Date.parse(planEnd) },
  ]);
  assert.deepEqual(devinQuotaWindows(payload({
    availablePromptCredits: 500,
    usedPromptCredits: 125,
    weeklyQuotaResetAtUnix: '1796544000',
  })), [{ label: '每周', resetsAt: 1796544000000 }]);
});

test('devinQuotaWindows returns no windows for plans without quota or positive credits', () => {
  assert.deepEqual(devinQuotaWindows(payload({ availablePromptCredits: -1 })), []);
  assert.deepEqual(devinQuotaWindows({ userStatus: {} }), []);
  assert.throws(() => devinQuotaWindows({}), new Error(unavailable));
});

test('parseDevinCredentials parses strings, escapes and comments before the first section', () => {
  assert.deepEqual(parseDevinCredentials([
    '# comment',
    '',
    'windsurf_api_key = "devin-key\\nwith\\"escapes" # trailing comment',
    "api_server_url = 'https://server.example/path'",
    '[other]',
    'windsurf_api_key = "ignored"',
  ].join('\n')), { apiKey: 'devin-key\nwith"escapes', apiServerUrl: 'https://server.example/path' });
  assert.deepEqual(parseDevinCredentials('other = "x"\nwindsurf_api_key = unquoted\napi_server_url = ""\n'), {});
});

test('devinQuota keeps managed accounts isolated and shares only matching in-flight queries', async (t) => {
  const responses: Record<string, QuotaWindow[]> = {
    'key-a': [{ label: '每周', usedPercent: 11, resetsAt: 1796544000000 }],
    'key-b': [{ label: '每周', usedPercent: 22, resetsAt: 1796544000000 }],
  };
  const upstream = await quotaServer(t, (apiKey) => ({
    body: payload({
      planInfo: { billingStrategy: 'BILLING_STRATEGY_QUOTA', hideDailyQuota: true },
      weeklyQuotaRemainingPercent: 100 - (responses[apiKey]?.[0]?.usedPercent ?? 0),
      weeklyQuotaResetAtUnix: '1796544000',
    }),
  }));
  const a = accountDir(t, 'a');
  const b = accountDir(t, 'b');
  writeCredentials(a, credentialToml(upstream.url, 'key-a'));
  writeCredentials(b, credentialToml(upstream.url, 'key-b'));
  const envA = quotaEnv(a);
  const envB = quotaEnv(b);

  const first = devinQuota({ env: envA });
  const duplicate = devinQuota({ env: envA });
  const second = devinQuota({ env: envB });
  assert.deepEqual(await Promise.all([first, duplicate, second]), [responses['key-a'], responses['key-a'], responses['key-b']]);
  assert.equal(upstream.requests.length, 2);
  assert.deepEqual(upstream.requests.map((request) => request.apiKey).sort(), ['key-a', 'key-b']);
  assert.ok(upstream.requests.every((request) => request.path === userStatusPath));

  assert.deepEqual(await devinQuota({ env: envA }), responses['key-a']);
  assert.equal(upstream.requests.filter((request) => request.apiKey === 'key-a').length, 2);
});

test('devinQuota masks process env for managed accounts but uses it for unmanaged local login', async (t) => {
  const before = process.env.WINDSURF_API_KEY;
  process.env.WINDSURF_API_KEY = 'global-env-key';
  t.after(() => {
    if (before === undefined) delete process.env.WINDSURF_API_KEY;
    else process.env.WINDSURF_API_KEY = before;
  });
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
    calls.push((JSON.parse(String(init?.body)) as { metadata: { apiKey: string } }).metadata.apiKey);
    return new Response(JSON.stringify(payload({ weeklyQuotaRemainingPercent: 75, weeklyQuotaResetAtUnix: '1796544000' })), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });

  const isolated = accountDir(t, 'masked');
  assert.deepEqual(await devinQuota({ env: quotaEnv(isolated) }), []);
  assert.deepEqual(calls, []);
  assert.deepEqual(await devinQuota(), [{ label: '每周', usedPercent: 25, resetsAt: 1796544000000 }]);
  assert.deepEqual(calls, ['global-env-key']);
});

test('fallback samples keep their original time, window reset, credential and upstream boundaries', async (t) => {
  const start = Date.UTC(2026, 0, 1);
  let now = start;
  t.mock.method(Date, 'now', () => now);
  let status = 200;
  const body = payload({ weeklyQuotaRemainingPercent: 75, dailyQuotaRemainingPercent: 90, dailyQuotaResetAtUnix: (start + 60_000) / 1000 });
  const server = await quotaServer(t, () => ({ status, body }));
  const other = await quotaServer(t, () => ({ status }));
  const dir = accountDir(t, 'fallback');
  const credentials = (url: string, key: string) => writeCredentials(dir, credentialToml(url, key));
  const read = () => devinQuota({ env: quotaEnv(dir) });
  credentials(server.url, 'first');
  const [week, day] = await read();
  status = 503;
  now += 15_000;
  assert.deepEqual(await read(), [week, day].map(w => ({ ...w, cachedAt: start })));
  credentials(server.url, 'second');
  await assert.rejects(read(), /HTTP 503/);
  credentials(other.url, 'first');
  await assert.rejects(read(), /HTTP 503/);
  credentials(server.url, 'first');
  status = 429;
  now = start + 60_000;
  assert.deepEqual(await read(), [{ ...week, cachedAt: start }]);
  now = start + 300_000;
  await assert.rejects(read(), /HTTP 429/);
  status = 200;
  await read();
  status = 401;
  await assert.rejects(read(), /HTTP 401/);
  status = 503;
  await assert.rejects(read(), /HTTP 503/);
});

test('quota HTTP API reuses a valid sample on timeout and returns to live reads when the upstream recovers', async (t) => {
  let stall = false;
  let remaining = 89;
  const server = createServer((_req, resp) => {
    if (!stall) resp.end(JSON.stringify(payload({ weeklyQuotaRemainingPercent: remaining })));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const { entry, h } = await installedHost(t);
  const account = await entry.invoke('keys.account_add', { name: 'Timeout', adapter: 'devin' }) as { id: string; dir: string };
  writeCredentials(account.dir, credentialToml('http://127.0.0.1:' + addr.port, 'timeout-key'));
  const quota = async () => {
    const response = await fetch(h.host.url + '/api/adapters/devin/quota?key=' + account.id + '&fresh=true');
    assert.equal(response.status, 200);
    return response.json();
  };
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => timeout(ms === 10_000 ? 100 : ms));
  const before = Date.now();
  assert.deepEqual(await quota(), [{ label: '每周', usedPercent: 11 }]);
  const after = Date.now();
  stall = true;
  const [fallback] = await quota();
  assert.ok(fallback.cachedAt >= before && fallback.cachedAt <= after);
  assert.deepEqual(fallback, { label: '每周', usedPercent: 11, cachedAt: fallback.cachedAt });
  remaining = 52;
  stall = false;
  assert.deepEqual(await quota(), [{ label: '每周', usedPercent: 48 }]);
});

test('devinQuota skips API-key contexts and missing credentials files without HTTP requests', async (t) => {
  let count = 0;
  const upstream = await quotaServer(t, () => {
    count++;
    return {};
  });
  const isolated = accountDir(t, 'missing');
  assert.deepEqual(await devinQuota({ key: { protocol: 'openai', apiKey: 'fixture' } }), []);
  assert.deepEqual(await devinQuota({ env: quotaEnv(isolated) }), []);
  assert.equal(count, 0);
  assert.equal(upstream.requests.length, 0);
});

test('devinQuota rejects missing keys and non-loopback insecure server URLs as unavailable', async (t) => {
  for (const content of [
    'api_server_url = "https://server.codeium.com"\n',
    'windsurf_api_key = "fixture"\napi_server_url = "http://example.com"\n',
  ]) {
    const dir = accountDir(t, 'invalid');
    writeCredentials(dir, content);
    await assert.rejects(devinQuota({ env: quotaEnv(dir) }), new Error(unavailable));
  }
});

test('devinQuota redacts account secrets echoed by upstream error responses', async (t) => {
  const secret = 'fixture-secret-devin-key';
  const upstream = await quotaServer(t, () => ({ status: 401, body: { error: `bad credentials: ${secret}` } }));
  const dir = accountDir(t, 'redacted');
  writeCredentials(dir, credentialToml(upstream.url, secret));
  await assert.rejects(devinQuota({ env: quotaEnv(dir) }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, 'Devin 额度查询失败（HTTP 401）');
    assert.ok(!inspect(error).includes(secret));
    return true;
  });
});

test('external adapter-devin registers capabilities, exposes isolated managed account quota, and cleans up on uninstall', async (t) => {
  const windows: Record<string, QuotaWindow[]> = {
    'north-secret': [{ label: '每周', usedPercent: 33, resetsAt: 1796544000000 }],
    'south-secret': [{ label: '每周', usedPercent: 66, resetsAt: 1796544000000 }],
  };
  const fixture = await quotaServer(t, (apiKey) => {
    if (apiKey === 'error-secret') {
      return { status: 500, body: { error: `failure mentioning ${apiKey}` } };
    }
    return {
      body: payload({
        planInfo: { billingStrategy: 'BILLING_STRATEGY_QUOTA', hideDailyQuota: true },
        weeklyQuotaRemainingPercent: 100 - (windows[apiKey]?.[0]?.usedPercent ?? 0),
        weeklyQuotaResetAtUnix: '1796544000',
      }),
    };
  });
  const { h, entry, wasBuiltin } = await installedHost(t);
  const adapters = await (await fetch(`${h.host.url}/api/adapters`)).json() as {
    name: string; icon?: string;
    memberTemplate?: { name: string; avatarPath?: string; options?: Record<string, unknown> };
    capabilities: { quota: boolean; sessions: boolean; append: boolean; accountMethods?: { id: string; name: string }[] };
  }[];
  const devin = adapters.find((adapter) => adapter.name === 'devin');
  assert.ok(devin);
  assert.equal(devin.capabilities.quota, true);
  assert.equal(devin.capabilities.sessions, true);
  assert.equal(devin.capabilities.append, true);
  assert.deepEqual(devin.capabilities.accountMethods, [{ id: 'login', name: 'Devin 登录' }]);
  assert.equal(devin.icon, '/clients/devin.svg');
  assert.equal(devin.memberTemplate?.name, 'Cog');
  assert.equal(devin.memberTemplate?.options?.handoffAt, 0.85);

  const post = async (path: string, body: object) => {
    const response = await fetch(h.host.url + path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    return result as { id: string; dir: string };
  };
  const north = await post('/api/keys/accounts', { name: 'North', adapter: 'devin', method: 'login' });
  const south = await post('/api/keys/accounts', { name: 'South', adapter: 'devin' });
  const failing = await post('/api/keys/accounts', { name: 'Failing', adapter: 'devin' });
  writeCredentials(north.dir, credentialToml(fixture.url, 'north-secret'));
  writeCredentials(south.dir, credentialToml(fixture.url, 'south-secret'));
  writeCredentials(failing.dir, credentialToml(fixture.url, 'error-secret'));
  const northMember = h.members.save({ name: 'North Devin', adapter: 'devin', key: north.id });
  const southMember = h.members.save({ name: 'South Devin', adapter: 'devin', key: south.id });

  const getQuota = async (query: string) => {
    const response = await fetch(`${h.host.url}/api/adapters/devin/quota?${query}`);
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    return result as QuotaWindow[];
  };
  assert.deepEqual(await getQuota(`key=${north.id}`), windows['north-secret']);
  assert.deepEqual(await getQuota(`member=${encodeURIComponent('@' + northMember.handle)}`), windows['north-secret']);
  assert.deepEqual(await getQuota(`key=${south.id}`), windows['south-secret']);
  assert.deepEqual(await getQuota(`member=${encodeURIComponent('@' + southMember.handle)}`), windows['south-secret']);

  const failingResponse = await fetch(`${h.host.url}/api/adapters/devin/quota?key=${failing.id}`);
  assert.equal(failingResponse.status, 400);
  const upstreamError = JSON.stringify(await failingResponse.json());
  assert.match(upstreamError, /HTTP 500/);
  assert.ok(!upstreamError.includes('error-secret'));

  assert.deepEqual(await entry.invoke('members.adapter_quota', { name: 'devin', member: '@' + northMember.handle }), windows['north-secret']);

  await entry.invoke('host.plugin_uninstall', { name: 'adapter-devin' });
  const afterPlugins = await entry.invoke('host.plugins', {}) as { name: string; external?: boolean }[];
  const remaining = afterPlugins.find((one) => one.name === 'adapter-devin');
  if (wasBuiltin) {
    assert.ok(remaining && !remaining.external);
  } else {
    assert.equal(remaining, undefined);
    const after = await (await fetch(`${h.host.url}/api/adapters`)).json() as { name: string }[];
    assert.equal(after.some((adapter) => adapter.name === 'devin'), false);
  }
});

test('host reports a logged-out managed Devin account as a login failure', async (t) => {
  const { h } = await installedHost(t);
  const response = await fetch(h.host.url + '/api/keys/accounts', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Logged out', adapter: 'devin' }),
  });
  assert.equal(response.status, 200);
  const account = await response.json() as { id: string };
  const quota = await fetch(`${h.host.url}/api/adapters/devin/quota?key=${account.id}`);
  assert.notEqual(quota.status, 200);
  assert.match(JSON.stringify(await quota.json()), /未登录或登录已失效/);
});
