import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('native permission requests, geometry, unique windows, partial execution and cross-process lock release', { skip: process.platform !== 'darwin' }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hostlet-desktop-check-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'checks');
  execFileSync('xcrun', ['swiftc', '-parse-as-library', 'native/Permissions.swift', 'native/Windows.swift', 'native/Capture.swift', 'native/Input.swift', 'tests/NativeChecks.swift', '-o', bin]);
  const run = (mode: string) => execFileSync(bin, [mode], { encoding: 'utf8' }).trim();
  run('permissions');
  run('geometry');
  assert.match(run('partial'), /已完成 1\/2 步，第 2 步未完成.*失焦/);
  const holder = spawn(bin, ['hold']);
  t.after(() => holder.kill());
  await once(holder.stdout, 'data');
  assert.match(run('batch'), /已完成 0\/2 步，第 1 步未完成.*另一个动作批/);
  const exited = once(holder, 'exit');
  holder.kill('SIGKILL');
  await exited;
  assert.equal(run('batch'), '2');
});
