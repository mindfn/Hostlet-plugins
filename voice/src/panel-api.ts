import { HANDLED, HttpError, type Ctx, type ExternalPluginContext } from 'hostlet/sdk';
import type { Audio } from './providers.ts';
import type { VoiceManagement } from './management.ts';
import type { Service } from './local-models.ts';
import type { GlossaryRecord } from './glossary.ts';

export const API = '/api/plugins/voice';
const str = { type: 'string' } as const;
const capability = { type: 'string', enum: ['asr', 'tts', 'polish'] } as const;
const termRecord = { type: 'object', properties: { term: str, aliases: str }, required: ['term'], additionalProperties: false } as const;
export function registerPanel(ctx: Ctx, manager: VoiceManagement, config: ExternalPluginContext['config'],
  preview: (provider: string, voice: string) => Promise<Audio>) {
  const entry = ctx.get('entry');
  const changed = (stop = false) => ctx.get('push').send('voice.settings.changed', { stop });
  const effect = (disposer: () => void) => ctx.effect(disposer);
  effect(entry.op({
    name: 'voice.dashboard', about: '语音服务、已安装模型和成员声线', http: ['GET', API + '/dashboard'],
    input: { type: 'object', properties: {} }, run: () => manager.snapshot(),
  }));
  effect(entry.op({
    name: 'voice.capability_set', about: '启用或停用转写、朗读或纠正', http: ['POST', API + '/capability'],
    input: { type: 'object', properties: { service: capability, enabled: { type: 'boolean' } }, required: ['service', 'enabled'], additionalProperties: false },
    async run({ service, enabled }: { service: Service; enabled: boolean }) {
      await manager.toggle(service, enabled);
      changed(service === 'tts' && !enabled);
      return { ok: true };
    },
  }));
  effect(entry.op({
    name: 'voice.service_set', about: '选择或停用语音服务', http: ['POST', API + '/service'],
    input: { type: 'object', properties: { service: capability, id: str, settings: { type: 'object', properties: {
      language: str, whisperCli: str, whisperModel: str, asrModel: str, ttsModel: str, ttsRate: { type: 'number', minimum: 0 }, polishModel: str
    }, additionalProperties: false } }, required: ['service', 'id'], additionalProperties: false },
    async run({ service, id, settings }: { service: Service; id: string; settings?: Record<string, string | number> }) {
      await manager.select(service, id, settings); changed(service === 'tts'); return { ok: true };
    },
  }));
  effect(entry.op({
    name: 'voice.model_install', about: '在插件自己的模型目录安装所选模型', http: ['POST', API + '/models/install'],
    input: { type: 'object', properties: { id: str }, required: ['id'] },
    async run({ id }: { id: string }) { await manager.local.deviceReady; manager.local.install(id); return { ok: true }; },
  }));
  effect(entry.op({
    name: 'voice.model_remove', about: '卸载已停用的本地模型及其专用环境', http: ['POST', API + '/models/remove'],
    input: { type: 'object', properties: { id: str }, required: ['id'] },
    async run({ id }: { id: string }) { await manager.removeModel(id); changed(); return { ok: true }; },
  }));
  effect(entry.op({
    name: 'voice.profile_set', about: '保存当前服务下的成员音色，留空恢复跟随默认', http: ['POST', API + '/profile'],
    input: { type: 'object', properties: { member: str, provider: str, voice: str }, required: ['member', 'provider', 'voice'] },
    async run({ member, provider, voice }: { member: string; provider: string; voice: string }) {
      await manager.saveVoice(member, provider, voice); changed(); return { ok: true };
    },
  }));
  effect(entry.op({
    name: 'voice.glossary_set', about: '切换纠正中的术语表', http: ['POST', API + '/glossary'],
    input: { type: 'object', properties: { enabled: { type: 'boolean' } }, required: ['enabled'], additionalProperties: false },
    run({ enabled }: { enabled: boolean }) { config.set('glossary', enabled); changed(); return { ok: true }; },
  }));
  effect(entry.op({
    name: 'voice.term_set', about: '新增、编辑或移除一条校准术语', http: ['POST', API + '/term'],
    input: { type: 'object', properties: { previous: termRecord, record: termRecord }, additionalProperties: false },
    run({ previous, record }: { previous?: GlossaryRecord; record?: GlossaryRecord }) {
      if (!previous && !record) throw new HttpError(400, '请选择要编辑的术语');
      const rows = [...(config.get('glossaryRecords') || []) as unknown as GlossaryRecord[]];
      const index = previous ? rows.findIndex(r => r.term === previous.term && (r.aliases || '') === (previous.aliases || '')) : rows.length;
      if (index < 0) throw new HttpError(409, '这条术语已经改动，请刷新后再保存');
      if (record) {
        const term = record.term.trim(), aliases = (record.aliases || '').trim();
        if (!term) throw new HttpError(400, '请填写术语的标准写法');
        if (rows.some((r, i) => i !== index && r.term.toLowerCase() === term.toLowerCase())) throw new HttpError(409, '术语已存在');
        rows[index] = { term, aliases };
      } else rows.splice(index, 1);
      config.set('glossaryRecords', rows.map(r => ({ ...r })));
      changed(); return { ok: true };
    },
  }));
  effect(entry.op({
    name: 'voice.autoread_set', about: '开启或关闭自动朗读', http: ['POST', API + '/auto-read'],
    input: { type: 'object', properties: { enabled: { type: 'boolean' } }, required: ['enabled'] },
    run({ enabled }: { enabled: boolean }) { config.set('autoRead', enabled); changed(!enabled); return { ok: true }; },
  }));
  effect(entry.route('POST', API + '/preview', async ({ body, res }) => {
    const { provider, voice } = (body ?? {}) as { provider?: string; voice?: string };
    if (!provider || !voice || provider !== await manager.effective('tts') ||
      !(await manager.choices(provider)).some(v => v.id === voice)) throw new HttpError(400, '请选择当前朗读服务可用的声线');
    const audio = await preview(provider, voice);
    res.writeHead(200, { 'content-type': audio.mime, 'cache-control': 'no-store', 'content-length': audio.bytes.length });
    res.end(audio.bytes); return HANDLED;
  }));
}
