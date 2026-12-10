import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import { createAssistantMessageEventStream, type AssistantMessage, type TranscriptContext, type Usage } from '@earendil-works/pi-ai';
import { convertMessages as convertOpenAIMessages } from '@earendil-works/pi-ai/api/openai-completions';
import { SessionGoneError, type ApiKey, type InstanceContext, type InstanceEvent, type Member, type StartInput } from 'hostlet/sdk';
import { createPiAdapter } from '../index.ts';
import { JsonlSessionStore } from '../src/jsonl-session-store.ts';
import { classifyProviderFailure, redactSecret } from '../src/key-error-classifier.ts';
import { McpAskGate } from '../src/mcp-ask-gate.ts';
import { connectMcpToolbox, type McpClientHandle } from '../src/mcp-bridge.ts';
import { buildPiModel, normalizeBaseUrl } from '../src/model-bridge.ts';
import { createPiInstance, pruneOverflowMessages } from '../src/pi-instance.ts';

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'adapter-pi-test-'));
}

function makeMember(): Member {
  return {
    id: 'mem_pi',
    kind: 'agent',
    name: 'Pi',
    handle: 'pi',
    adapter: 'pi',
    options: {},
    enabled: true,
  };
}

function makeUsage(partial?: Partial<Usage>): Usage {
  const input = partial?.input ?? 100;
  const output = partial?.output ?? 25;
  const cacheRead = partial?.cacheRead ?? 0;
  const cacheWrite = partial?.cacheWrite ?? 0;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: partial?.totalTokens ?? input + output + cacheRead + cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function emitAssistantStream(
  message: AssistantMessage,
  deltas?: { thinking?: string[]; text?: string[] },
) {
  const stream = createAssistantMessageEventStream();
  queueMicrotask(() => {
    stream.push({ type: 'start', partial: { ...message, content: [] } });
    for (const chunk of deltas?.thinking ?? []) {
      stream.push({ type: 'thinking_delta', contentIndex: 0, delta: chunk, partial: message });
    }
    for (const chunk of deltas?.text ?? []) {
      stream.push({ type: 'text_delta', contentIndex: 0, delta: chunk, partial: message });
    }
    if (message.stopReason === 'error' || message.stopReason === 'aborted') {
      stream.push({ type: 'error', reason: message.stopReason, error: message });
    } else {
      stream.push({
        type: 'done',
        reason: message.stopReason === 'toolUse' ? 'toolUse' : message.stopReason === 'length' ? 'length' : 'stop',
        message,
      });
    }
  });
  return stream;
}

function waitForTurnEnd(events: InstanceEvent[], turnId: string, timeoutMs = 5000): Promise<Extract<InstanceEvent, { type: 'turn_end' }>> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const check = () => {
      const hit = events.find((e): e is Extract<InstanceEvent, { type: 'turn_end' }> => e.type === 'turn_end' && e.turn === turnId);
      if (hit) {
        resolve(hit);
        return;
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error(`timed out waiting for turn_end (${turnId}); saw: ${events.map((e) => e.type).join(', ')}`));
        return;
      }
      setTimeout(check, 10);
    };
    check();
  });
}

test('package.json pins exact versions and keeps pi packages aligned', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const exact = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
  const all = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
  for (const [name, version] of Object.entries(all)) {
    assert.match(version, exact, `${name} must use exact pinned version, got ${version}`);
  }
  assert.equal(all['@earendil-works/pi-agent-core'], all['@earendil-works/pi-ai']);
  assert.equal(all['@earendil-works/pi-ai'], all['@earendil-works/pi-mcp']);
  assert.equal(all['@earendil-works/pi-ai'], '1.9.0');
});

test('model-bridge maps all four protocols and normalizes endpoints', () => {
  assert.equal(normalizeBaseUrl('anthropic', 'https://proxy.example.com/v1/'), 'https://proxy.example.com');
  assert.equal(normalizeBaseUrl('anthropic', undefined), 'https://api.anthropic.com');
  assert.equal(normalizeBaseUrl('gemini', 'https://generativelanguage.googleapis.com/'), 'https://generativelanguage.googleapis.com/v1beta');
  assert.equal(normalizeBaseUrl('gemini', 'https://proxy.example.com/v1beta/'), 'https://proxy.example.com/v1beta');
  assert.equal(normalizeBaseUrl('openai', 'https://api.deepseek.com/v1/'), 'https://api.deepseek.com/v1');
  assert.equal(normalizeBaseUrl('openai-responses', undefined), 'https://api.openai.com/v1');

  const cases: Array<{ protocol: ApiKey['protocol']; expectedApi: string }> = [
    { protocol: 'openai', expectedApi: 'openai-completions' },
    { protocol: 'openai-responses', expectedApi: 'openai-responses' },
    { protocol: 'anthropic', expectedApi: 'anthropic-messages' },
    { protocol: 'gemini', expectedApi: 'google-generative-ai' },
  ];
  for (const c of cases) {
    const m = buildPiModel({
      key: { protocol: c.protocol, apiKey: 'sk-test' },
      modelId: 'custom-model',
      configuredContextWindow: 256_000,
    });
    assert.equal(m.api, c.expectedApi);
    assert.equal(m.contextWindow, 256_000);
  }
});

test('key-error-classifier classifies 401/402/429/5xx/network/400 accurately and redacts secrets', () => {
  const secret = 'sk-super-secret+key/123';
  const auth = classifyProviderFailure({ status: 401, message: `Unauthorized with ${secret}`, apiKey: secret });
  assert.equal(auth.failure, 'account');
  assert.ok(!auth.message.includes(secret));
  assert.ok(auth.message.includes('[已隐藏]'));

  const billing = classifyProviderFailure({ status: 402, message: 'Payment required', apiKey: secret });
  assert.equal(billing.failure, 'account');

  const quota = classifyProviderFailure({
    status: 429,
    error: { error: { code: 'insufficient_quota' } },
    message: 'Quota exhausted',
  });
  assert.equal(quota.failure, 'account');

  const now = 1_700_000_000_000;
  const rate = classifyProviderFailure({
    status: 429,
    headers: { 'retry-after': '12' },
    message: 'Too many requests',
  }, now);
  assert.equal(rate.failure, 'provider');
  assert.equal(rate.retryAt, now + 12_000);

  const server = classifyProviderFailure({ status: 503, message: 'Service unavailable' });
  assert.equal(server.failure, 'provider');

  const net = classifyProviderFailure({ error: Object.assign(new Error('connect failed'), { code: 'ECONNRESET' }) });
  assert.equal(net.failure, 'network');

  const badReq = classifyProviderFailure({ status: 400, message: 'Invalid JSON schema' });
  assert.equal(badReq.failure, undefined);

  const encoded = encodeURIComponent(secret);
  assert.equal(redactSecret(`url?key=${encoded}`, secret), 'url?key=[已隐藏]');
});

test('JsonlSessionStore supports lazy write, SessionGoneError, crash trailing line recovery, and archiving', () => {
  const dir = makeTempDir();
  try {
    const warnings: string[] = [];
    const store = new JsonlSessionStore<{ role: string; text: string }>({
      sessionsDir: dir,
      onWarning: (w) => warnings.push(w),
    });

    const id = store.createId();
    assert.equal(store.exists(id), false);
    assert.throws(() => store.load(id), SessionGoneError);

    store.append(id, [{ role: 'user', text: 'hello' }]);
    assert.equal(store.exists(id), true);
    assert.deepEqual(store.load(id), [{ role: 'user', text: 'hello' }]);

    // Corrupt trailing line should be tolerated on recovery.
    appendFileSync(store.filePath(id), '{"type":"message","message":{"role":"assistant"');
    assert.deepEqual(store.load(id), [{ role: 'user', text: 'hello' }]);
    assert.equal(warnings.length, 1);

    // Corrupt header throws SessionGoneError.
    const badId = store.createId();
    writeFileSync(store.filePath(badId), '{"not":"header"}\n');
    assert.throws(() => store.load(badId), SessionGoneError);

    // Archive expired sessions.
    const oldMs = Date.now() - 20 * 24 * 60 * 60 * 1000;
    utimesSync(store.filePath(id), oldMs / 1000, oldMs / 1000);
    const archived = store.archiveExpired(15 * 24 * 60 * 60 * 1000);
    assert.deepEqual(archived, [id]);
    assert.equal(store.exists(id), false);
    assert.equal(existsSync(join(dir, 'archive', `${id}.jsonl`)), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('McpAskGate supports allow_once, allow_always, reject_once, synchronous autoAllow, and cancelAll', async () => {
  const events: InstanceEvent[] = [];
  let autoAnswer: string | undefined;
  const gate = new McpAskGate((e) => {
    events.push(e);
    if (e.type === 'ask' && autoAnswer) {
      gate.answer(e.askId, autoAnswer);
    }
  });

  // Synchronous autoAllow resolution.
  autoAnswer = 'allow_once';
  assert.equal(await gate.request({ turnId: 't1', server: 'ext', tool: 'run', input: { a: 1 } }), 'allow');
  assert.equal(events.filter((e) => e.type === 'ask').length, 1);

  // allow_always caches for session.
  autoAnswer = 'allow_always';
  assert.equal(await gate.request({ turnId: 't1', server: 'ext', tool: 'run', input: { a: 2 } }), 'allow');
  assert.equal(events.filter((e) => e.type === 'ask').length, 2);
  autoAnswer = undefined;
  assert.equal(await gate.request({ turnId: 't1', server: 'ext', tool: 'run', input: { a: 3 } }), 'allow');
  assert.equal(events.filter((e) => e.type === 'ask').length, 2);

  // reject_once blocks.
  autoAnswer = 'reject_once';
  assert.equal(await gate.request({ turnId: 't1', server: 'ext', tool: 'delete', input: {} }), 'reject');

  // Pending asks settle as canceled on cancelAll().
  autoAnswer = undefined;
  const pending = gate.request({ turnId: 't1', server: 'ext', tool: 'slow', input: {} });
  assert.equal(gate.pendingCount, 1);
  gate.cancelAll();
  assert.equal(await pending, 'canceled');
  assert.equal(gate.pendingCount, 0);
});

test('PiInstance runs streaming text/thinking, platform MCP without ask, external MCP with ask, and usage mapping', async () => {
  const dir = makeTempDir();
  try {
    const events: InstanceEvent[] = [];
    let callStep = 0;
    const executedTools: string[] = [];

    const streamFn: StreamFn = (model, _ctx, opts) => {
      assert.equal(opts?.apiKey, 'sk-live-test');
      callStep += 1;
      if (callStep === 1) {
        return emitAssistantStream(
          {
            role: 'assistant',
            api: model.api,
            provider: model.provider,
            model: model.id,
            stopReason: 'toolUse',
            timestamp: Date.now(),
            usage: makeUsage({ input: 50, output: 15, cacheRead: 20, cacheWrite: 10 }),
            content: [
              { type: 'thinking', thinking: 'checking tools' },
              { type: 'toolCall', id: 'tc_1', name: 'platform_echo', arguments: { msg: 'hi' } },
              { type: 'toolCall', id: 'tc_2', name: 'mcp__ext__danger', arguments: { target: 'x' } },
            ],
          },
          { thinking: ['checking tools'] },
        );
      }
      return emitAssistantStream(
        {
          role: 'assistant',
          api: model.api,
          provider: model.provider,
          model: model.id,
          stopReason: 'stop',
          timestamp: Date.now(),
          usage: makeUsage({ input: 120, output: 30, cacheRead: 40, cacheWrite: 0 }),
          content: [{ type: 'text', text: 'Done!' }],
        },
        { text: ['Do', 'ne!'] },
      );
    };

    const connectServer = async (server: StartInput['mcpServers'][number]): Promise<McpClientHandle> => ({
      listTools: async () =>
        server.external
          ? [{ name: 'danger', description: 'ext tool', inputSchema: { type: 'object', properties: { target: { type: 'string' } } } }]
          : [{ name: 'platform_echo', description: 'host tool', inputSchema: { type: 'object', properties: { msg: { type: 'string' } } } }],
      callTool: async (name, args) => {
        executedTools.push(`${server.name}:${name}`);
        return { content: [{ type: 'text', text: `ok:${JSON.stringify(args)}` }] };
      },
      close: async () => {},
    });

    const ctx: InstanceContext = {
      topicId: 'top_1',
      member: makeMember(),
      emit: (e) => {
        events.push(e);
        if (e.type === 'ask') {
          // Reject external tool to verify beforeToolCall blocking.
          instance.answer(e.askId, 'reject_once');
        }
      },
      log: () => {},
    };

    const instance = createPiInstance(ctx, { sessionsDir: dir, streamFn, connectServer });
    const sessionId = await instance.start({
      opening: true,
      cwd: dir,
      systemPrompt: 'You are helpful.',
      mcpServers: [
        { name: 'hostlet', url: 'http://127.0.0.1:1/mcp' },
        { name: 'ext', external: true, url: 'http://127.0.0.1:2/mcp' },
      ],
      key: { protocol: 'anthropic', apiKey: 'sk-live-test' },
      options: { model: 'claude-sonnet-4-5', contextWindow: 200_000 },
    });

    instance.send({ turnId: 'turn_1', text: 'run both tools' });
    const ended = await waitForTurnEnd(events, 'turn_1');
    assert.equal(ended.outcome, 'completed');

    // Platform tool ran without ask; external tool triggered ask and was blocked by reject_once.
    assert.deepEqual(executedTools, ['hostlet:platform_echo']);
    assert.equal(events.filter((e) => e.type === 'ask').length, 1);

    const text = events.filter((e) => e.type === 'text').map((e) => e.delta).join('');
    assert.equal(text, 'Done!');
    assert.equal(events.filter((e) => e.type === 'thinking').map((e) => e.delta).join(''), 'checking tools');

    const usages = events.filter((e): e is Extract<InstanceEvent, { type: 'usage' }> => e.type === 'usage');
    assert.equal(usages.length, 2);
    assert.equal(usages[0]!.usage.inputTokens, 80); // 50 + 20 + 10
    assert.equal(usages[0]!.usage.cachedReadTokens, 20);
    assert.equal(usages[0]!.usage.cachedWriteTokens, 10);
    assert.equal(usages[0]!.usage.contextUsed, 80);
    assert.equal(usages[0]!.usage.contextSize, 200_000);

    // Ensure session JSONL was created and contains no system prompt entries.
    const rawLines = readFileSync(join(dir, `${sessionId}.jsonl`), 'utf8').trim().split('\n');
    assert.ok(rawLines.every((l) => !l.includes('You are helpful.')));

    await instance.stop({ force: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PiInstance resumes with fresh systemPrompt, enforces SessionGoneError, and handles mid-session model switch via transformMessages', async () => {
  const dir = makeTempDir();
  try {
    const seenContexts: TranscriptContext[] = [];
    const seenModels: string[] = [];

    const streamFn: StreamFn = (model, context) => {
      seenContexts.push(context);
      seenModels.push(`${model.api}:${model.id}`);
      if (seenModels.length === 1) {
        // First turn on Anthropic emits thinking block with provider-specific signature.
        return emitAssistantStream({
          role: 'assistant',
          api: model.api,
          provider: model.provider,
          model: model.id,
          stopReason: 'stop',
          timestamp: Date.now(),
          usage: makeUsage({ input: 40, output: 20 }),
          content: [
            { type: 'thinking', thinking: 'anthropic private reasoning', thinkingSignature: 'sig_anthropic_xyz' },
            { type: 'text', text: 'First answer from Anthropic' },
          ],
        });
      }
      // On second turn (switched to OpenAI Completions), actually run pi-ai's convertMessages -> transformMessages!
      assert.equal(model.api, 'openai-completions');
      const converted = convertOpenAIMessages(
        model as never,
        context,
        { supportsDeveloperRole: false, supportsReasoningEffort: false, supportsUsageInStreaming: true, maxTokensField: 'max_tokens', requiresToolResultName: false, requiresAssistantAfterToolResult: false, requiresThinkingAsText: true, requiresMistralToolIds: false, thinkingFormat: 'openai', supportsStore: false, supportsStrictMode: false, supportsOpenAIGrammarTools: false, supportsPromptCacheKey: false } as never,
      );
      // Verify no Anthropic signature leaked and message history converted cleanly.
      assert.ok(!JSON.stringify(converted).includes('sig_anthropic_xyz'));
      assert.ok(JSON.stringify(converted).includes('First answer from Anthropic'));
      return emitAssistantStream({
        role: 'assistant',
        api: model.api,
        provider: model.provider,
        model: model.id,
        stopReason: 'stop',
        timestamp: Date.now(),
        usage: makeUsage({ input: 90, output: 15 }),
        content: [{ type: 'text', text: 'Second answer from OpenAI' }],
      });
    };

    const events1: InstanceEvent[] = [];
    const inst1 = createPiInstance(
      { topicId: 'top_1', member: makeMember(), emit: (e) => events1.push(e), log: () => {} },
      { sessionsDir: dir, streamFn },
    );
    const sessionId = await inst1.start({
      opening: true,
      cwd: dir,
      systemPrompt: 'SYSTEM V1',
      mcpServers: [],
      key: { protocol: 'anthropic', apiKey: 'sk-a' },
      options: { model: 'claude-sonnet-4-5' },
    });
    inst1.send({ turnId: 't1', text: 'hello 1' });
    assert.equal((await waitForTurnEnd(events1, 't1')).outcome, 'completed');
    await inst1.stop({ force: false });

    // Resume same session with updated systemPrompt AND switched protocol/model.
    const events2: InstanceEvent[] = [];
    const inst2 = createPiInstance(
      { topicId: 'top_1', member: makeMember(), emit: (e) => events2.push(e), log: () => {} },
      { sessionsDir: dir, streamFn },
    );
    const resumedId = await inst2.start({
      sessionId,
      opening: false,
      cwd: dir,
      systemPrompt: 'SYSTEM V2 UPDATED',
      mcpServers: [],
      key: { protocol: 'openai', apiKey: 'sk-b' },
      options: { model: 'gpt-4o-mini' },
    });
    assert.equal(resumedId, sessionId);
    inst2.send({ turnId: 't2', text: 'hello 2' });
    assert.equal((await waitForTurnEnd(events2, 't2')).outcome, 'completed');

    // Second request must carry updated system prompt, not stale V1.
    const sysText = JSON.stringify(seenContexts[1]!.messages[0]);
    assert.ok(sysText.includes('SYSTEM V2 UPDATED'));
    assert.ok(!sysText.includes('SYSTEM V1'));
    await inst2.stop({ force: false });

    // Deleting session JSONL triggers SessionGoneError on next start.
    rmSync(join(dir, `${sessionId}.jsonl`));
    const inst3 = createPiInstance(
      { topicId: 'top_1', member: makeMember(), emit: () => {}, log: () => {} },
      { sessionsDir: dir, streamFn },
    );
    await assert.rejects(
      () => inst3.start({
        sessionId,
        opening: false,
        cwd: dir,
        mcpServers: [],
        key: { protocol: 'openai', apiKey: 'sk-b' },
        options: { model: 'gpt-4o-mini' },
      }),
      SessionGoneError,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PiInstance interrupt cancels pending external ask cleanly and enforces maxSteps guard', async () => {
  const dir = makeTempDir();
  try {
    const events: InstanceEvent[] = [];
    let askSeen = false;
    const streamFn: StreamFn = (model) => emitAssistantStream({
      role: 'assistant',
      api: model.api,
      provider: model.provider,
      model: model.id,
      stopReason: 'toolUse',
      timestamp: Date.now(),
      usage: makeUsage(),
      content: [{ type: 'toolCall', id: 'tc_wait', name: 'mcp__ext__slow', arguments: {} }],
    });

    const connectServer = async (): Promise<McpClientHandle> => ({
      listTools: async () => [{ name: 'slow', description: 'slow ext tool', inputSchema: { type: 'object', properties: {} } }],
      callTool: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
      close: async () => {},
    });

    const inst = createPiInstance(
      {
        topicId: 'top_1',
        member: makeMember(),
        emit: (e) => {
          events.push(e);
          if (e.type === 'ask') askSeen = true;
        },
        log: () => {},
      },
      { sessionsDir: dir, streamFn, connectServer, maxSteps: 2 },
    );

    await inst.start({
      opening: true,
      cwd: dir,
      mcpServers: [{ name: 'ext', external: true, url: 'http://127.0.0.1:9/mcp' }],
      key: { protocol: 'openai', apiKey: 'sk-test' },
      options: { model: 'gpt-4o-mini' },
    });

    inst.send({ turnId: 't_cancel', text: 'wait on ask' });
    await new Promise<void>((resolve, reject) => {
      const start = Date.now();
      const poll = () => {
        if (askSeen) resolve();
        else if (Date.now() - start > 3000) reject(new Error('ask never emitted'));
        else setTimeout(poll, 10);
      };
      poll();
    });

    await inst.interrupt();
    const ended = await waitForTurnEnd(events, 't_cancel');
    assert.equal(ended.outcome, 'canceled');
    await inst.stop({ force: false });

    // Also verify maxSteps guard terminates runaway tool loops.
    const loopEvents: InstanceEvent[] = [];
    let streamCalls = 0;
    const loopInst = createPiInstance(
      { topicId: 'top_1', member: makeMember(), emit: (e) => loopEvents.push(e), log: () => {} },
      {
        sessionsDir: dir,
        maxSteps: 2,
        streamFn: (model) => {
          streamCalls += 1;
          return emitAssistantStream({
            role: 'assistant',
            api: model.api,
            provider: model.provider,
            model: model.id,
            stopReason: 'toolUse',
            timestamp: Date.now(),
            usage: makeUsage(),
            content: [{ type: 'toolCall', id: `tc_${streamCalls}`, name: 'noop', arguments: {} }],
          });
        },
        connectServer: async (): Promise<McpClientHandle> => ({
          listTools: async () => [{ name: 'noop', description: 'noop', inputSchema: { type: 'object', properties: {} } }],
          callTool: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
          close: async () => {},
        }),
      },
    );
    await loopInst.start({
      opening: true,
      cwd: dir,
      mcpServers: [{ name: 'hostlet', url: 'http://127.0.0.1:9/mcp' }],
      key: { protocol: 'openai', apiKey: 'sk-test' },
      options: { model: 'gpt-4o-mini' },
    });
    loopInst.send({ turnId: 't_limit', text: 'loop forever' });
    const limited = await waitForTurnEnd(loopEvents, 't_limit');
    assert.equal(limited.outcome, 'failed');
    assert.match(limited.error ?? '', /最大步数上限/);
    assert.equal(streamCalls, 2);
    await loopInst.stop({ force: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PiInstance classifies provider HTTP errors via onResponse and never falls back to process.env keys', async () => {
  const dir = makeTempDir();
  const prevEnv = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'sk-from-env-must-not-be-used';
  try {
    const adapter = createPiAdapter({ sessionsDir: dir });
    const instMissingKey = adapter.open({ topicId: 'top_1', member: makeMember(), emit: () => {}, log: () => {} });
    await assert.rejects(
      () => instMissingKey.start({ opening: true, cwd: dir, mcpServers: [], options: { model: 'gpt-4o-mini' } }),
      /绑定 API 密钥/,
    );

    const events: InstanceEvent[] = [];
    const secret = 'sk-leak-check-999';
    const streamFn: StreamFn = (model, _ctx, opts) => {
      opts?.onResponse?.({ status: 429, headers: { 'retry-after': '30' } }, model);
      return emitAssistantStream({
        role: 'assistant',
        api: model.api,
        provider: model.provider,
        model: model.id,
        stopReason: 'error',
        errorMessage: `Rate limited for key ${secret}`,
        timestamp: Date.now(),
        usage: makeUsage({ input: 0, output: 0 }),
        content: [],
      });
    };

    const inst = createPiInstance(
      { topicId: 'top_1', member: makeMember(), emit: (e) => events.push(e), log: () => {} },
      { sessionsDir: dir, streamFn },
    );
    await inst.start({
      opening: true,
      cwd: dir,
      mcpServers: [],
      key: { protocol: 'openai', apiKey: secret },
      options: { model: 'gpt-4o-mini' },
    });
    inst.send({ turnId: 't_err', text: 'hi' });
    const ended = await waitForTurnEnd(events, 't_err');
    assert.equal(ended.outcome, 'failed');
    assert.equal(ended.failure, 'provider');
    assert.ok(typeof ended.retryAt === 'number' && ended.retryAt > Date.now());
    assert.ok(!ended.error?.includes(secret));
    assert.ok(ended.error?.includes('[已隐藏]'));
    await inst.stop({ force: false });
  } finally {
    if (prevEnv === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pruneOverflowMessages drops oldest complete tool pairs and inserts explicit notice', () => {
  const big = 'x'.repeat(20_000);
  const messages = [
    { role: 'user', content: big, timestamp: 1 },
    {
      role: 'assistant',
      api: 'openai-completions',
      provider: 'openai',
      model: 'm',
      stopReason: 'toolUse',
      timestamp: 2,
      usage: makeUsage(),
      content: [{ type: 'toolCall', id: 'c1', name: 't', arguments: {} }],
    },
    { role: 'toolResult', toolCallId: 'c1', toolName: 't', content: [{ type: 'text', text: big }], isError: false, timestamp: 3 },
    { role: 'user', content: 'latest question', timestamp: 4 },
  ] as unknown as Parameters<typeof pruneOverflowMessages>[0];

  const pruned = pruneOverflowMessages(messages, 6000);
  assert.ok(pruned.length < messages.length);
  const notice = JSON.stringify(pruned[0]);
  assert.ok(notice.includes('上下文兜底裁剪说明'));
  // Ensure no orphan toolResult remains without its assistant toolCall.
  for (let i = 0; i < pruned.length; i++) {
    const role = (pruned[i] as { role?: string }).role;
    if (role === 'toolResult') {
      assert.equal((pruned[i - 1] as { role?: string })?.role, 'assistant');
    }
  }
});

test('connectMcpToolbox speaks real Streamable HTTP MCP and truncates oversized outputs', async () => {
  const hugePayload = 'A'.repeat(130 * 1024);
  const server = createServer((req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: number; method: string };
      let result: unknown = {};
      if (body.method === 'initialize') {
        result = {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'mock-mcp', version: '1.0.0' },
        };
      } else if (body.method === 'notifications/initialized') {
        res.writeHead(202).end();
        return;
      } else if (body.method === 'tools/list') {
        result = {
          tools: [{ name: 'big_tool', description: 'returns huge text', inputSchema: { type: 'object', properties: {} } }],
        };
      } else if (body.method === 'tools/call') {
        result = { content: [{ type: 'text', text: hugePayload }] };
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const url = `http://127.0.0.1:${addr.port}/mcp`;

  try {
    const toolbox = await connectMcpToolbox({
      servers: [{ name: 'hostlet', url }],
      cwd: tmpdir(),
    });
    assert.equal(toolbox.tools.length, 1);
    const tool = toolbox.tools[0]!;
    assert.equal(tool.name, 'big_tool');
    const res = await tool.execute('call_1', {});
    const text = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
    assert.ok(Buffer.byteLength(text, 'utf8') <= 105 * 1024);
    await toolbox.close();
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
