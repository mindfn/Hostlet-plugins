// node --require ./test/loopback.cjs test/acceptance.mjs <packed.tgz> [host-port] [webhook-port] [previous.tgz]
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createHash, createCipheriv, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

import { RegistrationFixture, qrAppId, qrSecret, scanner } from './registration-fixture.mjs';
import { signingCards } from '../../shared/test-im-cards.mts';
import { installEchoAdapter } from '../../shared/test-echo.mjs';

const require = createRequire(import.meta.url);
const sdkDeps = createRequire(require.resolve('@larksuiteoapi/node-sdk'));
const { WebSocketServer } = sdkDeps('ws');
const Frame = sdkDeps('protobufjs').parse(
  'syntax="proto2";message Header{required string key=1;required string value=2;}' +
  'message Frame{required uint64 SeqID=1;required uint64 LogID=2;required int32 service=3;' +
  'required int32 method=4;repeated Header headers=5;optional bytes payload=8;}', { keepCase: true }).root.lookupType('Frame');
const [, , archivePath, hostPort = '0', hookPort = '4518', previousPath] = process.argv;
const archive = await readFile(archivePath);
const firstArchive = previousPath ? await readFile(previousPath) : archive;
const home = await mkdtemp(join(tmpdir(), 'hostlet-feishu-verification-'));
process.env.HOSTLET_HOST = '127.0.0.1';
process.env.HOSTLET_PORT = hostPort;
process.env.HOSTLET_TOPICS_DIR = join(home, 'topics');
process.env.HOSTLET_LOG = 'silent';
process.env.NO_PROXY = process.env.no_proxy = '127.0.0.1,localhost';
const { startHost } = await import(process.env.FEISHU_HOSTLET_ENTRY ?? 'hostlet');
const appId = 'cli_fixture', token = 'fixture-verification', encryptKey = 'fixture-encryption';
const sent = [], attempts = [], byUuid = new Map();
const inboundResources = new Map();
const uploadedImages = new Map();
const uploadedFiles = new Map();
let rejectWord, socket, ack, tokenCalls = 0, connectionCalls = 0, botCalls = 0;
const registration = new RegistrationFixture();
const remote = createServer(async (req, res) => {
  const raw = []; for await (const part of req) raw.push(part);
  const rawBytes = Buffer.concat(raw);
  function json(status, value) { res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value)); }
  const pathname = new URL(req.url, 'http://localhost').pathname;
  const content = rawBytes.toString();
  if (pathname === '/oauth/v1/app/registration') {
    return json(...registration.reply(req.headers['x-fixture-host'], content));
  }
  const resourceMatch = pathname.match(/^\/open-apis\/im\/v1\/messages\/([^/]+)\/resources\/([^/]+)$/);
  if (resourceMatch) {
    assert.equal(req.headers.authorization, 'Bearer fixture-tenant');
    const key = decodeURIComponent(resourceMatch[1]) + ':' + decodeURIComponent(resourceMatch[2]);
    const item = inboundResources.get(key);
    if (!item) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': item.contentType || 'application/octet-stream' }).end(item.bytes);
    return;
  }
  if (pathname === '/open-apis/im/v1/images' || pathname === '/open-apis/im/v1/files') {
    assert.equal(req.headers.authorization, 'Bearer fixture-tenant');
    const form = await new Response(rawBytes, { headers: { 'content-type': req.headers['content-type'] } }).formData();
    if (pathname === '/open-apis/im/v1/images') {
      assert.equal(form.get('image_type'), 'message');
      const file = form.get('image');
      const bytes = Buffer.from(await file.arrayBuffer());
      const key = 'img_up_' + (uploadedImages.size + 1);
      uploadedImages.set(key, { name: file.name, bytes });
      return json(200, { code: 0, data: { image_key: key } });
    }
    const file = form.get('file');
    const bytes = Buffer.from(await file.arrayBuffer());
    const key = 'file_up_' + (uploadedFiles.size + 1);
    uploadedFiles.set(key, { fileType: form.get('file_type'), fileName: form.get('file_name'), bytes });
    return json(200, { code: 0, data: { file_key: key } });
  }
  const body = content ? JSON.parse(content) : {};
  if (pathname === '/callback/ws/endpoint') {
    connectionCalls++;
    assert.ok([appId, qrAppId].includes(body.AppID));
    return json(200, { code: 0, msg: 'ok', data: { URL: 'ws://127.0.0.1:' + remote.address().port + '/socket?device_id=x&service_id=1',
      ClientConfig: { PingInterval: 60, ReconnectCount: -1, ReconnectInterval: 1, ReconnectNonce: 0 } } });
  }
  if (pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
    assert.ok([appId, qrAppId].includes(body.app_id));
    assert.equal(body.app_secret, body.app_id === qrAppId ? qrSecret : 'fixture-secret'); tokenCalls++;
    return json(200, { code: 0, tenant_access_token: 'fixture-tenant', expire: 7200 });
  }
  assert.equal(req.headers.authorization, 'Bearer fixture-tenant');
  if (pathname === '/open-apis/bot/v3/info/') { botCalls++; return json(200, { code: 0, bot: { open_id: 'ou_robot' } }); }
  const parent = pathname.match(/^\/open-apis\/im\/v1\/messages\/([^/]+)\/reply$/)?.[1];
  const idType = new URL(req.url, 'http://localhost').searchParams.get('receive_id_type');
  assert.ok(parent || (pathname === '/open-apis/im/v1/messages' && ['chat_id', 'open_id'].includes(idType)), req.url);
  assert.ok(['text', 'image', 'file', 'audio'].includes(body.msg_type), body.msg_type);
  const parsed = JSON.parse(body.content);
  const text = typeof parsed.text === 'string' ? parsed.text : '';
  attempts.push({ uuid: body.uuid, msgType: body.msg_type, text, payload: parsed, chat: body.receive_id, parent });
  if (rejectWord && text.includes(rejectWord)) return json(503, {});
  if (!byUuid.has(body.uuid)) {
    const id = 'om_sent_' + (sent.length + 1);
    sent.push({ msgType: body.msg_type, text, payload: parsed, chat: body.receive_id, idType, domain: req.headers['x-fixture-host'], parent, id, uuid: body.uuid }); byUuid.set(body.uuid, id);
  }
  return json(200, { code: 0, data: { message_id: byUuid.get(body.uuid) } });
});
const wss = new WebSocketServer({ server: remote, path: '/socket' });
wss.on('connection', (ws) => {
  socket = ws;
  ws.on('message', (bytes) => {
    const frame = Frame.decode(bytes);
    if (frame.method === 1) ack = JSON.parse(Buffer.from(frame.payload).toString());
  });
});
const listening = once(remote, 'listening');
remote.listen(0, '127.0.0.1'); await listening;
process.env.FEISHU_FIXTURE_ORIGIN = 'http://127.0.0.1:' + remote.address().port;
process.env.HTTPS_PROXY = process.env.https_proxy = process.env.FEISHU_FIXTURE_ORIGIN;
let host;
async function start() { host = await startHost(['--home', home]); assert.deepEqual(host.problems, []); }
const http = async (path, body, method = 'POST') => {
  const res = await fetch(host.url + path, body === undefined ? { headers: { connection: 'close' } } : {
    method, headers: { connection: 'close', origin: host.url, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const value = await res.json(); assert.equal(res.status, 200, JSON.stringify(value)); return value;
};
async function install(replace = false) {
  const res = await fetch(host.url + '/api/plugins/install/archive?filename=feishu.tgz' + (replace ? '&replace=1' : ''), {
    method: 'POST', headers: { connection: 'close', origin: host.url, 'content-type': 'application/octet-stream' }, body: replace ? archive : firstArchive,
  });
  assert.equal(res.status, 200, await res.text());
  assert.equal((await http('/api/plugins/feishu')).state, 'started');
}
const status = () => http('/api/plugins/feishu/status');
const configure = (updates) => http('/api/config', { scope: 'plugin:feishu', updates }, 'PUT');
const pushSetting = async () => (await http('/api/config?scope=plugin:feishu')).groups[0].fields.find((field) => field.key === 'allowProactivePush');
const owner = { kind: 'member', id: 'owner' };
async function until(read, label) {
  for (let i = 0; i < 300; i++) { const v = await read(); if (v) return v; await delay(20); }
  throw new Error('Timed out: ' + label);
}
// Configuration operations acknowledge the write before the plugin finishes its own reload.
async function afterConfigReload(action) {
  let reloaded = false;
  const off = host.runtime._listen('plugin.changed', ({ name, kind }) => {
    if (name === 'feishu' && kind === 'reloaded') reloaded = true;
  });
  try {
    const result = await action();
    assert.equal(result.saved, true);
    await until(() => reloaded, 'Feishu reload after saving the configuration operation');
    return result;
  } finally {
    off();
  }
}
const wrap = (event) => ({ schema: '2.0', header: { app_id: appId, token, event_type: 'im.message.receive_v1', event_id: 'event_' + event.message.message_id }, event });
function event(id, chat, text, parent, group = false) {
  return { sender: { sender_type: 'user', sender_id: { open_id: 'ou_human' } },
    message: { chat_id: chat, message_id: id, message_type: 'text', chat_type: group ? 'group' : 'p2p', content: JSON.stringify({ text }),
      parent_id: parent, mentions: group && text.startsWith('@_user_1') ? [{ key: '@_user_1', id: { open_id: 'ou_robot' } }] : [] } };
}
const webhook = (data, headers = {}) => fetch('http://127.0.0.1:' + hookPort + '/feishu/events', {
  method: 'POST', headers: { connection: 'close', 'content-type': 'application/json', ...headers }, body: typeof data === 'string' ? data : JSON.stringify(data),
});
async function push(id, chat, text, parent, group) {
  const res = await webhook(wrap(event(id, chat, text, parent, group)));
  assert.equal(res.status, 200, await res.text());
}
const say = (topic, content, targets = [], replyTo) => http('/api/topics/' + topic + '/messages', { content, targets, ...(replyTo && { replyTo }) });
const timeline = (topic, member) => host.runtime.get('messages').forMember(member ?? null).page(topic, { limit: 200 });
const outbound = (word) => sent.find((m) => m.text.includes(word));
const passed = (label) => console.log('PASS ' + label);

try {
  await start(); console.log('Hostlet ' + host.url + ', webhook 127.0.0.1:' + hookPort + ', mock Feishu ' + process.env.FEISHU_FIXTURE_ORIGIN);
  await installEchoAdapter(host);
  await install(); assert.equal((await status()).state, 'unconfigured');
  assert.equal(tokenCalls + connectionCalls, 0);
  const initialVersion = (await http('/api/plugins/feishu')).version;
  assert.deepEqual(registration.visits, []);
  const members = host.runtime.get('members'), topics = host.runtime.get('topics');
  const echo = members.save({ name: 'Echo', handle: 'echo', adapter: 'echo' });
  const one = topics.create({ title: '飞书私聊' }).id, two = topics.create({ title: '飞书群' }).id;
  const routes = [{ chatId: 'oc_dm', topicId: one, name: '飞书私聊' }, { chatId: 'oc_group', topicId: two, name: '协作群' }];
  await configure({ mode: 'webhook', appId, appSecret: 'fixture-secret', verificationToken: token, port: hookPort, bindings: JSON.stringify(routes) });
  const initial = await status(); assert.equal(initial.state, 'listening');
  const dm = initial.bindings.find((b) => b.topicId === one).memberId, group = initial.bindings.find((b) => b.topicId === two).memberId;
  assert.notEqual(dm, group); assert.equal(members.get(dm).kind, 'plugin'); assert.ok(members.get(dm).avatarPath);
  assert.equal(host.runtime.get('members').canReceive(dm), true);
  const scoped = await host.runtime.get('entry').invoke('feishu.status', {}, { member: echo, topicId: one });
  assert.deepEqual(scoped.bindings.map((b) => b.memberId), [dm]);
  assert.equal((await webhook({ type: 'url_verification', token: 'bad', challenge: 'x' })).status, 403);
  assert.deepEqual(await (await webhook({ type: 'url_verification', token, challenge: 'fixture' })).json(), { challenge: 'fixture' });
  const foreign = wrap(event('om_wrong', 'oc_dm', 'wrong app')); foreign.header.app_id = 'other';
  assert.equal((await webhook(foreign)).status, 403);
  passed('离线安装与空配置、两个可点名成员、成员查询范围、回调鉴权');

  await Promise.all([push('om_in', 'oc_dm', '同一条入站'), push('om_in', 'oc_dm', '同一条入站')]);
  const head = timeline(one).find((m) => m.content === '同一条入站');
  assert.equal(head.from.id, dm); assert.equal(timeline(one).filter((m) => m.from.id === dm).length, 1);
  await push('om_other', 'oc_unknown', '未授权的群');
  await push('om_unmentioned', 'oc_group', '群内闲聊', undefined, true);
  await push('om_group', 'oc_group', '@_user_1 群内提问', undefined, true);
  assert.equal(timeline(two).length, 1); assert.match(timeline(two)[0].content, /ou_human/); assert.equal(botCalls, 1);
  topics.update(one, { defaultMember: echo.id });
  await push('om_to_echo', 'oc_dm', 'Echo 往返\n!say Echo 确认收到');
  const echoed = await until(() => sent.find((m) => m.parent === 'om_to_echo'), 'actual Echo reply');
  assert.match(echoed.text, /Echo/); topics.update(one, { defaultMember: null });
  assert.equal(sent.filter((m) => !m.parent && m.chat === 'oc_dm').length, 0);
  passed('并发去重、群点名校验、未绑定会话、无自回声、真实 Echo 开轮与飞书引用回发');

  const request = (await say(one, '请点名协作者', [dm], head.id)).message;
  const question = await until(() => outbound('请点名协作者'), 'directed send');
  assert.equal(question.parent, 'om_in');
  const beforePush = await pushSetting();
  assert.equal(beforePush.value, beforePush.default);
  if (initialVersion === '0.5.1') assert.equal(beforePush.value, false);
  assert.equal(JSON.parse(await readFile(join(home, 'plugins/feishu/settings.json'), 'utf8')).allowProactivePush, undefined);
  await install(true);
  if (previousPath) {
    const version = require('../package.json').version;
    assert.equal((await http('/api/plugins/feishu')).version, version);
    passed('从 ' + initialVersion + ' 实际覆盖升级至 ' + version);
  }
  assert.equal((await status()).bindings.find((b) => b.topicId === one).memberId, dm);
  for (const id of [dm, group]) {
    assert.equal(members.get(id).suggest, false);
    assert.equal(members.get(id).needsHandling, true);
    assert.equal(members.canReceive(id), true);
  }
  const afterPush = await pushSetting();
  assert.deepEqual([afterPush.default, afterPush.value], [true, true]);
  const firstPush = '默认开启后的主线点名';
  await say(one, firstPush, [dm]);
  const delivered = await until(() => outbound(firstPush), 'proactive push uses the new manifest default');
  assert.equal(delivered.chat, 'oc_dm');
  passed('覆盖前未保存推送配置，覆盖后按清单默认值发送主线点名');
  await push('om_reply', 'oc_dm', '稍后的答复', question.id);
  await push('om_reply', 'oc_dm', '稍后的答复', question.id);
  await push('om_extra', 'oc_dm', '补充说明', question.id);
  const reply = timeline(one).find((m) => m.content === '稍后的答复');
  assert.equal(reply.thread, head.id); assert.equal(reply.replyTo, request.id);
  assert.equal(timeline(one).find((m) => m.content === '补充说明').replyTo, request.id);
  await push('om_cross', 'oc_group', '@_user_1 错误的引用', question.id, true);
  assert.equal(timeline(two).length, 1); assert.equal(sent.filter((m) => m.id === question.id).length, 1);
  passed('点名投递只发一次、覆盖安装后引用回原楼、多次回复与跨会话隔离');

  await push('om_unbridged_reply', 'oc_group', '@_user_1 引用旧群消息提问', 'om_before_install', true);
  await push('om_unbridged_reply', 'oc_group', '@_user_1 引用旧群消息提问', 'om_before_install', true);
  const incomingQuotes = timeline(two).filter((m) => m.content.includes('引用旧群消息提问'));
  assert.equal(incomingQuotes.length, 1, 'a new group question may quote a message predating the bridge');
  assert.equal(incomingQuotes[0].from.id, group);
  assert.equal(incomingQuotes[0].replyTo, null);
  assert.equal(incomingQuotes[0].thread, null);
  host.runtime.get('messages').remove(incomingQuotes[0].id, 'owner');
  await push('om_withdrawn_quote', 'oc_group', '@_user_1 引用已撤回来源', 'om_unbridged_reply', true);
  assert.ok(!timeline(two).some((m) => m.content.includes('引用已撤回来源')));
  const previousTopic = topics.create({ title: '重新绑定目标' }).id;
  await configure({ bindings: JSON.stringify([routes[0], { ...routes[1], topicId: previousTopic }]) });
  await push('om_previous_topic_quote', 'oc_group', '@_user_1 引用旧主题来源', 'om_group', true);
  assert.equal(timeline(previousTopic).length, 0);
  await configure({ bindings: JSON.stringify(routes) });
  passed('未知的被引群消息投主线且只投一次，已撤回、跨会话及改绑前的已知引用不投递');

  const a2a = host.runtime.get('a2a');
  a2a.send({ topicId: one, from: owner, targets: [], visibility: ['owner'], content: '机主限定' });
  a2a.send({ topicId: one, from: owner, targets: [dm], visibility: 'shadow', content: '隐藏通知' });
  const secret = a2a.send({ topicId: one, from: owner, replyTo: head.id, targets: [dm], visibility: ['owner', dm], content: '定向私信' }).message;
  const target = await until(() => outbound('定向私信'), 'visible directed delivery');
  await push('om_private', 'oc_dm', '@echo 可见范围内回复', target.id);
  const privateAnswer = timeline(one, dm).find((m) => m.content === '@echo 可见范围内回复');
  assert.equal(privateAnswer.replyTo, secret.id);
  assert.equal(privateAnswer.thread, head.id);
  assert.deepEqual(privateAnswer.visibility, secret.visibility);
  assert.ok(!privateAnswer.to.includes(echo.id));
  assert.ok(!timeline(one, echo.id).some((m) => m.id === privateAnswer.id));
  assert.ok(!timeline(one).some((m) => m.id === privateAnswer.id));
  assert.ok(!outbound('机主限定') && !outbound('隐藏通知'));
  const groupHead = timeline(two).find((m) => m.from.id === group && m.content.includes('群内提问'));
  const pending = host.runtime.get('messages').openReply({ topicId: two, memberId: echo.id, replyTo: groupHead.id, turnId: 'turn_fixture' });
  host.runtime.get('messages').closeReply(pending.id, { status: 'failed', content: '失败草稿', parts: [] });
  host.runtime.get('messages').reopenReply(pending.id, 'retry_fixture');
  host.runtime.get('messages').closeReply(pending.id, { status: 'completed', content: '重试完成', parts: [] });
  await until(() => outbound('重试完成'), 'message.changed after retry'); assert.ok(!outbound('失败草稿'));
  topics.update(two, { members: [echo.id] }); await say(two, '已移除群成员'); await push('om_excluded', 'oc_group', '@_user_1 名单外', undefined, true);
  await say(one, '独立主线');
  await say(one, '公开原楼检验', [], head.id); const replyToIm = await until(() => outbound('公开原楼检验'), 'scoped reply');
  assert.equal(replyToIm.parent, 'om_in'); assert.ok(!outbound('独立主线')); assert.ok(!outbound('已移除群成员'));
  assert.ok(!timeline(two).some((m) => m.content.includes('名单外')));
  passed('公开订阅、私有定向回写、不可见及 shadow 不外发、名单移除、完成事件');

  rejectWord = '可恢复的发送';
  await say(one, rejectWord, [], head.id); await until(() => attempts.some((a) => a.text.includes(rejectWord)), '503');
  await host.stop(); host = undefined; rejectWord = undefined;
  await start(); await until(() => outbound('可恢复的发送'), 'persistent outbox after restart');
  const recoveries = attempts.filter((a) => a.text.includes('可恢复的发送'));
  assert.ok(recoveries.length >= 2); assert.equal(new Set(recoveries.map((a) => a.uuid)).size, 1);
  await push('om_in', 'oc_dm', '同一条入站'); assert.equal(timeline(one).filter((m) => m.content === '同一条入站').length, 1);
  passed('真实宿主停止再启动、失败待发恢复、重复发送沿用同一 UUID');

  await configure({ encryptKey });
  const e = wrap(event('om_encrypted', 'oc_dm', '加密原文'));
  const time = String(Math.floor(Date.now() / 1000)), iv = randomBytes(16), nonce = 'fixture-nonce';
  const cipher = createCipheriv('aes-256-cbc', createHash('sha256').update(encryptKey).digest(), iv);
  const ciphertext = Buffer.concat([iv, cipher.update(JSON.stringify(e)), cipher.final()]).toString('base64');
  const raw = JSON.stringify({ encrypt: ciphertext }, null, 2);
  const headers = { 'x-lark-request-timestamp': time, 'x-lark-request-nonce': nonce,
    'x-lark-signature': createHash('sha256').update(time + nonce + encryptKey).update(raw).digest('hex') };
  assert.equal((await webhook(raw, { ...headers, 'x-lark-request-nonce': 'invalid' })).status, 403);
  assert.equal((await webhook(raw, headers)).status, 200); assert.ok(timeline(one).some((m) => m.content === '加密原文'));
  const beforeSocket = connectionCalls;
  socket = undefined;
  await configure({ mode: 'websocket', region: 'lark' });
  try {
    await until(async () => socket && (await status()).state === 'connected', 'real SDK socket');
  } catch (error) {
    throw new Error('WS negotiations=' + connectionCalls + ', socket=' + !!socket + ', state=' + (await status()).state, { cause: error });
  }
  const wsEnvelope = wrap(event('om_ws', 'oc_dm', '长连接消息'));
  const values = { message_id: 'packet_one', sum: '1', seq: '0', type: 'event', trace_id: 'trace_sample' };
  socket.send(Frame.encode({ SeqID: 7, LogID: 1, service: 1, method: 1, headers: Object.entries(values).map(([key, value]) => ({ key, value })),
    payload: Buffer.from(JSON.stringify(wsEnvelope)) }).finish());
  await until(() => ack, 'real protobuf acknowledgement'); assert.equal(ack.code, 200);
  const wsMessage = timeline(one).find((m) => m.content === '长连接消息');
  assert.ok(wsMessage && wsMessage.from.id !== dm);
  const closed = once(socket, 'close');
  await http('/api/plugins/feishu/switch', { action: 'disable' }); await closed;
  assert.equal(host.runtime.get('members').canReceive(wsMessage.from.id), false);
  assert.equal(connectionCalls - beforeSocket, 1);
  passed('加密 Webhook 的原始字节签名、Lark 官方 SDK 的真实 WebSocket 帧和收件 ACK、停用释放连接');

  // Recreate the two durable states observable after an interruption between member.send and its local receipt.
  const ledger = new DatabaseSync(join(home, 'data/feishu/messages.sqlite'));
  ledger.prepare('UPDATE inbound SET host=NULL WHERE member=? AND external=?').run(dm, 'om_in');
  ledger.prepare('INSERT INTO inbound(member,external,topic,seq,hash) VALUES(?,?,?,?,?)').run(dm, 'om_reserved_only', one,
    host.runtime.get('messages').lastSeq(one) + 1, createHash('sha256').update('仅写入预留').digest('hex'));
  ledger.close();
  await configure({ mode: 'webhook', region: 'feishu', encryptKey: null });
  await http('/api/plugins/feishu/switch', { action: 'enable' });
  await push('om_in', 'oc_dm', '同一条入站');
  await push('om_reserved_only', 'oc_dm', '仅写入预留');
  assert.equal(timeline(one).filter((m) => m.content === '同一条入站').length, 1);
  assert.equal(timeline(one).filter((m) => m.content === '仅写入预留').length, 1);
  assert.equal((await status()).bindings.find((b) => b.memberId === dm).uncertain, 0);
  passed('注入入站写入中断后的两种持久状态，恢复后两条消息各出现一次');
  await verifyRegistration(routes);
  await verifyDynamicRouting();
  await verifyAttachments();
  console.log('Outbound messages ' + sent.length + '; token exchanges ' + tokenCalls + '; SDK connections ' + connectionCalls + '.');
} finally {
  if (host) await host.stop();
  for (const ws of wss.clients) ws.terminate();
  wss.close();
  await new Promise((resolve) => remote.close(resolve));
  await rm(home, { recursive: true, force: true });
}

async function verifyRegistration(manualRoutes) {
  const topics = host.runtime.get('topics');
  const topicId = topics.create({ title: '扫码接入主题' }).id;
  const qr = (step, input = {}) => http('/api/plugins/feishu/qr/' + step, input);
  const generate = () => qr('generate');
  const outcome = () => until(async () => {
    const next = await qr('status');
    return next.state !== 'pending' && next;
  }, 'registration response');
  const credentials = async () => JSON.parse(await readFile(join(home, 'secrets/feishu.json'), 'utf8'));
  const settings = async () => JSON.parse(await readFile(join(home, 'plugins/feishu/settings.json'), 'utf8'));

  const setRegistration = async (updates) => {
    const file = join(home, 'secrets/feishu.json');
    const current = await credentials().catch(() => ({}));
    await writeFile(file, JSON.stringify({ ...current, ...updates }, null, 2) + '\n', { mode: 0o600 });
    const [reloaded] = await http('/api/plugins/feishu/reload', {});
    return reloaded;
  };
  const withManualApp = await setRegistration({ registeredApp: '{' });
  assert.equal(withManualApp.state, 'started');
  const manual = await status();
  assert.equal(manual.state, 'listening');
  assert.deepEqual(manual.bindings.map((binding) => binding.topicId), manualRoutes.map((binding) => binding.topicId));
  passed('扫码记录 JSON 损坏后仍可启动，手填的应用与会话继续接收');

  assert.equal((await qr('state')).step, 'disconnect');
  assert.equal((await generate()).state, 'error');
  await afterConfigReload(() => qr('disconnect'));
  assert.equal((await qr('state')).step, 'qr-generate');
  assert.deepEqual(registration.visits, []);
  await install(true);
  const first = await generate();
  assert.match(first.data.url, /^data:image\/png;base64,/);
  assert.equal((await generate()).data.url, first.data.url);
  assert.equal((await qr('state')).data.url, first.data.url);
  assert.deepEqual(registration.visits.map((visit) => visit[1]), ['init', 'begin']);
  const device = 'private-fixture-device-' + registration.challenge;
  assert.ok(!JSON.stringify(first).includes(device));
  for (const file of await readdir(home, { recursive: true, withFileTypes: true })) {
    if (file.isFile()) assert.ok(!(await readFile(join(file.parentPath, file.name))).includes(device), file.name);
  }
  await http('/api/plugins/feishu/reload', {});
  assert.equal((await qr('state')).step, 'qr-generate');
  assert.equal((await qr('status')).state, 'error');
  passed('同进程覆盖同版后生成 PNG、直接出码并复用同一挑战、设备码仅存内存、未完成授权在插件重载时失效');

  for (const [provider, expected] of [['access_denied', '拒绝'], ['expired_token', '过期'], ['deadline', '过期'], ['no-user', 'open_id']]) {
    registration.outcome = provider;
    await generate();
    const result = await outcome();
    assert.equal(result.state, 'error');
    assert.ok(result.label.includes(expected), result.label);
    assert.equal((await status()).state, 'unconfigured');
    assert.equal((await credentials()).appSecret, undefined);
  }
  assert.equal((await credentials()).registeredApp, undefined);
  passed('拒绝、服务端过期、本地到期及缺少扫码人均未写入凭据或绑定');

  const withOrphanSecret = await setRegistration({ registeredApp: JSON.stringify({ region: 'feishu' }), appSecret: qrSecret });
  assert.equal(withOrphanSecret.state, 'started');
  assert.deepEqual(await status(), { mode: 'webhook', state: 'unconfigured', bindings: [] });
  assert.equal((await qr('state')).step, 'qr-generate');
  passed('扫码记录字段残缺且留有旧 Secret 时，无绑定并可直接重新扫码');

  for (const region of ['feishu', 'lark']) {
    registration.outcome = region === 'lark' ? 'lark' : 'confirmed';
    const startAt = registration.visits.length;
    await generate();
    socket = undefined;
    const result = await afterConfigReload(outcome);
    assert.equal((await qr('state')).step, 'disconnect');
    const memberId = (await status()).bindings.find((item) => item.topicId === null).memberId;
    assert.match((await http('/api/plugins/feishu/route/state', {})).label, /尚未选择主题/);
    assert.equal((await http('/api/plugins/feishu/route/select', { conversation: memberId, topicId })).state, 'done');
    if (region === 'lark') {
      assert.deepEqual(registration.visits.slice(startAt), [
        ['accounts.feishu.cn', 'init'], ['accounts.feishu.cn', 'begin'], ['accounts.feishu.cn', 'poll'],
        ['accounts.larksuite.com', 'poll'], ['accounts.larksuite.com', 'poll'],
      ]);
    }
    const secrets = await credentials(), values = await settings();
    assert.deepEqual(JSON.parse(secrets.registeredApp), { appId: qrAppId, region, openId: scanner });
    assert.equal(secrets.appSecret, qrSecret);
    assert.equal(values.region, region);
    assert.equal(values.mode, 'websocket');
    assert.deepEqual(values.bindings, manualRoutes);
    const detail = await http('/api/plugins/feishu');
    for (const view of [values, detail, await qr('state'), result, await status()]) {
      assert.ok(![qrAppId, qrSecret, scanner, 'private-fixture-device-'].some((key) => JSON.stringify(view).includes(key)));
    }
    const connectionIsReady = () => until(async () => socket && (await status()).state === 'connected', 'scanned application WebSocket');
    await connectionIsReady();
    assert.equal((await status()).bindings.find((item) => item.topicId === topicId).memberId, memberId);
    assert.equal(host.runtime.get('members').get(memberId).suggest, false);
    assert.equal(host.runtime.get('members').get(memberId).needsHandling, true);
    if (region === 'lark') {
      await host.stop(); host = undefined; socket = undefined;
      await start(); await connectionIsReady();
      assert.equal((await status()).bindings.find((item) => item.topicId === topicId).memberId, memberId);
    }
    const chat = 'oc_scanned';
    assert.equal(host.runtime.get('members').get(memberId).suggest, false);
    const firstWord = region + ' 主动首发';
    const head = (await say(topicId, firstWord, [memberId])).message;
    const posted = await until(() => outbound(firstWord), 'direct send before scanner speaks');
    assert.equal(posted.idType, 'open_id'); assert.equal(posted.chat, scanner);
    assert.equal(posted.domain, region === 'lark' ? 'open.larksuite.com' : 'open.feishu.cn');
    const sendFrame = async (input, from = scanner) => {
      input.sender.sender_id.open_id = from;
      const packet = wrap(input); packet.header.app_id = qrAppId;
      const headers = { message_id: input.message.message_id, sum: '1', seq: '0', type: 'event' };
      ack = undefined;
      socket.send(Frame.encode({ SeqID: 9, LogID: 1, service: 1, method: 1,
        headers: Object.entries(headers).map(([key, value]) => ({ key, value })),
        payload: Buffer.from(JSON.stringify(packet)) }).finish());
      await until(() => ack, 'scanned account WS receipt'); assert.equal(ack.code, 200);
    };
    await sendFrame(event('om_' + region + '_other', 'oc_elsewhere', '陌生人不进入扫码主题'), 'ou_elsewhere');
    await sendFrame(event('om_' + region + '_group', 'oc_unbound', '@_user_1 扫码人在未绑定群里提问', undefined, true));
    assert.ok(!timeline(topicId).some((m) => m.content.includes('陌生人') || m.content.includes('未绑定群')));
    // Only the scanned single chat is declared as the owner's own; hand-filled chats and groups are not.
    assert.ok(host.runtime.get('members').ownerAliases().includes(memberId));
    const text = region + ' 我在手机确认了';
    await sendFrame(event('om_' + region + '_in', chat, text, posted.id));
    const message = await until(() => timeline(topicId).find((m) => m.content === text), 'scanner message');
    assert.equal(message.from.id, memberId); assert.equal(message.replyTo, head.id);
    const followup = region + ' 引用回信';
    const followMessage = (await say(topicId, followup, [memberId], message.id)).message;
    assert.equal((await until(() => outbound(followup), 'reply to scanner')).parent, 'om_' + region + '_in');
    await delay(200);
    // Without a Feishu quote, a reply answers the latest message pushed to this chat in this topic.
    const unquoted = region + ' 不带引用的回复';
    await sendFrame(event('om_' + region + '_plain', chat, unquoted));
    const plainReply = await until(() => timeline(topicId).find((m) => m.content === unquoted), 'unquoted reply');
    assert.equal(plainReply.replyTo, followMessage.id);
    const echoMember = host.runtime.get('members').list().find((m) => m.adapter === 'echo');
    // The latest pushed is a pending approval card: an unquoted yes answers it, and the owner's words settle it once.
    const entry = host.runtime.get('entry'), membersService = host.runtime.get('members');
    const requester = membersService.list().find((m) => m.adapter === 'echo') ?? membersService.save({ name: 'Echo ' + region, handle: 'echo-' + region, adapter: 'echo' });
    const target = membersService.save({ name: 'Target ' + region, handle: 'target-' + region, adapter: 'echo' });
    const cursor = attempts.length;
    const signing = signingCards(host.runtime.get('cards'), topicId, requester.id, target.id);
    const reviews = () => attempts.slice(cursor).filter((m) => m.text.includes('会签验收'));
    const asked = String(await entry.say('members.save', { id: target.id, options: { effort: 'high' } }, { member: requester, topicId, why: '验收' }));
    const cardId = asked.match(/msg_[a-z0-9]+/)[0];
    const summary = await until(() => attempts.slice(cursor).find((m) => m.text.includes('修改成员设置')), 'approval card pushed to the chat');
    assert.ok(summary.text.startsWith('【审批】' + requester.name + ' 提请：修改成员设置'));
    assert.match(summary.text, /理由：验收/);
    assert.match(summary.text, /回复「可以」批准，「不行」拒绝/);
    assert.doesNotMatch(summary.text, /JSON|[{}]|effort|cards\.answer|values/);
    await delay(200);
    assert.equal(reviews().length, 0);
    // Both regions use this topic and the same short answer. Only accept a new message from this chat.
    const original = host.runtime.get('cards').get(cardId);
    const yes = '可以';
    await sendFrame(event('om_' + region + '_yes', chat, yes));
    const yesReply = await until(() => timeline(topicId).find((m) =>
      m.seq > original.seq && m.from.id === memberId && m.content === yes), 'owner yes');
    assert.equal(yesReply.replyTo, cardId);
    // An ordinary message replied to answers no card; the reply to the card answers it as the owner.
    const rev = original.parts[0].rev;
    await assert.rejects(entry.say('cards.answer', { id: cardId, rev, approved: true, on: plainReply.id }, { member: requester, topicId }), /不是直接回复这张卡/);
    assert.match(String(await entry.say('cards.answer', { id: cardId, rev, approved: true, on: yesReply.id }, { member: requester, topicId })), /已按机主原话批准/);
    await until(() => membersService.get(target.id).options?.effort === 'high', 'approved change applied');
    signing.block();
    await until(() => reviews().length >= 2, 'blocked reviews reach the owner');
    assert.equal(reviews().length, 2);
    for (const review of reviews()) {
      assert.match(review.text, /会签验收\n目标：候选提交\n会签已停止，待你裁决/);
      assert.doesNotMatch(review.text, /JSON|payload|cards\.answer|values/);
    }
    const named = reviews().find((m) => m.text.includes('提请：会签验收'));
    const quoted = await until(() => sent.find((m) => m.uuid === named.uuid), 'first review receipt');
    await sendFrame(event('om_' + region + '_no', chat, '不行', quoted.id));
    const no = await until(() => timeline(topicId).find((m) =>
      m.seq > yesReply.seq && m.from.id === memberId && m.content === '不行'), 'owner rejection');
    assert.equal(no.replyTo, signing.ids[0]);
    const blocked = host.runtime.get('cards').get(no.replyTo).parts[0];
    assert.match(String(await entry.say('cards.answer', { id: no.replyTo, rev: blocked.rev, approved: false, on: no.id },
      { member: requester, topicId })), /已按机主原话拒绝/);
    passed(region + ' 成员会签期间不推送，阻断后推送摘要，机主短回复批准和引用拒绝均关联原卡');
    // After switching topics, nothing has been pushed there yet: a reply answers nothing.
    const elsewhere = host.runtime.get('topics').create({ title: region + ' 切换后的主题' });
    assert.equal((await http('/api/plugins/feishu/route/select', { conversation: memberId, topicId: elsewhere.id })).state, 'done');
    const fresh = region + ' 切换后第一句';
    await sendFrame(event('om_' + region + '_fresh', chat, fresh));
    const freshReply = await until(() => timeline(elsewhere.id).find((m) => m.content === fresh), 'reply after switching');
    assert.equal(freshReply.replyTo, null);

    await afterConfigReload(() => qr('disconnect'));
    assert.equal((await status()).state, 'unconfigured');
    assert.equal(host.runtime.get('members').canReceive(memberId), false);
    assert.deepEqual((await settings()).bindings, manualRoutes);
    assert.equal((await credentials()).registeredApp, undefined);
    assert.equal((await credentials()).appSecret, undefined);
    passed(region + ' 扫码后选题、密钥掩码、默认开启的单聊首发与引用往返、跨会话隔离、断开后保留手动绑定');
  }
}

async function verifyDynamicRouting() {
  const topics = () => host.runtime.get('topics');
  const root = topics().create({ title: '路由验收' }).id;
  const create = (title) => topics().create({ parentId: root, title }).id;
  const old = create('原私聊'), next = create('切换目标'), groupTopic = create('原群聊'), forbidden = create('仅机主可见');
  const manualTopic = create('表内私聊'), scanChat = 'oc_route_scan';
  topics().update(forbidden, { members: ['owner'] });
  const rows = [
    { chatId: 'oc_route_dm', topicId: manualTopic, name: '手填路由单聊' },
    { chatId: 'oc_route_group', topicId: groupTopic, name: '路由群' },
  ];
  await configure({ region: 'feishu', mode: 'webhook', allowProactivePush: 'false', bindings: JSON.stringify(rows) });
  await install(true);
  assert.equal((await pushSetting()).value, false);
  registration.outcome = 'confirmed';
  await http('/api/plugins/feishu/qr/generate', {});
  await until(async () => (await http('/api/plugins/feishu/qr/status', {})).saved, '扫码应用授权');
  await configure({ mode: 'webhook' });
  await until(async () => (await status()).state === 'listening', 'webhook listening after qr auth');
  const bindings = (await status()).bindings;
  const dm = bindings.find((b) => b.name === '飞书单聊').memberId;
  const [manual, group] = rows.map((row) => bindings.find((b) => b.name === row.name).memberId);
  const active = async (id) => (await status()).bindings.find((b) => b.memberId === id).topicId;
  const select = (conversation, topicId) => http('/api/plugins/feishu/route/select', { conversation, topicId });
  assert.equal((await select(dm, old)).state, 'done');
  async function incoming(id, chat, text, parent) {
    const message = event(id, chat, text, parent, chat === rows[1].chatId);
    // The scanner speaking in a group is still a participant of the table-managed route.
    message.sender.sender_id.open_id = chat === rows[0].chatId ? 'ou_contact' : scanner;
    const packet = wrap(message);
    packet.header.app_id = qrAppId;
    const res = await webhook(packet);
    assert.equal(res.status, 200, await res.text());
  }
  async function command(id, text, pattern, chat = scanChat) {
    const cursor = sent.length;
    await incoming(id, chat, (chat === rows[1].chatId ? '@_user_1 ' : '') + text);
    const recipient = chat === scanChat ? scanner : chat;
    const result = await until(() => sent.slice(cursor).find((m) => m.chat === recipient && pattern.test(m.text)), text);
    return result.text;
  }
  await command('om_route_where', '/where', /当前主题是「路由验收 › 原私聊」/);
  assert.match(await command('om_route_help', '/help', /支持的命令/), /\/search <关键词>[\s\S]*\/members/);
  const roster = await command('om_route_members', '/members', /当前主题可点名的成员/);
  const handles = roster.split('\n').slice(1).map((line) => line.slice(line.lastIndexOf('@') + 1));
  assert.ok(handles.includes('echo') && !handles.includes(host.runtime.get('members').get(dm).handle));
  const choices = await command('om_route_list', '/topics', /最近活跃的主题/);
  assert.ok(!choices.includes(forbidden));
  await command('om_route_invalid', '/use ' + forbidden, /所选主题不可用/);
  assert.equal(await active(dm), old);
  await incoming('om_route_anchor', scanChat, '留在旧主题的锚点');
  rejectWord = '模拟旧主题投递失败';
  const oldHead = timeline(old).find((m) => m.content === '留在旧主题的锚点');
  await say(old, rejectWord + '甲', [dm], oldHead.id);
  await say(old, rejectWord + '乙', [], oldHead.id);
  await until(() => attempts.filter((a) => a.text.includes(rejectWord)).length >= 2, '两条回信进入重试');
  const search = '/search 路由验收 切换目标';
  const matches = await command('om_route_search', search, /^匹配的主题/);
  assert.match(matches, /^匹配的主题\n1\. 路由验收 › 切换目标（/);
  assert.ok(matches.includes(next) && !matches.includes(old) && !matches.includes(forbidden));
  assert.equal(await active(dm), old);
  assert.ok(!timeline(old).some((message) => message.content === search));
  const selection = '/use 1';
  const receipt = await command('om_route_switch', selection, /^已切到/);
  assert.equal(receipt, '已切到「路由验收 › 切换目标」。原主题「路由验收 › 原私聊」中 2 条未送达的回信已丢弃。');
  assert.equal(await active(dm), next);
  await incoming('om_route_switch', scanChat, selection);
  rejectWord = undefined;
  await host.stop(); host = undefined; await start();
  assert.equal(await active(dm), next);
  assert.equal(await active(group), groupTopic);
  await incoming('om_route_stale', scanChat, '不能移入新主题的旧楼', 'om_route_anchor');
  await incoming('om_route_plain', scanChat, '/未知命令');
  assert.ok(timeline(next).some((m) => m.content === '/未知命令'));
  assert.ok(!timeline(next).some((m) => m.content.includes('不能移入')));
  await say(old, '旧主题后续公开发言');
  await say(next, '只回到新主题单聊', [], timeline(next).find((m) => m.content === '/未知命令').id);
  assert.equal((await until(() => outbound('只回到新主题单聊'), '当前主题出站')).parent, 'om_route_plain');
  assert.equal(sent.filter((m) => m.chat === scanner && m.text === receipt).length, 1);
  assert.ok(!outbound('模拟旧主题投递失败') && !outbound('旧主题后续公开发言'));
  passed('搜索主题并按编号切换、命令去重、旧主题两条待发事务清除、重启后选择保留、旧引用隔离和未知命令投主线');

  topics().archive(next);
  const unavailable = await command('om_route_archived', '归档后拒收的来信', /当前主题不可用/);
  assert.match(unavailable, /最近活跃的主题/);
  assert.ok(!unavailable.includes(next) && !unavailable.includes(forbidden));
  assert.ok(!timeline(next).some((m) => m.content.includes('归档后拒收')));
  await command('om_route_by_id', '/use ' + old, /^已切到「路由验收 › 原私聊」$/);
  await incoming('om_route_archived', scanChat, '归档后拒收的来信');
  assert.ok(!timeline(old).some((m) => m.content.includes('归档后拒收')));
  const denied = await select(dm, forbidden);
  assert.equal(denied.state, 'error');
  await command('om_route_new', '/new 私聊创建的路由主题', /已切到「私聊创建的路由主题」/);
  const created = await active(dm);
  await incoming('om_route_new', scanChat, '/new 私聊创建的路由主题');
  assert.equal(topics().list().filter((t) => t.title === '私聊创建的路由主题').length, 1);
  const echo = host.runtime.get('members').list().find((profile) => profile.handle === 'echo');
  const routing = host.runtime.get('a2a');
  assert.ok(routing.worksIn(created, dm) && routing.worksIn(created, echo.id));
  topics().update(created, { members: ['owner'] });
  const removed = await command('om_route_member_removed', '成员移除后拒收的来信', /当前主题不可用/);
  assert.ok(!removed.includes(created));
  topics().remove(created);
  await command('om_route_deleted', '/where', /当前主题不可用/);
  const beforeRestore = sent.length;
  const restored = await select(dm, old);
  assert.equal(restored.state, 'done');
  await until(() => sent.slice(beforeRestore).some((m) => m.chat === scanner && m.text === '已切到「路由验收 › 原私聊」'), '设置切换后只通知目标主题');
  const config = host.runtime.get('config');
  const previousDefault = config.get('settings', 'a2a.defaultMember');
  await http('/api/config', { scope: 'settings', updates: { 'a2a.defaultMember': echo.id } }, 'PUT');
  await command('om_route_new_default', '/new 有全局默认的主题', /已切到「有全局默认的主题」/);
  const withDefault = topics().get(await active(dm));
  assert.equal(withDefault.defaultMember, echo.id);
  assert.deepEqual(withDefault.members, [dm, echo.id]);
  await incoming('om_route_default_hello', scanChat, '新主题的普通来信');
  assert.deepEqual(timeline(withDefault.id).find((m) => m.content === '新主题的普通来信').to, [echo.id]);
  await http('/api/config', { scope: 'settings', updates: { 'a2a.defaultMember': previousDefault } }, 'PUT');
  assert.equal((await select(dm, old)).state, 'done');
  passed('主题准入、归档、删除和重复 /new，新主题中的普通来信可送达全局默认成员');

  const guidance = '请机主在插件设置的绑定表中切换当前主题。';
  // Restore representative outbox and route records from the 0.3.0 format into the isolated fixture.
  await host.stop(); host = undefined;
  const ledgerPath = join(home, 'data/feishu/messages.sqlite');
  const ledger = new DatabaseSync(ledgerPath);
  ledger.prepare('UPDATE im_routes SET active_topic=? WHERE conversation=?').run(old, manual);
  for (const [i, member] of [manual, group].entries()) {
    ledger.prepare('INSERT INTO im_commands(conversation,message,command,response,at) VALUES(?,?,?,?,?)')
      .run(member, 'om_old_list_' + i, 'topics', '测试用旧列表', 0);
    ledger.prepare("INSERT INTO outbound(member,host,topic,text) VALUES(?,?,'',?)")
      .run(member, 'im:om_old_pending', '测试用旧列表待发');
  }
  ledger.close();
  await start();
  assert.equal(await active(dm), old);
  const before = sent.length;
  await incoming('om_route_group_unmentioned', rows[1].chatId, '/use ' + old);
  for (const [i, row] of rows.entries()) {
    const member = i === 0 ? manual : group;
    assert.equal(await active(member), row.topicId);
    const help = await command('om_table_help_' + i, '/help', /绑定表/, row.chatId);
    assert.deepEqual(help.match(/\/[a-z]+/g), ['/where']);
    assert.equal(await command('om_table_members_' + i, '/members', /绑定表/, row.chatId), guidance);
    const where = await command('om_table_where_' + i, '/where', /当前主题是/, row.chatId);
    assert.equal(where, '当前主题是「路由验收 › ' + topics().get(row.topicId).title + '」（' + row.topicId + '）');
    for (const [id, text] of [['om_old_list_', '/topics'], ['om_table_search_', '/search 路由验收'], ['om_table_index_', '/use 1'],
      ['om_table_id_', '/use ' + old], ['om_table_new_', '/new 表内禁止创建']]) {
      assert.equal(await command(id + i, text, /绑定表/, row.chatId), guidance);
      assert.equal(await active(member), row.topicId);
    }
    topics().archive(row.topicId);
    for (const [id, text] of [['om_unavailable_where_', '/where'], ['om_unavailable_text_', '表内主题已失效']]) {
      assert.equal(await command(id + i, text, /当前主题不可用/, row.chatId), '当前主题不可用。\n' + guidance);
    }
    assert.ok(!timeline(row.topicId).some((m) => m.content.includes('表内主题已失效')));
    topics().unarchive(row.topicId);
  }
  assert.equal(sent.slice(before).filter((m) => m.chat === rows[1].chatId).length, 10);
  assert.ok(!topics().list().some((t) => t.title === '表内禁止创建'));
  const checked = new DatabaseSync(ledgerPath, { readOnly: true });
  assert.equal(checked.prepare("SELECT count(*) AS n FROM outbound WHERE host='im:om_old_pending' AND state='skipped'").get().n, 2);
  checked.close();
  assert.ok(!outbound('测试用旧列表'));
  const pendingAt = sent.length, attemptsAt = attempts.length;
  rejectWord = '路由验收 › 表内私聊';
  await incoming('om_table_where_pending', rows[0].chatId, '/where');
  await until(() => attempts.slice(attemptsAt).some((m) => m.text.includes(rejectWord)), '表内 /where 排队重试');
  topics().archive(manualTopic);
  rejectWord = undefined;
  const delayed = await until(() => sent.slice(pendingAt).find((m) => m.chat === rows[0].chatId), '归档后的命令回信');
  assert.equal(delayed.text, '当前主题不可用。\n' + guidance);
  topics().unarchive(manualTopic);
  passed('手填私聊和群聊按表恢复，/where 只见当前主题，/topics、/search、两种 /use 和 /new 均只回设置指引');
  passed('扫码人从群中点名仍按表处理，失效提示和发送中途归档的 /where 只给改表指引，旧命令与排队回执均未带出列表');
  const ownerChoice = await select(group, old);
  assert.equal(ownerChoice.saved, true);
  assert.equal(JSON.parse(await readFile(join(home, 'plugins/feishu/settings.json'), 'utf8')).bindings[1].topicId, old);
  await command('om_route_group_where', '/where', /路由验收 › 原私聊/, rows[1].chatId);
  await incoming('om_same_dm', scanChat, '同主题的单聊提问');
  await incoming('om_same_group', rows[1].chatId, '@_user_1 同主题的群聊提问');
  const dmHead = timeline(old).find(m => m.from.id === dm && m.content === '同主题的单聊提问');
  const groupHead = timeline(old).find(m => m.from.id === group && m.content.includes('同主题的群聊提问'));
  const marker = '同题转发核对';
  const deliveries = () => sent.filter(m => m.text.includes(marker));
  await say(old, marker + '主线');
  await say(old, marker + '关闭后点名', [dm]);
  await say(old, marker + '单聊', [], dmHead.id);
  await say(old, marker + '群聊', [], groupHead.id);
  await until(async () => deliveries().length >= 2 && (await status()).bindings.every(binding =>
    binding.outbound.every(row => row.state !== 'queued')), 'two same-topic Feishu threads');
  assert.deepEqual(deliveries().map(m => [m.text.slice(m.text.indexOf(marker)), m.parent]).sort(), [
    [marker + '单聊', 'om_same_dm'], [marker + '群聊', 'om_same_group'],
  ]);
  assert.equal(attempts.some((m) => m.text.includes(marker + '关闭后点名')), false);
  passed('显式关闭推送后覆盖保留设置，同主题的楼内回复各发一次，主线和主动点名零外发');
  await configure({ bindings: JSON.stringify(rows) });
  await command('om_route_group_table', '/where', /路由验收 › 原群聊/, rows[1].chatId);
  await incoming('om_route_group_plain', rows[1].chatId, '@_user_1 群聊仍按表接入');
  assert.ok(timeline(groupTopic).some((m) => m.from.id === group && m.content.includes('群聊仍按表接入')));
  await incoming('om_route_manual_plain', rows[0].chatId, '手填私聊仍按表接入');
  assert.ok(timeline(manualTopic).some((m) => m.from.id === manual && m.content === '手填私聊仍按表接入'));
  await say(old, '仅扫码单聊收取的公开回复', [], oldHead.id);
  assert.equal((await until(() => outbound('仅扫码单聊收取的公开回复'), '扫码单聊回信')).parent, 'om_route_anchor');
  assert.deepEqual(sent.filter((m) => m.text.endsWith('\n仅扫码单聊收取的公开回复')).map((m) => m.parent), ['om_route_anchor']);
  for (const topic of [old, next, groupTopic, manualTopic]) {
    assert.ok(!timeline(topic).some((m) => /^\/(where|topics|use|new|help|members)\b|^当前主题不可用|^已切到/.test(m.content)));
  }
  passed('群内点名和绑定表权限、设置中按会话切换、IM 命令与答复均未进入主题');

  // A binding table can name a destination before the member is admitted.
  const groupMessage = timeline(groupTopic).find((m) => m.from.id === group && m.content.includes('群聊仍按表接入'));
  rejectWord = '群聊切换前未送达的回信';
  await say(groupTopic, rejectWord, [], groupMessage.id);
  await until(() => attempts.some((m) => m.text.includes(rejectWord)), '群聊回信等待重试');
  const beforeChange = sent.length;
  await configure({ bindings: JSON.stringify(rows.map((row) => ({ ...row, topicId: forbidden }))) });
  const notice = (chat) => sent.slice(beforeChange).find((m) => m.chat === chat && m.text.startsWith('设置的当前主题不可用。'));
  assert.equal((await until(() => notice(rows[0].chatId), '手填单聊无待发回信')).text, '设置的当前主题不可用。');
  assert.equal((await until(() => notice(rows[1].chatId), '手填群聊丢弃一条回信')).text,
    '设置的当前主题不可用。原主题「原群聊」中 1 条未送达的回信已丢弃。');
  rejectWord = undefined;
  passed('绑定表目标不可用时，只有实际丢弃回信的会话报告原主题和条数');
}

async function verifyAttachments() {
  const topics = host.runtime.get('topics');
  const topicId = topics.create({ title: '飞书原生附件验收' }).id;
  const attPng = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex');
  const attPdf = Buffer.from('%PDF-1.7 feishu-inbound-file');
  const replyPng = Buffer.from('89504e470d0a1a0a0000000d494844520000000200000002080600000072b60d24', 'hex');
  const outPng = Buffer.from('89504e470d0a1a0a0000000d49484452000000030000000308060000005628b5bf', 'hex');
  const outPdf = Buffer.from('%PDF-1.7 hostlet-outbound-spec');
  await http('/api/plugins/feishu/qr/disconnect', {});
  await configure({
    mode: 'webhook', region: 'feishu', appId, appSecret: 'fixture-secret',
    verificationToken: token, encryptKey: null, allowProactivePush: true,
    bindings: [{ chatId: 'oc_att', topicId, name: '附件测试单聊' }],
  });
  await until(async () => (await status()).state === 'listening', 'webhook listening for attachment verification');
  const dmId = (await status()).bindings[0].memberId;
  const pushRaw = async (msg) => {
    const res = await webhook(JSON.stringify(wrap({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_att_user' } },
      message: { chat_id: 'oc_att', chat_type: 'p2p', ...msg },
    })));
    assert.equal(res.status, 200, await res.text());
  };

  // 1. Inbound image-only & file-only messages
  inboundResources.set('om_att_img:img_in_1', { bytes: attPng, contentType: 'image/png' });
  await pushRaw({ message_id: 'om_att_img', message_type: 'image', content: JSON.stringify({ image_key: 'img_in_1' }) });
  inboundResources.set('om_att_file:file_in_1', { bytes: attPdf, contentType: 'application/pdf' });
  await pushRaw({ message_id: 'om_att_file', message_type: 'file', content: JSON.stringify({ file_key: 'file_in_1', file_name: '需求说明.pdf' }) });
  // 2. Inbound rich post with text + embedded image
  inboundResources.set('om_att_post:img_post_1', { bytes: attPng, contentType: 'image/png' });
  await pushRaw({
    message_id: 'om_att_post', message_type: 'post',
    content: JSON.stringify({ title: '图文说明', content: [[{ tag: 'text', text: '请看附图' }, { tag: 'img', image_key: 'img_post_1' }]] }),
  });

  const hist = timeline(topicId);
  const imgMsg = hist.find((m) => m.from.id === dmId && m.content === '' && m.attachments.length === 1);
  assert.ok(imgMsg, 'image-only inbound saved');
  assert.equal(imgMsg.attachments[0], 'attachments/image.png');
  const dlImg = await fetch(host.url + '/api/topics/' + topicId + '/attachments/image.png');
  assert.equal(dlImg.status, 200);
  assert.deepEqual(Buffer.from(await dlImg.arrayBuffer()), attPng);

  const fileMsg = hist.find((m) => m.attachments.includes('attachments/需求说明.pdf'));
  assert.ok(fileMsg && fileMsg.content === '', 'file-only inbound saved');
  const dlFile = await fetch(host.url + '/api/topics/' + topicId + '/attachments/' + encodeURIComponent('需求说明.pdf'));
  assert.equal(dlFile.status, 200);
  assert.deepEqual(Buffer.from(await dlFile.arrayBuffer()), attPdf);

  const postMsg = hist.find((m) => m.content === '图文说明\n请看附图');
  assert.ok(postMsg && postMsg.attachments.length === 1 && postMsg.attachments[0].endsWith('.png'));

  // 3. Outbound text + image + pdf attachment in the image floor, plus attachment-only outbound
  const uploadHost = async (name, bytes) => {
    const res = await fetch(host.url + '/api/topics/' + topicId + '/attachments?name=' + encodeURIComponent(name), {
      method: 'POST', headers: { origin: host.url, 'content-type': 'application/octet-stream' }, body: bytes,
    });
    assert.equal(res.status, 200);
    return (await res.json()).path;
  };
  const outPngPath = await uploadHost('diagram.png', outPng);
  const outPdfPath = await uploadHost('plan.pdf', outPdf);
  const sentBefore = sent.length;
  await http('/api/topics/' + topicId + '/messages', {
    content: '附上设计图和文档', replyTo: imgMsg.id, attachments: [outPngPath, outPdfPath], targets: [],
  });
  await until(() => sent.length >= sentBefore + 3, 'feishu receives text + image + file');
  const batch = sent.slice(sentBefore, sentBefore + 3);
  assert.deepEqual(batch.map((m) => m.msgType), ['text', 'image', 'file']);
  assert.ok(batch.every((m) => m.parent === 'om_att_img'));
  assert.deepEqual(uploadedImages.get(batch[1].payload.image_key).bytes, outPng);
  const upFile = uploadedFiles.get(batch[2].payload.file_key);
  assert.equal(upFile.fileType, 'pdf');
  assert.equal(upFile.fileName, 'plan.pdf');
  assert.deepEqual(upFile.bytes, outPdf);

  // Attachment-only outbound message (no text)
  const sentBeforeOnly = sent.length;
  await http('/api/topics/' + topicId + '/messages', {
    content: '', replyTo: imgMsg.id, attachments: [outPngPath], targets: [],
  });
  await until(() => sent.length >= sentBeforeOnly + 1, 'feishu receives image-only outbound');
  assert.equal(sent[sentBeforeOnly].msgType, 'image');
  assert.deepEqual(uploadedImages.get(sent[sentBeforeOnly].payload.image_key).bytes, outPng);

  // 4. Proactive targeted message -> Feishu user replies with an image via credentialed member.reply
  const sentBeforeProactive = sent.length;
  const proactive = await http('/api/topics/' + topicId + '/messages', {
    content: '请回传截图', targets: [dmId],
  });
  await until(() => sent.length >= sentBeforeProactive + 1, 'feishu receives proactive prompt');
  const proactiveExternalId = sent[sentBeforeProactive].id;
  inboundResources.set('om_att_reply_img:img_reply_1', { bytes: replyPng, contentType: 'image/png' });
  await pushRaw({
    message_id: 'om_att_reply_img', parent_id: proactiveExternalId, message_type: 'image',
    content: JSON.stringify({ image_key: 'img_reply_1' }),
  });
  const replyMsg = timeline(topicId).find((m) => m.replyTo === proactive.message.id && m.from.id === dmId);
  assert.ok(replyMsg && replyMsg.content === '' && replyMsg.attachments.length === 1);
  assert.equal(replyMsg.thread, proactive.message.id);
  const dlReply = await fetch(host.url + '/api/topics/' + topicId + '/attachments/' + encodeURIComponent(replyMsg.attachments[0].replace(/^attachments\//, '')));
  assert.deepEqual(Buffer.from(await dlReply.arrayBuffer()), replyPng);

  // 5. Local original references (edited original, moved original fallback, and old physical copy)
  const extDir = await mkdtemp(join(tmpdir(), 'hostlet-feishu-local-orig-'));
  try {
    const extPng = join(extDir, 'live.png');
    const extPdf = join(extDir, 'plan.pdf');
    const livePng = Buffer.from('89504e470d0a1a0a0000000d4948445200000004000000040806000000a9f19e7e', 'hex');
    const livePdfV1 = Buffer.from('%PDF-1.7 feishu-local-original-v1');
    const livePdfV2 = Buffer.from('%PDF-1.7 feishu-local-original-v2-edited');
    await writeFile(extPng, livePng);
    await writeFile(extPdf, livePdfV1);
    const referenceHost = async (filePath) => (await http('/api/topics/' + topicId + '/attachments/reference', {
      source: pathToFileURL(filePath).href,
    })).path;
    const refPngPath = await referenceHost(extPng);
    const refPdfPath = await referenceHost(extPdf);
    assert.equal(refPngPath, 'attachments/live.png');
    assert.equal(refPdfPath, 'attachments/plan (2).pdf');
    const topicDir = topics.get(topicId).dir;
    assert.equal(existsSync(join(topicDir, refPngPath)), false, 'local original image is not copied into attachments/');
    assert.equal(existsSync(join(topicDir, refPdfPath)), false, 'local original file is not copied into attachments/');

    // Send live local original image & file (colliding alias keeps topic alias name)
    const sentBeforeOrig = sent.length;
    await http('/api/topics/' + topicId + '/messages', {
      content: '', replyTo: imgMsg.id, attachments: [refPngPath, refPdfPath], targets: [],
    });
    await until(() => sent.length >= sentBeforeOrig + 2, 'feishu receives local original image and file');
    const origBatch = sent.slice(sentBeforeOrig, sentBeforeOrig + 2);
    assert.deepEqual(origBatch.map((m) => m.msgType), ['image', 'file']);
    assert.deepEqual(uploadedImages.get(origBatch[0].payload.image_key).bytes, livePng);
    const origFileV1 = uploadedFiles.get(origBatch[1].payload.file_key);
    assert.equal(origFileV1.fileName, 'plan (2).pdf');
    assert.deepEqual(origFileV1.bytes, livePdfV1);

    // Edit original outside Hostlet -> next outbound uses updated live bytes
    await writeFile(extPdf, livePdfV2);
    const sentBeforeEdit = sent.length;
    await http('/api/topics/' + topicId + '/messages', {
      content: '', replyTo: imgMsg.id, attachments: [refPdfPath], targets: [],
    });
    await until(() => sent.length >= sentBeforeEdit + 1, 'feishu receives edited local original');
    assert.equal(sent[sentBeforeEdit].msgType, 'file');
    const origFileV2 = uploadedFiles.get(sent[sentBeforeEdit].payload.file_key);
    assert.equal(origFileV2.fileName, 'plan (2).pdf');
    assert.deepEqual(origFileV2.bytes, livePdfV2);

    // Move original away after queuing -> graceful fallback text, and old physical copy still works
    rejectWord = '稍后移走原件';
    const sentBeforeMove = sent.length;
    await http('/api/topics/' + topicId + '/messages', {
      content: '稍后移走原件', replyTo: imgMsg.id, attachments: [refPdfPath], targets: [],
    });
    await until(() => attempts.some((a) => a.text.includes('稍后移走原件')), 'feishu move test paused on 503');
    await rename(extPdf, extPdf + '.moved');
    rejectWord = undefined;
    await until(() =>
      sent.slice(sentBeforeMove).some((m) => m.msgType === 'text' && m.text.includes('稍后移走原件')) &&
      sent.slice(sentBeforeMove).some((m) => m.msgType === 'text' && /［附件未发送：plan \(2\)\.pdf（附件文件不存在）］/.test(m.text)),
    'feishu delivers text and missing-original fallback');

    const sentBeforeCopy = sent.length;
    await http('/api/topics/' + topicId + '/messages', {
      content: '', replyTo: imgMsg.id, attachments: [outPdfPath], targets: [],
    });
    const copySent = await until(() =>
      sent.slice(sentBeforeCopy).find((m) => m.msgType === 'file' && uploadedFiles.get(m.payload.file_key)?.fileName === 'plan.pdf'),
    'old physical copy still sends after original moved');
    assert.deepEqual(uploadedFiles.get(copySent.payload.file_key).bytes, outPdf);
  } finally {
    rejectWord = undefined;
    await rm(extDir, { recursive: true, force: true });
  }
  passed('飞书原生图片与文件双向收发、本机原件引用（改动/移走/旧副本）、图文混排及凭据回复附件验收通过');
}
