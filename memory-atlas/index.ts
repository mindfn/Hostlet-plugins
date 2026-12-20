import { fileURLToPath } from 'node:url';
import { mountMemoryPlugin, visibleTo } from 'hostlet/sdk';
import type { Caller, Ctx, ExternalPluginContext, Home, MemoryPluginHandle, Op, Plugin, Schema } from 'hostlet/sdk';
import { EmbeddingService } from './src/embedding-service.ts';
import { Knowledge, citedIds } from './src/knowledge.ts';
import type { EntityArgs, EventArgs, Paging, ProfileArgs, UsageArgs } from './src/knowledge.ts';
import { dimensions, entityTypes, eventKinds } from './src/model.ts';

const api = '/api/memory-atlas';
const string = { type: 'string' } as const;
const integer = { type: 'integer' } as const;
const boolean = { type: 'boolean' } as const;
const enumeration = (values: readonly string[]): Schema => ({ type: 'string', enum: [...values] });
const object = (properties: Record<string, Schema>, required: string[] = []): Schema =>
  ({ type: 'object', properties, required, additionalProperties: false });
const strings = { type: 'array', items: string } as const;
const source = object({ topicId: string, messageId: string, doc: string }, ['topicId']);
const paging = { id: string, state: enumeration(['active', 'retired']), limit: integer, offset: integer, history: boolean };
const revision = { state: paging.state, baseVersion: integer, reason: string };
const entityFields = { name: string, type: enumeration(entityTypes), aliases: strings, summary: string, state: paging.state, baseVersion: integer };
const profileFields = { subject: string, dimension: enumeration(dimensions), text: string, source, ...revision };
const eventFields = { kind: enumeration(eventKinds), title: string, summary: string, who: string, entities: strings, at: integer, source, ...revision };
const eventFilters = { kind: eventFields.kind, who: string, entity: string, topicId: string, since: string, until: string };
const requiredId = (args: { id?: string }) => { if (!args.id?.trim()) throw new Error('请提供编号'); };
const compact = (args: Paging): Paging => ({ ...args, limit: Math.max(1, Math.min(12, args.limit ?? 6)) });
const snippet = (text: string, max = 320) => text.length > max ? text.slice(0, max - 1) + '…' : text;

function registerOperations(ctx: Ctx, memory: MemoryPluginHandle, atlas: Knowledge, embed: EmbeddingService) {
  const entry = ctx.get('entry');
  const plugin = ctx.name;
  ctx.effect(entry.group('memory_atlas', '认知图谱、人物画像、实体、事件与本地嵌入模型'));
  const op = (name: string, route: Op['http'], about: string, input: Schema, run: Op['run'], agent?: Op['agent']) =>
    ctx.effect(entry.op({
      name: 'memory_atlas.' + name,
      agent,
      http: route,
      about,
      input,
      run: (args, caller) => memory.withReady(() => run(args, caller)),
    }));

  op('overview', ['GET', api + '/overview'], '查看索引覆盖、知识统计及引用健康度。', object({}), () => atlas.overview());
  op('consumption', ['POST', api + '/consumption'],
    '查文档的检索命中、主动读取、引用次数和笔记升降级建议。验证复用后 promote，有反例或条件变化时 demote，须传 baseVersion 和 reason。',
    object({ id: string, action: enumeration(['inspect', 'promote', 'demote']), baseVersion: integer, reason: string }, ['id']),
    (args: UsageArgs, caller) => atlas.usage(args, caller), true);
  op('embed_preview', ['GET', api + '/embed/preview'], '查看本机环境和可用的语义模型。', object({}), () => embed.preview());
  op('embed_configure', ['POST', api + '/embed/configure'], '在语义模型停用时选择模型并按需安装。',
    object({ model: string, install: boolean }, ['model']),
    ({ model, install }: { model: string; install?: boolean }) => embed.configure(model, install));
  op('embed_model', ['POST', api + '/embed/model/:action'], '安装、启动、停止或卸载本地嵌入模型。',
    object({ action: enumeration(['install', 'start', 'stop', 'uninstall']) }, ['action']),
    ({ action }: { action: 'install' | 'start' | 'stop' | 'uninstall' }) =>
      embed.action(action, () => atlas.index.stopVectorFill()));

  op('entities', ['GET', api + '/entities'], '浏览实体，提供编号时附带提及和关联知识。', object({ ...paging, query: string, type: entityFields.type }),
    (args: EntityArgs) => args.id ? atlas.getEntity(args) : atlas.listEntities(args));
  op('entity_add', ['POST', api + '/entities'], '登记实体与别名。', object(entityFields, ['name', 'type']), (args: EntityArgs) => atlas.saveEntity(args));
  op('entity_update', ['PATCH', api + '/entities/:id'], '更新实体与别名，或将其退役。', object({ id: string, ...entityFields }, ['id']), (args: EntityArgs) => atlas.saveEntity(args));
  op('entity_merge', ['POST', api + '/entities/merge'], '将同义实体及其提及归并到目标。', object({ id: string, targetId: string, baseVersion: integer }, ['id', 'targetId']),
    (args: EntityArgs) => atlas.mergeEntity(args));

  op('profiles', ['GET', api + '/profiles'], '按人物、维度、状态或编号浏览画像。', object({ ...paging, subject: string, dimension: profileFields.dimension }),
    (args: ProfileArgs) => atlas.listProfiles(args));
  op('profile_add', ['POST', api + '/profiles'], '从有效出处登记画像。', object(profileFields, ['subject', 'dimension', 'text', 'source']),
    (args: ProfileArgs, caller) => atlas.saveProfile(args, caller));
  op('profile_update', ['PATCH', api + '/profiles/:id'], '修订或退役画像，支持按版本修改。', object({ id: string, ...profileFields }, ['id']),
    (args: ProfileArgs, caller) => atlas.saveProfile(args, caller));

  op('events', ['GET', api + '/events'], '按类型、人物、实体、主题或时间回放事件。', object({ ...paging, ...eventFilters, includeFilters: boolean }),
    (args: EventArgs) => atlas.listEvents(args));
  op('event_add', ['POST', api + '/events'], '从有效出处登记一条认知事件。', object(eventFields, ['kind', 'title', 'summary', 'source']),
    (args: EventArgs, caller) => atlas.saveEvent(args, caller));
  op('event_update', ['PATCH', api + '/events/:id'], '修订或退役事件，支持按版本修改。', object({ id: string, ...eventFields }, ['id']),
    (args: EventArgs, caller) => atlas.saveEvent(args, caller));

  op('graph', ['GET', api + '/graph'], '浏览关系图，支持以实体或文档为中心展开一至两跳。',
    object({ focus: string, depth: { type: 'integer', enum: [1, 2] }, limit: integer }),
    ({ focus, depth = 1, limit = 48 }: { focus?: string; depth?: number; limit?: number }) =>
      atlas.index.graph(focus?.trim(), depth, Math.min(120, Math.max(1, limit))));

  // Route-backed declarations give HTTP and MCP one schema check and the same authenticated caller.
  const tool = (name: string, about: string, input: Schema, run: (args: any, caller: Caller) => unknown) =>
    ctx.effect(entry.op({
      name: 'memory_atlas.' + name,
      about,
      input,
      http: ['POST', api + '/tools/' + name],
      agent: true,
      tool: { name, server: plugin, plugin },
      run: (args, caller) => memory.withReady(() => run(args, caller)),
    }));

  tool('atlas_entity', '查实体、别名和出处，或登记、修改、合并、退役实体。', object({
    action: enumeration(['get', 'list', 'upsert', 'merge', 'retire']), ...paging, ...entityFields, query: string, targetId: string,
  }, ['action']), async (args: EntityArgs & { action: string }) => {
    switch (args.action) {
      case 'get': {
        const result = await atlas.getEntity({ ...args, limit: 6 });
        return { ...result, profileItems: result.profileItems.slice(0, 5).map((p) => ({ ...p, text: snippet(p.text) })),
          events: result.events.slice(0, 5).map((e) => ({ ...e, summary: snippet(e.summary) })) };
      }
      case 'list': {
        const result = atlas.listEntities({ ...args, ...compact(args) });
        return { ...result, items: result.items.map((e) => ({ ...e, summary: snippet(e.summary) })) };
      }
      case 'merge': return atlas.mergeEntity(args);
      case 'retire': requiredId(args); return atlas.saveEntity({ ...args, state: 'retired' });
      default: return atlas.saveEntity(args);
    }
  });

  tool('atlas_profile', '读、添加、按版本修订或退役画像。添加时引用当前对话或提供明确出处。', object({
    action: enumeration(['list', 'add', 'update', 'retire']), ...paging, ...profileFields,
  }, ['action']), (args: ProfileArgs & { action: string }, caller) => {
    if (args.action === 'list') {
      const result = atlas.listProfiles({ ...args, ...compact(args) });
      return args.id ? result : { ...result, items: result.items.map((p) => ({ ...p, text: snippet(p.text) })) };
    }
    if (args.action === 'add') return atlas.saveProfile({ ...args, id: undefined }, caller);
    requiredId(args);
    return atlas.saveProfile({ ...args, ...(args.action === 'retire' ? { state: 'retired' } : {}) }, caller);
  });

  tool('atlas_event', '回放、登记、按版本修订或退役事件。登记时引用对话或提供明确出处。', object({
    action: enumeration(['list', 'add', 'update', 'retire']), ...paging, ...eventFields, ...eventFilters,
  }, ['action']), (args: EventArgs & { action: string }, caller) => {
    if (args.action === 'list') {
      const result = atlas.listEvents({ ...args, ...compact(args) });
      return args.id ? result : { ...result, items: result.items.map((e) => ({ ...e, summary: snippet(e.summary) })) };
    }
    if (args.action === 'add') return atlas.saveEvent({ ...args, id: undefined }, caller);
    requiredId(args);
    return atlas.saveEvent({ ...args, ...(args.action === 'retire' ? { state: 'retired' } : {}) }, caller);
  });
}

export default function memoryAtlas(home: Home, ext: ExternalPluginContext): Plugin {
  return {
    name: 'memory-atlas',
    title: '认知图谱记忆',
    about: '从出处组织人物画像、实体别名、事件时间线和文档关系，装好本地模型后叠加语义混合检索。',
    group: '给成员的工具',
    icon: 'memory',
    async start(ctx) {
      const embed = await EmbeddingService.create(ctx, home, ext);
      let atlas!: Knowledge;
      const memory = mountMemoryPlugin(ctx, {
        dir: home.path('data', ext.id, 'index'),
        onRead: (action, ids, actor) => {
          // memory_get can finish while the projection is being built. Queue the
          // write behind that sync without delaying the member's read.
          const at = Date.now();
          return memory.withReady(() => atlas.index.consume({
            action, actor, at, items: Object.fromEntries(ids.map(id => [id, null])),
          }));
        },
        skillsDir: fileURLToPath(new URL('./skills', import.meta.url)),
        engine: (corpus) => {
          atlas = new Knowledge(ctx, home.path('data', ext.id), {
            get: (id) => corpus.read(id),
            status: () => memory.service.status(),
          }, embed);
          return atlas.index;
        },
      });
      ctx.on('message.appended', ({ message }) => {
        if (message.terminal || message.from.kind !== 'member' || ctx.get('members').get(message.from.id)?.kind !== 'agent'
          || !visibleTo(message.visibility, null)) return;
        const ids = citedIds(message.content).filter(id => id !== message.id);
        if (!ids.length) return;
        // Read note versions before yielding. A subsequent edit can already be
        // queued by the time the SDK has flushed and the worker handles this batch.
        const notes = ctx.when('notes');
        const items = Object.fromEntries(ids.map(id => [id, id.startsWith('note_') ? notes?.get(id)?.version ?? null : null]));
        void memory.withReady(() => atlas.index.consume({
          action: 'cite', actor: message.from.id, items, at: message.createdAt, source: message.id,
        })).catch(error => ctx.runtime.onError('Atlas citation', error));
      });
      ctx.on('members.changed', () => atlas.index.factsChanged());
      ctx.effect(ctx.get('entry').files('/memory-ui/', fileURLToPath(new URL('./web', import.meta.url))));
      registerOperations(ctx, memory, atlas, embed);
    },
  };
}
