import { readdir, readFile, writeFile } from 'node:fs/promises';

const [output, registry = 'https://registry.npmjs.org/'] = process.argv.slice(2);
if (!output) throw new Error('Usage: node scripts/build-catalog.mjs OUTPUT [NPM_REGISTRY]');

const root = new URL('../', import.meta.url);
const directories = (await readdir(root, { withFileTypes: true }))
  .filter((entry) => entry.isDirectory() && /^[a-z0-9][a-z0-9._-]*$/.test(entry.name))
  .map((entry) => entry.name).sort();
const base = registry.replace(/\/?$/, '/');
const plugins = [];
for (const id of directories) {
  const manifest = await readFile(new URL(`${id}/package.json`, root), 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!manifest) continue;
  const local = JSON.parse(manifest);
  if (local.name !== `@hostlet-plugins/${id}`) continue;
  const response = await fetch(new URL(`${encodeURIComponent(local.name)}/latest`, base), { signal: AbortSignal.timeout(15_000) });
  if (response.status === 404) continue;
  if (!response.ok) throw new Error(`npm metadata for ${local.name}: HTTP ${response.status}`);
  const published = await response.json();
  if (published.name !== local.name || typeof published.version !== 'string') throw new Error(`Invalid npm metadata for ${local.name}`);
  plugins.push({ package: local.name, ...(published.description ? { description: published.description } : {}) });
}
await writeFile(output, JSON.stringify({ plugins }, null, 2) + '\n');
console.log(`Wrote ${plugins.length} published plugins to ${output}`);
