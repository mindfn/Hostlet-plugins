import type { ApiKey } from 'hostlet/sdk';
import type { Service } from './local-models.ts';

export const protocols = {
  openai: ['openai', 'openai-responses'], gemini: ['gemini'], anthropic: ['anthropic']
} satisfies Record<string, ApiKey['protocol'][]>;
export type Vendor = keyof typeof protocols;
export const cloudServices = { asr: ['openai', 'openai-live', 'gemini'], tts: ['openai'], polish: ['openai', 'gemini', 'anthropic'] } as const;

export function vendorOf(provider: string): Vendor | undefined {
  if (provider === 'openai-live' || provider === 'openai-responses') return 'openai';
  if (provider === 'openai' || provider === 'gemini' || provider === 'anthropic') return provider;
}

export function bindingSlot(service: Service, vendor: Vendor) {
  return service + '.' + vendor;
}
