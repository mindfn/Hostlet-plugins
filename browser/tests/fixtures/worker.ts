import { closeSync, openSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { Init } from '../../src/browser-process.ts';

const lock = join(process.argv[2]!, 'open-profile');
const silent = process.argv[3] === 'silent';
process.once('message', ({ key }: Init) => {
  if (key.length !== 64) process.exit(2);
  const fd = silent ? undefined : openSync(lock, 'wx');
  process.send!({ type: 'ready', port: 1234 });
  const beat = setInterval(() => {
    if (!silent && process.connected) process.send!({ type: 'heartbeat', usage: { browserRunning: false, sessions: 0, pages: 0 } });
  }, 20);
  process.once('disconnect', () => {
    clearInterval(beat);
    setTimeout(() => {
      if (fd !== undefined) {
        closeSync(fd);
        unlinkSync(lock);
      }
      process.exit(0);
    }, 60);
  });
});
