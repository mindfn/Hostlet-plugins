import { spawn } from 'node:child_process';
import { readAccountGrant, removeAccountGrant } from './credentials.ts';

const action = process.argv[2];
const dshHome = process.env.DSH_HOME?.trim();

if (!dshHome) {
  process.stderr.write('缺少 DSH_HOME，无法操作 Hostlet 托管的 DeepSeek 账号。\n');
  process.exit(1);
}

if (action === 'logout') {
  removeAccountGrant(dshHome);
  process.exit(0);
}

if (action !== 'login') {
  process.stderr.write(`未知操作：${action ?? '(空)'}（支持 login / logout）\n`);
  process.exit(1);
}

const command = process.env.HOSTLET_DSH_COMMAND?.trim() || 'dsh';
const extraArgs = process.env.HOSTLET_DSH_LOGIN_ARGS
  ? JSON.parse(process.env.HOSTLET_DSH_LOGIN_ARGS) as string[]
  : ['--profile', 'web', '--port', '0'];

const initialToken = readAccountGrant(dshHome)?.token;

process.stdout.write(
  '正在启动独立环境的 DeepSeek Harness 登录页……\n'
  + '浏览器打开后，请在页面中登录你的 DeepSeek 账号；登录完成后本终端会自动退出（按 Ctrl+C 可取消）。\n',
);

const child = spawn(command, extraArgs, {
  env: process.env,
  stdio: 'inherit',
});

let settled = false;
let completing = false;
let killTimer: NodeJS.Timeout | undefined;

const finish = (code: number) => {
  if (settled) return;
  settled = true;
  clearInterval(poll);
  if (killTimer) clearTimeout(killTimer);
  process.exit(code);
};

const stopChild = (signal: NodeJS.Signals) => {
  if (child.exitCode === null && child.signalCode === null) {
    try { child.kill(signal); } catch { /* already exited */ }
  }
};

const poll = setInterval(() => {
  if (completing || settled) return;
  let current: ReturnType<typeof readAccountGrant>;
  try {
    current = readAccountGrant(dshHome);
  } catch {
    return;
  }
  if (!current || current.token === initialToken) return;
  completing = true;
  process.stdout.write('\n检测到 DeepSeek 账号登录已完成，正在关闭临时登录页……\n');
  stopChild('SIGTERM');
  killTimer = setTimeout(() => {
    stopChild('SIGKILL');
    finish(0);
  }, 3000);
}, 300);

const onSignal = (signal: NodeJS.Signals) => {
  if (settled) return;
  stopChild(signal);
  killTimer = setTimeout(() => {
    stopChild('SIGKILL');
    finish(130);
  }, 2000);
};

process.on('SIGINT', () => onSignal('SIGINT'));
process.on('SIGTERM', () => onSignal('SIGTERM'));

child.on('error', (error) => {
  process.stderr.write(`启动 ${command} 失败：${error.message}\n`);
  finish(1);
});

child.on('exit', (code, signal) => {
  if (completing) {
    finish(0);
    return;
  }
  if (signal) finish(1);
  else finish(code ?? 1);
});
