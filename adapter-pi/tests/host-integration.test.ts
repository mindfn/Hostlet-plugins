import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

process.env.HOSTLET_PORT = '0';
process.env.HOSTLET_HOST = '127.0.0.1';
process.env.HOSTLET_LOG = 'silent';

// Loaded dynamically after env vars are set; resolved by tests/sdk-loader.mjs.
// @ts-expect-error test-only virtual specifier resolved by tests/sdk-loader.mjs
const { startHost } = (await import('hostlet/main')) as {
  startHost(argv: string[]): Promise<{
    url: string;
    runtime: { get(name: string): any };
    stop(): Promise<void>;
  }>;
};

const pkgDir = fileURLToPath(new URL('..', import.meta.url));

async function until(check: () => boolean, what: string, timeoutMs = 15_000) {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

interface RecordedRequest {
  auth: string | undefined;
  body: {
    model: string;
    messages: Array<{ role: string; content: unknown; tool_calls?: unknown[]; tool_call_id?: string }>;
    tools?: Array<{ function: { name: string } }>;
  };
}

function writeSse(res: ServerResponse, chunks: unknown[]) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'close',
  });
  for (const chunk of chunks) {
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  }
  res.write('data: [DONE]\n\n');
  res.end();
}

function startMockOpenAIServer() {
  const requests: RecordedRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (req.url?.endsWith('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'mock-pi-model', context_length: 128000 }] }));
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as RecordedRequest['body'];
      requests.push({ auth: req.headers.authorization, body });

      const lastMsg = body.messages[body.messages.length - 1];
      const lastText = typeof lastMsg?.content === 'string' ? lastMsg.content : JSON.stringify(lastMsg?.content ?? '');
      const hasToolResult = lastMsg?.role === 'tool';

      // On the first turn's first request, invoke Hostlet's real platform MCP tool `topic_about`.
      if (!hasToolResult && requests.length === 1 && lastText.includes('USE_PLATFORM_MCP')) {
        const hasTopicAbout = (body.tools ?? []).some((t) => t.function.name === 'topic_about');
        assert.ok(hasTopicAbout, `expected host platform MCP tool topic_about, saw: ${(body.tools ?? []).map((t) => t.function.name).join(', ')}`);
        writeSse(res, [
          {
            id: 'chatcmpl_tool',
            object: 'chat.completion.chunk',
            model: body.model,
            choices: [{
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: [{
                  index: 0,
                  id: 'call_topic_about_1',
                  type: 'function',
                  function: { name: 'topic_about', arguments: '{}' },
                }],
              },
              finish_reason: null,
            }],
          },
          {
            id: 'chatcmpl_tool',
            object: 'chat.completion.chunk',
            model: body.model,
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
            usage: { prompt_tokens: 120, completion_tokens: 15, total_tokens: 135 },
          },
        ]);
        return;
      }

      const replyText = hasToolResult
        ? `TOOL_RESULT_OK:${lastText.includes('Pi E2E Topic') ? 'MATCHED_TITLE' : 'OTHER'}`
        : `ECHO_OK:${requests.length}:${req.headers.authorization === 'Bearer sk-key-two' ? 'KEY2' : 'KEY1'}`;

      writeSse(res, [
        {
          id: `chatcmpl_${requests.length}`,
          object: 'chat.completion.chunk',
          model: body.model,
          choices: [{ index: 0, delta: { role: 'assistant', content: replyText }, finish_reason: null }],
        },
        {
          id: `chatcmpl_${requests.length}`,
          object: 'chat.completion.chunk',
          model: body.model,
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 160, completion_tokens: 20, total_tokens: 180 },
        },
      ]);
    });
  });

  return {
    requests,
    async listen(): Promise<string> {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      return `http://127.0.0.1:${addr.port}/v1`;
    },
    close(): Promise<void> {
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test('adapter-pi installs from npm pack archive into isolated host, runs platform MCP, resumes across restart, recovers from SessionGoneError, rotates keys, and reloads cleanly', async (t) => {
  const packDir = mkdtempSync(join(tmpdir(), 'adapter-pi-pack-'));
  const home = mkdtempSync(join(tmpdir(), 'hostlet-pi-e2e-'));
  const mockLlm = startMockOpenAIServer();
  const endpoint = await mockLlm.listen();

  let host: Awaited<ReturnType<typeof startHost>> | undefined;
  t.after(async () => {
    await host?.stop().catch(() => {});
    await mockLlm.close().catch(() => {});
    rmSync(packDir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  // Pack the real distributable archive (`prepack` builds `dist/index.mjs` + `dist/THIRD-PARTY-NOTICES.txt`).
  const tgzName = execFileSync('npm', ['pack', '--silent', '--pack-destination', packDir], {
    cwd: pkgDir,
    encoding: 'utf8',
  }).trim().split(/\r?\n/).pop()!;
  const tgzPath = join(packDir, tgzName);
  assert.ok(existsSync(tgzPath), `archive missing: ${tgzPath}`);

  host = await startHost(['--home', home]);
  let entry = host.runtime.get('entry');
  let instances = host.runtime.get('instances');
  let members = host.runtime.get('members');
  let topics = host.runtime.get('topics');
  let a2a = host.runtime.get('a2a');
  let messages = host.runtime.get('messages');

  // 1. Install from local archive and verify adapter registration.
  await entry.invoke('host.plugin_install', { source: { kind: 'local-archive', path: tgzPath } });
  const plugins = await entry.invoke('host.plugins', {}) as Array<{ name: string; state: string; external?: boolean; icon?: string }>;
  const piPlugin = plugins.find((p) => p.name === 'adapter-pi');
  assert.equal(piPlugin?.state, 'started');
  assert.equal(piPlugin?.external, true);
  assert.match(piPlugin?.icon ?? '', /^\/api\/plugins\/adapter-pi\/icon(?:\?|$)/);
  assert.ok(instances.adapters().some((a: { name: string }) => a.name === 'pi'));
  const adaptersRes = await fetch(`${host.url}/api/adapters`);
  assert.equal(adaptersRes.status, 200);
  const adapters = await adaptersRes.json() as Array<{ name: string; icon?: string }>;
  const piClient = adapters.find((a) => a.name === 'pi');
  assert.match(piClient?.icon ?? '', /^\/api\/plugins\/adapter-pi\/icon(?:\?|$)/);
  const iconRes = await fetch(`${host.url}${piClient!.icon}`);
  assert.equal(iconRes.status, 200);
  assert.match(iconRes.headers.get('content-type') ?? '', /^image\/svg\+xml\b/);
  assert.match(await iconRes.text(), /<title>Pi<\/title>/);

  // 2. Register two Hostlet API keys pointing to local mock OpenAI endpoint and create a pi member.
  const key1 = await entry.invoke('keys.save', {
    name: 'Mock OpenAI 1',
    protocol: 'openai',
    endpoint,
    apiKey: 'sk-key-one',
  }) as { id: string };
  const key2 = await entry.invoke('keys.save', {
    name: 'Mock OpenAI 2',
    protocol: 'openai',
    endpoint,
    apiKey: 'sk-key-two',
  }) as { id: string };

  const member = members.save({
    name: 'PiTester',
    handle: 'pitester',
    adapter: 'pi',
    key: key1.id,
    options: { model: 'mock-pi-model', contextWindow: 128000 },
  });
  const topic = topics.create({ title: 'Pi E2E Topic' });

  // 3. First turn: invoke real Hostlet platform MCP tool `topic_about` without ask.
  a2a.send({
    topicId: topic.id,
    from: { kind: 'member', id: 'owner' },
    content: 'USE_PLATFORM_MCP check topic title',
    targets: [member.id],
  });
  await until(
    () => a2a.turns(topic.id, { memberId: member.id }).some((turn: { status: string }) => turn.status === 'completed'),
    'first turn with platform MCP',
  );
  const turn1 = a2a.turns(topic.id, { memberId: member.id })[0]!;
  const msg1 = messages.get(turn1.replyId)!;
  assert.equal(msg1.content, 'TOOL_RESULT_OK:MATCHED_TITLE');
  assert.ok(
    (msg1.steps?.tools ?? 0) >= 1,
    `expected recorded tool step for topic_about, got steps=${JSON.stringify(msg1.steps)} parts=${JSON.stringify(msg1.parts)}`,
  );

  const sessionId1 = instances.session(topic.id, member.id) as string;
  assert.match(sessionId1, /^pi_/);
  const sessionFile1 = join(home, 'data', 'adapter-pi', 'sessions', `${sessionId1}.jsonl`);
  assert.ok(existsSync(sessionFile1), 'session JSONL must exist after first turn');

  // 4. Restart isolated host and resume the same session.
  await host.stop();
  host = await startHost(['--home', home]);
  entry = host.runtime.get('entry');
  instances = host.runtime.get('instances');
  members = host.runtime.get('members');
  topics = host.runtime.get('topics');
  a2a = host.runtime.get('a2a');
  messages = host.runtime.get('messages');

  const reqCountBeforeResume = mockLlm.requests.length;
  a2a.send({
    topicId: topic.id,
    from: { kind: 'member', id: 'owner' },
    content: 'second turn after restart',
    targets: [member.id],
  });
  await until(
    () => a2a.turns(topic.id, { memberId: member.id }).length >= 2
      && a2a.turns(topic.id, { memberId: member.id })[0]!.status === 'completed',
    'second turn after host restart',
  );
  assert.equal(instances.session(topic.id, member.id), sessionId1);
  const resumedReq = mockLlm.requests[reqCountBeforeResume]!;
  assert.ok(
    JSON.stringify(resumedReq.body.messages).includes('TOOL_RESULT_OK:MATCHED_TITLE'),
    'resumed request must carry prior conversation transcript',
  );

  // 5. Delete session JSONL and stop idle instance -> triggers SessionGoneError and clean reopen.
  await entry.invoke('instances.stop', { scope: { topicId: topic.id, memberId: member.id } });
  rmSync(sessionFile1);
  a2a.send({
    topicId: topic.id,
    from: { kind: 'member', id: 'owner' },
    content: 'third turn after deleting session file',
    targets: [member.id],
  });
  await until(
    () => a2a.turns(topic.id, { memberId: member.id }).length >= 3
      && a2a.turns(topic.id, { memberId: member.id })[0]!.status === 'completed',
    'third turn after SessionGoneError',
  );
  const sessionId2 = instances.session(topic.id, member.id) as string;
  assert.notEqual(sessionId2, sessionId1);
  assert.match(sessionId2, /^pi_/);

  // 6. Switch member key -> host ends previous session and sends requests with the new key.
  members.save({
    ...members.get(member.id),
    key: key2.id,
  });
  const reqCountBeforeKeySwitch = mockLlm.requests.length;
  a2a.send({
    topicId: topic.id,
    from: { kind: 'member', id: 'owner' },
    content: 'fourth turn with key 2',
    targets: [member.id],
  });
  await until(
    () => a2a.turns(topic.id, { memberId: member.id }).length >= 4
      && a2a.turns(topic.id, { memberId: member.id })[0]!.status === 'completed',
    'fourth turn after key switch',
  );
  const msg4 = messages.get(a2a.turns(topic.id, { memberId: member.id })[0]!.replyId)!;
  assert.match(msg4.content, /KEY2$/);
  assert.equal(mockLlm.requests[reqCountBeforeKeySwitch]!.auth, 'Bearer sk-key-two');
  const sessionId3 = instances.session(topic.id, member.id) as string;
  assert.notEqual(sessionId3, sessionId2);

  // 7. Hot-reload plugin and verify turns continue cleanly.
  await entry.invoke('host.plugin_reload', { name: 'adapter-pi' });
  a2a.send({
    topicId: topic.id,
    from: { kind: 'member', id: 'owner' },
    content: 'fifth turn after plugin_reload',
    targets: [member.id],
  });
  await until(
    () => a2a.turns(topic.id, { memberId: member.id }).length >= 5
      && a2a.turns(topic.id, { memberId: member.id })[0]!.status === 'completed',
    'fifth turn after plugin reload',
  );
  assert.ok(readdirSync(join(home, 'data', 'adapter-pi', 'sessions')).some((f) => f.endsWith('.jsonl')));

  // 8. Uninstall cleanly removes the adapter.
  await entry.invoke('host.plugin_uninstall', { name: 'adapter-pi' });
  assert.equal(instances.adapters().some((a: { name: string }) => a.name === 'pi'), false);
});
