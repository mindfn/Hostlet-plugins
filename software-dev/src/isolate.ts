// Setting a worktree aside: once its folder has a name nobody knows, nothing reaches it by its path any more, so it can
// be checked and removed without holding the host. Git's registration of it (`<gitdir>/gitdir`, the path of the
// worktree's `.git`) follows: it is written before the folder moves away and after it comes back, so whatever stops in
// between, `settle` can tell from the two what is left to do. Neither is touched unless both are where they should be.
import { randomBytes } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { git, gitDirs, pointerOf } from './git.ts';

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
/** The folder Git has a worktree registered at, whether or not it is there. Throws when the registration cannot be read. */
export function registeredAt(gitdir: string) {
  const at = dirname(resolve(gitdir, registration(gitdir)));
  // Git may name the folder above it through a link.
  try { return join(realpathSync.native(dirname(at)), basename(at)); } catch { return at; }
}
const expectAt = (gitdir: string, path: string) => {
  const at = registeredAt(gitdir);
  if (at !== path) throw new Error('Git 登记指向 ' + at);
};
/** Point the registration from one name of the folder to the other. Only that name changes, so a relative one stays relative. */
function register(gitdir: string, from: string, to: string) {
  expectAt(gitdir, from);
  const file = join(gitdir, 'gitdir');
  writeFileSync(file + '.new', `${registration(gitdir).slice(0, -`${basename(from)}/.git`.length)}${basename(to)}/.git\n`);
  renameSync(file + '.new', file);
}

/** Move a worktree aside. When it throws, `settle` puts right what was done of it. */
export function setAside({ path, aside, gitdir }: Aside) {
  register(gitdir, path, aside);
  renameSync(path, aside);
}

/** Every tracked file is there: no removal has got to it. */
async function whole(folder: string) {
  const missing = await git(folder, ['ls-files', '-d', '-z']);
  return missing.status === 0 && !missing.stdout;
}

/**
 * End a removal that stopped, wherever it stopped: `home` when the worktree is where Git has it registered again,
 * `removed` when neither it nor its registration is left. Throws when it is not certain to be either: something else
 * has its name, part of it may be gone, or folder and registration do not belong together. `intact` says nothing has
 * begun to delete it.
 */
export async function settle(one: Aside, intact = false): Promise<'home' | 'removed'> {
  const { path, aside, gitdir } = one;
  if (!exists(gitdir)) {
    if (exists(aside) || pointerOf(path) === gitdir) throw new Error('Git 登记已不在，目录还留着');
    return 'removed';
  }
  if (exists(aside)) {
    if (gitDirs(aside)?.gitdir !== gitdir || !(intact || await whole(aside))) throw new Error('可能已删除一部分，或读不到它的 Git 目录');
    if (exists(path)) throw new Error('原路径已被占用');
    expectAt(gitdir, aside);
    renameSync(aside, path);
  }
  // The folder is back, or never left: what may be missing is its registration.
  const at = registeredAt(gitdir);
  if (at === aside && gitDirs(path)?.gitdir === gitdir) {
    try { register(gitdir, aside, path); } catch (error) { throw new Error('目录已在原处，Git 登记没能改回：' + (error as Error).message); }
  // Registered where it is, be it where someone has moved it with Git since: nothing of the removal is left.
  } else if (gitDirs(at)?.gitdir !== gitdir) throw new Error(`目录已不在，Git 登记还在，指向 ${at}`);
  return 'home';
}
