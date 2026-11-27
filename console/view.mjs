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
  const ALL_STATES = ['has_conflict', 'needs_review', 'unreplied', 'in_review', 'discussing', 'awaiting_external', 'accepted', 'merged', 'closed'];
  const stateLabel = (s) => t('state_' + s) || s;

  function ruleSummary(label, rule) {
    if (!rule?.enabled) return `${label}:关`;
    const who = rule.mentionMode === 'mention_only'
      ? `仅@${(rule.mentionAccounts || []).join(',') || '我'}`
      : '全部';
    const mode = rule.notifyMode === 'digest'
      ? `聚合(${rule.digestMinutes}分/${rule.digestMaxItems}条)`
      : '立即';
    const route = rule.topicMode === 'new_topic' ? '新主题' : '关联主题';
    return `${label}:${route}·${who}·${mode}`;
  }

  function decorateRow(item, selectedKey) {
    const kindPrefix = item.kind === 'pr' ? 'PR' : 'Issue';
    const ciLabel = item.kind === 'pr' && item.ciStatus && item.ciStatus !== 'unknown'
      ? (item.ciStatus === 'pass' ? 'CI ✓' : item.ciStatus === 'fail' ? `CI ✗(${item.ciBlockers || 1})` : 'CI …')
      : '';
    const ciTone = item.ciStatus === 'fail' ? 'danger' : '';
    const reviewLabel = item.reviewDecision === 'APPROVED' ? 'Approved'
      : item.reviewDecision === 'CHANGES_REQUESTED' ? 'Changes requested' : '';
    const reviewTone = item.reviewDecision === 'CHANGES_REQUESTED' ? 'warn' : '';
    const tr = item.tracking;
    const trackingSummary = tr
      ? `跟踪: ${tr.topicTitle}${tr.memberId ? ' · ' + memberName(tr.memberId) : ''}${tr.status === 'paused' ? '（暂停）' : tr.status === 'backing_off' ? '（退避）' : ''}`
      : '';
    return {
      ...item,
      titleLine: `[${kindPrefix} #${item.number}] ${item.title}`,
      stateBadge: stateLabel(item.boardState),
      ciLabel,
      ciTone,
      reviewLabel,
      reviewTone,
      trackingSummary,
      trackingTopicId: tr?.topicId || '',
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

  function dialogFieldVal(id, fallback = '') {
    const el = document.getElementById(id);
    if (el) return el.type === 'checkbox' ? el.checked : el.value;
    const f = (S.dialog?.fields || []).find((x) => x.id === id);
    if (!f) return fallback;
    return f.check ? !!f.checked : (f.value ?? fallback);
  }

  function openRepoDialog(existing, hubId, defaultTopicId, selfLogin, defaultIgnore) {
    const isEdit = !!existing;
    const ir = existing?.issueRule ?? {
      enabled: false, topicMode: 'repo_topic', defaultMember: '', mentionMode: 'all',
      mentionAccounts: selfLogin ? [selfLogin] : [], notifyMode: 'immediate', digestMinutes: 30, digestMaxItems: 10,
    };
    const pr = existing?.prRule ?? {
      enabled: false, topicMode: 'repo_topic', defaultMember: '', mentionMode: 'mention_only',
      mentionAccounts: selfLogin ? [selfLogin] : [], notifyMode: 'immediate', digestMinutes: 30, digestMaxItems: 10,
    };
    const ig = existing?.ignore ?? defaultIgnore ?? {};
    const members = agentMembers();
    const topics = [['', t('globalTopic')], ...topicOptions(hubId)];
    const initTopic = existing ? (existing.topicId === hubId ? '' : existing.topicId) : (defaultTopicId === hubId ? '' : defaultTopicId);
    const fallbackAccounts = selfLogin || '';

    ui.dialog({
      title: t(isEdit ? 'editRepo' : 'addRepo'),
      ok: tc(isEdit ? 'common.save' : 'common.add'),
      wide: true,
      panes: {
        cur: 'basic',
        items: [
          { v: 'basic', label: '基础' },
          { v: 'issue', label: '新增 Issue' },
          { v: 'pr', label: '新增 PR' },
          { v: 'ignore', label: '过滤与忽略' },
        ],
      },
      fields: [
        // Basic pane
        {
          pane: 'basic', id: 'gh-r-repo', label: '仓库地址', value: existing?.repo || '', req: true,
          disabled: isEdit, mono: true,
          placeholder: 'owner/repo 或 https://github.com/owner/repo（例如 mindfn/hostlet）',
          foot: '支持 owner/repo 或完整 GitHub 仓库链接；自动复用本机 gh 登录或插件令牌。',
          links: [{ label: '测试连接', act: 'plugin:github/testRepoConn' }],
        },
        { pane: 'basic', id: 'gh-r-topic', label: '关联主题', value: initTopic, options: topics },
        { pane: 'basic', id: 'gh-r-enabled', check: '启用该仓库同步与跟踪', checked: existing ? existing.enabled : true },

        // Issue auto-track pane
        { pane: 'issue', id: 'gh-i-en', check: '启用 Tracking 新增 Issue', checked: !!ir.enabled },
        {
          pane: 'issue', id: 'gh-i-tmode', label: '承接主题策略', value: ir.topicMode || 'repo_topic',
          options: [['repo_topic', '使用仓库关联主题'], ['new_topic', '始终新建子主题']],
        },
        { pane: 'issue', id: 'gh-i-mem', label: '默认路由成员', value: ir.defaultMember || '', members, none: t('noMember') },
        {
          pane: 'issue', id: 'gh-i-mmode', label: '触发范围', value: ir.mentionMode || 'all',
          options: [['all', '全部通知（Issue 推荐）'], ['mention_only', '仅 @ 指定账号']],
        },
        {
          pane: 'issue', id: 'gh-i-macct', label: '@ 账号列表（仅@模式生效，逗号分隔）',
          value: (ir.mentionAccounts?.length ? ir.mentionAccounts.join(', ') : fallbackAccounts),
          placeholder: selfLogin ? `${selfLogin}, teammate` : 'github-login',
        },
        {
          pane: 'issue', id: 'gh-i-nmode', label: '通知策略', value: ir.notifyMode || 'immediate',
          options: [['immediate', '立即通知'], ['digest', '延迟与累积通知（节约 Token）']],
        },
        { pane: 'issue', id: 'gh-i-dmin', label: '累积间隔（分钟，5–1440）', type: 'number', min: 5, maxv: 1440, value: String(ir.digestMinutes ?? 30) },
        { pane: 'issue', id: 'gh-i-dmax', label: '累积条数阈值（1–100，达到即推送）', type: 'number', min: 1, maxv: 100, value: String(ir.digestMaxItems ?? 10) },

        // PR auto-track pane
        { pane: 'pr', id: 'gh-p-en', check: '启用 Tracking 新增 PR', checked: !!pr.enabled },
        {
          pane: 'pr', id: 'gh-p-tmode', label: '承接主题策略', value: pr.topicMode || 'repo_topic',
          options: [['repo_topic', '使用仓库关联主题'], ['new_topic', '始终新建子主题']],
        },
        { pane: 'pr', id: 'gh-p-mem', label: '默认路由成员', value: pr.defaultMember || '', members, none: t('noMember') },
        {
          pane: 'pr', id: 'gh-p-mmode', label: '触发范围', value: pr.mentionMode || 'mention_only',
          options: [['mention_only', '仅 @ 指定账号（PR 推荐）'], ['all', '全部通知']],
        },
        {
          pane: 'pr', id: 'gh-p-macct', label: '@ 账号列表（仅@模式生效，逗号分隔）',
          value: (pr.mentionAccounts?.length ? pr.mentionAccounts.join(', ') : fallbackAccounts),
          placeholder: selfLogin ? `${selfLogin}, teammate` : 'github-login',
        },
        {
          pane: 'pr', id: 'gh-p-nmode', label: '通知策略', value: pr.notifyMode || 'immediate',
          options: [['immediate', '立即通知'], ['digest', '延迟与累积通知（节约 Token）']],
        },
        { pane: 'pr', id: 'gh-p-dmin', label: '累积间隔（分钟，5–1440）', type: 'number', min: 5, maxv: 1440, value: String(pr.digestMinutes ?? 30) },
        { pane: 'pr', id: 'gh-p-dmax', label: '累积条数阈值（1–100，达到即推送）', type: 'number', min: 1, maxv: 100, value: String(pr.digestMaxItems ?? 10) },

        // Repo-level ignore pane
        { pane: 'ignore', id: 'gh-ig-block', label: '忽略作者黑名单（逗号分隔，优先）', value: (ig.ignoreAuthors || []).join(', '), placeholder: 'spam-user, bot-name' },
        { pane: 'ignore', id: 'gh-ig-allow', label: '仅接收作者白名单（留空不限）', value: (ig.allowAuthors || []).join(', ') },
        { pane: 'ignore', id: 'gh-ig-bots', check: '忽略 Bot 账号', checked: ig.ignoreBots !== false },
        { pane: 'ignore', id: 'gh-ig-ballow', label: '放行的 Bot 白名单（逗号分隔）', value: (ig.botAllowlist || []).join(', '), placeholder: 'chatgpt-codex-connector[bot]' },
        { pane: 'ignore', id: 'gh-ig-self', check: '忽略当前账号自身回声', checked: ig.ignoreSelf !== false },
        { pane: 'ignore', id: 'gh-ig-pat', label: '忽略正文正则（逗号或换行分隔）', value: (ig.ignorePatterns || []).join(', '), placeholder: '^@(codex|copilot)\\s+review$' },
      ],
      on: () => {
        const splitCsv = (v) => String(v || '').split(/[\s,]+/).filter(Boolean);
        const splitPat = (v) => String(v || '').split(/[\r\n,]+/).map((s) => s.trim()).filter(Boolean);
        const repo = String(dialogFieldVal('gh-r-repo')).trim();
        const topicId = String(dialogFieldVal('gh-r-topic') || '') || hubId;
        const enabled = Boolean(dialogFieldVal('gh-r-enabled', true));
        const issueRule = {
          enabled: Boolean(dialogFieldVal('gh-i-en', false)),
          topicMode: String(dialogFieldVal('gh-i-tmode', 'repo_topic')),
          defaultMember: String(dialogFieldVal('gh-i-mem', '')) || null,
          mentionMode: String(dialogFieldVal('gh-i-mmode', 'all')),
          mentionAccounts: splitCsv(dialogFieldVal('gh-i-macct', '')),
          notifyMode: String(dialogFieldVal('gh-i-nmode', 'immediate')),
          digestMinutes: Number(dialogFieldVal('gh-i-dmin', 30)) || 30,
          digestMaxItems: Number(dialogFieldVal('gh-i-dmax', 10)) || 10,
        };
        const prRule = {
          enabled: Boolean(dialogFieldVal('gh-p-en', false)),
          topicMode: String(dialogFieldVal('gh-p-tmode', 'repo_topic')),
          defaultMember: String(dialogFieldVal('gh-p-mem', '')) || null,
          mentionMode: String(dialogFieldVal('gh-p-mmode', 'mention_only')),
          mentionAccounts: splitCsv(dialogFieldVal('gh-p-macct', '')),
          notifyMode: String(dialogFieldVal('gh-p-nmode', 'immediate')),
          digestMinutes: Number(dialogFieldVal('gh-p-dmin', 30)) || 30,
          digestMaxItems: Number(dialogFieldVal('gh-p-dmax', 10)) || 10,
        };
        const ignore = {
          ignoreAuthors: splitCsv(dialogFieldVal('gh-ig-block', '')),
          allowAuthors: splitCsv(dialogFieldVal('gh-ig-allow', '')),
          ignoreBots: Boolean(dialogFieldVal('gh-ig-bots', true)),
          botAllowlist: splitCsv(dialogFieldVal('gh-ig-ballow', '')),
          ignoreSelf: Boolean(dialogFieldVal('gh-ig-self', true)),
          ignorePatterns: splitPat(dialogFieldVal('gh-ig-pat', '')),
        };
        return hlSave(ui.request('POST', endpoint('repos'), {
          repo, topicId, enabled, issueRule, prRule, ignore, syncNow: !isEdit,
        }));
      },
    });
  }

  async function runBusy(fn) {
    const st = stateFor(HL.topic.id);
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

  function searchProps(key, scopedRepos) {
    return {
      key,
      inputId: 'gh-board-search',
      placeholder: t('searchBoard'),
      types: [
        {
          id: 'repo',
          label: t('filterRepo'),
          icon: 'github',
          values: scopedRepos.map((r) => ({ id: r.repo, label: r.repo })),
        },
        {
          id: 'kind',
          label: t('filterKind'),
          icon: 'filter',
          values: [
            { id: 'pr', label: t('kindPr') },
            { id: 'issue', label: t('kindIssue') },
          ],
        },
        {
          id: 'state',
          label: t('filterState'),
          icon: 'filter',
          values: ALL_STATES.map((s) => ({ id: s, label: stateLabel(s) })),
        },
        {
          id: 'tracked',
          label: t('filterTracked'),
          icon: 'chat',
          values: [
            { id: 'tracked', label: t('trackedYes') },
            { id: 'untracked', label: t('trackedNo') },
          ],
        },
      ],
    };
  }

  return {
    models: {
      workbench() {
        const topicId = HL.topic.id;
        const st = stateFor(topicId);
        const tab = st.tab === 'repos' ? 'repos' : 'board';
        const showRepos = tab === 'repos';
        const allTopics = hlTopicViewSpec(topicId)?.args?.defaultScope === 'all';
        const key = `github:${topicId}:board`;
        const { q, conds } = labelSearchValue(key, { defaultScope: allTopics ? false : 'topic' });
        const condMap = Object.fromEntries(conds.map(({ type, id }) => [type, id]));
        const scope = condMap.scope ?? (allTopics ? 'all' : 'topic');
        const repo = condMap.repo ?? (st.quickRepo && st.quickRepo !== 'all' ? st.quickRepo : 'all');

        Object.assign(st, {
          tab,
          scope,
          repo,
          kind: condMap.kind || '',
          state: condMap.state || 'all',
          tracked: condMap.tracked || 'all',
          q: q.trim(),
          surface: st.surface || 'all',
          commentLimit: st.commentLimit || 20,
        });

        const { board, load, pending } = VM.plugin('github', { board: 'board' });
        const hubId = board?.hubId || topicId;
        const scopedRepos = board?.scopedRepos ?? [];
        st._repos = board?.repos ?? [];
        st._hubId = hubId;
        st._selfLogin = board?.selfLogin || '';
        st._defaultIgnore = board?.defaultIgnore || {};

        const quickRepoOptions = [
          { v: 'all', label: t('allRepos') },
          ...scopedRepos.map((r) => ({ v: r.repo, label: r.repo.split('/')[1] || r.repo })),
        ];

        const groups = (board?.groups ?? []).map((g) => ({
          title: `${stateLabel(g.state)}（${g.items.length}）`,
          items: g.items.map((item) => decorateRow(item, st.selected)),
        }));

        const repos = (board?.repos ?? []).map((r) => ({
          ...r,
          titleLine: r.enabled ? r.repo : `${r.repo}（已暂停）`,
          rulesSummary: `${ruleSummary('Issue', r.issueRule)} · ${ruleSummary('PR', r.prRule)}`,
          toggleLabel: r.enabled ? t('pauseRepo') : t('resumeRepo'),
          nextEnabled: !r.enabled,
        }));

        const rawDetail = board?.detail;
        let detail = null;
        if (st.selected && rawDetail && rawDetail.subjectKey === st.selected) {
          st._detail = rawDetail;
          const extra = (st.extraComments?.[rawDetail.subjectKey]?.[st.surface]) || [];
          const seen = new Set(rawDetail.comments.map((c) => `${c.surface}:${c.id}`));
          const mergedComments = [...rawDetail.comments, ...extra.filter((c) => !seen.has(`${c.surface}:${c.id}`))];
          const nextCursor = st.extraCursor?.[rawDetail.subjectKey]?.[st.surface] !== undefined
            ? st.extraCursor[rawDetail.subjectKey][st.surface]
            : rawDetail.commentsNextCursor;

          const tr = rawDetail.tracking;
          const trackingKv = [
            { k: '看板状态', v: `${stateLabel(rawDetail.boardState)}（GitHub: ${rawDetail.state}）` },
            { k: 'Tracking 归属主题', v: tr ? tr.topicTitle : '未跟踪（点击编辑可手动绑定）' },
            { k: '负责成员', v: tr?.memberId ? memberName(tr.memberId) : '—' },
            { k: '备注', v: tr?.note || '—' },
            ...(tr ? [{
              k: '跟踪状态',
              v: tr.status === 'active' ? '跟踪中'
                : tr.status === 'backing_off' ? `退避重试中（${tr.lastError?.message || ''}）`
                : tr.status === 'paused' ? `已暂停（${tr.lastError?.message || ''}）`
                : '已结束',
            }] : []),
            ...(rawDetail.kind === 'pr' ? [
              { k: 'CI 检查', v: rawDetail.ciStatus === 'pass' ? '通过' : rawDetail.ciStatus === 'fail' ? `失败（${rawDetail.ciBlockers}）` : rawDetail.ciStatus },
              { k: '审查结论', v: rawDetail.reviewDecision || '待定' },
              { k: '合并状态', v: rawDetail.mergeableState || '—' },
              { k: '未解决行内讨论', v: String(rawDetail.unresolvedThreads ?? 0) },
            ] : []),
          ];

          detail = {
            ...rawDetail,
            titleLine: `[${rawDetail.kind === 'pr' ? 'PR' : 'Issue'} #${rawDetail.number}] ${rawDetail.title}`,
            subLine: `${rawDetail.repo} · @${rawDetail.author} · ${stateLabel(rawDetail.boardState)}`,
            commentsTitle: `${t('comments')}（${mergedComments.length}/${rawDetail.commentsTotal}）`,
            comments: mergedComments.map(decorateComment),
            hasMoreComments: !!nextCursor,
            trackingKv,
            trackingTopicId: tr?.topicId || '',
            canRetry: tr?.status === 'paused' || tr?.status === 'backing_off',
            events: (rawDetail.events ?? []).map(decorateEvent),
          };
          st._nextCursor = nextCursor;
        }

        const management = showRepos && board?.management ? {
          schedule: { task: board.management.task, label: t('schedule'), empty: t('scheduleMissing') },
        } : undefined;

        return {
          load,
          pending,
          busy: !!st.busy || !!pending,
          tab,
          showRepos,
          tabBoardLabel: `${t('tabBoard')} (${board?.totalItems ?? 0})`,
          tabReposLabel: `${t('tabRepos')} (${repos.length})`,
          quickRepo: repo,
          quickRepoOptions,
          search: searchProps(key, scopedRepos),
          groups,
          repos,
          management,
          surface: st.surface,
          banner: st.banner || '',
          bannerTone: st.bannerTone || 'info',
          detailOpen: !!st.selected,
          detail,
          trail: [
            { label: t('tabBoard'), act: ui.key('closeDetail') },
            { label: detail ? `#${detail.number} ${detail.title}` : st.selected },
          ],
        };
      },
    },
    actions: {
      pickQuickRepo({ v }) {
        const st = stateFor(HL.topic.id);
        st.quickRepo = v || 'all';
        render(true);
      },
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
          const res = await ui.request('POST', endpoint('sync'), {});
          const synced = res?.repos?.items ?? res?.repos?.synced ?? 0;
          const delivered = (res?.tracking?.delivered ?? 0) + (res?.flushedDigests ?? 0);
          st.banner = `同步完成：更新 ${synced} 条 PR/Issue，推送 ${delivered} 条动态。`;
          st.bannerTone = 'info';
        });
      },
      async testRepoConn() {
        const repo = String(dialogFieldVal('gh-r-repo', '')).trim();
        try {
          const res = await ui.request('POST', endpoint('connection-test'), repo ? { repo } : {});
          const msg = res.repo
            ? `连接成功：@${res.login} 可访问 ${res.repo.fullName}${res.repo.private ? '（私有）' : '（公开）'}`
            : `连接成功：当前账号 @${res.login}（${res.source === 'config' ? '配置 PAT' : '本机 gh'}）`;
          const field = (S.dialog?.fields || []).find((f) => f.id === 'gh-r-repo');
          if (field) {
            field.foot = msg;
            field.footTone = 'ok';
            render(true);
          }
        } catch (error) {
          const field = (S.dialog?.fields || []).find((f) => f.id === 'gh-r-repo');
          if (field) {
            field.foot = '连接失败：' + (error?.message || String(error));
            field.footTone = 'danger';
            render(true);
          }
        }
      },
      addRepo() {
        const st = stateFor(HL.topic.id);
        openRepoDialog(null, st._hubId || HL.topic.id, HL.topic.id, st._selfLogin, st._defaultIgnore);
      },
      editRepo({ repo }) {
        const st = stateFor(HL.topic.id);
        const existing = (st._repos || []).find((r) => r.repo === repo);
        openRepoDialog(existing, st._hubId || HL.topic.id, HL.topic.id, st._selfLogin, st._defaultIgnore);
      },
      async toggleRepo({ repo, enabled }) {
        await runBusy(async () => {
          await ui.request('POST', endpoint('repos'), { repo, enabled: Boolean(enabled), syncNow: false });
        });
      },
      async deleteRepo({ repo }) {
        await runBusy(async () => {
          await ui.request('POST', endpoint('repos/delete'), { repo });
        });
      },
      openRegisterDialog() {
        const st = stateFor(HL.topic.id);
        const firstRepo = st._repos?.[0]?.repo || '';
        const hubId = st._hubId || HL.topic.id;
        ui.dialog({
          title: t('addTrackItem'),
          ok: tc('common.save'),
          fields: [
            { id: 'gh-reg-repo', label: '仓库', value: firstRepo, req: true, mono: true, placeholder: 'owner/repo（例如 mindfn/hostlet）' },
            { id: 'gh-reg-kind', label: '类型', value: 'pr', options: [['pr', 'PR'], ['issue', 'Issue']] },
            { id: 'gh-reg-num', label: '编号', type: 'number', min: 1, value: '', req: true },
            {
              id: 'gh-reg-topic', label: 'Tracking 归属主题',
              value: HL.topic.id === hubId ? '' : HL.topic.id,
              options: [['', t('globalTopic')], ['__new__', '＋ 新建专属子主题'], ...topicOptions(hubId)],
            },
            { id: 'gh-reg-mem', label: '负责成员', value: '', members: agentMembers(), none: t('noMember') },
            { id: 'gh-reg-note', label: '备注', value: '', placeholder: '可选，跟踪目标或下一步说明' },
          ],
          on: () => {
            const number = Number(val('gh-reg-num'));
            if (!Number.isSafeInteger(number) || number < 1) throw new Error('请输入有效的正整数编号');
            const topicChoice = val('gh-reg-topic');
            return hlSave(ui.request('POST', endpoint('item'), {
              repo: val('gh-reg-repo').trim(),
              kind: val('gh-reg-kind') === 'issue' ? 'issue' : 'pr',
              number,
              tracking: true,
              createTopic: topicChoice === '__new__',
              topicId: topicChoice === '__new__' ? undefined : (topicChoice || hubId),
              memberId: val('gh-reg-mem') || null,
              note: val('gh-reg-note').trim() || null,
            }));
          },
        });
      },
      editItemDialog({ subjectKey }) {
        const st = stateFor(HL.topic.id);
        const item = st._detail;
        if (!item || item.subjectKey !== subjectKey) return;
        const hubId = st._hubId || HL.topic.id;
        const tr = item.tracking;
        const stateList = item.kind === 'pr' ? PR_STATES : ISSUE_STATES;
        ui.dialog({
          title: t('editTracking'),
          ok: tc('common.save'),
          fields: [
            { id: 'gh-ed-track', check: '开启 Tracking（最多归属一个主题）', checked: !!tr },
            {
              id: 'gh-ed-topic', label: '归属主题',
              value: tr ? (tr.topicId === hubId ? '' : tr.topicId) : (HL.topic.id === hubId ? '' : HL.topic.id),
              options: [['', t('globalTopic')], ['__new__', '＋ 新建专属子主题'], ...topicOptions(hubId)],
            },
            { id: 'gh-ed-mem', label: '负责成员', value: tr?.memberId || '', members: agentMembers(), none: t('noMember') },
            { id: 'gh-ed-note', label: '备注信息', value: tr?.note || '', area: true, rows: 3, placeholder: '记录跟进重点、阻塞原因或交接说明' },
            {
              id: 'gh-ed-state', label: '看板状态', value: item.manualBoardState || '',
              options: [['', '自动派生'], ...stateList.map((s) => [s, stateLabel(s)])],
            },
          ],
          on: () => {
            const on = Boolean(dialogFieldVal('gh-ed-track', false));
            const topicChoice = String(dialogFieldVal('gh-ed-topic', ''));
            const boardState = String(dialogFieldVal('gh-ed-state', '')) || null;
            const body = { subjectKey, boardState, tracking: on };
            if (on) {
              if (topicChoice === '__new__') body.createTopic = true;
              else body.topicId = topicChoice || hubId;
              body.memberId = String(dialogFieldVal('gh-ed-mem', '')) || null;
              body.note = String(dialogFieldVal('gh-ed-note', '')).trim() || null;
            }
            return hlSave(ui.request('POST', endpoint('item'), body));
          },
        });
      },
      async retryItem({ subjectKey }) {
        await runBusy(async () => {
          await ui.request('POST', endpoint('item'), { subjectKey, retry: true });
        });
      },
    },
  };
}
