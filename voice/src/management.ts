import { existsSync } from 'node:fs';
import { HttpError, onPath } from 'hostlet/sdk';
import type { ExternalPluginContext, Services } from 'hostlet/sdk';
import { LocalModels, type Service } from './local-models.ts';
import { NativeSpeech, type VoiceChoice } from './native.ts';

const keys = { asr: 'asrProvider', tts: 'ttsProvider', polish: 'polishProvider' } as const;
const nativeTts = process.platform === 'win32' ? 'sapi' : 'system';
const kokoroVoices = ['zf_xiaobei', 'zf_xiaoni', 'zf_xiaoxiao', 'zf_xiaoyi', 'zm_yunjian', 'zm_yunxi', 'zm_yunxia', 'zm_yunyang'];
const openaiVoices = ['alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer'];
export interface Preference { member: string; provider: string; voice: string }
type Option = { id: string; label: string; ready: boolean; cloud?: boolean };

export class VoiceManagement {
  private readonly config: ExternalPluginContext['config'];
  private readonly members: Services['members'];
  readonly local: LocalModels;
  readonly native: NativeSpeech;
  constructor(config: ExternalPluginContext['config'], members: Services['members'], local: LocalModels, native: NativeSpeech) {
    this.config = config; this.members = members; this.local = local; this.native = native;
  }
  selected(service: Service) {
    if (service === 'polish' && !this.config.get('polish')) return 'off';
    return String(this.config.get(keys[service]) || (service === 'polish' ? 'cloud' : 'auto'));
  }
  private async appleReady() {
    const requested = String(this.config.get('language') || 'zh').toLowerCase().split(/[-_]/)[0];
    return (await this.native.appleLocales()).some(locale => locale.toLowerCase().split(/[-_]/)[0] === requested);
  }
  async effective(service: Service) {
    await this.local.deviceReady;
    const picked = this.selected(service);
    if (picked !== 'auto') return picked;
    if (service === 'asr' && await this.appleReady()) return 'apple';
    if (service === 'tts' && (await this.native.systemVoices()).length) return nativeTts;
    return this.local.describe().find(m => m.service === service && m.ready)?.id || 'off';
  }
  async options(service: Service): Promise<Option[]> {
    await this.local.deviceReady;
    const cloud = !!this.config.get('cloudKey');
    const items: Option[] = [{ id: 'off', label: '停用', ready: true }];
    if (service !== 'polish') items.push({ id: 'auto', label: '自动 · 已就绪的本地服务', ready: true });
    if (service === 'asr' && process.platform === 'darwin') items.push({ id: 'apple', label: 'Apple Speech', ready: await this.appleReady() });
    if (service === 'tts' && ['darwin', 'win32'].includes(process.platform)) {
      items.push({ id: nativeTts, label: '系统语音', ready: !!(await this.native.systemVoices()).length });
    }
    items.push(...this.local.describe().filter(m => m.service === service));
    if (service === 'asr') {
      const file = String(this.config.get('whisperModel') || '').replace(/^~(?=[/\\])/, process.env.HOME || '');
      items.push({ id: 'whisper-cpp', label: '外部 whisper.cpp', ready: !!file && existsSync(file) && await onPath(String(this.config.get('whisperCli') || 'whisper-cli')) });
    }
    if (service === 'polish') items.push({ id: 'cloud', label: '密钥页配置的云端服务', cloud: true, ready: cloud });
    else {
      items.push({ id: 'openai', label: 'OpenAI · 云端', cloud: true, ready: cloud });
      if (service === 'asr') items.push({ id: 'gemini', label: 'Gemini · 云端', cloud: true, ready: cloud });
    }
    return items;
  }
  async select(service: Service, id: string) {
    const option = (await this.options(service)).find(m => m.id === id);
    if (!option?.ready || (this.local.model(id) && !this.local.ready(id))) throw new HttpError(409, '该服务尚未就绪，请先安装模型或在插件配置中选好密钥');
    if (service === 'polish') {
      if (id !== 'off') this.config.set('polishProvider', id);
      this.config.set('polish', id !== 'off');
    } else this.config.set(keys[service], id);
  }
  private profiles(): Preference[] {
    return (this.config.get('memberVoices') || []) as unknown as Preference[];
  }
  choices(provider: string): Promise<VoiceChoice[]> {
    if (provider === 'system' || provider === 'sapi') return this.native.systemVoices();
    const voices = provider === 'kokoro' ? kokoroVoices : provider === 'piper' ? ['zh_CN-huayan-medium'] : provider === 'openai' ? openaiVoices : [];
    return Promise.resolve(voices.map(id => ({ id, locale: provider === 'openai' ? '' : 'zh' })));
  }
  async resolvedVoice(provider: string, member?: string, inheritGlobal = true): Promise<string> {
    const profiles = this.profiles();
    const choices = await this.choices(provider);
    const find = (key?: string) => profiles.find(p => p.member === key && p.provider === provider)?.voice;
    const defaultVoice = provider === 'kokoro' ? 'zm_yunjian' : provider === 'openai' ? 'alloy' :
      choices.find(c => /^Tingting\b/i.test(c.id))?.id || choices.find(c => /^zh/.test(c.locale))?.id;
    const candidates = [find(member), inheritGlobal && find('*'), this.config.get('ttsVoice'), defaultVoice];
    for (const value of candidates) {
      if (typeof value !== 'string' || !value.trim()) continue;
      const match = choices.find(v => v.id === value || v.id.startsWith(value + ' ('));
      if (match) return match.id;
    }
    return choices[0]?.id || '';
  }
  async saveVoice(member: string, provider: string, voice: string) {
    if (member !== '*' && !this.members.get(member)) throw new HttpError(404, '成员不存在');
    if (!(await this.options('tts')).some(p => p.id === provider && !['auto', 'off'].includes(provider))) throw new HttpError(400, '朗读服务无效');
    if (voice && !(await this.choices(provider)).some(v => v.id === voice)) throw new HttpError(400, '该服务没有这个音色');
    const profiles = this.profiles().filter(p => p.member !== member || p.provider !== provider);
    if (voice) profiles.push({ member, provider, voice });
    this.config.set('memberVoices', profiles.map(p => ({ ...p })));
  }
  async removeModel(id: string) {
    const model = this.local.model(id);
    if (model && (await this.effective(model.service) === id || this.selected(model.service) === id)) throw new HttpError(409, '请先停用此服务或切换模型，再卸载');
    this.local.remove(id);
  }
  async snapshot() {
    const result = await Promise.all((['asr', 'tts', 'polish'] as const).map(async service => ({
      service, selected: this.selected(service), effective: await this.effective(service), options: await this.options(service),
    })));
    const tts = result[1]!.effective;
    const recommended = await this.local.recommendations();
    return { services: result, local: this.local.describe().map(m => ({ ...m, recommended: recommended.has(m.id) })), profiles: this.profiles(), voices: await this.choices(tts),
      serviceVoice: await this.resolvedVoice(tts, undefined, false), defaultVoice: await this.resolvedVoice(tts), autoRead: this.config.get('autoRead') === true,
      members: this.members.list().filter(m => m.kind === 'agent').map(m => ({ id: m.id, name: m.name, handle: m.handle })),
      device: this.local.device() };
  }
}
