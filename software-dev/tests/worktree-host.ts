// Repositories, hosts and stand-in commands shared by the worktree tests.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LiveTurn, Member } from 'hostlet/sdk';
import { mention, pauseTurnInput, testDirectory, until } from '../../../hostlet/tests/helpers.ts';
import { devHost } from './dev-host.ts';

export const a2a = (t: { a2a: unknown }) => t.a2a as { live: (topicId: string) => LiveTurn[] };

/** A repository with installed dependencies, including a `file:` package with a command, as Hostlet has. */
export function fixtureRepo(name = 'repo') {
  const root = realpathSync(testDirectory('worktree-'));
  const dir = join(root, name);
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  mkdirSync(join(dir, 'packages/local'), { recursive: true });
  git(root, 'init', '--initial-branch=main', dir);
  git(dir, 'config', 'user.name', 'Fixture');
  git(dir, 'config', 'user.email', 'fixture@example.invalid');
  // A commit would start it in the background, and it prunes worktrees while a test has their registrations apart.
  git(dir, 'config', 'maintenance.auto', 'false');
  writeFileSync(join(dir, '.gitignore'), 'node_modules/\n*.log\n');
  writeFileSync(join(dir, 'packages/local/cli.js'), "#!/usr/bin/env node\nconsole.log('main checkout')\n", { mode: 0o755 });
  writeFileSync(join(dir, 'tracked.txt'), 'tracked\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'base');
  const modules = join(dir, 'node_modules');
  mkdirSync(join(modules, 'dep'), { recursive: true });
  writeFileSync(join(modules, 'dep/index.js'), 'module.exports = 1;\n');
  mkdirSync(join(modules, '@scope'));
  symlinkSync('../../packages/local', join(modules, '@scope/local'));
  mkdirSync(join(modules, '@other/pkg'), { recursive: true });
  mkdirSync(join(modules, '.bin'));
  symlinkSync('../@scope/local/cli.js', join(modules, '.bin/local-cli'));
  writeFileSync(join(modules, '.package-lock.json'), '{}\n');
  return { root, dir, git: (...args: string[]) => git(dir, ...args), at: git };
}

export async function fixtureHost(repoName?: string) {
  const r = fixtureRepo(repoName);
  const t = await devHost();
  const topic = t.topics.create({ title: '协作开发', refs: [{ path: r.dir }] });
  const ann = t.members.save({ name: 'Ann', handle: 'ann', adapter: 'echo' }) as Member;
  const entry = t.host.runtime.get('entry'), cards = t.host.runtime.get('cards');
  const resume = pauseTurnInput(t);
  t.say(topic.id, `${mention('ann')} 开工`);
  await until(() => t.a2a.live(topic.id).length === 1, 'a live turn');
  const turn = t.a2a.live(topic.id).find((one) => one.memberId === ann.id)!;
  const caller = { member: ann, topicId: topic.id, messageId: turn.replyTo ?? turn.read.at(-1) ?? turn.messageId };
  const create = (name: string) => entry.invoke('worktree.create', { dir: r.dir, name }, caller) as Promise<{ path: string; branch: string }>;
  const commitAndMerge = (path: string, file: string) => {
    writeFileSync(join(path, file), file + '\n');
    r.at(path, 'add', file);
    r.at(path, 'commit', '-m', file);
    r.git('merge', '--ff-only', r.at(path, 'rev-parse', 'HEAD'));
  };
  const list = async (paths: string[]) => (await entry.invoke('worktree.list', { paths }, caller) as { items: { path: string; action: string; reasons: string[] }[] }).items;
  const sweep = (paths: string[], who: { member?: Member; topicId?: string; messageId?: string } = caller) =>
    entry.invoke('worktree.sweep', { paths }, who) as Promise<{ removed: string[]; branches: { repo: string; branch: string; head: string | null; hint: string }[] }>;
  return { ...t, resume, r, topic, ann, entry, cards, caller, create, commitAndMerge, list, sweep,
    async stop() { resume(); await t.close(); } };
}

/** `until`, for a check that has to be awaited. */
export async function eventually(check: () => Promise<boolean>, what: string) {
  let yes = false;
  for (const end = Date.now() + 20_000; !yes && Date.now() < end;) yes = await check();
  if (!yes) throw new Error('timed out waiting for: ' + what);
}

/** Where the real command is: `lsof` is in /usr/sbin on macOS and in /usr/bin on Linux. */
export const realTool = (tool: string) => execFileSync('/usr/bin/which', [tool], { encoding: 'utf8' }).trim();
/** Run `check` with a fake command first on PATH. */
export const withLsof = <T>(script: string, env: Record<string, string>, check: () => T | Promise<T>) => withTool('lsof', script, env, check);
export async function withTool<T>(tool: string, script: string, env: Record<string, string>, check: () => T | Promise<T>): Promise<T> {
  const bin = realpathSync(testDirectory('tool-'));
  writeFileSync(join(bin, tool), '#!/bin/sh\nset -eu\n' + script + '\n', { mode: 0o755 });
  const patch: Record<string, string> = { ...env, PATH: bin + ':' + process.env.PATH };
  const before = Object.fromEntries(Object.keys(patch).map((key) => [key, process.env[key]]));
  Object.assign(process.env, patch);
  try { return await check(); } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

export const hook = (repo: string, body: string) => {
  mkdirSync(join(repo, '.git', 'hooks'), { recursive: true });
  writeFileSync(join(repo, '.git', 'hooks', 'post-checkout'), '#!/bin/sh\nset -eu\n' + body + '\n', { mode: 0o755 });
};

/**
 * A shim that, for the AT-th call whose arguments contain `match`, signals READY and waits for RELEASE before running
 * the tool. Calls may overlap: each takes its number by making a folder, which only one can.
 */
const holdingShim = (tool: string, match: string) =>
  `case " $* " in *"${match}"*) n=1; while ! mkdir "$COUNT$n" 2>/dev/null; do n=$((n + 1)); done; if test "$n" -eq "$AT"; then : > "$READY"; while ! test -f "$RELEASE"; do sleep 0.02; done; fi;; esac\nexec "$REAL" "$@"`;
/** Hold the `at`-th matching call of `tool` until released. */
export async function holding<T>(tool: string, match: string, during: (ready: () => Promise<void>, release: () => void) => Promise<T>, at = 1) {
  const dir = realpathSync(testDirectory('hold-'));
  const ready = join(dir, 'ready'), release = join(dir, 'release');
  return withTool(tool, holdingShim(tool, match), { COUNT: join(dir, 'count'), AT: String(at), READY: ready, RELEASE: release, REAL: realTool(tool) },
    async () => {
      const go = () => writeFileSync(release, '');
      // Released whatever happens: a failed assertion must not leave the call, and the test, waiting for ever.
      try { return await during(() => until(() => existsSync(ready), tool + ' to be reached'), go); } finally { go(); }
    });
}
