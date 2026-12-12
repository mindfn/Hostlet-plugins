// Offline only. Run after the origin conversion, with its original, independent backup.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const hash = data => createHash('sha256').update(data).digest('hex');
function inspect(dir) {
  if (!lstatSync(dir).isDirectory()) throw new Error('Expected a ledger directory');
  const revisions = new Map(), current = new Map(), files = {};
  for (const name of readdirSync(dir).sort()) {
    const match = /^(entities|profiles|events)(\.archive-[\w-]+)?\.jsonl$/.exec(name);
    const file = join(dir, name);
    if (!match || !lstatSync(file).isFile()) throw new Error('Unexpected file in the ledger directory');
    const data = readFileSync(file);
    files[name] = hash(data);
    for (const line of data.toString('utf8').split('\n').filter(Boolean)) {
      const { id, version } = JSON.parse(line);
      if (!id || typeof id !== 'string' || !Number.isSafeInteger(version) || version < 1) throw new Error('Invalid ledger revision');
      const key = match[1] + '/' + id;
      if (!revisions.has(key)) revisions.set(key, new Map());
      const history = revisions.get(key);
      const digest = hash(line);
      if (history.has(version) && history.get(version) !== digest) throw new Error('Conflicting copies of a revision');
      history.set(version, digest);
      if (!match[2]) current.set(key, version);
    }
  }
  let versions = 0;
  for (const [key, history] of revisions) {
    if (history.size !== current.get(key) || [...history.keys()].some(version => version > history.size)) {
      throw new Error('Missing history or an out-of-date active ledger');
    }
    versions += history.size;
  }
  return { revisions, report: { files: Object.keys(files).length, records: revisions.size, versions, sha256: hash(JSON.stringify(files)) } };
}

export function moveAtlasLedgers(home, backup, apply = false) {
  const from = join(home, 'plugins', 'memory', 'atlas-store');
  const to = join(home, 'data', 'memory-atlas');
  const moved = existsSync(to);
  if (moved && existsSync(from)) throw new Error('Both ledger locations exist. Refusing to merge or replace them.');
  const source = moved ? to : from;
  const saved = inspect(backup);
  const before = inspect(source);
  if (realpathSync(source) === realpathSync(backup)) throw new Error('A separate backup is required');
  // A may have appended corrections to existing facts. No previous version may be lost or overwritten.
  if (saved.report.records !== before.report.records) throw new Error('Record count differs from the backup');
  for (const [key, history] of saved.revisions) {
    const latest = before.revisions.get(key);
    for (const [version, digest] of history) {
      if (latest?.get(version) !== digest) throw new Error('A revision differs from the backup');
    }
  }
  const result = { backup: saved.report, ledger: before.report, addedVersions: before.report.versions - saved.report.versions };
  if (moved || !apply) return { ...result, action: moved ? 'already-moved' : 'dry-run' };
  mkdirSync(dirname(to), { recursive: true });
  // A single same-filesystem rename retires the original path. Never fall back to copy-and-delete.
  renameSync(from, to);
  const after = inspect(to);
  if (after.report.sha256 !== before.report.sha256) throw new Error('Ledger changed during the move. Keep Atlas stopped.');
  return { ...result, action: 'moved', verified: after.report };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { home: { type: 'string' }, backup: { type: 'string' }, apply: { type: 'boolean' } } });
  if (!values.home || !values.backup) throw new Error('Usage: node scripts/move-atlas-ledgers.mjs --home DIR --backup DIR [--apply]');
  console.log(JSON.stringify(moveAtlasLedgers(resolve(values.home), resolve(values.backup), values.apply), null, 2));
}
