import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { address, ArgsError, errorText, HttpError, log, object, OWNER_ID, Phase, readJson, writeDocuments } from 'hostlet/sdk';
import type { Caller, Card, ExternalPluginContext, FromSchema, Home, Plugin, ReviewMergedEvent, ReviewRecord, SignField } from 'hostlet/sdk';
import { originalApproval } from './src/approval.ts';
import { ancestor, branchRef, candidates, commitOf, main, oid, originMain, publishedAt, refAt, refLocked, refLogSize, sawUpdate, within } from './src/git.ts';
import type { Repository } from './src/git.ts';
import { principlesFor } from './src/principles.ts';
import { locate, repositoryScope, unmoved } from './src/scope.ts';
import { worktreeOps } from './src/worktree-ops.ts';

const requestName = 'review.request';
const text = { type: 'string', minLength: 1 } as const;
const stage = { type: 'string', enum: ['实现', '转述', '需求', '未知'] } as const;
const requestInput = object({
  dir: { ...text, description: '主题引用范围内的仓库目录' },
  branch: { ...text, description: '目标分支，如 main' },
  commit: { ...text, description: '候选提交 SHA 或可解析为提交的 Git 引用' },
  plan: { ...text, description: '关联的规划编号' },
  reviewer: { ...text, member: true, description: '点名的跨系列复核人' },
  fixes: object({ commit: text, stage, source: text, missed: { type: 'boolean' } }, ['commit', 'stage']),
  supersedes: { ...text, description: '同仓库同规划打回或撤销的卡号，或原提请获准但执行明确失败的卡号（同一提交、原参数重提）' },
}, ['dir', 'branch', 'commit', 'plan', 'reviewer']);
const updateFields = { dir: text, old: text, new: text };
const updateInput = object(updateFields, ['dir', 'old', 'new']);

const fields: SignField[] = [
  { key: 'tests', label: '全量测试结果', options: ['passed', 'failed', 'skipped'], when: 'always', required: true },
  { key: 'reason', label: '打回原因', options: ['过度防御', '改动越界', '漏测试', '需求理解偏', '违反设计约束', '缺陷', '交单不全', '其他'], when: 'reject', required: true },
  { key: 'stage', label: '出问题的环节', options: [...stage.enum], when: 'reject', required: true },
  { key: 'source', label: '原话出处消息编号', when: 'reject' },
  { key: 'highlight', label: '值得肯定的实现', when: 'approve' },
];

type Request = FromSchema<typeof requestInput>;
type Update = FromSchema<typeof updateInput> & { repo: string; card: string };
type Review = Omit<ReviewRecord, 'status' | 'signatures' | 'updates'>;
interface Intent extends Update {
  id: string;
  hash: string;
  by: string;
  turnId: string;
  expiresAt: number;
}
interface Prepared extends Update {
  transaction: string;
  at: number;
  offset: number;
  intent?: string;
}
interface Receipt extends ReviewMergedEvent {
  repo: string;
  transaction: string;
}
interface Ledger {
  reviews: Review[];
  intents: Intent[];
  prepared: Prepared[];
  updates: Receipt[];
}

const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');
const actionOf = (id: string) => 'hostlet-review:' + id;
const finiteIntent = 10 * 60_000;
const transactionWindow = 60_000;
const transactionId = /^[1-9][0-9]{0,9}$/;
const sameUpdate = (a: Update, b: Omit<Update, 'card'>) => a.repo === b.repo && a.old === b.old && a.new === b.new;
const reviewKey = (repo: string, branch: string, commit: string) => JSON.stringify([repo, branch, commit]);
const requestOf = ({ dir, branch, commit, plan, reviewer, fixes, supersedes }: Request): Request =>
  ({ dir, branch, commit, plan, reviewer, ...(fixes ? { fixes } : {}), ...(supersedes ? { supersedes } : {}) });
const commitAt = async (dir: string, ref: string) => {
  const found = await commitOf(dir, ref);
  if (!found) throw new ArgsError(`无法把 ${ref} 解析成完整的 Git 提交号`);
  return found;
};

export default function softwareDevPlugin(home: Home, ext: ExternalPluginContext): Plugin {
  let stopWorktrees: (() => Promise<void>) | undefined;
  return {
    name: ext.id,
    stop: () => stopWorktrees?.(),
    start(ctx) {
      const entry = ctx.get('entry'), topics = ctx.get('topics');
      const a2a = ctx.get('a2a');
      const file = home.path('data', ext.id, 'reviews.json');
      const empty: Ledger = { reviews: [], intents: [], prepared: [], updates: [] };
      let ledger = home.checkOnly ? empty : readJson(file, empty);
      const save = (next: Ledger) => {
        writeDocuments(home, [{ path: file, value: next }]);
        ledger = next;
      };
      const cardOf = (id: string) => ctx.when('cards')?.get(id)?.parts.find((part): part is Card & { type: 'card' } => part.type === 'card');
      const { refs, scoped } = repositoryScope(topics);
      const roundOf = ({ member, topicId }: Caller) => topicId && member
        ? a2a.live(topicId).find((turn) => turn.memberId === member.id)?.turnId : undefined;
      const status = (row: Review): ReviewRecord['status'] => {
        if (row.revoked) return 'revoked';
        if (ledger.updates.some((update) => update.card === row.card)) return 'merged';
        if (row.decision) return row.decision.resolution;
        const card = cardOf(row.card);
        if (card?.answer?.approved !== undefined) return card.answer.approved ? 'approved' : 'rejected';
        return card?.state === 'closed' ? 'withdrawn' : 'pending';
      };
      const list = (after?: string, limit = 50, roots?: string[]) => {
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new ArgsError('每页条数须在 1 至 100 之间');
        const rows = ledger.reviews.filter((row) => !roots || roots.some((root) => within(root, row.dir)))
          .sort((left, right) => left.at - right.at || left.card.localeCompare(right.card));
        const start = after === undefined ? 0 : rows.findIndex((row) => row.card === after) + 1;
        if (after !== undefined && !start) throw new ArgsError('分页游标已失效');
        const page = rows.slice(start, start + limit);
        const items: ReviewRecord[] = page.map((row) => {
          const card = cardOf(row.card);
          const result = card?.outcome;
          return { ...row, status: status(row),
            ...(result && { outcome: { ok: result.ok, ...(result.unconfirmed && { unconfirmed: true }) } }),
            signatures: card?.signs ?? row.decision?.answer?.signs ?? [],
            updates: ledger.updates.filter((one) => one.card === row.card) };
        });
        return { items: structuredClone(items), next: start + page.length < rows.length ? page.at(-1)!.card : null };
      };
      ctx.provide('review', { list: (opts) => list(opts?.after, opts?.limit) });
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
      const byCommit = (repo: Repository, branch: string, commit: string) => ledger.reviews.findLast((row) =>
        row.repo === repo.key && row.branch === branch && row.commit === commit && approved(row));
      // An update of main is judged in two steps. What only Git can tell about its two commits is awaited first, and
      // holds for good. Whatever can change meanwhile (refs, signatures, the ledger, the caller) is read after that, in
      // one synchronous stretch up to the decision. origin/main is such a ref: it counts only if still the tip asked.
      const stillPublished = (repo: Repository, tip: string | undefined) => tip !== undefined && refAt(repo.key, originMain) === tip;
      const reviewOf = (repo: Repository, commits: string[]) => {
        for (const commit of commits) {
          const row = byCommit(repo, 'main', commit);
          if (row) return row;
        }
      };
      const allowed = (row: Review) => {
        const card = cardOf(row.card);
        return { ok: true as const, kind: 'review' as const, card: row.card, commit: row.commit, plan: row.plan,
          via: card?.answer?.via, approvedBy: card?.answer?.by, signs: card?.signs ?? [] };
      };
      const denied = { ok: false as const, reason: '没有有效的复核签名，或这次分支更新超出了复核的提交' };
      const finish = (prepared: Prepared) => {
        const intent = ledger.intents.find((one) => one.id === prepared.intent);
        const row = ledger.reviews.find((one) => one.card === prepared.card)!;
        const { offset: _offset, ...update } = prepared;
        const receipt: Receipt = {
          ...update, at: Date.now(), plan: row.plan, commit: row.commit,
          ...(intent ? { by: intent.by, turnId: intent.turnId } : {}),
        };
        save({ ...ledger, prepared: ledger.prepared.filter((one) => one !== prepared),
          intents: ledger.intents.filter((one) => one !== intent), updates: [...ledger.updates, receipt] });
        ctx.runtime.emit('review.merged', receipt);
        return receipt;
      };
      const observed = (prepared: Prepared) => sawUpdate(prepared.repo, prepared.old, prepared.new, prepared.offset,
        prepared.intent ? actionOf(prepared.intent) : undefined);
      const recover = () => {
        const now = Date.now();
        for (const item of ledger.prepared) {
          try { if (observed(item)) finish(item); }
          catch (error) { log(ext.id, 'could not verify a prepared Git update', error); }
        }
        const prepared = ledger.prepared.filter((one) => {
          if (now < one.at + transactionWindow) return true;
          try { return refLocked(one.repo); } catch { return false; }
        });
        const reserved = new Set(prepared.map((one) => one.intent));
        const intents = ledger.intents.filter((one) => now < one.expiresAt || reserved.has(one.id));
        if (prepared.length !== ledger.prepared.length || intents.length !== ledger.intents.length) save({ ...ledger, prepared, intents });
      };
      if (!home.checkOnly) {
        ctx.onReady(recover);
      }

      ctx.on('approval.requested', (event) => {
        if (event.op !== requestName || ledger.reviews.some((row) => row.card === event.card)) return;
        const args = event.args as Request;
        const source = ctx.when('plans')?.source(args.plan);
        if (!source) throw new ArgsError('找不到提请复核时的规划出处');
        const repo = locate(args.dir);
        save({ ...ledger, reviews: [...ledger.reviews, {
          ...args, repo: repo.key, card: event.card, topicId: event.topicId, author: event.by, turnId: event.turnId,
          at: ctx.when('cards')?.get(event.card)?.createdAt ?? Date.now(), source,
        }] });
      });
      ctx.on('approval.settled', (event) => {
        if (event.op !== requestName) return;
        const { resolution, via, answer, note } = event;
        save({ ...ledger, reviews: ledger.reviews.map((row) => row.card === event.card
          ? { ...row, decision: { resolution, via, answer, note } } : row) });
      });
      stopWorktrees = worktreeOps(ctx, { home, ext, scoped,
        mergedReceipt: (repo, old, next) => ledger.updates.findLast((one) => one.repo === repo && one.old === old && one.new === next) }).stop;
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
      /** Who asks for a review, and in which repository. */
      const asking = ({ dir }: Request, caller: Caller, inputs?: readonly unknown[]) => {
        if (inputs?.length) throw new ArgsError('复核提请须先给出完整参数');
        if (!caller.member) throw new HttpError(403, '请从成员所在主题提请复核');
        return { member: caller.member, repo: scoped(dir, caller) };
      };
      ctx.effect(entry.group('review', '记录代码复核、查询签名和确认本地 Git 合入'));
      ctx.effect(entry.op({
        name: requestName, about: '请一位跨系列成员复核候选提交。通过后可用于本地 Git 合入。',
        input: requestInput, http: ['POST', '/api/plugins/review/request'], agent: 'approve',
        // What only Git can tell is asked once, when a member asks for the review. From then on the request names its
        // commits in full, and everything that judges it again reads files and the ledger only.
        async resolve(args, caller, inputs) {
          const { repo } = asking(args, caller, inputs);
          const target = await branchRef(repo.dir, args.branch);
          const commit = await commitAt(repo.dir, args.commit);
          const fixes = args.fixes && { ...args.fixes, commit: await commitAt(repo.dir, args.fixes.commit) };
          if (fixes && !await ancestor(repo.dir, fixes.commit, target)) throw new ArgsError('fixes.commit 必须已合入目标分支');
          unmoved(repo, scoped(args.dir, caller));
          return { ...args, dir: repo.dir, commit, ...(fixes ? { fixes } : {}) };
        },
        normalize(args, caller, inputs) {
          const { repo, member } = asking(args, caller, inputs), { commit, fixes } = args;
          if (!oid.test(commit) || (fixes && !oid.test(fixes.commit))) throw new ArgsError('复核提请须先解析出完整提交号');
          const plans = ctx.when('plans');
          if (!plans || !ctx.when('cards') || !ctx.when('models')) throw new ArgsError('复核需要启用规划、卡片和模型服务');
          if (!plans.source(args.plan)) throw new ArgsError('找不到这条规划');
          const related = ledger.reviews.filter((row) => row.repo === repo.key);
          if (related.some((row) => row.commit === commit && status(row) === 'rejected')) {
            throw new HttpError(409, '这份提交已被打回，请修改并用新的提交提审');
          }
          const normalized = { ...args, dir: repo.dir };
          if (args.supersedes) {
            const prior = related.find((row) => row.card === args.supersedes && row.plan === args.plan);
            const state = prior && status(prior);
            const card = prior && cardOf(prior.card);
            const retry = prior && state === 'approved' && card?.state === 'answered' && card.answer?.approved
              && card.outcome?.ok === false && !card.outcome.unconfirmed
              && prior.topicId === caller.topicId && prior.author === member.id
              && isDeepStrictEqual(normalized, { ...requestOf(prior), supersedes: prior.card });
            if (!retry && state !== 'rejected' && state !== 'revoked') {
              throw new ArgsError('supersedes 须指向同仓库同规划中打回或撤销的卡，或在原主题按原参数重提本人获准但执行失败的卡');
            }
          }
          if (!caller.approved) {
            const accepted = byCommit(repo, args.branch, commit);
            if (accepted) throw new HttpError(409, `这份提交已通过复核（${accepted.card}）`);
            const same = related.filter((row) => row.commit === commit && row.branch === args.branch);
            // Approved, while its run still asks Git. The host always reports how that ended, so this passes by itself.
            const running = same.find((row) => {
              const card = cardOf(row.card);
              return status(row) === 'approved' && card && !card.outcome;
            });
            if (running) throw new HttpError(409, `这份提交刚获批准，正在确认（${running.card}），请稍候查看原卡结果`);
            const pending = same.find((row) => status(row) === 'pending'
              && cardOf(row.card)?.state === 'pending' && (cardOf(row.card)?.expiresAt ?? Infinity) > Date.now());
            if (pending) {
              if (pending.author !== member.id || !isDeepStrictEqual(normalized, requestOf(pending))) {
                throw new HttpError(409, `这份提交已在等复核（${pending.card}），请在原卡处理`);
              }
            }
          }
          return normalized;
        },
        subjects: () => [],
        signers: ({ reviewer }) => [reviewer],
        sign: { members: 1, onReject: 'reject', ownerInbox: false, fields },
        grant: ({ dir, branch, commit }) => ({ key: reviewKey(locate(dir).key, branch, commit), label: commit, once: true }),
        approval: ({ dir, branch, commit, plan }) => ({
          title: '复核候选提交', target: `${dir} → ${branch} · ${commit}`,
          impact: `通过后允许合入该提交。关联规划 ${address.item('plans', plan)}`,
        }),
        async run(args, caller) {
          const there = await commitOf(args.dir, args.commit) === args.commit;
          const cards = ctx.when('cards');
          if (!cards) throw new ArgsError('卡片服务不可用，无法核对复核签名');
          const source = originalApproval(cards, caller);
          const row = source && ledger.reviews.find((one) => one.card === source.id);
          if (!source || !row || row.author !== caller.member?.id || row.topicId !== caller.topicId
              || caller.grant !== reviewKey(row.repo, row.branch, row.commit)
              || !isDeepStrictEqual(args, requestOf(row)) || !signed(row, source.card)) {
            throw new HttpError(409, '复核须由原审批卡执行');
          }
          if (!there) throw new HttpError(409, '候选提交已经不在仓库里，这次复核不生效');
        },
      }));
      ctx.effect(entry.op({
        name: 'review.check', about: '查验提交的复核结论。传 old 时查验主干从 old 到 commit 的完整更新。',
        input: object({ dir: text, branch: text, commit: text, old: text }, ['dir', 'branch', 'commit']),
        http: ['GET', '/api/plugins/review/check'], agent: true,
        async run({ dir, branch, commit, old }, caller) {
          const repo = scoped(dir, caller);
          if (!oid.test(commit)) throw new ArgsError('查验须传完整提交号');
          if (old !== undefined && (branch !== 'main' || !oid.test(old))) throw new ArgsError('分支更新查验须传 main 和完整的旧提交号');
          let row: Review | undefined;
          if (old === undefined) row = byCommit(repo, branch, commit);
          else {
            const [tip, commits] = await Promise.all([publishedAt(repo, commit), candidates(repo.dir, old, commit)]);
            unmoved(repo, scoped(dir, caller));
            if (stillPublished(repo, tip)) return { ok: true, kind: 'remote' };
            row = reviewOf(repo, commits);
          }
          return row ? allowed(row) : denied;
        },
      }));
      ctx.effect(entry.op({
        name: 'review.intent', about: '在当前成员回合登记一次已复核的主干更新，返回供本次 Git 合入使用的凭据。',
        input: updateInput, http: ['POST', '/api/plugins/review/intent'], agent: true,
        async run(input, caller) {
          const turnId = roundOf(caller);
          if (!turnId || !caller.member) throw new HttpError(403, '请在发起合入的成员回合登记');
          const repo = scoped(input.dir, caller);
          const commits = await candidates(repo.dir, input.old, input.new);
          // From here to the ledger nothing else on the host runs.
          unmoved(repo, scoped(input.dir, caller));
          if (roundOf(caller) !== turnId) throw new HttpError(409, '发起合入的回合已结束，请重新登记');
          recover();
          if (refAt(repo.key, main) !== input.old) throw new HttpError(409, '主干已变化，请重做合入验证');
          const row = reviewOf(repo, commits);
          if (!row) throw new HttpError(409, denied.reason);
          if (row.author === caller.member.id) throw new HttpError(403, '请由独立复核成员发起合入');
          const id = randomBytes(12).toString('hex');
          const token = id + '.' + randomBytes(24).toString('hex');
          const expiresAt = Date.now() + finiteIntent;
          const intent: Intent = { ...input, dir: repo.dir, repo: repo.key, card: row.card, id, hash: tokenHash(token),
            by: caller.member.id, turnId, expiresAt };
          save({ ...ledger, intents: [...ledger.intents, intent] });
          return { id, token, expiresAt, card: row.card };
        },
      }));
      ctx.effect(entry.op({
        name: 'review.updated', about: '本地 Git 钩子登记主干引用事务并确认实际更新。',
        input: object({ ...updateFields, phase: { type: 'string', enum: ['prepared', 'committed', 'aborted'] },
          transaction: text, token: text }, ['dir', 'old', 'new', 'phase', 'transaction']),
        http: ['POST', '/api/plugins/review/updated'],
        async run({ dir, old, new: next, phase, transaction, token }) {
          if (!transactionId.test(transaction) || !oid.test(old) || !oid.test(next)) throw new ArgsError('Git 引用事务参数无效');
          const repo = locate(dir);
          const update = { dir: repo.dir, repo: repo.key, old, new: next };
          // Hook processes can have different parents across phases on Windows.
          const existing = ledger.prepared.find((one) => sameUpdate(one, update));
          if (phase === 'aborted') {
            if (existing && !refLocked(repo.key) && !observed(existing)) {
              save({ ...ledger, prepared: ledger.prepared.filter((one) => one !== existing) });
            }
            return { ok: true };
          }
          if (phase === 'committed') {
            if (!existing) return { ok: true, receipt: ledger.updates.findLast((one) => sameUpdate(one, update)) };
            if (!observed(existing)) throw new HttpError(409, 'Git 引用日志尚未确认本次更新');
            return { ok: true, receipt: finish(existing) };
          }
          const [tip, commits] = await Promise.all([token ? undefined : publishedAt(repo, next), candidates(repo.dir, old, next)]);
          // From here to the ledger nothing else on the host runs.
          unmoved(repo, locate(dir));
          recover();
          if (stillPublished(repo, tip)) return { ok: true, kind: 'remote' };
          // Git holds this lock from before it asks until the transaction ends. A transaction that gave up waiting has
          // already reported `aborted`: recording it now would keep the next one out.
          if (!refLocked(repo.key)) throw new HttpError(409, '这次 Git 引用事务已经结束');
          if (refAt(repo.key, main) !== old) throw new HttpError(409, '主干已变化，请重做合入验证');
          const row = reviewOf(repo, commits);
          if (!row) throw new HttpError(409, denied.reason);
          const intent = token ? ledger.intents.find((one) => one.hash === tokenHash(token)) : undefined;
          if (token && (!intent || Date.now() >= intent.expiresAt || !sameUpdate(intent, update) || intent.card !== row.card)) {
            throw new HttpError(409, '合入凭据过期、已使用或与这次更新不符');
          }
          const prepared = ledger.prepared.find((one) => one.repo === repo.key);
          if (prepared) {
            if (prepared.transaction === transaction && sameUpdate(prepared, update) && prepared.intent === intent?.id) return allowed(row);
            throw new HttpError(409, '这份仓库的主干更新正在确认，请稍后重试');
          }
          const offset = refLogSize(repo.key);
          if (offset === undefined) throw new HttpError(409, '主干须开启 Git 引用日志');
          save({ ...ledger, prepared: [...ledger.prepared, { ...update, transaction, offset, card: row.card, at: Date.now(),
            ...(intent ? { intent: intent.id } : {}) }] });
          return allowed(row);
        },
      }));
      ctx.effect(entry.op({
        name: 'review.merged', about: '取回本次主干更新的合入回执。成员可取回自己先前登记的合入。',
        input: object({ ...updateFields, intent: text }, ['dir', 'old', 'new']),
        http: ['POST', '/api/plugins/review/merged'], agent: true,
        run({ dir, old, new: next, intent }, caller) {
          const repo = scoped(dir, caller);
          recover();
          const receipt = ledger.updates.findLast((one) => sameUpdate(one, { dir: repo.dir, repo: repo.key, old, new: next })
            && (intent === undefined || intent === one.intent));
          if (!receipt) throw new HttpError(404, '找不到这次 Git 更新');
          if (caller.member && receipt.by !== caller.member.id) throw new HttpError(403, '这次更新未以该成员的合入凭据登记');
          return receipt;
        },
      }));
      ctx.effect(entry.op({
        name: 'review.revoke', about: '签名人或机主撤销尚未合入的复核结论。',
        input: object({ card: text, text }, ['card', 'text']),
        http: ['POST', '/api/plugins/review/revoke'], agent: true,
        run({ card, text }, caller) {
          const reason = text.trim();
          if (!reason) throw new ArgsError('请写明撤销理由');
          recover();
          const row = ledger.reviews.find((one) => one.card === card);
          if (!row) throw new HttpError(404, '找不到这项复核');
          scoped(row.dir, caller);
          const by = caller.member?.id ?? OWNER_ID;
          if (by !== OWNER_ID && !cardOf(card)?.answer?.signs?.some((vote) => vote.by === by && vote.approved)) {
            throw new HttpError(403, '只有签名人或机主能撤销');
          }
          if (row.revoked) return row.revoked;
          if (status(row) === 'merged' || ledger.prepared.some((one) => one.card === card) || !approved(row)) {
            throw new HttpError(409, '只有已批准且尚未进入合入的结论可撤销');
          }
          const revoked = { by, at: Date.now(), text: reason };
          save({ ...ledger, reviews: ledger.reviews.map((one) => one === row ? { ...one, revoked } : one) });
          ctx.runtime.emit('review.revoked', { card: row.card, dir: row.dir, commit: row.commit, plan: row.plan, ...revoked });
          return revoked;
        },
      }));
      ctx.effect(entry.op({
        name: 'review.list', about: '按提请顺序查看复核决定、执行结果、签名和合入回执。approved 仅表示获准，合入资格用 review.check 查验。',
        input: object({ after: text, limit: { type: 'integer', minimum: 1, maximum: 100 } }),
        http: ['GET', '/api/plugins/review/list'], agent: true,
        run({ after, limit = 50 }, caller) {
          return list(after, limit, caller.member ? refs(caller) : undefined);
        },
      }));
    },
  };
}
