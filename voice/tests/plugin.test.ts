import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import voicePlugin from '../index.ts';
import { speakable } from '../src/speech-text.ts';

type Handler = (req: any) => unknown;

function harness(config: Record<string, unknown>, fetchImpl: typeof fetch, exec?: any) {
  const dir = mkdtempSync(join(tmpdir(), 'hostlet-voice-test-'));
  const topic = { id: 'top_1', title: 'T', dir: join(dir, 'top_1'), parentId: null } as any;
  mkdirSync(join(topic.dir, 'attachments'), { recursive: true });
  const ops = new Map<string, any>();
  const routes = new Map<string, Handler>();
  const messages = new Map<string, any>();
  const home = { path: (...p: string[]) => join(dir, ...p) } as any;
  const ext = { id: 'voice', dir, config: { get: (k: string) => config[k], all: () => config, set(k: string, v: unknown) { config[k] = v; } }, secrets: { get: () => undefined } } as any;
  const roster = [{ id: 'm1', kind: 'agent', name: 'Clay', handle: 'claude', enabled: true },
    { id: 'm2', kind: 'agent', name: 'Vela', handle: 'astra', enabled: true }];
  const services: Record<string, any> = {
    entry: {
      op: (d: any) => { ops.set(d.name, d); return () => {}; },
      route: (m: string, p: string, h: Handler) => { routes.set(`${m} ${p}`, h); return () => {}; },
      group: () => () => {},
      invoke: async () => [],
    },
    push: { send() {} },
    topics: { get: (id: string) => (id === topic.id ? topic : undefined) },
    members: { list: () => roster, get: (id: string) => roster.find(m => m.id === id) },
    messages: { forMember: () => ({ get: (id: string) => messages.get(id) }) },
  };
  const ctx = {
    name: 'voice',
    get: (n: string) => services[n],
    effect: () => {},
    on: () => {},
    hook: () => {},
    runtime: { has: () => false },
  } as any;
  const plugin = voicePlugin(home, ext, { fetch: fetchImpl, exec, resolveKey: async () => ({ protocol: 'openai', apiKey: 'sk-test' }) });
  (plugin.start as any)(ctx);
  return { dir, topic, ops, routes, messages, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('voice management opens from Settings and is absent from the workbench catalogue', () => {
  const ui = JSON.parse(readFileSync(new URL('../console/pdl.json', import.meta.url), 'utf8'));
  const entry = ui.inserts.find((item: { anchor: string }) => item.anchor === 'nav.settings');
  assert.equal(entry?.node.open.page, 'voice');
  assert.equal(ui.views['page.voice'].space, 'settings');
  const panels = (ui.topicViews ?? []).filter((view: { places: string[] }) => view.places.includes('panel'));
  assert.equal(panels.length, 0);
});

test('transcribe: cloud ASR with hints, glossary calibration, then optional polish', async () => {
  const calls: { url: string; body: any }[] = [];
  const fake = (async (url: string, init: any) => {
    calls.push({ url, body: init.body });
    if (url.endsWith('/audio/transcriptions')) return Response.json({ text: '艾特 clay 看一下后斯特的进度' });
    if (url.endsWith('/chat/completions')) return Response.json({ choices: [{ message: { content: '@claude 看一下 Hostlet 的进度。' } }] });
    return new Response('no', { status: 404 });
  }) as typeof fetch;
  const h = harness({ asrProvider: 'openai', cloudKey: 'k', glossaryRecords: [{ term: 'Hostlet', aliases: '后斯特' }], polish: false }, fake);
  try {
    writeFileSync(join(h.topic.dir, 'attachments/v.webm'), Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
    const out = await h.ops.get('voice.transcribe').run({ topicId: 'top_1', file: 'attachments/v.webm' }) as any;
    assert.equal(out.raw, '艾特 clay 看一下后斯特的进度');
    assert.equal(out.text, '@claude 看一下Hostlet的进度');
    const form = calls[0]!.body as FormData;
    assert.equal(form.get('model'), 'gpt-4o-mini-transcribe');
    assert.equal(form.get('language'), 'zh');
    assert.match(String(form.get('prompt')), /@claude/);
    assert.equal(calls.length, 1, 'polish is off by default');
    await assert.rejects(() => h.ops.get('voice.transcribe').run({ topicId: 'top_1', file: '../x' }), /主题目录/);
  } finally { h.done(); }

  const h2 = harness({ asrProvider: 'openai', cloudKey: 'k', polish: true, glossary: false }, fake);
  try {
    writeFileSync(join(h2.topic.dir, 'attachments/v.webm'), Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
    const out = await h2.ops.get('voice.transcribe').run({ topicId: 'top_1', file: 'attachments/v.webm' }) as any;
    assert.equal(out.text, out.raw);
    assert.match(out.warning, /改变了点名/);
  } finally { h2.done(); }
});

test('transcribe is refused while ASR is off', async () => {
  const h = harness({ asrProvider: 'off' }, (async () => new Response('')) as any);
  try {
    writeFileSync(join(h.topic.dir, 'attachments/v.webm'), Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
    await assert.rejects(() => h.ops.get('voice.transcribe').run({ topicId: 'top_1', file: 'attachments/v.webm' }), /没有开启/);
  } finally { h.done(); }
});

test('transcription uses the receipt for an existing topic attachment and rejects a disguised file', async () => {
  const h = harness({ asrProvider: 'openai', cloudKey: 'k' }, (async () => Response.json({ text: 'hello' })) as any);
  try {
    const path = 'attachments/voice-2.webm';
    writeFileSync(join(h.topic.dir, path), Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
    const op = h.ops.get('voice.transcribe');
    assert.equal((await op.run({ topicId: h.topic.id, file: 'res:topic/top_1/' + path })).text, 'hello');
    await assert.rejects(() => op.run({ topicId: h.topic.id, file: 'res:topic/top_2/' + path }), /当前主题/);
    writeFileSync(join(h.topic.dir, path), 'plain text');
    await assert.rejects(() => op.run({ topicId: h.topic.id, file: path }), /格式/);
  } finally { h.done(); }
});

test('capability switches preserve providers and bypass both correction stages when disabled', async () => {
  const settings = { asrProvider: 'openai', ttsProvider: 'openai', cloudKey: 'k', polish: true, glossary: true };
  const requests: string[] = [];
  const h = harness(settings, async (url, init) => {
    requests.push(String(url));
    assert.equal((init!.body as FormData).has('prompt'), false);
    return Response.json({ text: '艾特 Vela' });
  });
  try {
    const toggle = (service: string, enabled: boolean) => h.ops.get('voice.capability_set').run({ service, enabled });
    const file = 'attachments/sample.webm';
    writeFileSync(join(h.topic.dir, file), Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
    const transcribe = () => h.ops.get('voice.transcribe').run({ topicId: h.topic.id, file });
    await toggle('polish', false);
    await toggle('tts', false);
    await assert.rejects(() => h.ops.get('voice.speak').run({ topicId: h.topic.id, text: 'test' }), /朗读已停用/);
    const result = await transcribe();
    assert.equal(result.text, result.raw);
    assert.deepEqual(result.calibrated, { glossary: false, polish: false });
    assert.equal(requests.length, 1);
    await toggle('asr', false);
    await assert.rejects(transcribe, /没有开启/);
    await toggle('asr', true);
    await toggle('tts', true);
    assert.equal(settings.asrProvider, 'openai');
    assert.equal(settings.ttsProvider, 'openai');
    assert.equal(settings.polish, true);
    assert.equal(settings.glossary, true);
  } finally { h.done(); }
});

test('the panel edits individual terms without overwriting a concurrent change', () => {
  const before = { term: 'Hostlet', aliases: '霍斯特莱特' };
  const settings = { glossaryRecords: [before] };
  const h = harness(settings, async () => new Response());
  const edit = (args: object) => h.ops.get('voice.term_set').run(args);
  try {
    const next = { term: 'Hostlet', aliases: '霍斯特莱特，或斯特' };
    edit({ previous: before, record: next });
    assert.throws(() => edit({ previous: before }), /已经改动/);
    edit({ record: { term: 'PDL' } });
    assert.throws(() => edit({ record: { term: 'pdl' } }), /已存在/);
    edit({ previous: next });
    assert.deepEqual(settings.glossaryRecords, [{ term: 'PDL', aliases: '' }]);
  } finally { h.done(); }
});

test('speak: system voice reads a message conclusion into files/ and caches it', async () => {
  let runs = 0;
  const exec = async (file: string, args: string[]) => {
    if (file === '/usr/bin/say') return { stdout: 'Tingting zh_CN # 你好\nMeijia zh_TW # 你好', stderr: '' };
    assert.equal(file, 'say');
    runs++;
    const text = readFileSync(args[args.indexOf('-f') + 1]!, 'utf8');
    assert.equal(text, '结论：已合入。');
    writeFileSync(args[args.indexOf('-o') + 1]!, Buffer.from('m4a'));
    return { stdout: '', stderr: '' };
  };
  const h = harness({}, (async () => new Response('')) as any, exec);
  if (process.platform !== 'darwin') { h.done(); return; }
  try {
    h.messages.set('msg_1', { id: 'msg_1', topicId: 'top_1', content: '', attachments: [], parts: [{ type: 'text', text: '先查一下' }, { type: 'text', text: '**结论**：已合入。' }] });
    const out = await h.ops.get('voice.speak').run({ topicId: 'top_1', messageId: 'msg_1', name: 'reply' }) as any;
    assert.equal(out.path, 'files/voice/reply.m4a');
    await h.ops.get('voice.speak').run({ topicId: 'top_1', messageId: 'msg_1', name: 'reply' });
    assert.equal(runs, 1, 'second read is served from the cache');
    assert.ok(existsSync(join(h.topic.dir, 'files/voice/reply (2).m4a')));
    await assert.rejects(() => h.ops.get('voice.speak').run({ topicId: 'top_1', messageId: 'msg_x' }), /没有这条可见消息/);
  } finally { h.done(); }
});

test('speakable turns markdown into plain speech', () => {
  assert.equal(speakable('## 结果\n- 看 [RFC](files/a.md) 和 `voice.speak`\n```ts\nx\n```\n详见 https://x.y/z'), '结果\n看 RFC 和 voice.speak\n（代码略）\n详见 链接');
});

test('two authors, a member reading another member, and per-provider inheritance', async () => {
  const voices: string[] = [], spoken: string[] = [];
  const fake: typeof fetch = async (_url, init) => {
    const input = JSON.parse(String(init?.body)); voices.push(input.voice); spoken.push(input.input);
    return new Response('mp3');
  };
  const h = harness({ ttsProvider: 'openai', cloudKey: 'k' }, fake);
  const call = (name: string, args: any, caller?: any) => h.ops.get('voice.' + name).run(args, caller);
  const member = { topicId: h.topic.id, member: { id: 'm1' } };
  try {
    await call('profile_set', { member: 'm1', provider: 'openai', voice: 'onyx' });
    await call('profile_set', { member: 'm2', provider: 'openai', voice: 'nova' });
    await call('profile_set', { member: '*', provider: 'openai', voice: 'sage' });
    const content = '这是成员的结论。'.repeat(38);
    h.messages.set('b', { topicId: h.topic.id, from: { kind: 'member', id: 'm2' }, content, attachments: [], parts: [] });
    const speak = (input: any) => call('speak', { topicId: h.topic.id, ...input }, member);
    const work = await speak({ text: '自由文本' });
    const read = await speak({ messageId: 'b', purpose: 'preview' });
    const gist = [...content].slice(0, 200).join('');
    await speak({ sourceMessageId: 'b', text: gist, purpose: 'preview' });
    assert.match(work.path, /^files\/voice\//);
    assert.match(read.path, /^tmp\/voice\//);
    assert.deepEqual(voices, ['onyx', 'nova', 'nova']); assert.equal(spoken[2], gist);
    await assert.rejects(() => speak({ sourceMessageId: 'b', text: '不是该条结论', purpose: 'preview' }), /原始结论/);
    await call('profile_set', { member: 'm1', provider: 'openai', voice: '' });
    await speak({ text: '继承全局' }); assert.equal(voices.at(-1), 'sage');
    await assert.rejects(() => call('speak', { topicId: 'other', text: 'abc' }, member), /当前主题/);
    assert.equal(h.ops.get('voice.speak').agent, true);
    assert.equal(h.ops.get('voice.transcribe').agent, true);
    for (const op of ['profile_set', 'model_install', 'model_remove', 'service_set']) assert.equal(h.ops.get('voice.' + op).agent, undefined);
  } finally { h.done(); }
});

test('glossary, polishing and fallback can be used independently', async () => {
  const fake: typeof fetch = async url => String(url).endsWith('/transcriptions') ?
    Response.json({ text: '艾特维拉 不发4170' }) : Response.json({ choices: [{ message: { content: '@astra，不发4170。' } }] });
  const settings = { asrProvider: 'openai', cloudKey: 'k', glossary: true, polish: true, glossaryRecords: [{ term: 'Vela', aliases: '维拉' }] };
  const h = harness(settings, fake);
  try {
    writeFileSync(join(h.topic.dir, 'attachments/v.webm'), Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
    const convert = () => h.ops.get('voice.transcribe').run({ topicId: h.topic.id, file: 'attachments/v.webm' });
    assert.equal((await convert()).text, '@astra，不发4170。');
    settings.polish = false; assert.equal((await convert()).text, '@astra 不发4170');
    settings.glossary = false; assert.equal((await convert()).text, '艾特维拉 不发4170');
    settings.polish = true; const out = await convert(); assert.equal(out.text, out.raw); assert.ok(out.warning);
  } finally { h.done(); }
});

test('autoRead is declared visible for unified saving and voice view consumes the declared field directly', () => {
  const manifest = readFileSync(new URL('../plugin.yaml', import.meta.url), 'utf8');
  const autoReadSection = manifest.slice(manifest.indexOf('- key: autoRead'), manifest.indexOf('- key: cloudKey'));
  assert.doesNotMatch(autoReadSection, /^\s*hidden:\s*true/m);
  const view = readFileSync(new URL('../console/view.mjs', import.meta.url), 'utf8');
  assert.match(view, /fields:\s*\[autoField\]/);
});
