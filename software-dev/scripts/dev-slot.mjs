#!/usr/bin/env node
/**
 * Lightweight external test/gate concurrency slot script for Hostlet multi-agent workflows.
 * Zero host core changes, zero daemon, zero external dependencies (Node >= 24, POSIX + Windows).
 *
 * Dual-mode:
 *   1) CLI: node dev-slot.mjs [--pool <name>] [--slots <n>] [--label <text>] [--timeout <sec>] -- <cmd> [args...]
 *      CLI status: node dev-slot.mjs --status [--pool <name>]
 *   2) Library: import { runWithSlot, readPoolStatus } from './dev-slot.mjs'
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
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

function parseSlotCount(raw) {
  if (raw === undefined || raw === null || raw === '') return 1;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) throw new Error(`Invalid slot count "${raw}": expected integer 1..16`);
  const n = Number(text);
  if (!Number.isInteger(n) || n < 1 || n > 16) {
    throw new Error(`Invalid slot count "${raw}": expected integer 1..16`);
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

function safeReaddir(path) {
  try { return readdirSync(path); } catch { return []; }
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

function inspectSlotDir(slotDir, name) {
  const match = SLOT_DIR_RE.exec(name);
  const slotNum = match ? Number(match[1]) : null;
  const entries = safeReaddir(slotDir);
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

export function readPoolStatus({ slotDir, pool = 'test', env = process.env } = {}) {
  const { slotRoot, pool: poolName, poolDir } = resolvePoolDir({ slotDir, pool, env });
  const entries = safeReaddir(poolDir)
    .filter((entry) => SLOT_DIR_RE.test(entry))
    .sort((a, b) => Number(SLOT_DIR_RE.exec(a)[1]) - Number(SLOT_DIR_RE.exec(b)[1]));
  const slots = entries.map((name) => inspectSlotDir(join(poolDir, name), name));
  return { slotRoot, pool: poolName, poolDir, slots };
}

/**
 * Reap a dead slot directory WITHOUT sending any termination signals to recorded PID/PGID.
 * Waiters only observe liveness and must re-read the same token after confirming holder death.
 */
function reapStaleSlot(slotDir, { corruptGraceMs = DEFAULT_CORRUPT_GRACE_MS } = {}) {
  const entries = safeReaddir(slotDir);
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
function reapOrphanScratch(poolDir, myToken, { orphanAgeMs = DEFAULT_ORPHAN_AGE_MS } = {}) {
  const now = Date.now();
  for (const entry of safeReaddir(poolDir)) {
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

function formatHolderSummary(slots, limit) {
  const items = [];
  for (let i = 1; i <= limit; i += 1) {
    const info = slots.find((s) => s.slot === i);
    if (!info) continue;
    if (info.unreadable) {
      items.push(`#${i} owner 不可读（保留占用）`);
      continue;
    }
    if (!info.owner) continue;
    const label = info.owner.label ? ` ${info.owner.label}` : '';
    const extra = info.orphanActive
      ? `（持有者已退出，等待关联进程 ${info.owner.pgid || info.owner.childPid} 结束，可用 --status 核对）`
      : '';
    items.push(`#${i} pid=${info.owner.pid}${label} 已运行 ${formatDuration(info.elapsedMs)}${extra}`);
  }
  return items.length ? items.join('；') : '槽位切换中';
}

function formatHolderIdentityKey(slots, limit) {
  const parts = [];
  for (let i = 1; i <= limit; i += 1) {
    const info = slots.find((s) => s.slot === i);
    if (!info) continue;
    if (info.owner) {
      parts.push(`${i}:${info.token ?? ''}:${info.owner.pid}:${info.orphanActive ? 1 : 0}`);
    } else if (info.unreadable) {
      parts.push(`${i}:unreadable:${info.token ?? ''}`);
    } else if (info.corrupt) {
      parts.push(`${i}:corrupt:${info.token ?? ''}`);
    }
  }
  return parts.join('|');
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
    const onSignal = (sig) => {
      if (!activeChild) return;
      try { activeChild.kill(sig); } catch { /* ignore */ }
    };
    const signals = IS_POSIX ? ['SIGINT', 'SIGTERM', 'SIGHUP'] : ['SIGINT', 'SIGTERM', 'SIGBREAK'];
    for (const sig of signals) process.on(sig, onSignal);
    const cleanup = () => {
      for (const sig of signals) process.off(sig, onSignal);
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

export async function runWithSlot(options = {}, commandsInput) {
  const commands = normalizeCommands(commandsInput);
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const stderr = options.stderr ?? process.stderr;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const drainMs = options.drainMs ?? DEFAULT_DRAIN_MS;
  const corruptGraceMs = options.corruptGraceMs ?? DEFAULT_CORRUPT_GRACE_MS;

  const { pool, poolDir } = resolvePoolDir({
    slotDir: options.slotDir,
    pool: options.pool ?? 'test',
    env,
  });
  const slots = parseSlotCount(options.slots ?? env.HOSTLET_DEV_SLOTS);
  const timeoutSec = parseTimeoutSec(options.timeout ?? env.HOSTLET_DEV_SLOT_TIMEOUT);
  const skip = options.skip ?? (isCiEnv(env) || isSkipEnv(env));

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

  const token = randomBytes(12).toString('hex');
  const pendingDir = join(poolDir, `.pending.${token}`);
  const ownerFileName = `owner.${token}.json`;
  const commandSummary = commands.map((c) => [c.command, ...c.args].join(' ')).join(' && ').slice(0, 240);
  const label = options.label ? String(options.label) : '';
  const initialOwner = {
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
  writeFileSync(join(pendingDir, ownerFileName), `${JSON.stringify(initialOwner)}\n`, { mode: 0o600 });

  let acquiredSlot = null;
  let acquiredDir = null;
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

  const tryAcquireOnce = () => {
    for (let i = 1; i <= slots; i += 1) {
      const targetDir = join(poolDir, `slot-${i}`);
      try {
        renameSync(pendingDir, targetDir);
        if (existsSync(join(targetDir, ownerFileName))) {
          acquiredSlot = i;
          acquiredDir = targetDir;
          return true;
        }
        safeRmdirNonRecursive(targetDir);
      } catch (error) {
        const busy = error && (error.code === 'EEXIST' || error.code === 'ENOTEMPTY' || error.code === 'EPERM' || error.code === 'EACCES');
        if (!busy) throw error;
      }
    }
    return false;
  };

  try {
    while (acquiredSlot === null) {
      if (waitAbortedSignal) {
        const code = IS_POSIX ? 128 + (SIGNAL_NUMBERS[waitAbortedSignal] ?? 15) : 1;
        return { code, signal: waitAbortedSignal, waitedMs: Date.now() - waitStart, slot: null, skipped: false, reentrant: false };
      }
      if (attempts > 0 && Date.now() >= waitDeadline) {
        const waitedMs = Date.now() - waitStart;
        const status = readPoolStatus({ slotDir: options.slotDir, pool, env });
        const summary = formatHolderSummary(status.slots, slots);
        stderr.write(`[dev-slot] 等待池 ${pool} 槽位超时（${timeoutSec}s），当前占用：${summary}\n`);
        return { code: 124, signal: null, waitedMs, slot: null, skipped: false, reentrant: false };
      }
      attempts += 1;
      if (tryAcquireOnce()) break;

      for (let i = 1; i <= slots; i += 1) {
        reapStaleSlot(join(poolDir, `slot-${i}`), { corruptGraceMs });
      }
      reapOrphanScratch(poolDir, token);

      if (Date.now() < waitDeadline && tryAcquireOnce()) break;

      const now = Date.now();
      const waitedMs = now - waitStart;
      const status = readPoolStatus({ slotDir: options.slotDir, pool, env });
      const summary = formatHolderSummary(status.slots, slots);
      const identityKey = formatHolderIdentityKey(status.slots, slots);
      if (now >= waitDeadline) {
        stderr.write(`[dev-slot] 等待池 ${pool} 槽位超时（${timeoutSec}s），当前占用：${summary}\n`);
        return { code: 124, signal: null, waitedMs, slot: null, skipped: false, reentrant: false };
      }
      if (!notifiedWaiting || identityKey !== lastIdentityKey || now - lastReportAt >= WAIT_REPORT_INTERVAL_MS) {
        const prefix = notifiedWaiting ? `仍在等待（已等 ${formatDuration(waitedMs)}）` : `等待槽位（池 ${pool}，${slots}/${slots} 占用）`;
        stderr.write(`[dev-slot] ${prefix}：${summary}\n`);
        notifiedWaiting = true;
        lastReportAt = now;
        lastIdentityKey = identityKey;
      }

      const jitter = Math.floor(Math.random() * Math.max(10, Math.floor(pollMs * 0.3)));
      const remainingMs = waitDeadline - Date.now();
      if (remainingMs <= 0) continue;
      await sleep(Math.min(pollMs + jitter, remainingMs));
    }
  } finally {
    for (const [sig, fn] of waitHandlers) process.off(sig, fn);
    if (acquiredSlot === null && existsSync(pendingDir)) {
      try { rmSync(pendingDir, { recursive: true, force: true }); } catch { /* ignore */ }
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
      ...initialOwner,
      startedAt: Date.now(),
      slot: acquiredSlot,
      childPid: gatePid,
      pgid: IS_POSIX ? gatePid : null,
    };
    try {
      writeOwnerRecord(poolDir, acquiredDir, token, updatedOwner);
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
      safeUnlink(join(acquiredDir, ownerFileName));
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
  const status = readPoolStatus(options);
  process.stdout.write(`pool=${status.pool} dir=${status.poolDir}\n`);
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
    if (arg === '--pool' || arg === '--slots' || arg === '--label' || arg === '--timeout' || arg === '--slot-dir') {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`Missing value for ${arg}`);
      if (arg === '--pool') opts.pool = value;
      else if (arg === '--slots') opts.slots = value;
      else if (arg === '--label') opts.label = value;
      else if (arg === '--timeout') opts.timeout = value;
      else if (arg === '--slot-dir') opts.slotDir = value;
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
    process.stderr.write('Usage: dev-slot.mjs [--pool <name>] [--slots <n>] [--label <text>] [--timeout <sec>] -- <cmd> [args...]\n');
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
