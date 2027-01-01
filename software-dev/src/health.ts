import { join } from 'node:path';
import { realpathSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import type { DatabaseSync } from 'node:sqlite';
import { ArgsError, HttpError, object } from 'hostlet/sdk';
import type { Caller, Ctx, ExternalPluginContext, Home } from 'hostlet/sdk';
import { gitEnv, within } from './git.ts';
import { realDirectory, repositoryScope } from './scope.ts';

interface FileStat { name: string; lines: number; longest: number; start: number }
interface Group { name: string; lines: number; count: number; fan: number }
interface Metrics {
  stats: FileStat[]; groups: Group[]; violations: string[]; broken: string[]; skipped: number; identical: number;
}
interface Result { current: Metrics; before?: Metrics; base?: string; error?: string }
interface Candidate { dir?: string; branch?: string; commit: string }
const text = { type: 'string', minLength: 1 } as const;
const delta = (n: number) => n > 0 ? '+' + n : String(n);
const clean = (s: string) => s.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 220);

export function findings(now: Metrics, prior?: Metrics) {
  const files = new Map(prior?.stats.map((s) => [s.name, s]));
  const groups = new Map(prior?.groups.map((s) => [s.name, s]));
  const edges = new Set(prior?.violations);
  const changes: string[] = [], hotspots: string[] = [];
  const record = (changed: boolean, line: string) => (changed ? changes : hotspots).push(clean(line));
  for (const edge of now.violations) record(!edges.has(edge), '越界依赖 ' + edge);
  for (const g of now.groups) {
    const old = groups.get(g.name);
    if (g.fan < 3 && (old?.fan ?? 0) < 3) continue;
    const lines = g.lines - (old?.lines ?? 0), count = g.count - (old?.count ?? 0);
    record(!!lines || !!count || g.fan !== old?.fan, `共享模块 ${g.name} · ${g.fan} 个下游 · ${g.lines} 行（${delta(lines)}），${g.count} 个文件（${delta(count)}）`);
  }
  for (const f of now.stats.toSorted((a, b) => b.lines - a.lines)) {
    const old = files.get(f.name);
    if (f.longest >= 80) {
      const diff = f.longest - (old?.longest ?? 0);
      record(!!diff, `长函数 ${f.name}:${f.start} · 最长 ${f.longest} 行（${delta(diff)}）`);
    }
    if (f.lines >= 800) {
      const diff = f.lines - (old?.lines ?? 0);
      record(!!diff, `大文件 ${f.name} · ${f.lines} 行（${delta(diff)}）`);
    }
  }
  const coverage = (m: Metrics) => `${m.stats.length} 个 JS/TS 文件，跳过 ${m.skipped}，未解析 ${m.broken.length}`;
  const gap = prior && (prior.broken.length || prior.skipped) ? '。对照侧 ' + coverage(prior) : '';
  return {
    coverage: coverage(now) + gap, changes: changes.slice(0, 20), hotspots: hotspots.slice(0, 20),
    totals: `变化 ${changes.length} 处，存量 ${hotspots.length} 处。内容相同的文件 ${now.identical} 个（仅参考）`,
    broken: now.broken.slice(0, 5).map(clean),
  };
}

function summary(title: string, report: ReturnType<typeof findings>) {
  let body = [title, report.coverage, report.totals].join('\n');
  let shown = 0;
  for (const line of report.changes.slice(0, 5)) {
    if (Buffer.byteLength(body + '\n' + line) > 2048) break;
    body += '\n' + line;
    shown++;
  }
  // Keep the size bound even with long, multi-byte file names.
  if (shown < report.changes.length && Buffer.byteLength(body) <= 2016) body += '\n仅列部分变化';
  return body;
}

export function projectHealth(ctx: Ctx, home: Home, ext: ExternalPluginContext, db: DatabaseSync) {
  const topics = ctx.get('topics'), entry = ctx.get('entry');
  const { refs } = repositoryScope(topics);
  const exclude = realpathSync.native(home.path(''));
  const running = new Set<Worker>();
  const reports = new Map<string, { body: string }>();
  let stopped = false;
  ctx.effect(() => {
    stopped = true;
    reports.clear();
    for (const worker of running) void worker.terminate();
  });
  db.exec('CREATE TABLE IF NOT EXISTS projects(dir TEXT PRIMARY KEY, at INTEGER NOT NULL, baseline TEXT NOT NULL)');
  const byDir = db.prepare('SELECT at FROM projects WHERE dir=?');
  const visible = (topicId: string) => {
    if (!topics.pluginEnabled(topicId, ext.id)) throw new HttpError(403, '本题未启用项目看护');
    const roots = [...new Set(refs({ topicId }))].filter((root) => !within(exclude, root) && !within(root, exclude));
    return { roots, contains: (dir: string) => roots.some((root) => within(root, dir)) };
  };
  const allowed = (topic: string, input: string) => {
    const dir = realDirectory(input);
    if (!dir || !visible(topic).contains(dir)) throw new HttpError(403, '目录不在本题可纳管的引用中');
    return dir;
  };
  const scan = async (topic: string, dir: string, candidate?: string, branch?: string, timeout = 15000) => {
    if (stopped || running.size >= 2) throw new ArgsError('体检忙，请稍后重试');
    const worker = new Worker(join(ext.dir, 'scripts', 'scan.mjs'), {
      workerData: { dir, candidate, branch, exclude, deadline: Date.now() + timeout }, env: gitEnv(),
      execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 256 },
    });
    running.add(worker);
    const result = await new Promise<Result>((resolve, reject) => {
      const timer = setTimeout(() => reject(new ArgsError('体检超时')), timeout);
      worker.once('message', resolve);
      worker.once('error', () => reject(new ArgsError('体检线程异常')));
      worker.once('exit', () => { clearTimeout(timer); reject(new ArgsError('体检已中止')); });
    }).finally(() => { running.delete(worker); void worker.terminate(); });
    if (stopped || allowed(topic, dir) !== dir) throw new ArgsError('引用已变化');
    if (result.error) throw new ArgsError(result.error);
    return result;
  };
  const inspect = async (topic: string, dir: string, candidate?: string, branch?: string, timeout = 15000) => {
    const prior = byDir.get(dir);
    if (!prior) throw new ArgsError('项目未纳管');
    if (candidate && !branch) throw new ArgsError('未给目标分支，无法比较候选');
    const { current, before, base } = await scan(topic, dir, candidate, branch, timeout);
    if (byDir.get(dir)?.at !== prior.at) throw new ArgsError('登记或基线已变化');
    const previous = before ?? JSON.parse(String(db.prepare('SELECT baseline FROM projects WHERE dir=?').get(dir)?.baseline));
    const title = base ? `候选变化 ${base} → ${candidate}`
      : `本机观察 · 基线 ${new Date(Number(prior.at)).toISOString()}，含其他改动，不归因于候选`;
    return { title, ...findings(current, previous) };
  };
  ctx.effect(entry.group('health', '本机项目结构看护'));
  ctx.effect(entry.op({
    name: 'health.projects', about: '列出本题已纳管的目录及可登记的工作目录',
    http: ['GET', '/api/plugins/software-dev/projects/:topic'], topic: 'topic', agent: true,
    input: object({ topic: text }, ['topic']),
    run({ topic }) {
      const { roots, contains } = visible(topic);
      const items = new Map<string, number | null>(roots.map((dir) => [dir, null]));
      for (const { dir, at } of db.prepare('SELECT dir,at FROM projects ORDER BY dir').iterate()) {
        if (typeof dir === 'string' && contains(dir) && realDirectory(dir) === dir) items.set(dir, Number(at));
      }
      return { items: [...items].map(([dir, at]) => ({ dir, at })) };
    },
  }));
  ctx.effect(entry.op({
    name: 'health.manage', about: '由机主登记并建立基线、更新基线或解除纳管。解除不修改项目文件。',
    http: ['POST', '/api/plugins/software-dev/projects/:topic'], topic: 'topic',
    input: object({ topic: text, dir: text, action: { type: 'string', enum: ['register', 'baseline', 'remove'] } }, ['topic', 'dir', 'action']),
    async run({ topic, dir: input, action }) {
      const dir = allowed(topic, input);
      if (action === 'remove') { db.prepare('DELETE FROM projects WHERE dir=?').run(dir); return { removed: true }; }
      const previous = byDir.get(dir);
      if (!!previous !== (action === 'baseline')) throw new ArgsError('登记状态已变化');
      const { current } = await scan(topic, dir);
      if (current.broken.includes('.software-dev.json')) throw new ArgsError('禁止依赖规则不可读');
      const at = Date.now(), baseline = JSON.stringify(current);
      const result = previous ? db.prepare('UPDATE projects SET at=?,baseline=? WHERE dir=? AND at=?').run(at, baseline, dir, previous.at!)
        : db.prepare('INSERT OR IGNORE INTO projects VALUES(?,?,?)').run(dir, at, baseline);
      if (!result.changes) throw new ArgsError('登记已变化，请重试');
      return { at, ...findings(current, current) };
    },
  }));
  ctx.effect(entry.op({
    name: 'health.scan', about: '比较本机工作目录和登记基线，列出大文件、长函数、高扇入增长与越界依赖',
    http: ['POST', '/api/plugins/software-dev/projects/:topic/scan'], topic: 'topic', agent: true,
    input: object({ topic: text, dir: text }, ['topic', 'dir']),
    run: ({ topic, dir }) => inspect(topic, allowed(topic, dir)),
  }));

  // The host deduplicates by all step arguments. Keep the short-lived summary out of those arguments.
  const key = (args: Candidate, caller: Caller) => JSON.stringify([caller.topicId, caller.member?.id, args]);
  return {
    async prepare(args: Candidate, caller: Caller, git: boolean) {
      const id = key(args, caller);
      let body = '未关联目录，体检未生成';
      if (args.dir && !args.dir.startsWith('topic:')) {
        try {
          const dir = allowed(caller.topicId!, args.dir);
          const report = await inspect(caller.topicId!, dir, git ? args.commit : undefined, args.branch, 5000);
          body = summary(report.title, report);
        } catch (error) { body = error instanceof ArgsError ? clean(error.message) : '目录不可用，体检未生成'; }
      }
      if (stopped) return;
      const report = { body };
      reports.set(id, report);
      // approval() follows synchronously in this event-loop turn. Reused cards and refused calls skip it.
      setImmediate(() => { if (reports.get(id) === report) reports.delete(id); });
    },
    take(args: Candidate, caller: Caller) {
      const id = key(args, caller), body = reports.get(id)?.body;
      reports.delete(id);
      return body ?? '体检未生成';
    },
  };
}
