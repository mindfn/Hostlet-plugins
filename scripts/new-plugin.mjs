#!/usr/bin/env node
// Copy templates/plugin-starter to ./<plugin-id>/ and rename the starter identifiers.
// Usage: node scripts/new-plugin.mjs <plugin-id> ["Display name"]
import { cpSync, existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [id, name] = process.argv.slice(2);
if (!id || !/^[a-z][a-z0-9-]{1,40}$/.test(id) || id === 'starter') {
  console.error('Usage: node scripts/new-plugin.mjs <plugin-id> ["Display name"]');
  console.error('The ID uses lowercase letters, digits and hyphens, and starts with a letter.');
  process.exit(1);
}
const ns = id.replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase());
const root = fileURLToPath(new URL('..', import.meta.url));
const source = join(root, 'templates', 'plugin-starter');
const target = join(root, id);
if (existsSync(target)) {
  console.error(`${id}/ already exists.`);
  process.exit(1);
}
cpSync(source, target, { recursive: true, filter: (path) => !/[/\\](node_modules|\.DS_Store)$/.test(path) });

const files = (dir) => readdirSync(dir).flatMap((entry) => {
  const path = join(dir, entry);
  return statSync(path).isDirectory() ? files(path) : [path];
});
for (const file of files(target)) {
  const text = readFileSync(file, 'utf8');
  let next = text
    // The console namespace is used in `t:<ns>.<key>` text keys, so it stays a plain identifier.
    .replace(/"ns": "starter"|t:starter\./g, (hit) => hit.replace('starter', ns))
    .replaceAll('hostlet-plugin-starter', `hostlet-plugin-${id}`)
    .replaceAll('starter-notes', `${id}-notes`)
    .replace(/\bstarter\b/g, id);
  if (name && file.endsWith('plugin.yaml')) next = next.replace(/^name: .*$/m, `name: ${JSON.stringify(name)}`);
  if (next !== text) writeFileSync(file, next);
}
renameSync(join(target, 'skills', 'starter-notes'), join(target, 'skills', `${id}-notes`));
console.log(`Created ${id}/. Next:
  cd ${id}
  npm run typecheck && npm test
Then in Hostlet open Plugins → Install from directory and choose ${target}`);
