import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import test from 'node:test';

const exec = promisify(execFile);
const script = fileURLToPath(new URL('./validate-publish.mjs', import.meta.url));

test('publish validation accepts a quoted range containing spaces', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hostlet-publish-check-'));
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: '@hostlet-plugins/demo', version: '0.1.0', engines: { hostlet: '>=0.1.0 <0.2.0' } }));
  await writeFile(join(dir, 'plugin.yaml'), "pluginId: demo\nversion: 0.1.0\nhostlet: '>=0.1.0 <0.2.0'\n");
  await exec(process.execPath, [script, dir], { env: { ...process.env, PLUGIN: 'demo', EXPECTED_VERSION: '0.1.0' } });
});

test('publish validation rejects a mismatched Hostlet range', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hostlet-publish-check-'));
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: '@hostlet-plugins/demo', version: '0.1.0', engines: { hostlet: '>=0.1.0' } }));
  await writeFile(join(dir, 'plugin.yaml'), "pluginId: demo\nversion: 0.1.0\nhostlet: '>=0.2.0'\n");
  await assert.rejects(exec(process.execPath, [script, dir], { env: { ...process.env, PLUGIN: 'demo' } }));
});
