import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { ConfigurationOperationResult } from 'hostlet/sdk';
import { getUpdates, providerOrigin } from '../src/ilink.ts';
import { ilinkFixture, inbound, peer, pin, token } from './ilink-fixture.ts';

const repo = fileURLToPath(new URL('..', import.meta.url));
const hostRepo = process.env.HOSTLET_REPO ?? fileURLToPath(new URL('../../../hostlet', import.meta.url));
const { startHost } = await import(pathToFileURL(join(hostRepo, 'src/main.ts')).href) as typeof import('hostlet');
const sentText = (message: { item_list: { text_item: { text: string } }[] }) => message.item_list[0]!.text_item.text;

async function until(check: () => unknown | Promise<unknown>, label: string) {
  for (let i = 0; i < 140; i++) {
    const value = await check();
    if (value) return;
    await delay(50);
  }
  assert.fail('Timed out: ' + label);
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

    const call = async <T = Record<string, unknown>>(path: string, body?: object | Uint8Array<ArrayBuffer>): Promise<T> => {
      const response = await fetch(host!.url + path, body === undefined ? { headers: { connection: 'close' } } : {
        method: 'POST',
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
    if (previous) {
      const login = await call<{ id: string; state: string }>('/api/weixin/login', { topicId: target.id });
      assert.equal(login.state, 'waiting');
      const poll = (args = {}) => call('/api/weixin/login/poll', { id: login.id, ...args });
      for (const state of ['waiting', 'scanned', 'pin']) assert.equal((await poll()).state, state);
      assert.equal((await poll({ pin })).state, 'confirmed');
    } else {
      assert.equal((await install(true)).state, 'started');
      const login = await qr('generate', { topicId: target.id });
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
      assert.equal((await qr('verify', { pin })).saved, true);
      assert.equal((await qr('state')).step, 'disconnect');
    }
    const linked = await status();
    assert.equal(linked.topicId, target.id);
    assert.equal(linked.contextReady, false);
    const weixin = members().list().find((one) => one.handle === linked.handle)!;
    assert.equal(weixin.kind, 'plugin');
    assert.equal(members().canReceive(weixin.id), true);
    const secret = join(home, 'secrets/weixin.json');
    assert.equal(statSync(secret).mode & 0o777, 0o600);
    assert.ok(readFileSync(secret, 'utf8').includes(token));
    assert.ok(!JSON.stringify(await call('/api/plugins/weixin')).includes(token));
    assert.ok(!JSON.stringify(linked).includes(token));

    provider.batches.set('', { cursor: 'cursor-one', messages: [
      inbound('18446744073709551614', 'Test message\n!say Echo via message event', 'context-one'),
      inbound('3', 'outside peer', 'foreign', { from_user_id: 'another@im.wechat' }),
      inbound('4', 'outside group', 'foreign', { group_id: 'room' }),
      inbound('5', 'bot echo', 'foreign', { message_type: 2 }),
    ] });
    await until(() => provider.sent.length === 1, 'Echo reply subscribed from Hostlet');
    const initial = messages().page(target.id);
    const floor = initial.find((message) => message.from.id === weixin.id)!;
    const echoReply = initial.find((message) => message.from.id === echo.id)!;
    assert.deepEqual(floor.to, [echo.id]);
    assert.deepEqual([echoReply.thread, echoReply.replyTo], [floor.id, floor.id]);
    assert.equal(echoReply.to.includes(weixin.id), false);
    assert.equal(sentText(provider.sent[0]!), '【Echo】\nEcho via message event');
    assert.equal(provider.sent[0]!.context_token, 'context-one');

    provider.batches.set('cursor-one', { cursor: 'cursor-two', messages: [
      inbound('18446744073709551614', 'duplicate', 'old'),
      inbound('18446744073709551615', 'Test message\n!say Another inbound', 'context-two'),
    ] });
    await until(() => provider.sent.length === 2, 'two distinct uint64 IDs and replay deduplication');
    assert.equal(messages().page(target.id).filter((message) => message.from.id === weixin.id).length, 2);
    await call('/api/topics/' + target.id + '/messages', { replyTo: floor.id, targets: [], content: 'Human reply in first floor' });
    const direct = await call<{ message: { id: string } }>('/api/topics/' + target.id + '/messages', {
      content: '@' + weixin.handle + '\u2063 Explicit dispatch',
    });
    await until(() => provider.sent.length === 4, 'thread and explicit member paths');
    assert.deepEqual(provider.sent.slice(2).map((message) => message.context_token), ['context-two', 'context-two']);
    assert.match(sentText(provider.sent[3]!), /Explicit dispatch/);

    await call('/api/topics/' + target.id + '/messages', { targets: [], content: 'Unlinked message' });
    await call('/api/topics/' + other.id + '/messages', { targets: [weixin.id], content: 'Another topic' });
    await until(() => messages().page(other.id).some((message) =>
      message.from.id === weixin.id && message.content === '请在微信已绑定的主题发送。'), 'unbound topic explains delivery scope');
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
    assert.equal(provider.attempts.length, 4);

    const send = async (content: string) => (await call<{ message: { id: string } }>('/api/topics/' + target.id + '/messages', {
      targets: [weixin.id], content,
    })).message.id;
    const attempts = (id: string) => provider.attempts.filter((message) => message.client_id === 'hostlet-' + id);
    const reachedWeChat = (id: string) => provider.sent.some((message) => message.client_id === 'hostlet-' + id);

    let blocked: string | undefined;
    if (installed.version === '0.1.0') {
      provider.sendResponses.set('Blocked on the previous version', { ret: -3 });
      blocked = await send('Blocked on the previous version');
    } else {
      provider.pause(true);
    }
    const resumed = await send('Survives reload');
    await until(async () => attempts(blocked ?? resumed).length === 1 && (await status()).state === 'recovering', 'a queued send failed before replacing the archive');
    await call('/api/plugins/weixin/switch', { action: 'disable' });
    assert.equal(members().canReceive(weixin.id), false);
    await call('/api/topics/' + target.id + '/messages', { replyTo: floor.id, targets: [], content: 'Wrote while disabled' });
    await host.stop();
    host = await startHost(['--home', home]);
    assert.deepEqual(host.problems, []);
    assert.equal(members().canReceive(weixin.id), false);
    provider.pause(false);
    const upgraded = await install(true);
    assert.equal(upgraded.state, 'stopped');
    assert.equal(upgraded.version, version);
    await call('/api/plugins/weixin/switch', { action: 'enable' });
    await until(() => provider.sent.length === 5, 'outbox resumed after stop, restart and overwrite');
    assert.equal(provider.sent[4]!.client_id, 'hostlet-' + resumed);
    assert.match(sentText(provider.sent[4]!), /Survives reload/);
    if (blocked) {
      assert.equal(attempts(blocked).length, 2);
      assert.equal(reachedWeChat(blocked), false);
      await until(async () => (await status()).error === undefined, 'successful send clears the old queue-head failure');
    } else {
      assert.equal(attempts(resumed).length, 2);
    }
    assert.equal(provider.cursors.at(-1), 'cursor-two');

    const quoteAnchor = provider.receipts.get(provider.sent[3]!.client_id)!;
    provider.batches.set('cursor-two', { cursor: 'cursor-three', messages: [
      inbound('11', 'Quoted from WeChat', 'context-three', {
        item_list: [{ type: 1, text_item: { text: 'Quoted from WeChat' }, ref_msg: { svr_id: quoteAnchor } }],
      }),
    ] });
    await until(() => messages().page(target.id).some((message) => message.content === 'Quoted from WeChat'), 'quoted reply after restart');
    const quoted = messages().page(target.id).find((message) => message.content === 'Quoted from WeChat')!;
    assert.deepEqual([quoted.from.id, quoted.thread, quoted.replyTo, quoted.read], [
      weixin.id, direct.message.id, direct.message.id, [direct.message.id],
    ]);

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

    provider.expire();
    await assert.rejects(
      getUpdates({ origin: 'https://api.weixin.qq.com', botId: 'fixture@im.bot', peerId: peer, token }, '', AbortSignal.timeout(3_000)),
      { kind: 'expired', message: 'iLink getupdates 返回错误 -14' },
    );
    assert.equal((await qr('disconnect')).saved, true);
    assert.equal((await qr('state')).step, 'qr-generate');
    assert.equal((await status()).state, 'idle');
    assert.equal(members().canReceive(weixin.id), false);
    assert.ok(!readFileSync(secret, 'utf8').includes(token));
    const nextLogin = await qr('generate', { topicId: target.id });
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
