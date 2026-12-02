#!/usr/bin/env node
/**
 * One-time offline migration script for Hostlet Travel Plugin SQLite DB (0.1.x -> 0.2.0).
 *
 * Converts legacy single-plan `trips` table (with `topic_id TEXT NOT NULL UNIQUE`, no `is_active`,
 * and no `trip_prep_items`) into the 0.2.0 multi-plan + interactive prep checklist schema,
 * with pre-flight WAL checkpoint verification, protected atomic backup creation,
 * post-migration row-count / foreign-key / integrity checks, and validated atomic rollback.
 *
 * Usage:
 *   node travel/scripts/migrate-0.1-to-0.2.mjs --check <path/to/travel.db>
 *   node travel/scripts/migrate-0.1-to-0.2.mjs --apply <path/to/travel.db> [--backup <path>]
 *   node travel/scripts/migrate-0.1-to-0.2.mjs --rollback <path/to/travel.db> --backup <path>
 */
import { constants, copyFileSync, existsSync, linkSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

function readSchemaState(db) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'trips'").get();
  const tripsSql = String(row?.sql ?? '');
  if (!tripsSql) {
    return { schema: 'empty', hasUniqueTopicId: false, hasIsActive: false, hasPrepTable: false };
  }
  const hasUniqueTopicId = /topic_id\s+TEXT\s+NOT\s+NULL\s+UNIQUE/i.test(tripsSql);
  const cols = db.prepare('PRAGMA table_info(trips)').all().map((c) => c.name);
  const hasIsActive = cols.includes('is_active');
  const prepRow = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'trip_prep_items'").get();
  const hasPrepTable = Boolean(prepRow?.name);
  const schema = hasUniqueTopicId || !hasIsActive ? 'legacy-0.1' : hasPrepTable ? 'v0.2' : 'partial-0.2';
  return { schema, hasUniqueTopicId, hasIsActive, hasPrepTable };
}

function readCounts(db) {
  const countOf = (table) => {
    const exists = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
    if (!exists?.name) return 0;
    return Number(db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get()?.c ?? 0);
  };
  return {
    trips: countOf('trips'),
    days: countOf('trip_days'),
    stops: countOf('trip_stops'),
    legs: countOf('trip_legs'),
    prepItems: countOf('trip_prep_items'),
  };
}

function verifyDb(db) {
  const integrityRows = db.prepare('PRAGMA integrity_check').all();
  const integrityOk = integrityRows.length === 1 && integrityRows[0]?.integrity_check === 'ok';
  const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
  return { integrityOk, integrityRows, fkViolations };
}

function assertWalCheckpoint(db, stageLabel) {
  const row = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
  const busy = Number(row?.busy ?? 0);
  const log = Number(row?.log ?? 0);
  const checkpointed = Number(row?.checkpointed ?? 0);
  // SQLite returns log = -1, checkpointed = -1 when journal_mode is not WAL; otherwise require full checkpoint with busy = 0.
  if (busy !== 0 || (log > 0 && checkpointed < log)) {
    throw new Error(
      `${stageLabel} WAL checkpoint incomplete (database may be in use by another process): ${JSON.stringify({
        busy,
        log,
        checkpointed,
      })}`,
    );
  }
  return { busy, log, checkpointed };
}

function openForInspect(absPath) {
  const db = new DatabaseSync(absPath);
  try {
    db.exec('PRAGMA query_only = ON;');
    return db;
  } catch (err) {
    try {
      db.close();
    } catch {}
    throw err;
  }
}

function cleanupSidecars(path) {
  rmSync(`${path}-wal`, { force: true });
  rmSync(`${path}-shm`, { force: true });
}

function cleanupTempFile(path) {
  cleanupSidecars(path);
  rmSync(path, { force: true });
}

/** Validate a standalone backup file on an isolated temp copy without ever mutating the backup or target DB. */
function validateStandaloneBackup(absBak, scratchDir) {
  const probePath = join(scratchDir, `.travel-backup-probe.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`);
  try {
    copyFileSync(absBak, probePath, constants.COPYFILE_EXCL);
    const db = openForInspect(probePath);
    try {
      const state = readSchemaState(db);
      if (state.schema === 'empty') {
        throw new Error(`Backup file is not a valid travel database (missing trips table): ${absBak}`);
      }
      const counts = readCounts(db);
      const verify = verifyDb(db);
      if (!verify.integrityOk || verify.fkViolations.length > 0) {
        throw new Error(`Backup file failed integrity/FK verification: ${JSON.stringify(verify)}`);
      }
      return { state, counts };
    } finally {
      try {
        db.close();
      } catch {}
    }
  } finally {
    cleanupTempFile(probePath);
  }
}

/** Write a backup without ever clobbering an existing backup file, using atomic link publication. */
function writeProtectedBackup(absSrc, absBak) {
  if (absSrc === absBak) {
    throw new Error(`Backup path must differ from database path: ${absBak}`);
  }
  if (existsSync(absBak)) {
    throw new Error(`Backup file already exists (refusing to overwrite): ${absBak}`);
  }
  const tmpBak = `${absBak}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    copyFileSync(absSrc, tmpBak, constants.COPYFILE_EXCL);
    // Validate the written backup copy before publishing it
    validateStandaloneBackup(tmpBak, dirname(absBak));
    // Hard-link atomically fails with EEXIST if another process created absBak in the meantime
    linkSync(tmpBak, absBak);
  } finally {
    cleanupTempFile(tmpBak);
  }
}

export function checkTravelDb(dbPath) {
  const abs = resolve(dbPath);
  if (!existsSync(abs)) {
    throw new Error(`Database not found: ${abs}`);
  }
  const db = openForInspect(abs);
  try {
    const state = readSchemaState(db);
    const counts = readCounts(db);
    const verify = verifyDb(db);
    return { dbPath: abs, ...state, counts, ...verify };
  } finally {
    db.close();
  }
}

export function rollbackTravelDb(dbPath, backupPath) {
  const absDb = resolve(dbPath);
  const absBak = resolve(backupPath);
  if (absDb === absBak) {
    throw new Error(`Backup path must differ from target database path: ${absBak}`);
  }
  if (!existsSync(absBak)) {
    throw new Error(`Backup file not found: ${absBak}`);
  }

  // 1. Validate standalone backup BEFORE touching target DB or its WAL/SHM files!
  const { state, counts } = validateStandaloneBackup(absBak, dirname(absDb));

  // 2. Stage a clean byte-for-byte copy in the target directory, then atomically swap it in
  const swapPath = `${absDb}.restore.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    copyFileSync(absBak, swapPath, constants.COPYFILE_EXCL);
    // Target DB is offline; clear stale WAL/SHM and atomically replace target file
    cleanupSidecars(absDb);
    renameSync(swapPath, absDb);
    cleanupSidecars(absDb);
  } catch (err) {
    cleanupTempFile(swapPath);
    throw err;
  }

  return { restored: true, dbPath: absDb, backupPath: absBak, ...state, counts };
}

export function migrateTravelDbToV2(dbPath, opts = {}) {
  const absDb = resolve(dbPath);
  if (!existsSync(absDb)) {
    throw new Error(`Database not found: ${absDb}`);
  }
  const backupPath = resolve(opts.backupPath ?? `${absDb}.bak-0.1.${Date.now()}`);

  // 1. Verify source DB & ensure WAL is fully checkpointed BEFORE creating protected backup
  const preDb = new DatabaseSync(absDb);
  let beforeState;
  let beforeCounts;
  try {
    assertWalCheckpoint(preDb, 'Pre-migration');
    beforeState = readSchemaState(preDb);
    beforeCounts = readCounts(preDb);
    const preVerify = verifyDb(preDb);
    if (!preVerify.integrityOk || preVerify.fkViolations.length > 0) {
      throw new Error(`Source DB failed pre-flight integrity/FK check: ${JSON.stringify(preVerify)}`);
    }
    if (beforeState.schema === 'v0.2') {
      return { migrated: false, alreadyV2: true, dbPath: absDb, counts: beforeCounts };
    }
    if (beforeState.schema === 'empty') {
      throw new Error(`Database has no trips table yet: ${absDb}`);
    }
  } finally {
    preDb.close();
  }

  // 2. Protect any existing backup and publish a verified standalone backup atomically
  writeProtectedBackup(absDb, backupPath);

  // 3. Apply schema conversion transactionally
  const db = new DatabaseSync(absDb);
  try {
    db.exec('PRAGMA foreign_keys = OFF;');
    try {
      db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE trips_v2 (
          id TEXT PRIMARY KEY,
          topic_id TEXT NOT NULL,
          title TEXT NOT NULL,
          region TEXT NOT NULL DEFAULT 'cn',
          default_provider TEXT NOT NULL DEFAULT 'amap',
          primary_mode TEXT NOT NULL DEFAULT 'drive',
          home_timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
          origin_json TEXT NOT NULL,
          return_point_json TEXT,
          start_date TEXT,
          end_date TEXT,
          currency TEXT NOT NULL DEFAULT 'CNY',
          budget_total REAL,
          gear_and_safety_notes TEXT,
          phone_sync_json TEXT,
          is_active INTEGER NOT NULL DEFAULT 1,
          version INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        INSERT INTO trips_v2 (
          id, topic_id, title, region, default_provider, primary_mode, home_timezone,
          origin_json, return_point_json, start_date, end_date, currency, budget_total,
          gear_and_safety_notes, phone_sync_json, is_active, version, created_at, updated_at
        )
        SELECT
          id, topic_id, title, region, default_provider, primary_mode, home_timezone,
          origin_json, return_point_json, start_date, end_date, currency, budget_total,
          gear_and_safety_notes, phone_sync_json, ${beforeState.hasIsActive ? 'is_active' : '1'}, version, created_at, updated_at
        FROM trips;
        DROP TABLE trips;
        ALTER TABLE trips_v2 RENAME TO trips;
        CREATE INDEX IF NOT EXISTS idx_trips_topic_active ON trips(topic_id, is_active DESC, updated_at DESC);

        CREATE TABLE IF NOT EXISTS trip_prep_items (
          id TEXT PRIMARY KEY,
          trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
          category TEXT NOT NULL DEFAULT 'general',
          text TEXT NOT NULL,
          done INTEGER NOT NULL DEFAULT 0,
          note TEXT,
          order_index INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_trip_prep_order ON trip_prep_items(trip_id, order_index);
        COMMIT;
      `);
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch {}
      throw err;
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
    }

    // 4. Post-migration verification (schema, row parity, FK check, integrity check, WAL checkpoint)
    const afterState = readSchemaState(db);
    const afterCounts = readCounts(db);
    const postVerify = verifyDb(db);
    const countsMatch =
      afterCounts.trips === beforeCounts.trips &&
      afterCounts.days === beforeCounts.days &&
      afterCounts.stops === beforeCounts.stops &&
      afterCounts.legs === beforeCounts.legs;
    if (afterState.schema !== 'v0.2' || !countsMatch || !postVerify.integrityOk || postVerify.fkViolations.length > 0) {
      throw new Error(
        `Post-migration verification failed: ${JSON.stringify({ afterState, beforeCounts, afterCounts, postVerify })}`,
      );
    }
    assertWalCheckpoint(db, 'Post-migration');
    return {
      migrated: true,
      dbPath: absDb,
      backupPath,
      schema: afterState.schema,
      counts: afterCounts,
      fkViolations: 0,
      integrityOk: true,
    };
  } catch (err) {
    try { db.close(); } catch {}
    // Auto-rollback on any failure (validated atomic swap)
    try {
      rollbackTravelDb(absDb, backupPath);
    } catch {
      // keep backup path in error
    }
    throw err;
  } finally {
    try { db.close(); } catch {}
  }
}

function runCli() {
  const args = process.argv.slice(2);
  let mode = '';
  let dbPath = '';
  let backupPath;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--check' || a === '--apply' || a === '--rollback') {
      mode = a;
    } else if (a === '--backup' && args[i + 1]) {
      backupPath = args[++i];
    } else if (!a.startsWith('--') && !dbPath) {
      dbPath = a;
    }
  }
  if (!mode || !dbPath) {
    console.error('Usage: migrate-0.1-to-0.2.mjs (--check | --apply | --rollback) <travel.db> [--backup <path>]');
    process.exit(2);
  }
  if (mode === '--check') {
    console.log(JSON.stringify(checkTravelDb(dbPath), null, 2));
  } else if (mode === '--apply') {
    console.log(JSON.stringify(migrateTravelDbToV2(dbPath, { backupPath }), null, 2));
  } else if (mode === '--rollback') {
    if (!backupPath) {
      console.error('--rollback requires --backup <path>');
      process.exit(2);
    }
    console.log(JSON.stringify(rollbackTravelDb(dbPath, backupPath), null, 2));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
