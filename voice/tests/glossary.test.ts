import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyGlossary, buildGlossary } from '../src/glossary.ts';

const members = [{ name: 'Clay', handle: 'claude' }, { name: 'Dex', handle: 'codex' }, { name: 'Umbra', handle: 'kimi' }];

test('uses the canonical spelling with or without spoken aliases', () => {
  assert.deepEqual(buildGlossary([], [{ term: 'PDL' }, { term: 'Hostlet', aliases: '后斯特、host let' }]).rules, [
    { from: ['PDL'], to: 'PDL' },
    { from: ['Hostlet', '后斯特', 'host let'], to: 'Hostlet' },
  ]);
});

test('turns a spoken at into a mention and fixes names and terms', () => {
  const g = buildGlossary(members, [{ term: 'Hostlet', aliases: '后斯特, host let' }, { term: 'PDL' }]);
  assert.equal(applyGlossary('艾特 clay 帮我看一下后斯特的 pdl 插入点', g), '@claude 帮我看一下Hostlet的 PDL 插入点');
  assert.equal(applyGlossary('at dex 和 umbra 一起看 host let', g), '@codex 和 Umbra 一起看 Hostlet');
});

test('leaves existing mentions and longer words alone', () => {
  const g = buildGlossary(members, []);
  assert.equal(applyGlossary('@claude 和 Dexter', g), '@claude 和 Dexter');
});

test('collects hints for the recogniser', () => {
  const g = buildGlossary(members, [{ term: 'Hostlet' }]);
  assert.ok(g.words.includes('Hostlet') && g.words.includes('@claude') && g.words.includes('Clay'));
});
