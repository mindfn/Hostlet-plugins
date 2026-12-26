import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const argv = process.argv.slice(2);
if (argv[0] !== '--profile' || argv[1] !== 'acp') {
  throw new Error(`Expected --profile acp, got: ${argv.join(' ')}`);
}

const patches = [];
for (let i = 2; i < argv.length; i += 1) {
  if (argv[i] === '--patch' && argv[i + 1]) {
    patches.push({ path: argv[i + 1], raw: readFileSync(argv[i + 1], 'utf8') });
    i += 1;
  } else {
    throw new Error(`Unexpected arg: ${argv[i]}`);
  }
}

function resolveRoute() {
  let provider = 'deepseek-official';
  let model = 'deepseek-v4-flash';
  let parsed = null;
  for (const p of patches) {
    const t = p.raw.trim();
    if (t.startsWith('[')) {
      const list = JSON.parse(t);
      parsed = list;
      for (const entry of list) {
        if (entry.id === 'acp' && entry.config) {
          if (entry.config.provider) provider = entry.config.provider;
          if (entry.config.model) model = entry.config.model;
        }
      }
    } else {
      const pm = /provider:\s*(\S+)/.exec(t);
      const mm = /model:\s*(\S+)/.exec(t);
      if (pm) provider = pm[1];
      if (mm) model = mm[1];
    }
  }
  return { provider, model, parsed };
}

const route = resolveRoute();
const modelValue = JSON.stringify([route.provider, route.model]);
const state = '.fixture-dsh-session';
const options = {
  configOptions: [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: modelValue,
      options: [{ group: route.provider, name: route.provider, options: [{ value: modelValue, name: route.model }] }],
    },
  ],
};
const output = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
let resumed = false;

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  const reply = (result) => output({ id, result });
  const fail = (code, message) => output({ id, error: { code, message } });

  if (method === 'initialize') {
    reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } });
  } else if (method === 'session/new') {
    const sessionId = randomUUID();
    writeFileSync(state, sessionId);
    reply({ sessionId, ...options });
  } else if (method === 'session/resume') {
    if (!existsSync(state) || readFileSync(state, 'utf8') !== params.sessionId) {
      fail(-32602, `Invalid params: session is not resumable: ${params.sessionId}`);
    } else {
      resumed = true;
      reply(options);
    }
  } else if (method === 'session/set_config_option') {
    reply(options);
  } else if (method === 'session/prompt') {
    const text = params.prompt[0].text;
    if (text.includes('fixture-missing-key')) {
      fail(-32603, 'Internal error: turn failed: llm-deepseek: no API key for provider route "deepseek-official"; export DEEPSEEK_API_KEY');
      continue;
    }
    if (text.includes('fixture-missing-account')) {
      fail(-32603, 'Internal error: turn failed: Sign in to DeepSeek to use the account provider. The request destination must allow account authentication.');
      continue;
    }
    if (text.includes('fixture-missing-piai-key')) {
      fail(-32603, 'Internal error: turn failed: llm-pi-ai: no credential for provider route "hostlet"; its profile resolves HOSTLET_DSH_API_KEY');
      continue;
    }
    if (text.includes('fixture-provider-error')) {
      fail(-32603, 'Internal error: turn failed: fixture HTTP 402');
      continue;
    }
    if (text.includes('fixture-inspect')) {
      const info = {
        provider: route.provider,
        model: route.model,
        patchCount: patches.length,
        patchPaths: patches.map((p) => p.path),
        patchRaw: patches.map((p) => p.raw),
        dshHome: process.env.DSH_HOME ?? null,
        hasHostletKey: Boolean(process.env.HOSTLET_DSH_API_KEY),
        hostletKey: process.env.HOSTLET_DSH_API_KEY ?? null,
        hasDeepSeekApiKey: 'DEEPSEEK_API_KEY' in process.env,
      };
      const update = (update) => output({ method: 'session/update', params: { sessionId: params.sessionId, update } });
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(info) } });
      reply({ stopReason: 'end_turn' });
      continue;
    }
    const update = (update) => output({ method: 'session/update', params: { sessionId: params.sessionId, update } });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Checking the fixture.' } });
    // As dsh reports every call: the tool's name only in `title`, always of kind `other`, and no title on the result.
    update({ sessionUpdate: 'tool_call', toolCallId: 'fixture-call', title: 'mcp__fixture__add', kind: 'other', status: 'in_progress', rawInput: { a: 2, b: 3 } });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'fixture-call', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '5' } }] });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: resumed ? 'Remembered' : 'Started' } });
    update({ sessionUpdate: 'usage_update', used: 100, size: 1000 });
    reply({ stopReason: 'end_turn' });
  } else {
    fail(-32601, `Method not found: ${method}`);
  }
}
