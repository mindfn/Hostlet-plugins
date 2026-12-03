import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { testDirectory } from '../../../hostlet/tests/helpers.ts';

const exec = promisify(execFile);
const mergeLoop = fileURLToPath(new URL('../../../hostlet/scripts/merge-loop.sh', import.meta.url));

test('the merge script loads the gate helper only from an installed software-dev package', async () => {
  const empty = testDirectory('software-dev-missing-');
  const env = { ...process.env, HOSTLET_HOME: empty, HOSTLET_DEV_PLUGIN: undefined, NODE_TEST_CONTEXT: undefined };
  await assert.rejects(exec('bash', [mergeLoop, '--apply', join(empty, 'verified.json')], { env }), /本机未安装 software-dev/);
  await assert.rejects(exec('bash', [mergeLoop, '--apply', join(empty, 'verified.json')], { env: { ...env, HOSTLET_DEV_PLUGIN: empty } }),
    /本机未安装 software-dev/);
});
