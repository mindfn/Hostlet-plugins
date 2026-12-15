import { execFileSync, fork } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { Reply } from './loopback-transport.ts';
import { CALL_DEADLINE_MS, CLOSE_GRACE_MS } from './session-host.ts';
import type { BrowserCall, BrowserSessionHost } from './session-host.ts';

export const KEY_HEADER = 'x-hostlet-browser-key';
export const HEARTBEAT_MS = 5_000;
const UNRESPONSIVE_MS = 30_000;
const RETIRE_GRACE_MS = CLOSE_GRACE_MS + 1_000;

export interface BrowserSettings {
  headless: boolean;
  channel: 'chrome' | 'chromium';
  idleTimeoutMinutes: number;
}

export type Init = { key: string; settings: BrowserSettings; profileDir: string; entryUrl: string };
type Usage = ReturnType<BrowserSessionHost['status']>;
export type WorkerEvent = { type: 'ready'; port: number } | { type: 'heartbeat'; usage: Usage } | { type: 'retiring' };
type Endpoint = { port: number; key: string };
type Generation = {
  child: ChildProcess;
  ready: Promise<Endpoint>;
  exited: Promise<void>;
  usage: Usage;
  state: 'starting' | 'running' | 'retiring';
  retire(grace: number): void;
};
interface Timing {
  watchdogMs?: number;
  hangMs?: number;
  retireMs?: number;
}

const emptyUsage = { browserRunning: false, sessions: 0, pages: 0 };

/** A generation keeps the profile until its child has exited, including during graceful retirement. */
export class BrowserProcess {
  private readonly settings: BrowserSettings;
  private readonly profileDir: string;
  private readonly entryUrl: string;
  private readonly spawn: () => ChildProcess;
  private readonly timing: Timing;
  private current?: Generation;
  private stopped = false;

  constructor(settings: BrowserSettings, profileDir: string, entryUrl: string, spawn = forkWorker, timing: Timing = {}) {
    this.settings = settings;
    this.profileDir = profileDir;
    this.entryUrl = entryUrl;
    this.spawn = spawn;
    this.timing = timing;
  }

  status() {
    const generation = this.current;
    const { browserRunning, sessions, pages } = generation?.usage ?? emptyUsage;
    return {
      ...this.settings, profileDir: this.profileDir,
      pid: generation?.child.pid ?? null,
      state: generation?.state ?? 'idle',
      browserRunning, sessions, pages,
    };
  }

  async call(request: BrowserCall): Promise<Reply> {
    const { port, key } = await this.endpoint();
    const response = await fetch(`http://127.0.0.1:${port}/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [KEY_HEADER]: key },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(CALL_DEADLINE_MS + RETIRE_GRACE_MS),
    });
    if (!response.ok) throw new Error(`Shared browser worker returned HTTP ${response.status}`);
    return await response.json() as Reply;
  }

  async endpoint(): Promise<Endpoint> {
    while (!this.stopped) {
      const generation = this.current ??= this.start();
      if (generation.state !== 'retiring') return generation.ready;
      await generation.exited;
    }
    throw new Error('Shared browser plugin has stopped');
  }

  async restart(): Promise<void> {
    const generation = this.current;
    if (!generation) return;
    generation.retire(this.timing.retireMs ?? RETIRE_GRACE_MS);
    await generation.exited;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.restart();
  }

  private start(): Generation {
    const child = this.spawn();
    const key = randomBytes(32).toString('hex');
    const init: Init = { key, settings: this.settings, profileDir: this.profileDir, entryUrl: this.entryUrl };
    const ready = Promise.withResolvers<Endpoint>();
    const exited = Promise.withResolvers<void>();
    let lastBeat = Date.now();
    let killTimer: NodeJS.Timeout | undefined;
    let stderr = '';
    const retireMs = this.timing.retireMs ?? RETIRE_GRACE_MS;
    const gen: Generation = {
      child, ready: ready.promise, exited: exited.promise, state: 'starting', usage: emptyUsage,
      retire(grace) {
        if (gen.state === 'retiring') return;
        gen.state = 'retiring';
        if (grace === 0) forceStop(child);
        else {
          if (child.connected) child.disconnect();
          killTimer = setTimeout(() => forceStop(child), grace);
        }
      },
    };
    child.stderr?.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-2048); });
    const watchdog = setInterval(() => {
      if (Date.now() - lastBeat < (this.timing.hangMs ?? UNRESPONSIVE_MS)) return;
      ready.reject(new Error('The shared browser worker stopped responding'));
      gen.retire(0);
    }, this.timing.watchdogMs ?? HEARTBEAT_MS);
    child.on('message', (message: WorkerEvent) => {
      if (message?.type === 'ready' && gen.state === 'starting' &&
        Number.isInteger(message.port) && message.port > 0 && message.port <= 65535) {
        lastBeat = Date.now();
        gen.state = 'running';
        ready.resolve({ port: message.port, key });
      } else if (message?.type === 'heartbeat') {
        lastBeat = Date.now();
        gen.usage = message.usage;
      } else if (message?.type === 'retiring') gen.retire(retireMs);
    });
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      clearInterval(watchdog);
      clearTimeout(killTimer);
      if (this.current === gen) this.current = undefined;
      ready.reject(new Error(`Shared browser worker exited (${signal ?? code})${stderr.trim() ? `: ${stderr.trim()}` : ''}`));
      exited.resolve();
    };
    child.once('exit', (code, signal) => {
      child.off('close', finish);
      finish(code, signal);
    });
    // Failed spawns only emit close, while exit is enough to release a running worker's generation.
    child.once('close', finish);
    const failed = (error: Error) => {
      ready.reject(error);
      gen.retire(retireMs);
    };
    child.on('error', failed);
    child.send(init, (error) => { if (error) failed(error); });
    return gen;
  }
}

function forkWorker(): ChildProcess {
  // Forward only runtime and display settings. Hostlet keys, adapter credentials and Node flags stay in the host.
  const names = ['PATH', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR',
    'LANG', 'LC_ALL', 'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_RUNTIME_DIR', 'PLAYWRIGHT_BROWSERS_PATH'];
  const env = Object.fromEntries(names.flatMap((name) => process.env[name] === undefined ? [] : [[name, process.env[name]]]));
  return fork(fileURLToPath(new URL('./process-entry.ts', import.meta.url)), [], {
    env, execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
}

function forceStop(child: ChildProcess): void {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { timeout: 1000, stdio: 'ignore' });
      return;
    }
    // Playwright launches Chrome as a separate process group. Discover its group from the OS, not from IPC.
    const processes = execFileSync('ps', ['-axo', 'pid=,ppid=,pgid='], { encoding: 'utf8', timeout: 1000 });
    for (const line of processes.trim().split('\n')) {
      const [pid, parent, group] = line.trim().split(/\s+/).map(Number);
      if (pid && parent === child.pid && group === pid) {
        try { process.kill(-pid, 'SIGKILL'); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        }
      }
    }
  } catch (error) {
    console.error('Shared browser process-tree cleanup failed', error);
  }
  child.kill('SIGKILL');
}
