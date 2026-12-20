import { randomUUID } from 'node:crypto';
import { memoryDocumentKey, resolveSource, visibleTo } from 'hostlet/sdk';
import type { Caller, Ctx, MemoryRead, MemoryStatus } from 'hostlet/sdk';
import type { Directory } from './catalog.ts';
import type { VectorProvider } from './embedding-service.ts';
import { AtlasIndex } from './indexer.ts';
import { Ledger, revise } from './ledger.ts';
import type { Revision } from './ledger.ts';
import { matchesOrigin, normalized, seed, uniqueNames, unregisteredPerson } from './model.ts';
import type { Dimension, Entity, EntityType, EntityView, EventKind, Profile, Source, TimelineEvent } from './model.ts';

export type Paging = { limit?: number; offset?: number; state?: Revision['state']; id?: string; history?: boolean };
export type EntityArgs = Paging & { name?: string; type?: EntityType; aliases?: string[]; summary?: string; query?: string; targetId?: string; baseVersion?: number };
export type UsageArgs = { id: string; action?: 'inspect' | 'promote' | 'demote'; baseVersion?: number; reason?: string };
export type ProfileArgs = Paging & { subject?: string; dimension?: Dimension; text?: string; source?: Source; baseVersion?: number; reason?: string };
export type EventArgs = Paging & { kind?: EventKind; title?: string; summary?: string; who?: string; entities?: string[]; entity?: string; topicId?: string;
  source?: Source; at?: number; since?: string; until?: string; baseVersion?: number; reason?: string; includeFilters?: boolean };

const text = (value: string | undefined, name: string): string => {
  const out = value?.trim();
  if (!out) throw new Error(name + '不能为空');
  return out;
};
const page = (limit = 30, max = 100) => Math.max(1, Math.min(limit, max));
const slice = <T>(items: T[], { limit, offset = 0 }: Paging) => items.slice(Math.max(0, offset), Math.max(0, offset) + page(limit));
const latest = <T extends Revision>(a: T, b: T) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id);
const newest = (a: TimelineEvent, b: TimelineEvent) => b.at - a.at || a.id.localeCompare(b.id);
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

function date(value: string | undefined, inclusiveEnd = false): number | undefined {
  if (value === undefined) return undefined;
  const at = Date.parse(value);
  if (!Number.isFinite(at)) throw new Error('日期请使用 YYYY-MM-DD 或 ISO 时间');
  return inclusiveEnd && /^\d{4}-\d{2}-\d{2}$/.test(value) ? at + 86_400_000 - 1 : at;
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
  private readonly profiles: Ledger<Profile>;
  private readonly events: Ledger<TimelineEvent>;

  constructor(ctx: Ctx, path: string, memory: KnowledgeMemory, vectors?: VectorProvider) {
    this.ctx = ctx;
    this.memory = memory;
    this.entities = new Ledger(path, 'entities');
    this.profiles = new Ledger(path, 'profiles');
    this.events = new Ledger(path, 'events');
    this.index = new AtlasIndex(() => ({
      people: ctx.get('members').list().map((member) => seed('person', member.id, member.name, [member.handle, '@' + member.handle])),
      entities: [...this.entities.latest.values()], profiles: [...this.profiles.latest.values()], events: [...this.events.latest.values()],
    }), vectors);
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

  private async source(input: Source | undefined, caller: Caller & { messageId?: string }): Promise<Source> {
    let source = input;
    if (!source && caller.topicId && caller.messageId) {
      source = { topicId: caller.topicId, messageId: caller.messageId };
    }
    if (!source || !(await this.sourceExists(source))) throw new Error('请选择有效出处：主题编号及其中的消息编号或文件路径');
    return source;
  }

  private entity(key: string | undefined): EntityView {
    const id = text(key, '实体编号或名称');
    const catalog = this.index.catalog();
    const found = catalog.get(id) ?? catalog.resolve(id);
    if (!found) throw new Error('没有这个实体 ' + id);
    return found;
  }

  listEntities(args: EntityArgs) {
    const matchesQuery = (entity: EntityView) => [entity.name, ...entity.aliases, entity.summary].some((label) => matches(args.query, label));
    const records = [...this.index.catalog().entities.values()].filter((entity) =>
      fits(entity, args) && (!args.type || args.type === entity.type) && matchesQuery(entity));
    records.sort((a, b) => Number(a.automatic) - Number(b.automatic) || a.name.localeCompare(b.name, 'zh-CN') || a.id.localeCompare(b.id));
    return { total: records.length, items: slice(records, args) };
  }

  async getEntity(args: EntityArgs) {
    const found = this.entity(args.id ?? args.name ?? args.query);
    const catalog = this.index.catalog();
    const canonical = catalog.resolve(found.id);
    const id = canonical?.id ?? found.id;
    const profiles = this.listProfiles({ subject: id, limit: 8 });
    const events = this.listEvents({ entity: id, limit: 8 });
    return { ...found, ...(canonical && canonical.id !== found.id ? { canonical } : {}),
      profiles: profiles.total, profileItems: profiles.items, events: events.items, mentions: await this.index.mentions(id, page(args.limit ?? 8, 30)),
      ...(args.history ? { history: this.entities.history(found.id) } : {}) };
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

  private sameEntity(a: string, b: string, person = false): boolean {
    const catalog = this.index.catalog(), type = person ? 'person' : undefined;
    const first = catalog.resolve(a, type)?.id;
    const second = catalog.resolve(b, type)?.id;
    return first && second ? first === second : normalized(a) === normalized(b);
  }

  private personKey(name: string): string {
    const person = this.index.catalog().resolve(name, 'person');
    if (!person) return name;
    // A person introduced only by their name must keep that name for future projections.
    return person.automatic && unregisteredPerson(person.name).id === person.id ? person.name : person.id;
  }

  listProfiles(args: ProfileArgs) {
    const catalog = this.index.catalog();
    const rows = [...this.profiles.latest.values()].filter((profile) => fits(profile, args) &&
      (!args.subject || this.sameEntity(profile.subject, args.subject, true)) && (!args.dimension || args.dimension === profile.dimension)).sort(latest);
    return { total: rows.length, items: slice(rows, args).map((profile) => ({ ...profile, origin: this.index.origin(profile.id),
      subjectName: catalog.resolve(profile.subject, 'person')?.name ?? profile.subject,
      ...(args.id && args.history ? { history: this.profiles.history(profile.id) } : {}),
    })) };
  }

  async saveProfile(args: ProfileArgs, caller: Caller) {
    const base = args.id ? this.profiles.latest.get(args.id) : undefined;
    if (args.id && !base) throw new Error('没有这条画像');
    if (base && stale(base, args)) return { conflict: true, record: base };
    const subject = text(args.subject ?? base?.subject, '人物');
    const dimension = args.dimension ?? base?.dimension;
    if (!dimension) throw new Error('请选择画像维度');
    const record: Profile = { ...revise(base, base?.id ?? 'atlas_profile_' + randomUUID(), args.state ?? base?.state ?? 'active'),
      subject: this.personKey(subject),
      dimension, text: text(args.text ?? base?.text, '画像内容'),
      source: args.source || !base ? await this.source(args.source, caller) : base.source, reason: args.reason ?? base?.reason };
    this.profiles.append(record);
    await this.index.factsChanged();
    return { conflict: false, record };
  }

  private eventFilters(events: TimelineEvent[], catalog: Directory) {
    const entities = new Map<string, { id: string; label: string; sub?: string }>();
    const topicIds = new Set<string>();
    for (const event of events) {
      topicIds.add(event.source.topicId);
      for (const value of [event.who, ...event.entities]) {
        const entity = catalog.resolve(value) ?? catalog.get(value);
        const id = entity?.id ?? value;
        entities.set(id, { id, label: entity?.name ?? value, sub: entity?.aliases.join('、') });
      }
    }
    return { entities: [...entities.values()].sort((a, b) => a.label.localeCompare(b.label, 'zh-CN')), topicIds: [...topicIds] };
  }

  listEvents(args: EventArgs) {
    const since = date(args.since), until = date(args.until, true), catalog = this.index.catalog();
    if (since !== undefined && until !== undefined && since > until) throw new Error('起始时间要早于结束时间');
    const events = [...this.events.latest.values()];
    const rows = events.filter((event) => fits(event, args) && (!args.kind || args.kind === event.kind) &&
      (!args.who || this.sameEntity(event.who, args.who, true)) &&
      (!args.entity || [event.who, ...event.entities].some((entity) => this.sameEntity(entity, args.entity!))) &&
      (!args.topicId || args.topicId === event.source.topicId) && (since === undefined || event.at >= since) && (until === undefined || event.at <= until)).sort(newest);
    return { total: rows.length, items: slice(rows, args).map((event) => ({ ...event, origin: this.index.origin(event.id),
      whoName: catalog.resolve(event.who, 'person')?.name ?? event.who,
      entityNames: event.entities.map((id) => (catalog.resolve(id) ?? catalog.get(id))?.name ?? id),
      ...(args.id && args.history ? { history: this.events.history(event.id) } : {}),
    })), ...(args.includeFilters ? { filters: this.eventFilters(events, catalog) } : {}) };
  }

  async saveEvent(args: EventArgs, caller: Caller) {
    const base = args.id ? this.events.latest.get(args.id) : undefined;
    if (args.id && !base) throw new Error('没有这个事件');
    if (base && stale(base, args)) return { conflict: true, record: base };
    const kind = args.kind ?? base?.kind;
    if (!kind) throw new Error('请选择事件类型');
    const catalog = this.index.catalog();
    const who = text(args.who ?? base?.who ?? caller.member?.name ?? this.ctx.get('members').owner().name, '当事人');
    const entities = args.entities ? uniqueNames(args.entities).map((name) => {
      const target = catalog.resolve(name);
      if (!target) throw new Error('请先登记关联实体 ' + name);
      return target.id;
    }) : base?.entities ?? [];
    const at = args.at ?? base?.at ?? Date.now();
    if (Math.abs(at) > 8_640_000_000_000_000) throw new Error('事件时间超出日期范围');
    const record: TimelineEvent = { ...revise(base, base?.id ?? 'atlas_event_' + randomUUID(), args.state ?? base?.state ?? 'active'),
      kind, title: text(args.title ?? base?.title, '事件标题'), summary: text(args.summary ?? base?.summary, '事件摘要'),
      who: this.personKey(who), entities: [...new Set(entities)], at,
      source: args.source || !base ? await this.source(args.source, caller) : base.source, reason: args.reason ?? base?.reason };
    this.events.append(record);
    await this.index.factsChanged();
    return { conflict: false, record };
  }

  async overview() {
    const stats = await this.index.overview();
    const status = await this.memory.status();
    const missingSources = [];
    for (const item of [...this.profiles.latest.values(), ...this.events.latest.values()]) {
      if (item.state === 'active' && !(await this.sourceExists(item.source))) {
        missingSources.push({ id: item.id, title: 'subject' in item ? item.text.slice(0, 80) : item.title, source: item.source });
      }
    }
    return { ...stats, engineId: status.engineId, counts: status.counts, sync: status.sync,
      missingSources, recentProfiles: this.listProfiles({ limit: 3 }).items, recentEvents: this.listEvents({ limit: 3 }).items };
  }
}
