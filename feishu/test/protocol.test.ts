import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createCipheriv, createHash } from 'node:crypto';
import { bindingsFrom, domain, inboundText, namespace, parseMessage } from '../src/feishu.ts';
import { readScannedApp, registerLogin } from '../src/login.ts';
import { registerRouteSettings } from '../src/route-settings.ts';
import { decodeWebhook } from '../src/webhook.ts';

const config = { appId: 'cli_test', token: 'test-verification', encryptKey: 'test-encrypt' };
test('only complete Feishu and Lark registrations restore the scanner binding', () => {
  const saved = { appId: config.appId, region: 'feishu', openId: 'ou_test', topicId: 'top_test' };
  for (const region of ['feishu', 'lark']) {
    const valid = { ...saved, region };
    assert.deepEqual(readScannedApp(JSON.stringify(valid)), valid);
  }
  const noTopic = { appId: config.appId, region: 'lark', openId: 'ou_test' };
  assert.deepEqual(readScannedApp(JSON.stringify(noTopic)), { ...noTopic, topicId: undefined });
  for (const raw of [undefined, '', '{', 'null', '[]', '"text"', '{}']) {
    assert.equal(readScannedApp(raw), undefined);
  }
  for (const change of [{ appId: ' ' }, { region: 'other' }, { openId: 'oc_chat' }, { topicId: null }, { topicId: ' top_test' }]) {
    assert.equal(readScannedApp(JSON.stringify({ ...saved, ...change })), undefined);
  }
});

function encrypted(data: object) {
  const iv = randomBytes(16), key = createHash('sha256').update(config.encryptKey).digest();
  const cipher = createCipheriv('aes-256-cbc', key, iv);
  const encrypt = Buffer.concat([iv, cipher.update(JSON.stringify(data)), cipher.final()]).toString('base64');
  return Buffer.from(JSON.stringify({ encrypt }, null, 2));
}
function signed(raw: Buffer, time = String(Math.floor(Date.now() / 1000))) {
  const nonce = 'sample';
  return { 'x-lark-request-timestamp': time, 'x-lark-request-nonce': nonce,
    'x-lark-signature': createHash('sha256').update(time + nonce + config.encryptKey).update(raw).digest('hex') };
}
const envelope = { schema: '2.0', header: { app_id: 'cli_test', token: config.token, event_type: 'im.message.receive_v1' }, event: { hello: 'world' } };
test('encrypted events verify the original bytes, timestamp, app and token', () => {
  const raw = encrypted(envelope), headers = signed(raw);
  assert.deepEqual(decodeWebhook(raw, headers, config).event, envelope.event);
  for (const invalid of [{}, { ...headers, 'x-lark-request-nonce': 'changed' }, signed(raw, '1000')]) {
    assert.throws(() => decodeWebhook(raw, invalid, config), { status: 403 });
  }
  assert.throws(() => decodeWebhook(Buffer.from(JSON.stringify(JSON.parse(raw.toString()))), headers, config), { status: 403 });
  assert.throws(() => decodeWebhook(raw, headers, { ...config, appId: 'other' }), { status: 403 });
  assert.throws(() => decodeWebhook(raw, headers, { ...config, token: 'wrong' }), { status: 403 });
  assert.throws(() => decodeWebhook(Buffer.from(JSON.stringify(envelope)), {}, config), { status: 403 });
});
test('plain and encrypted URL verification challenges both require the configured token', () => {
  const challenge = { type: 'url_verification', token: config.token, challenge: 'ok' };
  assert.equal(decodeWebhook(encrypted(challenge), {}, config).challenge, 'ok');
  assert.equal(decodeWebhook(Buffer.from(JSON.stringify(challenge)), {}, { ...config, encryptKey: undefined }).challenge, 'ok');
  assert.throws(() => decodeWebhook(encrypted({ ...challenge, token: '' }), {}, config), { status: 403 });
  assert.throws(() => decodeWebhook(Buffer.from('invalid'), {}, config), { status: 400 });
});
test('group routing matches this bot by open_id, preserves other names and separates the human sender', () => {
  const input = { sender: { sender_type: 'user', sender_id: { open_id: 'ou_person' } },
    message: { chat_id: 'oc_group', chat_type: 'group', message_id: 'om_1', message_type: 'text', parent_id: 'om_parent',
      content: JSON.stringify({ text: '@_user_1 你好 @_user_10' }), mentions: [
        { key: '@_user_1', id: { open_id: 'ou_bot' } }, { key: '@_user_10', name: '林', id: { open_id: 'ou_lin' } },
      ] } };
  const event = parseMessage(input)!;
  assert.equal(inboundText(event, 'ou_bot'), '你好 @林');
  assert.equal(inboundText(event, 'ou_else'), undefined);
  assert.equal(event.sender, 'ou_person');
  assert.equal(event.parent, 'om_parent');
  assert.equal(parseMessage({ ...input, sender: { ...input.sender, sender_type: 'app' } }), undefined);
  assert.equal(parseMessage({ ...input, message: { ...input.message, content: '{' } }), undefined);
});
test('localized rich text and media descriptions exclude platform resource keys', () => {
  const make = (type: string, content: object) => parseMessage({
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_user' } },
    message: { chat_type: 'p2p', chat_id: 'oc_room', message_id: 'om_event', message_type: type, content: JSON.stringify(content) },
  });
  const post = { title: '标题', content: [[{ tag: 'text', text: '正文' }, { tag: 'img', image_key: 'internal' }]] };
  const parsedPost = make('post', post)!;
  assert.equal(parsedPost.text, '标题\n正文');
  assert.deepEqual(parsedPost.media, [{ kind: 'image', key: 'internal' }]);
  assert.deepEqual(make('post', { zh_cn: post }), parsedPost);
  const parsedFile = make('file', { file_key: 'internal', file_name: '计划.pdf' })!;
  assert.equal(parsedFile.text, '');
  assert.deepEqual(parsedFile.media, [{ kind: 'file', key: 'internal', name: '计划.pdf' }]);
  assert.equal(inboundText(parsedFile), '');
  const parsedImage = make('image', { image_key: 'img_1' })!;
  assert.equal(parsedImage.text, '');
  assert.deepEqual(parsedImage.media, [{ kind: 'image', key: 'img_1' }]);
  assert.equal(inboundText(parsedImage), '');
});
test('binding identity survives renaming and secret rotation, and separates regions, apps and chats', () => {
  const account = { region: 'feishu' as const, appId: 'cli_test', appSecret: 'one' };
  const id = namespace(account, 'oc_a');
  assert.equal(namespace({ ...account, appSecret: 'two' }, 'oc_a'), id);
  for (const other of [namespace({ ...account, region: 'lark' }, 'oc_a'), namespace(account, 'oc_b'),
    namespace({ ...account, appId: 'other' }, 'oc_a')]) assert.notEqual(other, id);
  const route = { name: '研发', topicId: 'top_test', chatId: 'oc_a' };
  assert.equal(bindingsFrom([route])[0]!.name, '研发');
  assert.throws(() => bindingsFrom([route, route]), /绑定一次/);
  assert.equal(domain('lark'), 'https://open.larksuite.com');
});

test('login disconnect and route topic switch propagate applyOperation reloadError instead of reporting clean success', async () => {
  const ops = new Map<string, { run: (input: any) => Promise<any> | any }>();
  const ctx: any = {
    effect: () => {},
    get: (name: string) => {
      if (name === 'entry') return { op: (decl: any) => { ops.set(decl.name, decl); return () => {}; } };
      if (name === 'topics') return { get: (id: string) => id === 'top_next' ? { id, title: '目标主题', deletedAt: null, archivedAt: null } : undefined };
      if (name === 'a2a') return { worksIn: () => true };
      throw new Error(`unexpected service ${name}`);
    },
  };
  const ext: any = {
    id: 'feishu', dir: '.',
    config: {
      get: (key: string) => key === 'bindings' ? [{ name: '研发', topicId: 'top_old', chatId: 'oc_a' }] : undefined,
      all: () => ({}),
      set: () => {},
      declare: () => () => {},
      applyOperation: async () => ({ saved: true, scope: 'plugin:feishu', state: 'failed', reloadError: 'feishu start failed' }),
    },
    secrets: { get: () => undefined },
    topic: () => { throw new Error('unused'); },
  };
  registerLogin(ctx, ext, true);
  registerRouteSettings(ctx, ext, {
    conversations: () => [{ memberId: 'm_1', name: '研发', binding: { name: '研发', topicId: 'top_old', recipient: { type: 'chat_id', id: 'oc_a' } } }],
  } as any);
  const disconnected = await ops.get('feishu.disconnect')!.run({});
  assert.equal(disconnected.saved, true);
  assert.equal(disconnected.reloadError, 'feishu start failed');
  assert.equal(disconnected.runtimeState, 'failed');
  assert.match(disconnected.label, /配置已保存，但运行态未生效：feishu start failed/);

  const switched = await ops.get('feishu.route_select')!.run({ conversation: 'm_1', topicId: 'top_next' });
  assert.equal(switched.saved, true);
  assert.equal(switched.reloadError, 'feishu start failed');
  assert.equal(switched.runtimeState, 'failed');
  assert.match(switched.label, /配置已保存，但运行态未生效：feishu start failed/);
});
