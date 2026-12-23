// Direct unit imports in this checkout must share the same SDK as the test host.
import { registerHooks } from 'node:module';
const sdk = new URL('../../../hostlet/src/sdk/index.ts', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    return specifier === 'hostlet/sdk' ? { url: sdk, shortCircuit: true } : next(specifier, context);
  },
});
