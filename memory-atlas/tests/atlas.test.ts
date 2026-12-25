import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
  assert.equal(atlasOps.length, active ? 11 : 0);
  assert.equal(atlasOps.some(op => op.name === 'memory_atlas.consumption' && op.agent === true), active);
  assert.deepEqual(atlasOps.filter(({ agent, tool }) => agent === true && tool).map(({ tool }) => tool?.name).sort(),
    active ? ['atlas_entity'] : []);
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

test('entities ledger keeps latest versions and history across compaction', () => {
  const home = mkdtempSync(join(tmpdir(), 'atlas-ledger-'));
  try {
    const ledger = new Ledger<Revision & { text: string }>(home, 'entities', 350);
    let current: Revision | undefined;
    for (let version = 1; version <= 7; version++) {
      current = revise(current, 'ae_one', version === 7 ? 'retired' : 'active');
      ledger.append({ ...current, text: 'version ' + version + 'x'.repeat(90) });
    }
    assert.ok(readdirSync(home).some((name) => /^entities\.archive-.+\.jsonl$/.test(name)));
    assert.equal(readFileSync(join(home, 'entities.jsonl'), 'utf8').trim().split('\n').length, 1);
    const reopened = new Ledger<Revision>(home, 'entities');
    assert.equal(reopened.latest.get('ae_one')?.state, 'retired');
    assert.deepEqual(reopened.history('ae_one').map(({ version }) => version), [1, 2, 3, 4, 5, 6, 7]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('external Atlas scopes its capabilities to activation, retires legacy ledgers, and preserves entities across switching back', async () => {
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
    const followUp = publish('Vega rollout chosen after a vega_probe run. #chat-' + referred.id + '/' + reference.id,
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
    // Legacy profile and event HTTP endpoints are removed.
    assert.equal((await request(host, api + '/profiles')).status, 404);
    assert.equal((await request(host, api + '/events')).status, 404);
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
    assert.equal(await factsRevision(), beforeRegistration + 2);
    const conflict = await read(host, api + '/entities/' + target.id, 'PATCH', { baseVersion: 99, summary: 'stale' });
    assert.equal(conflict.conflict, true);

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

    const aliases = await search(host, 'VegaRelay', { mode: 'entity' });
    assert.ok(aliases.hits.some((hit) => hit.id === followUp.id || hit.id === evidence.id));
    assert.equal((await search(host, 'VegaRelay', { mode: 'lexical' })).total, 0);
    assert.equal((await memoryOf(host).get(evidence.id))?.text, evidence.content);
    assert.ok((await search(host, '*', { mode: 'timeline', limit: '20' })).hits.length > 0);
    const stats = await read(host, api + '/overview');
    assert.equal('profiles' in stats, false);
    assert.equal('events' in stats, false);
    assert.equal('missingSources' in stats, false);
    assert.equal('about' in stats.edges.byKind, false);
    assert.ok(stats.documents > 6 && stats.passages >= stats.documents);
    for (const n of Object.values(stats.edges.byKind) as number[]) assert.ok(n > 0, JSON.stringify(stats.edges));
    const graph = await read(host, api + '/graph' + query({ focus: 'VegaRelay', depth: '2', limit: '30' }));
    assert.equal(graph.focus, target.id);
    assert.ok(graph.nodes.some((n: { id: string }) => n.id === evidence.id));
    assert.equal(graph.edges.some((e: { kind: string }) => e.kind === 'about'), false);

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
    assert.deepEqual((await rpc('memory-atlas', 'tools/list', {})).tools.map(({ name }: { name: string }) => name).sort(), ['atlas_entity']);
    assert.match((await tool('atlas_entity', { action: 'get', name: 'VegaRelay' })).content[0].text, /Relay engine/);

    const entityFile = () => readFileSync(join(home, 'data', 'memory-atlas', 'entities.jsonl'), 'utf8');
    const stored = entityFile();
    await select(host, 'fts-tree');
    await assertCapabilities(host, false);
    assert.ok(!(await servers()).some(({ name }) => name === 'memory-atlas'));
    assert.equal((await request(host, api + '/overview')).status, 404);
    assert.equal((await rpcRequest('memory-atlas', 'tools/call', {
      name: 'atlas_entity', arguments: { action: 'list' },
    })).status, 404);
    assert.equal(entityFile(), stored);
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
    assert.equal((await read(host, api + '/entities' + query({ id: original.id }))).mergedInto, target.id);
    assert.equal(entityFile(), stored);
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
    assert.equal(existsSync(join(home, 'plugins', 'memory', 'atlas-store')), false);
    const db = new DatabaseSync(join(home, 'data', 'memory-atlas', 'index', 'index.db'), { readOnly: true });
    assert.equal(db.prepare("SELECT count(*) AS n FROM items WHERE family <> 'corpus'").get()?.n, 0);
    db.close();
    await read(host, '/api/plugins/memory-atlas/update', 'POST');
    await waitReady(host, 'atlas');
    assert.equal((await read(host, api + '/entities' + query({ id: target.id }))).name, 'Relay engine');
    const revision = pdlEntry(await read(host, '/api/console/pdl'), 'memory-atlas').revision;
    await read(host, '/api/plugins/console/switch', 'POST', { action: 'disable' });
    assert.equal((await request(host, '/api/console/pdl')).status, 404);
    assert.equal((await read(host, api + '/entities' + query({ id: target.id }))).name, 'Relay engine');
    await read(host, '/api/plugins/console/switch', 'POST', { action: 'enable' });
    await assertCapabilities(host, true);
    assert.notEqual(pdlEntry(await read(host, '/api/console/pdl'), 'memory-atlas').revision, revision);
  } finally {
    await host.stop();
    rmSync(home, { recursive: true, force: true });
  }
});

test('Atlas filters system plugin fake people and bare deleted IDs, and aggregates person notes and dedicated topic summaries', async () => {
  const home = mkdtempSync(join(tmpdir(), 'atlas-people-'));
  const host = await hostAt(home);
  try {
    const rt = host.runtime;
    const members = rt.get('members');
    const topics = rt.get('topics');
    const messages = rt.get('messages');
    const notes = rt.get('notes');

    // Configure owner, real agent, deleted member, non-persona utility plugin, external friend persona, and group persona.
    members.setOwner({ name: 'LangOwner', handle: 'lang' });
    const agent = members.save({ name: 'Mira', handle: 'mira', adapter: 'echo' });
    const deleted = members.save({ name: 'GhostAgent', handle: 'ghost', adapter: 'echo' });
    let sysPlugin!: ReturnType<typeof members.register>;
    let friendPersona!: ReturnType<typeof members.register>;
    let groupPersona!: ReturnType<typeof members.register>;
    await rt.load({
      name: 'test-people-ext',
      start(ctx) {
        const reg = ctx.get('members');
        sysPlugin = reg.register(ctx, { namespace: 'sys-utility', name: 'SystemBot', handle: 'sysbot' });
        friendPersona = reg.register(ctx, { namespace: 'ext-friend', name: 'Landy（外部好友）', handle: 'cf_landy', persona: true });
        groupPersona = reg.register(ctx, { namespace: 'ext-group', name: '猫猫群（外部群）', handle: 'cg_cats', persona: true });
      },
    });

    const devTopic = topics.create({ title: 'Dev Topic', defaultMember: '@' + agent.handle, summary: 'Agent project summary.' });
    const friendTopic = topics.create({ title: '好友 · Landy', defaultMember: friendPersona.id, summary: 'Landy prefers concise design notes and dark mode.' });
    const groupTopic = topics.create({ title: '猫猫群 · 观察局', defaultMember: groupPersona.id, summary: 'Group chat rules.' });

    // System utility plugin, deleted member, and friend messages.
    messages.publish({ topicId: devTopic.id, from: sysPlugin.sender, content: 'Background job finished.' });
    messages.publish({ topicId: devTopic.id, from: { kind: 'member', id: deleted.id }, content: 'Before deletion.' });
    messages.publish({ topicId: friendTopic.id, from: friendPersona.sender, content: 'Hello from Landy.' });
    members.remove(deleted.id);

    // Notes testing alias match (title, tags, body), global vs topic separation, retired exclusion, and onlyAuthor exclusion.
    const ownerGlobalByTitle = notes.add({
      topicId: null, who: 'Mira', authorId: agent.id, title: 'LangOwner 缩写习惯', tags: ['偏好'],
      text: '首次出现英文缩写须给全称与中文译文。',
    });
    const ownerGlobalByTag = notes.add({
      topicId: null, who: 'Mira', authorId: agent.id, title: '排版规则', tags: ['lang', '排版'],
      text: '长文优先给要点清单。',
    });
    const ownerTopicDecision = notes.add({
      topicId: devTopic.id, who: 'Mira', authorId: agent.id, title: '评审拍板',
      text: 'LangOwner 同意先落一页纸方案再改代码。',
    });
    const miraOnlyAuthorNote = notes.add({
      topicId: devTopic.id, who: 'Mira', authorId: agent.id, title: '网络超时的排查记录',
      text: '把重试超时调整为 5 秒，正文和标题均未提及作者名。',
    });
    const miraActualMentionNote = notes.add({
      topicId: null, who: 'LangOwner', authorId: 'owner', title: 'Mira 分工',
      text: 'Mira 负责检索回归。',
    });
    const friendGlobalNote = notes.add({
      topicId: null, who: 'Mira', authorId: agent.id, title: '协作约定',
      text: 'LysanderSu 偏好先看 diff 再开会。',
    });
    const friendRetiredNote = notes.add({
      topicId: null, who: 'Mira', authorId: agent.id, title: '过期记录',
      text: 'Landy 旧约定已作废。',
    });
    notes.update(friendRetiredNote.id, { state: 'retired' });

    await installPlugin(host);
    await select(host, 'atlas');

    // Register curated Landy entity merging external persona + GitHub alias.
    const landy = (await read(host, api + '/entities', 'POST', {
      name: 'Landy', type: 'person', aliases: ['LysanderSu', 'Landy（外部好友）', 'cf_landy'], summary: 'External collaborator',
    })).record;

    // 1. Fake system plugin & deleted bare mem_* member MUST NOT appear in active OR retired person lists.
    const activePeople = await read(host, api + '/entities?type=person&limit=100');
    const retiredPeople = await read(host, api + '/entities?type=person&state=retired&limit=100');
    const namesOf = (res: { items: { name: string }[] }) => res.items.map((x) => x.name);
    assert.ok(namesOf(activePeople).includes('LangOwner'), 'owner from members.people() must be an active person');
    assert.ok(namesOf(activePeople).includes('Mira'));
    assert.ok(namesOf(activePeople).includes('Landy'));
    assert.ok(namesOf(activePeople).includes('猫猫群（外部群）'), 'persona=true plugin member remains active unless retired');
    assert.equal(namesOf(activePeople).includes('SystemBot'), false, 'non-persona plugin must not appear in active people');
    assert.equal(namesOf(retiredPeople).includes('SystemBot'), false, 'retired automatic system plugin must not clutter retired list');
    assert.equal(namesOf(activePeople).some((name) => name.startsWith('mem_')), false, 'deleted bare mem_* ID must not appear');
    // Built-in host utility plugins (approval, plans, etc.) are also filtered out.
    assert.equal(namesOf(activePeople).includes('审批'), false);
    assert.equal(namesOf(activePeople).includes('规划'), false);
    // listEntities must NOT pay for person detail fields.
    assert.equal('notes' in activePeople.items[0], false);
    assert.equal('topicSummaries' in activePeople.items[0], false);

    // 2. Owner detail: global notes (title + tag matches) and topic notes separated cleanly with independent pagination.
    const ownerEntry = activePeople.items.find((x: { name: string }) => x.name === 'LangOwner');
    const ownerDetail = await read(host, api + '/entities' + query({ id: ownerEntry.id, limit: '2', notesLimit: '1', notesOffset: '0', notesScope: 'all' }));
    assert.deepEqual(ownerDetail.topicSummaries, []);
    assert.equal(ownerDetail.notes.global.total, 2);
    assert.equal(ownerDetail.notes.global.items.length, 1);
    assert.equal(ownerDetail.notes.topic.total, 1);
    assert.equal(ownerDetail.notes.topic.items[0].id, ownerTopicDecision.id);
    const ownerPage2 = await read(host, api + '/entities' + query({ id: ownerEntry.id, notesLimit: '1', notesOffset: '1', notesScope: 'global' }));
    assert.deepEqual(
      new Set([ownerDetail.notes.global.items[0].id, ownerPage2.notes.global.items[0].id]),
      new Set([ownerGlobalByTitle.id, ownerGlobalByTag.id]),
    );
    assert.equal(ownerPage2.notes.topic.total, 1);
    assert.deepEqual(ownerPage2.notes.topic.items, []);

    // 3. Mira (workspace agent): excludes onlyAuthor note AND excludes normal devTopic where Mira is defaultMember!
    const miraEntry = activePeople.items.find((x: { name: string }) => x.name === 'Mira');
    const miraDetail = await read(host, api + '/entities' + query({ id: miraEntry.id }));
    assert.deepEqual(miraDetail.topicSummaries, [], 'workspace agent dev topic must not appear as external persona summary');
    assert.deepEqual(miraDetail.notes.global.items.map((n: { id: string }) => n.id), [miraActualMentionNote.id]);
    assert.equal(miraDetail.notes.topic.items.some((n: { id: string }) => n.id === miraOnlyAuthorNote.id), false, 'onlyAuthor note must be excluded');

    // 4. Landy (merged external friend): aggregates 1v1 topic summary + alias-matched active global note, excludes retired note & group topic.
    const landyDetail = await read(host, api + '/entities' + query({ id: landy.id }));
    assert.equal(landyDetail.topicSummaries.length, 1);
    assert.equal(landyDetail.topicSummaries[0].topicId, friendTopic.id);
    assert.match(landyDetail.topicSummaries[0].summary, /dark mode/);
    assert.deepEqual(landyDetail.notes.global.items.map((n: { id: string }) => n.id), [friendGlobalNote.id]);
    assert.equal(landyDetail.notes.topic.total, 0);

    // 5. Group persona gets only its own group topic summary, and retiring it removes it from active people.
    const groupEntry = activePeople.items.find((x: { name: string }) => x.name === '猫猫群（外部群）');
    const groupDetail = await read(host, api + '/entities' + query({ id: groupEntry.id }));
    assert.deepEqual(groupDetail.topicSummaries.map((s: { topicId: string }) => s.topicId), [groupTopic.id]);
    await read(host, api + '/entities/' + groupEntry.id, 'PATCH', { state: 'retired', baseVersion: 0 });
    const afterRetire = await read(host, api + '/entities?type=person&limit=100');
    assert.equal(namesOf(afterRetire).includes('猫猫群（外部群）'), false);

    // 6. MCP atlas_entity(get) defaults to notesScope='global' while reporting topic.total, and respects explicit notesScope='topic'.
    const mcp = await sessionMcpServers(rt, devTopic.id, agent);
    const server = mcp.find((entry) => entry.name === 'memory-atlas')!;
    const callEntity = async (args: object) => {
      const res = await fetch(server.url!, {
        method: 'POST',
        headers: { ...server.headers, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'atlas_entity', arguments: args } }),
      });
      assert.equal(res.status, 200);
      const body = await res.json() as { result: { content: { text: string }[] } };
      return JSON.parse(body.result.content[0]!.text);
    };
    const mcpOwnerDefault = await callEntity({ action: 'get', name: 'LangOwner' });
    assert.equal(mcpOwnerDefault.notes.global.total, 2);
    assert.equal(mcpOwnerDefault.notes.global.items.length, 2);
    assert.equal(mcpOwnerDefault.notes.topic.total, 1);
    assert.deepEqual(mcpOwnerDefault.notes.topic.items, [], 'MCP default must omit topic note items');
    const mcpOwnerTopic = await callEntity({ action: 'get', name: 'LangOwner', notesScope: 'topic' });
    assert.equal(mcpOwnerTopic.notes.topic.items.length, 1);
    assert.equal(mcpOwnerTopic.notes.topic.items[0].id, ownerTopicDecision.id);
    assert.deepEqual(mcpOwnerTopic.notes.global.items, []);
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

test('the built host loads the same external TypeScript plugin and preserves durable entities after restart', async () => {
  const home = mkdtempSync(join(tmpdir(), 'atlas-package-'));
  const first = await hostAt(home, true);
  let record: { id: string };
  try {
    await installPlugin(first);
    await select(first, 'atlas');
    const made = await read(first, '/api/topics', 'POST', { title: 'Packaged host', summary: 'Confirmed the next release.' });
    record = (await read(first, api + '/entities', 'POST', { name: 'NextRelease', type: 'concept', aliases: ['ReleaseCandidate'], summary: 'Tracked release' })).record;
    assert.ok(made.id);
  } finally {
    await first.stop();
  }
  const reopened = await hostAt(home, true);
  try {
    assert.equal((await waitReady(reopened, 'atlas')).engineId, 'atlas');
    await assertCapabilities(reopened, true);
    assert.equal((await read(reopened, api + '/entities?id=' + record.id)).name, 'NextRelease');
    const hit = (await search(reopened, 'Confirmed', { mode: 'timeline' })).hits[0]!;
    assert.match(hit.id, /^page:top_.*:summary$/);
    assert.match((await memoryOf(reopened).get(hit.id))!.text, /Confirmed the next release/);
  } finally {
    await reopened.stop();
    rmSync(home, { recursive: true, force: true });
  }
});

function mockResources(_request: (method: string, path: string, body?: any) => Promise<any>) {
  type Spec = { key?: (item: any) => string; read?: () => Promise<any[]> };
  const resources = new Map<string, {
    owner: string | null; spec: Spec; items: any[]; ready: boolean;
    listeners: Set<(items: any[], change: any) => void>;
    holds: Array<string | (() => boolean)>;
  }>();
  const keyOf = (spec: Spec, item: any) => spec.key ? spec.key(item) : item.id;
  const resource = (name: string, spec?: Spec) => {
    let entry = resources.get(name);
    if (entry) {
      if (spec && entry.owner !== null && entry.owner !== 'memory-atlas') throw new Error('resource ' + name + ' is defined by ' + (entry.owner ? 'plugin ' + entry.owner : 'the console'));
      if (spec) {
        entry.owner = 'memory-atlas';
        entry.spec = spec;
      }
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
      return { available: true, sync: currentStatus.sync, documents: overviewDocs, passages: 4, entities: 2, aliases: 0, indexBytes: 1024, edges: { byKind: {} }, orphans: [] };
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

  resetCalls();
  currentStatus = makeStatus({ engine: { ...currentStatus.engine, embed: { ...currentStatus.engine.embed, vectorized: 18 } } });
  emit('memory', { op: 'upsert', items: [currentStatus] });
  t.mock.timers.tick(15_000);
  await flush();
  assert.match(view.models.view().embedSub, /18\/20/);
  assert.deepEqual(called(), [], 'embed progress push triggers zero HTTP requests');

  overviewDocs = 8;
  for (let i = 0; i < 4; i++) {
    currentStatus = makeStatus({ counts: { topic: 1, message: 3 + i, note: 1, page: 0, file: 0 }, sync: { state: 'ready', syncedAt: 2000 + i * 2000, rebuiltAt: 1000 } });
    emit('memory', { op: 'upsert', items: [currentStatus] });
    await flush();
    assert.match(view.models.view().countsText, new RegExp(`cntMessage:${3 + i}`));
    assert.deepEqual(called(), [], `corpus push #${i} must not trigger immediate overview GET`);
    t.mock.timers.tick(2_000);
  }
  t.mock.timers.tick(1_500);
  currentStatus = makeStatus({ counts: { topic: 1, message: 7, note: 1, page: 0, file: 0 }, sync: { state: 'ready', syncedAt: 11_500, rebuiltAt: 1000 } });
  emit('memory', { op: 'upsert', items: [currentStatus] });
  t.mock.timers.tick(500);
  await flush();
  assert.deepEqual(called(), [], 'quiet window prevents overview GET right after a push');
  t.mock.timers.tick(500);
  await flush();
  assert.deepEqual(called(), ['GET /api/memory-atlas/overview']);

  resetCalls();
  currentStatus = makeStatus({ counts: { topic: 1, message: 8, note: 1, page: 0, file: 0 }, sync: { state: 'ready', syncedAt: 12_000, rebuiltAt: 1000 } });
  emit('memory', { op: 'upsert', items: [currentStatus] });
  await flush();
  assert.deepEqual(called(), []);
  currentStatus = makeStatus({ counts: { topic: 1, message: 8, note: 1, page: 0, file: 0 }, sync: { state: 'ready', syncedAt: 12_500, rebuiltAt: 12_500 } });
  emit('memory', { op: 'upsert', items: [currentStatus] });
  await flush();
  assert.deepEqual(called(), ['GET /api/memory-atlas/overview']);
  resetCalls();
  t.mock.timers.tick(12_000);
  await flush();
  assert.deepEqual(called(), []);
  currentStatus = makeStatus({ counts: { topic: 1, message: 8, note: 1, page: 0, file: 0 }, sync: { state: 'syncing', syncedAt: 12_500, rebuiltAt: 12_500 } });
  emit('memory', { op: 'upsert', items: [currentStatus] });
  await flush();
  assert.deepEqual(called(), []);
  currentStatus = makeStatus({ counts: { topic: 1, message: 8, note: 1, page: 0, file: 0 }, sync: { state: 'ready', syncedAt: 13_000, rebuiltAt: 12_500 } });
  emit('memory', { op: 'upsert', items: [currentStatus] });
  await flush();
  assert.deepEqual(called(), ['GET /api/memory-atlas/overview']);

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

  await view.actions.tab({ v: 'search' });
  assert.deepEqual(called(), ['GET /api/memory/search?q=atlas']);
  resetCalls();
  await view.actions.tab({ v: 'notes' });
  await view.actions.tab({ v: 'search' });
  await view.actions.tab({ v: 'notes' });
  assert.deepEqual(called(), [], 'switching back to notes/search reuses pushed resources without redundant GETs');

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

test('Atlas panel exposes 6 tabs, renders read-only people split view, paginates person notes, and opens sources', async () => {
  const { default: panel } = await import(new URL('../console/view.mjs', import.meta.url).href);
  const url = '#chat-top_friend?source=summary';
  const peopleItems = [
    { id: 'ae_landy', name: 'Landy', type: 'person', aliases: ['LysanderSu'], summary: 'Collaborator', state: 'active', version: 1, automatic: false },
  ];
  const requestFn = async (_method: string, path: string) => {
    if (path.includes('id=ae_landy') && path.includes('notesScope=topic')) {
      return {
        id: 'ae_landy', name: 'Landy', type: 'person', aliases: ['LysanderSu'], summary: 'Collaborator', state: 'active',
        notes: {
          global: { total: 1, items: [] },
          topic: { total: 2, items: [{ id: 'note_t2', topicId: 'top_dev', topicPath: ['Dev'], title: 'Second topic note', excerpt: 'B', tags: [], who: 'Clay', version: 1, updatedAt: 200, url: '#chat-top_dev' }] },
        },
      };
    }
    if (path.includes('id=ae_landy')) {
      return {
        id: 'ae_landy', name: 'Landy', type: 'person', aliases: ['LysanderSu'], summary: 'Collaborator', state: 'active',
        topicSummaries: [{ topicId: 'top_friend', title: '好友 · Landy', path: ['好友互联', '好友 · Landy'], summary: 'Prefers concise diffs.', url, archived: false, lastActiveAt: 300 }],
        notes: {
          global: { total: 1, items: [{ id: 'note_g1', topicId: null, topicPath: [], title: 'Global pref', excerpt: 'A', tags: ['偏好'], who: 'Wasat', version: 1, updatedAt: 300 }] },
          topic: { total: 2, items: [{ id: 'note_t1', topicId: 'top_dev', topicPath: ['Dev'], title: 'First topic note', excerpt: 'T1', tags: [], who: 'Clay', version: 1, updatedAt: 250, url: '#chat-top_dev' }] },
        },
        mentions: [],
      };
    }
    return { items: peopleItems, total: peopleItems.length };
  };
  const { resource } = mockResources(requestFn);
  const opened: string[] = [];
  const view = panel({
    t: (k: string, ...args: unknown[]) => args.length ? k + ':' + args.join(',') : k,
    key: (action: string) => 'plugin:memory-atlas/' + action,
    signal: new AbortController().signal, shown: () => true, render() {}, fail: (err: unknown) => { throw err; },
    formatTime: (ms?: number) => ms ? 't:' + ms : '', isMessageDeleted: () => false, topicRef: () => true, line: (s: string) => s,
    search: { value: () => ({ q: '', conds: [] }), clear() {} }, request: requestFn,
    resource,
    route: () => ({ panelWide: true }), setPanelWide: (wide: boolean) => assert.equal(wide, false),
    closeDialog() {}, go: (address: string) => opened.push(address),
  });
  await view.actions.tab({ v: 'people' });
  let model = view.models.view();
  assert.deepEqual(model.tabs.map((x: { v: string }) => x.v), ['overview', 'search', 'notes', 'people', 'entities', 'graph']);
  assert.equal(model.personPicked, false);
  await view.actions.pickPerson({ id: 'ae_landy' });
  model = view.models.view();
  assert.equal(model.personPicked, true);
  assert.equal(model.personView.topicSummaries.length, 1);
  assert.equal(model.personView.globalNotes.length, 1);
  assert.equal(model.personView.globalNotes[0].address, undefined);
  assert.equal(model.personView.topicNotesTotal, 2);
  assert.equal(model.personView.hasMoreTopic, true);
  await view.actions.morePersonNotes({ scope: 'topic' });
  model = view.models.view();
  assert.equal(model.personView.topicNotes.length, 2);
  assert.equal(model.personView.hasMoreTopic, false);
  view.actions.openSource({ address: model.personView.topicSummaries[0].url });
  assert.deepEqual(opened, [url]);
  view.actions.clearPerson();
  assert.equal(view.models.view().personPicked, false);
  view.dispose();
});

test('person notes stay expanded across a background corpus refresh', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  const { default: panel } = await import(new URL('../console/view.mjs', import.meta.url).href);
  const all = Array.from({ length: 45 }, (_, i) => ({
    id: 'note_' + i, topicId: 'top_dev', topicPath: ['Dev'], title: 'N' + i, excerpt: 'x',
    tags: [], who: 'Clay', version: 1, updatedAt: 1000 - i, url: '#chat-top_dev',
  }));
  const st = (n: number) => ({
    plugin: 'memory-atlas', engineId: 'atlas', title: 'A', about: '', modes: [{ id: 'atlas', label: '', about: '' }],
    counts: { topic: 1, message: n, note: 1, page: 0, file: 0 },
    sync: { state: 'ready', syncedAt: 1000 + n, rebuiltAt: 1000 },
    engine: { state: 'ready', factsRevision: 1 },
  });
  const requestFn = async (_m: string, path: string): Promise<any> => {
    if (path === '/api/memory') return st(1);
    if (path.includes('id=ae_dex')) {
      const p = new URL('http://x' + path).searchParams;
      const off = Number(p.get('notesOffset')), lim = Number(p.get('notesLimit'));
      return {
        id: 'ae_dex', name: 'Dex', type: 'person', aliases: [], summary: '', state: 'active', topicSummaries: [], mentions: [],
        notes: { global: { total: 0, items: [] }, topic: { total: 45, items: all.slice(off, off + lim) } },
      };
    }
    if (path.includes('/entities')) {
      return { items: [{ id: 'ae_dex', name: 'Dex', type: 'person', aliases: [], summary: '', state: 'active', version: 1 }], total: 1 };
    }
    return { available: true, sync: { state: 'ready' }, edges: { byKind: {} }, orphans: [] };
  };
  const { resource, emit } = mockResources(requestFn);
  const view = panel({
    t: (k: string, ...a: unknown[]) => [k, ...a].join(':'), key: (a: string) => a,
    signal: new AbortController().signal, shown: () => true, render() {}, fail: (e: unknown) => { throw e; },
    formatTime: () => '', line: (s: string) => s, topicPath: () => [], topicTitle: () => '',
    isMessageDeleted: () => false, topicRef: () => true,
    search: { value: () => ({ q: '', conds: [] }), clear() {} }, request: requestFn, resource,
    route: () => ({}), setPanelWide() {}, closeDialog() {}, go() {},
  });
  await view.update();
  await flush();
  await view.actions.tab({ v: 'people' });
  await view.actions.pickPerson({ id: 'ae_dex' });
  await view.actions.morePersonNotes({ scope: 'topic' });
  await view.actions.morePersonNotes({ scope: 'topic' });
  const before = view.models.view().personView.topicNotes.length;
  assert.equal(before, 45);
  emit('memory', { op: 'upsert', items: [st(2)] });
  t.mock.timers.tick(12_000);
  await flush();
  assert.equal(view.models.view().personView.topicNotes.length, before);
  view.dispose();
});

test('retiring non-persona system plugin people in-place clears their mentions while preserving item_vectors', async () => {
  const { AtlasIndex } = await import('../src/indexer.ts');
  const { seed } = await import('../src/model.ts');
  const dir = mkdtempSync(join(tmpdir(), 'atlas-inplace-retire-'));
  const sysSeed = seed('person', 'background', '后台任务', ['background', '@background']);
  let facts = { people: [sysSeed], entities: [] as any[] };
  const doc = {
    id: 'msg_bg_1', kind: 'message' as const, topicId: 'top_a', topicPath: [], title: '', text: '后台任务 执行完毕',
    who: '后台任务', createdAt: 100, updatedAt: 100, state: 'active' as const, tags: [], fingerprint: 'fp1',
    origin: { topicId: 'top_a', messageId: 'msg_bg_1', url: '#msg_bg_1' }, meta: { authorId: 'background' },
  };
  const index = new AtlasIndex(() => facts);
  try {
    await index.open({ dir, changed() {} });
    await index.rebuild((async function* () { yield doc; })());
    assert.equal((await index.mentions(sysSeed.id, 10)).length, 1);
    // Insert a stored vector row directly to verify in-place upgrade does not rebuild or wipe vectors.
    await index.close();
    const db = new DatabaseSync(join(dir, 'index.db'));
    try {
      const vec = Buffer.from(new Float32Array([1, 0, 0, 0]).buffer);
      db.prepare('INSERT INTO item_vectors (item, model, fingerprint, dim, vector) VALUES (?,?,?,?,?)')
        .run('msg_bg_1', 'stub-model', 'fp1', 4, vec);
    } finally {
      db.close();
    }
    // Reopen with the system plugin marked retired (matching alpha.13 Knowledge facts).
    facts = { people: [{ ...sysSeed, state: 'retired' }], entities: [] };
    await index.open({ dir, changed() {} });
    assert.equal(index.needsRebuild(), false);
    assert.equal(index.catalog().resolve('后台任务', 'person'), undefined);
    assert.equal((await index.mentions(sysSeed.id, 10)).length, 0);
    const verify = new DatabaseSync(join(dir, 'index.db'), { readOnly: true });
    try {
      assert.equal(verify.prepare('SELECT count(*) AS n FROM item_vectors').get()?.n, 1, 'vectors must survive intact');
      const mentionsCount = verify.prepare("SELECT n FROM counts WHERE key='mentions'").get()?.n;
      const mentionsRecount = verify.prepare('SELECT count(*) AS n FROM entity_mentions WHERE first_hit=1').get()?.n;
      assert.equal(mentionsCount, mentionsRecount);
      assert.equal(mentionsRecount, 0);
    } finally {
      verify.close();
    }
  } finally {
    await index.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
