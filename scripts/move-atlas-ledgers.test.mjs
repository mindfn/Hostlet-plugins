import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { moveAtlasLedgers } from './move-atlas-ledgers.mjs';

const revision = (id, version) => JSON.stringify({ id, version }) + '\n';
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'atlas-move-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const backup = join(home, 'backup'), old = join(home, 'plugins', 'memory', 'atlas-store'), dest = join(home, 'data', 'memory-atlas');
  mkdirSync(old, { recursive: true });
  writeFileSync(join(old, 'entities.jsonl'), revision('person', 1));
  writeFileSync(join(old, 'events.jsonl'), revision('event', 1));
  writeFileSync(join(old, 'profiles.archive-1-abc.jsonl'), revision('profile', 1) + revision('profile', 2));
  writeFileSync(join(old, 'profiles.jsonl'), revision('profile', 2));
  cpSync(old, backup, { recursive: true });
  return { home, backup, old, dest };
}

test('moves current and archived revisions including a corrected source exactly once', t => {
  const { home, backup, old, dest } = fixture(t);
  const updated = revision('profile', 2) + revision('profile', 3);
  writeFileSync(join(old, 'profiles.jsonl'), updated);
  assert.equal(moveAtlasLedgers(home, backup).action, 'dry-run');
  assert.equal(existsSync(dest), false);
  const result = moveAtlasLedgers(home, backup, true);
  assert.equal(result.action, 'moved');
  assert.equal(result.addedVersions, 1);
  assert.equal(result.ledger.versions, 5);
  assert.deepEqual(result.verified, result.ledger);
  assert.equal(existsSync(old), false);
  assert.equal(readFileSync(join(dest, 'profiles.jsonl'), 'utf8'), updated);
  assert.equal(readFileSync(join(backup, 'profiles.jsonl'), 'utf8'), revision('profile', 2));
  assert.equal(moveAtlasLedgers(home, backup, true).action, 'already-moved');
});

test('refuses a changed history, missing archives, or a preexisting destination without moving anything', t => {
  const { home, backup, old, dest } = fixture(t);
  const move = () => moveAtlasLedgers(home, backup, true);
  assert.throws(() => moveAtlasLedgers(home, old, true), /separate backup/);
  writeFileSync(join(old, 'events.jsonl'), '{"id":"event","version":1,"changed":true}\n');
  assert.throws(move, /differs/);
  rmSync(join(old, 'profiles.archive-1-abc.jsonl'));
  assert.throws(move, /Missing history/);
  mkdirSync(dest, { recursive: true });
  assert.throws(move, /Both ledger/);
  assert.ok(existsSync(join(old, 'events.jsonl')));
});

test('a gap in the revisions blocks migration even if the active revision matches the history count', t => {
  const { home, backup, old, dest } = fixture(t);
  writeFileSync(join(old, 'profiles.archive-1-abc.jsonl'), revision('profile', 3));
  assert.throws(() => moveAtlasLedgers(home, backup, true), /Missing history/);
  assert.equal(existsSync(dest), false);
});
