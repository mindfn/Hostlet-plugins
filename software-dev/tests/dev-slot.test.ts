import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { probePgid, probePid, readPoolStatus, runWithSlot } from '../scripts/dev-slot.mjs';

const execFileAsync = promisify(execFile);
const slotScript = fileURLToPath(new URL('../scripts/dev-slot.mjs', import.meta.url));
const isPosix = process.platform !== 'win32';

function makeTempDir(prefix = 'dev-slot-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function cleanSlotEnv(slotDir, extra = {}) {
  const env = { ...process.env };
  delete env.CI;
  delete env.HOSTLET_DEV_SLOT_SKIP;
  delete env.HOSTLET_DEV_SLOT_HELD;
  delete env.HOSTLET_DEV_SLOTS;
  delete env.HOSTLET_DEV_SLOT_TIMEOUT;
  env.HOSTLET_DEV_SLOT_DIR = slotDir;
  return { ...env, ...extra };
}

async function waitUntil(fn, timeoutMs = 10_000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await sleep(stepMs);
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

function runCli(args, env) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [slotScript, ...args], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.once('exit', (code, signal) => resolvePromise({ code, signal, stdout, stderr }));
  });
}

async function findDeadPid() {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  const pid = child.pid;
  assert.ok(pid && pid > 0);
  await new Promise((resolveExit) => child.once('exit', resolveExit));
  await waitUntil(() => probePid(pid) === 'dead', 3000, 10);
  return pid;
}

test('idle slot acquisition produces zero extra stdout/stderr and preserves exit codes', async () => {
  const dir = makeTempDir();
  try {
    const env = cleanSlotEnv(dir);
    const ok = await runCli(['--label', 'idle-ok', '--', process.execPath, '-e', 'process.stdout.write("hello")'], env);
    assert.equal(ok.code, 0);
    assert.equal(ok.stdout, 'hello');
    assert.equal(ok.stderr, '');

    const fail = await runCli(['--label', 'idle-fail', '--', process.execPath, '-e', 'process.exit(7)'], env);
    assert.equal(fail.code, 7);
    assert.equal(fail.stderr, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--pool rejects traversal and invalid pool names', async () => {
  const dir = makeTempDir();
  try {
    const env = cleanSlotEnv(dir);
    for (const bad of ['.', '..', '../escape', 'a/b', 'a\\b', '', '-bad']) {
      const res = await runCli(['--pool', bad, '--status'], env);
      assert.equal(res.code, 2, `expected pool "${bad}" to be rejected`);
      assert.match(res.stderr, /Invalid pool name/);
    }
    const badSlots = await runCli(['--slots', '0', '--', process.execPath, '-e', 'process.exit(0)'], env);
    assert.equal(badSlots.code, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('slots=1 serializes concurrent runs and writes waiting notices only to stderr', async () => {
  const dir = makeTempDir();
  try {
    const env = cleanSlotEnv(dir);
    const activeFile = join(dir, 'active.log');
    const readyA = join(dir, 'ready-a');
    const releaseA = join(dir, 'release-a');
    const script = `
      import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
      const [tag, ready, release, log] = process.argv.slice(1);
      appendFileSync(log, tag + ':start\\n');
      if (ready) writeFileSync(ready, String(process.pid));
      if (release) {
        while (!existsSync(release)) await new Promise((r) => setTimeout(r, 20));
      }
      appendFileSync(log, tag + ':end\\n');
      process.stdout.write('out:' + tag);
    `;

    const runA = runCli(['--label', 'job-a', '--', process.execPath, '--input-type=module', '-e', script, 'A', readyA, releaseA, activeFile], env);
    await waitUntil(() => existsSync(readyA));

    // Verify --status sees active holder.
    const status = await runCli(['--status'], env);
    assert.equal(status.code, 0);
    assert.match(status.stdout, /#1 pid=\d+\(alive\).*label=job-a/);

    const runB = runCli(['--label', 'job-b', '--', process.execPath, '--input-type=module', '-e', script, 'B', '', '', activeFile], env);
    await sleep(350);
    // B must still be waiting while A holds slot-1.
    const logMid = readFileSync(activeFile, 'utf8');
    assert.equal(logMid, 'A:start\n');

    writeFileSync(releaseA, 'go');
    const [resA, resB] = await Promise.all([runA, runB]);
    assert.equal(resA.code, 0);
    assert.equal(resB.code, 0);
    assert.equal(resA.stdout, 'out:A');
    assert.equal(resB.stdout, 'out:B');
    assert.equal(resA.stderr, '');
    assert.match(resB.stderr, /等待槽位/);
    assert.match(resB.stderr, /已取得槽位 #1/);

    const events = readFileSync(activeFile, 'utf8').trim().split('\n');
    assert.deepEqual(events, ['A:start', 'A:end', 'B:start', 'B:end']);

    const afterStatus = await runCli(['--status'], env);
    assert.match(afterStatus.stdout, /\(idle\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('slots=2 allows 2 concurrent runs and queues the 3rd', async () => {
  const dir = makeTempDir();
  try {
    const env = cleanSlotEnv(dir, { HOSTLET_DEV_SLOTS: '2' });
    const r1 = join(dir, 'r1');
    const r2 = join(dir, 'r2');
    const r3 = join(dir, 'r3');
    const go1 = join(dir, 'go1');
    const go2 = join(dir, 'go2');
    const worker = `
      import { existsSync, writeFileSync } from 'node:fs';
      const [ready, go] = process.argv.slice(1);
      writeFileSync(ready, '1');
      if (go) while (!existsSync(go)) await new Promise((r) => setTimeout(r, 20));
    `;
    const p1 = runCli(['--label', 'w1', '--', process.execPath, '--input-type=module', '-e', worker, r1, go1], env);
    const p2 = runCli(['--label', 'w2', '--', process.execPath, '--input-type=module', '-e', worker, r2, go2], env);
    await waitUntil(() => existsSync(r1) && existsSync(r2));

    const p3 = runCli(['--label', 'w3', '--', process.execPath, '--input-type=module', '-e', worker, r3, ''], env);
    await sleep(300);
    assert.equal(existsSync(r3), false, '3rd worker must wait when 2/2 slots are occupied');

    writeFileSync(go1, '1');
    await waitUntil(() => existsSync(r3));
    writeFileSync(go2, '1');
    const results = await Promise.all([p1, p2, p3]);
    assert.deepEqual(results.map((r) => r.code), [0, 0, 0]);
    assert.match(results[2].stderr, /等待槽位/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('timeout returns 124 and CI=1 or HOSTLET_DEV_SLOT_SKIP=1 bypass busy slots', async () => {
  const dir = makeTempDir();
  try {
    const env = cleanSlotEnv(dir);
    const ready = join(dir, 'ready');
    const release = join(dir, 'release');
    const holder = runCli([
      '--label', 'blocker', '--', process.execPath, '-e',
      `const fs=require('node:fs'); fs.writeFileSync(${JSON.stringify(ready)}, '1'); const t=setInterval(()=>{ if(fs.existsSync(${JSON.stringify(release)})){ clearInterval(t); process.exit(0); } }, 20);`,
    ], env);
    await waitUntil(() => existsSync(ready));

    const timedOut = await runCli(['--timeout', '0.3', '--', process.execPath, '-e', 'process.exit(0)'], env);
    assert.equal(timedOut.code, 124);
    assert.match(timedOut.stderr, /超时/);
    assert.match(timedOut.stderr, /blocker/);

    const skippedEnv = await runCli(['--', process.execPath, '-e', 'process.stdout.write("skip-ok")'], cleanSlotEnv(dir, { HOSTLET_DEV_SLOT_SKIP: '1' }));
    assert.equal(skippedEnv.code, 0);
    assert.equal(skippedEnv.stdout, 'skip-ok');
    assert.equal(skippedEnv.stderr, '');

    const ciEnv = await runCli(['--', process.execPath, '-e', 'process.stdout.write("ci-ok")'], cleanSlotEnv(dir, { CI: 'true' }));
    assert.equal(ciEnv.code, 0);
    assert.equal(ciEnv.stdout, 'ci-ok');
    assert.equal(ciEnv.stderr, '');

    writeFileSync(release, '1');
    const holderRes = await holder;
    assert.equal(holderRes.code, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prepared directory rename prevents dual-hold even when waiter A pauses before rename', () => {
  const dir = makeTempDir();
  try {
    const pool = join(dir, 'test');
    mkdirSync(pool, { recursive: true });
    const pendingA = join(pool, '.pending.aaaa');
    const pendingB = join(pool, '.pending.bbbb');
    const slot1 = join(pool, 'slot-1');
    mkdirSync(pendingA);
    writeFileSync(join(pendingA, 'owner.aaaa.json'), JSON.stringify({ token: 'aaaa', pid: process.pid }));
    mkdirSync(pendingB);
    writeFileSync(join(pendingB, 'owner.bbbb.json'), JSON.stringify({ token: 'bbbb', pid: process.pid }));

    renameSync(pendingB, slot1);
    assert.throws(
      () => renameSync(pendingA, slot1),
      (error) => ['ENOTEMPTY', 'EEXIST', 'EPERM', 'EACCES'].includes(error.code),
    );
    assert.deepEqual(readdirSync(slot1), ['owner.bbbb.json']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('live waiter .pending directory aged over 60s is preserved while dead .pending is reaped', async () => {
  const dir = makeTempDir();
  try {
    const env = cleanSlotEnv(dir);
    const poolDir = join(dir, 'test');
    mkdirSync(poolDir, { recursive: true });

    const liveToken = '111111111111111111111111';
    const livePending = join(poolDir, `.pending.${liveToken}`);
    mkdirSync(livePending);
    const liveOwnerFile = join(livePending, `owner.${liveToken}.json`);
    writeFileSync(liveOwnerFile, JSON.stringify({ version: 1, token: liveToken, pid: process.pid, childPid: null, pgid: null }));
    const oldTime = new Date(Date.now() - 120_000);
    utimesSync(liveOwnerFile, oldTime, oldTime);
    utimesSync(livePending, oldTime, oldTime);

    const deadPid = await findDeadPid();
    const deadToken = '222222222222222222222222';
    const deadPending = join(poolDir, `.pending.${deadToken}`);
    mkdirSync(deadPending);
    writeFileSync(join(deadPending, `owner.${deadToken}.json`), JSON.stringify({ version: 1, token: deadToken, pid: deadPid, childPid: null, pgid: null }));

    // Create a dead slot-1 so the incoming waiter runs reaping before acquiring slot-1.
    const slot1 = join(poolDir, 'slot-1');
    const staleToken = '333333333333333333333333';
    mkdirSync(slot1);
    writeFileSync(join(slot1, `owner.${staleToken}.json`), JSON.stringify({ version: 1, token: staleToken, pid: deadPid, childPid: null, pgid: null }));

    const res = await runCli(['--label', 'reaper', '--', process.execPath, '-e', 'process.exit(0)'], env);
    assert.equal(res.code, 0);

    // Dead .pending was reaped, live .pending over 60s old is intact with its owner file.
    assert.equal(existsSync(deadPending), false);
    assert.equal(existsSync(livePending), true);
    assert.equal(existsSync(liveOwnerFile), true);

    // Live waiter can still rename its intact .pending directory into slot-1.
    renameSync(livePending, slot1);
    assert.deepEqual(readdirSync(slot1), [`owner.${liveToken}.json`]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('same-pool re-entrancy passes through without deadlock or new process group, and distinct slotDir isolates', async () => {
  const dirA = makeTempDir('dev-slot-a-');
  const dirB = makeTempDir('dev-slot-b-');
  try {
    const env = cleanSlotEnv(dirA);
    const innerScript = `
      import { execFileSync } from 'node:child_process';
      import { runWithSlot } from ${JSON.stringify(new URL('../scripts/dev-slot.mjs', import.meta.url).href)};
      const pgidOf = (pid) => process.platform === 'win32' ? null : Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8' }).trim());
      const outerPgid = pgidOf(process.pid);
      const re = await runWithSlot({ slotDir: ${JSON.stringify(dirA)}, pool: 'test' }, {
        command: process.execPath,
        args: ['-e', 'process.stdout.write(JSON.stringify({ pid: process.pid, pgid: process.platform === "win32" ? null : Number(require("node:child_process").execFileSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" }).trim()) }))'],
      });
      const iso = await runWithSlot({ slotDir: ${JSON.stringify(dirB)}, pool: 'test' }, {
        command: process.execPath,
        args: ['-e', 'process.exit(0)'],
      });
      process.stdout.write('\\n' + JSON.stringify({ outerPgid, reentrant: re.reentrant, isoSlot: iso.slot, isoReentrant: iso.reentrant }));
    `;
    const res = await runCli(['--label', 'outer', '--', process.execPath, '--input-type=module', '-e', innerScript], env);
    assert.equal(res.code, 0, res.stderr);
    const lines = res.stdout.trim().split('\n');
    const childInfo = JSON.parse(lines[0]);
    const summary = JSON.parse(lines[1]);
    assert.equal(summary.reentrant, true);
    assert.equal(summary.isoSlot, 1);
    assert.equal(summary.isoReentrant, false);
    if (isPosix) {
      assert.equal(childInfo.pgid, summary.outerPgid, 're-entrant child must stay in outer process group');
    }
  } finally {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test('gated child exits without running target command if parent IPC disconnects before go', async () => {
  const dir = makeTempDir();
  try {
    const marker = join(dir, 'should-not-exist');
    const gate = spawn(process.execPath, [slotScript, '--run-gated'], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    await new Promise((resolveSpawn) => gate.once('spawn', resolveSpawn));
    // Simulate parent crash/disconnect before sending { type: 'go' }.
    gate.disconnect();
    const exitCode = await new Promise((resolveExit) => gate.once('exit', (code) => resolveExit(code)));
    assert.equal(exitCode, 1);
    assert.equal(existsSync(marker), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('holder cleans up grandchild before releasing slot when leader exits early (POSIX)', { skip: !isPosix }, async () => {
  const dir = makeTempDir();
  try {
    const env = cleanSlotEnv(dir);
    const grandchildPidFile = join(dir, 'gc.pid');
    const leaderScript = `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(gc.pid));
      gc.unref();
      process.exit(0);
    `;
    const res = await runCli(['--label', 'early-exit', '--', process.execPath, '-e', leaderScript], env);
    assert.equal(res.code, 0);
    const gcPid = Number(readFileSync(grandchildPidFile, 'utf8'));
    assert.ok(gcPid > 1);
    assert.equal(probePid(gcPid), 'dead', 'grandchild must be terminated before slot release');
    assert.equal(readPoolStatus({ slotDir: dir, pool: 'test', env }).slots.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('holder SIGTERM cleans process tree and releases slot', async () => {
  const dir = makeTempDir();
  try {
    const env = cleanSlotEnv(dir);
    const gcPidFile = join(dir, 'gc.pid');
    const runnerScript = `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      fs.writeFileSync(${JSON.stringify(gcPidFile)}, String(gc.pid));
      setInterval(() => {}, 1000);
    `;
    const wrapper = spawn(process.execPath, [slotScript, '--label', 'sigterm-test', '--', process.execPath, '-e', runnerScript], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await waitUntil(() => existsSync(gcPidFile) && readFileSync(gcPidFile, 'utf8').trim().length > 0);
    const gcPid = Number(readFileSync(gcPidFile, 'utf8').trim());
    assert.equal(probePid(gcPid), 'alive');

    if (isPosix) {
      wrapper.kill('SIGTERM');
    } else {
      // On Windows, test library-level cleanup via runWithSlot or process termination.
      wrapper.kill();
    }
    await new Promise((resolveExit) => wrapper.once('exit', resolveExit));

    if (isPosix) {
      await waitUntil(() => probePid(gcPid) === 'dead', 5000, 25);
      assert.equal(readPoolStatus({ slotDir: dir, pool: 'test', env }).slots.length, 0);
    } else {
      // Clean up the grandchild explicitly on Windows if external TerminateProcess bypassed JS signal handlers.
      try { await execFileAsync('taskkill', ['/PID', String(gcPid), '/T', '/F']); } catch { /* already gone */ }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('after holder SIGKILL post-go, waiter re-reads token, waits without killing live group, and reaps once group exits (POSIX)', { skip: !isPosix }, async () => {
  const dir = makeTempDir();
  try {
    const env = cleanSlotEnv(dir);
    const readyFile = join(dir, 'worker.ready');
    const releaseFile = join(dir, 'worker.release');
    const workerScript = `
      const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(readyFile)}, String(process.pid));
      const t = setInterval(() => {
        if (fs.existsSync(${JSON.stringify(releaseFile)})) {
          clearInterval(t);
          process.exit(0);
        }
      }, 25);
    `;
    const holder = spawn(process.execPath, [slotScript, '--label', 'killed-holder', '--', process.execPath, '-e', workerScript], {
      env,
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    await waitUntil(() => existsSync(readyFile) && readFileSync(readyFile, 'utf8').trim().length > 0);
    const workerPid = Number(readFileSync(readyFile, 'utf8').trim());
    assert.equal(probePid(workerPid), 'alive');

    // Verify owner file has recorded pgid before killing holder.
    const statusBefore = readPoolStatus({ slotDir: dir, pool: 'test', env });
    assert.equal(statusBefore.slots.length, 1);
    const recordedPgid = statusBefore.slots[0].owner.pgid;
    assert.ok(recordedPgid && recordedPgid > 1);

    // Force-kill the holder wrapper with SIGKILL.
    holder.kill('SIGKILL');
    await new Promise((resolveExit) => holder.once('exit', resolveExit));
    await waitUntil(() => probePid(holder.pid) === 'dead');

    // Waiter with short timeout must observe dead holder + live pgid, keep waiting (124), and NEVER kill the worker.
    const blocked = await runCli(['--timeout', '0.4', '--', process.execPath, '-e', 'process.exit(0)'], env);
    assert.equal(blocked.code, 124);
    assert.match(blocked.stderr, /持有者已退出/);
    assert.equal(probePid(workerPid), 'alive', 'waiter must NEVER kill the orphaned worker process');
    assert.equal(probePgid(recordedPgid), 'alive');

    // Start another waiter and let the orphaned worker finish naturally; waiter must then reap and succeed.
    const waiter = runCli(['--label', 'next-runner', '--', process.execPath, '-e', 'process.stdout.write("recovered")'], env);
    await sleep(150);
    writeFileSync(releaseFile, 'done');
    const res = await waiter;
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.stdout, 'recovered');
    assert.equal(readPoolStatus({ slotDir: dir, pool: 'test', env }).slots.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runWithSlot library executes command sequences in a single slot acquisition', async () => {
  const dir = makeTempDir();
  try {
    const env = cleanSlotEnv(dir);
    const log = join(dir, 'seq.log');
    const res = await runWithSlot({ slotDir: dir, pool: 'test', label: 'seq', env }, [
      { command: process.execPath, args: ['-e', `require('node:fs').appendFileSync(${JSON.stringify(log)}, 'step1\\n')`] },
      { command: process.execPath, args: ['-e', `require('node:fs').appendFileSync(${JSON.stringify(log)}, 'step2\\n')`] },
    ]);
    assert.equal(res.code, 0);
    assert.equal(res.slot, 1);
    assert.equal(res.skipped, false);
    assert.equal(res.reentrant, false);
    assert.equal(readFileSync(log, 'utf8'), 'step1\nstep2\n');
    assert.equal(readPoolStatus({ slotDir: dir, pool: 'test', env }).slots.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('queued waiter cleans up its .pending directory when terminated (POSIX)', { skip: !isPosix }, async () => {
  const dir = makeTempDir();
  try {
    const env = cleanSlotEnv(dir);
    const ready = join(dir, 'ready');
    const release = join(dir, 'release');
    const holder = runCli([
      '--label', 'blocker', '--', process.execPath, '-e',
      `const fs=require('node:fs'); fs.writeFileSync(${JSON.stringify(ready)}, '1'); const t=setInterval(()=>{ if(fs.existsSync(${JSON.stringify(release)})){ clearInterval(t); process.exit(0); } }, 20);`,
    ], env);
    await waitUntil(() => existsSync(ready));

    const waiter = spawn(process.execPath, [slotScript, '--label', 'interrupted', '--', process.execPath, '-e', 'process.exit(0)'], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const poolDir = join(dir, 'test');
    await waitUntil(() => readdirSync(poolDir).some((name) => name.startsWith('.pending.')));
    waiter.kill('SIGTERM');
    const exitCode = await new Promise((resolveExit) => waiter.once('exit', (code) => resolveExit(code)));
    assert.equal(exitCode, 143);
    assert.equal(readdirSync(poolDir).some((name) => name.startsWith('.pending.')), false);

    writeFileSync(release, '1');
    assert.equal((await holder).code, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('in-process SIGTERM handler terminates owned process tree across platforms (POSIX group / Windows taskkill)', async () => {
  const dir = makeTempDir();
  try {
    const env = cleanSlotEnv(dir);
    const gcPidFile = join(dir, 'gc-tree.pid');
    const driver = `
      import { existsSync, readFileSync } from 'node:fs';
      import { runWithSlot } from ${JSON.stringify(new URL('../scripts/dev-slot.mjs', import.meta.url).href)};
      const gcFile = ${JSON.stringify(gcPidFile)};
      const worker = \`
        const { spawn } = require('node:child_process');
        const fs = require('node:fs');
        const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
        fs.writeFileSync(\${JSON.stringify(gcFile)}, String(gc.pid));
        setInterval(() => {}, 1000);
      \`;
      const pending = runWithSlot({ slotDir: ${JSON.stringify(dir)}, pool: 'test', label: 'tree-kill' }, {
        command: process.execPath,
        args: ['-e', worker],
      });
      while (!existsSync(gcFile) || !readFileSync(gcFile, 'utf8').trim()) {
        await new Promise((r) => setTimeout(r, 20));
      }
      process.emit('SIGTERM');
      const res = await pending;
      process.stdout.write(JSON.stringify({ signal: res.signal, slot: res.slot }));
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', driver], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    const code = await new Promise((resolveExit) => child.once('exit', (c) => resolveExit(c)));
    assert.equal(code, 0, stderr);
    const summary = JSON.parse(stdout.trim());
    assert.equal(summary.signal, 'SIGTERM');
    assert.equal(summary.slot, 1);
    const gcPid = Number(readFileSync(gcPidFile, 'utf8').trim());
    await waitUntil(() => probePid(gcPid) === 'dead', 5000, 25);
    assert.equal(readPoolStatus({ slotDir: dir, pool: 'test', env }).slots.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('unreadable valid owner file (EACCES) aged over 3s is preserved and never reaped (POSIX)', { skip: !isPosix }, async () => {
  const dir = makeTempDir();
  const poolDir = join(dir, 'test');
  const slot1 = join(poolDir, 'slot-1');
  const ownerPath = join(slot1, 'owner.abcdef0123456789abcdef01.json');
  try {
    const env = cleanSlotEnv(dir);
    mkdirSync(slot1, { recursive: true });
    writeFileSync(ownerPath, JSON.stringify({
      version: 1, token: 'abcdef0123456789abcdef01', pid: process.pid, childPid: null, pgid: null, startedAt: Date.now() - 5000, label: 'locked',
    }));
    const old = new Date(Date.now() - 5000);
    utimesSync(ownerPath, old, old);
    chmodSync(ownerPath, 0o000);

    const res = await runCli(['--timeout', '0.35', '--', process.execPath, '-e', 'process.stdout.write("unexpected")'], env);
    assert.equal(res.code, 124);
    assert.equal(res.stdout, '');
    assert.equal(existsSync(ownerPath), true, 'unreadable owner file must not be deleted');
  } finally {
    try { chmodSync(ownerPath, 0o600); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('short timeout (50ms) never acquires slot or launches command after deadline expires', async () => {
  const dir = makeTempDir();
  try {
    const env = cleanSlotEnv(dir);
    const slot1 = join(dir, 'test', 'slot-1');
    mkdirSync(slot1, { recursive: true });
    writeFileSync(join(slot1, 'owner.aaaa1111bbbb2222cccc3333.json'), JSON.stringify({
      version: 1, token: 'aaaa1111bbbb2222cccc3333', pid: process.pid, startedAt: Date.now(), label: 'busy',
    }));
    const marker = join(dir, 'late-started');
    const timer = setTimeout(() => { rmSync(slot1, { recursive: true, force: true }); }, 130);
    const messages = [];
    try {
      const res = await runWithSlot(
        { slotDir: dir, pool: 'test', timeout: 0.05, env, stderr: { write: (s) => { messages.push(s); } } },
        { command: process.execPath, args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '1')`] },
      );
      assert.equal(res.code, 124);
      assert.equal(existsSync(marker), false, 'command must not start after timeout deadline');
      assert.ok(res.waitedMs < 200, `expected timeout near 50ms, got ${res.waitedMs}ms`);
    } finally {
      clearTimeout(timer);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stable holder emits only one waiting notice within 15s interval (no per-second spam)', async () => {
  const dir = makeTempDir();
  try {
    const env = cleanSlotEnv(dir);
    const slot1 = join(dir, 'test', 'slot-1');
    mkdirSync(slot1, { recursive: true });
    writeFileSync(join(slot1, 'owner.1234567890abcdef12345678.json'), JSON.stringify({
      version: 1, token: '1234567890abcdef12345678', pid: process.pid, startedAt: Date.now(), label: 'steady',
    }));

    const res = await runCli(['--timeout', '2.3', '--', process.execPath, '-e', 'process.exit(0)'], env);
    assert.equal(res.code, 124);
    const lines = res.stderr.trim().split('\n').filter(Boolean);
    const waitingLines = lines.filter((line) => line.includes('等待槽位') || line.includes('仍在等待'));
    assert.equal(waitingLines.length, 1, `expected exactly 1 waiting line, got ${waitingLines.length}:\n${res.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SIGTERM escalates to SIGKILL from signal receipt when target ignores SIGTERM and releases only after group exits (POSIX)', { skip: !isPosix }, async () => {
  const dir = makeTempDir();
  try {
    const env = cleanSlotEnv(dir);
    const startedFile = join(dir, 'started');
    const holder = spawn(process.execPath, [
      slotScript, '--label', 'stubborn', '--', process.execPath, '-e',
      `process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(startedFile)}, '1'); setTimeout(() => process.exit(0), 10000);`,
    ], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await waitUntil(() => existsSync(startedFile));
    const status = readPoolStatus({ slotDir: dir, pool: 'test', env });
    assert.equal(status.slots.length, 1);
    const pgid = status.slots[0].owner.pgid;
    assert.ok(pgid && pgid > 1);

    const t0 = Date.now();
    holder.kill('SIGTERM');
    const exitCode = await new Promise((resolveExit) => holder.once('exit', (code) => resolveExit(code)));
    const elapsed = Date.now() - t0;
    assert.equal(exitCode, 143);
    assert.ok(elapsed >= 2800 && elapsed < 5000, `expected SIGKILL escalation near 3s, got ${elapsed}ms`);
    assert.equal(probePgid(pgid), 'dead', 'process group must be dead when slot releases');
    assert.equal(readPoolStatus({ slotDir: dir, pool: 'test', env }).slots.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
