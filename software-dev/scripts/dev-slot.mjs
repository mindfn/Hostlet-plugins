#!/usr/bin/env node
/**
 * Lightweight external test/gate concurrency slot script for Hostlet multi-agent workflows.
 * Zero host core changes, zero daemon, zero external dependencies (Node >= 24, POSIX + Windows).
 *
 * Dual-mode:
 *   1) CLI: node dev-slot.mjs [--pool <name>] [--slots <n>] [--max-load-percent <p>] [--label <text>] [--timeout <sec>] -- <cmd> [args...]
 *      CLI status: node dev-slot.mjs --status [--pool <name>]
 *   2) Library: import { runWithSlot, readPoolStatus, computeAutoSlots, resolveSlotPolicy } from './dev-slot.mjs'
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import { availableParallelism, homedir, loadavg, tmpdir, totalmem } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF_PATH = fileURLToPath(import.meta.url);
const POOL_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/;
const OWNER_FILE_RE = /^owner\.([a-f0-9]+)\.json$/;
const SLOT_DIR_RE = /^slot-([1-9]\d*)$/;
const HELD_ENV = 'HOSTLET_DEV_SLOT_HELD';
const IS_POSIX = process.platform !== 'win32';
const DEFAULT_POLL_MS = 250;
const DEFAULT_DRAIN_MS = 3000;
const DEFAULT_CORRUPT_GRACE_MS = 3000;
const DEFAULT_ORPHAN_AGE_MS = 60_000;
const DEFAULT_MAX_LOAD_PERCENT = 120;
const CORES_PER_SLOT = 4;
const MEM_GIB_PER_SLOT = 4;
const MIN_SLOTS = 1;
const MAX_SLOTS = 16;
const MAX_LOAD_PERCENT_LIMIT = 400;
const WAIT_REPORT_INTERVAL_MS = 15_000;
const SIGNAL_NUMBERS = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGTERM: 15 };

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function isCiEnv(env = process.env) {
  const value = String(env.CI ?? '').trim().toLowerCase();
  return value !== '' && value !== '0' && value !== 'false';
}

export function isSkipEnv(env = process.env) {
  const value = String(env.HOSTLET_DEV_SLOT_SKIP ?? '').trim().toLowerCase();
  return value === '1' || value === 'true';
}

export function computeAutoSlots(cores = availableParallelism(), totalMemBytes = totalmem()) {
  const c = Math.max(1, Math.floor(Number(cores) || 1));
  const memGiB = Math.floor(Math.max(0, Number(totalMemBytes) || 0) / (1024 ** 3));
  const byCpu = Math.floor(c / CORES_PER_SLOT);
  const byMem = Math.floor(memGiB / MEM_GIB_PER_SLOT);
  return Math.max(MIN_SLOTS, Math.min(MAX_SLOTS, byCpu, byMem));
}

function defaultSlotRoot(env = process.env) {
  if (env.HOSTLET_DEV_SLOT_DIR) return resolve(env.HOSTLET_DEV_SLOT_DIR);
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  const dirName = uid !== undefined ? `hostlet-dev-slots-${uid}` : 'hostlet-dev-slots';
  return resolve(join(tmpdir(), dirName));
}

export function resolvePoolDir({ slotDir, pool = 'test', env = process.env } = {}) {
  const name = String(pool ?? 'test');
  if (!POOL_NAME_RE.test(name)) {
    throw new Error(`Invalid pool name "${name}": must match ${POOL_NAME_RE}`);
  }
  const slotRoot = slotDir ? resolve(slotDir) : defaultSlotRoot(env);
  const poolDir = resolve(slotRoot, name);
  const rel = relative(slotRoot, poolDir);
  if (rel !== name || rel.includes(sep) || rel.includes('/') || rel.includes('\\') || isAbsolute(rel)) {
    throw new Error(`Pool path escapes slot root: ${name}`);
  }
  return { slotRoot, pool: name, poolDir };
}

function parseStrictSlotCount(raw) {
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) throw new Error(`Invalid slot count "${raw}": expected integer ${MIN_SLOTS}..${MAX_SLOTS}`);
  const n = Number(text);
  if (!Number.isInteger(n) || n < MIN_SLOTS || n > MAX_SLOTS) {
    throw new Error(`Invalid slot count "${raw}": expected integer ${MIN_SLOTS}..${MAX_SLOTS}`);
  }
  return n;
}

function parseStrictMaxLoadPercent(raw) {
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`Invalid max-load-percent "${raw}": expected integer 0..${MAX_LOAD_PERCENT_LIMIT}`);
  }
  const n = Number(text);
  if (!Number.isInteger(n) || n < 0 || n > MAX_LOAD_PERCENT_LIMIT) {
    throw new Error(`Invalid max-load-percent "${raw}": expected integer 0..${MAX_LOAD_PERCENT_LIMIT}`);
  }
  return n;
}

function parseTimeoutSec(raw) {
  if (raw === undefined || raw === null || raw === '') return 0;
  const n = Number(String(raw).trim());
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`Invalid timeout "${raw}": expected non-negative number of seconds`);
  }
  return n;
}

function parseHeldPools(env = process.env) {
  const raw = env[HELD_ENV];
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

export function probePid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return 'dead';
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (error) {
    if (error && error.code === 'ESRCH') return 'dead';
    if (error && error.code === 'EPERM') return 'eperm';
    return 'alive';
  }
}

export function probePgid(pgid) {
  if (!IS_POSIX || !Number.isInteger(pgid) || pgid <= 0) return 'dead';
  try {
    process.kill(-pgid, 0);
    return 'alive';
  } catch (error) {
    if (error && error.code === 'ESRCH') return 'dead';
    if (error && error.code === 'EPERM') return 'eperm';
    return 'alive';
  }
}

function safeStat(path) {
  try { return statSync(path); } catch { return null; }
}

function readDirChecked(path) {
  try {
    return { ok: true, entries: readdirSync(path) };
  } catch (error) {
    if (error && error.code === 'ENOENT') return { ok: false, missing: true, code: 'ENOENT' };
    return { ok: false, missing: false, code: error && error.code ? String(error.code) : 'ERR' };
  }
}

function safeReadJson(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return { status: 'missing' };
    return { status: 'unreadable', code: error && error.code ? String(error.code) : 'ERR' };
  }
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { status: 'corrupt' };
    return { status: 'ok', data };
  } catch {
    return { status: 'corrupt' };
  }
}

function safeUnlink(path) {
  try { unlinkSync(path); } catch { /* ignore */ }
}

function safeRmdirNonRecursive(path) {
  try { rmdirSync(path); return true; } catch { return false; }
}

function replaceFileAtomic(tmpPath, destPath) {
  const attempts = IS_POSIX ? 1 : 4;
  for (let i = 0; i < attempts; i += 1) {
    try {
      renameSync(tmpPath, destPath);
      return;
    } catch (error) {
      const retryable = !IS_POSIX && error && (error.code === 'EPERM' || error.code === 'EBUSY' || error.code === 'EACCES');
      if (!retryable || i === attempts - 1) throw error;
      sleepSync(15);
    }
  }
}

function writeOwnerRecord(poolDir, slotDir, token, record) {
  const tmpPath = join(poolDir, `.update.${token}.${randomBytes(4).toString('hex')}.tmp`);
  const destPath = join(slotDir, `owner.${token}.json`);
  try {
    writeFileSync(tmpPath, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    replaceFileAtomic(tmpPath, destPath);
  } finally {
    safeUnlink(tmpPath);
  }
}

function formatDuration(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m${rem}s`;
}

function formatConfigValue(val) {
  try {
    const serialized = JSON.stringify(val);
    if (serialized !== undefined) return serialized;
  } catch { /* ignore */ }
  return Object.prototype.toString.call(val);
}

function readPluginSettingsFile({ configFile, env = process.env, primaryConfigPath } = {}) {
  const hasExplicitOpt = configFile !== undefined;
  const hasExplicitEnv = Object.hasOwn(env, 'HOSTLET_DEV_SLOT_CONFIG');
  if (hasExplicitOpt || hasExplicitEnv) {
    const raw = hasExplicitOpt ? configFile : env.HOSTLET_DEV_SLOT_CONFIG;
    if (raw === null || raw === undefined || String(raw).trim() === '') {
      return { path: null, status: 'disabled', data: null };
    }
    const target = resolve(String(raw));
    const res = safeReadJson(target);
    return { path: target, ...res };
  }

  // Hosts from alpha.11 on keep a plugin's settings in data/<id>/, earlier ones next to its code. The home this copy
  // is installed in comes before HOSTLET_HOME. The first file that exists decides, even when it cannot be read.
  const pluginDir = dirname(dirname(SELF_PATH));
  const home = env.HOSTLET_HOME || join(homedir(), '.hostlet');
  const candidates = [
    ...(primaryConfigPath
      ? [resolve(primaryConfigPath)]
      : [join(dirname(dirname(pluginDir)), 'data', 'software-dev', 'settings.json'), join(pluginDir, 'settings.json')]),
    join(home, 'data', 'software-dev', 'settings.json'),
    join(home, 'plugins', 'software-dev', 'settings.json'),
  ];
  let found;
  for (const path of candidates) {
    found = { path, ...safeReadJson(path) };
    if (found.status !== 'missing') break;
  }
  return found;
}

export function resolveSlotPolicy(options = {}) {
  const env = options.env ?? process.env;
  const cores = Math.max(1, Math.floor(options.cores ?? availableParallelism()));
  const totalMemBytes = options.totalMemBytes ?? totalmem();
  const memGiB = Math.round(totalMemBytes / (1024 ** 3));
  const autoSlots = computeAutoSlots(cores, totalMemBytes);
  const warnings = [];

  const hasCliSlots = options.slots !== undefined && options.slots !== null && options.slots !== '';
  const hasEnvSlots = env.HOSTLET_DEV_SLOTS !== undefined && env.HOSTLET_DEV_SLOTS !== '';
  const hasCliLoad = options.maxLoadPercent !== undefined && options.maxLoadPercent !== null && options.maxLoadPercent !== '';
  const hasEnvLoad = env.HOSTLET_DEV_SLOT_MAX_LOAD_PERCENT !== undefined && env.HOSTLET_DEV_SLOT_MAX_LOAD_PERCENT !== '';

  const needsConfig = !((hasCliSlots || hasEnvSlots) && (hasCliLoad || hasEnvLoad));
  let settings = null;
  let configPath = null;
  if (needsConfig) {
    const loaded = readPluginSettingsFile({
      configFile: options.configFile,
      env,
      primaryConfigPath: options.primaryConfigPath,
    });
    configPath = loaded.path;
    if (loaded.status === 'ok') {
      settings = loaded.data;
    } else if (loaded.status === 'corrupt' || loaded.status === 'unreadable') {
      warnings.push({
        key: `cfg:${loaded.path}:${loaded.status}`,
        text: `[dev-slot] 无法读取插件配置 ${loaded.path}（${loaded.status === 'corrupt' ? 'JSON 无效' : loaded.code}），回退默认策略`,
      });
    }
  }

  let slots;
  let slotsSource;
  if (hasCliSlots) {
    slots = parseStrictSlotCount(options.slots);
    slotsSource = 'cli';
  } else if (hasEnvSlots) {
    slots = parseStrictSlotCount(env.HOSTLET_DEV_SLOTS);
    slotsSource = 'env';
  } else if (settings && Object.hasOwn(settings, 'devSlots') && settings.devSlots !== undefined) {
    const val = settings.devSlots;
    if (typeof val === 'number' && Number.isInteger(val) && val >= 0 && val <= MAX_SLOTS) {
      if (val === 0) {
        slots = autoSlots;
        slotsSource = 'auto';
      } else {
        slots = val;
        slotsSource = 'config';
      }
    } else {
      const serialized = formatConfigValue(val);
      warnings.push({
        key: `cfg-field:devSlots:${serialized}`,
        text: `[dev-slot] 插件配置 devSlots=${serialized} 无效（需为 0..${MAX_SLOTS} 整数），回退自动推导（${autoSlots}）`,
      });
      slots = autoSlots;
      slotsSource = 'auto';
    }
  } else {
    slots = autoSlots;
    slotsSource = 'auto';
  }

  let maxLoadPercent;
  let loadSource;
  if (hasCliLoad) {
    maxLoadPercent = parseStrictMaxLoadPercent(options.maxLoadPercent);
    loadSource = 'cli';
  } else if (hasEnvLoad) {
    maxLoadPercent = parseStrictMaxLoadPercent(env.HOSTLET_DEV_SLOT_MAX_LOAD_PERCENT);
    loadSource = 'env';
  } else if (
    settings
    && Object.hasOwn(settings, 'devSlotMaxLoadPercent')
    && settings.devSlotMaxLoadPercent !== undefined
  ) {
    const val = settings.devSlotMaxLoadPercent;
    if (typeof val === 'number' && Number.isInteger(val) && val >= 0 && val <= MAX_LOAD_PERCENT_LIMIT) {
      maxLoadPercent = val;
      loadSource = 'config';
    } else {
      const serialized = formatConfigValue(val);
      warnings.push({
        key: `cfg-field:devSlotMaxLoadPercent:${serialized}`,
        text: `[dev-slot] 插件配置 devSlotMaxLoadPercent=${serialized} 无效（需为 0..${MAX_LOAD_PERCENT_LIMIT} 整数），回退默认（${DEFAULT_MAX_LOAD_PERCENT}%）`,
      });
      maxLoadPercent = DEFAULT_MAX_LOAD_PERCENT;
      loadSource = 'default';
    }
  } else {
    maxLoadPercent = DEFAULT_MAX_LOAD_PERCENT;
    loadSource = 'default';
  }

  const loadSupported = IS_POSIX || typeof options.getLoad1m === 'function';
  const rawLoad1m = loadSupported
    ? Number(typeof options.getLoad1m === 'function' ? options.getLoad1m() : loadavg()[0])
    : null;
  const load1m = rawLoad1m !== null && Number.isFinite(rawLoad1m) ? rawLoad1m : null;
  const loadThreshold = loadSupported && maxLoadPercent > 0 ? (cores * maxLoadPercent) / 100 : null;
  const highLoad = Boolean(loadThreshold !== null && load1m !== null && load1m >= loadThreshold);

  return {
    cores,
    memGiB,
    autoSlots,
    slots,
    slotsSource,
    maxLoadPercent,
    loadSource,
    loadSupported,
    load1m,
    loadThreshold,
    highLoad,
    configPath,
    warnings,
  };
}

function inspectSlotDir(slotDir, name) {
  const match = SLOT_DIR_RE.exec(name);
  const slotNum = match ? Number(match[1]) : null;
  const listed = readDirChecked(slotDir);
  if (!listed.ok) {
    if (listed.missing) return null;
    return {
      name, slot: slotNum, token: null, owner: null, pidAlive: false,
      childAlive: false, pgidAlive: false, orphanActive: false, corrupt: false, unreadable: true, empty: false,
      elapsedMs: 0,
    };
  }
  const entries = listed.entries;
  const ownerFiles = entries.filter((entry) => OWNER_FILE_RE.test(entry));
  if (ownerFiles.length === 0) {
    return {
      name, slot: slotNum, token: null, owner: null, pidAlive: false,
      childAlive: false, pgidAlive: false, orphanActive: false, corrupt: false, unreadable: false, empty: entries.length === 0,
      elapsedMs: 0,
    };
  }
  const fileName = ownerFiles[0];
  const fileToken = OWNER_FILE_RE.exec(fileName)[1];
  const filePath = join(slotDir, fileName);
  const parsed = safeReadJson(filePath);
  if (parsed.status !== 'ok') {
    if (parsed.status === 'missing') return null;
    return {
      name, slot: slotNum, token: fileToken, owner: null, pidAlive: false,
      childAlive: false, pgidAlive: false, orphanActive: false,
      corrupt: parsed.status === 'corrupt',
      unreadable: parsed.status === 'unreadable',
      empty: false,
      elapsedMs: 0,
    };
  }
  const owner = parsed.data;
  const pidState = probePid(owner.pid);
  const childState = owner.childPid ? probePid(owner.childPid) : 'dead';
  const pgidState = IS_POSIX && owner.pgid ? probePgid(owner.pgid) : 'dead';
  const pidAlive = pidState !== 'dead';
  const childAlive = childState !== 'dead';
  const pgidAlive = pgidState !== 'dead';
  const orphanActive = !pidAlive && (childAlive || pgidAlive);
  const elapsedMs = typeof owner.startedAt === 'number' ? Math.max(0, Date.now() - owner.startedAt) : 0;
  return {
    name, slot: slotNum, token: owner.token || fileToken, owner,
    pidAlive, childAlive, pgidAlive, orphanActive, corrupt: false, unreadable: false, empty: false, elapsedMs,
  };
}

function readPoolStatusByDir({ slotRoot, pool, poolDir }) {
  const listed = readDirChecked(poolDir);
  if (!listed.ok) {
    if (listed.missing) {
      return { slotRoot, pool, poolDir, readable: true, errorCode: null, slots: [] };
    }
    return { slotRoot, pool, poolDir, readable: false, errorCode: listed.code, slots: [] };
  }
  const entries = listed.entries
    .filter((entry) => SLOT_DIR_RE.test(entry))
    .sort((a, b) => Number(SLOT_DIR_RE.exec(a)[1]) - Number(SLOT_DIR_RE.exec(b)[1]));
  const slots = entries.map((name) => inspectSlotDir(join(poolDir, name), name)).filter(Boolean);
  return { slotRoot, pool, poolDir, readable: true, errorCode: null, slots };
}

export function readPoolStatus(options = {}) {
  const { slotDir, pool = 'test', env = process.env } = options;
  const resolved = resolvePoolDir({ slotDir, pool, env });
  return readPoolStatusByDir(resolved);
}

/**
 * Reap a dead slot directory WITHOUT sending any termination signals to recorded PID/PGID.
 * Waiters only observe liveness and must re-read the same token after confirming holder death.
 */
function reapStaleSlot(slotDir, { corruptGraceMs = DEFAULT_CORRUPT_GRACE_MS } = {}) {
  const listed = readDirChecked(slotDir);
  if (!listed.ok) return;
  const entries = listed.entries;
  if (entries.length === 0) {
    // Valid slots are never published empty; safe non-recursive rmdir ignores ENOTEMPTY if replaced concurrently.
    safeRmdirNonRecursive(slotDir);
    return;
  }
  const now = Date.now();
  for (const entry of entries) {
    const match = OWNER_FILE_RE.exec(entry);
    if (!match) continue;
    const fileToken = match[1];
    const filePath = join(slotDir, entry);
    const first = safeReadJson(filePath);
    if (first.status === 'missing' || first.status === 'unreadable') continue;
    if (first.status === 'corrupt') {
      const st = safeStat(filePath);
      if (st && now - st.mtimeMs >= corruptGraceMs) {
        safeUnlink(filePath);
        safeRmdirNonRecursive(slotDir);
      }
      continue;
    }
    const owner = first.data;
    if (probePid(owner.pid) !== 'dead') continue;

    // Holder is confirmed ESRCH; re-read the exact same owner.<token>.json so we never act on a stale pgid:null snapshot.
    const latest = safeReadJson(filePath);
    if (latest.status !== 'ok') continue;
    const latestOwner = latest.data;
    if ((latestOwner.token && latestOwner.token !== fileToken) || latestOwner.pid !== owner.pid) continue;
    if (probePid(latestOwner.pid) !== 'dead') continue;

    // Waiters NEVER kill childPid/pgid (PID/PGID may have been reused). Only reap when all recorded IDs are ESRCH.
    if (latestOwner.childPid && probePid(latestOwner.childPid) !== 'dead') continue;
    if (IS_POSIX && latestOwner.pgid && probePgid(latestOwner.pgid) !== 'dead') continue;

    safeUnlink(filePath);
    safeRmdirNonRecursive(slotDir);
  }
}

/**
 * Clean orphaned .pending.<token> / .update.*.tmp / .reap.* files without touching live waiters.
 * Never removes files in-place inside a .pending directory; atomically renames the whole directory first.
 */
export function reapOrphanScratch(poolDir, myToken, { orphanAgeMs = DEFAULT_ORPHAN_AGE_MS } = {}) {
  const listed = readDirChecked(poolDir);
  if (!listed.ok) return;
  const now = Date.now();
  for (const entry of listed.entries) {
    const full = join(poolDir, entry);
    if (entry.startsWith('.reap.')) {
      const st = safeStat(full);
      if (st && now - st.mtimeMs >= 5000) {
        try { rmSync(full, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      continue;
    }
    if (entry.startsWith('.update.') && entry.endsWith('.tmp')) {
      const st = safeStat(full);
      const parsed = safeReadJson(full);
      if (parsed.status === 'ok' && probePid(parsed.data.pid) === 'dead') {
        safeUnlink(full);
      } else if (parsed.status === 'corrupt' && st && now - st.mtimeMs >= orphanAgeMs) {
        safeUnlink(full);
      }
      continue;
    }
    if (!entry.startsWith('.pending.')) continue;
    const token = entry.slice('.pending.'.length);
    if (!token || token === myToken) continue;
    const ownerPath = join(full, `owner.${token}.json`);
    const parsed = safeReadJson(ownerPath);
    let canReap = false;
    if (parsed.status === 'ok') {
      // Live waiter (.pending) is NEVER touched regardless of queue duration.
      canReap = probePid(parsed.data.pid) === 'dead';
    } else if (parsed.status === 'unreadable') {
      // Unreadable owner file is never assumed dead.
      canReap = false;
    } else {
      const st = safeStat(full);
      canReap = Boolean(st && now - st.mtimeMs >= orphanAgeMs);
    }
    if (!canReap) continue;
    const reapDir = join(poolDir, `.reap.${randomBytes(6).toString('hex')}`);
    try {
      renameSync(full, reapDir);
    } catch {
      continue;
    }
    try { rmSync(reapDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

function formatHolderSummary(status) {
  if (!status.readable) {
    return `槽位目录不可列举（${status.errorCode}），暂缓抢占`;
  }
  const items = [];
  for (const info of status.slots) {
    const num = info.slot ?? '?';
    if (info.unreadable) {
      items.push(`#${num} 不可读（保留占用）`);
      continue;
    }
    if (info.corrupt) {
      items.push(`#${num} 记录异常`);
      continue;
    }
    if (!info.owner) continue;
    const label = info.owner.label ? ` ${info.owner.label}` : '';
    const extra = info.orphanActive
      ? `（持有者已退出，等待关联进程 ${info.owner.pgid || info.owner.childPid} 结束，可用 --status 核对）`
      : '';
    items.push(`#${num} pid=${info.owner.pid}${label} 已运行 ${formatDuration(info.elapsedMs)}${extra}`);
  }
  return items.length ? items.join('；') : '槽位切换中';
}

function formatHolderIdentityKey(status, policy) {
  const head = [
    status.readable ? 'r1' : `r0:${status.errorCode}`,
    `s:${policy.slots}`,
    policy.highLoad ? 'hi' : 'ok',
  ];
  const parts = [];
  for (const info of status.slots) {
    const num = info.slot ?? '?';
    if (info.owner) {
      parts.push(`${num}:${info.token ?? ''}:${info.owner.pid}:${info.orphanActive ? 1 : 0}`);
    } else if (info.unreadable) {
      parts.push(`${num}:unreadable:${info.token ?? ''}`);
    } else if (info.corrupt) {
      parts.push(`${num}:corrupt:${info.token ?? ''}`);
    } else if (info.empty) {
      parts.push(`${num}:empty`);
    }
  }
  return `${head.join(',')}|${parts.join('|')}`;
}

function normalizeCommands(commands) {
  const list = Array.isArray(commands) ? commands : [commands];
  if (!list.length) throw new Error('No command specified');
  return list.map((item) => {
    if (!item || typeof item.command !== 'string' || !item.command) {
      throw new Error('Command entry must include a non-empty command string');
    }
    return {
      command: item.command,
      args: Array.isArray(item.args) ? item.args.map(String) : [],
      cwd: item.cwd,
      env: item.env,
    };
  });
}

function runCommandSequenceDirect(commands, baseEnv, baseCwd) {
  return new Promise((resolvePromise, rejectPromise) => {
    let index = 0;
    let activeChild = null;
    const signals = IS_POSIX ? ['SIGINT', 'SIGTERM', 'SIGHUP'] : ['SIGINT', 'SIGTERM', 'SIGBREAK'];
    const handlers = signals.map((sig) => {
      const fn = () => {
        if (!activeChild) return;
        try { activeChild.kill(sig); } catch { /* ignore */ }
      };
      process.on(sig, fn);
      return [sig, fn];
    });
    const cleanup = () => {
      for (const [sig, fn] of handlers) process.off(sig, fn);
    };
    const next = () => {
      if (index >= commands.length) {
        cleanup();
        resolvePromise({ code: 0, signal: null });
        return;
      }
      const spec = commands[index++];
      const child = spawn(spec.command, spec.args, {
        cwd: spec.cwd ?? baseCwd,
        env: spec.env ? { ...baseEnv, ...spec.env } : baseEnv,
        stdio: 'inherit',
        detached: false,
      });
      activeChild = child;
      child.once('error', (error) => {
        activeChild = null;
        cleanup();
        rejectPromise(error);
      });
      child.once('exit', (code, signal) => {
        activeChild = null;
        if (signal || (code !== null && code !== 0)) {
          cleanup();
          resolvePromise({ code, signal });
          return;
        }
        next();
      });
    };
    next();
  });
}

function killOwnedTree(pid, signal) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (IS_POSIX) {
    try { process.kill(-pid, signal); } catch { /* ignore ESRCH */ }
    return;
  }
  const res = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  if (res.error || res.status !== 0) {
    try { process.kill(pid); } catch { /* ignore */ }
  }
}

async function drainOwnedPosixGroup(pgid, drainMs, signalSentAt = null) {
  if (!IS_POSIX || !Number.isInteger(pgid) || pgid <= 0) return true;
  if (probePgid(pgid) === 'dead') return true;
  let deadline;
  if (signalSentAt === null) {
    try { process.kill(-pgid, 'SIGTERM'); } catch { /* ignore */ }
    deadline = Date.now() + drainMs;
  } else {
    deadline = signalSentAt + drainMs;
  }
  while (Date.now() < deadline) {
    if (probePgid(pgid) === 'dead') return true;
    await sleep(Math.min(50, Math.max(5, deadline - Date.now())));
  }
  if (probePgid(pgid) !== 'dead') {
    try { process.kill(-pgid, 'SIGKILL'); } catch { /* ignore */ }
    // Wait until the kernel confirms the owned process group is gone before releasing the slot.
    while (probePgid(pgid) === 'alive') {
      await sleep(50);
    }
  }
  return probePgid(pgid) === 'dead';
}

function createPendingReservation(poolDir, { label, cwd, commandSummary, pool }) {
  const token = randomBytes(12).toString('hex');
  const pendingDir = join(poolDir, `.pending.${token}`);
  const ownerFileName = `owner.${token}.json`;
  const owner = {
    version: 1,
    token,
    pid: process.pid,
    ppid: process.ppid,
    childPid: null,
    pgid: null,
    startedAt: Date.now(),
    label,
    cwd,
    command: commandSummary,
    pool,
    slot: null,
  };
  mkdirSync(pendingDir, { mode: 0o700 });
  try {
    writeFileSync(join(pendingDir, ownerFileName), `${JSON.stringify(owner)}\n`, { mode: 0o600 });
  } catch (error) {
    try { rmSync(pendingDir, { recursive: true, force: true }); } catch { /* ignore */ }
    throw error;
  }
  return { token, pendingDir, ownerFileName, owner };
}

function releaseOwnReservation(slotDir, ownerFileName) {
  const ownerPath = join(slotDir, ownerFileName);
  try {
    unlinkSync(ownerPath);
  } catch (error) {
    if (!error || error.code !== 'ENOENT') return false;
  }
  safeRmdirNonRecursive(slotDir);
  return !existsSync(ownerPath);
}

function formatPolicyHeader(policy) {
  const slotTag = policy.slotsSource === 'auto'
    ? `${policy.slots}(auto:${policy.cores}cpu/${policy.memGiB}GiB)`
    : `${policy.slots}(${policy.slotsSource})`;
  let loadTag;
  if (!policy.loadSupported || policy.load1m === null) {
    loadTag = 'n/a';
  } else if (policy.loadThreshold === null) {
    loadTag = `${policy.load1m.toFixed(2)}/off`;
  } else {
    loadTag = `${policy.load1m.toFixed(2)}/${policy.loadThreshold.toFixed(2)}(${policy.maxLoadPercent}%)`;
  }
  return `slots=${slotTag} load=${loadTag}`;
}

export async function runWithSlot(options = {}, commandsInput) {
  const commands = normalizeCommands(commandsInput);
  // Snapshot startup environment and options so mid-wait mutations cannot switch pool paths or override CLI/env policy.
  const env = { ...(options.env ?? process.env) };
  const cwd = options.cwd ?? process.cwd();
  const stderr = options.stderr ?? process.stderr;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const drainMs = options.drainMs ?? DEFAULT_DRAIN_MS;
  const corruptGraceMs = options.corruptGraceMs ?? DEFAULT_CORRUPT_GRACE_MS;
  const fixedSlots = options.slots;
  const fixedMaxLoadPercent = options.maxLoadPercent;
  const fixedConfigFile = options.configFile;
  const fixedPrimaryConfigPath = options.primaryConfigPath;
  const fixedCores = options.cores;
  const fixedTotalMemBytes = options.totalMemBytes;
  const fixedGetLoad1m = options.getLoad1m;
  const afterClaimHook = options.afterClaimHook;
  const onWithdraw = options.onWithdraw;

  const resolvedPool = resolvePoolDir({
    slotDir: options.slotDir,
    pool: options.pool ?? 'test',
    env,
  });
  const { pool, poolDir } = resolvedPool;
  const readCurrentPoolStatus = () => readPoolStatusByDir(resolvedPool);
  const timeoutSec = parseTimeoutSec(options.timeout ?? env.HOSTLET_DEV_SLOT_TIMEOUT);
  const skip = options.skip ?? (isCiEnv(env) || isSkipEnv(env));

  const warnedKeys = new Set();
  const readPolicy = () => {
    const policy = resolveSlotPolicy({
      slots: fixedSlots,
      maxLoadPercent: fixedMaxLoadPercent,
      configFile: fixedConfigFile,
      primaryConfigPath: fixedPrimaryConfigPath,
      env,
      cores: fixedCores,
      totalMemBytes: fixedTotalMemBytes,
      getLoad1m: fixedGetLoad1m,
    });
    for (const warning of policy.warnings) {
      if (!warnedKeys.has(warning.key)) {
        warnedKeys.add(warning.key);
        stderr.write(`${warning.text}\n`);
      }
    }
    return policy;
  };

  // Validate explicit CLI / env options upfront even when skipped or re-entrant.
  let policy = readPolicy();

  if (skip) {
    const res = await runCommandSequenceDirect(commands, env, cwd);
    return { ...res, waitedMs: 0, slot: null, skipped: true, reentrant: false };
  }

  mkdirSync(poolDir, { recursive: true, mode: 0o700 });
  const realPoolDir = realpathSync(poolDir);
  const heldPools = parseHeldPools(env);
  if (heldPools.includes(realPoolDir)) {
    // Re-entrant inside an already-held slot for the same pool: stay in the outer process group (no detached, no gate).
    const res = await runCommandSequenceDirect(commands, env, cwd);
    return { ...res, waitedMs: 0, slot: null, skipped: false, reentrant: true };
  }

  const commandSummary = commands.map((c) => [c.command, ...c.args].join(' ')).join(' && ').slice(0, 240);
  const label = options.label ? String(options.label) : '';
  let pending = createPendingReservation(poolDir, { label, cwd, commandSummary, pool });

  let acquiredSlot = null;
  let acquiredDir = null;
  let unconfirmedClaim = null;
  let waitAbortedSignal = null;
  const waitSignals = IS_POSIX ? ['SIGINT', 'SIGTERM', 'SIGHUP'] : ['SIGINT', 'SIGTERM', 'SIGBREAK'];
  const waitHandlers = waitSignals.map((sig) => {
    const fn = () => { waitAbortedSignal = sig; };
    process.on(sig, fn);
    return [sig, fn];
  });

  const waitStart = Date.now();
  const waitDeadline = timeoutSec > 0 ? waitStart + timeoutSec * 1000 : Infinity;
  let notifiedWaiting = false;
  let lastReportAt = 0;
  let lastIdentityKey = '';
  let attempts = 0;

  const emitWaitingNotice = (currentStatus, currentPolicy, now) => {
    const waitedMs = now - waitStart;
    const summary = formatHolderSummary(currentStatus);
    const identityKey = formatHolderIdentityKey(currentStatus, currentPolicy);
    if (!notifiedWaiting || identityKey !== lastIdentityKey || now - lastReportAt >= WAIT_REPORT_INTERVAL_MS) {
      const activeCount = currentStatus.slots.length;
      let reasonPrefix;
      if (!currentStatus.readable) {
        reasonPrefix = notifiedWaiting ? `仍在等待（已等 ${formatDuration(waitedMs)}，池目录不可读）` : `等待槽位（池 ${pool} 目录不可读）`;
      } else if (currentPolicy.highLoad && activeCount > 0 && activeCount < currentPolicy.slots) {
        const loadDesc = `系统 1m 负载 ${currentPolicy.load1m.toFixed(2)} >= ${currentPolicy.loadThreshold.toFixed(2)}（${currentPolicy.maxLoadPercent}%）`;
        reasonPrefix = notifiedWaiting
          ? `仍在等待（已等 ${formatDuration(waitedMs)}，${loadDesc}）`
          : `高负载暂缓启动（池 ${pool}，${activeCount}/${currentPolicy.slots} 占用，${loadDesc}）`;
      } else {
        reasonPrefix = notifiedWaiting
          ? `仍在等待（已等 ${formatDuration(waitedMs)}）`
          : `等待槽位（池 ${pool}，${activeCount}/${currentPolicy.slots} 占用）`;
      }
      stderr.write(`[dev-slot] ${reasonPrefix}：${summary}\n`);
      notifiedWaiting = true;
      lastReportAt = now;
      lastIdentityKey = identityKey;
    }
  };

  const reapAllSlots = (myToken) => {
    const listed = readDirChecked(poolDir);
    if (!listed.ok) return false;
    for (const entry of listed.entries) {
      if (SLOT_DIR_RE.test(entry)) {
        reapStaleSlot(join(poolDir, entry), { corruptGraceMs });
      }
    }
    reapOrphanScratch(poolDir, myToken);
    return true;
  };

  const tryClaimCandidates = (candidates) => {
    for (const i of candidates) {
      const targetDir = join(poolDir, `slot-${i}`);
      try {
        renameSync(pending.pendingDir, targetDir);
        if (existsSync(join(targetDir, pending.ownerFileName))) {
          return { slot: i, dir: targetDir };
        }
        safeRmdirNonRecursive(targetDir);
      } catch (error) {
        const busy = error && (error.code === 'EEXIST' || error.code === 'ENOTEMPTY' || error.code === 'EPERM' || error.code === 'EACCES');
        if (!busy) throw error;
      }
    }
    return null;
  };

  try {
    while (acquiredSlot === null) {
      if (waitAbortedSignal) {
        const code = IS_POSIX ? 128 + (SIGNAL_NUMBERS[waitAbortedSignal] ?? 15) : 1;
        return { code, signal: waitAbortedSignal, waitedMs: Date.now() - waitStart, slot: null, skipped: false, reentrant: false };
      }
      if (Date.now() >= waitDeadline) {
        const waitedMs = Date.now() - waitStart;
        const status = readCurrentPoolStatus();
        const summary = formatHolderSummary(status);
        stderr.write(`[dev-slot] 等待池 ${pool} 槽位超时（${timeoutSec}s），当前占用：${summary}\n`);
        return { code: 124, signal: null, waitedMs, slot: null, skipped: false, reentrant: false };
      }
      attempts += 1;
      policy = readPolicy();

      // Reap stale slots across all existing slot numbers (including old high-numbered slots after shrink).
      reapAllSlots(pending.token);
      let status = readCurrentPoolStatus();

      let candidates = [];
      if (status.readable) {
        const activeCount = status.slots.length;
        if (policy.highLoad) {
          if (activeCount === 0) candidates = [1];
        } else if (activeCount < policy.slots) {
          candidates = Array.from({ length: policy.slots }, (_, idx) => idx + 1);
        }
      }

      if (waitAbortedSignal) {
        const code = IS_POSIX ? 128 + (SIGNAL_NUMBERS[waitAbortedSignal] ?? 15) : 1;
        return { code, signal: waitAbortedSignal, waitedMs: Date.now() - waitStart, slot: null, skipped: false, reentrant: false };
      }
      const claimed = candidates.length > 0 && Date.now() < waitDeadline
        ? tryClaimCandidates(candidates)
        : null;

      if (claimed) {
        unconfirmedClaim = { dir: claimed.dir, ownerFileName: pending.ownerFileName };
        if (typeof afterClaimHook === 'function') {
          await afterClaimHook({ slot: claimed.slot, slotDir: claimed.dir, token: pending.token });
        }
        // Post-claim admission recheck before launching gated child.
        const postPolicy = readPolicy();
        const postStatus = readCurrentPoolStatus();
        const totalOccupied = postStatus.slots.length;
        const admitted = postStatus.readable && (
          postPolicy.highLoad
            ? (totalOccupied === 1 && claimed.slot === 1)
            : (totalOccupied <= postPolicy.slots)
        );
        if (admitted && !waitAbortedSignal && Date.now() < waitDeadline) {
          unconfirmedClaim = null;
          policy = postPolicy;
          acquiredSlot = claimed.slot;
          acquiredDir = claimed.dir;
          break;
        }
        // Withdraw only our own reservation (on policy reject, timeout, or signal) and never reuse old .pending.<token>.
        const oldToken = pending.token;
        const released = releaseOwnReservation(claimed.dir, pending.ownerFileName);
        if (!released) {
          throw new Error(`Failed to withdraw reservation ${claimed.dir}/${pending.ownerFileName}`);
        }
        unconfirmedClaim = null;
        if (waitAbortedSignal) {
          const code = IS_POSIX ? 128 + (SIGNAL_NUMBERS[waitAbortedSignal] ?? 15) : 1;
          return { code, signal: waitAbortedSignal, waitedMs: Date.now() - waitStart, slot: null, skipped: false, reentrant: false };
        }
        const nowAfterWithdraw = Date.now();
        if (nowAfterWithdraw >= waitDeadline) {
          const waitedMs = nowAfterWithdraw - waitStart;
          const latestStatus = readCurrentPoolStatus();
          const summary = formatHolderSummary(latestStatus);
          stderr.write(`[dev-slot] 等待池 ${pool} 槽位超时（${timeoutSec}s），当前占用：${summary}\n`);
          return { code: 124, signal: null, waitedMs, slot: null, skipped: false, reentrant: false };
        }
        pending = createPendingReservation(poolDir, { label, cwd, commandSummary, pool });
        if (typeof onWithdraw === 'function') {
          await onWithdraw({ oldToken, newToken: pending.token, newPendingDir: pending.pendingDir, slot: claimed.slot });
        }
        policy = postPolicy;
        status = readCurrentPoolStatus();
        emitWaitingNotice(status, policy, nowAfterWithdraw);
        const remainingAfterWithdraw = waitDeadline - Date.now();
        if (remainingAfterWithdraw > 0) {
          const backoff = 50 + Math.floor(Math.random() * 100);
          await sleep(Math.min(backoff, remainingAfterWithdraw));
        }
        continue;
      }

      const now = Date.now();
      const waitedMs = now - waitStart;
      if (now >= waitDeadline) {
        const summary = formatHolderSummary(status);
        stderr.write(`[dev-slot] 等待池 ${pool} 槽位超时（${timeoutSec}s），当前占用：${summary}\n`);
        return { code: 124, signal: null, waitedMs, slot: null, skipped: false, reentrant: false };
      }
      emitWaitingNotice(status, policy, now);

      const jitter = Math.floor(Math.random() * Math.max(10, Math.floor(pollMs * 0.3)));
      const remainingMs = waitDeadline - Date.now();
      if (remainingMs <= 0) continue;
      await sleep(Math.min(pollMs + jitter, remainingMs));
    }
  } finally {
    for (const [sig, fn] of waitHandlers) process.off(sig, fn);
    if (acquiredSlot === null) {
      if (unconfirmedClaim) {
        releaseOwnReservation(unconfirmedClaim.dir, unconfirmedClaim.ownerFileName);
      }
      if (pending && existsSync(pending.pendingDir)) {
        try { rmSync(pending.pendingDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }
  }

  const waitedMs = Date.now() - waitStart;
  if (notifiedWaiting) {
    stderr.write(`[dev-slot] 已取得槽位 #${acquiredSlot}（等待 ${formatDuration(waitedMs)}），开始执行\n`);
  }

  const childEnv = {
    ...env,
    [HELD_ENV]: JSON.stringify([...heldPools, realPoolDir]),
  };

  let gate = null;
  let gatePid = null;
  let receivedSignal = null;
  let signalSentAt = null;
  let killEscalationTimer = null;
  let groupConfirmedGone = true;

  const armKillEscalation = (pid) => {
    if (!IS_POSIX || !pid || killEscalationTimer) return;
    killEscalationTimer = setTimeout(() => {
      killEscalationTimer = null;
      if (probePgid(pid) === 'alive') {
        try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ }
      }
    }, drainMs);
    if (typeof killEscalationTimer.unref === 'function') killEscalationTimer.unref();
  };

  const runHandlers = waitSignals.map((sig) => {
    const fn = () => {
      receivedSignal = sig;
      if (signalSentAt === null) signalSentAt = Date.now();
      if (gate && gate.pid) {
        killOwnedTree(gate.pid, sig);
        armKillEscalation(gate.pid);
      }
    };
    process.on(sig, fn);
    return [sig, fn];
  });

  try {
    gate = spawn(process.execPath, [SELF_PATH, '--run-gated'], {
      cwd,
      env: childEnv,
      detached: IS_POSIX,
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
    });
    await new Promise((resolveSpawn, rejectSpawn) => {
      gate.once('spawn', resolveSpawn);
      gate.once('error', rejectSpawn);
    });

    gatePid = gate.pid;
    groupConfirmedGone = !IS_POSIX;
    const updatedOwner = {
      ...pending.owner,
      startedAt: Date.now(),
      slot: acquiredSlot,
      childPid: gatePid,
      pgid: IS_POSIX ? gatePid : null,
    };
    try {
      writeOwnerRecord(poolDir, acquiredDir, pending.token, updatedOwner);
    } catch (error) {
      try { gate.disconnect(); } catch { /* ignore */ }
      killOwnedTree(gatePid, 'SIGTERM');
      if (IS_POSIX) groupConfirmedGone = await drainOwnedPosixGroup(gatePid, drainMs, Date.now());
      throw error;
    }

    if (receivedSignal) {
      try { gate.disconnect(); } catch { /* ignore */ }
      killOwnedTree(gatePid, receivedSignal);
      armKillEscalation(gatePid);
    } else {
      try {
        gate.send({ type: 'go', commands, cwd });
      } catch {
        // Gate already exited before receiving 'go'; exit listener below handles cleanup.
      }
    }

    const exitResult = await new Promise((resolveExit) => {
      gate.once('exit', (code, signal) => resolveExit({ code, signal }));
    });
    if (killEscalationTimer) {
      clearTimeout(killEscalationTimer);
      killEscalationTimer = null;
    }

    if (IS_POSIX && gatePid) {
      groupConfirmedGone = await drainOwnedPosixGroup(gatePid, drainMs, signalSentAt);
    }

    return {
      code: exitResult.code,
      signal: receivedSignal ?? exitResult.signal,
      waitedMs,
      slot: acquiredSlot,
      skipped: false,
      reentrant: false,
    };
  } finally {
    if (killEscalationTimer) {
      clearTimeout(killEscalationTimer);
      killEscalationTimer = null;
    }
    for (const [sig, fn] of runHandlers) process.off(sig, fn);
    const canRelease = !IS_POSIX || !gatePid || groupConfirmedGone || probePgid(gatePid) === 'dead';
    if (acquiredDir && canRelease) {
      safeUnlink(join(acquiredDir, pending.ownerFileName));
      safeRmdirNonRecursive(acquiredDir);
    }
  }
}

function runGatedChild() {
  let started = false;
  process.once('disconnect', () => {
    if (!started) process.exit(1);
  });
  process.once('message', async (message) => {
    if (!message || message.type !== 'go' || !Array.isArray(message.commands)) {
      process.exit(1);
      return;
    }
    started = true;
    try { process.disconnect(); } catch { /* ignore */ }
    try {
      const res = await runCommandSequenceDirect(message.commands, process.env, message.cwd ?? process.cwd());
      if (res.signal) {
        const code = IS_POSIX ? 128 + (SIGNAL_NUMBERS[res.signal] ?? 15) : 1;
        process.exit(code);
      }
      process.exit(res.code ?? 0);
    } catch (error) {
      process.stderr.write(`[dev-slot] 启动命令失败：${error && error.message ? error.message : String(error)}\n`);
      process.exit(127);
    }
  });
}

function printStatus(options) {
  const policy = resolveSlotPolicy(options);
  for (const warning of policy.warnings) {
    process.stderr.write(`${warning.text}\n`);
  }
  const status = readPoolStatus(options);
  if (!status.readable) {
    process.stderr.write(`[dev-slot] 无法列举槽位目录 ${status.poolDir}（${status.errorCode}）\n`);
    process.exit(1);
  }
  process.stdout.write(`pool=${status.pool} ${formatPolicyHeader(policy)} dir=${status.poolDir}\n`);
  if (!status.slots.length) {
    process.stdout.write('  (idle)\n');
    return;
  }
  for (const item of status.slots) {
    if (item.empty) {
      process.stdout.write(`  #${item.slot ?? '?'} (empty residual directory)\n`);
      continue;
    }
    if (item.unreadable) {
      process.stdout.write(`  #${item.slot ?? '?'} (unreadable owner file; preserved)\n`);
      continue;
    }
    if (item.corrupt || !item.owner) {
      process.stdout.write(`  #${item.slot ?? '?'} (corrupt owner file)\n`);
      continue;
    }
    const o = item.owner;
    const states = [
      `pid=${o.pid}(${item.pidAlive ? 'alive' : 'dead'})`,
      o.childPid ? `child=${o.childPid}(${item.childAlive ? 'alive' : 'dead'})` : null,
      IS_POSIX && o.pgid ? `pgid=${o.pgid}(${item.pgidAlive ? 'alive' : 'dead'})` : null,
    ].filter(Boolean).join(' ');
    process.stdout.write(
      `  #${item.slot} ${states} elapsed=${formatDuration(item.elapsedMs)} label=${o.label || '-'} cwd=${o.cwd || '-'}\n`,
    );
  }
}

function parseCliArgs(argv) {
  const opts = { pool: 'test', status: false, runGated: false };
  let i = 0;
  while (i < argv.length) {
    const arg = argv[i];
    if (arg === '--') { i += 1; break; }
    if (arg === '--run-gated') { opts.runGated = true; i += 1; continue; }
    if (arg === '--status') { opts.status = true; i += 1; continue; }
    if (
      arg === '--pool'
      || arg === '--slots'
      || arg === '--max-load-percent'
      || arg === '--label'
      || arg === '--timeout'
      || arg === '--slot-dir'
      || arg === '--config'
    ) {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`Missing value for ${arg}`);
      if (arg === '--pool') opts.pool = value;
      else if (arg === '--slots') opts.slots = value;
      else if (arg === '--max-load-percent') opts.maxLoadPercent = value;
      else if (arg === '--label') opts.label = value;
      else if (arg === '--timeout') opts.timeout = value;
      else if (arg === '--slot-dir') opts.slotDir = value;
      else if (arg === '--config') opts.configFile = value;
      i += 2;
      continue;
    }
    if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}`);
    break;
  }
  return { opts, cmdArgs: argv.slice(i) };
}

async function main() {
  let parsed;
  try {
    parsed = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`[dev-slot] ${error.message}\n`);
    process.exit(2);
  }
  const { opts, cmdArgs } = parsed;
  if (opts.runGated) {
    runGatedChild();
    return;
  }
  if (opts.status) {
    try {
      printStatus(opts);
    } catch (error) {
      process.stderr.write(`[dev-slot] ${error.message}\n`);
      process.exit(2);
    }
    return;
  }
  if (!cmdArgs.length) {
    process.stderr.write('Usage: dev-slot.mjs [--pool <name>] [--slots <n>] [--max-load-percent <p>] [--label <text>] [--timeout <sec>] -- <cmd> [args...]\n');
    process.exit(2);
  }
  try {
    const result = await runWithSlot(opts, { command: cmdArgs[0], args: cmdArgs.slice(1) });
    if (result.signal) {
      if (IS_POSIX) {
        process.exit(128 + (SIGNAL_NUMBERS[result.signal] ?? 15));
      }
      process.exit(1);
    }
    process.exit(result.code ?? 0);
  } catch (error) {
    process.stderr.write(`[dev-slot] ${error && error.message ? error.message : String(error)}\n`);
    process.exit(error && error.code === 'ENOENT' ? 127 : 2);
  }
}

function sameFile(a, b) {
  try { return realpathSync(a) === realpathSync(b); }
  catch { return resolve(a) === resolve(b); }
}

if (process.argv[1] && sameFile(process.argv[1], SELF_PATH)) {
  main();
}
