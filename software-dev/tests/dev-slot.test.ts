import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  computeAutoSlots, probePgid, probePid, readPoolStatus, reapOrphanScratch, resolveSlotPolicy, runWithSlot,
} from '../scripts/dev-slot.mjs';

const slotScript = fileURLToPath(new URL('../scripts/dev-slot.mjs', import.meta.url));
const isPosix = process.platform !== 'win32';

function makeTempDir(prefix = 'dev-slot-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function cleanRawEnv(slotDir, extra = {}) {
  const env = { ...process.env };
  delete env.CI;
  delete env.HOSTLET_DEV_SLOT_SKIP;
  delete env.HOSTLET_DEV_SLOT_HELD;
  delete env.HOSTLET_DEV_SLOTS;
  delete env.HOSTLET_DEV_SLOT_MAX_LOAD_PERCENT;
  delete env.HOSTLET_DEV_SLOT_CONFIG;
  delete env.HOSTLET_DEV_SLOT_TIMEOUT;
  env.HOSTLET_DEV_SLOT_DIR = slotDir;
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

function cleanSlotEnv(slotDir, extra = {}) {
  return cleanRawEnv(slotDir, {
    HOSTLET_DEV_SLOTS: '1',
    HOSTLET_DEV_SLOT_MAX_LOAD_PERCENT: '0',
    HOSTLET_DEV_SLOT_CONFIG: '',
    ...extra,
  });
}

async function waitUntil(fn, timeoutMs = 10_000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await sleep(stepMs);
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

function runCli(args, env, onStderr = () => {}) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [slotScript, ...args], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); onStderr(stderr); });
    child.once('exit', (code, signal) => resolvePromise({ code, signal, stdout, stderr }));
  });
}

/** Start a run that has to queue, and wait until it says so: how long that takes depends on how busy the machine is. */
async function runQueued(args, env) {
  let done;
  await new Promise((queued) => {
    done = runCli(args, env, (stderr) => { if (/等待槽位/.test(stderr)) queued(); });
    done.then(queued);
  });
  return { done };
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

    const { done: runB } = await runQueued(['--label', 'job-b', '--', process.execPath, '--input-type=module', '-e', script, 'B', '', '', activeFile], env);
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

    const { done: p3 } = await runQueued(['--label', 'w3', '--', process.execPath, '--input-type=module', '-e', worker, r3, ''], env);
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
      const gc = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 30000)'], { stdio: 'ignore' });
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

test('holder SIGTERM cleans process tree and releases slot (POSIX)', { skip: !isPosix }, async () => {
  const dir = makeTempDir();
  try {
    const env = cleanSlotEnv(dir);
    const gcPidFile = join(dir, 'gc.pid');
    const runnerScript = `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      const gc = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 30000)'], { stdio: 'ignore' });
      fs.writeFileSync(${JSON.stringify(gcPidFile)}, String(gc.pid));
      setTimeout(() => process.exit(0), 30000);
    `;
    const wrapper = spawn(process.execPath, [slotScript, '--label', 'sigterm-test', '--', process.execPath, '-e', runnerScript], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await waitUntil(() => existsSync(gcPidFile) && readFileSync(gcPidFile, 'utf8').trim().length > 0);
    const gcPid = Number(readFileSync(gcPidFile, 'utf8').trim());
    assert.equal(probePid(gcPid), 'alive');

    wrapper.kill('SIGTERM');
    await new Promise((resolveExit) => wrapper.once('exit', resolveExit));
    await waitUntil(() => probePid(gcPid) === 'dead', 5000, 25);
    assert.equal(readPoolStatus({ slotDir: dir, pool: 'test', env }).slots.length, 0);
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
    // The reservation exists before the CLI has installed its signal handlers.
    // A wait notice proves the process has entered the queue.
    let notice = '';
    waiter.stderr.on('data', (chunk) => { notice += chunk; });
    const exited = new Promise((done) => waiter.once('exit', (code) => done(code)));
    try {
      await waitUntil(() => notice.includes('等待槽位'));
      assert.ok(readdirSync(poolDir).some((name) => name.startsWith('.pending.')));
      waiter.kill('SIGTERM');
      assert.equal(await exited, 143);
      assert.equal(readdirSync(poolDir).some((name) => name.startsWith('.pending.')), false);
    } finally {
      writeFileSync(release, '1');
      assert.equal((await holder).code, 0);
    }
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
        const gc = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 30000)'], { stdio: 'ignore' });
        fs.writeFileSync(\${JSON.stringify(gcFile)}, String(gc.pid));
        setTimeout(() => process.exit(0), 30000);
      \`;
      const pending = runWithSlot({ slotDir: ${JSON.stringify(dir)}, pool: 'test', label: 'tree-kill' }, {
        command: process.execPath,
        args: ['-e', worker],
      });
      const deadline = Date.now() + 10000;
      while ((!existsSync(gcFile) || !readFileSync(gcFile, 'utf8').trim()) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      if (!existsSync(gcFile) || !readFileSync(gcFile, 'utf8').trim()) {
        process.stderr.write('grandchild pid file timed out\\n');
        process.exit(2);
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

test('computeAutoSlots derives slots from CPU cores and memory boundaries', () => {
  const GiB = 1024 ** 3;
  assert.equal(computeAutoSlots(1, 1 * GiB), 1);
  assert.equal(computeAutoSlots(4, 8 * GiB), 1);
  assert.equal(computeAutoSlots(8, 16 * GiB), 2);
  assert.equal(computeAutoSlots(14, 48 * GiB), 3);
  assert.equal(computeAutoSlots(16, 32 * GiB), 4);
  assert.equal(computeAutoSlots(64, 16 * GiB), 4);
  assert.equal(computeAutoSlots(192, 256 * GiB), 16);
});

test('an installed copy reads the settings of the home it is installed in, where that host keeps them', async () => {
  const dir = makeTempDir('dev-slot-installed-');
  try {
    const home = join(dir, 'home'), plugin = join(home, 'plugins', 'software-dev');
    mkdirSync(join(plugin, 'scripts'), { recursive: true });
    mkdirSync(join(home, 'data', 'software-dev'), { recursive: true });
    copyFileSync(slotScript, join(plugin, 'scripts', 'dev-slot.mjs'));
    const installed = await import(pathToFileURL(join(plugin, 'scripts', 'dev-slot.mjs')).href) as { resolveSlotPolicy: typeof resolveSlotPolicy };
    const slots = () => {
      const policy = installed.resolveSlotPolicy({ env: cleanRawEnv(dir, { HOSTLET_HOME: join(dir, 'other') }), cores: 4, totalMemBytes: 8 * 1024 ** 3, getLoad1m: () => 0 });
      return [policy.slots, policy.slotsSource];
    };
    assert.deepEqual(slots(), [1, 'auto']);
    writeFileSync(join(plugin, 'settings.json'), JSON.stringify({ devSlots: 2 }));
    assert.deepEqual(slots(), [2, 'config']);
    writeFileSync(join(home, 'data', 'software-dev', 'settings.json'), JSON.stringify({ devSlots: 3 }));
    assert.deepEqual(slots(), [3, 'config']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveSlotPolicy enforces precedence, primary-only fallback, and per-field recovery', async () => {
  const dir = makeTempDir('dev-slot-policy-');
  const GiB = 1024 ** 3;
  try {
    const fakeHome = join(dir, 'home');
    const fallbackCfg = join(fakeHome, 'plugins', 'software-dev', 'settings.json');
    mkdirSync(join(fakeHome, 'plugins', 'software-dev'), { recursive: true });
    writeFileSync(fallbackCfg, JSON.stringify({ devSlots: 2, devSlotMaxLoadPercent: 140 }));

    const primaryCfg = join(dir, 'primary-settings.json');
    const baseEnv = cleanRawEnv(dir, { HOSTLET_HOME: fakeHome });

    // Primary ENOENT falls back to HOSTLET_HOME, here one that still keeps settings next to the plugin's code.
    const fromFallback = resolveSlotPolicy({
      env: baseEnv, primaryConfigPath: primaryCfg, cores: 14, totalMemBytes: 48 * GiB, getLoad1m: () => 2,
    });
    assert.equal(fromFallback.slots, 2);
    assert.equal(fromFallback.slotsSource, 'config');
    assert.equal(fromFallback.maxLoadPercent, 140);
    assert.equal(fromFallback.loadSource, 'config');
    assert.equal(fromFallback.warnings.length, 0);

    // A host that keeps settings in data/<id>/ wins over what an earlier one left next to the plugin's code.
    const dataCfg = join(fakeHome, 'data', 'software-dev', 'settings.json');
    mkdirSync(join(fakeHome, 'data', 'software-dev'), { recursive: true });
    writeFileSync(dataCfg, JSON.stringify({ devSlots: 5, devSlotMaxLoadPercent: 150 }));
    const fromData = resolveSlotPolicy({
      env: baseEnv, primaryConfigPath: primaryCfg, cores: 14, totalMemBytes: 48 * GiB, getLoad1m: () => 2,
    });
    assert.deepEqual([fromData.slots, fromData.maxLoadPercent, fromData.warnings.length], [5, 150, 0]);

    // Primary corrupt warns and falls back to defaults without silently reading HOSTLET_HOME fallback.
    writeFileSync(primaryCfg, '{not-json');
    const fromCorrupt = resolveSlotPolicy({
      env: baseEnv, primaryConfigPath: primaryCfg, cores: 14, totalMemBytes: 48 * GiB, getLoad1m: () => 2,
    });
    assert.equal(fromCorrupt.slots, 3);
    assert.equal(fromCorrupt.slotsSource, 'auto');
    assert.equal(fromCorrupt.maxLoadPercent, 120);
    assert.equal(fromCorrupt.loadSource, 'default');
    assert.equal(fromCorrupt.warnings.length, 1);

    // Invalid devSlots recovers per-field while preserving valid devSlotMaxLoadPercent=0.
    writeFileSync(primaryCfg, JSON.stringify({ devSlots: 99, devSlotMaxLoadPercent: 0 }));
    const partialA = resolveSlotPolicy({
      env: baseEnv, primaryConfigPath: primaryCfg, cores: 14, totalMemBytes: 48 * GiB, getLoad1m: () => 50,
    });
    assert.equal(partialA.slots, 3);
    assert.equal(partialA.slotsSource, 'auto');
    assert.equal(partialA.maxLoadPercent, 0);
    assert.equal(partialA.loadSource, 'config');
    assert.equal(partialA.highLoad, false);
    assert.equal(partialA.warnings.length, 1);

    // Invalid devSlotMaxLoadPercent recovers per-field while preserving valid devSlots=0 (auto) or explicit integer.
    writeFileSync(primaryCfg, JSON.stringify({ devSlots: 0, devSlotMaxLoadPercent: 999 }));
    const partialZero = resolveSlotPolicy({
      env: baseEnv, primaryConfigPath: primaryCfg, cores: 14, totalMemBytes: 48 * GiB, getLoad1m: () => 2,
    });
    assert.equal(partialZero.slots, 3);
    assert.equal(partialZero.slotsSource, 'auto');
    assert.equal(partialZero.maxLoadPercent, 120);
    assert.equal(partialZero.loadSource, 'default');
    assert.equal(partialZero.warnings.length, 1);

    writeFileSync(primaryCfg, JSON.stringify({ devSlots: 4, devSlotMaxLoadPercent: -5 }));
    const partialB = resolveSlotPolicy({
      env: baseEnv, primaryConfigPath: primaryCfg, cores: 14, totalMemBytes: 48 * GiB, getLoad1m: () => 2,
    });
    assert.equal(partialB.slots, 4);
    assert.equal(partialB.slotsSource, 'config');
    assert.equal(partialB.maxLoadPercent, 120);
    assert.equal(partialB.loadSource, 'default');
    assert.equal(partialB.warnings.length, 1);

    // Precedence: CLI > env > config > auto/default.
    writeFileSync(primaryCfg, JSON.stringify({ devSlots: 4, devSlotMaxLoadPercent: 135 }));
    const fromEnv = resolveSlotPolicy({
      env: cleanRawEnv(dir, { HOSTLET_DEV_SLOTS: '5', HOSTLET_DEV_SLOT_MAX_LOAD_PERCENT: '90', HOSTLET_DEV_SLOT_CONFIG: primaryCfg }),
      cores: 14, totalMemBytes: 48 * GiB, getLoad1m: () => 2,
    });
    assert.equal(fromEnv.slots, 5);
    assert.equal(fromEnv.slotsSource, 'env');
    assert.equal(fromEnv.maxLoadPercent, 90);
    assert.equal(fromEnv.loadSource, 'env');

    const fromCli = resolveSlotPolicy({
      slots: '6', maxLoadPercent: '80',
      env: cleanRawEnv(dir, { HOSTLET_DEV_SLOTS: '5', HOSTLET_DEV_SLOT_MAX_LOAD_PERCENT: '90', HOSTLET_DEV_SLOT_CONFIG: primaryCfg }),
      cores: 14, totalMemBytes: 48 * GiB, getLoad1m: () => 2,
    });
    assert.equal(fromCli.slots, 6);
    assert.equal(fromCli.slotsSource, 'cli');
    assert.equal(fromCli.maxLoadPercent, 80);
    assert.equal(fromCli.loadSource, 'cli');

    // Explicit HOSTLET_DEV_SLOT_CONFIG='' disables reading fallback config.
    const disabledCfg = resolveSlotPolicy({
      env: cleanRawEnv(dir, { HOSTLET_HOME: fakeHome, HOSTLET_DEV_SLOT_CONFIG: '' }),
      cores: 14, totalMemBytes: 48 * GiB, getLoad1m: () => 2,
    });
    assert.equal(disabledCfg.slots, 3);
    assert.equal(disabledCfg.slotsSource, 'auto');
    assert.equal(disabledCfg.maxLoadPercent, 120);
    assert.equal(disabledCfg.loadSource, 'default');

    // Invalid CLI / env values exit 2.
    const badLoadCli = await runCli(['--max-load-percent', '500', '--status'], cleanRawEnv(dir, { HOSTLET_DEV_SLOT_CONFIG: '' }));
    assert.equal(badLoadCli.code, 2);
    const badLoadEnv = await runCli(['--status'], cleanRawEnv(dir, { HOSTLET_DEV_SLOT_MAX_LOAD_PERCENT: 'abc', HOSTLET_DEV_SLOT_CONFIG: '' }));
    assert.equal(badLoadEnv.code, 2);
    const badSlotsEnv = await runCli(['--status'], cleanRawEnv(dir, { HOSTLET_DEV_SLOTS: '17', HOSTLET_DEV_SLOT_CONFIG: '' }));
    assert.equal(badSlotsEnv.code, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('config update during queuing takes effect on next poll cycle', async () => {
  const dir = makeTempDir('dev-slot-reload-');
  try {
    const cfgPath = join(dir, 'settings.json');
    writeFileSync(cfgPath, JSON.stringify({ devSlots: 1, devSlotMaxLoadPercent: 0 }));
    const poolDir = join(dir, 'test');
    const slot1 = join(poolDir, 'slot-1');
    mkdirSync(slot1, { recursive: true });
    writeFileSync(join(slot1, 'owner.aaaaaaaaaaaaaaaaaaaaaaaa.json'), JSON.stringify({
      version: 1, token: 'aaaaaaaaaaaaaaaaaaaaaaaa', pid: process.pid, childPid: null, pgid: null, startedAt: Date.now(), label: 'holder-1',
    }));

    const env = cleanRawEnv(dir, { HOSTLET_DEV_SLOT_CONFIG: cfgPath });
    const started = join(dir, 'started');
    const waitingRun = runWithSlot(
      { slotDir: dir, pool: 'test', env, pollMs: 40, label: 'queued-job', stderr: { write() {} } },
      { command: process.execPath, args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(started)}, 'ok')`] },
    );

    await sleep(160);
    assert.equal(existsSync(started), false, 'waiter must stay queued while devSlots=1');

    // Owner increases devSlots to 2 via settings.json while waiter is queued.
    writeFileSync(cfgPath, JSON.stringify({ devSlots: 2, devSlotMaxLoadPercent: 0 }));
    const res = await waitingRun;
    assert.equal(res.code, 0);
    assert.equal(res.slot, 2);
    assert.equal(existsSync(started), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('shrink counts live high-numbered slot-3 against slots=1, reports it in --status, and reaps it once dead', async () => {
  const dir = makeTempDir('dev-slot-shrink-');
  try {
    const cfgPath = join(dir, 'settings.json');
    writeFileSync(cfgPath, JSON.stringify({ devSlots: 1, devSlotMaxLoadPercent: 0 }));
    const env = cleanRawEnv(dir, { HOSTLET_DEV_SLOT_CONFIG: cfgPath });
    const poolDir = join(dir, 'test');
    const slot3 = join(poolDir, 'slot-3');
    mkdirSync(slot3, { recursive: true });
    const liveToken = '333333333333333333333333';
    writeFileSync(join(slot3, `owner.${liveToken}.json`), JSON.stringify({
      version: 1, token: liveToken, pid: process.pid, childPid: null, pgid: null, startedAt: Date.now(), label: 'old-slot-3',
    }));

    // --status lists #3 and reports config source + load=off (or n/a on Windows).
    const status = await runCli(['--status'], env);
    assert.equal(status.code, 0, status.stderr);
    assert.match(status.stdout, /slots=1\(config\)/);
    assert.match(status.stdout, /#3 pid=\d+\(alive\).*label=old-slot-3/);

    // New waiter under devSlots=1 must NOT claim slot-1 while slot-3 is alive.
    const blocked = await runCli(['--timeout', '0.3', '--', process.execPath, '-e', 'process.exit(0)'], env);
    assert.equal(blocked.code, 124);
    assert.match(blocked.stderr, /#3/);
    assert.match(blocked.stderr, /old-slot-3/);
    assert.equal(existsSync(join(poolDir, 'slot-1')), false);

    // Replace slot-3 owner with a dead PID; next waiter must reap slot-3 and acquire slot-1.
    const deadPid = await findDeadPid();
    writeFileSync(join(slot3, `owner.${liveToken}.json`), JSON.stringify({
      version: 1, token: liveToken, pid: deadPid, childPid: null, pgid: null, startedAt: Date.now() - 5000, label: 'dead-slot-3',
    }));
    const ok = await runCli(['--label', 'after-reap', '--', process.execPath, '-e', 'process.stdout.write("reaped")'], env);
    assert.equal(ok.code, 0, ok.stderr);
    assert.equal(ok.stdout, 'reaped');
    assert.equal(existsSync(slot3), false, 'dead high-numbered slot-3 must be reaped');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('unreadable poolDir (chmod 0o300) blocks claiming and makes --status exit non-zero (POSIX)', { skip: !isPosix }, async () => {
  const dir = makeTempDir('dev-slot-unreadable-');
  const poolDir = join(dir, 'test');
  try {
    mkdirSync(poolDir, { recursive: true });
    chmodSync(poolDir, 0o300);
    const env = cleanSlotEnv(dir);

    const status = await runCli(['--status'], env);
    assert.notEqual(status.code, 0);
    assert.match(status.stderr, /无法列举槽位目录/);

    const marker = join(dir, 'must-not-run');
    const res = await runCli(
      ['--timeout', '0.3', '--', process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '1')`],
      env,
    );
    assert.equal(res.code, 124);
    assert.equal(existsSync(marker), false);
    assert.match(res.stderr, /目录不可读|不可列举/);
  } finally {
    try { chmodSync(poolDir, 0o700); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('post-claim admission recheck withdraws mixed-load slot-2 reservation and preserves original timeout', async () => {
  const dir = makeTempDir('dev-slot-postcheck-');
  const GiB = 1024 ** 3;
  try {
    const poolDir = join(dir, 'test');
    mkdirSync(poolDir, { recursive: true });
    const cfgPath = join(dir, 'settings.json');
    writeFileSync(cfgPath, JSON.stringify({ devSlots: 3, devSlotMaxLoadPercent: 120 }));
    const env = cleanRawEnv(dir, { HOSTLET_DEV_SLOT_CONFIG: cfgPath });

    // Pre-occupy slot-1 after waiter claims slot-2? Wait: to force waiter to claim slot-2 first, occupy slot-1 briefly or directly simulate load spike + slot-1 occupied inside afterClaimHook.
    const slot1 = join(poolDir, 'slot-1');
    const otherToken = '444444444444444444444444';
    mkdirSync(slot1, { recursive: true });
    writeFileSync(join(slot1, `owner.${otherToken}.json`), JSON.stringify({
      version: 1, token: otherToken, pid: process.pid, childPid: null, pgid: null, startedAt: Date.now(), label: 'high-load-slot1',
    }));

    let currentLoad = 4.0; // Low load during initial pre-check -> waiter claims slot-2.
    let hookCalls = 0;
    const marker = join(dir, 'should-not-launch');
    const messages = [];
    const res = await runWithSlot(
      {
        slotDir: dir,
        pool: 'test',
        env,
        cores: 14,
        totalMemBytes: 48 * GiB,
        getLoad1m: () => currentLoad,
        timeout: 0.35,
        pollMs: 40,
        stderr: { write: (s) => { messages.push(s); } },
        afterClaimHook: async ({ slot }) => {
          hookCalls += 1;
          assert.equal(slot, 2);
          // Load spikes before admission recheck while slot-1 is held -> must withdraw slot-2!
          currentLoad = 20.0;
        },
      },
      { command: process.execPath, args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '1')`] },
    );

    assert.equal(hookCalls, 1);
    assert.equal(res.code, 124);
    assert.equal(existsSync(marker), false, 'withdrawn waiter must never launch command');
    assert.equal(existsSync(join(poolDir, 'slot-2')), false, 'withdrawn slot-2 must be cleanly released');
    assert.equal(existsSync(join(slot1, `owner.${otherToken}.json`)), true, 'slot-1 holder must remain intact');
    assert.ok(messages.join('').includes('高负载暂缓启动'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('withdrawal allocates fresh token so concurrent orphan-reaper on old .pending path cannot delete live waiter', async () => {
  const dir = makeTempDir('dev-slot-withdraw-race-');
  try {
    const poolDir = join(dir, 'test');
    const slot1 = join(poolDir, 'slot-1');
    mkdirSync(slot1, { recursive: true });
    const busyToken = '555555555555555555555555';
    const busyOwnerPath = join(slot1, `owner.${busyToken}.json`);
    writeFileSync(busyOwnerPath, JSON.stringify({
      version: 1, token: busyToken, pid: process.pid, childPid: null, pgid: null, startedAt: Date.now(), label: 'busy-1',
    }));

    const cfgPath = join(dir, 'settings.json');
    // Start at devSlots=1 so waiter A creates .pending.<oldToken> and queues first.
    writeFileSync(cfgPath, JSON.stringify({ devSlots: 1, devSlotMaxLoadPercent: 0 }));
    const env = cleanRawEnv(dir, { HOSTLET_DEV_SLOT_CONFIG: cfgPath });

    let oldToken = null;
    let oldPendingPath = null;
    let cleanerSawEnoent = false;
    let observedNewToken = null;
    let observedNewPendingDir = null;
    let claimCount = 0;
    const outputFile = join(dir, 'run-a.out');

    const runA = runWithSlot(
      {
        slotDir: dir,
        pool: 'test',
        env,
        pollMs: 40,
        label: 'waiter-a',
        stderr: { write() {} },
        afterClaimHook: async ({ slot, token }) => {
          claimCount += 1;
          if (claimCount === 1) {
            assert.equal(slot, 2);
            assert.equal(token, oldToken);
            // Cleaner B had listed oldPendingPath before A moved it to slot-2; now B reads owner and gets ENOENT.
            try {
              readFileSync(join(oldPendingPath, `owner.${oldToken}.json`), 'utf8');
            } catch (err) {
              if (err && err.code === 'ENOENT') cleanerSawEnoent = true;
            }
            // Shrink devSlots back to 1 so A fails post-claim recheck and withdraws.
            writeFileSync(cfgPath, JSON.stringify({ devSlots: 1, devSlotMaxLoadPercent: 0 }));
            return;
          }
          assert.equal(claimCount, 2);
          assert.equal(slot, 1);
          assert.equal(token, observedNewToken);
        },
        onWithdraw: async ({ oldToken: prev, newToken, newPendingDir }) => {
          assert.equal(prev, oldToken);
          assert.notEqual(newToken, prev, 'withdrawal must allocate a fresh token');
          observedNewToken = newToken;
          observedNewPendingDir = newPendingDir;

          // Cleaner B now finishes its stale reap against oldPendingPath: must get ENOENT and leave newPendingDir untouched.
          const reapDir = join(poolDir, '.reap.simulated');
          assert.throws(() => renameSync(oldPendingPath, reapDir), (err) => err && err.code === 'ENOENT');

          // Even if real reapOrphanScratch runs after aging newPendingDir > 60s, live waiter A is preserved.
          const oldTime = new Date(Date.now() - 120_000);
          utimesSync(join(newPendingDir, `owner.${newToken}.json`), oldTime, oldTime);
          utimesSync(newPendingDir, oldTime, oldTime);
          reapOrphanScratch(poolDir, 'f'.repeat(24));

          assert.equal(existsSync(join(newPendingDir, `owner.${newToken}.json`)), true, 'fresh .pending must remain intact');
          assert.equal(existsSync(busyOwnerPath), true, 'slot-1 holder must be untouched');

          // Release slot-1 so A can re-acquire slot-1 cleanly using its fresh pending dir.
          rmSync(slot1, { recursive: true, force: true });
        },
      },
      { command: process.execPath, args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(outputFile)}, 'done')`] },
    );

    // Wait for A to create its initial .pending.<oldToken> while devSlots=1.
    await waitUntil(() => readdirSync(poolDir).some((name) => name.startsWith('.pending.')));
    const initialEntry = readdirSync(poolDir).find((name) => name.startsWith('.pending.'));
    oldToken = initialEntry.slice('.pending.'.length);
    oldPendingPath = join(poolDir, initialEntry);
    const oldTime = new Date(Date.now() - 120_000);
    utimesSync(join(oldPendingPath, `owner.${oldToken}.json`), oldTime, oldTime);
    utimesSync(oldPendingPath, oldTime, oldTime);

    // Raise devSlots to 3 so A claims slot-2 and enters afterClaimHook.
    writeFileSync(cfgPath, JSON.stringify({ devSlots: 3, devSlotMaxLoadPercent: 0 }));

    const resA = await runA;
    assert.equal(cleanerSawEnoent, true);
    assert.ok(observedNewToken && observedNewToken !== oldToken);
    assert.ok(observedNewPendingDir);
    assert.equal(resA.code, 0);
    assert.equal(resA.slot, 1);
    assert.equal(readFileSync(outputFile, 'utf8'), 'done');

    // Sub-case: if deadline already expired during withdrawal, exit 124 without launching command.
    mkdirSync(slot1, { recursive: true });
    writeFileSync(busyOwnerPath, JSON.stringify({
      version: 1, token: busyToken, pid: process.pid, childPid: null, pgid: null, startedAt: Date.now(), label: 'busy-1',
    }));
    writeFileSync(cfgPath, JSON.stringify({ devSlots: 3, devSlotMaxLoadPercent: 0 }));
    const lateMarker = join(dir, 'late-marker');
    const timedOutWithdraw = await runWithSlot(
      {
        slotDir: dir,
        pool: 'test',
        env,
        timeout: 0.1,
        pollMs: 30,
        stderr: { write() {} },
        afterClaimHook: async () => {
          writeFileSync(cfgPath, JSON.stringify({ devSlots: 1, devSlotMaxLoadPercent: 0 }));
          await sleep(140); // Ensure waitDeadline has expired before recheck withdraws.
        },
      },
      { command: process.execPath, args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(lateMarker)}, '1')`] },
    );
    assert.equal(timedOutWithdraw.code, 124);
    assert.equal(existsSync(lateMarker), false);
    assert.equal(existsSync(join(poolDir, 'slot-2')), false);
    assert.equal(existsSync(busyOwnerPath), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('high-load admission gates concurrent runs, allows single empty-pool progress on slot-1, and respects maxLoadPercent=0', async () => {
  const dir = makeTempDir('dev-slot-load-');
  const GiB = 1024 ** 3;
  try {
    const cfgPath = join(dir, 'settings.json');
    writeFileSync(cfgPath, JSON.stringify({ devSlots: 3, devSlotMaxLoadPercent: 120 }));
    const env = cleanRawEnv(dir, { HOSTLET_DEV_SLOT_CONFIG: cfgPath });
    const baseOpts = { slotDir: dir, pool: 'test', env, cores: 14, totalMemBytes: 48 * GiB, pollMs: 40 };

    // 1) Low load (4.0 < 16.8): 2 runs overlap simultaneously.
    const r1 = join(dir, 'low-r1');
    const r2 = join(dir, 'low-r2');
    const goLow = join(dir, 'low-go');
    const worker = `
      const fs = require('node:fs');
      const [ready, go] = process.argv.slice(1);
      fs.writeFileSync(ready, '1');
      if (go) { const t = setInterval(() => { if (fs.existsSync(go)) { clearInterval(t); process.exit(0); } }, 20); }
    `;
    const low1 = runWithSlot({ ...baseOpts, getLoad1m: () => 4.0, stderr: { write() {} } }, { command: process.execPath, args: ['-e', worker, r1, goLow] });
    const low2 = runWithSlot({ ...baseOpts, getLoad1m: () => 4.0, stderr: { write() {} } }, { command: process.execPath, args: ['-e', worker, r2, goLow] });
    await waitUntil(() => existsSync(r1) && existsSync(r2));
    writeFileSync(goLow, '1');
    assert.deepEqual((await Promise.all([low1, low2])).map((r) => r.code), [0, 0]);

    // 2) High load (20.0 >= 16.8) with 1 active holder: 2nd pauses until load drops.
    const hReady = join(dir, 'hi-ready');
    const hGo = join(dir, 'hi-go');
    const h2Ready = join(dir, 'hi2-ready');
    let dynLoad = 20.0;
    const h2Err = [];
    const hi1 = runWithSlot({ ...baseOpts, getLoad1m: () => dynLoad, stderr: { write() {} } }, { command: process.execPath, args: ['-e', worker, hReady, hGo] });
    await waitUntil(() => existsSync(hReady));
    const hi2 = runWithSlot(
      { ...baseOpts, getLoad1m: () => dynLoad, stderr: { write: (s) => { h2Err.push(s); } } },
      { command: process.execPath, args: ['-e', worker, h2Ready, ''] },
    );
    await waitUntil(() => /高负载暂缓启动/.test(h2Err.join('')));
    assert.equal(existsSync(h2Ready), false, '2nd run must wait under high load while 1st holds slot-1');

    dynLoad = 10.0;
    await waitUntil(() => existsSync(h2Ready));
    writeFileSync(hGo, '1');
    assert.deepEqual((await Promise.all([hi1, hi2])).map((r) => r.code), [0, 0]);

    // 3) High load with empty pool + 2 concurrent waiters: strictly serialized on slot-1 (never overlap).
    const log = join(dir, 'hi-serial.log');
    const seqWorker = `
      const fs = require('node:fs');
      const [tag, file] = process.argv.slice(1);
      fs.appendFileSync(file, tag + ':start\\n');
      setTimeout(() => { fs.appendFileSync(file, tag + ':end\\n'); process.exit(0); }, 150);
    `;
    const s1 = runWithSlot({ ...baseOpts, getLoad1m: () => 25.0, stderr: { write() {} } }, { command: process.execPath, args: ['-e', seqWorker, 'X', log] });
    const s2 = runWithSlot({ ...baseOpts, getLoad1m: () => 25.0, stderr: { write() {} } }, { command: process.execPath, args: ['-e', seqWorker, 'Y', log] });
    const [resS1, resS2] = await Promise.all([s1, s2]);
    assert.equal(resS1.code, 0);
    assert.equal(resS2.code, 0);
    assert.equal(resS1.slot, 1);
    assert.equal(resS2.slot, 1);
    const lines = readFileSync(log, 'utf8').trim().split('\n');
    assert.equal(lines.length, 4);
    assert.equal(lines[0].split(':')[0], lines[1].split(':')[0], 'first runner must finish before second starts');
    assert.equal(lines[2].split(':')[0], lines[3].split(':')[0]);
    assert.notEqual(lines[0].split(':')[0], lines[2].split(':')[0]);

    // 4) maxLoadPercent=0 disables load gating even at load=50.
    const off1Ready = join(dir, 'off-r1');
    const off2Ready = join(dir, 'off-r2');
    const offGo = join(dir, 'off-go');
    const off1 = runWithSlot({ ...baseOpts, maxLoadPercent: 0, getLoad1m: () => 50.0, stderr: { write() {} } }, { command: process.execPath, args: ['-e', worker, off1Ready, offGo] });
    const off2 = runWithSlot({ ...baseOpts, maxLoadPercent: 0, getLoad1m: () => 50.0, stderr: { write() {} } }, { command: process.execPath, args: ['-e', worker, off2Ready, offGo] });
    await waitUntil(() => existsSync(off1Ready) && existsSync(off2Ready));
    writeFileSync(offGo, '1');
    assert.deepEqual((await Promise.all([off1, off2])).map((r) => r.code), [0, 0]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--status prints effective slot source and load threshold header', async () => {
  const dir = makeTempDir('dev-slot-status-');
  try {
    const cfgPath = join(dir, 'settings.json');
    writeFileSync(cfgPath, JSON.stringify({ devSlots: 0, devSlotMaxLoadPercent: 135 }));
    const autoRes = await runCli(['--status'], cleanRawEnv(dir, { HOSTLET_DEV_SLOT_CONFIG: cfgPath }));
    assert.equal(autoRes.code, 0, autoRes.stderr);
    assert.match(autoRes.stdout, /pool=test slots=\d+\(auto:\d+cpu\/\d+GiB\) load=/);
    if (isPosix) {
      assert.match(autoRes.stdout, /\(135%\)/);
    } else {
      assert.match(autoRes.stdout, /load=n\/a/);
    }

    const cliRes = await runCli(['--slots', '2', '--max-load-percent', '0', '--status'], cleanRawEnv(dir, { HOSTLET_DEV_SLOT_CONFIG: cfgPath }));
    assert.equal(cliRes.code, 0, cliRes.stderr);
    assert.match(cliRes.stdout, /slots=2\(cli\)/);
    if (isPosix) {
      assert.match(cliRes.stdout, /load=\d+\.\d+\/off/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mid-wait mutations to env or options cannot switch pool directory or override startup policy', async () => {
  const dirA = makeTempDir('dev-slot-fixed-a-');
  const dirB = makeTempDir('dev-slot-fixed-b-');
  try {
    const cfgPath = join(dirA, 'settings.json');
    writeFileSync(cfgPath, JSON.stringify({ devSlots: 1, devSlotMaxLoadPercent: 0 }));
    const poolA = join(dirA, 'test');
    const slot3 = join(poolA, 'slot-3');
    mkdirSync(slot3, { recursive: true });
    writeFileSync(join(slot3, 'owner.666666666666666666666666.json'), JSON.stringify({
      version: 1, token: '666666666666666666666666', pid: process.pid, childPid: null, pgid: null, startedAt: Date.now(), label: 'live-slot-3',
    }));

    const mutableEnv = cleanRawEnv(dirA, { HOSTLET_DEV_SLOT_CONFIG: cfgPath });
    const marker = join(dirA, 'must-not-run');
    const opts = {
      pool: 'test',
      env: mutableEnv,
      timeout: 0.25,
      pollMs: 30,
      stderr: { write() {} },
    };

    const runPromise = runWithSlot(opts, {
      command: process.execPath,
      args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '1')`],
    });

    // Mutate both env and options object while queued.
    await sleep(60);
    mutableEnv.HOSTLET_DEV_SLOT_DIR = dirB;
    mutableEnv.HOSTLET_DEV_SLOTS = '4';
    opts.slotDir = dirB;
    opts.slots = 4;

    const res = await runPromise;
    assert.equal(res.code, 124);
    assert.equal(res.slot, null);
    assert.equal(existsSync(marker), false, 'mutating env/options mid-wait must not admit command');
    assert.equal(existsSync(join(poolA, 'slot-1')), false, 'must not claim slot-1 while slot-3 is live under slots=1');
    assert.equal(existsSync(slot3), true, 'existing slot-3 must remain intact');
    assert.equal(existsSync(join(dirB, 'test')), false, 'new pool dir must not be used');
  } finally {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test('timeout and SIGTERM during post-claim recheck or before first claim withdraw own reservation without launching', async () => {
  const dir = makeTempDir('dev-slot-boundary-');
  try {
    const env = cleanSlotEnv(dir);
    const poolDir = join(dir, 'test');

    // 1) Admitted post-claim recheck whose waitDeadline already expired -> withdraw & return 124.
    const expiredMarker = join(dir, 'expired-ran');
    const expiredRes = await runWithSlot(
      {
        slotDir: dir,
        pool: 'test',
        env,
        timeout: 0.05,
        pollMs: 25,
        stderr: { write() {} },
        afterClaimHook: async ({ slot }) => {
          assert.equal(slot, 1);
          await sleep(110);
        },
      },
      { command: process.execPath, args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(expiredMarker)}, '1')`] },
    );
    assert.equal(expiredRes.code, 124);
    assert.equal(expiredRes.slot, null);
    assert.equal(existsSync(expiredMarker), false, 'must not launch command when deadline expires during recheck');
    assert.equal(readPoolStatus({ slotDir: dir, pool: 'test', env }).slots.length, 0);

    // 2) Admitted post-claim recheck interrupted by SIGTERM -> withdraw & return signal exit without launching.
    const sigMarker = join(dir, 'sigterm-ran');
    const sigRes = await runWithSlot(
      {
        slotDir: dir,
        pool: 'test',
        env,
        timeout: 2,
        pollMs: 25,
        stderr: { write() {} },
        afterClaimHook: async ({ slot }) => {
          assert.equal(slot, 1);
          process.emit('SIGTERM');
        },
      },
      { command: process.execPath, args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(sigMarker)}, '1')`] },
    );
    assert.equal(sigRes.signal, 'SIGTERM');
    assert.equal(sigRes.code, isPosix ? 143 : 1);
    assert.equal(sigRes.slot, null);
    assert.equal(existsSync(sigMarker), false, 'must not launch command when SIGTERM arrives during recheck');
    assert.equal(readPoolStatus({ slotDir: dir, pool: 'test', env }).slots.length, 0);

    // 3) First-pass scan exceeding short timeout must not claim or launch.
    const firstPassMarker = join(dir, 'first-pass-ran');
    const firstPassRes = await runWithSlot(
      {
        slotDir: dir,
        pool: 'test',
        env,
        timeout: 0.01,
        pollMs: 25,
        stderr: { write() {} },
        getLoad1m: () => {
          // Simulate slow first-pass policy read past 10ms deadline.
          const until = Date.now() + 25;
          while (Date.now() < until) { /* spin */ }
          return 0.5;
        },
      },
      { command: process.execPath, args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(firstPassMarker)}, '1')`] },
    );
    assert.equal(firstPassRes.code, 124);
    assert.equal(firstPassRes.slot, null);
    assert.equal(existsSync(firstPassMarker), false, 'first pass must not bypass waitDeadline');
    assert.equal(existsSync(join(poolDir, 'slot-1')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('config fields set to null or non-primitive objects warn per-field, keep sibling valid field, and never crash CLI', async () => {
  const dir = makeTempDir('dev-slot-badcfg-');
  try {
    const cfgPath = join(dir, 'settings.json');
    const env = cleanRawEnv(dir, { HOSTLET_DEV_SLOT_CONFIG: cfgPath });

    // devSlots: null -> warn & auto, preserve devSlotMaxLoadPercent: 0
    writeFileSync(cfgPath, JSON.stringify({ devSlots: null, devSlotMaxLoadPercent: 0 }));
    const nullSlots = await runCli(['--status'], env);
    assert.equal(nullSlots.code, 0, nullSlots.stderr);
    assert.match(nullSlots.stdout, /slots=\d+\(auto:/);
    if (isPosix) assert.match(nullSlots.stdout, /load=\d+\.\d+\/off/);
    assert.match(nullSlots.stderr, /devSlots=null 无效/);

    // devSlots: { toString: null } -> warn & auto, preserve devSlotMaxLoadPercent: 0
    writeFileSync(cfgPath, JSON.stringify({ devSlots: { toString: null }, devSlotMaxLoadPercent: 0 }));
    const objSlots = await runCli(['--status'], env);
    assert.equal(objSlots.code, 0, objSlots.stderr);
    assert.match(objSlots.stdout, /slots=\d+\(auto:/);
    if (isPosix) assert.match(objSlots.stdout, /load=\d+\.\d+\/off/);
    assert.match(objSlots.stderr, /devSlots=\{"toString":null\} 无效/);

    // devSlotMaxLoadPercent: { toString: null } -> warn & 120%, preserve devSlots: 2
    writeFileSync(cfgPath, JSON.stringify({ devSlots: 2, devSlotMaxLoadPercent: { toString: null } }));
    const objLoad = await runCli(['--status'], env);
    assert.equal(objLoad.code, 0, objLoad.stderr);
    assert.match(objLoad.stdout, /slots=2\(config\)/);
    if (isPosix) assert.match(objLoad.stdout, /\(120%\)/);
    assert.match(objLoad.stderr, /devSlotMaxLoadPercent=\{"toString":null\} 无效/);

    // devSlotMaxLoadPercent: null -> warn & 120%, preserve devSlots: 2
    writeFileSync(cfgPath, JSON.stringify({ devSlots: 2, devSlotMaxLoadPercent: null }));
    const nullLoad = await runCli(['--status'], env);
    assert.equal(nullLoad.code, 0, nullLoad.stderr);
    assert.match(nullLoad.stdout, /slots=2\(config\)/);
    if (isPosix) assert.match(nullLoad.stdout, /\(120%\)/);
    assert.match(nullLoad.stderr, /devSlotMaxLoadPercent=null 无效/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
