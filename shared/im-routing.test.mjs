import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { RouteStore, TopicRouter } from './im-routing.mts';

test('replays commands, keeps numbered choices stable, and revalidates admission', () => {
  using db = new DatabaseSync(':memory:');
  const topics = new Map();
  const make = (id, title, lastActiveAt) => {
    topics.set(id, { id, title, lastActiveAt, deletedAt: null, archivedAt: null });
    return topics.get(id);
  };
  const old = make('old', '先前主题', 1);
  const recent = make('recent', '最近主题', 3);
  const other = make('other', '另一主题', 2);
  const denied = make('denied', '不可访问', 4);
  const discarded = [];
  const host = {
    topics: {
      get: (id) => topics.get(id),
      list: () => [...topics.values()],
      path: (id) => topics.has(id) ? [topics.get(id)] : [],
      create: ({ title, routing, members }, by) => {
        const topic = make('new', title, 10);
        Object.assign(topic, { routing, members, by });
        return topic;
      },
      update: (id, patch) => Object.assign(topics.get(id), patch),
    },
    a2a: { worksIn: (id, member) => topics.get(id)?.members?.includes(member) ?? true },
    members: { canReceive: (id) => id === 'agent' },
  };
  const start = () => new TopicRouter(host, 'im-member', new RouteStore(db).open('conversation', old.id), (id) => {
    discarded.push(id);
    return 2;
  });
  denied.members = ['different-member'];
  let router = start();
  const command = (id, text, options) => router.command({ id, text, ...options });
  assert.match(command('where', '/where'), /先前主题/);
  assert.match(command('list', '/topics'), /1\. 最近主题[\s\S]*2\. 另一主题/);
  assert.doesNotMatch(command('list', '/topics'), /不可访问/);
  other.lastActiveAt = 6;
  const reply = command('use', '/use 1');
  assert.equal(reply, '已切到「最近主题」。原主题「先前主题」中 2 条未送达的回信已丢弃。');
  assert.deepEqual(discarded, [old.id]);
  router = start();
  assert.equal(router.current().id, recent.id);
  assert.equal(command('use', '/use 1'), reply);
  assert.deepEqual(discarded, [old.id]);
  recent.archivedAt = Date.now();
  assert.equal(router.current(), undefined);
  assert.match(command('unavailable', '/where'), /当前主题不可用。\n最近活跃的主题/);
  assert.match(command('denied', '/use denied'), /所选主题不可用/);
  assert.equal(command('normal', '/useful'), undefined);
  assert.match(command('new', '/new 新的主题', { defaultMember: 'agent' }), /已切到「新的主题」/);
  assert.deepEqual(router.current().members, ['im-member', 'agent']);
  assert.deepEqual(router.current().routing, { mode: 'fix', target: 'agent' });
  assert.equal(router.current().by, 'im-member');
  assert.equal(db.prepare('SELECT count(*) AS n FROM im_commands').get().n, 6);
});

test('searches all selectable topics by title and path and updates the numbered choices', () => {
  using db = new DatabaseSync(':memory:');
  const make = (id, title, lastActiveAt, fields = {}) => ({ id, title, lastActiveAt, deletedAt: null, archivedAt: null, ...fields });
  const parent = make('parent', '连接器', 0);
  const child = (id, title, lastActiveAt, fields) => make(id, title, lastActiveAt, { parentId: parent.id, ...fields });
  const topics = new Map([
    parent,
    child('older-match', 'Feishu 文档', 1),
    child('recent-match', 'Feishu 联调', 2),
    child('archived', 'Feishu 已归档', 20, { archivedAt: 1 }),
    child('deleted', 'Feishu 已删除', 20, { deletedAt: 1 }),
    child('denied', 'Feishu 不可访问', 20),
    ...Array.from({ length: 12 }, (_, i) => make('unrelated-' + i, '无关主题 ' + i, 3 + i)),
  ].map((topic) => [topic.id, topic]));
  const host = {
    topics: {
      get: (id) => topics.get(id),
      list: () => [...topics.values()],
      path: (id) => topics.get(id).parentId === parent.id ? [parent, topics.get(id)] : [topics.get(id)],
    },
    a2a: { worksIn: (id) => id !== 'denied' },
  };
  const route = new RouteStore(db).open('searcher');
  const router = new TopicRouter(host, 'im-member', route, () => 0);
  const command = (id, text) => router.command({ id, text });
  assert.doesNotMatch(command('recent-list', '/topics'), /Feishu/);
  assert.equal(command('empty', '/search   '), '请发送 /search <关键词>。');
  const matches = command('search', '/search 连接器  fEiShU');
  assert.match(matches, /^匹配的主题\n1\. 连接器 › Feishu 联调（recent-match）\n2\. 连接器 › Feishu 文档（older-match）\n发送 \/use/);
  assert.equal(route.activeTopicId, null);
  assert.equal(command('use', '/use 2'), '已切到「连接器 › Feishu 文档」');
  assert.match(command('latest', '/topics'), /^最近活跃的主题\n1\. 无关主题/);
  assert.match(command('single', '/search 联调'), /^匹配的主题\n1\. 连接器 › Feishu 联调（recent-match）\n发送 \/use/);
  assert.equal(command('switch', '/use 1'), '已切到「连接器 › Feishu 联调」');
  assert.equal(route.activeTopicId, 'recent-match');
  assert.equal(command('same', '/use recent-match'), '当前主题是「连接器 › Feishu 联调」');
  const many = command('many', '/search 无关');
  assert.equal(many.match(/^\d+\. /gm).length, 10);
  assert.match(command('none', '/search 找不到'), /^没有匹配的主题/);
  assert.equal(route.choice(1), undefined);
  assert.equal(command('search', '/search 连接器  fEiShU'), matches);
  assert.equal(route.choice(1), undefined);
  assert.equal(command('ordinary', '/searching'), undefined);
});

test('settings-managed conversations only see their current topic and settings guidance', () => {
  using db = new DatabaseSync(':memory:');
  const topic = { id: 'bound', title: '已绑定主题', deletedAt: null, archivedAt: null };
  const host = {
    topics: {
      get: () => topic,
      path: () => [topic],
      list: () => assert.fail('settings-managed conversations cannot enumerate topics'),
      create: () => assert.fail('settings-managed conversations cannot create topics'),
    },
    a2a: { worksIn: () => true },
    members: { list: () => assert.fail('settings-managed conversations cannot enumerate members') },
  };
  const route = new RouteStore(db).open('manual-conversation', topic.id);
  route.command('list', 'topics', () => 'previous topic choices');
  route.command('search', 'search', () => 'previous search results');
  const router = new TopicRouter(host, 'im-member', route, () => assert.fail('topic must not change'));
  const command = (id, text) => router.command({ id, text, canSwitch: false });
  const guidance = '请机主在插件设置的绑定表中切换当前主题。';

  assert.equal(command('where', '/where'), '当前主题是「已绑定主题」（bound）');
  assert.equal(command('list', '/topics'), guidance);
  assert.equal(command('search', '/search 主题'), guidance);
  assert.equal(command('use', '/use other'), guidance);
  assert.equal(command('new', '/new 一个主题'), guidance);
  assert.equal(command('members', '/members'), guidance);
  assert.equal(command('help', '/help'), '/where 查看当前主题\n' + guidance);
  assert.equal(route.activeTopicId, topic.id);

  topic.archivedAt = Date.now();
  assert.equal(command('where', '/where'), '当前主题不可用。\n' + guidance);
  assert.equal(router.unavailable(false), '当前主题不可用。\n' + guidance);
});

test('help works before routing and members lists only available addressees of the current topic', () => {
  using db = new DatabaseSync(':memory:');
  const topic = { id: 'bound', title: '已绑定主题', deletedAt: null, archivedAt: null };
  const roster = [
    { id: 'agent', name: '助理', handle: 'assistant' },
    { id: 'away', name: '其他主题成员', handle: 'away' },
    { id: 'disabled', name: '已停用', handle: 'disabled' },
    { id: 'im-member', name: '当前会话', handle: 'im' },
  ];
  const host = {
    topics: { get: () => topic, list: () => [], path: () => [topic] },
    a2a: { worksIn: (_topic, id) => id !== 'away' },
    members: {
      list: () => roster,
      people: () => [{ id: 'owner', name: '机主', handle: 'owner' }],
      canReceive: (id) => id !== 'disabled',
    },
  };
  const route = new RouteStore(db).open('scanner');
  const router = new TopicRouter(host, 'im-member', route, () => 0);
  const command = (id, text) => router.command({ id, text });
  assert.match(command('help', '/help'), /\/help[\s\S]*\/where[\s\S]*\/topics[\s\S]*\/search[\s\S]*\/use[\s\S]*\/new[\s\S]*\/members/);
  assert.match(command('members-before', '/members'), /^当前主题不可用/);
  assert.equal(router.select(topic.id).ok, true);
  assert.equal(command('members', '/members'), '当前主题可点名的成员\n助理 @assistant\n机主 @owner');
  assert.equal(command('ordinary', '/membership'), undefined);
});

test('switches and discards pending deliveries in the same transaction', () => {
  using db = new DatabaseSync(':memory:');
  db.exec("CREATE TABLE outbox (id TEXT); INSERT INTO outbox VALUES ('pending')");
  const route = new RouteStore(db).open('conversation', 'old-topic');
  assert.throws(() => route.select('new-topic', () => {
    db.exec('DELETE FROM outbox');
    throw new Error('write failed');
  }), /write failed/);
  assert.equal(route.activeTopicId, 'old-topic');
  assert.equal(db.prepare('SELECT id FROM outbox').get().id, 'pending');
});
