#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const input = JSON.parse(readFileSync(0, 'utf8'));
const window = { pid: 42, windowId: 73, app: 'Fixture', title: 'Scratch' };
switch (process.argv[2]) {
  case 'windows': console.log(JSON.stringify({ windows: [window] })); break;
  case 'inspect': console.log(JSON.stringify({ window })); break;
  case 'screenshot':
    writeFileSync(input.output, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO5W4Z8AAAAASUVORK5CYII=', 'base64'));
    console.log(JSON.stringify({ origin: { x: -72, y: 30 }, width: 1, height: 1 }));
    break;
  case 'act':
    appendFileSync(join(dirname(process.argv[1]), 'calls'), 'act\n');
    console.log(JSON.stringify(input.actions.length === 2 ? { error: '已完成 1/2 步，第 2 步未完成：目标已失焦' } : { completed: 1 }));
}
