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
      create: ({ title, defaultMember }, by) => {
        const topic = make('new', title, 10);
        Object.assign(topic, { defaultMember, by });
        return topic;
      },
      update: (id, patch) => Object.assign(topics.get(id), patch),
    },
    a2a: { worksIn: (id, member) => topics.get(id)?.members?.includes(member) ?? true },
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
  assert.match(reply, /最近主题.*先前主题.*2 条/);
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
  assert.equal(router.current().defaultMember, 'agent');
  assert.equal(router.current().by, 'im-member');
  assert.equal(db.prepare('SELECT count(*) AS n FROM im_commands').get().n, 6);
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
  };
  const route = new RouteStore(db).open('manual-conversation', topic.id);
  route.command('list', 'topics', () => 'previous topic choices');
  const router = new TopicRouter(host, 'im-member', route, () => assert.fail('topic must not change'));
  const command = (id, text) => router.command({ id, text, canSwitch: false });
  const guidance = '请机主在插件设置的绑定表中切换当前主题。';

  assert.equal(command('where', '/where'), '当前主题是「已绑定主题」（bound）');
  assert.equal(command('list', '/topics'), guidance);
  assert.equal(command('use', '/use other'), guidance);
  assert.equal(command('new', '/new 一个主题'), guidance);
  assert.equal(route.activeTopicId, topic.id);

  topic.archivedAt = Date.now();
  assert.equal(command('where', '/where'), '当前主题不可用。\n' + guidance);
  assert.equal(router.unavailable(false), '当前主题不可用。\n' + guidance);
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
