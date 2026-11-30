import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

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
