import type { DatabaseSync } from 'node:sqlite';
import type { Services, Topic } from 'hostlet/sdk';

const commandUsage = {
  help: '/help 查看支持的命令',
  where: '/where 查看当前主题',
  topics: '/topics 列出可选主题',
  search: '/search <关键词> 搜索可选主题',
  use: '/use <序号或主题编号> 切换主题',
  new: '/new <标题> 新建并切换主题',
  members: '/members 查看当前主题可点名的成员',
} as const;
type Command = keyof typeof commandUsage;
type RouteHost = {
  topics: Pick<Services['topics'], 'get' | 'list' | 'path' | 'create' | 'update'>;
  a2a: Pick<Services['a2a'], 'worksIn'>;
  members: Pick<Services['members'], 'list' | 'people' | 'canReceive'>;
  config?: Pick<Services['config'], 'get'>;
};

export class RouteStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS im_routes (
        conversation TEXT PRIMARY KEY,
        active_topic TEXT,
        last_choices TEXT NOT NULL DEFAULT '[]'
      );
      CREATE TABLE IF NOT EXISTS im_commands (
        conversation TEXT NOT NULL REFERENCES im_routes(conversation),
        message TEXT NOT NULL,
        command TEXT NOT NULL,
        response TEXT NOT NULL,
        at INTEGER NOT NULL,
        PRIMARY KEY (conversation, message)
      );
    `);
  }

  open(conversation: string, initialTopicId?: string) {
    this.db.prepare('INSERT OR IGNORE INTO im_routes (conversation, active_topic) VALUES (?, ?)')
      .run(conversation, initialTopicId ?? null);
    return new ConversationRoute(this.db, conversation);
  }
}

export class ConversationRoute {
  private readonly db: DatabaseSync;
  private readonly conversation: string;

  constructor(db: DatabaseSync, conversation: string) {
    this.db = db;
    this.conversation = conversation;
  }

  get activeTopicId() {
    return this.db.prepare('SELECT active_topic FROM im_routes WHERE conversation = ?')
      .get(this.conversation)!.active_topic as string | null;
  }

  setChoices(ids: string[]) {
    this.db.prepare('UPDATE im_routes SET last_choices = ? WHERE conversation = ?')
      .run(JSON.stringify(ids), this.conversation);
  }

  choice(position: number): string | undefined {
    const row = this.db.prepare('SELECT last_choices FROM im_routes WHERE conversation = ?').get(this.conversation)!;
    return (JSON.parse(row.last_choices as string) as string[])[position - 1];
  }

  private savepoint<T>(name: 'im_command' | 'im_switch', run: () => T): T {
    this.db.exec('SAVEPOINT ' + name);
    try {
      const result = run();
      this.db.exec('RELEASE ' + name);
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK TO ' + name + '; RELEASE ' + name);
      throw error;
    }
  }

  select<T>(topicId: string, onChange: (previous: string | null) => T): T {
    return this.savepoint('im_switch', () => {
      const previous = this.activeTopicId;
      this.db.prepare('UPDATE im_routes SET active_topic = ? WHERE conversation = ?').run(topicId, this.conversation);
      return onChange(previous);
    });
  }

  command(id: string, command: Command, run: () => string) {
    return this.savepoint('im_command', () => {
      const previous = this.db.prepare('SELECT response FROM im_commands WHERE conversation = ? AND message = ?')
        .get(this.conversation, id);
      if (previous) return previous.response as string;
      const response = run();
      this.db.prepare('INSERT INTO im_commands (conversation, message, command, response, at) VALUES (?, ?, ?, ?, ?)')
        .run(this.conversation, id, command, response, Date.now());
      return response;
    });
  }
}

const CHOICE_LIMIT = 10;
const chooseInSettings = '请机主在插件设置的绑定表中切换当前主题。';

export function discardedRepliesNotice(topic: string, count: number) {
  return count > 0 ? `原主题「${topic}」中 ${count} 条未送达的回信已丢弃。` : '';
}

export class TopicRouter {
  private readonly host: RouteHost;
  private readonly memberId: string;
  private readonly route: ConversationRoute;
  private readonly discard: (oldTopicId: string) => number;

  constructor(host: RouteHost, memberId: string, route: ConversationRoute, discard: (oldTopicId: string) => number) {
    this.host = host;
    this.memberId = memberId;
    this.route = route;
    this.discard = discard;
  }

  get activeTopicId() { return this.route.activeTopicId; }

  private admitted(topic: Topic) {
    return topic.deletedAt === null && topic.archivedAt === null && this.host.a2a.worksIn(topic.id, this.memberId);
  }

  current() {
    const id = this.activeTopicId;
    const topic = id && this.host.topics.get(id);
    return topic && this.admitted(topic) ? topic : undefined;
  }

  private path(topicId: string) {
    return this.host.topics.path(topicId).map(({ title }) => title).join(' › ');
  }

  private choices(query?: string) {
    const terms = query?.toLowerCase().split(/\s+/) ?? [];
    const recent = this.host.topics.list().filter((topic) => this.admitted(topic))
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt);
    const choices: { id: string; path: string }[] = [];
    for (const { id } of recent) {
      const path = this.path(id);
      const label = path.toLowerCase();
      if (!terms.every((term) => label.includes(term))) continue;
      choices.push({ id, path });
      if (choices.length === CHOICE_LIMIT) break;
    }
    this.route.setChoices(choices.map(({ id }) => id));
    if (!choices.length) {
      return query ? '没有匹配的主题。可换个关键词，或发送 /topics 查看最近主题。' : '暂无可选主题，可发送 /new <标题> 新建。';
    }
    const rows = choices.map(({ id, path }, index) => `${index + 1}. ${path}（${id}）`);
    const lines = [query ? '匹配的主题' : '最近活跃的主题', ...rows, '发送 /use <序号或主题编号> 切换。'];
    if (!query) lines.push('发送 /search <关键词> 查找其他主题。');
    return lines.join('\n');
  }

  unavailable(canSwitch = true) {
    return '当前主题不可用。\n' + (canSwitch ? this.choices() : chooseInSettings);
  }

  private where(canSwitch: boolean) {
    const topic = this.current();
    return topic ? `当前主题是「${this.path(topic.id)}」（${topic.id}）` : this.unavailable(canSwitch);
  }

  topicMembers(topicId: string) {
    const { members, a2a } = this.host;
    return [...members.list(), ...members.people()].filter(({ id }) =>
      id !== this.memberId && members.canReceive(id) && a2a.worksIn(topicId, id),
    );
  }

  private memberList() {
    const topic = this.current();
    if (!topic) return this.unavailable();
    const available = this.topicMembers(topic.id);
    if (!available.length) return '当前主题暂无可点名的成员。';
    return ['当前主题可点名的成员', ...available.map(({ name, handle }) => `${name} @${handle}`)].join('\n');
  }

  select(topicId: string, notify?: (notice: string) => void): { ok: boolean; text: string } {
    const topic = this.host.topics.get(topicId);
    if (!topic || !this.admitted(topic)) return { ok: false, text: '所选主题不可用' };
    const path = this.path(topicId);
    if (this.activeTopicId === topicId) return { ok: true, text: `当前主题是「${path}」` };
    return this.route.select(topicId, (previous) => {
      const dropped = previous && discardedRepliesNotice(
        this.path(previous) || this.host.topics.get(previous)?.title || previous, this.discard(previous),
      );
      const text = `已切到「${path}」` + (dropped ? '。' + dropped : '');
      notify?.(text);
      return { ok: true, text };
    });
  }

  /** A recognized command returns a reply for the caller to send directly to the conversation. */
  command(input: { id: string; text: string; canSwitch?: boolean; defaultMember?: string }) {
    const parsed = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(input.text.trim());
    if (!parsed || !Object.hasOwn(commandUsage, parsed[1]!)) return undefined;
    const command = parsed[1] as Command;
    // Check current access before replaying a stored command reply.
    if (input.canSwitch === false) {
      if (command === 'where') return this.where(false);
      if (command === 'help') return [commandUsage.where, chooseInSettings].join('\n');
      return chooseInSettings;
    }

    const argument = parsed[2]?.trim();
    return this.route.command(input.id, command, () => {
      switch (command) {
        case 'help':
          return ['支持的命令', ...Object.values(commandUsage)].join('\n');
        case 'members':
          return this.memberList();
        case 'where':
          return this.where(true);
        case 'topics':
          return this.choices();
        case 'search':
          return argument ? this.choices(argument) : '请发送 /search <关键词>。';
        case 'use': {
          if (!argument) return '请发送 /use <序号或主题编号>。';
          const id = /^\d+$/.test(argument) ? this.route.choice(Number(argument)) : argument;
          const selected = id && this.select(id);
          return selected && selected.ok ? selected.text : '所选主题不可用。\n' + this.choices();
        }
        case 'new': {
          if (!argument) return '请发送 /new <标题>。';
          const { topics, members, config } = this.host;
          const defaultMember = [input.defaultMember, this.current()?.defaultMember, config?.get<string>('settings', 'a2a.defaultMember')]
            .find((id): id is string => !!id && id !== this.memberId && members.canReceive(id));
          const topic = topics.create({ title: argument, defaultMember }, this.memberId);
          // A topic without a chosen member must remain eligible for the host's normal recipient selection.
          if (defaultMember) topics.update(topic.id, { members: [this.memberId, defaultMember] }, this.memberId);
          return this.select(topic.id).text;
        }
      }
    });
  }
}
