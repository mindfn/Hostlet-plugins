// Adapted from Clowder AI's entity-mention-projection-client.ts. See THIRD_PARTY_NOTICES.md.
import { fork } from 'node:child_process';
import type { Projection, StageJob } from './entity/entity-mention-projection-types.ts';

export function runEntityMentionProcess(job: StageJob, signal?: AbortSignal): Promise<Projection> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = fork(new URL('./entity-mention-projection-process.ts', import.meta.url), [], {
      execArgv: ['--max-old-space-size=256'], serialization: 'advanced', stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    let result: Projection | undefined;
    let failure: Error | undefined;
    const abort = () => child.kill('SIGKILL');
    signal?.addEventListener('abort', abort, { once: true });
    child.once('message', (reply: Projection | { error: Error }) => {
      if ('error' in reply) failure = reply.error;
      else result = reply;
    });
    child.once('error', (error) => { failure = error; });
    child.once('close', (code) => {
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) reject(signal.reason);
      else if (failure) reject(failure);
      else if (code === 0 && result) resolve(result);
      else reject(new Error('Atlas 提及投影子进程意外退出'));
    });
    child.send(job, (error) => {
      if (error) { failure = error; abort(); }
    });
  });
}
