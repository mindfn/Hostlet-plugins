import { registerHooks } from 'node:module';
const sdk = new URL('../../../hostlet/src/sdk/index.ts', import.meta.url).href;
const adapterKit = new URL('../../../hostlet/src/sdk/adapter-kit.ts', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'hostlet/sdk') return { url: sdk, shortCircuit: true };
    if (specifier === 'hostlet/adapter-kit') return { url: adapterKit, shortCircuit: true };
    return next(specifier, context);
  },
});
