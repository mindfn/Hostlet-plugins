// A repository with a remote, and a host whose members can review its commits, shared by the review tests.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Card, Member } from 'hostlet/sdk';
import { mention, pauseTurnInput, testDirectory, until } from '../../../hostlet/tests/helpers.ts';
import { devHost } from './dev-host.ts';

export function fixtureRepo() {
  const root = realpathSync(testDirectory('review-git-'));
  const dir = join(root, 'review repo');
  const remote = join(root, 'origin.git');
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  mkdirSync(dir);
  git('init', '--initial-branch=main');
  git('config', 'user.name', 'Review fixture');
  git('config', 'user.email', 'review@example.invalid');
  git('config', 'core.logAllRefUpdates', 'true');
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    type: 'commonjs',
    scripts: { typecheck: 'node --check src/main.ts', test: 'node --test src/main.ts' },
  }));
  const kit = join(dir, 'packages/adapter-kit');
  mkdirSync(kit, { recursive: true });
  writeFileSync(join(kit, 'package.json'), '{"name":"@hostlet/adapter-kit"}\n');
  writeFileSync(join(dir, '.gitignore'), 'node_modules/\n');
  mkdirSync(join(dir, 'node_modules/shared'), { recursive: true });
  writeFileSync(join(dir, 'node_modules/shared/marker'), 'shared directory');
  writeFileSync(join(dir, 'node_modules/.marker'), 'shared file');
  writeFileSync(join(dir, 'src/main.ts'), `
const assert = require('node:assert/strict');
const { readFileSync, realpathSync } = require('node:fs');
assert.equal(realpathSync.native('node_modules/@hostlet/adapter-kit'), realpathSync.native('packages/adapter-kit'));
assert.equal(readFileSync('node_modules/shared/marker', 'utf8'), 'shared directory');
assert.equal(readFileSync('node_modules/.marker', 'utf8'), 'shared file');
`.trimStart());
  git('add', 'src/main.ts', 'package.json', '.gitignore', 'packages/adapter-kit');
  const add = (path: string, content: string) => {
    writeFileSync(join(dir, path), content);
    git('add', path);
    git('commit', '-m', path);
    return git('rev-parse', 'HEAD');
  };
  const base = add('base', 'base\n');
  execFileSync('git', ['init', '--bare', '--initial-branch=main', remote], { stdio: 'ignore' });
  git('remote', 'add', 'origin', remote);
  git('push', '-u', 'origin', 'main');
  return { root, dir, remote, base, git, add };
}

export async function fixtureHost(dir: string) {
  const t = await devHost();
  const topic = t.topics.create({ title: '复核', refs: [{ path: dir }] });
  const save = (name: string) => t.members.save({ name, handle: name.toLowerCase(), adapter: 'echo' });
  const [ann, bob, eve] = ['Ann', 'Bob', 'Eve'].map(save) as [Member, Member, Member];
  const family: Record<string, string> = { [ann.id]: 'claude-x', [bob.id]: 'gpt-x', [eve.id]: 'claude-y' };
  const models = t.host.runtime.get('models');
  const memberOf = (turn: string) => t.a2a.live(topic.id).find((row) => row.turnId === turn)?.memberId
    ?? t.a2a.turns(topic.id).find((row) => row.id === turn)?.memberId;
  const familyTag: Record<string, string[]> = { 'claude-x': ['anthropic'], 'claude-y': ['anthropic'], 'gpt-x': ['openai'] };
  t.registerFamilyResolver((model) => familyTag[model]);
  Object.assign(models, {
    memberModel: (id: string) => ({ model: family[id], turnId: 'seen', at: Date.now() }),
    turnModel: (turn: string) => family[memberOf(turn) ?? ''],
  });
  const entry = t.host.runtime.get('entry');
  const cards = t.host.runtime.get('cards');
  const source = t.say(topic.id, '实现这个需求').message;
  const note = (title: string) => entry.invoke('plans.note', { title, topic: topic.id, message: source.id }) as Promise<{ id: string }>;
  const caller = (member: Member) => ({ member, topicId: topic.id, why: '当前候选已交单' });
  const plan = await note('本次交付');
  const resume = pauseTurnInput(t);
  t.say(topic.id, [ann, bob, eve].map((one) => mention(one.handle)).join(' ') + ' 核对提交');
  await until(() => t.a2a.live(topic.id).length === 3, 'the members to have live turns');
  const request = (commit: string, extra: object = {}) => entry.say('review.request',
    { dir, branch: 'main', commit, plan: plan.id, reviewer: '@bob', ...extra }, caller(ann)) as Promise<string>;
  const card = (id: string) => cards.get(id)!.parts[0] as Card;
  const latest = () => cards.pending({ topicId: topic.id }).at(-1)!.id;
  const check = (commit: string, old?: string) => entry.invoke('review.check', { dir, branch: 'main', commit, ...(old ? { old } : {}) }) as Promise<{ ok: boolean; card?: string }>;
  const approve = async (id: string, byOwner = false, approved = true) => {
    await entry.invoke('cards.answer', { id, rev: card(id).rev, approved, text: '独立复核',
      ...(!byOwner ? { values: { tests: 'passed', ...(approved ? { highlight: '范围明确' } : { reason: '缺陷', stage: '实现' }) } } : {}),
    }, byOwner ? {} : caller(bob));
    if (approved) {
      await until(() => !!card(id).outcome, 'the approved request to complete');
      assert.equal(card(id).outcome!.ok, true, card(id).outcome!.text);
    }
  };
  return { ...t, entry, cards, ann, bob, eve, topic, source, note, plan, caller, request, card, latest, approve, check,
    async stop() { resume(); await t.close(); } };
}
