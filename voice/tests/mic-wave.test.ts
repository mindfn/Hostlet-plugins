import assert from 'node:assert/strict';
import { test } from 'node:test';

const { sampleMicWave } = await import(new URL('../console/view.mjs', import.meta.url).href);
const quiet = new Float32Array(1024);
const tone = (amplitude: number) => Float32Array.from(quiet, (_, i) => amplitude * Math.sin(i * Math.PI / 16));

test('microphone wave grows with measured input, responds across the contour and fades to silence', () => {
  const levels = new Float32Array(8);
  assert.deepEqual(sampleMicWave(quiet, levels, false), { path: '', opacity: 0 });
  const soft = sampleMicWave(tone(0.018), levels, false);
  const loud = sampleMicWave(tone(0.23), levels, false);
  assert.ok(soft.opacity > 0 && loud.opacity > soft.opacity);
  assert.notEqual(soft.path, loud.path);

  const early = tone(0.18);
  early.fill(0, 512);
  const late = new Float32Array(1024);
  late.set(early.subarray(0, 512), 512);
  const left = sampleMicWave(early, new Float32Array(8), false);
  const right = sampleMicWave(late, new Float32Array(8), false);
  assert.equal(left.opacity, right.opacity);
  assert.notEqual(left.path, right.path);
  assert.ok(sampleMicWave(quiet, levels, false).opacity < loud.opacity);
  for (let i = 0; i < 8; i++) sampleMicWave(quiet, levels, false);
  assert.deepEqual(sampleMicWave(quiet, levels, false), { path: '', opacity: 0 });
});

test('reduced motion preserves the ring shape while the microphone controls its brightness', () => {
  const levels = new Float32Array(8);
  const soft = sampleMicWave(tone(0.018), levels, true);
  const loud = sampleMicWave(tone(0.23), levels, true);
  assert.ok(soft.path && soft.path === loud.path);
  assert.ok(loud.opacity > soft.opacity);
});
