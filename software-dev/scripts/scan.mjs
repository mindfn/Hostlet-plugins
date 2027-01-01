// Runs only in a bounded worker. Never load a project's JS, tsconfig plugins, dependencies or textconv filters.
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { open, opendir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { metrics } from './structure.mjs';

const { dir, candidate, branch, deadline, exclude } = workerData;
const limit = 32 * 1024 * 1024;
const skip = /^(?:\.git|\.svn|\.hg|node_modules|vendor|coverage|build|dist|out|\.next|target|\.cache)$/;
const relevant = /(?:\.[cm]?[jt]sx?|(?:^|\/)(?:package\.json|plugin\.yaml|\.software-dev\.json))$/i;

function budget() {
  let bytes = 0, count = 0;
  const input = { files: new Map(), skipped: 0 };
  function accept(name, size) {
    if (!relevant.test(name) || /\.min\.[cm]?js$/.test(name)) return false;
    if (size > 1024 * 1024) { input.skipped++; return false; }
    if (++count > 4000 || (bytes += size) > limit) throw Error('扫描超限（4000 文件或 32 MiB）');
    return true;
  }
  const collect = (name, data) => {
    if (data.includes(0)) input.skipped++;
    else input.files.set(name, data.toString('utf8'));
  };
  return { input, accept, collect };
}

async function working() {
  const { input, accept, collect } = budget();
  let entries = 0;
  async function visit(prefix) {
    const folder = join(dir, prefix.slice(0, -1));
    if (folder === exclude || await realpath(folder) !== folder) return;
    for await (const item of await opendir(folder)) {
      if (++entries > 30000) throw Error('扫描超限（30000 个目录项）');
      if (item.isSymbolicLink() || skip.test(item.name)) continue;
      const name = prefix + item.name;
      if (item.isDirectory()) { await visit(name + '/'); continue; }
      if (!item.isFile() || !relevant.test(name)) continue;
      const path = join(dir, name);
      if (await realpath(path) !== path) { input.skipped++; continue; }
      const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
      try {
        const stat = await file.stat();
        if (!stat.isFile() || !accept(name, stat.size)) continue;
        const data = Buffer.alloc(stat.size + 1);
        const { bytesRead } = await file.read(data);
        if (bytesRead !== stat.size) throw Error('读取时项目已变化');
        collect(name, data.subarray(0, bytesRead));
      } finally { await file.close(); }
    }
  }
  await visit('');
  return input;
}

function git(args, input) {
  return new Promise((resolve, reject) => {
    const child = execFile('git', ['-C', dir, ...args], {
      timeout: Math.max(1, deadline - Date.now() - 75), maxBuffer: limit + 512 * 1024, encoding: 'buffer',
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
    }, (error, out) => error ? reject(Error(error.killed ? '体检超时或超限' : 'Git 对象不可读或超限')) : resolve(out));
    child.stdin.on('error', () => {}).end(input);
  });
}

// ls-tree supplies exact, immutable blob IDs. Request those IDs in one batch and verify each boundary.
async function tree(commit) {
  const { input, accept, collect } = budget();
  const blobs = [];
  let entries = 0;
  for (const line of (await git(['ls-tree', '-rlz', commit])).toString().split('\0')) {
    if (!line) continue;
    if (++entries > 30000) throw Error('扫描超限（30000 个目录项）');
    const match = /^100\d+ blob ([a-f0-9]+) +(\d+)\t(.+)$/s.exec(line);
    if (!match) continue;
    const [, id, size, path] = match;
    if (!path.split('/').some((part) => skip.test(part)) && accept(path, Number(size))) blobs.push({ id, path, size: Number(size) });
  }
  if (!blobs.length) return input;
  const data = await git(['cat-file', '--batch'], blobs.map(({ id }) => id + '\n').join(''));
  let pos = 0;
  for (const { id, size, path } of blobs) {
    const end = data.indexOf(10, pos);
    if (end < 0 || data.toString('ascii', pos, end) !== `${id} blob ${size}` || data[end + size + 1] !== 10) throw Error('Git 对象不完整');
    collect(path, data.subarray(end + 1, end + 1 + size));
    pos = end + size + 2;
  }
  return input;
}

async function scan() {
  if (!candidate) return { current: metrics(await working()) };
  const target = 'refs/heads/' + branch;
  const base = (await git(['merge-base', '--all', target, candidate])).toString().trim();
  if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(base)) throw Error('没有唯一分叉点');
  const before = metrics(await tree(base));
  return { base, before, current: metrics(await tree(candidate), before.rules) };
}

try { parentPort.postMessage(await scan()); }
catch (error) { parentPort.postMessage({ error: error.code ? '目录不可读或已变化' : error.message }); }
