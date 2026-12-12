import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { ConfigurationOperationResult } from 'hostlet/sdk';
import { encryptAesEcb, getUpdates, providerOrigin } from '../src/ilink.ts';
import { ilinkFixture, inbound, peer, pin, token } from './ilink-fixture.ts';
import { installEchoAdapter } from '../../shared/test-echo.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const hostRepo = process.env.HOSTLET_REPO ?? fileURLToPath(new URL('../../../hostlet', import.meta.url));
const { startHost } = await import(pathToFileURL(join(hostRepo, 'src/main.ts')).href) as typeof import('hostlet');
const sentText = (message: { item_list: { text_item?: { text: string } }[] }) => message.item_list[0]?.text_item?.text ?? '';

async function until(check: () => unknown | Promise<unknown>, label: string) {
  for (let i = 0; i < 140; i++) {
    const value = await check();
    if (value) return;
    await delay(50);
  }
  assert.fail('Timed out: ' + label);
}

// Saving weixin's configuration no longer restarts it in the host: the plugin asks for its own reload,
// which finishes asynchronously after the saving call returns. Arm this before the write and await it after.
function nextReload(host: { runtime: unknown }, name: string): Promise<void> {
  return new Promise((resolve) => {
    const runtime = host.runtime as { _listen(key: string, fn: (payload: unknown) => unknown): () => void };
    const off = runtime._listen('plugin.changed', (event) => {
      const change = event as { name?: string; kind?: string };
      if (change.name === name && change.kind === 'reloaded') {
        off();
        resolve();
      }
    });
  });
}

test('an installed archive scans, bridges both Hostlet paths, scopes delivery and recovers the send queue', async (t) => {
  assert.equal(providerOrigin('https://api.weixin.qq.com'), 'https://api.weixin.qq.com');
  assert.throws(() => providerOrigin('http://127.0.0.1:4492'), /无法使用的服务地址/);
  assert.throws(() => providerOrigin('https://fixture.invalid'), /无法使用的服务地址/);
  const root = mkdtempSync(join(tmpdir(), 'hostlet-weixin-'));
  process.env.HOSTLET_HOST = '127.0.0.1';
  process.env.HOSTLET_PORT = process.env.HOSTLET_TEST_PORT ?? '0';
  process.env.HOSTLET_TOPICS_DIR = join(root, 'topics');
  process.env.HOSTLET_LOG = 'silent';
  const provider = await ilinkFixture();
  const home = join(root, 'home');
  let host: Awaited<ReturnType<typeof startHost>> | undefined;
  try {
    const packed = JSON.parse(execFileSync('npm', ['pack', '--json', '--pack-destination', root], { cwd: repo, encoding: 'utf8' })) as
      { filename: string; version: string; bundled: string[] }[];
    assert.ok(packed[0]!.bundled.includes('qrcode'));
    const { filename, version } = packed[0]!;
    const archive = new Uint8Array(readFileSync(join(root, filename)));
    host = await startHost(['--home', home]);
    assert.deepEqual(host.problems, []);
    await installEchoAdapter(host);

    const call = async <T = Record<string, unknown>>(path: string, body?: object | Uint8Array<ArrayBuffer>, method = 'POST'): Promise<T> => {
      const response = await fetch(host!.url + path, body === undefined ? { headers: { connection: 'close' } } : {
        method,
        headers: { connection: 'close', origin: host!.url, 'content-type': body instanceof Uint8Array ? 'application/octet-stream' : 'application/json' },
        body: body instanceof Uint8Array ? body : JSON.stringify(body),
      }).catch((error: unknown) => { throw new Error('Host request failed: ' + path, { cause: error }); });
      const data = await response.json();
      assert.equal(response.status, 200, JSON.stringify(data));
      return data as T;
    };
    const install = (replace = false, name = filename, file = archive) =>
      call('/api/plugins/install/archive?filename=' + name + (replace ? '&replace=1' : ''), file);
    const status = () => call('/api/weixin/status');
    const workOnly = (rows: typeof provider.sent) => rows.filter((row) => !row.client_id.startsWith('hostlet-im-'));
    const work = () => workOnly(provider.sent);
    const get = () => host!.runtime;
    const members = () => get().get('members');
    const topics = () => get().get('topics');
    const messages = () => get().get('messages');
    const previous = process.env.WEIXIN_PREVIOUS_ARCHIVE;
    const installed = previous ? await install(false, basename(previous), new Uint8Array(readFileSync(previous))) : await install();
    assert.equal(installed.state, 'started');
    if (previous) assert.notEqual(installed.version, version);
    else assert.equal(installed.version, version);
    assert.equal((await status()).state, 'idle');
    const echo = members().save({ name: 'Echo', handle: 'echo', adapter: 'echo' });
    const target = topics().create({ title: 'WeChat acceptance', defaultMember: echo.id });
    const other = topics().create({ title: 'Other topic' });
    const qr = (action: string, args = {}) => call<ConfigurationOperationResult>('/api/plugins/weixin/qr/' + action, args);
    if (previous && ['0.1.0', '0.1.1', '0.1.2'].includes(String(installed.version))) {
      const login = await call<{ id: string; state: string }>('/api/weixin/login', { topicId: target.id });
      assert.equal(login.state, 'waiting');
      const poll = (args = {}) => call('/api/weixin/login/poll', { id: login.id, ...args });
      for (const state of ['waiting', 'scanned', 'pin']) assert.equal((await poll()).state, state);
      assert.equal((await poll({ pin })).state, 'confirmed');
    } else {
      const legacyQrTopic = Boolean(previous && ['0.1.3', '0.1.4'].includes(String(installed.version)));
      if (!previous) assert.equal((await install(true)).state, 'started');
      const login = await qr('generate', legacyQrTopic ? { topicId: target.id } : {});
      assert.equal(login.state, 'done', login.label);
      assert.equal(login.render, 'img');
      assert.match(typeof login.data === 'object' ? login.data.url : '', /^data:image\/png;base64,/);
      assert.equal((await qr('state')).step, 'qr-status');
      assert.equal((await qr('status')).state, 'pending');
      assert.equal((await qr('status')).state, 'pending');
      assert.equal((await qr('status')).step, 'verify-code');
      assert.equal((await qr('state')).step, 'verify-code');
      await call('/api/plugins/weixin/reload', {});
      assert.equal((await qr('state')).step, 'verify-code');
      const verifying = nextReload(host!, 'weixin');
      assert.equal((await qr('verify', { pin })).saved, true);
      await verifying;
      assert.equal((await qr('state')).step, 'disconnect');
      if (!legacyQrTopic) {
        assert.equal((await status()).topicId, undefined);
        const selected = await call<ConfigurationOperationResult>('/api/plugins/weixin/topic/select', { topicId: target.id });
        assert.equal(selected.state, 'done');
      }
    }
    const linked = await status();
    assert.equal(linked.topicId, target.id);
    assert.equal(linked.contextReady, false);
    const weixin = members().list().find((one) => one.handle === linked.handle)!;
    assert.equal(weixin.kind, 'plugin');
    assert.equal(members().canReceive(weixin.id), true);
    const secret = join(home, 'secrets/weixin.json');
    assert.equal(statSync(secret).mode & 0o777, 0o600);
    const savedAccount = readFileSync(secret, 'utf8');
    assert.ok(savedAccount.includes(token));
    if (!previous) assert.ok(!savedAccount.includes(target.id));
    assert.ok(!JSON.stringify(await call('/api/config?scope=plugin:weixin')).includes(token));
    assert.ok(!JSON.stringify(linked).includes(token));

    // Typed text from the bound peer is marked as the owner's own words for the host.
    const said: { message: { id: string }; via?: string; binding?: string; event?: string }[] = [];
    (host!.runtime as unknown as { _listen(key: string, fn: (payload: unknown) => unknown): () => void })
      ._listen('owner.said', (event) => { said.push(event as (typeof said)[number]); });
    provider.batches.set('', { cursor: 'cursor-one', messages: [
      inbound('18446744073709551614', 'Test message\n!say Echo via message event', 'context-one'),
      inbound('3', 'outside peer', 'foreign', { from_user_id: 'another@im.wechat' }),
      inbound('4', 'outside group', 'foreign', { group_id: 'room' }),
      inbound('5', 'bot echo', 'foreign', { message_type: 2 }),
    ] });
    await until(() => work().length === 1, 'Echo reply subscribed from Hostlet');
    const initial = messages().page(target.id);
    const floor = initial.find((message) => message.from.id === weixin.id)!;
    const echoReply = initial.find((message) => message.from.id === echo.id)!;
    assert.deepEqual(floor.to, [echo.id]);
    assert.deepEqual([echoReply.thread, echoReply.replyTo], [floor.id, floor.id]);
    // Only the package under test marks the owner's words; an older package installed for the upgrade check does not.
    if (!previous) {
      const owned = said.find((one) => one.message.id === floor.id);
      assert.equal(owned?.via, weixin.id);
      assert.equal(owned?.event, 'message:18446744073709551614');
      assert.match(owned?.binding ?? '', /:test-owner@im\.wechat$/);
    }
    assert.equal(echoReply.to.includes(weixin.id), false);
    assert.equal(sentText(work()[0]!), '【Echo】\nEcho via message event');
    assert.equal(work()[0]!.context_token, 'context-one');

    provider.batches.set('cursor-one', { cursor: 'cursor-two', messages: [
      inbound('18446744073709551614', 'duplicate', 'old'),
      inbound('18446744073709551615', 'Test message\n!say Another inbound', 'context-two'),
    ] });
    await until(() => work().length === 2, 'two distinct uint64 IDs and replay deduplication');
    assert.equal(messages().page(target.id).filter((message) => message.from.id === weixin.id).length, 2);
    await call('/api/topics/' + target.id + '/messages', { replyTo: floor.id, targets: [], content: 'Human reply in first floor' });
    const direct = await call<{ message: { id: string } }>('/api/topics/' + target.id + '/messages', {
      content: '@' + weixin.handle + '\u2063 Explicit dispatch',
      replyTo: floor.id,
    });
    await until(() => work().length === 4, 'thread and explicit member paths');
    assert.deepEqual(work().slice(2).map((message) => message.context_token), ['context-two', 'context-two']);
    assert.match(sentText(work()[3]!), /Explicit dispatch/);

    await call('/api/topics/' + target.id + '/messages', { targets: [], content: 'Unlinked message' });
    for (const visibility of ['shadow', [weixin.id]] as const) {
      get().get('a2a').send({
        from: { kind: 'member', id: echo.id }, topicId: target.id, replyTo: floor.id, content: 'Restricted content',
        visibility: visibility === 'shadow' ? visibility : [...visibility], targets: [weixin.id],
      });
    }
    get().get('a2a').send({
      from: { kind: 'member', id: echo.id }, topicId: target.id, replyTo: floor.id, content: 'Approval details',
      targets: [], parts: [{ type: 'card', kind: 'fixture', title: 'Review', rev: 0, state: 'pending' }],
    });
    await delay(650);
    assert.equal(workOnly(provider.attempts).length, 4);

    const send = async (content: string, replyTo?: string) => (await call<{ message: { id: string } }>('/api/topics/' + target.id + '/messages', {
      targets: [weixin.id], content, replyTo,
    })).message.id;
    const attempts = (id: string) => provider.attempts.filter((message) => message.client_id === 'hostlet-' + id);
    const reachedWeChat = (id: string) => provider.sent.some((message) => message.client_id === 'hostlet-' + id);

    let blocked: string | undefined;
    if (installed.version === '0.1.0') {
      provider.sendResponses.set('Blocked on the previous version', { ret: -3 });
      blocked = await send('Blocked on the previous version', floor.id);
    } else {
      provider.pause(true);
    }
    const resumed = await send('Survives reload', floor.id);
    await until(async () => attempts(blocked ?? resumed).length === 1 && (await status()).state === 'recovering', 'a queued send failed before replacing the archive');
    await call('/api/plugins/weixin/switch', { action: 'disable' });
    assert.equal(members().canReceive(weixin.id), false);
    await call('/api/topics/' + target.id + '/messages', { replyTo: floor.id, targets: [], content: 'Wrote while disabled' });
    await host.stop();
    host = await startHost(['--home', home]);
    assert.deepEqual(host.problems, []);
    assert.equal(members().canReceive(weixin.id), false);
    provider.pause(false);
    const settings = join(home, 'plugins/weixin/settings.json');
    if (existsSync(settings)) assert.equal(JSON.parse(readFileSync(settings, 'utf8')).allowProactivePush, undefined);
    const upgraded = await install(true);
    assert.equal(upgraded.state, 'stopped');
    assert.equal(upgraded.version, version);
    await call('/api/plugins/weixin/switch', { action: 'enable' });
    assert.equal(get().get('config').get('plugin:weixin', 'allowProactivePush'), true);
    assert.equal((await status()).topicId, target.id);
    assert.equal((await status()).handle, 'weixin');
    assert.equal(members().get(weixin.id)?.handle, 'weixin');
    assert.equal(readFileSync(secret, 'utf8'), savedAccount);
    await until(() => work().length === 5, 'outbox resumed after stop, restart and overwrite');
    assert.equal(work()[4]!.client_id, 'hostlet-' + resumed);
    assert.match(sentText(work()[4]!), /Survives reload/);
    if (blocked) {
      assert.equal(attempts(blocked).length, 2);
      assert.equal(reachedWeChat(blocked), false);
      await until(async () => (await status()).error === undefined, 'successful send clears the old queue-head failure');
    } else {
      assert.equal(attempts(resumed).length, 2);
    }
    assert.equal(provider.cursors.at(-1), 'cursor-two');
    await call('/api/topics/' + other.id + '/messages', { targets: [weixin.id], content: 'Another topic' });
    await until(() => messages().page(other.id).some((message) =>
      message.from.id === weixin.id && /请在微信(?:的当前|已绑定的)主题发送。/.test(message.content)), 'unbound topic explains delivery scope');

    const quoteAnchor = provider.receipts.get(work()[3]!.client_id)!;
    const quoteTarget = members().save({ name: 'Quote target', handle: 'quoted', adapter: 'echo' });
    const quoteText = '@quoted Quoted from WeChat';
    provider.batches.set('cursor-two', { cursor: 'cursor-three', messages: [
      inbound('10', '/search wechat acceptance', 'context-three'),
      inbound('11', quoteText, 'context-three', {
        item_list: [{ type: 1, text_item: { text: quoteText }, ref_msg: { svr_id: quoteAnchor } }],
      }),
    ] });
    await until(() => provider.sent.some((message) => /^匹配的主题\n1\. WeChat acceptance/.test(sentText(message))),
      'search works with the binding that survived the archive overwrite');
    await until(() => messages().page(target.id).some((message) => message.content === quoteText), 'quoted reply after restart');
    const quoted = messages().page(target.id).find((message) => message.content === quoteText)!;
    assert.deepEqual([quoted.from.id, quoted.thread, quoted.replyTo, quoted.read], [
      weixin.id, floor.id, direct.message.id, [direct.message.id],
    ]);
    assert.deepEqual(quoted.to, [quoteTarget.id]);
    await until(() => {
      const answer = messages().page(target.id).find((message) =>
        message.from.id === quoteTarget.id && message.replyTo === quoted.id && message.thread === quoted.thread);
      return answer && reachedWeChat(answer.id);
    }, 'the named member answers the quote in the original floor and WeChat receives the answer');

    await t.test('a permanent rejection survives reload until the next successful send', async () => {
      provider.sendResponses.set('Rejected text', { ret: -3, errmsg: 'private provider detail' });
      const rejected = await send('Rejected text');
      const failure = `微信消息 ${rejected} 发送失败（iLink sendmessage 返回错误 -3）`;
      await until(async () => (await status()).error === failure, 'permanent error recorded');
      assert.equal(attempts(rejected).length, 1);
      assert.equal(reachedWeChat(rejected), false);
      await call('/api/plugins/weixin/reload', {});
      assert.equal((await status()).error, failure);

      provider.sendResponses.set('After the rejection', 'without-receipt');
      const following = await send('After the rejection');
      await until(async () => reachedWeChat(following) && (await status()).error === undefined, 'later success clears the error');
      await call('/api/plugins/weixin/reload', {});
      assert.equal((await status()).error, undefined);
    });

    await t.test('a temporary error keeps its retry limit across a restart and an HTTP outage', async () => {
      const temporary = { ret: 0, errcode: -2, errmsg: 'please retry' };
      provider.sendResponses.set('Temporary failure', [temporary, 503, temporary]);
      const rejected = await send('Temporary failure');
      await until(async () => attempts(rejected).length === 1 && (await status()).state === 'recovering', 'first retryable failure recorded');
      await host!.stop();
      assert.equal(attempts(rejected).length, 1);
      host = await startHost(['--home', home]);
      assert.deepEqual(host.problems, []);
      const failure = `微信消息 ${rejected} 发送失败（iLink sendmessage 返回错误 -2）`;
      await until(async () => (await status()).error === failure, 'second business rejection uses up the retry');
      assert.equal(attempts(rejected).length, 3);
      assert.equal(reachedWeChat(rejected), false);
      const following = await send('After the retry limit');
      await until(async () => reachedWeChat(following) && (await status()).error === undefined, 'later message after retry limit');
    });

    await t.test('a disconnected socket and HTTP 5xx retain the queue and its business retry', async () => {
      provider.sendResponses.set('Outage before retry', ['disconnect', 503, { ret: -2 }]);
      const interrupted = await send('Outage before retry');
      const following = await send('After the network recovered');
      await until(async () => (await status()).error === 'iLink sendmessage HTTP 503', 'HTTP outage put the queue in recovery');
      assert.equal(reachedWeChat(interrupted), false);
      assert.equal(attempts(following).length, 0);
      await until(async () => reachedWeChat(interrupted) && reachedWeChat(following) && (await status()).error === undefined,
        'both messages delivered after the outage');
      assert.equal(attempts(interrupted).length, 4);
    });

    await t.test('a fetch timeout and a broken response body are retried with the same client ID', async (subtest) => {
      const nativeTimeout = AbortSignal.timeout;
      subtest.mock.method(AbortSignal, 'timeout', (ms: number) => nativeTimeout(ms === 15_000 ? 250 : ms));
      provider.sendResponses.set('Interrupted response', ['timeout', 'truncated']);
      const interrupted = await send('Interrupted response');
      await until(async () => (await status()).state === 'recovering', 'timeout retained the pending send');
      await until(async () => reachedWeChat(interrupted) && (await status()).error === undefined, 'send survived both connection failures');
      assert.equal(attempts(interrupted).length, 3);
    });

    await t.test('iLink unknown error -2 expires the session and pauses delivery', async () => {
      provider.sendResponses.set('Stale session', { ret: -2, errmsg: 'Unknown Error' });
      const rejected = await send('Stale session');
      const following = await send('After the session expired');
      await until(async () => (await status()).state === 'expired', 'expired provider credential');
      assert.equal((await status()).error, 'iLink sendmessage 返回错误 -2');
      await delay(1_050);
      assert.equal(attempts(rejected).length, 1);
      assert.equal(attempts(following).length, 0);
    });

    // A voice note's transcript is text, but not typed by the owner: it is not marked as their words.
    provider.batches.set('typed-probe', { cursor: 'typed-probe', messages: [
      inbound('70', '可以', 'probe', { create_time_ms: 1700000000000 }),
      inbound('71', '', 'probe', { item_list: [{ type: 3, voice_item: { text: '可以' } }] }),
    ] });
    const probe = await getUpdates({ origin: 'https://api.weixin.qq.com', botId: 'fixture@im.bot', peerId: peer, token }, 'typed-probe', AbortSignal.timeout(3_000));
    assert.deepEqual(probe.messages.map(({ text, typed, at }) => [text, typed, at]), [['可以', true, 1700000000000], ['可以', false, undefined]]);
    provider.expire();
    await assert.rejects(
      getUpdates({ origin: 'https://api.weixin.qq.com', botId: 'fixture@im.bot', peerId: peer, token }, '', AbortSignal.timeout(3_000)),
      { kind: 'expired', message: 'iLink getupdates 返回错误 -14' },
    );
    const disconnecting = nextReload(host!, 'weixin');
    assert.equal((await qr('disconnect')).saved, true);
    await disconnecting;
    assert.equal((await qr('state')).step, 'qr-generate');
    assert.equal((await status()).state, 'idle');
    assert.equal(members().canReceive(weixin.id), false);
    assert.ok(!readFileSync(secret, 'utf8').includes(token));
    const nextLogin = await qr('generate');
    assert.equal(nextLogin.state, 'done', nextLogin.label);
    assert.match(typeof nextLogin.data === 'object' ? nextLogin.data.url : '', /^data:image\/png;base64,/);
    assert.equal((await qr('disconnect')).state, 'done');
    assert.deepEqual(provider.faults, []);
  } finally {
    await host?.stop();
    await provider.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('an account without an initial topic can choose and switch routes in WeChat and settings', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hostlet-weixin-routing-'));
  process.env.HOSTLET_HOST = '127.0.0.1';
  process.env.HOSTLET_PORT = process.env.HOSTLET_TEST_PORT ?? '0';
  process.env.HOSTLET_TOPICS_DIR = join(root, 'topics');
  process.env.HOSTLET_LOG = 'silent';
  const provider = await ilinkFixture();
  const home = join(root, 'home');
  let host = await startHost(['--home', home]);
  try {
    assert.deepEqual(host.problems, []);
    await installEchoAdapter(host);
    const packed = JSON.parse(execFileSync('npm', ['pack', '--json', '--pack-destination', root], { cwd: repo, encoding: 'utf8' }));
    const archive = new Uint8Array(readFileSync(join(root, packed[0].filename)));
    const call = async <T = Record<string, unknown>>(path: string, body?: object | Uint8Array<ArrayBuffer>, method = 'POST'): Promise<T> => {
      const response = await fetch(host.url + path, body === undefined ? {} : {
        method,
        headers: { origin: host.url, 'content-type': body instanceof Uint8Array ? 'application/octet-stream' : 'application/json' },
        body: body instanceof Uint8Array ? body : JSON.stringify(body),
      });
      const data = await response.json();
      assert.equal(response.status, 200, JSON.stringify(data));
      return data as T;
    };
    const status = () => call('/api/weixin/status');
    const qr = (step: string, args = {}) => call<ConfigurationOperationResult>('/api/plugins/weixin/qr/' + step, args);
    const rt = () => host.runtime;
    const topics = () => rt().get('topics');
    const messages = (id: string) => rt().get('messages').page(id);
    const sent = (text: RegExp) => provider.sent.map(sentText).find((reply) => text.test(reply));
    const batch = (from: string, cursor: string, ...incoming: ReturnType<typeof inbound>[]) =>
      provider.batches.set(from, { cursor, messages: incoming });
    const before = topics().create({ title: '接入前的主题' });
    const after = topics().create({ title: '接入后的主题' });
    const restricted = topics().create({ title: '不可接入的主题' });
    topics().update(restricted.id, { members: ['other-member'] });
    const assistant = rt().get('members').save({ name: '示例成员', handle: 'assistant', adapter: 'echo' });
    const explicit = rt().get('members').save({ name: '指定成员', handle: 'design', adapter: 'echo' });
    await call('/api/config', { scope: 'settings', updates: { 'a2a.defaultMember': assistant.id } }, 'PUT');

    assert.equal((await call('/api/plugins/install/archive?filename=' + packed[0].filename, archive)).state, 'started');
    type Action = { id: string; call: { ask: { key: string; topic: boolean; label: string; required?: boolean }[] } };
    const projection = await call<{ groups: { fields: { key: string; available: boolean; actions?: Action[]; default?: boolean; value?: boolean }[] }[] }>('/api/config?scope=plugin:weixin');
    const fields = projection.groups[0]!.fields;
    const scanner = fields.find((field) => field.key === 'weixin_qr_login')!;
    const picker = fields.find((field) => field.key === 'current_topic')!;
    assert.equal(scanner.available && picker.available, true);
    assert.deepEqual(scanner.actions![0]!.call.ask, []);
    assert.deepEqual(picker.actions![0]!.call.ask.map(({ key, topic, label }) => ({ key, topic, label })),
      [{ key: 'topicId', topic: true, label: '主题' }]);
    const proactivePush = fields.find((field) => field.key === 'allowProactivePush');
    assert.deepEqual([proactivePush?.default, proactivePush?.value], [true, true]);
    assert.match(readFileSync(join(home, 'plugins/weixin/skills/weixin/SKILL.md'), 'utf8'), /\/members/);
    assert.equal((await qr('generate')).state, 'done');
    for (const step of ['qr-status', 'qr-status', 'verify-code']) assert.equal((await qr('status')).step, step);
    const verified = nextReload(host, 'weixin');
    assert.equal((await qr('verify', { pin })).saved, true);
    await verified;
    assert.equal((await status()).state, 'topic_unavailable');
    assert.equal((await status()).topicId, undefined);
    const member = rt().get('members').list().find((m) => m.kind === 'plugin' && m.handle === 'weixin')!;
    assert.equal(member.suggest, false);
    assert.equal(member.name, '微信');
    assert.ok(member.avatarPath);
    const avatar = await fetch(host.url + member.avatarPath);
    assert.match(avatar.headers.get('content-type') ?? '', /^image\/svg\+xml/);
    assert.match(await avatar.text(), /微信客户端图标/);

    batch('', 'route1', inbound('51', '未选主题时的普通来信', 'start'), inbound('52', '/topics', 'start'),
      inbound('60', '/help', 'start'), inbound('64', '/search 接入前', 'start'));
    const missingRoute = /^当前主题不可用。\n最近活跃的主题/;
    const matchingTopic = /^匹配的主题\n1\. 接入前的主题/;
    await until(() => sent(missingRoute) && sent(/^最近活跃的主题/) &&
      sent(/^支持的命令[\s\S]*\/search <关键词>[\s\S]*\/members/) && sent(matchingTopic), 'an unbound conversation can list and search topics');
    assert.doesNotMatch(sent(missingRoute)!, /不可接入的主题/);
    assert.doesNotMatch(sent(matchingTopic)!, /接入后的主题|不可接入的主题/);
    assert.equal((await status()).topicId, undefined);
    assert.deepEqual(messages(before.id), []);
    assert.deepEqual(messages(after.id), []);
    const ordinary = '/useful 是普通消息';
    const named = '@design 行首点名\n!say 显式点名回信';
    batch('route1', 'route2', inbound('53', '/use 1', 'old-context'),
      inbound('54', ordinary, 'old-context'), inbound('61', '/members', 'old-context'), inbound('62', named, 'old-context'));
    await until(() => sent(/^已切到「接入前的主题」$/) && sent(/^【示例成员】[\s\S]*\/useful 是普通消息/) &&
      sent(/^【指定成员】\n显式点名回信$/), '/use takes effect in the same batch, with default and explicit replies');
    assert.deepEqual(messages(before.id).find((message) => message.content === ordinary)?.to, [assistant.id]);
    assert.deepEqual(messages(before.id).find((message) => message.content === named)?.to, [explicit.id]);
    assert.match(sent(/^当前主题可点名的成员[\s\S]*示例成员 @assistant/)!, /指定成员 @design/);

    const sendTo = async (topicId: string, content: string, replyTo?: string) => (await call<{ message: { id: string } }>(
      '/api/topics/' + topicId + '/messages', { targets: [member.id], content, replyTo },
    )).message.id;
    const floor = messages(before.id).find((message) => message.content === ordinary)!;
    const pushed = await sendTo(before.id, '默认开启的主动推送');
    const delivered = await sendTo(before.id, '可引用的旧回信', floor.id);
    const sentWork = (id: string) => provider.sent.some((message) => message.client_id === 'hostlet-' + id);
    await until(() => sentWork(pushed) && sentWork(delivered), 'default proactive push and the floor reply are both delivered');
    const oldReceipt = provider.receipts.get('hostlet-' + delivered)!;
    provider.sendResponses.set('旧主题的在途回信', 'timeout');
    const inFlight = await sendTo(before.id, '旧主题的在途回信', floor.id);
    const waiting = await sendTo(before.id, '旧主题的待发回信', floor.id);
    await until(() => provider.attempts.some((message) => message.client_id === 'hostlet-' + inFlight), 'old in-flight send is stalled');
    batch('route2', 'route3', inbound('55', '/use ' + after.id, 'new-context'),
      inbound('56', '带旧引用的新话', 'new-context', {
        item_list: [{ type: 1, text_item: { text: '带旧引用的新话' }, ref_msg: { svr_id: oldReceipt } }],
      }));
    await until(() => sent(/^已切到「接入后的主题」，「接入前的主题」中未送达的 2 条回信已丢弃$/), 'switch cancels the in-flight and queued reply');
    assert.equal(sentWork(inFlight), false);
    assert.equal(sentWork(waiting), false);
    assert.equal(messages(before.id).some((message) => message.content === '带旧引用的新话'), false);
    const unanchored = messages(after.id).find((message) => message.content === '带旧引用的新话');
    assert.deepEqual([unanchored?.from.id, unanchored?.replyTo], [member.id, null]);
    await until(() => sent(/^【示例成员】[\s\S]*带旧引用的新话/), 'the new topic also replies through its active route');

    await host.stop();
    host = await startHost(['--home', home]);
    assert.deepEqual(host.problems, []);
    assert.equal((await status()).topicId, after.id);
    batch('route3', 'route4', inbound('55', '/use ' + after.id, 'duplicate-context'), inbound('57', '/where', 'new-context'));
    await until(() => sent(/^当前主题是「接入后的主题」/), 'the selected route survives a host restart');
    assert.equal(provider.sent.map(sentText).filter((text) => text.startsWith('已切到「接入后的主题」')).length, 1);
    topics().archive(after.id);
    const firstInNew = '新主题的首条来信\n!say 新主题默认成员回信';
    batch('route4', 'route5', inbound('58', '归档后的普通来信', 'new-context'), inbound('59', '/new 独立的新主题', 'new-context'),
      inbound('63', firstInNew, 'new-context'));
    await until(() => sent(/^已切到「独立的新主题」/) && sent(/^【示例成员】\n新主题默认成员回信$/),
      '/new switches after archival and a plain first message gets a reply');
    const created = topics().get(String((await status()).topicId))!;
    assert.equal(created.defaultMember, assistant.id);
    assert.deepEqual(created.members, [member.id, assistant.id]);
    assert.deepEqual(messages(created.id).find((message) => message.content === firstInNew)?.to, [assistant.id]);
    assert.equal(messages(after.id).some((message) => message.content === '归档后的普通来信'), false);
    assert.equal(provider.sent.map(sentText).filter((text) => missingRoute.test(text)).length, 2);
    assert.equal((await call('/api/plugins/weixin/topic/select', { topicId: restricted.id })).state, 'error');
    assert.equal((await call('/api/plugins/weixin/topic/select', { topicId: before.id })).state, 'done');
    await until(() => sent(/^已切到「接入前的主题」，「独立的新主题」中未送达的 0 条回信已丢弃$/), 'console selection announces its switch in WeChat');
    assert.equal((await status()).topicId, before.id);
    assert.equal(sentWork(waiting), false);
    const disabling = nextReload(host, 'weixin');
    await call('/api/config', { scope: 'plugin:weixin', updates: { allowProactivePush: 'false' } }, 'PUT');
    await disabling;
    assert.equal((await call('/api/plugins/install/archive?filename=' + packed[0].filename + '&replace=1', archive)).state, 'started');
    assert.equal(rt().get('config').get('plugin:weixin', 'allowProactivePush'), false);
    assert.equal(rt().get('members').get(member.id)?.suggest, false);
    const ignored = await sendTo(before.id, '显式关闭后的主动推送');
    const floorReply = await sendTo(before.id, '关闭主动推送后仍回原楼', floor.id);
    await until(() => sentWork(floorReply), 'the original floor still receives replies with proactive push off');
    assert.equal(provider.attempts.some((message) => message.client_id === 'hostlet-' + ignored), false);
    assert.equal([...messages(before.id), ...messages(after.id), ...messages(created.id)]
      .some((message) => /^\/(use |where$|topics$|new |help$|members$)/.test(message.content)), false);
    assert.deepEqual(provider.faults, []);
  } finally {
    await host.stop();
    await provider.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('WeChat exchanges native image and file attachments with Hostlet in both directions', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hostlet-weixin-attachments-'));
  process.env.HOSTLET_HOST = '127.0.0.1';
  process.env.HOSTLET_PORT = process.env.HOSTLET_TEST_PORT ?? '0';
  process.env.HOSTLET_TOPICS_DIR = join(root, 'topics');
  process.env.HOSTLET_LOG = 'silent';
  const provider = await ilinkFixture();
  const home = join(root, 'home');
  const host = await startHost(['--home', home]);
  try {
    assert.deepEqual(host.problems, []);
    await installEchoAdapter(host);
    const packed = JSON.parse(execFileSync('npm', ['pack', '--json', '--pack-destination', root], { cwd: repo, encoding: 'utf8' }));
    const archive = new Uint8Array(readFileSync(join(root, packed[0].filename)));
    const call = async <T = Record<string, unknown>>(path: string, body?: object | Uint8Array<ArrayBuffer>, method = 'POST'): Promise<T> => {
      const response = await fetch(host.url + path, body === undefined ? {} : {
        method,
        headers: { origin: host.url, 'content-type': body instanceof Uint8Array ? 'application/octet-stream' : 'application/json' },
        body: body instanceof Uint8Array ? body : JSON.stringify(body),
      });
      const data = await response.json();
      assert.equal(response.status, 200, JSON.stringify(data));
      return data as T;
    };
    const topic = host.runtime.get('topics').create({ title: '微信原生附件验收' });
    const assistant = host.runtime.get('members').save({ name: '助手', handle: 'helper', adapter: 'echo' });
    await call('/api/config', { scope: 'settings', updates: { 'a2a.defaultMember': assistant.id } }, 'PUT');
    assert.equal((await call('/api/plugins/install/archive?filename=' + packed[0].filename, archive)).state, 'started');
    assert.equal((await call<ConfigurationOperationResult>('/api/plugins/weixin/qr/generate', {})).state, 'done');
    for (const step of ['qr-status', 'qr-status', 'verify-code']) {
      assert.equal((await call<ConfigurationOperationResult>('/api/plugins/weixin/qr/status', {})).step, step);
    }
    const verifying = nextReload(host, 'weixin');
    assert.equal((await call<ConfigurationOperationResult>('/api/plugins/weixin/qr/verify', { pin })).saved, true);
    await verifying;
    assert.equal((await call<ConfigurationOperationResult>('/api/plugins/weixin/topic/select', { topicId: topic.id })).state, 'done');
    const pushing = nextReload(host, 'weixin');
    await call('/api/config', { scope: 'plugin:weixin', updates: { allowProactivePush: 'true' } }, 'PUT');
    await pushing;
    const member = host.runtime.get('members').list().find((m) => m.kind === 'plugin' && m.handle === 'weixin')!;

    // 1. Encrypted inbound image (image_item.aeskey overrides media.aes_key), plaintext image & file from WeChat CDN
    const inPng = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex');
    const plainPng = Buffer.from('89504e470d0a1a0a0000000d4948445200000004000000040806000000a9f19e7e', 'hex');
    const inPdf = Buffer.from('%PDF-1.7 weixin-inbound-doc');
    const replyPng = Buffer.from('89504e470d0a1a0a0000000d494844520000000200000002080600000072b60d24', 'hex');
    const key1 = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
    const key2 = Buffer.from('ffeeddccbbaa99887766554433221100', 'hex');
    provider.cdnFiles.set('enc_img_1', encryptAesEcb(inPng, key1));
    provider.cdnFiles.set('plain_img_1', plainPng);
    provider.cdnFiles.set('enc_file_1', encryptAesEcb(inPdf, key2));
    provider.cdnFiles.set('enc_reply_1', encryptAesEcb(replyPng, key1));

    provider.batches.set('', {
      cursor: 'att1',
      messages: [
        inbound('101', '', 'att-ctx', {
          item_list: [{
            type: 2,
            image_item: {
              aeskey: key1.toString('hex'),
              media: { encrypt_query_param: 'enc_img_1', aes_key: Buffer.from(key2.toString('hex')).toString('base64') },
            },
          }],
        }),
        inbound('102', '', 'att-ctx', {
          item_list: [{ type: 4, file_item: { file_name: '方案.pdf', media: { encrypt_query_param: 'enc_file_1', aes_key: key2.toString('hex') } } }],
        }),
        inbound('105', '', 'att-ctx', {
          item_list: [{ type: 2, image_item: { media: { encrypt_query_param: 'plain_img_1' } } }],
        }),
      ],
    });
    const messages = () => host.runtime.get('messages').page(topic.id);
    await until(() => messages().some((m) => m.attachments.includes('attachments/image.png')) &&
      messages().some((m) => m.attachments.includes('attachments/image (2).png')) &&
      messages().some((m) => m.attachments.includes('attachments/方案.pdf')), 'WeChat inbound encrypted image, plaintext image and file saved');
    const imgMsg = messages().find((m) => m.attachments.includes('attachments/image.png'))!;
    const plainImgMsg = messages().find((m) => m.attachments.includes('attachments/image (2).png'))!;
    const fileMsg = messages().find((m) => m.attachments.includes('attachments/方案.pdf'))!;
    assert.equal(imgMsg.content, '');
    assert.equal(plainImgMsg.content, '');
    assert.equal(fileMsg.content, '');
    assert.deepEqual(Buffer.from(await (await fetch(host.url + '/api/topics/' + topic.id + '/attachments/image.png')).arrayBuffer()), inPng);
    assert.deepEqual(Buffer.from(await (await fetch(host.url + '/api/topics/' + topic.id + '/attachments/' + encodeURIComponent('image (2).png'))).arrayBuffer()), plainPng);
    assert.deepEqual(Buffer.from(await (await fetch(host.url + '/api/topics/' + topic.id + '/attachments/' + encodeURIComponent('方案.pdf'))).arrayBuffer()), inPdf);

    // 2. Outbound text + image + pdf attachment in the WeChat floor, plus attachment-only image
    const outPng = Buffer.from('89504e470d0a1a0a0000000d49484452000000030000000308060000005628b5bf', 'hex');
    const outPdf = Buffer.from('%PDF-1.7 hostlet-to-weixin');
    const upload = async (name: string, bytes: Buffer) => (await call<{ path: string }>(
      '/api/topics/' + topic.id + '/attachments?name=' + encodeURIComponent(name), new Uint8Array(bytes),
    )).path;
    const outPngPath = await upload('chart.png', outPng);
    const outPdfPath = await upload('report.pdf', outPdf);
    const sentBefore = provider.sent.length;
    const combined = await call<{ message: { id: string } }>('/api/topics/' + topic.id + '/messages', {
      content: '这是图表和报告', replyTo: imgMsg.id, attachments: [outPngPath, outPdfPath], targets: [],
    });
    await until(() => provider.sent.some((m) => m.client_id === `hostlet-${combined.message.id}-p2`), 'WeChat receives text + image + file');
    const outParts = provider.sent.slice(sentBefore).filter((m) => m.client_id.startsWith('hostlet-' + combined.message.id));
    assert.equal(outParts.length, 3);
    assert.match(outParts[0]!.item_list[0]!.text_item!.text, /这是图表和报告/);
    const imgItem = outParts[1]!.item_list[0]!.image_item!;
    assert.equal(outParts[1]!.item_list[0]!.type, 2);
    assert.deepEqual(provider.uploaded.get(imgItem.media.encrypt_query_param), { mediaType: 1, plaintext: outPng });
    const fileItem = outParts[2]!.item_list[0]!.file_item!;
    assert.equal(outParts[2]!.item_list[0]!.type, 4);
    assert.equal(fileItem.file_name, 'report.pdf');
    assert.equal(fileItem.len, String(outPdf.length));
    assert.deepEqual(provider.uploaded.get(fileItem.media.encrypt_query_param), { mediaType: 3, plaintext: outPdf });

    // Attachment-only outbound message (empty text)
    const imgOnly = await call<{ message: { id: string } }>('/api/topics/' + topic.id + '/messages', {
      content: '', replyTo: imgMsg.id, attachments: [outPngPath], targets: [],
    });
    await until(() => provider.sent.some((m) => m.client_id === 'hostlet-' + imgOnly.message.id), 'WeChat receives image-only outbound');
    const onlySent = provider.sent.find((m) => m.client_id === 'hostlet-' + imgOnly.message.id)!;
    assert.equal(onlySent.item_list[0]!.type, 2);
    assert.deepEqual(provider.uploaded.get(onlySent.item_list[0]!.image_item!.media.encrypt_query_param)?.plaintext, outPng);

    // 3. Proactive targeted message -> WeChat quotes it and replies with an image via credentialed member.reply
    const proactive = await call<{ message: { id: string } }>('/api/topics/' + topic.id + '/messages', {
      content: '请用图片回复', targets: [member.id],
    });
    await until(() => provider.receipts.has('hostlet-' + proactive.message.id), 'proactive prompt delivered');
    const proactiveReceipt = provider.receipts.get('hostlet-' + proactive.message.id)!;
    const sentImageReceipt = provider.receipts.get(`hostlet-${combined.message.id}-p1`)!;
    provider.batches.set('att1', {
      cursor: 'att2',
      messages: [
        inbound('103', '', 'att-ctx', {
          item_list: [{
            type: 2,
            image_item: { media: { encrypt_query_param: 'enc_reply_1', aes_key: key1.toString('hex') } },
            ref_msg: { svr_id: proactiveReceipt },
          }],
        }),
        inbound('104', '引用刚才那张图', 'att-ctx', {
          item_list: [{ type: 1, text_item: { text: '引用刚才那张图' }, ref_msg: { svr_id: sentImageReceipt } }],
        }),
      ],
    });
    await until(() => messages().some((m) => m.replyTo === proactive.message.id && m.attachments.length === 1) &&
      messages().some((m) => m.content === '引用刚才那张图'), 'WeChat credentialed image reply and image-quote routing');
    const replyMsg = messages().find((m) => m.replyTo === proactive.message.id && m.from.id === member.id)!;
    assert.equal(replyMsg.content, '');
    assert.equal(replyMsg.thread, proactive.message.id);
    assert.deepEqual(Buffer.from(await (await fetch(host.url + '/api/topics/' + topic.id + '/attachments/' +
      encodeURIComponent(replyMsg.attachments[0]!.replace(/^attachments\//, '')))).arrayBuffer()), replyPng);
    const quoteImgMsg = messages().find((m) => m.content === '引用刚才那张图')!;
    assert.equal(quoteImgMsg.thread, imgMsg.id);

    // 4. Outbound symlink attachment: rejected on direct send, and swapped-in symlink falls back without crashing deliver()
    const outsideSecret = join(root, 'outside-secret.txt');
    writeFileSync(outsideSecret, 'never-leak-this');
    symlinkSync(outsideSecret, join(topic.dir, 'attachments', 'evil.txt'));
    const rejectDirectSymlink = await fetch(host.url + '/api/topics/' + topic.id + '/messages', {
      method: 'POST',
      headers: { origin: host.url, 'content-type': 'application/json' },
      body: JSON.stringify({ content: '', replyTo: imgMsg.id, attachments: ['attachments/evil.txt'], targets: [] }),
    });
    assert.equal(rejectDirectSymlink.status, 400);

    const swapPath = await upload('swap.txt', Buffer.from('safe-before-swap'));
    provider.sendResponses.set('符号链接替换测试', 503);
    const symlinkMsg = await call<{ message: { id: string } }>('/api/topics/' + topic.id + '/messages', {
      content: '符号链接替换测试', replyTo: imgMsg.id, attachments: [swapPath], targets: [],
    });
    await until(() => provider.attempts.some((m) => m.client_id === 'hostlet-' + symlinkMsg.message.id), 'symlink swap test paused on 503');
    unlinkSync(join(topic.dir, swapPath));
    symlinkSync(outsideSecret, join(topic.dir, swapPath));
    provider.sendResponses.delete('符号链接替换测试');
    const afterSymlink = await call<{ message: { id: string } }>('/api/topics/' + topic.id + '/messages', {
      content: '符号链接之后的正常消息', replyTo: imgMsg.id, targets: [],
    });
    await until(() => provider.sent.some((m) => m.client_id === 'hostlet-' + afterSymlink.message.id), 'deliver continues after rejected symlink attachment');
    const symlinkPart = provider.sent.find((m) => m.client_id === `hostlet-${symlinkMsg.message.id}-p1`)!;
    assert.match(sentText(symlinkPart), /［附件未发送：swap\.txt（附件文件不存在）］/);
    assert.doesNotMatch(sentText(symlinkPart), /never-leak-this/);
    assert.equal((await call<{ state: string }>('/api/weixin/status')).state, 'bound');

    // 4b. Local original references: live bytes, edited original, moved original fallback, and old physical copy
    const extDir = mkdtempSync(join(tmpdir(), 'hostlet-weixin-local-orig-'));
    try {
      const extPng = join(extDir, 'live.png');
      const extPdf = join(extDir, 'report.pdf');
      const livePng = Buffer.from('89504e470d0a1a0a0000000d4948445200000006000000060806000000e0ccdf80', 'hex');
      const livePdfV1 = Buffer.from('%PDF-1.7 weixin-local-original-v1');
      const livePdfV2 = Buffer.from('%PDF-1.7 weixin-local-original-v2-edited');
      writeFileSync(extPng, livePng);
      writeFileSync(extPdf, livePdfV1);
      const reference = async (filePath: string) => (await call<{ path: string }>(
        '/api/topics/' + topic.id + '/attachments/reference', { source: pathToFileURL(filePath).href },
      )).path;
      const refPngPath = await reference(extPng);
      const refPdfPath = await reference(extPdf);
      assert.equal(refPngPath, 'attachments/live.png');
      assert.equal(refPdfPath, 'attachments/report (2).pdf');
      assert.equal(existsSync(join(topic.dir, refPngPath)), false, 'local original image is not copied into attachments/');
      assert.equal(existsSync(join(topic.dir, refPdfPath)), false, 'local original file is not copied into attachments/');

      const liveMsg = await call<{ message: { id: string } }>('/api/topics/' + topic.id + '/messages', {
        content: '', replyTo: imgMsg.id, attachments: [refPngPath, refPdfPath], targets: [],
      });
      await until(() => provider.sent.some((m) => m.client_id === `hostlet-${liveMsg.message.id}-p1`), 'WeChat receives local original image and file');
      const liveImgSent = provider.sent.find((m) => m.client_id === 'hostlet-' + liveMsg.message.id)!;
      const liveFileSent = provider.sent.find((m) => m.client_id === `hostlet-${liveMsg.message.id}-p1`)!;
      assert.equal(liveImgSent.item_list[0]!.type, 2);
      assert.deepEqual(provider.uploaded.get(liveImgSent.item_list[0]!.image_item!.media.encrypt_query_param), { mediaType: 1, plaintext: livePng });
      assert.equal(liveFileSent.item_list[0]!.type, 4);
      assert.equal(liveFileSent.item_list[0]!.file_item!.file_name, 'report (2).pdf');
      assert.equal(liveFileSent.item_list[0]!.file_item!.len, String(livePdfV1.length));
      assert.deepEqual(provider.uploaded.get(liveFileSent.item_list[0]!.file_item!.media.encrypt_query_param), { mediaType: 3, plaintext: livePdfV1 });

      // Edit original outside Hostlet -> next send reads updated bytes
      writeFileSync(extPdf, livePdfV2);
      const editedMsg = await call<{ message: { id: string } }>('/api/topics/' + topic.id + '/messages', {
        content: '', replyTo: imgMsg.id, attachments: [refPdfPath], targets: [],
      });
      await until(() => provider.sent.some((m) => m.client_id === 'hostlet-' + editedMsg.message.id), 'WeChat receives edited local original');
      const editedSent = provider.sent.find((m) => m.client_id === 'hostlet-' + editedMsg.message.id)!;
      assert.equal(editedSent.item_list[0]!.type, 4);
      assert.equal(editedSent.item_list[0]!.file_item!.file_name, 'report (2).pdf');
      assert.equal(editedSent.item_list[0]!.file_item!.len, String(livePdfV2.length));
      assert.deepEqual(provider.uploaded.get(editedSent.item_list[0]!.file_item!.media.encrypt_query_param), { mediaType: 3, plaintext: livePdfV2 });

      // Move original away after queuing -> graceful fallback text, and old physical copy still works
      provider.sendResponses.set('移走原件测试', 503);
      const movedMsg = await call<{ message: { id: string } }>('/api/topics/' + topic.id + '/messages', {
        content: '移走原件测试', replyTo: imgMsg.id, attachments: [refPdfPath], targets: [],
      });
      await until(() => provider.attempts.some((m) => m.client_id === 'hostlet-' + movedMsg.message.id), 'weixin move test paused on 503');
      renameSync(extPdf, extPdf + '.moved');
      provider.sendResponses.delete('移走原件测试');
      const oldCopyMsg = await call<{ message: { id: string } }>('/api/topics/' + topic.id + '/messages', {
        content: '', replyTo: imgMsg.id, attachments: [outPdfPath], targets: [],
      });
      await until(() => provider.sent.some((m) => m.client_id === 'hostlet-' + oldCopyMsg.message.id), 'old physical copy still sends after original moved');
      const movedFallback = provider.sent.find((m) => m.client_id === `hostlet-${movedMsg.message.id}-p1`)!;
      assert.match(sentText(movedFallback), /［附件未发送：report \(2\)\.pdf（附件文件不存在）］/);
      const oldCopySent = provider.sent.find((m) => m.client_id === 'hostlet-' + oldCopyMsg.message.id)!;
      assert.equal(oldCopySent.item_list[0]!.type, 4);
      assert.equal(oldCopySent.item_list[0]!.file_item!.file_name, 'report.pdf');
      assert.deepEqual(provider.uploaded.get(oldCopySent.item_list[0]!.file_item!.media.encrypt_query_param), { mediaType: 3, plaintext: outPdf });
    } finally {
      provider.sendResponses.delete('移走原件测试');
      rmSync(extDir, { recursive: true, force: true });
    }

    // 5. Quoted image-only download failure falls back on the original floor and lets the batch advance
    const proactive2 = await call<{ message: { id: string } }>('/api/topics/' + topic.id + '/messages', {
      content: '请再发一张图', targets: [member.id],
    });
    await until(() => provider.receipts.has('hostlet-' + proactive2.message.id), 'second proactive prompt delivered');
    const proactive2Receipt = provider.receipts.get('hostlet-' + proactive2.message.id)!;
    provider.batches.set('att2', {
      cursor: 'att3',
      messages: [
        inbound('106', '', 'att-ctx', {
          item_list: [{
            type: 2,
            image_item: { media: { encrypt_query_param: 'missing_img_404' } },
            ref_msg: { svr_id: proactive2Receipt },
          }],
        }),
        inbound('107', '下载失败后的下一条消息', 'att-ctx'),
      ],
    });
    await until(() => messages().some((m) => m.replyTo === proactive2.message.id && m.content === '［图片下载失败］') &&
      messages().some((m) => m.content === '下载失败后的下一条消息'), 'quoted download failure posts fallback and batch continues');
    const failedReply = messages().find((m) => m.replyTo === proactive2.message.id && m.from.id === member.id)!;
    assert.deepEqual([failedReply.thread, failedReply.attachments], [proactive2.message.id, []]);

    // 6. Topic switch during an in-flight CDN download routes the attachment to the newly selected topic
    const topicB = host.runtime.get('topics').create({ title: '切换后的附件主题' });
    const slowPng = Buffer.from('89504e470d0a1a0a0000000d49484452000000050000000508060000008df26e2e', 'hex');
    provider.cdnFiles.set('slow_img_1', slowPng);
    let markStarted!: () => void;
    let releaseDownload!: () => void;
    const downloadStarted = new Promise<void>((resolve) => { markStarted = resolve; });
    const downloadGate = new Promise<void>((resolve) => { releaseDownload = resolve; });
    provider.cdnHooks.set('slow_img_1', async () => {
      markStarted();
      await downloadGate;
    });
    const topicACountBefore = messages().length;
    provider.batches.set('att3', {
      cursor: 'att4',
      messages: [
        inbound('108', '', 'att-ctx', {
          item_list: [{ type: 2, image_item: { media: { encrypt_query_param: 'slow_img_1' } } }],
        }),
      ],
    });
    await downloadStarted;
    assert.equal((await call<ConfigurationOperationResult>('/api/plugins/weixin/topic/select', { topicId: topicB.id })).state, 'done');
    releaseDownload();
    const messagesB = () => host.runtime.get('messages').page(topicB.id);
    await until(() => messagesB().some((m) => m.attachments.includes('attachments/image.png')), 'in-flight download lands in the switched topic');
    assert.equal(messages().length, topicACountBefore);
    assert.deepEqual(Buffer.from(await (await fetch(host.url + '/api/topics/' + topicB.id + '/attachments/image.png')).arrayBuffer()), slowPng);
    assert.deepEqual(provider.faults, []);
  } finally {
    await host.stop();
    await provider.close();
    rmSync(root, { recursive: true, force: true });
  }
});
