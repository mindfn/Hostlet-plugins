import { createHash } from 'node:crypto';
import { join } from 'node:path';
import {
  ArgsError, describeCondition, evaluateCondition, HttpError, object, OWNER_ID, queryScope, readJson, writeJson,
} from 'hostlet/sdk';
import type { Caller, ExternalPluginContext, Home, Member, Plugin, QuotaWindow } from 'hostlet/sdk';
import { candidates, quotaFull } from './src/candidates.ts';
import type { CandidateDeps } from './src/candidates.ts';
import { bundleDigest, readBundle } from './src/policy.ts';
import type { Action, Bundle, Filter, Grant, Policy, Work } from './src/policy.ts';

const text = { type: 'string' } as const;
const workFields = {
  memberId: { ...text, member: true }, topicId: text, replyId: text, turnId: text, planId: text,
  review: { type: 'boolean' }, authorId: text,
} as const;
const filterFields = { sameAdapter: { type: 'boolean' }, preferMemberIds: { type: 'array', items: text }, excludeFamilies: { type: 'array', items: text } } as const;

interface Stored { bundle: Bundle; approved: { by: string; at: number; digest: string } }
type Run = {
  at: number; kind: string; memberId: string; topicId?: string; replyId?: string; policyId?: string;
  action?: string; target?: string; candidates?: string[]; dryRun?: boolean; outcome: string;
};
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

/** Member relay: owner-approved credential rotation and handoff after failures, automatic only on a used-up quota pool (RFC 成员续借).
 *  Actions are individually callable operations; enabled policies merely call the same code paths. */
export default function memberRelayPlugin(home: Home, ext: ExternalPluginContext): Plugin {
  return {
    name: ext.id,
    group: '扩展',
    start(ctx) {
      const entry = ctx.get('entry');
      const members = ctx.get('members');
      const topics = ctx.get('topics');
      const instances = ctx.get('instances');
      const messages = ctx.get('messages');
      const a2a = ctx.get('a2a');
      const health = () => {
        const service = ctx.when('memberHealth');
        if (!service) throw new HttpError(409, '请先启用成员健康服务');
        return service;
      };
      const notices = ctx.get('notices');
      const push = ctx.get('push');
      const models = () => ctx.when('models');
      const api = `/api/plugins/${ext.id}`;
      const dir = home.path('data', ext.id);
      const storedFile = join(dir, 'policies.json');
      const attemptsFile = join(dir, 'attempts.json');
      const switchesFile = join(dir, 'switches.json');
      const runsFile = join(dir, 'runs.json');

      let stopped = false;
      ctx.effect(() => { stopped = true; });

      let stored = home.checkOnly ? undefined : readJson<Stored | undefined>(storedFile, undefined);
      const attempts = home.checkOnly ? new Map<string, { turnId: string; count: number; limit?: string }>() : new Map(Object.entries(readJson<Record<string, { turnId: string; count: number; limit?: string }>>(attemptsFile, {})));
      const switches = home.checkOnly ? new Map<string, number>() : new Map(Object.entries(readJson<Record<string, number>>(switchesFile, {})));
      const saveAttempts = () => { if (!home.checkOnly) writeJson(attemptsFile, Object.fromEntries(attempts)); };
      const saveSwitches = () => { if (!home.checkOnly) writeJson(switchesFile, Object.fromEntries(switches)); };
      const runs: Run[] = home.checkOnly ? [] : readJson<Run[]>(runsFile, []);
      const record = (run: Run) => {
        runs.push(run);
        while (runs.length > 100) runs.shift();
        if (!home.checkOnly) writeJson(runsFile, runs);
      };

      // The approved bundle is authoritative only while its digest still matches: any edit fails closed.
      const active = (): Stored | undefined =>
        stored && stored.approved.by === OWNER_ID && stored.approved.digest === bundleDigest(stored.bundle) ? stored : undefined;
      const grantsFor = (memberId: string): Grant[] => (active()?.bundle.grants ?? []).filter((grant) => grant.memberId === memberId);
      const deps = (): CandidateDeps => ({
        entry, members, instances, a2a, messages, memberHealth: health(), models: models(),
        grants: grantsFor,
      });

      ctx.when('skills', (skills) => skills.registerDir(join(ext.dir, 'skills')));
      ctx.effect(entry.group('relay', '成员续借：换凭证、转交与重试'));

      const liveTopic = (topicId: string) => {
        const found = topics.get(topicId);
        if (!found || found.deletedAt !== null) throw new HttpError(404, '找不到这个主题');
        if (found.archivedAt !== null) throw new HttpError(409, '主题已归档');
        return found;
      };
      const readWork = (raw: Record<string, unknown>): Work => ({
        memberId: raw.memberId as string, topicId: raw.topicId as string,
        ...(raw.replyId ? { replyId: raw.replyId as string } : {}),
        ...(raw.turnId ? { turnId: raw.turnId as string } : {}),
        ...(raw.planId ? { planId: raw.planId as string } : {}),
        ...(raw.review === true ? { review: true } : {}),
        ...(raw.authorId ? { authorId: raw.authorId as string } : {}),
      });
      const readFilter = (raw: Record<string, unknown>): Filter => ({
        ...(raw.sameAdapter === true ? { sameAdapter: true } : {}),
        ...(Array.isArray(raw.preferMemberIds) ? { preferMemberIds: raw.preferMemberIds as string[] } : {}),
        ...(Array.isArray(raw.excludeFamilies) ? { excludeFamilies: raw.excludeFamilies as string[] } : {}),
      });

      // Short-lived previews pin the exact candidate set a member caller was shown, keyed by the work exactly as
      // requested, so an omitted target in an approval-bound call is resolved synchronously in normalize rather
      // than trusted from the request. Owner calls pick live and are never pinned.
      const previews = new Map<string, { at: number; credentials: { keyId: string }[]; members: { memberId: string }[] }>();
      const previewKey = (caller: Caller, work: Work, filter: Filter) =>
        (caller.member?.id ?? OWNER_ID) + '|' + JSON.stringify(work) + '|' + JSON.stringify(filter);
      const pin = (caller: Caller, work: Work, filter: Filter) => {
        const found = previews.get(previewKey(caller, work, filter));
        return found && Date.now() - found.at < 5 * 60_000 ? found : undefined;
      };
      const pinPreview = (caller: Caller, work: Work, filter: Filter, found: { credentials: { keyId: string }[]; members: { memberId: string }[] }) => {
        if (!caller.member) return;
        if (previews.size >= 100) {
          const oldest = [...previews.entries()].sort((a, b) => a[1].at - b[1].at)[0];
          if (oldest) previews.delete(oldest[0]);
        }
        previews.set(previewKey(caller, work, filter), { at: Date.now(), ...found });
      };
      ctx.effect(() => previews.clear());

      const busy = (memberId: string) =>
        topics.list().some((one) => one.deletedAt === null && a2a.live(one.id).some((turn) => turn.memberId === memberId));

      type Resolved = {
        work: Work;
        failure?: { replyId: string; turnId: string };
        plan?: { id: string };
        sourceIds: string[];
        /** A pending approval card this member is bound to as a signer: never auto-replaced, only notified. */
        bound?: boolean;
      };

      /** Every path — manual, automatic, dry-run — resolves the same way: a real visible failure or a real doing
       *  plan in a live topic, never just a supplied topic. Bare member+topic is allowed only where the caller
       *  explicitly permits it (candidates, or a switch without retry). Caller-supplied review flags act only as
       *  an additional restriction; metadata derived here always takes precedence. */
      async function resolveWork(work: Work, viewerId: string, opts: { allowBare?: boolean; caller?: Caller } = {}): Promise<Resolved> {
        liveTopic(work.topicId);
        if (opts.caller?.member && opts.caller.topicId && opts.caller.topicId !== work.topicId)
          throw new ArgsError('成员只能处理自己所在主题的工作');
        const member = members.get(work.memberId);
        if (!member?.adapter) throw new HttpError(404, '成员不存在');
        if (!a2a.worksIn(work.topicId, work.memberId)) throw new HttpError(409, '这个成员不在该主题工作');
        if (viewerId !== OWNER_ID && !a2a.worksIn(work.topicId, viewerId)) throw new HttpError(404, '找不到这个主题');
        if (work.replyId && work.planId) throw new ArgsError('失败与规划二选一，不能混用');
        if ((work.replyId ? 1 : 0) !== (work.turnId ? 1 : 0)) throw new ArgsError('replyId 与 turnId 要一起给出');

        const sourceIds = new Set<string>();
        const trusted: Work = {
          memberId: work.memberId, topicId: work.topicId,
          ...(work.replyId ? { replyId: work.replyId } : {}),
          ...(work.turnId ? { turnId: work.turnId } : {}),
          ...(work.planId ? { planId: work.planId } : {}),
        };
        const resolved: Resolved = { work: trusted, sourceIds: [] };
        if (work.replyId && work.turnId) {
          const visible = health().status(work.memberId, viewerId).failures
            .some((one) => one.topicId === work.topicId && one.replyId === work.replyId && one.turnId === work.turnId);
          if (!visible) throw new HttpError(409, '这条失败不存在或已处理');
          const reply = messages.forMember(viewerId).get(work.replyId);
          if (!reply) throw new HttpError(404, '看不到这条失败消息');
          const turn = a2a.turns(work.topicId, { turnId: work.turnId })[0];
          if (!turn) throw new HttpError(404, '找不到这次尝试');
          // The failure's own floor is the work: a handoff goes there and the new member claims any plan from it.
          sourceIds.add(work.replyId);
          const replyShape = reply as { thread?: string; replyTo?: string; read?: string[] };
          if (replyShape.thread) sourceIds.add(replyShape.thread);
          if (replyShape.replyTo) sourceIds.add(replyShape.replyTo);
          const trace = (turn as { trace?: { delivered?: string[]; read?: string[] } }).trace;
          for (const id of trace?.delivered ?? trace?.read ?? replyShape.read ?? []) sourceIds.add(id);
          resolved.failure = { replyId: work.replyId, turnId: work.turnId };
        } else if (work.planId) {
          const plan = await entry.invoke('plans.get', { id: work.planId }, {}) as {
            state: string; assignee?: string; at?: string; topicId: string; suspended?: boolean; from?: { message?: string };
          };
          if (plan.state !== 'doing' || plan.suspended) throw new HttpError(409, '规划不在在做状态');
          if ((plan.at ?? plan.topicId) !== work.topicId) throw new HttpError(409, '规划不属于这个主题');
          if (plan.assignee !== work.memberId) throw new HttpError(409, '规划不在该成员手上');
          const source = plan.from?.message?.split('/')[1];
          if (source) sourceIds.add(source);
          resolved.plan = { id: work.planId };
        } else if (!opts.allowBare) throw new ArgsError('指定 replyId+turnId（失败）或 planId（在做规划）');

        // The viewer must be able to see every source the work stands on; recipients are filtered by candidates.
        for (const id of sourceIds) if (!messages.forMember(viewerId).get(id)) throw new HttpError(404, '工作的出处对查看者不可见');
        resolved.sourceIds = [...sourceIds];

        // A pending quorum card among the sources with this member as a signer is bound: nothing automatic may
        // replace the signer, the policy falls back to notifying the owner.
        for (const id of resolved.sourceIds) {
          const message = messages.forMember(OWNER_ID).get(id);
          if (message?.parts.some((part) => part.type === 'card' && part.state === 'pending' && part.quorum?.who.includes(work.memberId))) {
            resolved.bound = true;
            break;
          }
        }

        // Review context is derived, never trusted from input: a pending review row anchored to this work marks
        // it as a review of the row's author; the author turn decides the family. Pages are scanned to the end.
        const review = ctx.when('review');
        if (review) {
          let after: string | undefined;
          for (;;) {
            const page = review.list({ ...(after ? { after } : {}), limit: 100 });
            const row = page.items.find((one) => one.reviewer === work.memberId && one.topicId === work.topicId && one.status === 'pending'
              && (resolved.sourceIds.includes(one.card) || (one.plan !== undefined && one.plan === resolved.plan?.id)
                || (one.source?.message && resolved.sourceIds.includes(one.source.message.split('/')[1] ?? ''))));
            if (row) {
              resolved.work = {
                ...trusted, review: true, authorId: row.author,
                ...(row.turnId ? { authorTurnId: row.turnId } : {}),
              };
              // A row anchored by its own card means the member is the card's bound reviewer: never auto-replaced.
              if (resolved.sourceIds.includes(row.card)) resolved.bound = true;
              break;
            }
            if (!page.next) break;
            after = page.next;
          }
        }
        // An explicit review request is only ever an additional restriction on top of the derived metadata.
        if (!resolved.work.review && work.review) resolved.work = { ...resolved.work, review: true, ...(work.authorId ? { authorId: work.authorId } : {}) };
        return resolved;
      }

      /** Snapshot the approved bundle and member configuration once; check() then guards every write: anything
       *  changing underneath — revoke, edit, member reconfiguration, the failure being consumed, unload — fails closed. */
      function prepare(resolved: Resolved, needFailure: boolean) {
        const approved = active();
        const before = JSON.stringify(members.get(resolved.work.memberId));
        const check = () => {
          if (stopped || approved !== active() || before !== JSON.stringify(members.get(resolved.work.memberId)))
            throw new HttpError(409, '状态已变化，请重新批准');
          if (needFailure && resolved.failure) {
            const still = health().status(resolved.work.memberId, OWNER_ID).failures
              .some((one) => one.topicId === resolved.work.topicId && one.replyId === resolved.failure!.replyId && one.turnId === resolved.failure!.turnId);
            if (!still) throw new HttpError(409, '这条失败已被处理');
          }
        };
        return check;
      }

      async function pickCredential(resolved: Resolved, explicitKeyId: string | undefined) {
        const found = await candidates(deps(), resolved.work, {}, resolved.sourceIds);
        const keyId = explicitKeyId ?? found.credentials[0]?.keyId;
        if (!keyId) throw new ArgsError('没有可换的授权凭证；授权范围不明时只能转交或通知');
        if (!found.credentials.some((one) => one.keyId === keyId)) throw new ArgsError('这把凭证不在当前授权的候选里');
        return { keyId, listed: found.credentials.map((one) => one.keyId) };
      }
      async function pickMember(resolved: Resolved, filter: Filter, explicitTo: string | undefined) {
        const found = await candidates(deps(), resolved.work, filter, resolved.sourceIds);
        const to = explicitTo ?? found.members[0]?.memberId;
        if (!to) throw new ArgsError('没有可接手且看得到出处的健康成员');
        if (!found.members.some((one) => one.memberId === to)) throw new ArgsError('这个成员不在当前可接手的候选里');
        return { to, listed: found.members.map((one) => one.memberId) };
      }

      async function switchCredential(resolved: Resolved, input: { keyId?: string; model?: string; retry?: boolean }) {
        const work = resolved.work;
        if (resolved.bound) throw new HttpError(409, '不可替换已绑定的会签成员');
        const check = prepare(resolved, !!resolved.failure);
        const member = members.get(work.memberId);
        if (!member?.adapter || !member.enabled) throw new HttpError(409, '成员不存在或已停用');
        const { keyId, listed } = await pickCredential(resolved, input.keyId);
        // members.save merges options by key: only the model is sent, and an unconfirmed one is cleared with null.
        let model: string | null | undefined = input.model || undefined;
        if (!model) {
          const current = typeof member.options?.model === 'string' ? member.options.model : undefined;
          if (current) {
            let known = false;
            try {
              const fields = await entry.invoke('members.adapter_options', { name: member.adapter, key: keyId }) as { key: string; options?: { value: string }[]; suggestions?: { value: string }[] }[];
              const field = fields.find((one) => one.key === 'model');
              known = !!field && [...field.options ?? [], ...field.suggestions ?? []].some((one) => one.value === current);
            } catch { known = false; }
            if (!known) model = null;
          }
        }
        // After the slow capability lookup the grant, member and failure must still stand, and the credential
        // must still be an eligible candidate — a revocation during the wait cancels everything.
        check();
        const stillEligible = (await candidates(deps(), resolved.work, {}, resolved.sourceIds)).credentials.some((one) => one.keyId === keyId);
        if (!stillEligible) throw new HttpError(409, '候选已变化，请重新挑选');
        if (busy(member.id)) throw new HttpError(409, '这个成员正在工作，换凭证会打断它');
        check();
        // Every failure still pending before the switch ran on the old credential: one used-up pool usually fails the
        // member in several topics at once, and the switch is global, so they are all retried together (lang, A in
        // #chat-top_mwu4u4gr9c822e5d/msg_mxzthfvw9656c880).
        const before = health().status(member.id, OWNER_ID).failures.map(({ replyId, turnId }) => ({ replyId, turnId }));
        await entry.invoke('members.save', { id: member.id, key: keyId, ...(model !== undefined ? { options: { model } } : {}) }, {});
        switches.set(member.id, Date.now());
        saveSwitches();
        let outcome = '已换凭证';
        if (input.retry && resolved.failure) {
          // A switch already committed: a failing or skipped retry is a partial result the owner must see,
          // never a fallthrough into another write.
          const own = resolved.failure.replyId;
          const attempts = [resolved.failure, ...before.filter((one) => one.replyId !== own)];
          try {
            const retried = await entry.invoke('member_health.retry', { memberId: member.id, attempts }, {}) as
              { started: string[]; queued: string[]; skipped: { replyId: string; reason: string }[] };
            outcome = retried.started.includes(own) ? '已换凭证并重试' : retried.queued.includes(own) ? '已换凭证，重试排队' : '已换凭证，但重试未生效';
            const others = [...retried.started, ...retried.queued].filter((id) => id !== own).length;
            if (others) outcome += `，另重试 ${others} 条之前的失败`;
          } catch {
            outcome = '已换凭证，但重试出错';
          }
        }
        return { switched: member.id, keyId, candidates: listed, outcome };
      }

      async function handoff(resolved: Resolved, filter: Filter, explicitTo: string | undefined) {
        const work = resolved.work;
        if (resolved.bound) throw new HttpError(409, '不可替换已绑定的会签成员');
        const check = prepare(resolved, !!resolved.failure);
        const member = members.get(work.memberId);
        if (!member?.adapter) throw new HttpError(409, '成员不存在');
        const { to, listed } = await pickMember(resolved, filter, explicitTo);
        check();
        if (resolved.failure) {
          const result = await entry.invoke('member_health.handoff', {
            memberId: member.id, to, pause: false, attempts: [{ replyId: resolved.failure.replyId, turnId: resolved.failure.turnId }],
          }, {}) as { handed: string[]; skipped: { replyId: string; reason: string }[] };
          if (!result.handed.includes(resolved.failure.replyId)) throw new HttpError(409, '转交未生效');
          return { handed: result.handed, to, candidates: listed, outcome: '已转交' };
        }
        if (resolved.plan) {
          // Re-read the plan right before writing: it must still be doing, on this member, in this topic.
          const plan = await entry.invoke('plans.get', { id: resolved.plan.id }, {}) as { state: string; assignee?: string; at?: string; topicId: string; suspended?: boolean };
          check();
          if (plan.state !== 'doing' || plan.suspended || plan.assignee !== member.id || (plan.at ?? plan.topicId) !== work.topicId)
            throw new HttpError(409, '规划状态已变化');
          await entry.invoke('plans.set', { id: resolved.plan.id, member: to }, {});
          return { handed: [resolved.plan.id], to, candidates: listed, outcome: '已转派规划' };
        }
        throw new ArgsError('指定 replyId+turnId（失败转交）或 planId（在做规划转派）');
      }

      // ---- read-only operations ----
      async function workView(topicId: string) {
        liveTopic(topicId);
        const plans = ctx.when('plans')
          ? (await entry.invoke('plans.list', { topic: topicId }, {}) as { id: string; title: string; state: string; assignee?: string; at?: string; topicId?: string; suspended?: boolean }[])
              .filter((plan) => plan.state === 'doing' && !plan.suspended && (plan.at ?? plan.topicId) === topicId && plan.assignee)
              .map((plan) => ({ planId: plan.id, title: plan.title, memberId: plan.assignee! }))
          : [];
        return {
          members: members.list()
            .filter((member) => member.kind === 'agent' && a2a.worksIn(topicId, member.id))
            .map((member) => ({
              memberId: member.id, name: member.name,
              failures: health().status(member.id, OWNER_ID).failures
                .filter((one) => one.topicId === topicId)
                .map((one) => ({ replyId: one.replyId, turnId: one.turnId, reason: one.reason })),
            }))
            .filter((one) => one.failures.length),
          available: members.list()
            .filter((member) => member.kind === 'agent' && member.enabled && a2a.worksIn(topicId, member.id))
            .map((member) => ({ memberId: member.id, name: member.name })),
          plans,
        };
      }
      /* The console's work view is pushed per topic (one row: the whole view); anything it is built from syncs it. */
      const topicOf = (scope: string) => new URLSearchParams(scope).get('topicId') ?? '';
      // A topic deleted or archived after a console read it has no view: the scope stays quiet instead of failing each sync.
      const workViews = push.scoped('member-relay.work', {
        list: async (scope) => {
          const topic = topics.get(topicOf(scope));
          return topic && topic.deletedAt === null && topic.archivedAt === null ? [await workView(topic.id)] : [];
        },
      });
      ctx.on('members.changed', () => workViews.sync());
      ctx.on('plans.changed', ({ topicIds }) => workViews.sync((scope) => topicIds.includes(topicOf(scope))));
      ctx.on('topic.updated', ({ topic }) => workViews.sync((scope) => topicOf(scope) === topic.id));
      ctx.effect(entry.op({
        name: 'relay.work', about: '只读：列出一个主题里的失败、可接手成员与在做规划。',
        input: object({ topicId: text }, ['topicId']),
        http: ['GET', `${api}/work`],
        run: async ({ topicId }: { topicId: string }) => {
          liveTopic(topicId);
          return (await workViews.read(queryScope({ topicId })))[0];
        },
      }));

      ctx.effect(entry.op({
        name: 'relay.candidates', about: '只读：现算一件工作可换的授权凭证与可接手的成员及排序理由。',
        input: object({ ...workFields, ...filterFields }, ['memberId', 'topicId']),
        http: ['POST', `${api}/candidates`], agent: true,
        async run(raw, caller) {
          const work = readWork(raw);
          const filter = readFilter(raw);
          const viewerId = caller.member?.id ?? OWNER_ID;
          const resolved = await resolveWork(work, viewerId, { allowBare: true, caller });
          if (resolved.bound) return { credentials: [], members: [] };
          const found = await candidates(deps(), resolved.work, filter, resolved.sourceIds);
          pinPreview(caller, work, filter, found);
          return found;
        },
      }));

      ctx.effect(entry.op({
        name: 'relay.policies', about: '只读：查看策略与授权摘要。',
        http: ['GET', `${api}/policies`], agent: true,
        run(_args: unknown, caller: Caller) {
          const current = active();
          if (!current) return { policies: [], grants: [], approved: false };
          if (!caller.member) return { ...current.bundle, approved: true };
          return {
            approved: true,
            policies: current.bundle.policies.map((policy) => ({
              id: policy.id, enabled: policy.enabled, dryRun: policy.dryRun, actions: policy.actions.map((one) => one.kind),
            })),
            grants: current.bundle.grants.map((grant) => ({ memberId: grant.memberId })),
          };
        },
      }));

      ctx.effect(entry.op({
        name: 'relay.runs', about: '只读：最近的执行与演练记录（脱敏）。',
        http: ['GET', `${api}/runs`], agent: true,
        run(_args: unknown, caller: Caller) {
          const all = runs.slice(-50);
          if (!caller.member) return { runs: all };
          // Members see only their current topic's runs whose reply they can still see, without detail text.
          return {
            runs: all
              .filter((run) => run.topicId && run.topicId === caller.topicId && (!run.replyId || messages.forMember(caller.member!.id).get(run.replyId)))
              .map(({ at, kind, memberId, action, outcome }) => ({ at, kind, memberId, action, outcome })),
          };
        },
      }));

      // ---- mutations, owner-approved ----
      const approvedAsOwner = { agent: 'approve' as const, loosen: 'owner' as const };

      ctx.effect(entry.op({
        name: 'relay.policy_save', about: '整组替换续借策略与凭证授权。任何修改（含启用、关闭演练）都要机主重新批准。',
        input: object({ policies: { type: 'array', items: { type: 'object', additionalProperties: true } }, grants: { type: 'array', items: { type: 'object', additionalProperties: true } } }, ['policies']),
        http: ['POST', `${api}/policies`], ...approvedAsOwner,
        validate(raw) {
          readBundle({ policies: raw.policies, grants: raw.grants ?? [] });
        },
        bind(raw) {
          // Frozen to both the bundle in force now and the one being approved: a stale card can never overwrite a newer set.
          return sha256((active()?.approved.digest ?? '-') + '|' + bundleDigest(readBundle({ policies: raw.policies, grants: raw.grants ?? [] })));
        },
        approval(raw) {
          const bundle = readBundle({ policies: raw.policies, grants: raw.grants ?? [] });
          const guardText = (policy: Policy) => [
            policy.guard.memberIds ? '成员 ' + policy.guard.memberIds.join('、') : '',
            policy.guard.adapters ? '客户端 ' + policy.guard.adapters.join('、') : '',
            policy.guard.topicIds ? '主题 ' + policy.guard.topicIds.join('、') : '',
            `每条失败最多 ${policy.guard.maxAttemptsPerReply} 次`, `冷却 ${policy.guard.cooldownSeconds} 秒`,
          ].filter(Boolean).join('，');
          return {
            title: '批准成员续借策略',
            target: bundle.policies.map((policy) => `${policy.id}${policy.enabled ? '' : '（停用）'}${policy.dryRun ? '（演练）' : ''}`).join('、') || '（空策略组）',
            impact: bundle.policies.map((policy) =>
              `${policy.id}：当 ${describeCondition(policy.when)} → ${policy.actions.map((one) => JSON.stringify(one)).join('，不行就 ')}（${guardText(policy)}）`
            ).join('\n')
              + (bundle.grants.length ? '\n授权凭证（适用于该成员在全部主题的所有工作，不只一个主题）：\n' + bundle.grants.map((grant) =>
                `- ${grant.memberId} 可用 ${grant.keyId}：${grant.workload}（机主确认服务商许可${grant.isolationVerified ? '，隔离已核实' : '，隔离未核实'}）`).join('\n') : ''),
            risk: '批准后插件以机主身份自动执行重试、转交和全局更换成员凭证；旧账号会话结束，不会自动切回。授权范围以卡上所列为准。',
          };
        },
        run(raw) {
          const bundle = readBundle({ policies: raw.policies, grants: raw.grants ?? [] });
          const digest = bundleDigest(bundle);
          const next: Stored = { bundle, approved: { by: OWNER_ID, at: Date.now(), digest } };
          if (!home.checkOnly) writeJson(storedFile, next);
          stored = next;
          record({ at: Date.now(), kind: 'policy_save', memberId: '-', outcome: `${bundle.policies.length} 条策略、${bundle.grants.length} 项授权` });
          return { saved: bundle.policies.length, grants: bundle.grants.length, digest };
        },
      }));

      const bindTarget = (raw: Record<string, unknown>, target: string) =>
        sha256(JSON.stringify(members.get(raw.memberId as string)) + '|' + target + '|' + (active()?.approved.digest ?? '-'));

      ctx.effect(entry.op({
        name: 'relay.switch_credential', about: '给成员换一把机主授权的凭证（对该成员全部主题的工作全局生效，旧会话结束，不自动切回），可选原位重试失败。',
        input: object({ ...workFields, keyId: text, model: text, retry: { type: 'boolean' } }, ['memberId', 'topicId']),
        http: ['POST', `${api}/switch-credential`], ...approvedAsOwner,
        normalize(raw, caller) {
          if (raw.keyId || !caller.member) return raw;
          const pinned = pin(caller, readWork(raw), {});
          if (!pinned?.credentials.length) throw new ArgsError('请先调 relay.candidates 查看候选，或显式指定 keyId');
          return { ...raw, keyId: pinned.credentials[0]!.keyId };
        },
        validate(raw) {
          if ((raw.replyId ? 1 : 0) !== (raw.turnId ? 1 : 0)) throw new ArgsError('replyId 与 turnId 要一起给出');
          if (raw.replyId && raw.planId) throw new ArgsError('失败与规划二选一');
          if (raw.retry === true && !raw.replyId) throw new ArgsError('没有失败可重试时不能指定 retry');
        },
        bind(raw) {
          return bindTarget(raw, [raw.keyId ?? '', raw.replyId ?? '', raw.turnId ?? ''].join('|'));
        },
        approval(raw) {
          const member = members.get(raw.memberId as string);
          return {
            title: '更换成员凭证',
            target: `${member?.name ?? raw.memberId} → ${raw.keyId ?? '（自动挑选）'}${raw.model ? '（模型 ' + String(raw.model) + '）' : ''}`,
            impact: `对 ${member?.name ?? raw.memberId} 在全部主题的所有工作全局生效：旧账号会话结束，用新凭证开新会话，不自动切回${raw.retry ? '；并重试失败 ' + String(raw.replyId) + '，以及该成员换之前其余待处理的失败' : ''}`,
            risk: '凭证一经更换即影响该成员的所有主题',
          };
        },
        async run(raw, caller) {
          const work = readWork(raw);
          const resolved = await resolveWork(work, caller.member?.id ?? OWNER_ID, { allowBare: !raw.retry, caller });
          const result = await switchCredential(resolved, { keyId: raw.keyId, model: raw.model, retry: raw.retry === true });
          record({
            at: Date.now(), kind: 'switch_credential', memberId: work.memberId, topicId: work.topicId, replyId: work.replyId,
            action: 'switch_credential', target: result.keyId, candidates: result.candidates, outcome: result.outcome,
          });
          return result;
        },
      }));

      ctx.effect(entry.op({
        name: 'relay.handoff', about: '把成员的失败工作或在做的规划交给另一位健康成员。',
        input: object({ ...workFields, ...filterFields, to: { ...text, member: true } }, ['memberId', 'topicId']),
        http: ['POST', `${api}/handoff`], ...approvedAsOwner,
        normalize(raw, caller) {
          if (raw.to || !caller.member) return raw;
          const pinned = pin(caller, readWork(raw), readFilter(raw));
          if (!pinned?.members.length) throw new ArgsError('请先调 relay.candidates 查看候选，或显式指定 to');
          return { ...raw, to: pinned.members[0]!.memberId };
        },
        validate(raw) {
          if ((raw.replyId ? 1 : 0) + (raw.planId ? 1 : 0) !== 1) throw new ArgsError('replyId+turnId 与 planId 二选一');
          if ((raw.replyId ? 1 : 0) !== (raw.turnId ? 1 : 0) && !raw.planId) throw new ArgsError('replyId 与 turnId 要一起给出');
        },
        bind(raw) {
          return bindTarget(raw, [raw.to ?? '', raw.replyId ?? '', raw.turnId ?? '', raw.planId ?? ''].join('|'));
        },
        approval(raw) {
          const member = members.get(raw.memberId as string);
          const to = raw.to ? members.get(raw.to as string)?.name ?? raw.to : '（自动挑选）';
          return {
            title: '转交成员工作',
            target: `${member?.name ?? raw.memberId} → ${to}`,
            impact: raw.replyId ? `失败工作 ${String(raw.replyId)} 交由接手成员在原楼处理` : `在做规划 ${String(raw.planId)} 转派`,
          };
        },
        async run(raw, caller) {
          const work = readWork(raw);
          const resolved = await resolveWork(work, caller.member?.id ?? OWNER_ID, { caller });
          const result = await handoff(resolved, readFilter(raw), raw.to);
          record({
            at: Date.now(), kind: 'handoff', memberId: work.memberId, topicId: work.topicId, replyId: work.replyId,
            action: 'handoff', target: result.to, candidates: result.candidates, outcome: result.outcome,
          });
          return result;
        },
      }));

      // ---- the policy loop: memberHealth.changed is the only trigger ----
      if (home.checkOnly) return;
      const inScope = (policy: Policy, member: Member, topicId: string) =>
        (!policy.guard.memberIds || policy.guard.memberIds.includes(member.id))
        && (!policy.guard.adapters || policy.guard.adapters.includes(member.adapter ?? ''))
        && (!policy.guard.topicIds || policy.guard.topicIds.includes(topicId));
      const drySeen = new Set<string>();

      /** Live-mode staleness guard shared by every step: bundle replacement, unload and a consumed failure all stop the pass. */
      const stillCurrent = (approved: Stored | undefined, work: Work) => () =>
        !stopped && active() === approved && health().status(work.memberId, OWNER_ID).failures
          .some((one) => one.turnId === work.turnId && one.replyId === work.replyId && one.topicId === work.topicId);

      async function runAction(policy: Policy, action: Action, resolved: Resolved): Promise<'done' | 'next' | 'stop'> {
        const work = resolved.work;
        if (policy.dryRun) {
          // Simulated fallthrough: every action is previewed as if the ones before it had no effect, with the
          // candidates that action itself would use and the target it would pick.
          const key = [work.replyId, work.turnId, policy.id, action.kind].join('|');
          if (drySeen.has(key)) return 'done';
          drySeen.add(key);
          const preview = await candidates(deps(), work, action.kind === 'handoff' ? action as Filter : {}, resolved.sourceIds);
          // An explicit keyId that is not currently eligible is never silently substituted with another.
          const target = action.kind === 'handoff'
            ? preview.members[0]?.memberId
            : action.kind === 'switch_credential'
              ? (action.keyId
                ? (preview.credentials.some((one) => one.keyId === action.keyId) ? action.keyId : undefined)
                : preview.credentials[0]?.keyId)
              : undefined;
          const effecting = action.kind === 'handoff' || action.kind === 'switch_credential';
          record({
            at: Date.now(), kind: 'dryrun', memberId: work.memberId, topicId: work.topicId, replyId: work.replyId,
            policyId: policy.id, action: action.kind, dryRun: true,
            ...(target ? { target } : {}),
            candidates: action.kind === 'handoff' ? preview.members.map((one) => one.memberId)
              : action.kind === 'switch_credential' ? preview.credentials.map((one) => one.keyId)
              : [],
            outcome: target ? `建议 ${action.kind} → ${target}`
              : effecting ? `建议 ${action.kind}，但当前没有候选`
              : `建议 ${action.kind}`,
          });
          return 'next';
        }
        if (action.kind === 'notify') {
          notices.add({ key: `member-relay:${work.replyId}`, from: { kind: 'system', id: 'member-relay' }, text: `成员续借策略 ${policy.id}：没有可用动作，请机主处理 ${members.get(work.memberId)?.name ?? work.memberId} 的失败。` });
          record({ at: Date.now(), kind: 'notify', memberId: work.memberId, topicId: work.topicId, replyId: work.replyId, policyId: policy.id, action: 'notify', outcome: '已通知机主' });
          return 'done';
        }
        if (action.kind === 'retry') {
          const result = await entry.invoke('member_health.retry', {
            memberId: work.memberId, attempts: [{ replyId: resolved.failure!.replyId, turnId: resolved.failure!.turnId }],
          }, {}) as { started: string[]; queued: string[]; skipped: { replyId: string }[] };
          record({
            at: Date.now(), kind: 'retry', memberId: work.memberId, topicId: work.topicId, replyId: work.replyId,
            policyId: policy.id, action: 'retry',
            outcome: result.started.length ? '已开始重试' : result.queued.length ? '重试排队' : '重试未生效',
          });
          // A skipped retry committed nothing: fall through to the next action.
          return result.started.length || result.queued.length ? 'done' : 'next';
        }
        if (action.kind === 'switch_credential') {
          const result = await switchCredential(resolved, { keyId: action.keyId, model: action.model, retry: action.retry });
          record({
            at: Date.now(), kind: 'switch_credential', memberId: work.memberId, topicId: work.topicId, replyId: work.replyId,
            policyId: policy.id, action: 'switch_credential', target: result.keyId, candidates: result.candidates, outcome: result.outcome,
          });
          return 'done'; // never fall through to another write after a switch, even when its retry did not take
        }
        const result = await handoff(resolved, action as Filter, undefined);
        record({
          at: Date.now(), kind: 'handoff', memberId: work.memberId, topicId: work.topicId, replyId: work.replyId,
          policyId: policy.id, action: 'handoff', target: result.to, candidates: result.candidates, outcome: result.outcome,
        });
        return 'done';
      }

      async function processOne(approved: Stored | undefined, policy: Policy, resolved: Resolved) {
        const work = resolved.work;
        const current = stillCurrent(approved, work);
        if (!current()) return;
        if (!policy.dryRun) {
          const entry0 = attempts.get(work.replyId!);
          // Dedup refreshes and restarts first: a failure whose turn was already counted never counts again.
          if (entry0?.turnId === work.turnId) return;
          // The attempt limit applies to live executions only; the owner is notified once per limiting turn.
          if ((entry0?.count ?? 0) >= policy.guard.maxAttemptsPerReply) {
            if (entry0?.limit !== work.turnId) {
              attempts.set(work.replyId!, { turnId: work.turnId!, count: entry0!.count, limit: work.turnId! });
              saveAttempts();
              notices.add({ key: `member-relay-limit:${work.replyId}`, from: { kind: 'system', id: 'member-relay' }, text: `成员续借策略 ${policy.id}：${members.get(work.memberId)?.name ?? work.memberId} 的失败已达尝试上限，请机主处理。` });
              record({ at: Date.now(), kind: 'limit', memberId: work.memberId, topicId: work.topicId, replyId: work.replyId, policyId: policy.id, outcome: '已达尝试上限' });
            }
            return;
          }
          if (!current()) return;
          attempts.set(work.replyId!, { turnId: work.turnId!, count: (entry0?.count ?? 0) + 1 });
          saveAttempts();
        }
        const lastSwitch = switches.get(work.memberId) ?? 0;
        const cooled = Date.now() - lastSwitch >= policy.guard.cooldownSeconds * 1000;
        const keyBefore = members.get(work.memberId)?.key;
        for (const action of policy.actions) {
          if (!policy.dryRun && !current()) return;
          if (action.kind === 'switch_credential' && !cooled) continue;
          // A member bound as a signer on a pending quorum card is never auto-replaced: notify and stop.
          if ((action.kind === 'handoff' || action.kind === 'switch_credential') && resolved.bound) {
            if (policy.dryRun) {
              record({ at: Date.now(), kind: 'dryrun', memberId: work.memberId, topicId: work.topicId, replyId: work.replyId, policyId: policy.id, dryRun: true, outcome: '绑定复核卡，仅建议通知' });
              return;
            }
            notices.add({ key: `member-relay-bound:${work.replyId ?? work.planId}`, from: { kind: 'system', id: 'member-relay' }, text: `成员续借策略 ${policy.id}：${members.get(work.memberId)?.name ?? work.memberId} 绑定了待决复核卡，不自动替换，请机主处理。` });
            record({ at: Date.now(), kind: 'notify', memberId: work.memberId, topicId: work.topicId, replyId: work.replyId, policyId: policy.id, action: 'notify', outcome: '绑定复核卡，仅通知' });
            return;
          }
          try {
            const step = await runAction(policy, action, resolved);
            if (step !== 'next') return;
          } catch {
            // A throw after the key already changed means the switch committed and its follow-up failed:
            // record the partial state and stop, never fall through into another write.
            if (members.get(work.memberId)?.key !== keyBefore) {
              record({
                at: Date.now(), kind: 'switch_credential', memberId: work.memberId, topicId: work.topicId, replyId: work.replyId,
                policyId: policy.id, action: action.kind, outcome: '已换凭证，但后续步骤未完成',
              });
              return;
            }
            record({
              at: Date.now(), kind: 'error', memberId: work.memberId, topicId: work.topicId, replyId: work.replyId,
              policyId: policy.id, action: action.kind, outcome: '动作未生效',
            });
          }
        }
      }

      async function process(memberId: string) {
        const approved = active();
        if (!approved) return;
        const member = members.get(memberId);
        if (!member?.adapter || !member.enabled) return;
        const status = health().status(memberId, OWNER_ID);
        // Failures carry no cause: whether the member's own pool is used up is read from its quota (one read per pass,
        // only once a policy is in scope), never from its error text. No reading is unknown, which quotaFull == true misses.
        let full: Promise<boolean | null> | undefined;
        const poolFull = () => full ??= (entry.invoke('keys.quota', { name: member.adapter, member: member.id }, {}) as Promise<QuotaWindow[]>)
          .then((windows) => quotaFull(windows, models()?.effectiveModel(member.id)), () => null);
        for (const failure of status.failures) {
          if (stopped || active() !== approved) return;
          const work: Work = { memberId, topicId: failure.topicId, replyId: failure.replyId, turnId: failure.turnId };
          const policies = approved.bundle.policies.filter((policy) => policy.enabled && inScope(policy, member, failure.topicId));
          if (!policies.length) continue;
          const quotaFullNow = await poolFull();
          if (stopped || active() !== approved) return;
          for (const policy of policies) {
            let matched = false;
            try {
              matched = evaluateCondition({
                member: { id: member.id, adapter: member.adapter },
                issue: { quotaFull: quotaFullNow, reason: failure.reason, topicId: failure.topicId },
                topic: { id: failure.topicId },
              }, policy.when);
            } catch { matched = false; }
            if (!matched) continue;
            try {
              const resolved = await resolveWork(work, OWNER_ID);
              if (resolved.failure) await processOne(approved, policy, resolved);
            } catch { /* no longer current: another pass or the owner consumed it */ }
            break; // first matching policy in list order owns the failure
          }
        }
      }

      // Coalesce bursts without dropping them: a change during a pass is queued and drained by the same loop.
      const pending = new Set<string>();
      const running = new Set<string>();
      async function drain(memberId: string) {
        running.add(memberId);
        try {
          while (!stopped && pending.delete(memberId)) await process(memberId);
        } catch {
          record({ at: Date.now(), kind: 'error', memberId, outcome: '策略循环中断' });
        } finally {
          running.delete(memberId);
        }
      }
      ctx.when('memberHealth', () => ctx.on('memberHealth.changed', ({ memberId }) => {
        workViews.sync();
        pending.add(memberId);
        if (!running.has(memberId)) void drain(memberId);
      }));
    },
  };
}
