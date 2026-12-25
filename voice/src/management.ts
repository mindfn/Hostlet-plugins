import { existsSync } from 'node:fs';
import { HttpError, onPath } from 'hostlet/sdk';
import type { ExternalPluginContext, Services } from 'hostlet/sdk';
import { LocalModels, type Service } from './local-models.ts';
import { NativeSpeech, type VoiceChoice } from './native.ts';
import { bindingSlot, cloudServices, protocols, vendorOf, type Vendor } from './cloud.ts';

const keys = { asr: 'asrProvider', tts: 'ttsProvider', polish: 'polishProvider' } as const;
const switches = { asr: 'asrEnabled', tts: 'ttsEnabled', polish: 'correctionEnabled' } as const;
const parameters = { asr: ['language', 'asrModel', 'whisperCli', 'whisperModel'],
  tts: ['ttsModel', 'ttsRate'], polish: ['polishModel'] };
const nativeTts = process.platform === 'win32' ? 'sapi' : 'system';
const kokoroVoices = ['zf_xiaobei', 'zf_xiaoni', 'zf_xiaoxiao', 'zf_xiaoyi', 'zm_yunjian', 'zm_yunxi', 'zm_yunxia', 'zm_yunyang'];
const openaiVoices = ['alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer'];
export interface Preference { member: string; provider: string; voice: string }
type Option = { id: string; label: string; ready: boolean; cloud?: boolean; vendor?: Vendor; protocols?: readonly string[]; keyId?: string };
const cloudLabels = { openai: 'OpenAI', 'openai-live': 'OpenAI 实时转写', gemini: 'Gemini', anthropic: 'Anthropic' };

export class VoiceManagement {
  private readonly config: ExternalPluginContext['config'];
  private readonly members: Services['members'];
  readonly local: LocalModels;
  readonly native: NativeSpeech;
  private readonly listKeys: () => Promise<{ id: string; protocol?: string }[]>;
  private closed = false;
  constructor(config: ExternalPluginContext['config'], members: Services['members'], local: LocalModels, native: NativeSpeech,
    listKeys: () => Promise<{ id: string; protocol?: string }[]>) {
    this.config = config; this.members = members; this.local = local; this.native = native;
    this.listKeys = listKeys;
  }
  warm() {
    queueMicrotask(() => {
      if (this.closed) return;
      if (this.selected('asr') === 'auto') void this.native.appleLocales();
      const tts = this.selected('tts');
      if (tts === 'auto' || tts === nativeTts) void this.native.systemVoices();
    });
  }
  close() {
    this.closed = true;
    this.native.close();
    return this.local.close();
  }
  choice(service: Service) {
    if (service === 'polish' && !this.config.get('polish')) return 'off';
    return String(this.config.get(keys[service]) || (service === 'polish' ? 'off' : 'auto'));
  }
  private bindings() { return (this.config.get('cloudKeys') ?? {}) as Record<string, string>; }
  keyId(service: Service, provider: string) {
    const vendor = vendorOf(provider);
    return vendor ? this.bindings()[bindingSlot(service, vendor)] || '' : '';
  }
  private async checkBinding(vendor: Vendor, keyId: string) {
    if (!keyId) throw new HttpError(409, '请选择与服务商匹配的 API 密钥');
    const key = (await this.listKeys()).find(k => k.id === keyId);
    if (!key?.protocol || vendorOf(key.protocol) !== vendor) throw new HttpError(409, '所选密钥已移除或与服务商不匹配，请重新选择');
  }
  enabled(service: Service) {
    return this.config.get(switches[service]) !== false && (service === 'polish' || this.choice(service) !== 'off');
  }
  selected(service: Service) {
    return this.enabled(service) ? this.choice(service) : 'off';
  }
  private async appleReady() {
    const requested = String(this.config.get('language') || 'zh').toLowerCase().split(/[-_]/)[0];
    return (await this.native.appleLocales()).some(locale => locale.toLowerCase().split(/[-_]/)[0] === requested);
  }
  async resolve(service: Service, picked: string) {
    if (picked !== 'auto') return picked;
    if (service === 'asr' && await this.appleReady()) return 'apple';
    if (service === 'tts' && (await this.native.systemVoices()).length) return nativeTts;
    return this.local.firstReady(service) || 'off';
  }
  effective(service: Service) {
    return this.resolve(service, this.selected(service));
  }
  async state() {
    const [asr, tts] = await Promise.all([this.effective('asr'), this.effective('tts')]);
    return { asr: asr !== 'off', tts: tts !== 'off', autoRead: this.config.get('autoRead') === true };
  }
  async toggle(service: Service, enabled: boolean) {
    const provider = this.choice(service), vendor = vendorOf(provider);
    if (enabled && vendor) await this.checkBinding(vendor, this.keyId(service, provider));
    if (enabled && service !== 'polish') {
      const choice = provider;
      const id = choice === 'off' ? 'auto' : choice;
      const effective = await this.resolve(service, id);
      if (effective === 'off' || !(await this.options(service)).some(o => o.id === effective && o.ready)) {
        throw new HttpError(409, '请先安装或选择已就绪的服务');
      }
      if (choice !== id) this.config.set(keys[service], id);
    }
    this.config.set(switches[service], enabled);
  }
  async options(service: Service, changes: Record<string, string | number> = {}): Promise<Option[]> {
    await this.local.deviceReady;
    const items: Option[] = service === 'polish' ? [{ id: 'off', label: '仅使用术语表', ready: true }] : [];
    if (service !== 'polish') items.push({ id: 'auto', label: '自动 · 已就绪的本地服务', ready: true });
    if (service === 'asr' && process.platform === 'darwin') items.push({ id: 'apple', label: 'Apple Speech', ready: await this.appleReady() });
    if (service === 'tts' && ['darwin', 'win32'].includes(process.platform)) {
      items.push({ id: nativeTts, label: '系统语音', ready: !!(await this.native.systemVoices()).length });
    }
    items.push(...this.local.describe().filter(m => m.service === service));
    if (service === 'asr') {
      const file = String(changes.whisperModel ?? this.config.get('whisperModel') ?? '').replace(/^~(?=[/\\])/, process.env.HOME || '');
      const cli = String((changes.whisperCli ?? this.config.get('whisperCli')) || 'whisper-cli');
      items.push({ id: 'whisper-cpp', label: '外部 whisper.cpp', ready: !!file && existsSync(file) && await onPath(cli) });
    }
    for (const id of cloudServices[service]) {
      const vendor = vendorOf(id)!, keyId = this.keyId(service, id);
      items.push({ id, label: cloudLabels[id] + ' · 云端', cloud: true, vendor, protocols: protocols[vendor], keyId, ready: !!keyId });
    }
    return items;
  }
  async select(service: Service, id: string, changes: Record<string, string | number> = {}, keyId?: string) {
    if (Object.keys(changes).some(key => !parameters[service].includes(key))) throw new HttpError(400, '此参数不属于所选能力');
    if (keyId !== undefined && !vendorOf(id)) throw new HttpError(400, '本机服务无需选择 API 密钥');
    if (service !== 'polish' && id === 'off') return this.toggle(service, false);
    const option = (await this.options(service, changes)).find(m => m.id === id);
    if (option?.vendor) {
      const selected = keyId ?? option.keyId ?? '';
      await this.checkBinding(option.vendor, selected);
      const slot = bindingSlot(service, option.vendor), bindings = this.bindings();
      if (bindings[slot] !== selected) this.config.set('cloudKeys', { ...bindings, [slot]: selected });
    } else if (!option?.ready || (this.local.model(id) && !this.local.ready(id))) {
      throw new HttpError(409, '本机服务尚未就绪，请检查模型和运行环境');
    }
    for (const [key, value] of Object.entries(changes)) this.config.set(key, value === '' ? null : value);
    if (service === 'polish') {
      if (id !== 'off') this.config.set('polishProvider', id);
      this.config.set('polish', id !== 'off');
    } else {
      if (this.choice(service) === 'off') this.config.set(switches[service], false);
      this.config.set(keys[service], id);
    }
  }
  private profiles(): Preference[] {
    return (this.config.get('memberVoices') || []) as unknown as Preference[];
  }
  choices(provider: string): Promise<VoiceChoice[]> {
    if (provider === 'system' || provider === 'sapi') return this.native.systemVoices();
    const voices = provider === 'kokoro' ? kokoroVoices : provider === 'piper' ? ['zh_CN-huayan-medium'] : provider === 'openai' ? openaiVoices : [];
    return Promise.resolve(voices.map(id => ({ id, locale: provider === 'openai' ? '' : 'zh' })));
  }
  async resolvedVoice(provider: string, member?: string, inheritGlobal = true, available?: VoiceChoice[]): Promise<string> {
    const profiles = this.profiles();
    const choices = available ?? await this.choices(provider);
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
    if (model && await this.effective(model.service) === id) throw new HttpError(409, '请先停用此服务或切换模型，再卸载');
    this.local.remove(id);
    if (model && this.choice(model.service) === id) {
      if (model.service === 'polish') this.config.set('polish', false);
      else this.config.set(keys[model.service], 'auto');
    }
  }
  async snapshot(opts?: { fresh?: boolean }) {
    if (opts?.fresh) {
      await Promise.all([
        this.local.refreshDevice(),
        this.native.appleLocales({ fresh: true }),
        this.native.systemVoices({ fresh: true }),
      ]);
    } else {
      await this.local.deviceReady;
    }
    const result = await Promise.all((['asr', 'tts', 'polish'] as const).map(async service => {
      const preferred = this.choice(service);
      const resolved = await this.resolve(service, preferred === 'off' && service !== 'polish' ? 'auto' : preferred);
      const enabled = this.enabled(service) && (service === 'polish' || resolved !== 'off');
      return { service, selected: preferred, resolved, enabled, effective: enabled ? resolved : 'off', options: await this.options(service) };
    }));
    const tts = result[1]!.resolved;
    const recommended = await this.local.recommendations();
    const voices = await this.choices(tts);
    return { services: result, local: this.local.describe().map(m => ({ ...m, recommended: recommended.has(m.id) })), profiles: this.profiles(), voices,
      serviceVoice: await this.resolvedVoice(tts, undefined, false, voices), defaultVoice: await this.resolvedVoice(tts, undefined, true, voices), autoRead: this.config.get('autoRead') === true,
      members: this.members.list().filter(m => m.kind === 'agent').map(m => ({ id: m.id, name: m.name, handle: m.handle })),
      glossary: this.config.get('glossary') !== false, glossaryRecords: this.config.get('glossaryRecords') || [],
      settings: Object.fromEntries(Object.values(parameters).flat()
        .map(key => [key, this.config.get(key) ?? ''])), device: this.local.device() };
  }
}
