import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { address, ArgsError, HttpError, object, OWNER_ID, Phase } from 'hostlet/sdk';
import type { Caller, Card, ExternalPluginContext, FromSchema, Home, Plugin, ReviewRecord, SignField } from 'hostlet/sdk';
import { originalApproval } from './src/approval.ts';
import { ancestor, branchRef, commitOf, oid, within } from './src/git.ts';
import { projectHealth } from './src/health.ts';
import { openLedger, reviewLedger, transaction } from './src/ledger.ts';
import type { Review } from './src/ledger.ts';
import { principlesFor } from './src/principles.ts';
import { repositoryScope, unmoved } from './src/scope.ts';
import { literal, patchId, resolveSubject } from './src/subject.ts';
import { worktreeOps } from './src/worktree-ops.ts';

const requestName = 'review.request';
const text = { type: 'string', minLength: 1 } as const;
const stage = { type: 'string', enum: ['实现', '转述', '需求', '未知'] } as const;
const requestInput = object({
  dir: { ...text, description: '本题引用的工作目录，省略时限本题' },
  branch: { type: 'string', description: '目标分支，如 main' },
  commit: { ...text, maxLength: 2200, description: '提交号、本地 Git 引用、带修订的 PR/MR URL、version:版本或本题 .patch/.diff 资源地址' },
  plan: { ...text, description: '关联的规划编号' },
  reviewer: { ...text, member: true, description: '点名的跨系列复核人' },
  fixes: object({ commit: text, stage, source: text, missed: { type: 'boolean' } }, ['commit', 'stage']),
  supersedes: { ...text, description: '同范围同规划打回或撤销的卡号，或原提请获准但执行明确失败的卡号（同一对象、原参数重提）' },
}, ['commit', 'plan', 'reviewer']);

const fields: SignField[] = [
  { key: 'tests', label: '全量测试结果', options: ['passed', 'failed', 'skipped'], when: 'always', required: true },
  { key: 'reason', label: '打回原因', options: ['过度防御', '改动越界', '漏测试', '需求理解偏', '违反设计约束', '缺陷', '交单不全', '其他'], when: 'reject', required: true },
  { key: 'stage', label: '出问题的环节', options: [...stage.enum], when: 'reject', required: true },
  { key: 'source', label: '原话出处消息编号', when: 'reject' },
  { key: 'highlight', label: '值得肯定的实现', when: 'approve' },
];

type Request = FromSchema<typeof requestInput>;
const reviewKey = (repo: string, branch: string, commit: string) => JSON.stringify([repo, branch, commit]);
const requestOf = ({ dir, branch, commit, plan, reviewer, fixes, supersedes }: Request): Request =>
  ({ dir, branch, commit, plan, reviewer, ...(fixes ? { fixes } : {}), ...(supersedes ? { supersedes } : {}) });

export default function softwareDevPlugin(home: Home, ext: ExternalPluginContext): Plugin {
  let stopWorktrees: (() => Promise<void>) | undefined;
  return {
    name: ext.id,
    stop: () => stopWorktrees?.(),
    start(ctx) {
      const entry = ctx.get('entry'), topics = ctx.get('topics');
      const db = openLedger(home.checkOnly ? undefined : home.path('data', ext.id));
      ctx.effect(() => db.close());
      const ledger = reviewLedger(db);
      const { refs, scoped, subject } = repositoryScope(topics);
      const health = projectHealth(ctx, home, ext, db);
      const cardOf = (id: string) => ctx.when('cards')?.get(id)?.parts.find((part): part is Card & { type: 'card' } => part.type === 'card');
      const status = (row: Review): ReviewRecord['status'] => {
        if (row.revoked) return 'revoked';
        if (row.updates.length) return 'merged';
        if (row.decision) return row.decision.resolution;
        const card = cardOf(row.card);
        if (card?.answer?.approved !== undefined) return card.answer.approved ? 'approved' : 'rejected';
        return card?.state === 'closed' ? 'withdrawn' : 'pending';
      };
      const signed = (row: Review, card: Card) => {
        const answer = card.answer;
        if (row.revoked || !answer?.approved) return false;
        if (answer.via === 'owner') return answer.by === OWNER_ID;
        if (answer.via !== 'quorum' || !card.quorum) return false;
        const models = ctx.when('models');
        if (!models) return false;
        const families = models.familiesOf(models.effectiveModel(row.author, row.turnId));
        const valid = new Set(answer.signs?.filter((vote) => {
          const other = models.familiesOf(models.effectiveModel(vote.by, vote.turnId));
          return vote.approved && vote.by !== row.author && card.quorum!.who.includes(vote.by)
            && !other.some((one) => families.includes(one));
        }).map((vote) => vote.by));
        return valid.size >= card.quorum.need;
      };
      const approved = (row: Review) => {
        const card = cardOf(row.card);
        return card?.outcome?.ok === true && signed(row, card);
      };
      const list = (after?: string, limit = 50, caller?: Caller, id?: string) => {
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new ArgsError('每页条数须在 1 至 100 之间');
        const roots = caller?.member ? refs(caller) : undefined;
        const visible = (dir: string) => !roots || (dir.startsWith('topic:')
          ? dir === 'topic:' + caller?.topicId : roots.some((root) => within(root, dir)));
        const cursor = after && ledger.get(after);
        if (after && (!cursor || !visible(cursor.dir))) throw new ArgsError('分页游标已失效');
        const items: ReviewRecord[] = [];
        const rows = id ? [ledger.get(id)] : ledger.after(cursor || undefined, roots ? { visible, limit: limit + 1 } : undefined);
        for (const row of rows) {
          if (!row || !visible(row.dir)) continue;
          if (items.length === limit) return { items, next: items.at(-1)!.card };
          const card = cardOf(row.card), result = card?.outcome;
          items.push({ ...row, status: status(row),
            ...(result && { outcome: { ok: result.ok, ...(result.unconfirmed && { unconfirmed: true }) } }),
            ...(caller && { valid: approved(row) }),
            signatures: structuredClone(card?.signs ?? row.decision?.answer?.signs ?? []) });
        }
        return { items, next: null };
      };
      ctx.provide('review', { list: (opts) => list(opts?.after, opts?.limit) });
      ctx.on('approval.requested', (event) => {
        if (event.op !== requestName || ledger.get(event.card)) return;
        const args = event.args as Request;
        const source = ctx.when('plans')?.source(args.plan);
        if (!source) throw new ArgsError('找不到提请复核时的规划出处');
        const repo = subject(args.dir, { topicId: event.topicId });
        ledger.put({ ...args, dir: repo.dir, branch: args.branch ?? '', repo: repo.key, card: event.card,
          topicId: event.topicId, author: event.by, turnId: event.turnId, updates: [],
          at: ctx.when('cards')?.get(event.card)?.createdAt ?? Date.now(), source });
      });
      ctx.on('approval.settled', (event) => {
        if (event.op !== requestName) return;
        const row = ledger.get(event.card);
        const { resolution, via, answer, note } = event;
        if (row) ledger.put({ ...row, decision: { resolution, via, answer, note } });
      });
      stopWorktrees = worktreeOps(ctx, { home, ext, scoped }).stop;
      ctx.when('skills', (skills) => skills.registerDir(join(ext.dir, 'skills')));
      ctx.use({
        phase: Phase.SESSION_INIT,
        handle(sessionCtx) {
          const text = principlesFor(topics.pluginEnabled(sessionCtx.topicId, ext.id), sessionCtx.lang);
          if (text) sessionCtx.systemPrompt.append(text);
        },
        get: () => ({
          title: '协作开发主题的 5 条通用工程原则',
          when: '每段会话开头',
          content: principlesFor(true, ctx.runtime.has('i18n') ? ctx.get('i18n').lang() : undefined),
        }),
      });
      /** The requester and the topic or project the review belongs to. */
      const asking = ({ dir }: Request, caller: Caller, inputs?: readonly unknown[]) => {
        if (inputs?.length) throw new ArgsError('复核提请须先给出完整参数');
        if (!caller.member) throw new HttpError(403, '请从成员所在主题提请复核');
        return { member: caller.member, repo: subject(dir, caller) };
      };
      ctx.effect(entry.group('review', '跨系列独立复核、查询结果与撤销签名'));
      ctx.effect(entry.op({
        name: requestName, about: '点名跨系列成员复核提交、链接、版本或补丁，附项目体检摘要。',
        input: requestInput, http: ['POST', '/api/plugins/review/request'], agent: 'approve',
        async resolve(args, caller, inputs) {
          const { repo } = asking(args, caller, inputs);
          const resolve = (value: string) => resolveSubject(value, repo, caller.topicId!, topics);
          const commit = await resolve(args.commit);
          const fixes = args.fixes && { ...args.fixes, commit: await resolve(args.fixes.commit) };
          const git = repo.git && oid.test(commit);
          if (git && args.branch) {
            const target = await branchRef(repo.dir, args.branch).catch(() => { throw new ArgsError('目标分支名无效'); });
            if (fixes && oid.test(fixes.commit) && !await ancestor(repo.dir, fixes.commit, target)) {
              throw new ArgsError('fixes.commit 必须已合入目标分支');
            }
          }
          const normalized = requestOf({ ...args, dir: repo.dir, branch: args.branch ?? '', commit, ...(fixes && { fixes }) });
          await health.prepare(normalized, caller, git);
          unmoved(repo, subject(args.dir, caller));
          return normalized;
        },
        normalize(args, caller, inputs) {
          const { repo, member } = asking(args, caller, inputs), { commit, fixes } = args;
          if (repo.git && [commit, fixes?.commit].some((id) => id && !oid.test(id) && !literal(id))) {
            throw new ArgsError('复核提请须先解析出完整提交号');
          }
          const plans = ctx.when('plans');
          if (!plans || !ctx.when('cards') || !ctx.when('models')) throw new ArgsError('复核需要启用规划、卡片和模型服务');
          if (!plans.source(args.plan)) throw new ArgsError('找不到这条规划');
          const related = ledger.same(repo.key, commit);
          if (related.some((row) => status(row) === 'rejected')) {
            throw new HttpError(409, '该对象已被打回，请修改并换版本提审');
          }
          const normalized = { ...args, dir: repo.dir };
          if (args.supersedes) {
            const prior = ledger.get(args.supersedes);
            if (!prior || prior.repo !== repo.key || prior.plan !== args.plan) throw new ArgsError('supersedes 须指向同范围同规划的卡');
            const state = status(prior);
            const card = cardOf(prior.card);
            const retry = state === 'approved' && card?.state === 'answered' && card.answer?.approved
              && card.outcome?.ok === false && !card.outcome.unconfirmed
              && prior.topicId === caller.topicId && prior.author === member.id
              && isDeepStrictEqual(normalized, { ...requestOf(prior), supersedes: prior.card });
            if (!retry && state !== 'rejected' && state !== 'revoked') {
              throw new ArgsError('supersedes 须指向同范围同规划中打回或撤销的卡，或在原主题按原参数重提本人获准但执行失败的卡');
            }
          }
          if (!caller.approved) {
            const accepted = related.find((row) => row.branch === args.branch && approved(row));
            if (accepted) throw new HttpError(409, `该对象已通过复核（${accepted.card}）`);
            const same = related.filter((row) => row.branch === args.branch);
            const running = same.find((row) => {
              const card = cardOf(row.card);
              return status(row) === 'approved' && card && !card.outcome;
            });
            if (running) throw new HttpError(409, `该对象刚获批准，正在确认（${running.card}），请稍候查看原卡结果`);
            const pending = same.find((row) => status(row) === 'pending'
              && cardOf(row.card)?.state === 'pending' && (cardOf(row.card)?.expiresAt ?? Infinity) > Date.now());
            if (pending) {
              if (pending.author !== member.id || !isDeepStrictEqual(normalized, requestOf(pending))) {
                throw new HttpError(409, `该对象已在等复核（${pending.card}），请在原卡处理`);
              }
            }
          }
          return normalized;
        },
        subjects: () => [],
        signers: ({ reviewer }) => [reviewer],
        sign: { members: 1, onReject: 'reject', ownerInbox: false, fields },
        grant: ({ dir, branch, commit }) => ({
          key: reviewKey(dir!.startsWith('topic:') ? dir! : subject(dir, {}).key, branch ?? '', commit), label: commit, once: true,
        }),
        approval: (args, _asked, caller) => ({
          title: '跨系列复核', target: [args.dir, args.branch, args.commit].filter(Boolean).join(' · '),
          impact: `记录复核决定。关联规划 ${address.item('plans', args.plan)}\n${health.take(args, caller)}`,
        }),
        async run(args, caller) {
          const repo = subject(args.dir, caller);
          const there = !repo.git || !oid.test(args.commit) || await commitOf(repo.dir, args.commit) === args.commit;
          if (args.commit.startsWith('res:') && await patchId(args.commit, caller.topicId!, topics) !== args.commit) {
            throw new HttpError(409, '补丁已变化，请按新内容提审');
          }
          unmoved(repo, subject(args.dir, caller));
          const cards = ctx.when('cards');
          if (!cards) throw new ArgsError('卡片服务不可用，无法核对复核签名');
          const source = originalApproval(cards, caller);
          const row = source && ledger.get(source.id);
          if (!source || !row || row.author !== caller.member?.id || row.topicId !== caller.topicId
              || caller.grant !== reviewKey(row.repo, row.branch, row.commit)
              || !isDeepStrictEqual(args, requestOf(row)) || !signed(row, source.card)) {
            throw new HttpError(409, '复核须由原审批卡执行');
          }
          if (!there) throw new HttpError(409, '候选提交已经不在仓库里，这次复核不生效');
        },
      }));
      ctx.effect(entry.op({
        name: 'review.revoke', about: '签名人或机主撤销有效复核结论。',
        input: object({ card: text, text }, ['card', 'text']),
        http: ['POST', '/api/plugins/review/revoke'], agent: true,
        run({ card, text }, caller) {
          const reason = text.trim();
          if (!reason) throw new ArgsError('请写明撤销理由');
          const row = ledger.get(card);
          if (!row) throw new HttpError(404, '找不到这项复核');
          if (caller.member && subject(row.dir, caller).key !== row.repo) throw new HttpError(403, '目录已变化');
          const by = caller.member?.id ?? OWNER_ID;
          if (by !== OWNER_ID && !cardOf(card)?.answer?.signs?.some((vote) => vote.by === by && vote.approved)) {
            throw new HttpError(403, '只有签名人或机主能撤销');
          }
          if (row.revoked) return row.revoked;
          if (row.updates.length || !approved(row)) {
            throw new HttpError(409, '只有已批准且执行成功、无历史合入回执的结论可撤销');
          }
          const revoked = { by, at: Date.now(), text: reason };
          transaction(db, () => {
            if (by !== OWNER_ID && ledger.hasFix(row)) throw new HttpError(403, '已有后续修复卡引用，只有机主能撤销');
            ledger.put({ ...row, revoked });
          });
          ctx.runtime.emit('review.revoked', { card: row.card, dir: row.dir, commit: row.commit, plan: row.plan, ...revoked });
          return revoked;
        },
      }));
      ctx.effect(entry.op({
        name: 'review.list', about: '按卡号或分页查看复核。valid 表示签名仍有效且执行成功，不代表实际合入。',
        input: object({ card: text, after: text, limit: { type: 'integer', minimum: 1, maximum: 100 } }),
        http: ['GET', '/api/plugins/review/list'], agent: true,
        run({ card, after, limit = 50 }, caller) {
          return list(after, limit, caller, card);
        },
      }));
    },
  };
}
