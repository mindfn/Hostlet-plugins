import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { ConfigurationOperationResult, Plugin } from 'hostlet/sdk';
import { encryptAesEcb, getUpdates, providerOrigin } from '../src/ilink.ts';
import { ilinkFixture, inbound, peer, pin, token } from './ilink-fixture.ts';
import { signingCards } from '../../shared/test-im-cards.mts';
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

const {object}=await import(pathToFileURL(join(hostRepo, 'src/core/ops.ts')).href);
const state = { runs: [] as string[], version: 1 };

const demo: Plugin = {
  name: 'consent-demo',
  start(ctx) {
    const entry = ctx.get('entry');
    const what = object({ what: { type: 'string' } }, ['what']);
    ctx.effect(entry.group('demo', 'owner consent'));
    ctx.effect(entry.op({
      name: 'demo.flip', about: 'flip', input: what, http: ['POST', '/api/demo/flip'], agent: 'approve',
      bind: ({ what }) => `${what}|v${state.version}`,
      run: ({ what }) => { state.runs.push(`flip ${what}`); return 'flipped'; },
    }));
    ctx.effect(entry.op({
      name: 'demo.label', about: 'label this topic', input: object({ topicId: { type: 'string' }, label: { type: 'string' } }, ['topicId', 'label']),
      http: ['POST', '/api/demo/label'], agent: 'approve', topic: 'topicId',
      bind: ({ topicId, label }) => JSON.stringify([topicId, label]),
      run: ({ label }) => { state.runs.push(`label ${label}`); return label; },
    }));
    ctx.effect(entry.op({
      name: 'demo.fail', about: 'fails', input: what, http: ['POST', '/api/demo/fail'], agent: 'approve',
      bind: ({ what }) => what, run: () => { throw new Error('demo failed'); },
    }));
    ctx.effect(entry.op({
      name: 'demo.loose', about: 'no snapshot', input: what, http: ['POST', '/api/demo/loose'], agent: 'approve',
      run: () => { state.runs.push('loose'); return 'ok'; },
    }));
    ctx.effect(entry.op({
      name: 'demo.secret', about: 'needs a secret', input: object({ key: { type: 'string', secret: true } }),
      http: ['POST', '/api/demo/secret'], agent: 'approve', bind: () => 'secret', run: () => { state.runs.push('secret'); return 'ok'; },
    }));
  },
};

// Only a card delivered to the owner's chat can receive an unquoted answer.
for (const push of [true,false]) {
test('owner replies to a card with push ' + push, async () => {
  const root = mkdtempSync(join(tmpdir(), 'hostlet-weixin-routing-'));
  state.runs = [];
  process.env.HOSTLET_HOST = '127.0.0.1';
  process.env.HOSTLET_PORT = process.env.HOSTLET_TEST_PORT ?? '0';
  process.env.HOSTLET_TOPICS_DIR = join(root, 'topics');
  process.env.HOSTLET_LOG = 'silent';
  const provider = await ilinkFixture();
  const home = join(root, 'home');
  let host = await startHost(['--home', home], [demo]);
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
    // The scanned chat is declared as the owner's own: no registration step.
    assert.deepEqual(rt().get('members').ownerAliases(),[member.id]);
    if(!push) {
      const disabling=nextReload(host,'weixin');
      await call('/api/config',{scope:'plugin:weixin',updates:{allowProactivePush:'false'}},'PUT');
      await disabling;
    }
    assert.equal(rt().get('config').get('plugin:weixin','allowProactivePush'),push);
    const caller={member:assistant, topicId:before.id, why:'回环验收'};
    const ask = (what: string) => rt().get('entry').say('demo.flip', { what }, caller).then(String);
    const sentOnce=(id:string)=>provider.sent.filter((m)=>m.client_id==='hostlet-'+id).length;
    const ownerSays=async(id:string,text:string,cursor:[string,string])=>{
      batch(cursor[0],cursor[1],inbound(id,text,'old-context',{create_time_ms:Date.now()}));
      await until(()=>messages(before.id).concat(messages(after.id)).some(m=>m.from.id===member.id && m.content===text),'owner reply '+text);
      return messages(before.id).concat(messages(after.id)).find(m=>m.from.id===member.id && m.content===text)!;
    };
    // The member relays the owner's words as the owner's answer to the card they reply to.
    const settle=async(words:{id:string},card:string)=>{
      const rev=(rt().get('cards').get(card)!.parts[0] as unknown as {rev:number}).rev;
      try {return String(await rt().get('entry').say('cards.answer',{id:card,rev,approved:true,on:words.id},caller));}
      catch(e){return 'ERR '+(e as Error).message;}
    };

    const signing = signingCards(rt().get('cards'), before.id, assistant.id, explicit.id);
    // The latest message pushed to the chat is a pending approval card: an unquoted yes answers it and it runs once.
    const card=(await ask('b')).match(/msg_[a-z0-9]+/)![0];
    if(push)await until(()=>sentOnce(card)===1,'approval card reached the chat');
    await delay(push?300:800);
    assert.equal(sentOnce(card),push?1:0);
    assert.ok(!provider.attempts.some((m) => signing.ids.some((id) => m.client_id === 'hostlet-' + id)));
    if (push) {
      const summary = sentText(provider.sent.find((m) => m.client_id === 'hostlet-' + card)!);
      assert.match(summary, /^【审批】示例成员 提请：执行 demo.flip\n理由：回环验收/);
      assert.match(summary, /回复「可以」批准，「不行」拒绝/);
      assert.doesNotMatch(summary, /JSON|[{}]|cards\.answer|values|what/);
    }
    const yes=await ownerSays('1000','可以',['route2','card-reply']);
    assert.equal(yes.replyTo===card,push);
    const settled=await settle(yes,card);
    if(push)await until(()=>state.runs.includes('flip b'),'card runs once');
    else await delay(500);
    assert.deepEqual(state.runs, push ? ['flip b'] : [], settled);

    signing.block();
    if (push) await until(() => signing.ids.every((id) => sentOnce(id) === 1), 'blocked cards reached the owner');
    else await delay(800);
    for (const id of signing.ids) {
      assert.equal(sentOnce(id), push ? 1 : 0);
      if (push) {
        const summary = sentText(provider.sent.find((m) => m.client_id === 'hostlet-' + id)!);
        assert.match(summary, /会签验收\n目标：候选提交\n会签已停止，待你裁决/);
        assert.doesNotMatch(summary, /JSON|payload|cards\.answer|values/);
      }
    }

    if (push) {
      const no = await ownerSays('1003', '不行', ['card-reply', 'blocked-reply']);
      assert.ok(no.replyTo && signing.ids.includes(no.replyTo));
      const blocked = rt().get('cards').get(no.replyTo)!.parts[0]!;
      assert.ok(blocked.type === 'card' && blocked.quorum?.blocked);
      assert.match(String(await rt().get('entry').say('cards.answer', {
        id: no.replyTo, rev: blocked.rev, approved: false, on: no.id,
      }, caller)), /已按机主原话拒绝/);
    }

    // The latest pushed is an ordinary message: the yes answers that message and settles no card.
    const pending=(await ask('c')).match(/msg_[a-z0-9]+/)![0];
    if(push)await until(()=>sentOnce(pending)===1,'second card sent');
    // Let the member's own replies to earlier messages go out first, so the plain message is the latest pushed.
    await until(()=>rt().get('a2a').live(before.id).length===0,'members idle');
    await delay(800);
    const floorHead=messages(before.id).find(m=>m.from.id===member.id && m.content===ordinary)!;
    const plain=rt().get('a2a').send({topicId:before.id,from:{kind:'member',id:assistant.id},content:'楼内普通回信',replyTo:floorHead.id,targets:[]}).message;
    await until(()=>sentOnce(plain.id)===1,'ordinary floor reply sent');
    await delay(300); // the bridge records what it pushed right after the platform accepts it
    const toPlain=await ownerSays('1001','好的',[push ? 'blocked-reply' : 'card-reply','plain-reply']);
    assert.equal(toPlain.replyTo,plain.id);
    assert.match(await settle(toPlain,pending),/^ERR/);
    assert.equal(state.runs.includes('flip c'),false);

    // After switching topics, nothing has been pushed there yet: the reply answers nothing.
    assert.equal((await call<ConfigurationOperationResult>('/api/plugins/weixin/topic/select',{topicId:after.id})).state,'done');
    const fresh=await ownerSays('1002','收到',['plain-reply','switched']);
    assert.equal(fresh.topicId,after.id);
    assert.equal(fresh.replyTo,null);
  } finally {
    await host.stop();
    await provider.close();
    rmSync(root,{recursive:true,force:true});
  }
});
}
