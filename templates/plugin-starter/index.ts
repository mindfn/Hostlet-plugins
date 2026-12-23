import { join } from 'node:path';
import { ArgsError, HttpError, object, queryScope, type ExternalPluginContext, type Home, type Plugin } from 'hostlet/sdk';
import { NoteStore } from './src/notes.ts';

const text = { type: 'string' } as const;

/**
 * The host calls this factory with its home directory and this package's context, then calls `start(ctx)`.
 * Everything registered through `ctx` (and every disposer handed to `ctx.effect`) is undone on stop, uninstall
 * or hot reload, so the plugin never cleans up after itself by hand.
 */
export default function plugin(home: Home, ext: ExternalPluginContext): Plugin {
  return {
    name: ext.id,
    group: '扩展',
    // Host services this plugin uses. It starts after they are ready.
    start(ctx) {
      const entry = ctx.get('entry');
      const push = ctx.get('push');
      const topics = ctx.get('topics');
      // Operation names are `<group>.<name>` with a lowercase group; derive it from the plugin ID.
      const group = ext.id.replace(/[^a-z0-9_]/g, '_');
      const api = `/api/plugins/${ext.id}`;
      // Business data lives under the host's data directory, not in ext.dir (replaced on every reinstall).
      const store = new NoteStore(home.path('data', ext.id, 'notes.json'));

      // Settings are read on every use, so a saved change applies at once without a restart.
      // For a setting read only at start (a connection, a child process), listen for the change and reload instead:
      //   ctx.on('config.changed', ({ scope }) => { if (scope === `plugin:${ext.id}`) ext.reload(); });
      const maxNotes = () => (ext.config.get('maxNotes') as number | undefined) ?? 50;
      const order = () => (ext.config.get('order') === 'oldest' ? 'oldest' : 'newest');
      const signature = () => String(ext.config.get('signature') ?? '').trim();

      const liveTopic = (topicId: string) => {
        const topic = topics.get(topicId);
        if (!topic || topic.deletedAt !== null) throw new HttpError(404, '找不到这个主题');
        return topic;
      };
      // What the console's notes view shows is pushed per query (console/pdl.json: `pushed`): the console reads it once,
      // then the host pushes the whole view again to every console holding that query whenever it changes, instead of
      // each console reading again on an event. Keep `list` free of side effects: it runs on every sync.
      const notesView = (topicId: string) => ({ notes: store.list(topicId, order()), max: maxNotes() });
      const views = push.scoped(`${ext.id}.notes`, { list: (scope) => [notesView(new URLSearchParams(scope).get('topicId') ?? '')] });
      const changed = () => views.sync();
      // Settings are part of the view (how many notes, in what order), so a saved change is pushed too.
      ctx.on('config.changed', ({ scope }) => { if (scope === `plugin:${ext.id}`) changed(); });

      // Skills shipped in the package. Members of topics where this plugin is on see them.
      ctx.when('skills', (skills) => skills.registerDir(join(ext.dir, 'skills')));

      ctx.effect(entry.group(group, '读写主题便签'));

      // agent: true — members can call it with host_invoke. `topic: 'topicId'` fills it with the member's own topic.
      ctx.effect(entry.op({
        name: `${group}.notes`, about: '列出当前主题的便签。',
        input: object({ topicId: text }, ['topicId']), topic: 'topicId',
        http: ['GET', `${api}/notes`], agent: true,
        async run({ topicId }) {
          liveTopic(topicId);
          return (await views.read(queryScope({ topicId })))[0]!;
        },
        text: ({ notes }: { notes: { text: string }[] }) => notes.length ? notes.map((n) => `- ${n.text}`).join('\n') : '（还没有便签）',
      }));

      ctx.effect(entry.op({
        name: `${group}.add`, about: '在当前主题添加一条便签。',
        input: object({ topicId: text, text: { type: 'string', description: '便签内容，最多 500 字' } }, ['topicId', 'text']),
        topic: 'topicId', http: ['POST', `${api}/notes`], agent: true,
        run({ topicId, text }, caller) {
          liveTopic(topicId);
          let body = text.trim();
          if (!body) throw new ArgsError('便签内容不能为空');
          if (body.length > 500) throw new ArgsError('便签最多 500 字');
          const suffix = signature();
          if (caller.member && suffix) body = `${body} ${suffix}`;
          const note = store.add(topicId, body, caller.member?.id ?? 'owner', maxNotes());
          changed();
          return note;
        },
      }));

      // agent: 'approve' — a member may ask, and an approval card goes to the owner before it runs.
      ctx.effect(entry.op({
        name: `${group}.remove`, about: '删除当前主题的一条便签。成员调用时需要机主批准。',
        input: object({ topicId: text, id: text }, ['topicId', 'id']), topic: 'topicId',
        http: ['POST', `${api}/notes/remove`], agent: 'approve',
        approval: ({ id }) => ({ title: '删除便签', target: id, impact: '从当前主题移除这条便签' }),
        run({ topicId, id }) {
          if (!store.remove(topicId, id)) throw new HttpError(404, '找不到这条便签');
          changed();
          return { removed: id };
        },
      }));

      // No `agent` — only the owner can call it (from the console, or a local request with the console's Origin).
      ctx.effect(entry.op({
        name: `${group}.clear`, about: '清空当前主题的全部便签。只有机主能执行。',
        input: object({ topicId: text }, ['topicId']), topic: 'topicId',
        http: ['POST', `${api}/notes/clear`],
        run({ topicId }) {
          const cleared = store.clear(topicId);
          changed();
          return { cleared };
        },
      }));
    },
  };
}
