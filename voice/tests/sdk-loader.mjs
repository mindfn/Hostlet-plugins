// Tests run outside the host: resolve `hostlet/sdk` to HOSTLET_REPO or the sibling hostlet checkout, as the host does at runtime.
import { register } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const sdk = process.env.HOSTLET_REPO
  ? pathToFileURL(join(process.env.HOSTLET_REPO, 'src/sdk/index.ts')).href
  : new URL('../../../hostlet/src/sdk/index.ts', import.meta.url).href;
register('data:text/javascript,' + encodeURIComponent(`export async function resolve(s, c, next) { return s === 'hostlet/sdk' ? { url: ${JSON.stringify(sdk)}, shortCircuit: true } : next(s, c); }`));
