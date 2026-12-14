#!/usr/bin/env node
/**
 * One-time migration: move local embedding assets (installed.json, models/, venv*)
 * and settings from memory-embed into memory-atlas, and import matching cached
 * vectors from plugins/memory/engines/embed/index.db into atlas/index.db.
 *
 * Usage:
 *   node scripts/migrate-embed-to-atlas.mjs [--home <hostlet-home>] [--dry-run]
 */
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function normalizeVector(raw) {
  const src = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
  const out = new Float32Array(src.length);
  let squared = 0;
  for (let i = 0; i < src.length; i++) {
    out[i] = src[i];
    squared += src[i] * src[i];
  }
  const norm = Math.sqrt(squared);
  if (norm > 0) {
    const inv = 1 / norm;
    for (let i = 0; i < out.length; i++) out[i] *= inv;
  }
  return out;
}

export function migrateEmbedToAtlas(home, { dryRun = false } = {}) {
  const root = resolve(home);
  const embedData = join(root, 'data', 'memory-embed');
  const atlasData = join(root, 'data', 'memory-atlas');
  const embedSettingsPath = join(root, 'plugins', 'memory-embed', 'settings.json');
  const atlasSettingsPath = join(root, 'plugins', 'memory-atlas', 'settings.json');
  const embedDbPath = join(root, 'plugins', 'memory', 'engines', 'embed', 'index.db');
  const atlasDbPath = join(root, 'plugins', 'memory', 'engines', 'atlas', 'index.db');

  const summary = {
    home: root,
    dryRun,
    copiedAssets: [],
    skippedAssets: [],
    settingsMigrated: false,
    vectorsScanned: 0,
    vectorsImported: 0,
    atlasDbUpgraded: false,
  };

  if (existsSync(embedData)) {
    if (!dryRun) mkdirSync(atlasData, { recursive: true });
    for (const entry of ['installed.json', 'models', 'venv', 'venv-mlx']) {
      const src = join(embedData, entry);
      const dst = join(atlasData, entry);
      if (!existsSync(src)) continue;
      if (existsSync(dst)) {
        summary.skippedAssets.push(entry);
        continue;
      }
      summary.copiedAssets.push(entry);
      if (!dryRun) cpSync(src, dst, { recursive: true, verbatimSymlinks: true });
    }
  }

  if (existsSync(embedSettingsPath)) {
    const embedSettings = JSON.parse(readFileSync(embedSettingsPath, 'utf8'));
    const atlasSettings = existsSync(atlasSettingsPath)
      ? JSON.parse(readFileSync(atlasSettingsPath, 'utf8'))
      : {};
    let changed = false;
    for (const key of ['model', 'autoStart']) {
      if (embedSettings[key] !== undefined && atlasSettings[key] === undefined) {
        atlasSettings[key] = embedSettings[key];
        changed = true;
      }
    }
    if (changed) {
      summary.settingsMigrated = true;
      if (!dryRun) {
        mkdirSync(join(root, 'plugins', 'memory-atlas'), { recursive: true });
        writeFileSync(atlasSettingsPath, JSON.stringify(atlasSettings, null, 2) + '\n');
      }
    }
  }

  if (existsSync(embedDbPath) && existsSync(atlasDbPath)) {
    const embedDb = new DatabaseSync(embedDbPath, { readOnly: true });
    const atlasDb = new DatabaseSync(atlasDbPath, { readOnly: dryRun });
    try {
      const rows = embedDb.prepare(
        "SELECT id, fingerprint, model, vector, json_extract(doc, '$.text') AS text FROM items WHERE vector IS NOT NULL AND model IS NOT NULL",
      ).all();
      summary.vectorsScanned = rows.length;
      const version = Number(atlasDb.prepare('PRAGMA user_version').get()?.user_version ?? 0);
      const hasTable = !!atlasDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='item_vectors'").get();

      if (!dryRun && (version === 3 || version === 4)) {
        if (!hasTable) {
          atlasDb.exec(`
            CREATE TABLE IF NOT EXISTS item_vectors (
              item TEXT PRIMARY KEY REFERENCES items ON DELETE CASCADE,
              model TEXT NOT NULL,
              fingerprint TEXT NOT NULL,
              dim INTEGER NOT NULL,
              vector BLOB NOT NULL
            );
            CREATE INDEX IF NOT EXISTS item_vectors_model ON item_vectors(model);
          `);
        }
        if (version === 3) {
          atlasDb.exec('PRAGMA user_version = 4');
          summary.atlasDbUpgraded = true;
        }
        const upsert = atlasDb.prepare(`
          INSERT INTO item_vectors (item, model, fingerprint, dim, vector)
          SELECT id, ?, fingerprint, ?, ? FROM items
          WHERE id = ? AND family = 'corpus' AND state = 'active'
            AND (fingerprint = ? OR (? IS NOT NULL AND json_extract(doc, '$.text') = ?))
          ON CONFLICT(item) DO NOTHING
        `);
        atlasDb.exec('BEGIN IMMEDIATE');
        try {
          for (const row of rows) {
            const vec = normalizeVector(row.vector);
            if (!vec.length) continue;
            const bytes = new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
            const res = upsert.run(row.model, vec.length, bytes, row.id, row.fingerprint, row.text ?? null, row.text ?? null);
            if (res.changes > 0) summary.vectorsImported++;
          }
          atlasDb.exec('COMMIT');
        } catch (error) {
          if (atlasDb.isTransaction) atlasDb.exec('ROLLBACK');
          throw error;
        }
      } else if (dryRun && (version === 3 || version === 4)) {
        const match = atlasDb.prepare(`
          SELECT 1 FROM items
          WHERE id = ? AND family = 'corpus' AND state = 'active'
            AND (fingerprint = ? OR (? IS NOT NULL AND json_extract(doc, '$.text') = ?))
        `);
        for (const row of rows) {
          if (match.get(row.id, row.fingerprint, row.text ?? null, row.text ?? null)) summary.vectorsImported++;
        }
      }
    } finally {
      embedDb.close();
      atlasDb.close();
    }
  }

  return summary;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  let home = process.env.HOSTLET_HOME || join(homedir(), '.hostlet');
  let dryRun = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--home' && args[i + 1]) home = args[++i];
    else if (args[i] === '--dry-run') dryRun = true;
  }
  const result = migrateEmbedToAtlas(home, { dryRun });
  console.log(JSON.stringify(result, null, 2));
}
