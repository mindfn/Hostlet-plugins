import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { migrateEmbedToAtlas } from './migrate-embed-to-atlas.mjs';

test('migrateEmbedToAtlas copies model assets, settings, and matching normalized vectors idempotently', () => {
  const home = mkdtempSync(join(tmpdir(), 'atlas-migrate-'));
  try {
    const embedData = join(home, 'data', 'memory-embed');
    const atlasData = join(home, 'data', 'memory-atlas');
    mkdirSync(join(embedData, 'models', 'bge'), { recursive: true });
    mkdirSync(join(embedData, 'venv', 'bin'), { recursive: true });
    mkdirSync(atlasData, { recursive: true });
    writeFileSync(join(embedData, 'installed.json'), JSON.stringify({ model: 'BAAI/bge-small-zh-v1.5' }));
    writeFileSync(join(embedData, 'models', 'bge', 'weights.bin'), 'weights');
    writeFileSync(join(embedData, 'venv', 'bin', 'python'), 'py');
    writeFileSync(join(atlasData, 'profiles.jsonl'), '{"id":"p1"}\n');

    mkdirSync(join(home, 'plugins', 'memory-embed'), { recursive: true });
    writeFileSync(join(home, 'plugins', 'memory-embed', 'settings.json'), JSON.stringify({ model: 'BAAI/bge-small-zh-v1.5', autoStart: false }));

    const embedDir = join(home, 'plugins', 'memory', 'engines', 'embed');
    const atlasDir = join(home, 'plugins', 'memory', 'engines', 'atlas');
    mkdirSync(embedDir, { recursive: true });
    mkdirSync(atlasDir, { recursive: true });

    const embedDb = new DatabaseSync(join(embedDir, 'index.db'));
    embedDb.exec('CREATE TABLE items (id TEXT UNIQUE, fingerprint TEXT, doc TEXT, model TEXT, vector BLOB)');
    const rawVec = new Float32Array([3, 4]);
    embedDb.prepare('INSERT INTO items VALUES (?, ?, ?, ?, ?)').run('doc_1', 'fp_1', JSON.stringify({ text: 'alpha' }), 'BAAI/bge-small-zh-v1.5', new Uint8Array(rawVec.buffer));
    embedDb.prepare('INSERT INTO items VALUES (?, ?, ?, ?, ?)').run('doc_same_text', 'fp_legacy', JSON.stringify({ text: 'same body' }), 'BAAI/bge-small-zh-v1.5', new Uint8Array(rawVec.buffer));
    embedDb.prepare('INSERT INTO items VALUES (?, ?, ?, ?, ?)').run('doc_stale', 'fp_old', JSON.stringify({ text: 'old body' }), 'BAAI/bge-small-zh-v1.5', new Uint8Array(rawVec.buffer));
    embedDb.close();

    const atlasDb = new DatabaseSync(join(atlasDir, 'index.db'));
    atlasDb.exec(`
      PRAGMA user_version = 3;
      CREATE TABLE items (id TEXT PRIMARY KEY, family TEXT, state TEXT, fingerprint TEXT, doc TEXT);
      INSERT INTO items VALUES ('doc_1', 'corpus', 'active', 'fp_1', '{"text":"alpha"}');
      INSERT INTO items VALUES ('doc_same_text', 'corpus', 'active', 'fp_v2', '{"text":"same body"}');
      INSERT INTO items VALUES ('doc_stale', 'corpus', 'active', 'fp_new', '{"text":"edited body"}');
    `);
    atlasDb.close();

    const dry = migrateEmbedToAtlas(home, { dryRun: true });
    assert.deepEqual(dry.copiedAssets.sort(), ['installed.json', 'models', 'venv']);
    assert.equal(dry.vectorsImported, 2);
    assert.equal(existsSync(join(atlasData, 'installed.json')), false);

    const first = migrateEmbedToAtlas(home);
    assert.deepEqual(first.copiedAssets.sort(), ['installed.json', 'models', 'venv']);
    assert.equal(first.settingsMigrated, true);
    assert.equal(first.vectorsImported, 2);
    assert.equal(first.atlasDbUpgraded, true);
    assert.equal(readFileSync(join(atlasData, 'profiles.jsonl'), 'utf8'), '{"id":"p1"}\n');
    assert.deepEqual(JSON.parse(readFileSync(join(home, 'plugins', 'memory-atlas', 'settings.json'), 'utf8')),
      { model: 'BAAI/bge-small-zh-v1.5', autoStart: false });

    const check = new DatabaseSync(join(atlasDir, 'index.db'), { readOnly: true });
    assert.equal(check.prepare('PRAGMA user_version').get().user_version, 4);
    const rows = check.prepare('SELECT item, fingerprint, model, dim, vector FROM item_vectors ORDER BY item').all();
    assert.deepEqual(rows.map((r) => [r.item, r.fingerprint]), [['doc_1', 'fp_1'], ['doc_same_text', 'fp_v2']]);
    const row = rows[0];
    assert.equal(row.dim, 2);
    const stored = new Float32Array(row.vector.buffer, row.vector.byteOffset, row.vector.byteLength / 4);
    assert.ok(Math.abs(stored[0] - 0.6) < 1e-6 && Math.abs(stored[1] - 0.8) < 1e-6);
    check.close();

    const second = migrateEmbedToAtlas(home);
    assert.deepEqual(second.copiedAssets, []);
    assert.equal(second.vectorsImported, 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
