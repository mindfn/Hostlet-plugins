// Setting a worktree aside: once its folder has a name nobody knows, nothing reaches it by its path any more, so it can
// be checked and removed without holding the host. The registration Git keeps (`<gitdir>/gitdir`, the path of the
// worktree's `.git`) is written before the folder moves away and after it comes back. Whenever the process dies in
// between, the registration names the set-aside path: that is the only record there is, and all `settle` needs.
import { randomBytes } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { git, gitDirs } from './git.ts';

const suffix = /\.reclaiming-[0-9a-f]{12}$/;

/** The path a set-aside worktree came from; any other path is its own home. */
export const homeOf = (path: string) => path.replace(suffix, '');
export const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/** Point a registration at the folder's other name. Only that name changes, so a relative registration stays relative. */
function register(gitdir: string, from: string, to: string) {
  const file = join(gitdir, 'gitdir');
  const now = readFileSync(file, 'utf8').trimEnd();
  const end = `/${basename(from)}/.git`;
  if (!now.endsWith(end)) throw new Error('Git 登记的 worktree 路径和目录对不上');
  writeFileSync(file + '.new', `${now.slice(0, -end.length)}/${basename(to)}/.git\n`);
  renameSync(file + '.new', file);
}

/** Give the worktree a sibling name nobody knows, and return it. */
export function setAside(path: string, gitdir: string): string {
  const aside = homeOf(path) + '.reclaiming-' + randomBytes(6).toString('hex');
  register(gitdir, path, aside);
  try { renameSync(path, aside); } catch (error) {
    register(gitdir, aside, path);
    throw error;
  }
  return aside;
}

/** Give it its own name back, never over something that has taken that name meanwhile. */
export function putBack(aside: string, gitdir: string) {
  const home = homeOf(aside);
  if (exists(home)) throw new Error('原路径已被占用');
  renameSync(aside, home);
  register(gitdir, aside, home);
}

/** This folder is the registered worktree with every tracked file still there: no removal has got to it. */
export async function whole(path: string, gitdir: string) {
  if (gitDirs(path)?.gitdir !== gitdir) return false;
  const missing = await git(path, ['ls-files', '-d', '-z']);
  return missing.status === 0 && !missing.stdout;
}

/** The set-aside worktrees a repository has registered. */
export function setAsideIn(key: string): { path: string; gitdir: string }[] {
  const admin = join(key, 'worktrees');
  if (!statSync(admin, { throwIfNoEntry: false })?.isDirectory()) return [];
  return readdirSync(admin).flatMap((name) => {
    const gitdir = join(admin, name), file = join(gitdir, 'gitdir');
    if (!statSync(file, { throwIfNoEntry: false })?.isFile()) return [];
    const path = dirname(resolve(gitdir, readFileSync(file, 'utf8').trimEnd()));
    return suffix.test(path) ? [{ path, gitdir }] : [];
  });
}

/** After a restart, give back what an interrupted removal had set aside. Throws when it has to stay where it is. */
export async function settle(aside: string, gitdir: string) {
  if (exists(aside)) {
    if (!await whole(aside, gitdir)) throw new Error('可能已删除一部分');
    return putBack(aside, gitdir);
  }
  // The folder kept or already has its own name. A newer worktree there has a registration of its own.
  const home = homeOf(aside);
  if (gitDirs(home)?.gitdir === gitdir) register(gitdir, aside, home);
}
