import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';

const [archive, output] = process.argv.slice(2);
if (!archive || !output) throw new Error('Usage: node scripts/write-pack-metadata.mjs ARCHIVE OUTPUT');
const pkg = JSON.parse(await readFile('package.json', 'utf8'));
const buffer = await readFile(archive);
const metadata = {
  plugin: process.env.PLUGIN,
  name: pkg.name,
  version: pkg.version,
  distTag: process.env.DIST_TAG,
  file: basename(archive),
  integrity: `sha512-${createHash('sha512').update(buffer).digest('base64')}`,
  sha256: createHash('sha256').update(buffer).digest('hex'),
};
await writeFile(output, JSON.stringify(metadata, null, 2) + '\n');
