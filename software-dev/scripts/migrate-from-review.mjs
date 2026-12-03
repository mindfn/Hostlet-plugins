#!/usr/bin/env node
// One-off: copy the built-in review plugin's ledger to software-dev. Run while neither plugin is running.
// Usage: node migrate-from-review.mjs [hostlet home]   (default: $HOSTLET_HOME or ~/.hostlet)
import { createHash } from 'node:crypto';
import { copyFileSync, constants, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const home = resolve(process.argv[2] ?? process.env.HOSTLET_HOME ?? join(homedir(), '.hostlet'));
const from = join(home, 'data', 'review', 'reviews.json');
const to = join(home, 'data', 'software-dev', 'reviews.json');
if (!existsSync(from)) throw new Error(`找不到旧账本 ${from}`);
mkdirSync(dirname(to), { recursive: true });
copyFileSync(from, to, constants.COPYFILE_EXCL);
const describe = (path) => {
  const raw = readFileSync(path);
  const ledger = JSON.parse(raw.toString('utf8'));
  return {
    path,
    sha256: createHash('sha256').update(raw).digest('hex'),
    counts: Object.fromEntries(['reviews', 'intents', 'prepared', 'updates'].map((key) => [key, ledger[key]?.length ?? 0])),
  };
};
const [a, b] = [describe(from), describe(to)];
if (a.sha256 !== b.sha256) throw new Error('复制后的账本与原账本不一致');
process.stdout.write(JSON.stringify({ from: a, to: b }, null, 2) + '\n');
