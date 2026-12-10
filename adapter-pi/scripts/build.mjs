import { build } from 'esbuild';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const PI_PACKAGES = [
  '@earendil-works/pi-agent-core',
  '@earendil-works/pi-ai',
  '@earendil-works/pi-mcp',
];
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const MAX_BUNDLE_BYTES = 15 * 1024 * 1024;

function assertPinnedDependencies() {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  const sections = [pkg.dependencies ?? {}, pkg.devDependencies ?? {}];
  for (const deps of sections) {
    for (const [name, spec] of Object.entries(deps)) {
      if (typeof spec !== 'string' || !EXACT_VERSION.test(spec)) {
        throw new Error(`依赖 ${name} 必须精确锁定版本号，当前为 ${JSON.stringify(spec)}`);
      }
    }
  }
  const allDeps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
  const versions = new Set(PI_PACKAGES.map((name) => allDeps[name]));
  if (versions.size !== 1 || versions.has(undefined)) {
    throw new Error(`pi 三包必须存在且锁定同一版本，当前：${PI_PACKAGES.map((n) => `${n}=${allDeps[n]}`).join(', ')}`);
  }
}

assertPinnedDependencies();
mkdirSync('dist', { recursive: true });

const result = await build({
  entryPoints: ['index.ts'],
  outfile: 'dist/index.mjs',
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  metafile: true,
  legalComments: 'eof',
  external: ['hostlet/sdk', 'hostlet/adapter-kit'],
  banner: {
    js: "import { createRequire as hostletRequire } from 'node:module'; const require = hostletRequire(import.meta.url);",
  },
});

const inputs = Object.keys(result.metafile.inputs);
const forbiddenAws = inputs.filter((file) => /(?:^|\/)(?:@aws-sdk|@smithy)\/|bedrock-converse-stream/i.test(file));
if (forbiddenAws.length > 0) {
  throw new Error(`打包产物意外引入了 Bedrock/AWS 依赖：${forbiddenAws.slice(0, 5).join(', ')}`);
}

const sizeBytes = statSync('dist/index.mjs').size;
if (sizeBytes > MAX_BUNDLE_BYTES) {
  throw new Error(`dist/index.mjs 体积超限：${(sizeBytes / (1024 * 1024)).toFixed(2)} MB > 15 MB`);
}

const packages = new Set();
for (const file of inputs) {
  if (!file.startsWith('node_modules/')) continue;
  let dir = dirname(file);
  while (!existsSync(join(dir, 'package.json'))) dir = dirname(dir);
  while (!JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).name) {
    do { dir = dirname(dir); } while (!existsSync(join(dir, 'package.json')));
  }
  packages.add(dir);
}

const notices = [];
for (const dir of [...packages].sort()) {
  const meta = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const file = readdirSync(dir).find((name) => /^(licen[sc]e|copying)(\.(txt|md))?$/i.test(name));
  if (file) {
    notices.push(`${meta.name} ${meta.version}\n\n${readFileSync(join(dir, file), 'utf8').trim()}`);
  } else if (typeof meta.license === 'string' && meta.license.trim()) {
    const repo = typeof meta.repository === 'string' ? meta.repository : meta.repository?.url;
    notices.push(`${meta.name} ${meta.version}\n\nLicense: ${meta.license.trim()}${repo ? `\nRepository: ${repo}` : ''}`);
  } else {
    throw new Error(`缺少依赖的许可证声明：${meta.name}@${meta.version}`);
  }
}
writeFileSync('dist/THIRD-PARTY-NOTICES.txt', `${notices.join('\n\n---\n\n')}\n`);
console.log(`Built dist/index.mjs (${(sizeBytes / (1024 * 1024)).toFixed(2)} MB, ${packages.size} third-party packages)`);
