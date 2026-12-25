import { randomUUID } from 'node:crypto';
import { memoryDocumentKey, originOf, resolveSource, visibleTo } from 'hostlet/sdk';
import type { Caller, Ctx, MemoryRead, MemoryStatus } from 'hostlet/sdk';
import type { VectorProvider } from './embedding-service.ts';
import { AtlasIndex } from './indexer.ts';
import { Ledger, revise } from './ledger.ts';
import type { Revision } from './ledger.ts';
import { entityId, matchesOrigin, normalized, seed, uniqueNames } from './model.ts';
import type { Entity, EntityNotesScope, EntityType, EntityView, Source, TopicSummary } from './model.ts';

export type Paging = { limit?: number; offset?: number; state?: Revision['state']; id?: string; history?: boolean };
export type EntityArgs = Paging & {
  name?: string; type?: EntityType; aliases?: string[]; summary?: string; query?: string; targetId?: string; baseVersion?: number;
  notesLimit?: number; notesOffset?: number; notesScope?: EntityNotesScope;
};
export type UsageArgs = { id: string; action?: 'inspect' | 'promote' | 'demote'; baseVersion?: number; reason?: string };

const text = (value: string | undefined, name: string): string => {
  const out = value?.trim();
  if (!out) throw new Error(name + '不能为空');
  return out;
};
const page = (limit = 30, max = 100) => Math.max(1, Math.min(limit, max));
const slice = <T>(items: T[], { limit, offset = 0 }: Paging) => items.slice(Math.max(0, offset), Math.max(0, offset) + page(limit));
const fits = (item: Revision, args: Paging) => (!args.id || args.id === item.id) && (args.state ?? (args.id ? item.state : 'active')) === item.state;
const matches = (search: string | undefined, value: string) => !search || normalized(value).includes(normalized(search));
const restOf = ({ automatic: _derived, ...record }: EntityView): Entity => record;
const stale = (record: Revision, args: { baseVersion?: number }) => args.baseVersion !== undefined && args.baseVersion !== record.version;

const levels = ['观察', '经验', '准则'];

// Parse authored content only. A chat deep link identifies one target, not both
// the message and its containing topic. Let the SDK resolve resource addresses.
export function citedIds(content: string) {
  const ids = new Set<string>();
  const refs = /#chat-(top_[\w-]+)(?:\/(msg_[\w-]+))?(?:\?source=([\w%.-]+))?|\b(?:res:topic\/|file:top_)[^\s\x60<>\])]+?\.(?:md|txt)\b|\b(?:page:top_[\w-]+:[\w-]+|topic:top_[\w-]+|(?:note|msg|top)_[\w-]+)/gu;
  for (const [raw, topic, message, source] of content.matchAll(refs)) {
    let key = message ?? topic ?? raw;
    if (source && !message) {
      try {
        const locator = JSON.parse(decodeURIComponent(source));
        if (typeof locator?.resource !== 'string' || !locator.resource.startsWith('res:topic/' + topic + '/')) continue;
        key = locator.resource;
      } catch { continue; }
    }
    const target = memoryDocumentKey(key);
    if (target && 'id' in target) ids.add(target.id);
  }
  return [...ids];
}

export interface KnowledgeMemory {
  get(id: string): Promise<MemoryRead | undefined>;
  status(): Promise<MemoryStatus>;
}

export class Knowledge {
  readonly index: AtlasIndex;
  private readonly ctx: Ctx;
  private readonly memory: KnowledgeMemory;
  private readonly entities: Ledger<Entity>;

  constructor(ctx: Ctx, path: string, memory: KnowledgeMemory, vectors?: VectorProvider) {
    this.ctx = ctx;
    this.memory = memory;
    this.entities = new Ledger(path, 'entities');
    this.index = new AtlasIndex(() => {
      const members = ctx.get('members');
      const people: EntityView[] = [
        ...members.people().map((person) =>
          seed('person', person.id, person.name, [person.handle, '@' + person.handle])),
        ...members.list().map((member) => ({
          ...seed('person', member.id, member.name, [member.handle, '@' + member.handle]),
          // System utility plugins (non-persona) stay retired so their names block
          // automatic person extraction without polluting active person views.
          ...(member.kind === 'plugin' && !member.persona ? { state: 'retired' as const } : {}),
        })),
      ];
      return { people, entities: [...this.entities.latest.values()] };
    }, vectors);
  }

  private async sourceExists(source: Source): Promise<boolean> {
    const original = resolveSource(source);
    if (!original) return false;
    const current = await this.memory.get(original.id);
    return matchesOrigin(current, original.origin);
  }

  async usage({ id, action = 'inspect', baseVersion, reason }: UsageArgs, caller: Caller) {
    const notes = this.ctx.when('notes');
    const note = id.startsWith('note_') ? notes?.read(id) : undefined;
    if (action !== 'inspect') {
      if (!note || !notes) throw new Error('没有这条笔记');
      if (baseVersion === undefined || !reason?.trim()) throw new Error('请提供当前版本和复用验证、反例或适用条件变化的依据');
      if (note.version !== baseVersion) return { conflict: true, note };
    }
    const { citations, ...counts } = await this.index.consumption(id, note?.version);
    if (!note || !notes) return { id, counts };

    const tags = note.tags.filter(tag => levels.includes(tag));
    const level = tags[0] ?? levels[0]!;
    const position = levels.indexOf(level);
    const archived = note.topicId ? this.ctx.get('topics').get(note.topicId)?.archivedAt != null : false;
    const active = note.state === 'active' && !archived && !note.replacedBy && tags.length <= 1;
    const citedBy = citations.find(source => {
      const message = this.ctx.get('messages').get(source);
      return message && visibleTo(message.visibility, caller.member?.id) && citedIds(message.content).includes(id);
    });
    const source = note.source;
    const promote = active && citedBy && source?.topicId && await this.sourceExists({ ...source, topicId: source.topicId })
      ? levels[position + 1] : undefined;
    const demote = active ? levels[position - 1] : undefined;
    if (action === 'inspect') return { id, counts, version: note.version, level, citedBy, promote, demote };

    const next = action === 'promote' ? promote : demote;
    if (!next) throw new Error('请核对笔记状态、层级、出处及当前版本的明确引用');
    const actor = caller.member ?? this.ctx.get('members').owner();
    const evidenceId = action === 'promote' ? citedBy : caller.messageId;
    return notes.update(id, {
      baseVersion, tags: [...note.tags.filter(tag => !levels.includes(tag)), next],
      reason: `@${actor.handle} ${level} → ${next} · ${reason!.trim()}${evidenceId ? ' · ' + evidenceId : ''}`,
    });
  }

  private entity(key: string | undefined): EntityView {
    const id = text(key, '实体编号或名称');
    const catalog = this.index.catalog();
    const found = catalog.get(id) ?? catalog.resolve(id);
    if (!found) throw new Error('没有这个实体 ' + id);
    return found;
  }

  private topicSummaries(targetId: string): TopicSummary[] {
    const topics = this.ctx.get('topics');
    const members = this.ctx.get('members');
    const catalog = this.index.catalog();
    const result: TopicSummary[] = [];
    for (const topic of topics.list()) {
      if (!topic.defaultMember) continue;
      const member = members.get(topic.defaultMember);
      if (!member || member.kind !== 'plugin' || !member.persona) continue;
      if (catalog.resolve(entityId('person', member.id), 'person')?.id !== targetId) continue;
      const summary = topics.summary(topic.id).trim();
      const origin = summary ? originOf({ topicId: topic.id, doc: 'summary.md' }) : originOf({ topicId: topic.id });
      result.push({
        topicId: topic.id,
        title: topic.title,
        path: topics.path(topic.id).map((node) => node.title),
        summary,
        url: origin.url,
        archived: topic.archivedAt != null,
        lastActiveAt: topic.lastActiveAt,
      });
    }
    result.sort((a, b) => b.lastActiveAt - a.lastActiveAt || a.topicId.localeCompare(b.topicId));
    return result;
  }

  listEntities(args: EntityArgs) {
    const matchesQuery = (entity: EntityView) => [entity.name, ...entity.aliases, entity.summary].some((label) => matches(args.query, label));
    const records = [...this.index.catalog().entities.values()].filter((entity) =>
      !(entity.automatic && entity.state === 'retired')
      && fits(entity, args) && (!args.type || args.type === entity.type) && matchesQuery(entity));
    records.sort((a, b) => Number(a.automatic) - Number(b.automatic) || a.name.localeCompare(b.name, 'zh-CN') || a.id.localeCompare(b.id));
    return { total: records.length, items: slice(records, args) };
  }

  async getEntity(args: EntityArgs) {
    const found = this.entity(args.id ?? args.name ?? args.query);
    const catalog = this.index.catalog();
    const canonical = catalog.resolve(found.id);
    const id = canonical?.id ?? found.id;
    const isPerson = (canonical ?? found).type === 'person';
    const [mentions, notes] = await Promise.all([
      this.index.mentions(id, page(args.limit ?? 8, 30)),
      isPerson
        ? this.index.entityNotes(id, {
          limit: page(args.notesLimit ?? 20, 200),
          offset: Math.max(0, args.notesOffset ?? 0),
          scope: args.notesScope ?? 'all',
        })
        : Promise.resolve(undefined),
    ]);
    return {
      ...found,
      ...(canonical && canonical.id !== found.id ? { canonical } : {}),
      ...(isPerson ? { topicSummaries: this.topicSummaries(id), notes } : {}),
      mentions,
      ...(args.history ? { history: this.entities.history(found.id) } : {}),
    };
  }

  async saveEntity(args: EntityArgs) {
    const base = args.id ? this.entity(args.id) : args.name ? this.index.catalog().resolve(args.name, args.type) : undefined;
    if (base && stale(base, args)) return { conflict: true, record: base };
    if (base?.mergedInto) throw new Error('请修改合并后的实体');
    const name = text(args.name ?? base?.name, '实体名称');
    const type = args.type ?? base?.type;
    if (!type) throw new Error('请选择实体类型');
    const aliases = uniqueNames(args.aliases ?? base?.aliases ?? []).filter((alias) => normalized(alias) !== normalized(name));
    const record: Entity = { ...revise(base, base?.id ?? 'ae_' + randomUUID(), args.state ?? base?.state ?? 'active'),
      name, type, aliases, summary: args.summary?.trim() ?? base?.summary ?? '' };
    this.entities.append(record);
    await this.index.factsChanged();
    return { conflict: false, record };
  }

  async mergeEntity(args: EntityArgs) {
    const source = this.entity(args.id), target = this.entity(args.targetId);
    if (source.id === target.id || source.state !== 'active' || target.state !== 'active' || source.type !== target.type) {
      throw new Error('请选择同一类型的两个不同的有效实体');
    }
    if (stale(source, args)) return { conflict: true, record: source };
    const aliases = uniqueNames([...target.aliases, source.name, ...source.aliases]).filter((alias) => normalized(alias) !== normalized(target.name));
    const record: Entity = { ...restOf(target), ...revise(target, target.id, 'active'), aliases, summary: target.summary || source.summary };
    this.entities.append(record, { ...restOf(source), ...revise(source, source.id, 'retired'), mergedInto: target.id });
    await this.index.factsChanged();
    return { conflict: false, record };
  }

  async overview() {
    const stats = await this.index.overview();
    const status = await this.memory.status();
    return { ...stats, engineId: status.engineId, counts: status.counts, sync: status.sync };
  }
}
