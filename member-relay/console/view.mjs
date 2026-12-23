// Browser half of member-relay. The console binds what this returns under `plugin:member-relay/`:
// `models` feed views (`vm`), `actions` handle row clicks (`act`). Only the ui API the console passes in is used.
export default function (ui) {
  const t = ui.t;
  const api = (path) => '/api/plugins/member-relay/' + path;

  const post = async (path, body) => {
    try {
      const result = await ui.request('POST', api(path), body);
      ui.toast(result?.outcome || t('done'));
    } catch (error) {
      ui.fail(error);
    }
  };

  // One dialog for every kind of work: candidates are fetched before opening, then a single required select
  // lists exactly what is possible — handoffs as `m:<memberId>`, credential switches as `k:<keyId>`.
  const handle = async (work, allowSwitch) => {
    const topic = ui.topic();
    if (!topic?.id) return;
    let found;
    try {
      found = await ui.request('POST', api('candidates'), { ...work, topicId: topic.id });
    } catch (error) {
      ui.fail(error);
      return;
    }
    const nameOf = (id) => ui.member(id)?.name ?? id;
    const options = [];
    // A bare member is never handed off to: member options exist only for actual work (failure or plan).
    if (work.replyId || work.planId) {
      for (const one of found.members ?? [])
        options.push(['m:' + one.memberId, t('handoffTo') + ' ' + nameOf(one.memberId) + ' · ' + one.reason]);
    }
    if (allowSwitch) {
      for (const one of found.credentials ?? [])
        options.push(['k:' + one.keyId, t('switchTo') + ' ' + one.keyId + '（' + one.reason + '）' + (work.replyId ? t('andRetry') : '')]);
    }
    if (!options.length) {
      ui.dialog({ title: t('choose'), text: t('emptyCandidates') });
      return;
    }
    ui.dialog({
      title: work.replyId ? t('choose') : work.planId ? t('handoffTitle') : t('switchTitle'),
      ok: t('confirm'),
      fields: [{ id: 'member-relay-pick', label: t('pickOne'), kind: 'select', options, req: true }],
      text: options.some((one) => one[0].startsWith('k:')) ? t('switchWarn') : undefined,
      on: () => {
        const pick = ui.val('member-relay-pick');
        if (pick.startsWith('m:'))
          return post('handoff', { ...work, topicId: topic.id, to: pick.slice(2) });
        return post('switch-credential', {
          ...work, topicId: topic.id, keyId: pick.slice(2),
          ...(work.replyId ? { retry: true } : {}),
        });
      },
    });
  };

  return {
    models: {
      work() {
        const { work, load } = ui.pluginData({ work: 'work' });
        const nameOf = (id) => ui.member(id)?.name ?? id;
        const failures = [];
        for (const member of work?.members ?? []) {
          for (const failure of member.failures ?? []) {
            failures.push({
              key: member.memberId + '/' + failure.replyId,
              title: member.name,
              sub: (failure.reason ? failure.reason.slice(0, 80) + ' · ' : '') + failure.replyId,
              work: { memberId: member.memberId, replyId: failure.replyId, turnId: failure.turnId },
            });
          }
        }
        return {
          loading: load === 'loading',
          failures,
          doingPlans: (work?.plans ?? []).map((plan) => ({
            key: plan.planId,
            title: plan.title,
            sub: nameOf(plan.memberId),
            work: { memberId: plan.memberId, planId: plan.planId },
          })),
          available: work?.available ?? [],
        };
      },
    },
    actions: {
      // A failure or a doing plan: handoff plus, for failures only, credential switches.
      handle({ work }) {
        if (work) handle(work, !!work.replyId);
      },
      // A bare member row: only a manual credential switch, never a handoff.
      switchFor({ memberId }) {
        if (memberId) handle({ memberId }, true);
      },
    },
  };
}
