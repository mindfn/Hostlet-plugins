export default function (ui) {
  const t = ui.t;
  const endpoint = (path) => '/api/plugins/github/' + path;
  const stateFor = (topicId) => (S.plug.github ||= Object.create(null))[topicId] ||= Object.create(null);
  const memberName = (id) => HL.members.find((m) => m.id === id)?.name ?? id;
  const agentMembers = () => HL.members.filter((m) => m.enabled && m.kind === 'agent').map((m) => m.id);
  const topicOptions = (hubId) => HL.topics
    .filter((topic) => topic.id !== hubId && topic.archivedAt == null)
    .map((topic) => [topic.id, hlTopicPath(topic.id).map((s) => s.title).join(' › ')]);

  const PR_STATES = ['has_conflict', 'needs_review', 'in_review', 'awaiting_external', 'merged', 'closed'];
  const ISSUE_STATES = ['unreplied', 'discussing', 'awaiting_external', 'accepted', 'closed'];
  const stateLabel = (s) => t('state_' + s) || s;
  const subLabel = (s) => t('sub_' + s) || s;

  function decorateRow(item, selectedKey) {
    const ciLabel = item.kind === 'pr' && item.ciStatus && item.ciStatus !== 'unknown'
      ? (item.ciStatus === 'pass' ? 'CI ✓' : item.ciStatus === 'fail' ? `CI ✗(${item.ciBlockers || 1})` : 'CI …')
      : '';
    const ciTone = item.ciStatus === 'fail' ? 'danger' : '';
    const reviewLabel = item.reviewDecision === 'APPROVED' ? 'Approved'
      : item.reviewDecision === 'CHANGES_REQUESTED' ? 'Changes requested'
      : '';
    const reviewTone = item.reviewDecision === 'CHANGES_REQUESTED' ? 'warn' : '';
    const threadLabel = item.unresolvedThreads > 0 ? `${item.unresolvedThreads} 未解决行内讨论` : '';
    const trackingLabel = item.tracking ? '● 跟踪中' : '';
    return {
      ...item,
      titleLine: `#${item.number} ${item.title}`,
      ciLabel,
      ciTone,
      reviewLabel,
      reviewTone,
      threadLabel,
      trackingLabel,
      selected: item.subjectKey === selectedKey,
    };
  }

  function decorateComment(c) {
    const surfaceLabel = c.surface === 'inline' ? t('surfaceInline')
      : c.surface === 'review' ? `${t('surfaceReview')}${c.reviewState ? ' · ' + c.reviewState : ''}`
      : t('surfaceConv');
    const loc = c.path ? `${c.path}${c.line ? ':' + c.line : ''}` : '';
    const diff = c.diffHunk ? `\n\n\`\`\`diff\n${c.diffHunk}\n\`\`\`` : '';
    return {
      ...c,
      commentKey: `${c.surface}:${c.id}`,
      header: `@${c.author}`,
      surfaceLabel,
      loc,
      body: (c.body || '（无正文）') + diff,
    };
  }

  function decorateEvent(e) {
    return {
      ...e,
      deliveryLabel: e.delivered ? '已通知' : `已忽略（${e.ignoredReason || '规则'}）`,
    };
  }

  function openRepoDialog(existing, hubId) {
    const isEdit = !!existing;
    const ignore = existing?.ignore ?? {};
    ui.dialog({
      title: t(isEdit ? 'editRepo' : 'addRepo'),
      ok: tc(isEdit ? 'common.save' : 'common.add'),
      fields: [
        { id: 'gh-repo-name', label: t('repoField'), value: existing?.repo || '', req: true, readonly: isEdit },
        {
          id: 'gh-repo-topic',
          label: t('topicField'),
          value: existing ? (existing.topicId === hubId ? '' : existing.topicId) : '',
          options: [['', t('globalTopic')], ...topicOptions(hubId)],
        },
        {
          id: 'gh-repo-member',
          label: t('memberField'),
          value: existing?.defaultMember || '',
          members: agentMembers(),
          none: t('noMember'),
        },
        {
          id: 'gh-repo-autotrack',
          label: t('autoTrackField'),
          value: existing?.autoTrack || 'manual',
          options: [['manual', t('autoTrackManual')], ['new_items', t('autoTrackNew')]],
        },
        {
          id: 'gh-repo-ignore-authors',
          label: t('ignoreAuthorsField'),
          value: (ignore.ignoreAuthors || []).join(', '),
        },
        {
          id: 'gh-repo-ignore-patterns',
          label: t('ignorePatternsField'),
          value: (ignore.ignorePatterns || []).join(', '),
        },
      ],
      on: () => {
        const repo = val('gh-repo-name').trim();
        const topicId = val('gh-repo-topic') || hubId;
        const defaultMember = val('gh-repo-member') || '';
        const autoTrack = val('gh-repo-autotrack') || 'manual';
        const ignoreAuthors = val('gh-repo-ignore-authors').split(/[\s,]+/).filter(Boolean);
        const ignorePatterns = val('gh-repo-ignore-patterns').split(/[\r\n,]+/).map((s) => s.trim()).filter(Boolean);
        return hlSave(ui.request('POST', endpoint('repos'), {
          repo,
          topicId,
          defaultMember,
          autoTrack,
          ignore: { ignoreAuthors, ignorePatterns },
          syncNow: true,
        }));
      },
    });
  }

  async function runBusy(fn) {
    const topicId = HL.topic.id;
    const st = stateFor(topicId);
    st.busy = true;
    render(true);
    try {
      return await fn(st);
    } catch (error) {
      ui.fail(error);
    } finally {
      st.busy = false;
      render(true);
    }
  }

  return {
    models: {
      workbench() {
        const topicId = HL.topic.id;
        const st = stateFor(topicId);
        const tab = st.tab || 'prs';
        const allTopics = hlTopicViewSpec(topicId)?.args?.defaultScope === 'all';
        st.scope = allTopics ? 'all' : (st.scope || 'topic');
        st.repo = st.repo || 'all';
        st.state = st.state || 'all';
        st.days = st.days || 'all';
        st.surface = st.surface || 'all';
        st.commentLimit = st.commentLimit || 20;

        const { board, load, pending } = VM.plugin('github', { board: 'board' });
        const hubId = board?.hubId || topicId;
        const repos = (board?.repos ?? []).map((r) => ({
          ...r,
          autoTrackLabel: r.autoTrack === 'new_items' ? t('autoTrackNew') : t('autoTrackManual'),
          memberLabel: r.defaultMember ? memberName(r.defaultMember) : t('noMember'),
          ignoreSummary: [
            r.ignore?.ignoreAuthors?.length ? `忽略作者:${r.ignore.ignoreAuthors.join(',')}` : '',
            r.ignore?.ignorePatterns?.length ? `忽略规则:${r.ignore.ignorePatterns.length}条` : '',
          ].filter(Boolean).join(' · '),
        }));
        st._repos = board?.repos ?? [];
        st._hubId = hubId;

        const showPrs = tab === 'prs';
        const showIssues = tab === 'issues';
        const showTracking = tab === 'tracking';
        const showRepos = tab === 'repos';
        const showBoardFilters = showPrs || showIssues;

        const repoOptions = [
          { v: 'all', label: t('allRepos') },
          ...(board?.scopedRepos ?? []).map((r) => ({ v: r, label: r })),
        ];
        const stateList = showPrs ? PR_STATES : ISSUE_STATES;
        const stateOptions = [
          { v: 'all', label: t('allStates') },
          ...stateList.map((s) => ({ v: s, label: stateLabel(s) })),
        ];

        const prGroups = (board?.prGroups ?? []).map((g) => ({
          title: `${stateLabel(g.state)}（${g.items.length}）`,
          items: g.items.map((item) => decorateRow(item, st.selected)),
        }));
        const issueGroups = (board?.issueGroups ?? []).map((g) => ({
          title: `${stateLabel(g.state)}（${g.items.length}）`,
          items: g.items.map((item) => decorateRow(item, st.selected)),
        }));

        const subscriptions = (board?.subscriptions ?? []).map((sub) => ({
          ...sub,
          titleLine: `${sub.kind.toUpperCase()} ${sub.repo}#${sub.number} · ${sub.title}`,
          statusLabel: subLabel(sub.status),
          cursorSummary: `评论游标 #${sub.baseline?.conversationCommentCursor ?? 0}${sub.kind === 'pr' ? ` / 行内 #${sub.baseline?.inlineCommentCursor ?? 0}` : ''}`,
          errorText: sub.lastError?.message || '',
          canRetry: sub.status === 'paused' || sub.status === 'backing_off',
          canStop: sub.status === 'active' || sub.status === 'backing_off' || sub.status === 'paused',
        }));

        const rawDetail = board?.detail;
        let detail = null;
        if (st.selected && rawDetail && rawDetail.subjectKey === st.selected) {
          const extra = (st.extraComments?.[rawDetail.subjectKey]?.[st.surface]) || [];
          const seen = new Set(rawDetail.comments.map((c) => `${c.surface}:${c.id}`));
          const mergedComments = [...rawDetail.comments, ...extra.filter((c) => !seen.has(`${c.surface}:${c.id}`))];
          const nextCursor = st.extraCursor?.[rawDetail.subjectKey]?.[st.surface] !== undefined
            ? st.extraCursor[rawDetail.subjectKey][st.surface]
            : rawDetail.commentsNextCursor;

          const overviewKv = [
            { k: '仓库', v: rawDetail.repo },
            { k: '状态', v: `${stateLabel(rawDetail.boardState)}（GitHub: ${rawDetail.state}）` },
            { k: '作者', v: '@' + rawDetail.author },
            ...(rawDetail.kind === 'pr' ? [
              { k: 'CI 检查', v: rawDetail.ciStatus === 'pass' ? '通过' : rawDetail.ciStatus === 'fail' ? `失败（${rawDetail.ciBlockers}）` : rawDetail.ciStatus },
              { k: '审查结论', v: rawDetail.reviewDecision || '待定' },
              { k: '合并状态', v: rawDetail.mergeableState || '—' },
              { k: '未解决行内讨论', v: String(rawDetail.unresolvedThreads ?? 0) },
            ] : []),
            { k: '活跃跟踪', v: rawDetail.tracking ? '已开启' : '未开启' },
          ];
          detail = {
            ...rawDetail,
            titleLine: `#${rawDetail.number} ${rawDetail.title}`,
            subLine: `${rawDetail.repo} · @${rawDetail.author} · ${stateLabel(rawDetail.boardState)}`,
            commentsTitle: `${t('comments')}（${mergedComments.length}/${rawDetail.commentsTotal}）`,
            comments: mergedComments.map(decorateComment),
            hasMoreComments: !!nextCursor,
            overviewKv,
            events: (rawDetail.events ?? []).map(decorateEvent),
          };
          st._nextCursor = nextCursor;
        }

        const gi = board?.globalIgnore ?? {};
        const globalIgnoreKv = [
          { k: '忽略作者黑名单', v: (gi.ignoreAuthors || []).join(', ') || '（无）' },
          { k: '作者白名单', v: (gi.allowAuthors || []).join(', ') || '（不限）' },
          { k: '忽略 Bot', v: gi.ignoreBots ? `是（放行：${(gi.botAllowlist || []).join(', ') || '无'}）` : '否' },
          { k: '忽略自身回声', v: gi.ignoreSelf ? '是' : '否' },
          { k: '忽略正文正则', v: (gi.ignorePatterns || []).join(' ; ') || '（无）' },
          { k: '忽略事件类型', v: (gi.ignoreEventKinds || []).join(', ') || '（无）' },
        ];

        const counts = board?.counts ?? { prs: 0, issues: 0, activeSubscriptions: 0, pausedSubscriptions: 0 };
        return {
          load,
          pending,
          busy: !!st.busy || !!pending,
          tab,
          showPrs,
          showIssues,
          showTracking,
          showRepos,
          showBoardFilters,
          tabPrsLabel: `${t('tabPrs')} (${counts.prs})`,
          tabIssuesLabel: `${t('tabIssues')} (${counts.issues})`,
          tabTrackingLabel: `${t('tabTracking')} (${counts.activeSubscriptions})`,
          trackingSummary: `活跃 ${counts.activeSubscriptions} 条${counts.pausedSubscriptions ? ` · 暂停待恢复 ${counts.pausedSubscriptions} 条` : ''}`,
          repoFilter: st.repo,
          stateFilter: st.state,
          daysFilter: st.days,
          q: st.q || '',
          surface: st.surface,
          repoOptions,
          stateOptions,
          prGroups,
          issueGroups,
          subscriptions,
          repos,
          globalIgnoreKv,
          banner: st.banner || '',
          bannerTone: st.bannerTone || 'info',
          detailOpen: !!st.selected,
          detail,
          trail: [
            { label: t('title'), act: ui.key('closeDetail') },
            { label: detail ? `#${detail.number} ${detail.title}` : st.selected },
          ],
        };
      },
    },
    actions: {
      selectItem({ subjectKey }) {
        const st = stateFor(HL.topic.id);
        st.selected = subjectKey;
        st.surface = 'all';
        render(true);
      },
      closeDetail() {
        const st = stateFor(HL.topic.id);
        delete st.selected;
        render(true);
      },
      setSurface({ v }) {
        const st = stateFor(HL.topic.id);
        st.surface = v || 'all';
        render(true);
      },
      async loadMoreComments({ subjectKey }) {
        await runBusy(async (st) => {
          const surface = st.surface || 'all';
          const cursor = st._nextCursor;
          if (!cursor) return;
          const qs = new URLSearchParams({ subjectKey, surface, limit: '20', cursor }).toString();
          const page = await ui.request('GET', endpoint('comments?' + qs));
          st.extraComments ||= Object.create(null);
          st.extraComments[subjectKey] ||= Object.create(null);
          st.extraComments[subjectKey][surface] = [
            ...(st.extraComments[subjectKey][surface] || []),
            ...(page.items || []),
          ];
          st.extraCursor ||= Object.create(null);
          st.extraCursor[subjectKey] ||= Object.create(null);
          st.extraCursor[subjectKey][surface] = page.nextCursor;
        });
      },
      async refreshDetail({ subjectKey }) {
        await runBusy(async (st) => {
          const qs = new URLSearchParams({ subjectKey, refresh: 'true' }).toString();
          await ui.request('GET', endpoint('item?' + qs));
          if (st.extraComments?.[subjectKey]) delete st.extraComments[subjectKey];
          if (st.extraCursor?.[subjectKey]) delete st.extraCursor[subjectKey];
        });
      },
      async syncAll() {
        await runBusy(async (st) => {
          await ui.request('POST', endpoint('repos/sync'), {});
          st.banner = '已完成仓库看板同步。';
          st.bannerTone = 'info';
        });
      },
      async syncRepo({ repo }) {
        await runBusy(async (st) => {
          const res = await ui.request('POST', endpoint('repos/sync'), { repo });
          st.banner = res.notModified ? `${repo} 无新变化（304）。` : `${repo} 已同步 ${res.synced} 条记录。`;
          st.bannerTone = 'info';
        });
      },
      async pollNow() {
        await runBusy(async (st) => {
          const res = await ui.request('POST', endpoint('poll'), {});
          st.banner = `已检查 ${res.polled} 条订阅，推送 ${res.delivered} 条新动态。`;
          st.bannerTone = 'info';
        });
      },
      async testConn() {
        await runBusy(async (st) => {
          const res = await ui.request('POST', endpoint('connection-test'), {});
          st.banner = `连接成功：当前账号 @${res.login}（凭据来源：${res.source === 'config' ? '配置 PAT' : '本机 gh CLI'}）。`;
          st.bannerTone = 'info';
        });
      },
      addRepo() {
        const st = stateFor(HL.topic.id);
        openRepoDialog(null, st._hubId || HL.topic.id);
      },
      editRepo({ repo }) {
        const st = stateFor(HL.topic.id);
        const existing = (st._repos || []).find((r) => r.repo === repo);
        openRepoDialog(existing, st._hubId || HL.topic.id);
      },
      async removeRepo({ repo }) {
        await runBusy(async () => {
          await ui.request('POST', endpoint('repos/remove'), { repo });
        });
      },
      openTrackDialog() {
        const st = stateFor(HL.topic.id);
        const firstRepo = st._repos?.[0]?.repo || '';
        ui.dialog({
          title: t('trackSubject'),
          ok: t('startTrack'),
          fields: [
            { id: 'gh-tr-repo', label: t('repoField'), value: firstRepo, req: true },
            { id: 'gh-tr-kind', label: t('kindField'), value: 'pr', options: [['pr', 'PR'], ['issue', 'Issue']] },
            { id: 'gh-tr-num', label: t('numberField'), value: '', req: true },
            { id: 'gh-tr-member', label: t('memberField'), value: '', members: agentMembers(), none: t('noMember') },
            { id: 'gh-tr-step', label: t('nextStepField'), value: '' },
          ],
          on: () => {
            const kind = val('gh-tr-kind') === 'issue' ? 'issue' : 'pr';
            const number = Number(val('gh-tr-num'));
            if (!Number.isSafeInteger(number) || number < 1) throw new Error('请输入有效的正整数编号');
            return hlSave(ui.request('POST', endpoint('track/' + kind), {
              repo: val('gh-tr-repo').trim(),
              number,
              topicId: HL.topic.id,
              memberId: val('gh-tr-member') || undefined,
              nextStep: val('gh-tr-step').trim() || undefined,
            }));
          },
        });
      },
      async trackCurrent({ subjectKey }) {
        const m = /^(pr|issue):([^#]+)#(\d+)$/.exec(subjectKey);
        if (!m) return;
        await runBusy(async (st) => {
          await ui.request('POST', endpoint('track/' + m[1]), {
            repo: m[2],
            number: Number(m[3]),
            topicId: HL.topic.id,
          });
          st.banner = `已开始跟踪 ${m[2]}#${m[3]}。`;
          st.bannerTone = 'info';
        });
      },
      async untrackCurrent({ subjectKey }) {
        await runBusy(async () => {
          await ui.request('POST', endpoint('untrack'), { subjectKey, topicId: HL.topic.id });
        });
      },
      async untrackSub({ id }) {
        await runBusy(async () => {
          await ui.request('POST', endpoint('untrack'), { id });
        });
      },
      async retrySub({ id }) {
        await runBusy(async () => {
          await ui.request('POST', endpoint('retry'), { id, pollNow: true });
        });
      },
      changeState({ subjectKey, kind, current }) {
        const list = kind === 'pr' ? PR_STATES : ISSUE_STATES;
        ui.dialog({
          title: t('changeState'),
          ok: tc('common.save'),
          fields: [
            {
              id: 'gh-item-state',
              label: t('changeState'),
              value: current || '',
              options: [['', '自动派生'], ...list.map((s) => [s, stateLabel(s)])],
            },
          ],
          on: () => {
            const v = val('gh-item-state');
            return hlSave(ui.request('POST', endpoint('item-state'), {
              subjectKey,
              boardState: v || null,
            }));
          },
        });
      },
      async discuss({ subjectKey }) {
        await runBusy(async () => {
          const res = await ui.request('POST', endpoint('discuss'), { subjectKey });
          if (res?.topicId) await A.hlTopic({ id: res.topicId });
        });
      },
      linkTopic({ subjectKey }) {
        const st = stateFor(HL.topic.id);
        ui.dialog({
          title: t('linkTopic'),
          ok: tc('common.save'),
          fields: [
            {
              id: 'gh-link-topic',
              label: t('topicField'),
              req: true,
              options: [['', t('topicField')], ...topicOptions(st._hubId || HL.topic.id)],
            },
          ],
          on: () => {
            const target = val('gh-link-topic');
            return target ? hlSave(ui.request('POST', endpoint('link-topic'), { subjectKey, topicId: target })) : false;
          },
        });
      },
    },
  };
}
