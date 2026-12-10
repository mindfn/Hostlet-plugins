import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const testDir = fileURLToPath(new URL('.', import.meta.url));
const defaultHostlet = resolve(testDir, '../../../hostlet');
const hostletRoot = process.env.HOSTLET_REPO ? resolve(process.env.HOSTLET_REPO) : defaultHostlet;

if (!existsSync(join(hostletRoot, 'src/sdk/index.ts'))) {
  throw new Error(
    `Cannot locate hostlet repository at "${hostletRoot}". Place hostlet-plugins alongside hostlet, or set HOSTLET_REPO=/path/to/hostlet.`,
  );
}

const sdk = pathToFileURL(join(hostletRoot, 'src/sdk/index.ts')).href;
const adapterKit = pathToFileURL(join(hostletRoot, 'src/sdk/adapter-kit.ts')).href;
const mainEntry = pathToFileURL(join(hostletRoot, 'src/main.ts')).href;

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'hostlet/sdk') return { url: sdk, shortCircuit: true };
    if (specifier === 'hostlet/adapter-kit') return { url: adapterKit, shortCircuit: true };
    if (specifier === 'hostlet/main') return { url: mainEntry, shortCircuit: true };
    return next(specifier, context);
  },
});
