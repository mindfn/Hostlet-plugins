import { execFileSync, fork } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { DesktopBrowserConfig } from './desktop-bridge.ts';
import type { Reply } from './loopback-transport.ts';
import { CALL_DEADLINE_MS, CLOSE_GRACE_MS } from './session-host.ts';
import type { BrowserCall, BrowserSessionHost } from './session-host.ts';

export const HEARTBEAT_MS = 5_000;
const UNRESPONSIVE_MS = 30_000;
const RETIRE_GRACE_MS = CLOSE_GRACE_MS + 1_000;

export type BrowserBackendKind = 'desktop' | 'standalone';

export interface BrowserSettings {
  backend: BrowserBackendKind;
  headless: boolean;
  channel: 'chrome' | 'chromium';
  idleTimeoutMinutes: number;
}

export function resolveEffectiveBackend(
  configured: BrowserBackendKind | undefined,
  desktopBrowser?: DesktopBrowserConfig,
): BrowserBackendKind {
  return desktopBrowser && configured !== 'standalone' ? 'desktop' : 'standalone';
}

export type Init = {
  type: 'init';
  settings: BrowserSettings;
  effectiveBackend: BrowserBackendKind;
  profileDir: string;
  entryUrl: string;
  desktopBrowser?: DesktopBrowserConfig;
};

export type ParentMessage =
  | Init
  | { type: 'call'; reqId: string; payload: BrowserCall };

type Usage = ReturnType<BrowserSessionHost['status']>;
export type WorkerEvent =
  | { type: 'ready' }
  | { type: 'heartbeat'; usage: Usage }
  | { type: 'call_result'; reqId: string; reply: Reply }
  | { type: 'call_error'; reqId: string; error: string }
  | { type: 'retiring' };

interface PendingCall {
  resolve(reply: Reply): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

type Generation = {
  id: number;
  child: ChildProcess;
  ready: Promise<Generation>;
  exited: Promise<void>;
  usage: Usage;
  state: 'starting' | 'running' | 'retiring';
  pending: Map<string, PendingCall>;
  retire(grace: number): void;
};

interface Timing {
  watchdogMs?: number;
  hangMs?: number;
  retireMs?: number;
  callTimeoutMs?: number;
}

export interface BrowserProcessOptions {
  desktopBrowser?: DesktopBrowserConfig;
  spawn?: () => ChildProcess;
  timing?: Timing;
}

const emptyUsage = { browserRunning: false, sessions: 0, pages: 0 };

/**
 * Manages the forked browser worker over Node's parent-child IPC channel (zero TCP ports).
 * A generation keeps ownership until its child has exited, including during graceful retirement.
 */
export class BrowserProcess {
  readonly effectiveBackend: BrowserBackendKind;
  private readonly settings: BrowserSettings;
  private readonly profileDir: string;
  private readonly entryUrl: string;
  private readonly desktopBrowser?: DesktopBrowserConfig;
  private readonly spawn: () => ChildProcess;
  private readonly timing: Timing;
  private current?: Generation;
  private nextGenerationId = 0;
  private nextReqId = 0;
  private stopped = false;

  constructor(
    settings: BrowserSettings,
    profileDir: string,
    entryUrl: string,
    options: BrowserProcessOptions = {},
  ) {
    this.settings = settings;
    this.profileDir = profileDir;
    this.entryUrl = entryUrl;
    this.desktopBrowser = options.desktopBrowser;
    this.effectiveBackend = resolveEffectiveBackend(settings.backend, options.desktopBrowser);
    this.spawn = options.spawn ?? forkWorker;
    this.timing = options.timing ?? {};
  }

  status() {
    const generation = this.current;
    const { browserRunning, sessions, pages } = generation?.usage ?? emptyUsage;
    return {
      ...this.settings,
      effectiveBackend: this.effectiveBackend,
      profileDir: this.profileDir,
      pid: generation?.child.pid ?? null,
      state: generation?.state ?? 'idle',
      browserRunning, sessions, pages,
    };
  }

  async ready(): Promise<{ id: number; pid: number | null }> {
    const generation = await this.activeGeneration();
    return { id: generation.id, pid: generation.child.pid ?? null };
  }

  async call(request: BrowserCall): Promise<Reply> {
    const generation = await this.activeGeneration();
    if (!generation.child.connected) {
      throw new Error('Shared browser worker IPC channel is closed');
    }
    const reqId = `req-${++this.nextReqId}`;
    const timeoutMs = this.timing.callTimeoutMs ?? (CALL_DEADLINE_MS + RETIRE_GRACE_MS);
    return await new Promise<Reply>((resolve, reject) => {
      const timer = setTimeout(() => {
        generation.pending.delete(reqId);
        reject(new Error(`Shared browser worker call timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      generation.pending.set(reqId, { resolve, reject, timer });
      const message: ParentMessage = { type: 'call', reqId, payload: request };
      generation.child.send(message, (error) => {
        if (!error) return;
        const entry = generation.pending.get(reqId);
        if (!entry) return;
        generation.pending.delete(reqId);
        clearTimeout(entry.timer);
        entry.reject(error);
      });
    });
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

  private async activeGeneration(): Promise<Generation> {
    while (!this.stopped) {
      const generation = this.current ??= this.start();
      if (generation.state !== 'retiring') return await generation.ready;
      await generation.exited;
    }
    throw new Error('Shared browser plugin has stopped');
  }

  private start(): Generation {
    const id = ++this.nextGenerationId;
    const child = this.spawn();
    const init: Init = {
      type: 'init',
      settings: this.settings,
      effectiveBackend: this.effectiveBackend,
      profileDir: this.profileDir,
      entryUrl: this.entryUrl,
      ...(this.effectiveBackend === 'desktop' && this.desktopBrowser ? { desktopBrowser: this.desktopBrowser } : {}),
    };
    const ready = Promise.withResolvers<Generation>();
    const exited = Promise.withResolvers<void>();
    let lastBeat = Date.now();
    let killTimer: NodeJS.Timeout | undefined;
    let stderr = '';
    const retireMs = this.timing.retireMs ?? RETIRE_GRACE_MS;
    const pending = new Map<string, PendingCall>();
    const gen: Generation = {
      id, child, ready: ready.promise, exited: exited.promise, state: 'starting', usage: emptyUsage, pending,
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
      if (message?.type === 'ready' && gen.state === 'starting') {
        lastBeat = Date.now();
        gen.state = 'running';
        ready.resolve(gen);
      } else if (message?.type === 'heartbeat') {
        lastBeat = Date.now();
        gen.usage = message.usage;
      } else if (message?.type === 'call_result') {
        lastBeat = Date.now();
        const entry = pending.get(message.reqId);
        if (entry) {
          pending.delete(message.reqId);
          clearTimeout(entry.timer);
          entry.resolve(message.reply);
        }
      } else if (message?.type === 'call_error') {
        lastBeat = Date.now();
        const entry = pending.get(message.reqId);
        if (entry) {
          pending.delete(message.reqId);
          clearTimeout(entry.timer);
          entry.reject(new Error(message.error));
        }
      } else if (message?.type === 'retiring') {
        gen.retire(retireMs);
      }
    });
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      clearInterval(watchdog);
      clearTimeout(killTimer);
      if (this.current === gen) this.current = undefined;
      const reason = new Error(`Shared browser worker exited (${signal ?? code})${stderr.trim() ? `: ${stderr.trim()}` : ''}`);
      for (const [reqId, entry] of pending) {
        pending.delete(reqId);
        clearTimeout(entry.timer);
        entry.reject(reason);
      }
      ready.reject(reason);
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
