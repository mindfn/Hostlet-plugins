import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { testDirectory } from '../../../hostlet/tests/helpers.ts';

const exec = promisify(execFile);
const script = fileURLToPath(new URL('../scripts/migrate-from-review.mjs', import.meta.url));
const mergeLoop = fileURLToPath(new URL('../../../hostlet/scripts/merge-loop.sh', import.meta.url));

test('the one-off migration copies the review ledger byte for byte and refuses to overwrite', async () => {
  const home = testDirectory('software-dev-migrate-');
  const ledger = { reviews: [{ card: 'card_1', repo: '/repo/.git' }], intents: [], prepared: [], updates: [{ card: 'card_1' }] };
  mkdirSync(join(home, 'data', 'review'), { recursive: true });
  writeFileSync(join(home, 'data', 'review', 'reviews.json'), JSON.stringify(ledger, null, 2));
  const { stdout } = await exec(process.execPath, [script, home]);
  const report = JSON.parse(stdout) as { from: { sha256: string; counts: Record<string, number> }; to: { sha256: string } };
  assert.equal(report.to.sha256, report.from.sha256);
  assert.deepEqual(report.from.counts, { reviews: 1, intents: 0, prepared: 0, updates: 1 });
  assert.equal(readFileSync(join(home, 'data', 'software-dev', 'reviews.json'), 'utf8'), readFileSync(join(home, 'data', 'review', 'reviews.json'), 'utf8'));
  await assert.rejects(exec(process.execPath, [script, home]), /EEXIST/);
});

test('the merge script loads the gate helper only from an installed software-dev package', async () => {
  const empty = testDirectory('software-dev-missing-');
  const env = { ...process.env, HOSTLET_HOME: empty, HOSTLET_DEV_PLUGIN: undefined, NODE_TEST_CONTEXT: undefined };
  await assert.rejects(exec('bash', [mergeLoop, '--apply', join(empty, 'verified.json')], { env }), /本机未安装 software-dev/);
  await assert.rejects(exec('bash', [mergeLoop, '--apply', join(empty, 'verified.json')], { env: { ...env, HOSTLET_DEV_PLUGIN: empty } }),
    /本机未安装 software-dev/);
});
