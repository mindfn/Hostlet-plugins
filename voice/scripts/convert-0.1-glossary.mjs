import { readFileSync, writeFileSync } from 'node:fs';

// One-off conversion for an installation that saved custom terms in the 0.1 pilot.
const [source, output] = process.argv.slice(2);
if (!source || !output) throw new Error('用法：node convert-0.1-glossary.mjs <原 settings.json> <新文件>');
const settings = JSON.parse(readFileSync(source, 'utf8'));
if (!settings || Array.isArray(settings) || typeof settings !== 'object') throw new Error('语音配置须为 JSON 对象');
if (Object.hasOwn(settings, 'terms')) {
  if (!Array.isArray(settings.terms) || !settings.terms.every(v => typeof v === 'string')) {
    throw new Error('旧术语表格式无效，请核对原文件');
  }
  if (settings.glossaryRecords !== undefined && !Array.isArray(settings.glossaryRecords)) {
    throw new Error('已有术语记录格式无效，请核对原文件');
  }
  const records = settings.glossaryRecords ?? [];
  for (const raw of settings.terms.flatMap(line => line.split(/\r?\n/))) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const pieces = line.split(/\s*(?:=>|→|->)\s*/);
    const term = pieces.pop().trim();
    const aliases = pieces.join(',').split(/[,，、]/).map(s => s.trim()).filter(Boolean);
    if (term && (!pieces.length || aliases.length)) {
      records.push(aliases.length ? { term, aliases: aliases.join(', ') } : { term });
    }
  }
  if (records.length) settings.glossaryRecords = records;
  delete settings.terms;
}
writeFileSync(output, JSON.stringify(settings, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
