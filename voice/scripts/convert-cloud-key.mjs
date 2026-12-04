import { readFileSync, writeFileSync } from 'node:fs';
import { bindingSlot, cloudServices, vendorOf } from '../src/cloud.ts';

// Offline conversion. The keys plugin's public catalogue contains IDs, names and protocols.
const [source, catalogue, output] = process.argv.slice(2);
if (!source || !catalogue || !output) throw Error('用法：node convert-cloud-key.mjs <原语音 settings.json> <密钥目录 keys.json> <新文件>');
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const settings = read(source);
if (!settings || Array.isArray(settings) || typeof settings !== 'object') throw Error('语音设置须为 JSON 对象');
if (settings.cloudKey) {
  const records = read(catalogue).filter(k => k.protocol && vendorOf(k.protocol));
  const match = records.find(k => k.id === settings.cloudKey);
  const matches = match ? [match] : records.filter(k => k.name === settings.cloudKey);
  if (matches.length !== 1) throw Error('旧密钥记录缺失或同名。请核对密钥目录并在输入副本中填入确切的记录编号。');
  const key = matches[0], vendor = vendorOf(key.protocol);
  const bindings = { ...settings.cloudKeys };
  for (const [service, choices] of Object.entries(cloudServices)) {
    if (choices.includes(vendor)) bindings[bindingSlot(service, vendor)] ??= key.id;
  }
  settings.cloudKeys = bindings;
  if (settings.polishProvider === 'cloud' || (!settings.polishProvider && settings.polish)) settings.polishProvider = vendor;
} else if (settings.polishProvider === 'cloud' || (!settings.polishProvider && settings.polish)) {
  settings.polishProvider = 'off';
  settings.polish = false;
}
delete settings.cloudKey;
writeFileSync(output, JSON.stringify(settings, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
