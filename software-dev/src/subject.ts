import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { ArgsError, HttpError, parseResource } from 'hostlet/sdk';
import type { Services } from 'hostlet/sdk';
import { commitOf, oid, within } from './git.ts';
import type { Repository } from './git.ts';

const resourcePrefix = /^res:/i;
const patchHash = /#sha256=[0-9a-f]{64}$/;
const maxPatch = 4 * 1024 * 1024;
const literal = (value: string) => /^(?:https?:\/\/|version:|v?\d+(?:\.\d+)+)/i.test(value);

// Reserve every spelling of the scheme for the SDK's canonical local resource grammar.
function patchAddress(value: string) {
  const resource = value.replace(patchHash, '');
  const at = parseResource(resource);
  if (!/^res:(topic|ref)\//.test(resource) || !at || at.kind === 'work' || !/\.(diff|patch)$/i.test(at.path)) {
    throw new ArgsError('需要规范的 res: 地址，指向本题可读的 .patch 或 .diff 资源');
  }
  return { resource, at };
}

async function readDigest(root: string, relative: string) {
  const base = await realpath(root), path = join(base, relative);
  if (!within(base, path) || await realpath(path) !== path) throw new ArgsError('补丁路径越界或含链接');
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxPatch) throw new ArgsError('补丁须为 4 MiB 以内的普通文件');
    const digest = createHash('sha256');
    let size = 0;
    for await (const chunk of file.createReadStream({ autoClose: false })) {
      size += chunk.length;
      if (size > maxPatch) throw new ArgsError('补丁超出容量限制');
      digest.update(chunk);
    }
    return digest.digest('hex');
  } finally { await file.close(); }
}

async function patchId(value: string, topicId: string, topics: Services['topics']) {
  const { resource, at } = patchAddress(value);
  const root = at.kind === 'ref' ? topics.refsOf(topicId).find((r) => r.refId === at.refId)?.path
    : at.topicId === topicId && /^(artifacts|attachments|tmp)\//.test(at.path) ? topics.get(topicId)?.dir : undefined;
  if (!root) throw new ArgsError('需要本题可读的 .patch 或 .diff 资源');
  try {
    return resource + '#sha256=' + await readDigest(root, at.path);
  } catch (error) {
    if (error instanceof ArgsError) throw error;
    throw new ArgsError('补丁不存在或无法读取');
  }
}

/** Synchronous validation of the frozen parameters, including during approval replay. */
export function validateSubject(value: string, git: boolean) {
  if (resourcePrefix.test(value)) {
    patchAddress(value);
    if (!patchHash.test(value)) throw new ArgsError('补丁须先核实内容并附上摘要');
  } else if (git && !oid.test(value) && !literal(value)) {
    throw new ArgsError('复核提请须先解析出完整提交号');
  }
}

export async function recheckPatch(value: string, topicId: string, topics: Services['topics']) {
  if (!resourcePrefix.test(value)) return;
  const current = await patchId(value, topicId, topics).catch(() => undefined);
  if (current !== value) throw new HttpError(409, '补丁已变化，请按新内容提审');
}

export async function resolveSubject(input: string, repo: Repository & { git: boolean }, topicId: string, topics: Services['topics']) {
  const value = input.trim();
  if (!value || /[\x00-\x1f]/.test(value)) throw new ArgsError('复核对象须为单行标识');
  if (resourcePrefix.test(value)) {
    const verified = await patchId(value, topicId, topics);
    if (patchHash.test(value) && value !== verified) throw new ArgsError('补丁已变化，请核实关联版本');
    return verified;
  }
  if (/^version:\s*$/i.test(value)) throw new ArgsError('请给出版本号');
  if (literal(value)) return value;
  if (repo.git) {
    const found = await commitOf(repo.dir, value.replace(/^git:/i, ''));
    if (!found) throw new ArgsError(`无法把 ${value} 解析成完整的 Git 提交号`);
    return found;
  }
  if (oid.test(value.toLowerCase())) return value.toLowerCase();
  if (/^(?:git:|[0-9a-f]{7,}$)/i.test(value)) throw new ArgsError('没有本地 Git 仓时请给完整提交号，或用 version: 标明版本');
  return value;
}
