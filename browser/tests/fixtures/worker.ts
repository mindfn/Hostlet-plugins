import { closeSync, openSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { ParentMessage } from '../../src/browser-process.ts';

const lock = join(process.argv[2]!, 'open-profile');
const silent = process.argv[3] === 'silent';
let fd: number | undefined;
let beat: NodeJS.Timeout | undefined;

process.on('message', (message: ParentMessage) => {
  if (message?.type === 'init') {
    if (!message.settings || !message.effectiveBackend) process.exit(2);
    fd = silent ? undefined : openSync(lock, 'wx');
    process.send!({ type: 'ready' });
    beat = setInterval(() => {
      if (!silent && process.connected) {
        process.send!({ type: 'heartbeat', usage: { browserRunning: false, sessions: 0, pages: 0 } });
      }
    }, 20);
    return;
  }
  if (message?.type === 'call') {
    process.send!({
      type: 'call_result',
      reqId: message.reqId,
      reply: {
        jsonrpc: '2.0',
        id: message.payload.call.id,
        result: { content: [{ type: 'text', text: `echo:${message.payload.topicId}` }] },
      },
    });
  }
});

process.once('disconnect', () => {
  if (beat) clearInterval(beat);
  setTimeout(() => {
    if (fd !== undefined) {
      closeSync(fd);
      unlinkSync(lock);
    }
    process.exit(0);
  }, 60);
});
