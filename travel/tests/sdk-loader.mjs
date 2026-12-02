// Tests run outside the host: resolve `hostlet/sdk` to the sibling hostlet checkout, as the host does at runtime.
import { register } from 'node:module';
const sdk = new URL('../../../hostlet/src/sdk/index.ts', import.meta.url).href;
register('data:text/javascript,' + encodeURIComponent(`export async function resolve(s, c, next) { return s === 'hostlet/sdk' ? { url: ${JSON.stringify(sdk)}, shortCircuit: true } : next(s, c); }`));
