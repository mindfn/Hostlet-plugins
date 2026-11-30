import { HANDLED, HttpError, type Ctx, type ExternalPluginContext } from 'hostlet/sdk';
import type { Audio } from './providers.ts';
import type { VoiceManagement } from './management.ts';
import type { Service } from './local-models.ts';

export const API = '/api/plugins/voice';
const str = { type: 'string' } as const;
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
    name: 'voice.service_set', about: '选择或停用语音服务', http: ['POST', API + '/service'],
    input: { type: 'object', properties: { service: { type: 'string', enum: ['asr', 'tts', 'polish'] }, id: str }, required: ['service', 'id'] },
    async run({ service, id }: { service: Service; id: string }) { await manager.select(service, id); changed(service === 'tts'); return { ok: true }; },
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
