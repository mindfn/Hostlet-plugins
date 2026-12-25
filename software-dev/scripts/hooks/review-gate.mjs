import { accessSync, constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ancestor, git, main, oid, publishedAt, refAt, refLogSize, repository, within } from '../../src/git.ts';

const apiRoot = '/api/plugins/review/';

async function request(op, args, method = 'GET') {
  const url = new URL(apiRoot + op, process.env.HOSTLET_REVIEW_URL ?? 'http://127.0.0.1:4170');
  const post = method === 'POST';
  if (!post) url.search = new URLSearchParams(args);
  const response = await fetch(url, {
    method,
    headers: {
      // Git can block this process past the server's keep-alive timeout.
      connection: 'close',
      ...(post ? { 'content-type': 'application/json', origin: url.origin } : {}),
    },
    body: post ? JSON.stringify(args) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  const result = await response.json();
  if (!response.ok || result.ok === false) throw new Error(result.error ?? result.reason ?? '宿主查验失败');
  return result;
}

async function runGit(dir, ...args) {
  const result = await git(dir, args);
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr.trim() || 'Git 操作失败');
  return result.stdout.trim();
}

function check(dir, commit, old) {
  if (!oid.test(commit)) throw new Error('须指定完整候选提交号');
  return request('check', { dir, branch: 'main', commit, ...(old === undefined ? {} : { old }) });
}

const hookFile = 'scripts/hooks/reference-transaction';
const sourceRoot = fileURLToPath(new URL('../../', import.meta.url));
const activeHook = (dir) => runGit(dir, 'rev-parse', '--path-format=absolute', '--git-path', 'hooks/reference-transaction');

async function install(dir = process.cwd()) {
  const repo = repository(dir);
  const path = await activeHook(repo.dir);
  const parent = dirname(path);
  const folder = lstatSync(parent, { throwIfNoEntry: false }) ? realpathSync.native(parent) : parent;
  if (!within(repo.key, folder)) throw new Error('请为本仓库使用 Git 元数据目录下的钩子目录');
  mkdirSync(folder, { recursive: true });
  if (!within(repo.key, realpathSync.native(folder))) {
    throw new Error('请为本仓库使用 Git 元数据目录下的钩子目录');
  }
  if (lstatSync(path, { throwIfNoEntry: false })) throw new Error('已存在同名钩子，请先核对其用途');
  if (refLogSize(repo.key) === undefined) throw new Error('主干须开启 Git 引用日志');
  // Keep the installed code outside the checkout. Git may update checked-out files before it asks the hook.
  const snapshot = mkdtempSync(join(repo.key, 'hostlet-review-'));
  try {
    for (const file of [hookFile, 'scripts/hooks/review-gate.mjs', 'src/git.ts']) {
      const target = join(snapshot, file);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(sourceRoot, file), target);
    }
    writeFileSync(join(snapshot, 'package.json'), '{"type":"module"}\n');
    symlinkSync(join(snapshot, hookFile), path);
  } catch (error) {
    rmSync(snapshot, { recursive: true, force: true });
    throw error;
  }
  process.stdout.write(path + '\n');
}

async function requireHook(repo) {
  const path = await activeHook(repo.dir);
  accessSync(path, constants.X_OK);
  const [snapshot, ...rest] = relative(repo.key, realpathSync.native(path)).split(sep);
  if (!snapshot.startsWith('hostlet-review-') || rest.join('/') !== hookFile) {
    throw new Error('请先按仓库说明安装 reference-transaction 钩子');
  }
}

async function hook(phase, old, next) {
  if (!['prepared', 'committed', 'aborted'].includes(phase)) throw new Error('无法识别 Git 引用事务阶段');
  const repo = repository(process.cwd());
  const token = process.env.HOSTLET_REVIEW_TOKEN;
  if (!token && await publishedAt(repo, next)) return;
  await request('updated', { dir: repo.dir, old, new: next, phase, transaction: String(process.ppid), ...(token ? { token } : {}) }, 'POST');
}

async function prepare(dir, old, next, logFile, receiptFile) {
  const checked = await check(dir, next, old);
  if (checked.kind !== 'review') throw new Error('目标提交已在 origin/main');
  const tests = readFileSync(logFile, 'utf8').split(/\r?\n/).filter((line) => /^ℹ (tests|pass|fail) \d+$/.test(line));
  const receipt = { dir, old, new: next, card: checked.card, commit: checked.commit, plan: checked.plan, tests };
  writeFileSync(receiptFile, JSON.stringify(receipt, null, 2) + '\n');
  process.stdout.write(JSON.stringify({ dir, old, new: next }) + '\n');
  process.stdout.write('验收文件 ' + receiptFile + '\n');
}

async function apply(receiptFile) {
  const prepared = JSON.parse(readFileSync(receiptFile, 'utf8'));
  const repo = repository(prepared.dir);
  const { dir } = repo;
  const token = process.env.HOSTLET_REVIEW_TOKEN ?? '';
  const match = /^([a-f0-9]{24})\.[a-f0-9]{48}$/.exec(token);
  if (!match) throw new Error('先登记 review.intent，再用它返回的凭据执行合入');
  const intent = match[1];
  const { old, new: next } = prepared;
  if (!oid.test(old) || !oid.test(next) || !Array.isArray(prepared.tests)) throw new Error('验收文件内容无效');
  if (await runGit(dir, 'symbolic-ref', 'HEAD') !== main || await runGit(dir, 'status', '--porcelain')) {
    throw new Error('主工作区须在干净的 main 分支上');
  }
  const current = refAt(repo.key, main);
  if (current === old) {
    const checked = await check(dir, next, old);
    if (checked.kind !== 'review' || checked.card !== prepared.card) throw new Error('复核对象已变化，请重新验证');
    await requireHook(repo);
    process.env.GIT_REFLOG_ACTION = 'hostlet-review:' + intent;
    const output = await runGit(dir, 'merge', '--ff-only', next);
    delete process.env.HOSTLET_REVIEW_TOKEN;
    if (output) process.stdout.write(output + '\n');
  } else if (!current || !await ancestor(dir, next, current)) {
    throw new Error('验证期间 main 已变化，请重新验证');
  }
  // After the ref moved, retrying this command can finish the note and push for the same observed update.
  delete process.env.HOSTLET_REVIEW_TOKEN;
  const update = await request('merged', { dir, old, new: next, intent }, 'POST');
  const checked = await check(dir, update.commit);
  if (update.card !== prepared.card || checked.card !== update.card) throw new Error('这次更新的复核记录已变化');
  const note = JSON.stringify({
    card: update.card, plan: update.plan, commit: update.commit,
    intent, via: checked.via, approvedBy: checked.approvedBy, signers: checked.signs, tests: prepared.tests,
  }, null, 2);
  const existing = await git(dir, ['notes', '--ref=review', 'show', next]);
  if (!existing.stdout.includes('"intent": "' + intent + '"')) {
    await runGit(dir, 'notes', '--ref=review', existing.status === 0 ? 'append' : 'add', '-m', note, next);
  }
  const pushNotes = (await git(dir, ['config', '--type=bool', '--get', 'hostlet.pushReviewNotes'])).stdout.trim() === 'true';
  const pushRefs = pushNotes ? [next + ':' + main, 'refs/notes/review'] : [next + ':' + main];
  const push = await runGit(dir, 'push', '--atomic', 'origin', ...pushRefs);
  if (push) process.stdout.write(push + '\n');
  process.stdout.write(JSON.stringify(update) + '\n');
  await mergedWorktrees(dir, old, next);
}

/** After the push: ask the host to reclaim the worktrees this merge finished. It checks everything again itself. */
async function mergedWorktrees(dir, old, next) {
  if (process.env.HOSTLET_REVIEW_KEEP_WORKTREES === '1') return;
  try {
    const result = await fetch(new URL('/api/plugins/software-dev/worktree/merged', process.env.HOSTLET_REVIEW_URL ?? 'http://127.0.0.1:4170'), {
      method: 'POST', body: JSON.stringify({ dir, old, new: next }), signal: AbortSignal.timeout(300_000),
      headers: { connection: 'close', 'content-type': 'application/json', origin: new URL(process.env.HOSTLET_REVIEW_URL ?? 'http://127.0.0.1:4170').origin },
    }).then((response) => response.json());
    const removed = result.removed ?? [];
    const lines = [];
    if (removed.length) lines.push('已回收这次合入涉及的 worktree：', ...removed.map((path) => '- ' + path));
    for (const failure of result.failures ?? []) lines.push('保留：' + failure);
    if (result.error) lines.push('回收 worktree 未执行：' + result.error);
    if (lines.length) process.stderr.write(lines.join('\n') + '\n');
  } catch (error) {
    process.stderr.write('回收 worktree 未执行：' + (error?.message ?? error) + '\n');
  }
}

const [mode, ...args] = process.argv.slice(2);
try {
  if (mode === 'hook') await hook(...args);
  else if (mode === 'install') await install(...args);
  else if (mode === 'check') process.stdout.write(JSON.stringify(await check(...args)) + '\n');
  else if (mode === 'prepare') await prepare(...args);
  else if (mode === 'apply') await apply(...args);
  else throw new Error('未知的复核门禁命令');
} catch (error) {
  process.stderr.write('合入复核 ' + (error.cause?.message ?? error.message) + '\n');
  process.exitCode = 1;
}
