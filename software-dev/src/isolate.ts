// Setting a worktree aside: once its folder has a name nobody knows, nothing reaches it by its path any more, so it can
// be checked and removed without holding the host. Git's registration of it (`<gitdir>/gitdir`, the path of the
// worktree's `.git`) follows: it is written before the folder moves away and after it comes back, so whenever the
// process dies in between, `settle` can tell from the two what is left to do.
import { randomBytes } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { git, gitDirs } from './git.ts';

export interface Aside {
  /** The worktree's own path. */
  path: string;
  /** Where it is meanwhile: a sibling, so on the same file system. */
  aside: string;
  gitdir: string;
}

export const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
export const asideFor = (path: string, gitdir: string): Aside =>
  ({ path, aside: path + '.reclaiming-' + randomBytes(6).toString('hex'), gitdir });

const registration = (gitdir: string) => readFileSync(join(gitdir, 'gitdir'), 'utf8').trimEnd();
/** Point a registration at the folder's other name. Only that name changes, so a relative registration stays relative. */
function register(gitdir: string, path: string) {
  const file = join(gitdir, 'gitdir'), now = registration(gitdir);
  const parent = now.slice(0, -`${basename(dirname(now))}/.git`.length);
  writeFileSync(file + '.new', `${parent}${basename(path)}/.git\n`);
  renameSync(file + '.new', file);
}

/** Move a worktree, now at `from`, aside. */
export function setAside({ aside, gitdir }: Aside, from: string) {
  if (basename(dirname(registration(gitdir))) !== basename(from)) throw new Error('Git 登记的 worktree 路径和目录对不上');
  register(gitdir, aside);
  try { renameSync(from, aside); } catch (error) {
    register(gitdir, from);
    throw error;
  }
}

/** Give it its own name back, never over something that has taken that name meanwhile. */
export function putBack({ path, aside, gitdir }: Aside) {
  if (exists(path)) throw new Error('原路径已被占用');
  renameSync(aside, path);
  register(gitdir, path);
}

/** The folder set aside is still that worktree, with every tracked file there: no removal has got to it. */
export async function whole({ aside, gitdir }: Aside) {
  if (gitDirs(aside)?.gitdir !== gitdir) return false;
  const missing = await git(aside, ['ls-files', '-d', '-z']);
  return missing.status === 0 && !missing.stdout;
}

/** Finish what an interrupted removal left. Throws when the worktree has to stay where it is. */
export async function settle(one: Aside) {
  if (exists(one.aside)) {
    if (!await whole(one)) throw new Error('可能已删除一部分，或读不到它的 Git 目录');
    return putBack(one);
  }
  // Never moved, already back, or gone. A newer worktree at that path has a registration of its own.
  if (gitDirs(one.path)?.gitdir === one.gitdir) register(one.gitdir, one.path);
}
