import { createInterface } from 'node:readline';
import modelLimits from './model-limit.json' with { type: 'json' };

const sessionId = 'fixture-session';
const held = [];
let limited = false;
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const reply = (id, result) => send({ id, result });
const update = (sessionUpdate, fields) => send({ method: 'session/update', params: { sessionId, update: { sessionUpdate, ...fields } } });
const text = delta => update('agent_message_chunk', { content: { type: 'text', text: delta } });
const config = currentValue => ({ configOptions: [{ id: 'model', type: 'select', category: 'model', currentValue }] });

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') reply(id, { protocolVersion: 1, agentCapabilities: {} });
  if (method === 'session/new' || method === 'session/load') reply(id, { sessionId, ...config('original') });
  if (method === 'session/set_config_option') {
    if (params.value === 'rejected') send({ id, error: { code: -32602, message: 'Fixture model unavailable' } });
    else if (params.value === 'empty-ack') reply(id, {});
    else reply(id, config(params.value === 'retained' ? 'original' : params.value));
  }
  if (method !== 'session/prompt') continue;
  const body = params.prompt[0].text.split(/\n\n\[(?:旁观背景|Background)/)[0];
  const command = body.match(/!(?:draft|further|refuse|echo|finish|quiet|plain|model-limit|provider-down|limit-no-time)\b/g)?.at(-1);
  const sample = modelLimits[0].error;
  if (command === '!provider-down') {
    send({ id, error: { ...sample, message: 'Upstream service unavailable.' } });
    continue;
  }
  if (command === '!limit-no-time') {
    send({ id, error: { ...sample, message: 'You have reached the rate limit for this model.' } });
    continue;
  }
  if (command === '!model-limit' && !limited) {
    limited = true;
    send({ id, error: sample });
    continue;
  }
  if (command === '!draft' || command === '!further') {
    held.push(id);
    text(held.length === 1 ? '草稿 [link](/part%' : 'Another unfinished sentence');
    update('usage_update', { used: held.length, size: 100 });
    continue;
  }
  if (command === '!refuse') {
    send({ id, error: { code: -32602, message: 'Append refused' } });
    text('20one)');
  } else {
    if (command === '!echo') update('user_message_chunk', { content: { type: 'text', text: 'echoed append' } });
    if (!held.length) {
      text('Checking the result.');
      update('agent_thought_chunk', { content: { type: 'text', text: 'A later thought.' } });
      update('tool_call', { toolCallId: 'lookup', title: 'Lookup', status: 'in_progress' });
      update('tool_call_update', { toolCallId: 'lookup', status: 'completed' });
    }
    for (const delta of command === '!quiet' ? ['NO_', 'REPLY'] : ['An English answer.\n\n', '第二段 [link](/part', '%20one).']) text(delta);
    held.push(id);
  }
  for (const request of held.splice(0)) reply(request, { stopReason: 'end_turn' });
}
