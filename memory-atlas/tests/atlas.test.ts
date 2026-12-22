import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createPartsList, Phase, type Ctx, type McpServer, type Member, type MemorySearchResult } from 'hostlet/sdk';
import { citedIds } from '../src/knowledge.ts';
import { Ledger, revise } from '../src/ledger.ts';
import type { Revision } from '../src/ledger.ts';

const repo = fileURLToPath(new URL('../', import.meta.url));
const hostRepo = realpathSync(process.env.HOSTLET_REPO || join(repo, '..', '..', 'hostlet'));
type Host = { runtime: Ctx['runtime']; url: string; problems: string[]; stop(): Promise<void> };
const memoryOf = (host: Host) => host.runtime.implementations('memory')[0]!.value;

async function sessionMcpServers(runtime: Ctx['runtime'], topicId: string, member: Member): Promise<McpServer[]> {
  const topic = runtime.get('topics').get(topicId)!;
  const mcpServers: McpServer[] = [];
  await runtime.runPipeline(Phase.SESSION_MCP, {
    topicId, topic, member, lang: runtime.has('i18n') ? runtime.get('i18n').lang() : 'zh',
    systemPrompt: createPartsList(),
    get mcpServers() { return mcpServers; },
    addMcpServers(servers) { mcpServers.push(...servers); },
    extraFingerprints: { prompt: [], tools: [], model: [], options: [] },
    addFingerprint() {},
  });
  return mcpServers;
}

const api = '/api/memory-atlas';
const request = async (host: Host, path: string, method = 'GET', body?: object) =>
  fetch(host.url + path, { method, headers: { origin: host.url, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
async function read<T = any>(host: Host, path: string, method = 'GET', body?: object): Promise<T> {
  const res = await request(host, path, method, body);
  const payload = await res.text();
  assert.equal(res.status, 200, method + ' ' + path + '\n' + payload);
  return JSON.parse(payload) as T;
}
async function installPlugin(host: Host, replace = false) {
  const installed = await read(host, '/api/plugins/install', 'POST', { source: { kind: 'local-directory', path: repo }, ...(replace ? { replace: true } : {}) });
  assert.equal(installed.name, 'memory-atlas');
  return installed;
}
const query = (opts: Record<string, string>) => '?' + new URLSearchParams(opts);
async function switchPlugin(host: Host, name: string, action: 'enable' | 'disable' = 'enable') {
  const first = await request(host, `/api/plugins/${name}/switch`, 'POST', { action });
  if (first.status === 200) return first.json();
  assert.equal(first.status, 409, `switch ${name} ${action}: ${first.status}`);
  const preview = await first.json() as { plan: string };
  assert.ok(preview.plan);
  return read(host, `/api/plugins/${name}/switch`, 'POST', { action, confirm: true, plan: preview.plan });
}
async function waitReady(host: Host, expectedEngine: string) {
  for (let i = 0; i < 80; i++) {
    const status = await memoryOf(host).status();
    if (status.engineId === expectedEngine && status.sync.state === 'ready') return status;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return memoryOf(host).status();
}
const select = async (host: Host, id: string) => {
  const plugin = id === 'atlas' ? 'memory-atlas' : id;
  await switchPlugin(host, plugin, 'enable');
  await waitReady(host, id);
};
const search = (host: Host, q: string, opts: Record<string, string> = {}) =>
  read<MemorySearchResult>(host, '/api/memory/search' + query({ q, ...opts }));

const pdlEntry = (fragments: any, name: string) =>
  Array.isArray(fragments) ? fragments.find((entry: { plugin?: string }) => entry.plugin === name) : fragments[name];

async function assertCapabilities(host: Host, active: boolean) {
  const { groups, ops } = host.runtime.get('entry').ops();
  assert.equal(groups.some(({ name }) => name === 'memory_atlas'), active);
  const atlasOps = ops.filter(({ name }) => name.startsWith('memory_atlas.'));
  assert.equal(atlasOps.length, active ? 19 : 0);
  assert.equal(atlasOps.some(op => op.name === 'memory_atlas.consumption' && op.agent === true), active);
  assert.deepEqual(atlasOps.filter(({ agent, tool }) => agent === true && tool).map(({ tool }) => tool?.name).sort(),
    active ? ['atlas_entity', 'atlas_event', 'atlas_profile'] : []);
  const fragments = await read(host, '/api/console/pdl');
  assert.equal(Boolean(pdlEntry(fragments, 'memory-atlas')), active);
  assert.equal(Boolean(pdlEntry(fragments, 'fts-tree')), !active);
  const skill = await request(host, '/api/skills/memory-atlas');
  assert.equal(skill.status, active ? 200 : 404);
  if (active) assert.match((await skill.json() as { text: string }).text, /baseVersion/);
}

async function hostAt(home: string, compiled = false): Promise<Host> {
  process.env.HOSTLET_PORT = '0';
  process.env.HOSTLET_HOST = '127.0.0.1';
  process.env.HOSTLET_LOG = 'silent';
  const { startHost } = await import(pathToFileURL(join(hostRepo, compiled ? 'dist/main.js' : 'src/main.ts')).href);
  const host: Host = await startHost(['--home', home]);
  assert.deepEqual(host.problems, []);
  host.runtime.get('a2a').hold(true);
  return host;
}

test('facts keep their latest versions and history across compaction', () => {
  const home = mkdtempSync(join(tmpdir(), 'atlas-ledger-'));
  try {
    const ledger = new Ledger<Revision & { text: string }>(home, 'events', 350);
    let current: Revision | undefined;
    for (let version = 1; version <= 7; version++) {
      current = revise(current, 'atlas_event_one', version === 7 ? 'retired' : 'active');
      ledger.append({ ...current, text: 'version ' + version + 'x'.repeat(90) });
    }
    assert.ok(readdirSync(home).some((name) => /^events\.archive-.+\.jsonl$/.test(name)));
    assert.equal(readFileSync(join(home, 'events.jsonl'), 'utf8').trim().split('\n').length, 1);
    const reopened = new Ledger<Revision>(home, 'events');
    assert.equal(reopened.latest.get('atlas_event_one')?.state, 'retired');
    assert.deepEqual(reopened.history('atlas_event_one').map(({ version }) => version), [1, 2, 3, 4, 5, 6, 7]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('external Atlas scopes its capabilities to activation and anchors recall to original evidence after switching back', async () => {
  const home = mkdtempSync(join(tmpdir(), 'atlas-host-'));
  const host = await hostAt(home);
  try {
    const runtime = host.runtime;
    assert.equal((await memoryOf(host).status()).engineId, 'fts-tree');
    assert.equal((await request(host, api + '/overview')).status, 404);
    await installPlugin(host);
    assert.equal((await memoryOf(host).status()).engineId, 'fts-tree');
    await assertCapabilities(host, false);
    assert.equal((await request(host, api + '/overview')).status, 404);

    const topics = runtime.get('topics'), messages = runtime.get('messages');
    const origin = topics.create({ title: 'Logistics' });
    const referred = topics.create({ title: 'Operational notes' });
    const topic = topics.create({ title: 'Vega rollout', parentId: origin.id, tags: ['retrieval'], refs: [{ topicId: referred.id }] });
    const publish = (content: string, more?: { topicId?: string; thread?: string; replyTo?: string }) =>
      messages.publish({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, content, ...more });
    const reference = publish('Initial plan', { topicId: referred.id });
    const evidence = publish('Vega uses the mirror. The formal decision is documented here.');
    const eventSource = publish('Vega rollout chosen after a vega_probe run. #chat-' + referred.id + '/' + reference.id,
      { thread: evidence.id, replyTo: evidence.id });
    const dropped = publish('removedcorpusmarker');
    const person = runtime.get('members').save({ name: 'Mira', handle: 'mira', adapter: 'echo' });
    const servers = async () => sessionMcpServers(runtime, topic.id, person);
    assert.ok((await servers()).some(({ name }) => name === 'hostlet'));
    assert.ok(!(await servers()).some(({ name }) => name === 'memory-atlas'));
    const file = join(topic.dir, 'artifacts', 'handbook.md');
    writeFileSync(file, '# Intro\nOther context\n\n## Rollback\nUse `vega_probe` to check Vega.\n');
    const stamp = runtime.get('notes').add({ topicId: topic.id, who: 'Tester', text: 'notebefore' });

    await select(host, 'atlas');
    await assertCapabilities(host, true);
    const page = await request(host, '/memory-ui/atlas/');
    assert.equal(page.status, 200);
    assert.match(await page.text(), /location\.replace\('\/\?memory-atlas=.*#memory/);
    const status = await memoryOf(host).status();
    assert.equal(status.plugin, 'memory-atlas');
    assert.equal(status.engineId, 'atlas');
    assert.deepEqual(status.modes.map(({ id }) => id), ['atlas', 'entity', 'timeline', 'lexical']);
    const pdlIndex = pdlEntry(await read(host, '/api/console/pdl'), 'memory-atlas');
    assert.equal(pdlIndex.topicViews[0].id, 'memory');
    assert.equal(pdlIndex.inserts, undefined);
    const pdl = await read(host, '/api/console/pdl/memory-atlas');
    assert.equal(pdl.views['page.memory'].vm, 'plugin:memory-atlas/view');
    assert.equal(pdl.views['page.memory'].route, 'memory');
    assert.equal(pdl.views['ws.memory'].vm, 'plugin:memory-atlas/view');
    assert.equal(pdl.components.js, undefined);
    assert.ok(pdl.views['atlas.graph'].blocks.some((block: { left?: { use?: string }[] }) =>
      block.left?.some(({ use }) => use === 'graph')));
    const scoped = await search(host, 'rollback', { mode: 'lexical', kinds: 'file' });
    assert.equal(scoped.hits[0]?.where.label, 'artifacts/handbook.md §Rollback L4–L5');
    assert.equal((await search(host, 'artifacts/handbook.md')).by, 'exact');

    const people = await read(host, api + '/entities?type=person&query=Mira');
    assert.equal(people.items[0].name, 'Mira');
    const factsRevision = async () => (await read(host, '/api/memory')).engine.factsRevision;
    const beforeRegistration = await factsRevision();
    const original = (await read(host, api + '/entities', 'POST', { name: 'Vega', type: 'tool', aliases: ['VegaRelay'] })).record;
    const target = (await read(host, api + '/entities', 'POST', { name: 'Relay engine', type: 'tool', aliases: ['HubEngine'] })).record;
    const src = { topicId: topic.id, messageId: evidence.id };
    const profile = (await read(host, api + '/profiles', 'POST', { dimension: 'principle', subject: 'Mira', text: 'Prefer the stable relay', source: src })).record;
    assert.equal(profile.version, 1);
    assert.equal(await factsRevision(), beforeRegistration + 3);
    const invalid = await request(host, api + '/profiles', 'POST', { dimension: 'fact', subject: 'Mira', text: 'Unbound', source: { topicId: referred.id, messageId: evidence.id } });
    assert.equal(invalid.status, 400);
    const fresh = await read(host, api + '/profiles/' + profile.id, 'PATCH', { baseVersion: 1, text: 'Prefer the stable relay with reversible releases' });
    assert.equal(fresh.record.version, 2);
    const conflict = await read(host, api + '/profiles/' + profile.id, 'PATCH', { baseVersion: 1, text: 'stale value' });
    assert.deepEqual(conflict, { conflict: true, record: fresh.record });
    assert.equal(await factsRevision(), beforeRegistration + 4);

    const at = Date.parse('2026-11-18T12:00:00Z');
    const record = (await read(host, api + '/events', 'POST', { kind: 'decision', who: 'Mira', title: 'Use the stable relay',
      summary: 'Vega rollout follows the stable relay', entities: ['VegaRelay'], at, source: { topicId: topic.id, messageId: eventSource.id } })).record;
    assert.equal((await read(host, api + '/events' + query({ since: '2026-11-18', until: '2026-11-18', who: 'Mira', entity: 'Vega', kind: 'decision', topicId: topic.id }))).items[0].id, record.id);
    assert.equal((await read(host, api + '/events?until=2026-11-17')).total, 0);
    assert.equal((await read(host, api + '/events?kind=milestone')).total, 0);
    const beforeMerge = await read(host, api + '/entities' + query({ id: original.id }));
    assert.ok(beforeMerge.mentions.some((p: { docId: string }) => p.docId === evidence.id));
    await read(host, api + '/entities/merge', 'POST', { id: original.id, targetId: target.id });
    const merged = await read(host, api + '/entities' + query({ id: original.id, history: 'true' }));
    assert.equal(merged.state, 'retired');
    assert.equal(merged.mergedInto, target.id);
    assert.deepEqual(merged.history.map((p: { version: number }) => p.version), [1, 2]);
    const targetEntity = await read(host, api + '/entities' + query({ id: target.id }));
    assert.ok(targetEntity.aliases.includes('VegaRelay'));
    assert.ok(targetEntity.mentions.some((p: { docId: string }) => p.docId === evidence.id));
    const filteredTimeline = await read(host, api + '/events?kind=milestone&includeFilters=true');
    assert.equal(filteredTimeline.total, 0);
    assert.deepEqual(filteredTimeline.filters.topicIds, [topic.id]);
    assert.ok(filteredTimeline.filters.entities.some((choice: { id: string; label: string; sub: string }) =>
      choice.id === target.id && choice.label === target.name && choice.sub.includes('VegaRelay')));

    const aliases = await search(host, 'VegaRelay', { mode: 'entity' });
    assert.equal(aliases.hits[0]?.id, eventSource.id);
    assert.match(aliases.hits[0]!.text, /认知事件.*Use the stable relay/);
    assert.equal((await search(host, 'VegaRelay', { mode: 'lexical' })).total, 0);
    const recall = await search(host, 'Mira');
    assert.ok(recall.hits.some(({ text }) => /人物画像.*Prefer the stable relay/s.test(text)));
    assert.ok(recall.hits.some(({ text }) => /认知事件.*Vega rollout/s.test(text)));
    assert.equal((await memoryOf(host).get(evidence.id))?.text, evidence.content);
    assert.equal((await search(host, record.id)).hits[0]?.id, eventSource.id);
    assert.ok((await search(host, '*', { mode: 'timeline', limit: '20' })).hits.some((hit) => hit.text.includes('认知事件')));
    const stats = await read(host, api + '/overview');
    assert.equal(stats.profiles, 1);
    assert.equal(stats.events, 1);
    assert.equal(stats.missingSources.length, 0);
    assert.ok(stats.documents > 6 && stats.passages >= stats.documents);
    for (const n of Object.values(stats.edges.byKind) as number[]) assert.ok(n > 0, JSON.stringify(stats.edges));
    const graph = await read(host, api + '/graph' + query({ focus: 'VegaRelay', depth: '2', limit: '30' }));
    assert.equal(graph.focus, target.id);
    assert.ok(graph.nodes.some((n: { id: string }) => n.id === record.id));
    assert.ok(graph.edges.some((e: { kind: string }) => e.kind === 'about'));

    const mcp = await servers();
    const rpcRequest = (name: string, method: string, params: object) => {
      const server = mcp.find((entry) => entry.name === name)!;
      return fetch(server.url!, { method: 'POST', headers: { ...server.headers, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    };
    const rpc = async (name: string, method: string, params: object) => {
      const res = await rpcRequest(name, method, params);
      assert.equal(res.status, 200, await res.clone().text());
      return (await res.json() as { result: any }).result;
    };
    const tool = (name: string, args: object) => rpc('memory-atlas', 'tools/call', { name, arguments: args });
    assert.deepEqual((await rpc('memory-atlas', 'tools/list', {})).tools.map(({ name }: { name: string }) => name).sort(), ['atlas_entity', 'atlas_event', 'atlas_profile']);
    assert.match((await tool('atlas_entity', { action: 'get', name: 'VegaRelay' })).content[0].text, /Relay engine/);
    assert.match((await tool('atlas_profile', { action: 'list', subject: 'Mira' })).content[0].text, /reversible releases/);
    assert.match((await tool('atlas_event', { action: 'list', entity: 'VegaRelay' })).content[0].text, /Use the stable relay/);
    assert.equal((await tool('atlas_event', { action: 'add', kind: 'unknown' })).isError, true);
    assert.equal((await tool('atlas_profile', { action: 'add', subject: 'Mira', dimension: 'taste', text: 'Needs a citation' })).isError, true);
    const answer = await rpc('hostlet', 'tools/call', { name: 'memory_search', arguments: { query: 'Mira' } });
    assert.match(answer.content[0].text, /人物画像/);
    assert.match(answer.content[0].text, /认知事件/);

    const facts = () => ['entities', 'profiles', 'events'].map((name) =>
      readFileSync(join(home, 'data', 'memory-atlas', name + '.jsonl'), 'utf8'));
    const stored = facts();
    await select(host, 'fts-tree');
    await assertCapabilities(host, false);
    assert.ok(!(await servers()).some(({ name }) => name === 'memory-atlas'));
    assert.equal((await request(host, api + '/overview')).status, 404);
    assert.equal((await request(host, api + '/profiles/' + profile.id, 'PATCH', { baseVersion: 2, text: 'stale browser' })).status, 404);
    assert.equal((await rpcRequest('memory-atlas', 'tools/call', {
      name: 'atlas_event', arguments: { action: 'retire', id: record.id, baseVersion: 1 },
    })).status, 404);
    assert.deepEqual(facts(), stored);
    await read(host, '/api/plugins/console/switch', 'POST', { action: 'disable' });
    await read(host, '/api/plugins/console/switch', 'POST', { action: 'enable' });
    await assertCapabilities(host, false);
    messages.revise(evidence.id, { content: 'Vega uses a reversible path updatedcorpusmarker', parts: [] });
    messages.remove(dropped.id, 'owner');
    writeFileSync(file, '# Intro\n## Changed\nupdatedcorpusmarker vega_probe\n');
    runtime.get('notes').update(stamp.id, { text: 'updatedcorpusmarker' });
    await select(host, 'atlas');
    await assertCapabilities(host, true);
    assert.ok((await servers()).some(({ name }) => name === 'memory-atlas'));
    assert.equal((await read(host, api + '/events?id=' + record.id)).items[0].title, 'Use the stable relay');
    assert.equal((await read(host, api + '/entities' + query({ id: original.id }))).mergedInto, target.id);
    assert.deepEqual(facts(), stored);
    assert.equal((await search(host, 'removedcorpusmarker', { mode: 'lexical' })).total, 0);
    const after = await search(host, 'updatedcorpusmarker', { mode: 'lexical' });
    assert.deepEqual(new Set(after.hits.map(({ kind }) => kind)), new Set(['file', 'message', 'note']));
    await memoryOf(host).rebuild();
    const rebuilt = await search(host, 'updatedcorpusmarker', { mode: 'lexical' });
    const withoutScore = (res: typeof after) => ({
      ...res,
      hits: res.hits.map(({ score: _score, ...rest }) => rest),
    });
    assert.deepEqual(withoutScore(rebuilt), withoutScore(after));
    for (let i = 0; i < after.hits.length; i++) {
      assert.ok(Math.abs((rebuilt.hits[i]!.score ?? 0) - (after.hits[i]!.score ?? 0)) < 1e-4);
    }
    assert.equal((await read(host, api + '/profiles?id=' + profile.id)).items[0].version, 2);
    assert.equal(existsSync(join(home, 'plugins', 'memory', 'atlas-store')), false);
    const db = new DatabaseSync(join(home, 'data', 'memory-atlas', 'index', 'index.db'), { readOnly: true });
    assert.equal(db.prepare("SELECT count(*) AS n FROM items WHERE family <> 'corpus'").get()?.n, 2);
    db.close();
    assert.ok(readFileSync(join(home, 'data', 'memory-atlas', 'profiles.jsonl'), 'utf8').includes('reversible releases'));
    await read(host, '/api/plugins/memory-atlas/update', 'POST');
    await waitReady(host, 'atlas');
    await search(host, 'Mira');
    assert.equal((await read(host, api + '/profiles?id=' + profile.id)).items[0].version, 2);
    const visitor = (await read(host, api + '/profiles', 'POST', { subject: 'Juno', dimension: 'habit', text: 'Uses mirrors', source: src })).record;
    await read(host, api + '/profiles/' + visitor.id, 'PATCH', { baseVersion: 1, subject: 'Juno', text: 'Checks mirrors' });
    const guest = (await read(host, api + '/events', 'POST', { who: 'Silas', kind: 'decision', title: 'Review first', summary: 'A guest decision', source: src })).record;
    await read(host, api + '/events/' + guest.id, 'PATCH', { baseVersion: 1, who: 'Silas', title: 'Review twice' });
    await memoryOf(host).rebuild();
    assert.equal((await read(host, api + '/profiles?subject=Juno')).items[0].subjectName, 'Juno');
    assert.equal((await read(host, api + '/events?who=Silas')).items[0].whoName, 'Silas');
    assert.ok((await search(host, 'Juno', { mode: 'entity' })).hits.some(({ text }) => text.includes('Checks mirrors')));
    const revision = pdlEntry(await read(host, '/api/console/pdl'), 'memory-atlas').revision;
    await read(host, '/api/plugins/console/switch', 'POST', { action: 'disable' });
    assert.equal((await request(host, '/api/console/pdl')).status, 404);
    assert.equal((await read(host, api + '/profiles?id=' + profile.id)).items[0].version, 2);
    await read(host, '/api/plugins/console/switch', 'POST', { action: 'enable' });
    await assertCapabilities(host, true);
    assert.notEqual(pdlEntry(await read(host, '/api/console/pdl'), 'memory-atlas').revision, revision);
    // A topic artifact can be the evidence of an event.
    const fromDoc = (await read(host, api + '/events', 'POST', { kind: 'decision', who: 'Mira', title: 'Keep the rollback probe',
      summary: 'The handbook keeps vega_probe for rollback', source: { topicId: topic.id, doc: 'artifacts/handbook.md' } })).record;
    assert.equal(fromDoc.source.doc, 'artifacts/handbook.md');
  } finally {
    await host.stop();
    rmSync(home, { recursive: true, force: true });
  }
});

test('explicit citations resolve to individual corpus records and are unique within a message', () => {
  const resource = 'res:topic/top_x/artifacts/a%20b.md';
  const source = encodeURIComponent(JSON.stringify({ resource }));
  assert.deepEqual(citedIds(`note_demo [link](#chat-top_x/msg_a) msg_a [file](#chat-top_x?source=${source})
    ${resource} \`note_demo\` [summary](res:topic/top_y/summary.md) #chat-top_z`),
    ['note_demo', 'msg_a', 'file:top_x:artifacts/a b.md', 'page:top_y:summary', 'topic:top_z']);
});

test('Atlas counts member reads and lets a member review one note revision at a time', async () => {
  const home = mkdtempSync(join(tmpdir(), 'atlas-usage-'));
  const host = await hostAt(home);
  try {
    const rt = host.runtime;
    const member = rt.get('members').save({ name: 'Mira', handle: 'mira', adapter: 'echo' });
    const other = rt.get('members').save({ name: 'Rhea', handle: 'rhea', adapter: 'echo' });
    const topic = rt.get('topics').create({ title: 'Field checks', summary: 'Current procedure' });
    const topicId = topic.id;
    const messages = rt.get('messages');
    const publish = (content: string, id = member.id) => messages.publish({ topicId, from: { kind: 'member', id }, content });
    const source = { topicId, messageId: publish('Observed wharfmarker in use').id };
    const notes = rt.get('notes');
    const note = notes.add({ topicId, source, who: 'Mira', tags: ['field'], text: 'wharfmarker requires a probe' });
    const id = note.id;
    publish('pre-install ' + id);
    await installPlugin(host);
    await select(host, 'atlas');
    const connect = async (who: typeof member) =>
      (await sessionMcpServers(rt, topicId, who)).find(s => s.name === 'hostlet')!;
    const primary = await connect(member);
    const secondary = await connect(other);
    const call = async (name: string, args: object, server = primary) => {
      const res = await fetch(server.url!, { method: 'POST', headers: { ...server.headers, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
      return (await res.json() as { result: any }).result;
    };
    const usage = (item = id) => read(host, api + '/consumption', 'POST', { id: item });
    const review = (args: object) => call('host_invoke', { name: 'memory_atlas.consumption', args: { id, ...args } });
    const promote = (baseVersion: number) => review({ action: 'promote', baseVersion, reason: 'Reproduced in field test' });
    await search(host, 'wharfmarker');
    await memoryOf(host).get(id);
    await call('memory_search', { topicId });
    await call('memory_get', { id: 'note_unknown' });
    publish('owner browsing ' + id, 'owner');
    messages.publish({ topicId, from: { kind: 'member', id: member.id }, visibility: [member.id], content: 'private ' + id });
    const aborted = messages.openReply({ topicId, memberId: member.id, turnId: 'turn_interrupted' });
    messages.closeReply(aborted.id, { content: 'unverified ' + id, parts: [], status: 'canceled' });
    assert.deepEqual((await usage()).counts, { search: 0, get: 0, cite: 0 });
    const result = await call('memory_search', { query: 'wharfmarker', kinds: ['message'], limit: 1 });
    assert.match(result.content[0].text, /Current procedure/);
    assert.deepEqual((await usage(source.messageId)).counts, { search: 1, get: 0, cite: 0 });
    assert.deepEqual((await usage('page:' + topicId + ':summary')).counts, { search: 0, get: 0, cite: 0 });
    await call('memory_search', { query: id });
    await call('memory_get', { id, history: true });
    assert.deepEqual((await usage()).counts, { search: 1, get: 1, cite: 0 });
    assert.equal((await promote(1)).isError, true);
    const example = publish('Reproduced ' + id + ' citing ' + id, other.id);
    const proposal = await usage();
    assert.deepEqual(proposal.counts, { search: 1, get: 1, cite: 1 });
    assert.equal(proposal.citedBy, example.id);
    assert.equal(proposal.promote, '经验');
    assert.equal(notes.get(id)!.version, 1);
    assert.equal((await review({ action: 'promote', baseVersion: 1 })).isError, true);
    const applied = await promote(1);
    assert.ok(!applied.isError, JSON.stringify(applied));
    const v2 = notes.get(id)!;
    assert.deepEqual(v2.tags, ['field', '经验']);
    assert.equal(v2.text, note.text);
    assert.deepEqual(v2.source, source);
    assert.ok(v2.reason!.includes(example.id) && v2.reason!.includes('mira'));
    assert.match((await promote(1)).content[0].text, /"conflict": true/);
    assert.equal((await usage()).promote, undefined);
    await call('memory_search', { query: id }, secondary);
    const rebuilding = memoryOf(host).rebuild();
    assert.ok(!(await call('memory_get', { id }, secondary)).isError);
    await rebuilding;
    assert.deepEqual((await usage()).counts, { search: 2, get: 2, cite: 1 });
    const db = new DatabaseSync(join(home, 'data', 'memory-atlas', 'index', 'consumption.db'), { readOnly: true });
    try {
      const rows = db.prepare('SELECT action,actor,source,version FROM consumption WHERE item=? ORDER BY rowid').all(id);
      assert.deepEqual(rows.map(r => [r.action, r.actor, r.source, r.version]), [
        ['search', member.id, null, null], ['get', member.id, null, null],
        ['cite', other.id, example.id, 1],
        ['search', other.id, null, null], ['get', other.id, null, null],
      ]);
    } finally { db.close(); }
    assert.equal((await promote(2)).isError, true);
    publish('Second check ' + id);
    assert.equal((await usage()).promote, '准则');
    await promote(2);
    assert.deepEqual(notes.get(id)!.tags, ['field', '准则']);
    assert.equal((await usage()).promote, undefined);
    await review({ action: 'demote', baseVersion: 3, reason: 'Counterexample on dry run' });
    assert.deepEqual(notes.get(id)!.tags, ['field', '经验']);
    assert.ok(notes.get(id)!.reason!.includes('Counterexample'));
    assert.deepEqual(notes.read(id, { history: true })!.history!.map(n => n.version), [1, 2, 3, 4]);
    notes.update(id, { state: 'retired' });
    assert.equal((await review({ action: 'demote', baseVersion: 5, reason: 'retired' })).isError, true);
    assert.equal(notes.get(id)!.version, 5);
    const changed = notes.add({ topicId, source, who: 'Mira', text: 'original advice' });
    publish('Validated ' + changed.id);
    notes.update(changed.id, { text: 'different advice' });
    const afterEdit = await usage(changed.id);
    assert.equal(afterEdit.counts.cite, 1);
    assert.equal(afterEdit.promote, undefined, 'an update queued before indexing must not inherit a citation');
    const valid = publish('Verified ' + changed.id);
    const obsolete = publish('Also verified ' + changed.id);
    messages.revise(obsolete.id, { content: 'Reference removed', parts: [] });
    assert.equal((await usage(changed.id)).citedBy, valid.id);
    messages.revise(valid.id, { content: 'No longer applicable', parts: [] });
    assert.equal((await usage(changed.id)).promote, undefined);
    const noSource = notes.add({ topicId, who: 'Mira', text: 'no provenance' });
    publish('Tested ' + noSource.id);
    assert.equal((await usage(noSource.id)).promote, undefined);
  } finally {
    await host.stop();
    rmSync(home, { recursive: true, force: true });
  }
});

test('the built host loads the same external TypeScript plugin and preserves durable facts after restart', async () => {
  const home = mkdtempSync(join(tmpdir(), 'atlas-package-'));
  const first = await hostAt(home, true);
  let record: { id: string };
  try {
    await installPlugin(first);
    await select(first, 'atlas');
    const made = await read(first, '/api/topics', 'POST', { title: 'Packaged host', summary: 'Confirmed the next release.' });
    record = (await read(first, api + '/events', 'POST', { kind: 'decision', title: 'Release', summary: 'Confirmed', source: { topicId: made.id, doc: 'summary.md' } })).record;
  } finally {
    await first.stop();
  }
  const reopened = await hostAt(home, true);
  try {
    assert.equal((await waitReady(reopened, 'atlas')).engineId, 'atlas');
    const hit = (await search(reopened, 'Release', { mode: 'timeline' })).hits[0]!;
    await assertCapabilities(reopened, true);
    assert.equal((await read(reopened, api + '/events')).items[0].id, record.id);
    assert.match(hit.text, /认知事件/);
    assert.match(hit.id, /^page:top_.*:summary$/);
    assert.match((await memoryOf(reopened).get(hit.id))!.text, /Confirmed the next release/);
  } finally {
    await reopened.stop();
    rmSync(home, { recursive: true, force: true });
  }
});

function mockResources(request: (method: string, path: string, body?: any) => Promise<any>) {
  type Spec = { key?: (item: any) => string; read?: () => Promise<any[]> };
  const resources = new Map<string, {
    owner: string; spec: Spec; items: any[]; ready: boolean;
    listeners: Set<(items: any[], change: any) => void>;
    holds: Array<string | (() => boolean)>;
  }>([
    ['memory', {
      owner: '', items: [], ready: false, listeners: new Set(), holds: [],
      spec: { key: () => 'status', read: () => request('GET', '/api/memory').then((value) => [value]) },
    }],
    ['notes', {
      owner: '', items: [], ready: false, listeners: new Set(), holds: [],
      spec: { read: () => request('GET', '/api/notes?scope=all') },
    }],
  ]);
  const keyOf = (spec: Spec, item: any) => spec.key ? spec.key(item) : item.id;
  const resource = (name: string, spec?: Spec) => {
    let entry = resources.get(name);
    if (entry) {
      if (spec && entry.owner !== 'memory-atlas') throw new Error('resource ' + name + ' is defined by ' + (entry.owner ? 'plugin ' + entry.owner : 'the console'));
      if (spec) entry.spec = spec;
    } else {
      if (!spec) throw new Error('unknown resource: ' + name);
      entry = { owner: 'memory-atlas', spec, items: [], ready: false, listeners: new Set(), holds: [] };
      resources.set(name, entry);
    }
    const notify = (change: any) => {
      for (const fn of entry!.listeners) fn(entry!.items, change);
    };
    return {
      name,
      ready: () => entry!.ready,
      list: () => entry!.items,
      get: (id: string) => entry!.items.find((item) => keyOf(entry!.spec, item) === id),
      hold: (inUse: string | (() => boolean)) => { entry!.holds.push(inUse); return () => {}; },
      on: (fn: (items: any[], change: any) => void) => {
        entry!.listeners.add(fn);
        if (entry!.ready || entry!.items.length) fn(entry!.items, { op: 'replace', items: entry!.items });
        return () => { entry!.listeners.delete(fn); };
      },
      async load() {
        if (entry!.ready) return;
        const list = entry!.spec.read ? await entry!.spec.read() : [];
        entry!.items = Array.isArray(list) ? list.slice() : [];
        entry!.ready = true;
        notify({ op: 'replace', items: entry!.items });
      },
    };
  };
  const emit = (name: string, change: { op: 'replace' | 'upsert' | 'remove'; items?: any[]; ids?: string[] }) => {
    const entry = resources.get(name);
    if (!entry) throw new Error('unknown resource: ' + name);
    if (change.op === 'replace') {
      entry.items = (change.items ?? []).slice();
      entry.ready = true;
    } else if (change.op === 'upsert') {
      const incoming = new Map((change.items ?? []).map((item) => [keyOf(entry.spec, item), item]));
      entry.items = entry.items.map((item) => {
        const k = keyOf(entry.spec, item);
        const next = incoming.get(k);
        if (next) incoming.delete(k);
        return next ?? item;
      });
      for (const item of incoming.values()) entry.items.push(item);
      entry.ready = true;
    } else if (change.op === 'remove') {
      const gone = new Set(change.ids ?? []);
      entry.items = entry.items.filter((item) => !gone.has(keyOf(entry.spec, item)));
    }
    for (const fn of entry.listeners) fn(entry.items, change);
  };
  return { resource, emit, resources };
}

test('the note editor opens immediately and a late usage result only updates its own dialog', async () => {
  const { default: panel } = await import(new URL('../console/view.mjs', import.meta.url).href);
  const note = { id: 'note_1', state: 'active', version: 1, tags: [], text: 'Original', updatedAt: 100 };
  const pending = Promise.withResolvers<object>();
  let current: any;
  const requestFn = async (_method: string, path: string) => path.startsWith('/api/notes') ? [note]
    : path.endsWith('/consumption') ? pending.promise : { sync: { state: 'ready' }, modes: [] };
  const { resource } = mockResources(requestFn);
  const view = panel({
    t: (key: string) => key, key: (name: string) => name, signal: new AbortController().signal, route: () => ({}), shown: () => true,
    dialog: (spec: object) => { current = spec; }, dialogState: () => current, render() {}, fail: (err: unknown) => { throw err; },
    syncDialog() { current.fields[1].value = 'Unsaved draft'; },
    resource,
    request: requestFn,
  });
  await view.update();
  await view.actions.tab({ v: 'notes' });
  const first = view.actions.note(note);
  assert.equal(current.title, 'noteEdit');
  const closed = current;
  const second = view.actions.note(note);
  assert.notEqual(current, closed);
  pending.resolve({ version: 1, counts: { search: 1, get: 1, cite: 1 }, promote: '经验' });
  await Promise.all([first, second]);
  assert.equal(closed.fields.length, 4);
  assert.equal(current.fields[1].value, 'Unsaved draft');
  assert.equal(current.fields.at(-1).text, 'noteCountsnotePromote');
});

test('memory-atlas consumes memory and notes ui.resource pushes without memory.changed or redundant GETs', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
  const { default: panel } = await import(new URL('../console/view.mjs', import.meta.url).href);
  let shown = true, currentDialog: any;
  const calls: Array<{ method: string; path: string; body?: any }> = [];
  const called = () => calls.map((c) => `${c.method} ${c.path}`);
  const resetCalls = () => { calls.length = 0; };
  const makeStatus = (overrides: Record<string, any> = {}) => ({
    plugin: 'memory-atlas', engineId: 'atlas', title: '认知图谱记忆', about: 'Atlas',
    modes: [{ id: 'hybrid', label: '混合', about: '' }],
    counts: { topic: 1, message: 2, note: 1, page: 0, file: 0 },
    sync: { state: 'ready', syncedAt: 1000, rebuiltAt: 1000 },
    engine: {
      state: 'ready', label: '就绪', tone: 'ok', factsRevision: 1,
      embed: { state: 'running', model: 'qwen', label: 'MLX', vectorized: 10, total: 20 },
    },
    ...overrides,
  });
  let currentStatus = makeStatus();
  let overviewDocs = 4;
  const values: Record<string, string> = { 'hl-mem-title': 'Edited', 'hl-mem-note': 'Body', 'hl-mem-tags': '', 'hl-mem-state': 'active' };
  let patchConflict = false;
  const topics: Record<string, Array<{ id: string; title: string; archivedAt: number | null }>> = {
    top_live: [{ id: 'top_root', title: 'Hostlet', archivedAt: null }, { id: 'top_live', title: 'Atlas', archivedAt: null }],
    top_old: [{ id: 'top_old', title: 'Archived', archivedAt: 123 }],
  };
  const requestFn = async (method: string, path: string, body?: any) => {
    calls.push({ method, path, body });
    if (path === '/api/memory') return currentStatus;
    if (path === '/api/memory-atlas/overview') {
      return { available: true, sync: currentStatus.sync, documents: overviewDocs, passages: 4, entities: 2, aliases: 0, profiles: 0, events: 0, indexBytes: 1024, edges: { byKind: {} }, missingSources: [], orphans: [] };
    }
    if (path.startsWith('/api/memory/search?')) return { by: 'hybrid', total: 1, hits: [] };
    if (path === '/api/notes?scope=all') {
      return [{ id: 'note_1', topicId: 'top_old', title: 'Archived note', text: 'A', tags: [], who: 'lang', version: 1, state: 'active', updatedAt: 100 }];
    }
    if (method === 'PATCH' && path.startsWith('/api/notes/')) {
      return patchConflict ? { conflict: true, note: { version: 2 } } : { conflict: false, note: { version: 2 } };
    }
    if (method === 'DELETE' && path.startsWith('/api/notes/')) return { ok: true };
    return {};
  };
  const { resource, emit, resources } = mockResources(requestFn);
  const view = panel({
    t: (k: string, ...args: unknown[]) => [k, ...args].join(':'),
    key: (action: string) => 'plugin:memory-atlas/' + action,
    signal: new AbortController().signal, shown: () => shown, render() {}, fail: (err: unknown) => { throw err; },
    formatTime: (ms?: number) => ms ? 't:' + ms : '', isMessageDeleted: () => false, topicRef: () => true, line: (s: string) => s,
    route: () => ({}), topic: () => undefined, topicById: () => undefined,
    topicPath: (id: string) => topics[id] ?? [],
    topicTitle: (id: string) => topics[id]?.at(-1)?.title,
    search: { value: () => ({ q: 'atlas', conds: [] }), clear() {} },
    val: (id: string) => values[id] ?? '',
    dialog: (spec: any) => { currentDialog = spec; }, dialogState: () => currentDialog, syncDialog() {}, closeDialog() {},
    resource,
    request: requestFn,
  });

  assert.equal(Boolean(view.events?.['memory.changed']), false, 'legacy memory.changed listener must be removed');
  assert.deepEqual(resources.get('memory')?.holds, ['memory']);
  assert.deepEqual(resources.get('notes')?.holds, ['memory']);

  await view.update();
  await flush();
  assert.deepEqual(called(), ['GET /api/memory', 'GET /api/memory-atlas/overview']);
  assert.match(view.models.view().embedSub, /10\/20/);

  // Embed progress push updates view in place with ZERO HTTP requests (even after 15s).
  resetCalls();
  currentStatus = makeStatus({ engine: { ...currentStatus.engine, embed: { ...currentStatus.engine.embed, vectorized: 18 } } });
  emit('memory', { op: 'upsert', items: [currentStatus] });
  t.mock.timers.tick(15_000);
  await flush();
  assert.match(view.models.view().embedSub, /18\/20/);
  assert.deepEqual(called(), [], 'embed progress push triggers zero HTTP requests');

  // Burst of syncedAt/counts pushes updates countsText immediately, triggers ZERO immediate GETs (<200ms),
  // respects the 1s quiet window after the last push, and coalesces into ONE overview GET after >=10s.
  overviewDocs = 8;
  for (let i = 0; i < 4; i++) {
    currentStatus = makeStatus({ counts: { topic: 1, message: 3 + i, note: 1, page: 0, file: 0 }, sync: { state: 'ready', syncedAt: 2000 + i * 2000, rebuiltAt: 1000 } });
    emit('memory', { op: 'upsert', items: [currentStatus] });
    await flush();
    assert.match(view.models.view().countsText, new RegExp(`cntMessage:${3 + i}`));
    assert.deepEqual(called(), [], `corpus push #${i} must not trigger immediate overview GET`);
    t.mock.timers.tick(2_000);
  }
  // Push again at t=9.5s (only 500ms before the 10s mark): quiet window defers fire until t=10.5s.
  t.mock.timers.tick(1_500);
  currentStatus = makeStatus({ counts: { topic: 1, message: 7, note: 1, page: 0, file: 0 }, sync: { state: 'ready', syncedAt: 11_500, rebuiltAt: 1000 } });
  emit('memory', { op: 'upsert', items: [currentStatus] });
  t.mock.timers.tick(500);
  await flush();
  assert.deepEqual(called(), [], 'quiet window prevents overview GET right after a push');
  t.mock.timers.tick(500);
  await flush();
  assert.deepEqual(called(), ['GET /api/memory-atlas/overview']);

  // Immediate triggers: sync.state transition, rebuiltAt bump, and factsRevision bump refresh immediately and cancel pending throttle.
  resetCalls();
  currentStatus = makeStatus({ counts: { topic: 1, message: 8, note: 1, page: 0, file: 0 }, sync: { state: 'ready', syncedAt: 12_000, rebuiltAt: 1000 } });
  emit('memory', { op: 'upsert', items: [currentStatus] });
  await flush();
  assert.deepEqual(called(), []);
  // rebuiltAt change cancels pending throttled refresh and refreshes immediately.
  currentStatus = makeStatus({ counts: { topic: 1, message: 8, note: 1, page: 0, file: 0 }, sync: { state: 'ready', syncedAt: 12_500, rebuiltAt: 12_500 } });
  emit('memory', { op: 'upsert', items: [currentStatus] });
  await flush();
  assert.deepEqual(called(), ['GET /api/memory-atlas/overview']);
  resetCalls();
  // Advancing past 10s after immediate refresh fires nothing extra (pending timer was cancelled).
  t.mock.timers.tick(12_000);
  await flush();
  assert.deepEqual(called(), []);
  // sync.state transition syncing -> ready refreshes immediately.
  currentStatus = makeStatus({ counts: { topic: 1, message: 8, note: 1, page: 0, file: 0 }, sync: { state: 'syncing', syncedAt: 12_500, rebuiltAt: 12_500 } });
  emit('memory', { op: 'upsert', items: [currentStatus] });
  await flush();
  assert.deepEqual(called(), []);
  currentStatus = makeStatus({ counts: { topic: 1, message: 8, note: 1, page: 0, file: 0 }, sync: { state: 'ready', syncedAt: 13_000, rebuiltAt: 12_500 } });
  emit('memory', { op: 'upsert', items: [currentStatus] });
  await flush();
  assert.deepEqual(called(), ['GET /api/memory-atlas/overview']);

  // Search tab coalesces corpus-only pushes via the same trailing throttle (0 immediate GET, 1 GET after 10s).
  resetCalls();
  await view.actions.tab({ v: 'search' });
  await view.actions.memSearch();
  assert.deepEqual(called(), ['GET /api/memory/search?q=atlas']);
  resetCalls();
  currentStatus = makeStatus({ counts: { topic: 1, message: 9, note: 1, page: 0, file: 0 }, sync: { state: 'ready', syncedAt: 14_000, rebuiltAt: 12_500 } });
  emit('memory', { op: 'upsert', items: [currentStatus] });
  await flush();
  assert.deepEqual(called(), [], 'corpus push on search tab must not trigger immediate search GET');
  t.mock.timers.tick(10_000);
  await flush();
  assert.deepEqual(called(), ['GET /api/memory/search?q=atlas']);

  // Pending throttled refresh is cancelled on hide (0 GETs while hidden even after 15s), then refreshes once on re-show.
  await view.actions.tab({ v: 'overview' });
  resetCalls();
  currentStatus = makeStatus({ counts: { topic: 1, message: 10, note: 1, page: 0, file: 0 }, sync: { state: 'ready', syncedAt: 15_000, rebuiltAt: 12_500 } });
  emit('memory', { op: 'upsert', items: [currentStatus] });
  shown = false;
  view.update();
  t.mock.timers.tick(15_000);
  await flush();
  assert.deepEqual(called(), [], 'hiding view cancels pending throttled refresh');
  currentStatus = makeStatus({ counts: { topic: 1, message: 10, note: 1, page: 0, file: 0 }, sync: { state: 'ready', syncedAt: 15_000, rebuiltAt: 12_500 }, engine: { ...currentStatus.engine, factsRevision: 2 } });
  emit('memory', { op: 'upsert', items: [currentStatus] });
  await flush();
  assert.deepEqual(called(), [], 'hidden factsRevision push triggers zero HTTP requests');
  shown = true;
  await view.update();
  await flush();
  assert.deepEqual(called(), ['GET /api/memory-atlas/overview']);

  // Notes tab reads once, derives topic path & editable from topicPath (without path/archived on NoteItem),
  // then applies incremental upsert/remove pushes in sorted order with zero HTTP requests.
  resetCalls();
  await view.actions.tab({ v: 'notes' });
  assert.deepEqual(called(), ['GET /api/notes?scope=all']);
  assert.equal(view.models.view().notes[0].editable, false);
  assert.match(view.models.view().notes[0].sub, /^Archived · lang/);
  resetCalls();
  emit('notes', { op: 'upsert', items: [{ id: 'note_2', topicId: 'top_live', title: 'Fresh', text: 'B', tags: [], who: 'lang', version: 1, state: 'active', updatedAt: 200 }] });
  assert.deepEqual(view.models.view().notes.map((n: { title: string }) => n.title), ['Fresh', 'Archived note']);
  assert.equal(view.models.view().notes[0].editable, true);
  assert.match(view.models.view().notes[0].sub, /^Hostlet › Atlas · lang/);
  emit('notes', { op: 'remove', ids: ['note_1'] });
  assert.deepEqual(view.models.view().notes.map((n: { title: string }) => n.title), ['Fresh']);
  assert.deepEqual(called(), [], 'notes push triggers zero HTTP requests');

  // Switching to search refreshes once due to the earlier hidden factsRevision bump, then re-entering notes reuses live resource with zero GETs.
  await view.actions.tab({ v: 'search' });
  assert.deepEqual(called(), ['GET /api/memory/search?q=atlas']);
  resetCalls();
  await view.actions.tab({ v: 'notes' });
  await view.actions.tab({ v: 'search' });
  await view.actions.tab({ v: 'notes' });
  assert.deepEqual(called(), [], 'switching back to notes/search reuses pushed resources without redundant GETs');

  // Note edit, conflict, and delete send ONLY the mutation HTTP call (no readNotes/readStatus refetch).
  await view.actions.note({ id: 'note_2' });
  resetCalls();
  await currentDialog.on();
  assert.deepEqual(called(), ['PATCH /api/notes/note_2']);
  resetCalls();
  patchConflict = true;
  await assert.rejects(() => currentDialog.on(), /noteConflict:2/);
  assert.deepEqual(called(), ['PATCH /api/notes/note_2']);
  resetCalls();
  view.actions.forget({ id: 'note_2' });
  await currentDialog.on();
  assert.deepEqual(called(), ['DELETE /api/notes/note_2']);
  view.dispose();
});

test('Atlas opens the supplied origin through the panel API and leaves unresolved records unlinked', async () => {
  const { default: panel } = await import(new URL('../console/view.mjs', import.meta.url).href);
  const url = '#chat-top_book?source=section%20A';
  const source = { topicId: 'top_book', doc: 'artifacts/book.md' };
  const items = [
    { id: 'resolved', text: 'With a section', source, origin: { url } },
    { id: 'missing', text: 'No original', source },
  ];
  const requestFn = async () => ({ items, total: items.length });
  const { resource } = mockResources(requestFn);
  const opened: string[] = [];
  const view = panel({
    t: (k: string) => k,
    key: (action: string) => 'plugin:memory-atlas/' + action,
    signal: new AbortController().signal, shown: () => true, render() {}, fail: (err: unknown) => { throw err; },
    formatTime: () => '', isMessageDeleted: () => false, topicRef: () => true, line: (s: string) => s,
    search: { value: () => ({ q: '', conds: [] }) }, request: requestFn,
    resource,
    route: () => ({ panelWide: true }), setPanelWide: (wide: boolean) => assert.equal(wide, false),
    closeDialog() {}, go: (address: string) => opened.push(address),
  });
  await view.actions.tab({ v: 'profiles' });
  const model = view.models.view();
  assert.deepEqual(model.tabs.map((x: { v: string }) => x.v), ['overview', 'search', 'notes', 'profiles', 'entities', 'events', 'graph']);
  const [resolved, missing] = model.groups[0].items;
  assert.equal(missing.address, undefined);
  view.actions.openSource(resolved);
  assert.deepEqual(opened, [url]);
});

test('only declared originals anchor facts, including sections, after removal and rebuild', async () => {
  const home = mkdtempSync(join(tmpdir(), 'atlas-originals-'));
  const host = await hostAt(home);
  try {
    const topic = host.runtime.get('topics').create({ title: 'Manual', summary: 'Separate summary' });
    const book = join(topic.dir, 'artifacts', 'chapter.md');
    writeFileSync(book, '# Intro\n\n## Part A\nEvidence\n');
    const store = join(home, 'data', 'memory-atlas');
    mkdirSync(store, { recursive: true });
    const missing = ['unknown.md', 'files/chapter.md', 'artifacts/absent.md'].map((doc, i) => ({
      id: 'atlas_profile_missing' + i, version: 1, createdAt: 1, updatedAt: 1, state: 'active', subject: 'Reader',
      dimension: 'fact', text: 'Unresolved evidence', source: { topicId: topic.id, doc },
    }));
    writeFileSync(join(store, 'profiles.jsonl'), missing.map((item) => JSON.stringify(item) + '\n').join(''));
    await installPlugin(host);
    await select(host, 'atlas');
    const overview = () => read(host, api + '/overview');
    const add = (doc: string) => ({ kind: 'decision', who: 'Reader', title: 'Read this', summary: 'Tracking evidence', source: { topicId: topic.id, doc } });
    for (const item of missing) {
      assert.equal((await search(host, item.id)).total, 0);
      assert.equal((await request(host, api + '/events', 'POST', add(item.source.doc))).status, 400);
    }
    assert.equal((await overview()).missingSources.length, 3);
    const { record } = await read(host, api + '/events', 'POST', add('artifacts/chapter.md §Part A L3–L4'));
    const summary = (await read(host, api + '/events', 'POST', add('summary.md'))).record;
    const original = (await search(host, record.id)).hits[0]!;
    assert.equal(original.where.heading, 'Part A');
    assert.equal(original.where.resource, 'res:topic/' + topic.id + '/artifacts/chapter.md');
    assert.equal((await read(host, api + '/events?id=' + record.id)).items[0].origin.url, original.where.url);
    assert.equal((await search(host, summary.id)).hits[0]?.where.resource, 'res:topic/' + topic.id + '/summary.md');
    rmSync(book);
    assert.equal((await overview()).missingSources.length, 4);
    await memoryOf(host).rebuild();
    assert.equal((await search(host, record.id)).total, 0);
    assert.equal((await search(host, summary.id)).total, 1);
    assert.equal((await read(host, api + '/events?id=' + record.id)).items[0].origin, undefined);
    host.runtime.get('topics').setSummary(topic.id, '');
    await memoryOf(host).rebuild();
    assert.equal((await search(host, summary.id)).total, 0);
    assert.equal((await overview()).missingSources.length, 5);
    assert.equal((await read(host, api + '/events')).total, 2);
  } finally {
    await host.stop();
    rmSync(home, { recursive: true, force: true });
  }
});
