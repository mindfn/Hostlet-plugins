import { readFile } from 'node:fs/promises';

const dir = process.argv[2];
if (!dir) throw new Error('Usage: node scripts/validate-publish.mjs <plugin-directory>');
const pkg = JSON.parse(await readFile(`${dir}/package.json`, 'utf8'));
const yaml = await readFile(`${dir}/plugin.yaml`, 'utf8');
const plugin = process.env.PLUGIN;
const expectedPkg = plugin ? `@hostlet-plugins/${plugin}` : undefined;
if (expectedPkg && pkg.name !== expectedPkg) throw new Error(`package.json name must be ${expectedPkg}, got ${pkg.name}`);
if (pkg.private === true) throw new Error('package.json has private: true');

function scalar(key) {
  const match = yaml.match(new RegExp(`^${key}\\s*:\\s*(?:"([^"]*)"|'([^']*)'|([^\\s#]+))\\s*(?:#.*)?$`, 'm'));
  return match ? (match[1] ?? match[2] ?? match[3]).trim() : undefined;
}

const manifestVersion = scalar('version');
if (!manifestVersion) throw new Error('plugin.yaml missing version');
if (manifestVersion !== pkg.version) throw new Error(`version mismatch: package.json=${pkg.version} vs plugin.yaml=${manifestVersion}`);
const hostlet = typeof pkg.engines?.hostlet === 'string' ? pkg.engines.hostlet.trim() : '';
const manifestHostlet = scalar('hostlet');
if (!hostlet || !manifestHostlet || manifestHostlet !== hostlet) {
  throw new Error('package.json engines.hostlet and plugin.yaml hostlet must match');
}
if (process.env.EXPECTED_VERSION && pkg.version !== process.env.EXPECTED_VERSION) {
  throw new Error(`tag version ${process.env.EXPECTED_VERSION} != package.json version ${pkg.version}`);
}
