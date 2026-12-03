import { build } from 'esbuild';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const options = { bundle: true, platform: 'node', target: 'node24', legalComments: 'eof' };
const main = await build({ ...options, entryPoints: ['index.ts'], outfile: 'dist/index.mjs', format: 'esm', metafile: true, external: ['hostlet/sdk'],
  banner: { js: "import { createRequire as hostletRequire } from 'node:module'; const require = hostletRequire(import.meta.url);" } });
const worker = await build({ ...options, entryPoints: ['src/socket-worker.ts'], outfile: 'dist/socket.cjs', format: 'cjs', metafile: true });
const packages = new Set();
for (const file of [...Object.keys(main.metafile.inputs), ...Object.keys(worker.metafile.inputs)]) {
  if (!file.startsWith('node_modules/')) continue;
  let directory = dirname(file);
  while (!existsSync(join(directory, 'package.json'))) directory = dirname(directory);
  // A nested package.json may declare only the module type.
  while (!JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')).name) {
    do { directory = dirname(directory); } while (!existsSync(join(directory, 'package.json')));
  }
  packages.add(directory);
}
const notices = [];
for (const path of [...packages].sort()) {
  const meta = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'));
  const file = readdirSync(path).find((name) => /^(licen[sc]e|copying)(\.(txt|md))?$/i.test(name));
  if (!file) throw new Error('缺少依赖的许可证文件 ' + meta.name);
  notices.push(meta.name + ' ' + meta.version + '\n\n' + readFileSync(join(path, file), 'utf8'));
}
writeFileSync('dist/THIRD-PARTY-NOTICES.txt', notices.join('\n\n'));
