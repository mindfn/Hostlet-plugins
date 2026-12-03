import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

test('offline conversion maps the old common key to compatible capabilities without exposing its secret', () => {
  const dir = mkdtempSync(join(tmpdir(), 'voice-key-upgrade-'));
  const script = fileURLToPath(new URL('../scripts/convert-cloud-key.mjs', import.meta.url));
  const save = (name: string, value: unknown) => writeFileSync(join(dir, name), JSON.stringify(value));
  const run = (from: string, to: string) => execFileSync(process.execPath, [script, join(dir, from), join(dir, 'catalogue'), join(dir, to)], {stdio:'pipe'});
  try {
    const base = { asrProvider:'gemini', ttsProvider:'auto', polish:true, polishProvider:'cloud', glossary:false };
    const key = { id:'g', name:'语音', protocol:'gemini' };
    save('source', { ...base, cloudKey:key.name });
    save('catalogue', [key, { id:'client', name:key.name, adapter:'example' }]);
    run('source', 'converted');
    assert.deepEqual(JSON.parse(readFileSync(join(dir,'converted'), 'utf8')), { ...base, polishProvider:'gemini',
      cloudKeys:{ 'asr.gemini':'g', 'polish.gemini':'g' } });
    run('converted','again');
    assert.equal(readFileSync(join(dir,'converted'),'utf8'),readFileSync(join(dir,'again'),'utf8'));
    save('catalogue', [key, { ...key, id:'g2' }]);
    assert.throws(() => run('source','ambiguous'), /同名/);
    save('by-id', { cloudKey:'g2', polish:false, ttsProvider:'system' });
    run('by-id','resolved');
    assert.equal(JSON.parse(readFileSync(join(dir,'resolved'),'utf8')).cloudKeys['asr.gemini'],'g2');
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

test('the offline pilot conversion preserves settings and can be repeated on its output', () => {
  const dir = mkdtempSync(join(tmpdir(), 'voice-glossary-'));
  const script = fileURLToPath(new URL('../scripts/convert-0.1-glossary.mjs', import.meta.url));
  const run = (from: string, to: string) => execFileSync(process.execPath, [script, join(dir, from), join(dir, to)], { stdio: 'pipe' });
  try {
    const source = { asrProvider: 'off', terms: ['PDL\n# comment', '后斯特、host let => Hostlet'],
      glossaryRecords: [{ term: 'Vela', aliases: '维拉' }] };
    writeFileSync(join(dir, 'old'), JSON.stringify(source));
    run('old', 'new');
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'old'), 'utf8')), source);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'new'), 'utf8')), { asrProvider: 'off', glossaryRecords: [
      { term: 'Vela', aliases: '维拉' }, { term: 'PDL' }, { term: 'Hostlet', aliases: '后斯特, host let' },
    ] });
    run('new', 'again');
    assert.equal(readFileSync(join(dir, 'again'), 'utf8'), readFileSync(join(dir, 'new'), 'utf8'));
    assert.throws(() => run('old', 'new'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
