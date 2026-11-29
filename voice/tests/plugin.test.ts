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
  mkdirSync(topic.dir, { recursive: true });
  const ops = new Map<string, any>();
  const routes = new Map<string, Handler>();
  const messages = new Map<string, any>();
  const home = { path: (...p: string[]) => join(dir, ...p) } as any;
  const ext = { id: 'voice', dir, config: { get: (k: string) => config[k], all: () => config, set() {} }, secrets: { get: () => undefined } } as any;
  const services: Record<string, any> = {
    entry: {
      op: (d: any) => { ops.set(d.name, d); return () => {}; },
      route: (m: string, p: string, h: Handler) => { routes.set(`${m} ${p}`, h); return () => {}; },
      group: () => () => {},
      invoke: async () => [],
    },
    topics: { get: (id: string) => (id === topic.id ? topic : undefined) },
    members: { list: () => [{ id: 'm1', kind: 'agent', name: 'Clay', handle: 'claude', enabled: true }] },
    messages: { get: (id: string) => messages.get(id) },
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

test('transcribe: cloud ASR with hints, glossary calibration, then optional polish', async () => {
  const calls: { url: string; body: any }[] = [];
  const fake = (async (url: string, init: any) => {
    calls.push({ url, body: init.body });
    if (url.endsWith('/audio/transcriptions')) return Response.json({ text: '艾特 clay 看一下后斯特的进度' });
    if (url.endsWith('/chat/completions')) return Response.json({ choices: [{ message: { content: '@claude 看一下 Hostlet 的进度。' } }] });
    return new Response('no', { status: 404 });
  }) as typeof fetch;
  const h = harness({ asrProvider: 'openai', cloudKey: 'k', terms: ['后斯特 => Hostlet'], polish: false }, fake);
  try {
    writeFileSync(join(h.topic.dir, 'v.webm'), Buffer.from('fake-audio'));
    const out = await h.ops.get('voice.transcribe').run({ topicId: 'top_1', file: 'v.webm' }) as any;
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
    writeFileSync(join(h2.topic.dir, 'v.webm'), Buffer.from('fake-audio'));
    const out = await h2.ops.get('voice.transcribe').run({ topicId: 'top_1', file: 'v.webm' }) as any;
    assert.equal(out.text, '@claude 看一下 Hostlet 的进度。');
  } finally { h2.done(); }
});

test('transcribe is refused while ASR is off', async () => {
  const h = harness({}, (async () => new Response('')) as any);
  try {
    writeFileSync(join(h.topic.dir, 'v.webm'), Buffer.from('a'));
    await assert.rejects(() => h.ops.get('voice.transcribe').run({ topicId: 'top_1', file: 'v.webm' }), /没有开启/);
  } finally { h.done(); }
});

test('console dictation keeps the recording as an attachment', async () => {
  const fake = (async () => Response.json({ text: 'hello' })) as any;
  const h = harness({ asrProvider: 'openai', cloudKey: 'k' }, fake);
  try {
    const out = await h.routes.get('POST /api/plugins/voice/topics/:topicId/dictate')!({ params: { topicId: 'top_1' }, query: new URLSearchParams('type=audio/webm'), body: Buffer.from('xx') }) as any;
    assert.equal(out.text, 'hello');
    assert.match(out.path, /^attachments\/voice-.*\.webm$/);
    assert.ok(existsSync(join(h.topic.dir, out.path)));
  } finally { h.done(); }
});

test('speak: system voice reads a message conclusion into files/ and caches it', async () => {
  let runs = 0;
  const exec = async (file: string, args: string[]) => {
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
    assert.equal(out.path, 'files/reply.m4a');
    await h.ops.get('voice.speak').run({ topicId: 'top_1', messageId: 'msg_1', name: 'reply' });
    assert.equal(runs, 1, 'second read is served from the cache');
    assert.ok(existsSync(join(h.topic.dir, 'files/reply (2).m4a')));
    await assert.rejects(() => h.ops.get('voice.speak').run({ topicId: 'top_1', messageId: 'msg_x' }), /没有这条消息/);
  } finally { h.done(); }
});

test('speakable turns markdown into plain speech', () => {
  assert.equal(speakable('## 结果\n- 看 [RFC](files/a.md) 和 `voice.speak`\n```ts\nx\n```\n详见 https://x.y/z'), '结果\n看 RFC 和 voice.speak\n（代码略）\n详见 链接');
});
