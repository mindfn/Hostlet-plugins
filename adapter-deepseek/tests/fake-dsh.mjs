import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

if (process.argv.slice(2).join(' ') !== '--profile acp') throw new Error('Expected the ACP profile');

const state = '.fixture-dsh-session';
const options = { configOptions: [] };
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
  } else if (method === 'session/prompt') {
    const text = params.prompt[0].text;
    if (text.includes('fixture-missing-key')) {
      fail(-32603, 'Internal error: turn failed: llm-deepseek: no API key for provider route "deepseek-official"; export DEEPSEEK_API_KEY');
      continue;
    }
    if (text.includes('fixture-provider-error')) {
      fail(-32603, 'Internal error: turn failed: fixture HTTP 402');
      continue;
    }
    const update = (update) => output({ method: 'session/update', params: { sessionId: params.sessionId, update } });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Checking the fixture.' } });
    update({ sessionUpdate: 'tool_call', toolCallId: 'fixture-call', title: 'mcp__fixture__add', rawInput: { a: 2, b: 3 } });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'fixture-call', status: 'completed' });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: resumed ? 'Remembered' : 'Started' } });
    update({ sessionUpdate: 'usage_update', used: 100, size: 1000 });
    reply({ stopReason: 'end_turn' });
  } else {
    fail(-32601, `Method not found: ${method}`);
  }
}
