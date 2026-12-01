import type { ConfigSaveResult, ConfigurationOperationResult, Ctx, ExternalPluginContext } from 'hostlet/sdk';
import type { Bridge } from './bridge.ts';
import { record } from './feishu.ts';

const savedResult = (result: ConfigSaveResult) => ({
  reloadError: result.reloadError,
  runtimeState: result.state,
  ...(result.reloadError ? { label: `配置已保存，但运行态未生效：${result.reloadError}` } : {}),
});

export function registerRouteSettings(ctx: Ctx, ext: ExternalPluginContext, bridge?: Bridge) {
  const entry = ctx.get('entry');
  const choices = bridge?.conversations().map(({ memberId, name }) => ({ const: memberId, title: name })) ?? [];
  const path = '/api/plugins/feishu/route';
  let savingTable = false;
  ctx.effect(entry.op({
    name: 'feishu.route_state', about: '读取已接入会话的当前主题。',
    http: ['POST', path + '/state'], localPage: true,
    run(): ConfigurationOperationResult {
      const rows = bridge?.conversations().map(({ name, current, activeTopicId }) => {
        const title = current ? ctx.get('topics').path(current.id).map((part) => part.title).join(' › ')
          : activeTopicId ? '当前主题不可用' : '尚未选择主题';
        return name + ' · ' + title;
      });
      return { state: 'done', label: rows?.length ? rows.join('\n') : '请先扫码或配置会话' };
    },
  }));
  ctx.effect(entry.op({
    name: 'feishu.route_select', about: '切换一个飞书会话的当前主题。',
    http: ['POST', path + '/select'], localPage: true,
    ...(choices.length > 0 && { topic: 'topicId', input: { type: 'object', properties: {
      ...(choices.length > 1 && { conversation: { type: 'string', description: '飞书会话', oneOf: choices } }),
      topicId: { type: 'string', minLength: 1, description: '当前主题' },
    }, required: choices.length > 1 ? ['conversation', 'topicId'] : ['topicId'], additionalProperties: false } }),
    async run({ conversation, topicId }): Promise<ConfigurationOperationResult> {
      if (savingTable) return { state: 'error', label: '会话绑定表正在保存，请稍后重试' };
      const id = conversation ?? choices[0]?.const;
      const route = bridge?.conversations().find((item) => item.memberId === id);
      if (!bridge || !route) return { state: 'error', label: '请先扫码或配置会话' };
      const { binding, memberId } = route;
      if (binding.recipient.type === 'chat_id' && binding.topicId !== topicId) {
        // Keep the owner's manual binding table authoritative, including group conversations.
        const topic = ctx.get('topics').get(topicId);
        if (!topic || topic.deletedAt || topic.archivedAt || !ctx.get('a2a').worksIn(topicId, memberId)) {
          return { state: 'error', label: '所选主题不可用' };
        }
        const rows = ext.config.get('bindings');
        const bindings = Array.isArray(rows) ? rows.map(record) : [];
        const index = bindings.findIndex((row) => typeof row.chatId === 'string' && row.chatId.trim() === binding.recipient.id);
        if (index < 0) return { state: 'error', label: '未找到该会话的绑定记录' };
        bindings[index] = { ...bindings[index], topicId };
        savingTable = true;
        try {
          const saved = await ext.config.applyOperation('feishu_current_topic', { bindings: JSON.stringify(bindings) });
          return { state: 'done', label: binding.name + ' · ' + topic.title, saved: true, ...savedResult(saved) };
        } finally {
          savingTable = false;
        }
      }
      const result = await bridge.select(memberId, topicId);
      return { state: result.ok ? 'done' : 'error', label: result.text };
    },
  }));
}
