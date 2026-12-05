export default function (ui) {
  const t = ui.t;
  const endpoint = (path) => '/api/plugins/github/' + path;
  const stateFor = (topicId) => (S.plug.github ||= Object.create(null))[topicId] ||= Object.create(null);
  const memberName = (id) => HL.members.find((m) => m.id === id)?.name ?? id;
  const agentMembers = () => HL.members.filter((m) => m.enabled && m.kind === 'agent').map((m) => m.id);
  const topicOptions = (hubId) => hlTopicCatalog()
    .filter((topic) => topic.id !== hubId && topic.archivedAt == null)
    .map((topic) => [topic.id, hlTopicPath(topic.id).map((s) => s.title).join(' › ')]);

  const PR_STATES = ['open', 'draft', 'merged', 'closed'];
  const ISSUE_STATES = ['open', 'closed'];
  const stateLabel = (s) => t('state_' + s) || s;

  // Holds live form draft for dynamic oneOf / Toggle dialogs.
  let repoForm = null;
  let itemForm = null;

  const inboxPolicyToBool = (mode) => (mode === 'on' ? true : mode === 'off' ? false : null);
  const boolToInboxPolicy = (value) => (value === true ? 'on' : value === false ? 'off' : 'inherit');

  function resolveTopicInboxInherit(targetTopicId, hubId, inboxNotices) {
    const global = inboxNotices?.global !== false;
    if (!targetTopicId || targetTopicId === hubId) {
      return { source: 'global', enabled: global };
    }
    const overrideMap = new Map((inboxNotices?.topicOverrides || []).map((row) => [row.topicId, row.enabled]));
    const lineage = hlTopicPath(targetTopicId);
    const ids = lineage.length ? lineage.map((node) => node.id).reverse() : [targetTopicId];
    for (const id of ids) {
      if (id === hubId) continue;
      if (overrideMap.has(id)) {
        return { source: 'topic', enabled: overrideMap.get(id) };
      }
    }
    return { source: 'global', enabled: global };
  }

  function formatInheritedInbox(inherited) {
    const stateText = t(inherited.enabled ? 'inboxStateOn' : 'inboxStateOff');
    if (inherited.source === 'repo_rule') return t('inboxInheritRepo', stateText);
    if (inherited.source === 'topic' || inherited.source === 'ancestor_topic') return t('inboxInheritTopic', stateText);
    return t('inboxInheritGlobal', stateText);
  }

  function resolveItemInboxInherit(f) {
    if (f.repoRuleInbox === true || f.repoRuleInbox === false) {
      return { source: 'repo_rule', enabled: f.repoRuleInbox };
    }
    const targetTopicId = f.edTopic === '__new__'
      ? f.newTopicParent
      : (f.edTopic || '');
    return resolveTopicInboxInherit(targetTopicId, f.hubId, f.inboxNotices);
  }

  function itemInboxInheritLabel(f) {
    return formatInheritedInbox(resolveItemInboxInherit(f));
  }

  function repoInboxInheritLabel(f, mode, topicId) {
    const targetTopicId = mode === 'linked_topic' ? (topicId || '') : '';
    return formatInheritedInbox(resolveTopicInboxInherit(targetTopicId, f.hubId, f.inboxNotices));
  }

  function formatTrackingInbox(tracking) {
    if (!tracking) return '—';
    if (tracking.sendInboxNotices === true) return t('inboxOn');
    if (tracking.sendInboxNotices === false) return t('inboxOff');
    const inherited = tracking.inheritedInboxNotices;
    return formatInheritedInbox(
      inherited || { source: 'global', enabled: tracking.effectiveInboxNotices !== false },
    );
  }

  function ruleSummary(label, rule) {
    if (!rule?.enabled) return `${label}:关`;
    const who = rule.mentionMode === 'mention_only'
      ? `仅@${(rule.mentionAccounts || []).join(',') || '我'}`
      : '全部';
    const mode = rule.notifyMode === 'digest'
      ? `聚合(${rule.digestMinutes}分/${rule.digestMaxItems}条)`
      : '立即';
    const route = rule.topicMode === 'new_topic' ? '新主题' : '关联主题';
    const reply = rule.autoReply ? '·自动回复' : '';
    const inbox = rule.sendInboxNotices === true ? '·收件箱开' : rule.sendInboxNotices === false ? '·收件箱关' : '';
    return `${label}:${route}·${who}·${mode}${reply}${inbox}`;
  }

  function decorateRow(item, selectedKey) {
    const kindPrefix = item.kind === 'pr' ? 'PR' : 'Issue';
    const tr = item.tracking;
    const trackingSummary = tr
      ? `跟踪: ${tr.topicTitle}${tr.memberId ? ' · ' + memberName(tr.memberId) : ''}${tr.status === 'paused' ? '（暂停）' : tr.status === 'backing_off' ? '（退避）' : ''}`
      : '';
    return {
      ...item,
      titleLine: `[${kindPrefix} #${item.number}] ${item.title}`,
      authorLabel: `@${item.author}`,
      stateBadge: stateLabel(item.state),
      commentLabel: t('commentCount', item.commentCount),
      trackingSummary,
      // Only show jump-to-topic button when the item has a bound topic.
      trackingTopicId: tr?.topicId || '',
      selected: item.subjectKey === selectedKey,
    };
  }

  function decorateEvent(e) {
    return {
      ...e,
      deliveryLabel: e.delivered ? '已通知' : `已忽略（${e.ignoredReason || '规则'}）`,
    };
  }

  function toggleField({ pane, id, label, help, value, scope }) {
    return {
      ...(pane ? { pane } : {}),
      id,
      label,
      ...(help ? { help } : {}),
      control: {
        type: 'switch',
        value: !!value,
        act: scope === 'item' ? 'plugin:github/itemToggle' : 'plugin:github/repoToggle',
        args: { k: id },
        label,
      },
    };
  }

  function segField({ pane, id, label, help, value, options }) {
    return {
      ...(pane ? { pane } : {}),
      id,
      label,
      ...(help ? { help } : {}),
      control: {
        type: 'seg',
        value,
        act: 'plugin:github/repoSet',
        args: { k: id },
        options: options.map(([v, lbl]) => ({ v, label: lbl })),
      },
    };
  }

  function syncFormFromDialog(keys, target) {
    if (S.dialog?.fields) {
      const keySet = new Set(keys);
      for (const f of S.dialog.fields) {
        if (f.id && keySet.has(f.id) && f.value !== undefined) {
          target[f.id] = f.value;
        }
      }
    }
    for (const k of keys) {
      const el = document.getElementById(k);
      if (el && el.type !== 'checkbox') target[k] = el.value;
    }
  }

  function syncRepoFormFromDom() {
    if (!repoForm) return;
    syncFormFromDialog([
      'repo', 'igBlock', 'igAllow', 'igBotAllow', 'igPat', 'igMentionAccts',
      'iTopic', 'iMem', 'iInbox', 'iMacct', 'iDmin', 'iDmax',
      'pTopic', 'pMem', 'pInbox', 'pMacct', 'pDmin', 'pDmax',
    ], repoForm);
  }

  function buildRepoFields(f) {
    const members = agentMembers();
    const topics = [['', t('globalTopic')], ...topicOptions(f.hubId)];
    const selfHint = f.selfLogin ? `${f.selfLogin}, teammate` : 'github-login';

    const fields = [
      // Repo address and default filters
      {
        pane: 'basic', id: 'repo', label: '仓库地址', value: f.repo, req: true,
        disabled: f.isEdit, mono: true,
        placeholder: 'https://github.com/xx/xxx.git',
        foot: f.connFoot || '支持完整仓库地址或 owner/repo；自动复用本机 gh 登录或插件令牌。',
        ...(f.connTone ? { footTone: f.connTone } : {}),
        links: [{ label: '测试连接', act: 'plugin:github/testRepoConn' }],
      },
      toggleField({
        pane: 'basic', id: 'igOnlyMention', label: '只看 @ 指定账号',
        help: '作为本仓库下单个 Issue / PR 评论过滤的默认值，单个条目可在编辑页独立调整。',
        value: f.igOnlyMention, scope: 'repo',
      }),
      ...(f.igOnlyMention ? [{
        pane: 'basic', id: 'igMentionAccts', label: '@ 账号列表（逗号分隔）',
        value: f.igMentionAccts, placeholder: selfHint,
      }] : []),
      toggleField({ pane: 'basic', id: 'igBots', label: '忽略 Bot 账号', value: f.igBots, scope: 'repo' }),
      ...(f.igBots ? [{
        pane: 'basic', id: 'igBotAllow', label: '放行的 Bot 白名单（逗号分隔）',
        value: f.igBotAllow, placeholder: 'chatgpt-codex-connector[bot]',
      }] : []),
      toggleField({ pane: 'basic', id: 'igSelf', label: '忽略当前账号自身回声', value: f.igSelf, scope: 'repo' }),
      { pane: 'basic', id: 'igBlock', label: '忽略作者黑名单（逗号分隔，优先）', value: f.igBlock, placeholder: 'spam-user' },
      { pane: 'basic', id: 'igAllow', label: '仅接收作者白名单（留空不限）', value: f.igAllow },
      { pane: 'basic', id: 'igPat', label: '忽略正文正则（逗号或换行分隔）', value: f.igPat, placeholder: '^@(codex|copilot)\\s+review$' },

      // Pane 2: Issue 通知 (newly opened Issues)
      toggleField({
        pane: 'issue', id: 'iEn', label: 'Tracking Issue',
        help: '开启后，仓库出现新增 Issue 时自动按以下规则通知并建立跟踪。',
        value: f.iEn, scope: 'repo',
      }),
      ...(f.iEn ? [
        segField({
          pane: 'issue', id: 'iTmode', label: '路由方式', value: f.iTmode,
          options: [['linked_topic', '关联主题'], ['new_topic', '始终新建主题']],
        }),
        ...(f.iTmode === 'linked_topic' ? [{
          pane: 'issue', id: 'iTopic', label: '关联主题', value: f.iTopic, options: topics,
        }] : []),
        { pane: 'issue', id: 'iMem', label: '默认路由成员', value: f.iMem, members, none: t('noMember') },
        {
          pane: 'issue', id: 'iInbox', label: t('inboxNotices'), value: f.iInbox,
          options: [
            ['inherit', repoInboxInheritLabel(f, f.iTmode, f.iTopic)],
            ['on', t('inboxOn')],
            ['off', t('inboxOff')],
          ],
        },
        segField({
          pane: 'issue', id: 'iMmode', label: '触发范围', value: f.iMmode,
          options: [['all', '全部通知'], ['mention_only', '仅 @ 指定账号']],
        }),
        ...(f.iMmode === 'mention_only' ? [{
          pane: 'issue', id: 'iMacct', label: '@ 账号列表（逗号分隔）', value: f.iMacct, placeholder: selfHint,
        }] : []),
        segField({
          pane: 'issue', id: 'iNmode', label: '通知策略', value: f.iNmode,
          options: [['immediate', '立即通知'], ['digest', '延迟与累积通知']],
        }),
        ...(f.iNmode === 'digest' ? [
          { pane: 'issue', id: 'iDmin', label: '累积间隔（分钟，5–1440）', type: 'number', min: 5, maxv: 1440, value: f.iDmin },
          { pane: 'issue', id: 'iDmax', label: '累积条数阈值（1–100，达到即推送）', type: 'number', min: 1, maxv: 100, value: f.iDmax },
        ] : []),
        toggleField({
          pane: 'issue', id: 'iAutoReply', label: '自动回复',
          help: '通知负责成员时，要求评估并在 GitHub 做出合适回复。',
          value: f.iAutoReply, scope: 'repo',
        }),
      ] : []),

      // Pane 3: PR 通知 (newly opened PRs)
      toggleField({
        pane: 'pr', id: 'pEn', label: 'Tracking PR',
        help: '开启后，仓库出现新增 PR 时自动按以下规则通知并建立跟踪。',
        value: f.pEn, scope: 'repo',
      }),
      ...(f.pEn ? [
        segField({
          pane: 'pr', id: 'pTmode', label: '路由方式', value: f.pTmode,
          options: [['linked_topic', '关联主题'], ['new_topic', '始终新建主题']],
        }),
        ...(f.pTmode === 'linked_topic' ? [{
          pane: 'pr', id: 'pTopic', label: '关联主题', value: f.pTopic, options: topics,
        }] : []),
        { pane: 'pr', id: 'pMem', label: '默认路由成员', value: f.pMem, members, none: t('noMember') },
        {
          pane: 'pr', id: 'pInbox', label: t('inboxNotices'), value: f.pInbox,
          options: [
            ['inherit', repoInboxInheritLabel(f, f.pTmode, f.pTopic)],
            ['on', t('inboxOn')],
            ['off', t('inboxOff')],
          ],
        },
        segField({
          pane: 'pr', id: 'pMmode', label: '触发范围', value: f.pMmode,
          options: [['mention_only', '仅 @ 指定账号'], ['all', '全部通知']],
        }),
        ...(f.pMmode === 'mention_only' ? [{
          pane: 'pr', id: 'pMacct', label: '@ 账号列表（逗号分隔）', value: f.pMacct, placeholder: selfHint,
        }] : []),
        segField({
          pane: 'pr', id: 'pNmode', label: '通知策略', value: f.pNmode,
          options: [['immediate', '立即通知'], ['digest', '延迟与累积通知']],
        }),
        ...(f.pNmode === 'digest' ? [
          { pane: 'pr', id: 'pDmin', label: '累积间隔（分钟，5–1440）', type: 'number', min: 5, maxv: 1440, value: f.pDmin },
          { pane: 'pr', id: 'pDmax', label: '累积条数阈值（1–100，达到即推送）', type: 'number', min: 1, maxv: 100, value: f.pDmax },
        ] : []),
        toggleField({
          pane: 'pr', id: 'pAutoReply', label: '自动回复',
          help: '通知负责成员时，要求评估并在 GitHub 做出合适回复。',
          value: f.pAutoReply, scope: 'repo',
        }),
      ] : []),
    ];
    return fields;
  }

  function openRepoDialog(existing, hubId, defaultTopicId, selfLogin, defaultIgnore, inboxNotices) {
    if (!HL_TOPIC_CATALOG) {
      const topicId = HL.topic?.id;
      return hlTopicCatalogRead().then(() => {
        if (HL.topic?.id !== topicId || S.dialog) return;
        openRepoDialog(existing, hubId, defaultTopicId, selfLogin, defaultIgnore, inboxNotices);
      }, ui.fail);
    }
    const isEdit = !!existing;
    const ir = existing?.issueRule ?? {};
    const pr = existing?.prRule ?? {};
    const ig = existing?.ignore ?? defaultIgnore ?? {};
    const initTopic = defaultTopicId === hubId ? '' : defaultTopicId;
    const fallbackAcct = selfLogin || '';

    repoForm = {
      isEdit,
      hubId,
      selfLogin: fallbackAcct,
      inboxNotices: inboxNotices || { global: true, topicOverrides: [] },
      repo: existing?.repo || '',
      connFoot: '',
      connTone: '',
      igOnlyMention: !!ig.onlyMentioned,
      igMentionAccts: (ig.mentionAccounts?.length ? ig.mentionAccounts.join(', ') : fallbackAcct),
      igBots: ig.ignoreBots !== false,
      igBotAllow: (ig.botAllowlist || []).join(', '),
      igSelf: ig.ignoreSelf !== false,
      igBlock: (ig.ignoreAuthors || []).join(', '),
      igAllow: (ig.allowAuthors || []).join(', '),
      igPat: (ig.ignorePatterns || []).join(', '),

      iEn: !!ir.enabled,
      iTmode: ir.topicMode === 'new_topic' ? 'new_topic' : 'linked_topic',
      iTopic: ir.topicId ? (ir.topicId === hubId ? '' : ir.topicId) : initTopic,
      iMem: ir.defaultMember || '',
      iInbox: boolToInboxPolicy(ir.sendInboxNotices ?? null),
      iMmode: ir.mentionMode || 'all',
      iMacct: (ir.mentionAccounts?.length ? ir.mentionAccounts.join(', ') : fallbackAcct),
      iNmode: ir.notifyMode || 'immediate',
      iDmin: String(ir.digestMinutes ?? 30),
      iDmax: String(ir.digestMaxItems ?? 10),
      iAutoReply: !!ir.autoReply,

      pEn: !!pr.enabled,
      pTmode: pr.topicMode === 'new_topic' ? 'new_topic' : 'linked_topic',
      pTopic: pr.topicId ? (pr.topicId === hubId ? '' : pr.topicId) : initTopic,
      pMem: pr.defaultMember || '',
      pInbox: boolToInboxPolicy(pr.sendInboxNotices ?? null),
      pMmode: pr.mentionMode || 'mention_only',
      pMacct: (pr.mentionAccounts?.length ? pr.mentionAccounts.join(', ') : fallbackAcct),
      pNmode: pr.notifyMode || 'immediate',
      pDmin: String(pr.digestMinutes ?? 30),
      pDmax: String(pr.digestMaxItems ?? 10),
      pAutoReply: !!pr.autoReply,
    };

    ui.dialog({
      title: t(isEdit ? 'editRepo' : 'addRepo'),
      ok: tc(isEdit ? 'common.save' : 'common.add'),
      wide: true,
      panes: {
        cur: 'basic',
        items: [
          { v: 'basic', label: t('repoBasic') },
          { v: 'issue', label: 'Issue 通知' },
          { v: 'pr', label: 'PR 通知' },
        ],
      },
      fields: buildRepoFields(repoForm),
      on: () => {
        syncRepoFormFromDom();
        const f = repoForm;
        const splitCsv = (v) => String(v || '').split(/[\s,]+/).filter(Boolean);
        const splitPat = (v) => String(v || '').split(/[\r\n,]+/).map((s) => s.trim()).filter(Boolean);
        return hlSave(ui.request('POST', endpoint('repos'), {
          repo: f.repo.trim(),
          issueRule: {
            enabled: f.iEn,
            topicMode: f.iTmode,
            topicId: f.iTmode === 'linked_topic' ? (f.iTopic || f.hubId) : null,
            defaultMember: f.iMem || null,
            mentionMode: f.iMmode,
            mentionAccounts: splitCsv(f.iMacct),
            notifyMode: f.iNmode,
            digestMinutes: Number(f.iDmin) || 30,
            digestMaxItems: Number(f.iDmax) || 10,
            autoReply: f.iAutoReply,
            sendInboxNotices: inboxPolicyToBool(f.iInbox),
          },
          prRule: {
            enabled: f.pEn,
            topicMode: f.pTmode,
            topicId: f.pTmode === 'linked_topic' ? (f.pTopic || f.hubId) : null,
            defaultMember: f.pMem || null,
            mentionMode: f.pMmode,
            mentionAccounts: splitCsv(f.pMacct),
            notifyMode: f.pNmode,
            digestMinutes: Number(f.pDmin) || 30,
            digestMaxItems: Number(f.pDmax) || 10,
            autoReply: f.pAutoReply,
            sendInboxNotices: inboxPolicyToBool(f.pInbox),
          },
          ignore: {
            onlyMentioned: f.igOnlyMention,
            mentionAccounts: splitCsv(f.igMentionAccts),
            ignoreBots: f.igBots,
            botAllowlist: splitCsv(f.igBotAllow),
            ignoreSelf: f.igSelf,
            ignoreAuthors: splitCsv(f.igBlock),
            allowAuthors: splitCsv(f.igAllow),
            ignorePatterns: splitPat(f.igPat),
          },
          syncNow: !f.isEdit,
        }));
      },
    });
  }

  function syncItemFormFromDom() {
    if (!itemForm) return;
    syncFormFromDialog(['edTopic', 'edMem', 'edInbox', 'edNote', 'edMentionAccts'], itemForm);
  }

  function buildItemFields(f) {
    return [
      toggleField({
        id: 'edTrack', label: '开启 Tracking',
        help: '每个 PR / Issue 最多归属一个主题，保证最多只通知一处且全员可见。',
        value: f.edTrack, scope: 'item',
      }),
      ...(f.edTrack ? [
        {
          id: 'edTopic', label: '关联主题', value: f.edTopic,
          options: [['', t('globalTopic')], ['__new__', '新建专属子主题'], ...topicOptions(f.hubId)],
        },
        { id: 'edMem', label: '负责成员', value: f.edMem, members: agentMembers(), none: t('noMember') },
        {
          id: 'edInbox', label: t('inboxNotices'), value: f.edInbox,
          options: [
            ['inherit', itemInboxInheritLabel(f)],
            ['on', t('inboxOn')],
            ['off', t('inboxOff')],
          ],
        },
        toggleField({
          id: 'edOnlyMention', label: '只看 @ 指定账号的评论',
          help: '可覆盖仓库默认设置，避免无关讨论刷屏。',
          value: f.edOnlyMention, scope: 'item',
        }),
        ...(f.edOnlyMention ? [{
          id: 'edMentionAccts', label: '@ 账号列表（逗号分隔）', value: f.edMentionAccts,
          placeholder: f.selfLogin || 'github-login',
        }] : []),
        toggleField({
          id: 'edAutoReply', label: '自动回复',
          help: '收到动态时要求负责成员评估并回复。',
          value: f.edAutoReply, scope: 'item',
        }),
        { id: 'edNote', label: '备注信息', value: f.edNote, area: true, rows: 3, placeholder: '记录跟进重点、阻塞原因或交接说明' },
      ] : []),
    ];
  }

  function openItemDialog(st, item, registering = false) {
    if (!HL_TOPIC_CATALOG) {
      const topicId = HL.topic?.id;
      return hlTopicCatalogRead().then(() => {
        if (HL.topic?.id !== topicId || S.dialog) return;
        openItemDialog(st, item, registering);
      }, ui.fail);
    }
    const hubId = st._hubId || HL.topic.id;
    const tr = item.tracking;
    const initialTopic = tr?.topicId || HL.topic.id;
    const defaultAccounts = item.repoDefaults?.mentionAccounts;
    const repo = (st._repos || []).find((r) => r.repo?.toLowerCase() === item.repo?.toLowerCase());
    const kindRule = item.kind === 'issue' ? repo?.issueRule : repo?.prRule;
    const defaultRuleTopic = kindRule?.topicId;
    itemForm = {
      hubId,
      selfLogin: st._selfLogin || '',
      inboxNotices: st._inboxNotices || { global: true, topicOverrides: [] },
      repoRuleInbox: kindRule?.enabled ? (kindRule.sendInboxNotices ?? null) : null,
      newTopicParent: defaultRuleTopic || HL.topic.id,
      edTrack: registering || !!tr,
      edTopic: initialTopic === hubId ? '' : initialTopic,
      edMem: tr?.memberId || '',
      edInbox: boolToInboxPolicy(tr?.sendInboxNotices ?? null),
      edOnlyMention: tr?.onlyMentioned ?? !!item.repoDefaults?.onlyMentioned,
      edMentionAccts: (tr?.mentionAccounts?.length ? tr.mentionAccounts : defaultAccounts)?.join(', ') || st._selfLogin || '',
      edAutoReply: !!tr?.autoReply,
      edNote: tr?.note || '',
    };

    ui.dialog({
      title: t(registering ? 'addTrackItem' : 'editTracking'),
      ok: tc('common.save'),
      fields: buildItemFields(itemForm),
      on: () => {
        syncItemFormFromDom();
        const f = itemForm;
        const body = { subjectKey: item.subjectKey, tracking: f.edTrack };
        if (f.edTrack) {
          if (f.edTopic === '__new__') body.createTopic = true;
          else body.topicId = f.edTopic || f.hubId;
          body.memberId = f.edMem || null;
          body.sendInboxNotices = inboxPolicyToBool(f.edInbox);
          body.note = f.edNote.trim() || null;
          body.onlyMentioned = f.edOnlyMention;
          body.mentionAccounts = f.edOnlyMention ? f.edMentionAccts.split(/[\s,]+/).filter(Boolean) : null;
          body.autoReply = f.edAutoReply;
        }
        return hlSave(ui.request('POST', endpoint('item'), body));
      },
    });
  }

  document.addEventListener('change', (e) => {
    if (!S.dialog) return;
    if (itemForm && e.target?.id === 'edTopic') {
      syncItemFormFromDom();
      S.dialog.fields = buildItemFields(itemForm);
      render(true);
    } else if (repoForm && (e.target?.id === 'iTopic' || e.target?.id === 'pTopic')) {
      syncRepoFormFromDom();
      S.dialog.fields = buildRepoFields(repoForm);
      render(true);
    }
  }, { signal: ui.signal });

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

  function searchProps(key, repoOptions, kind) {
    const repoIcon = ui.key('github');
    return {
      key,
      inputId: 'gh-board-search',
      placeholder: t('searchBoard'),
      types: [
        {
          id: 'repo',
          label: t('filterRepo'),
          icon: repoIcon,
          values: repoOptions.map((repo) => ({ id: repo, label: repo, icon: repoIcon })),
        },
        {
          id: 'kind',
          label: t('filterKind'),
          icon: 'tag',
          values: [
            { id: 'pr', label: t('kindPr'), icon: 'pr' },
            { id: 'issue', label: t('kindIssue'), icon: 'issue' },
          ],
        },
        {
          id: 'state',
          label: t('filterState'),
          icon: 'flag',
          values: (kind === 'issue' ? ISSUE_STATES : PR_STATES).map((s) => ({ id: s, label: stateLabel(s) })),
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
        const key = `github:${topicId}:board`;
        const firstVisit = !S.labelSearch[key];
        const { q, conds } = labelSearchValue(key);
        if (firstVisit) conds.push({ type: 'state', id: 'open' });
        const condMap = Object.fromEntries(conds.map(({ type, id }) => [type, id]));

        const filters = {
          scope: condMap.scope ?? 'all',
          repo: condMap.repo,
          kind: condMap.kind,
          state: condMap.state,
          tracked: condMap.tracked,
          q: q.trim(),
        };
        if (Object.keys(filters).some((key) => st[key] !== filters[key])) st.page = 1;
        Object.assign(st, filters, { tab });

        const { board, load, pending } = VM.plugin('github', { board: 'board' });
        const hubId = board?.hubId || topicId;
        st._repos = board?.repos ?? [];
        st._hubId = hubId;
        st._selfLogin = board?.selfLogin || '';
        st._defaultIgnore = board?.defaultIgnore || {};
        st._inboxNotices = board?.inboxNotices || null;

        const groups = (board?.groups ?? []).map((g) => ({
          title: stateLabel(g.state),
          items: g.items.map((item) => decorateRow(item, st.selected)),
        }));

        const repos = (board?.repos ?? []).map((r) => ({
          ...r,
          titleLine: r.enabled ? r.repo : `${r.repo}（已暂停）`,
          rulesSummary: `${ruleSummary('Issue', r.issueRule)} · ${ruleSummary('PR', r.prRule)}`,
          toggleIcon: r.enabled ? 'pause' : 'play',
          toggleLabel: r.enabled ? t('pauseRepo') : t('resumeRepo'),
          nextEnabled: !r.enabled,
        }));

        const rawDetail = board?.detail;
        let detail = null;
        if (st.selected && rawDetail && rawDetail.subjectKey === st.selected) {
          st._detail = rawDetail;
          const tr = rawDetail.tracking;
          const effectiveOnlyMention = tr?.onlyMentioned ?? rawDetail.repoDefaults?.onlyMentioned;
          const trackingKv = [
            { k: '关联主题', v: tr ? tr.topicTitle : t('trackedNo') },
            { k: '负责成员', v: tr?.memberId ? memberName(tr.memberId) : '—' },
            { k: t('inboxNotices'), v: formatTrackingInbox(tr) },
            { k: '只看 @ 评论', v: effectiveOnlyMention ? `是（${(tr?.mentionAccounts?.length ? tr.mentionAccounts : rawDetail.repoDefaults?.mentionAccounts || [st._selfLogin]).filter(Boolean).join(', ') || '当前账号'}）` : '否（全部评论）' },
            { k: '自动回复', v: tr?.autoReply ? '已开启' : '关闭' },
            { k: '备注', v: tr?.note || '—' },
            ...(tr ? [{
              k: '跟踪状态',
              v: tr.status === 'active' ? '跟踪中'
                : tr.status === 'backing_off' ? `退避重试中（${tr.lastError?.message || ''}）`
                : tr.status === 'paused' ? `已暂停（${tr.lastError?.message || ''}）`
                : '已结束',
            }] : []),
          ];

          const mergeState = rawDetail.mergeableState;
          const conflict = ['DIRTY', 'CONFLICTING'].includes(mergeState) ? t('conflicting')
            : ['CLEAN', 'MERGEABLE', 'BEHIND', 'BLOCKED', 'UNSTABLE', 'HAS_HOOKS'].includes(mergeState) ? t('mergeable')
              : t('ci_unknown');
          const review = rawDetail.reviewDecision === 'APPROVED' ? t('reviewApproved')
            : rawDetail.reviewDecision === 'CHANGES_REQUESTED' ? t('reviewChanges') : t('reviewPending');
          detail = {
            ...rawDetail,
            titleLine: `[${rawDetail.kind === 'pr' ? 'PR' : 'Issue'} #${rawDetail.number}] ${rawDetail.title}`,
            subLine: `@${rawDetail.author} · ${rawDetail.repo} · ${stateLabel(rawDetail.state)} · ${t('commentCount', rawDetail.commentCount)}`,
            prFacts: rawDetail.kind === 'pr' ? [
              { k: t('ciCheck'), v: t('ci_' + rawDetail.ciStatus, rawDetail.ciBlockers) },
              { k: t('mergeConflict'), v: conflict },
              { k: t('reviewDecision'), v: review },
            ] : null,
            trackingKv,
            trackingTopicId: tr?.topicId || '',
            canRetry: tr?.status === 'paused' || tr?.status === 'backing_off',
            events: (rawDetail.events ?? []).map(decorateEvent),
          };
        }

        const rawInbox = board?.management?.inbox;
        const inheritedText = rawInbox?.inherited?.source === 'ancestor_topic'
          ? t('inboxInheritParent', t(rawInbox.inherited.enabled ? 'inboxStateOn' : 'inboxStateOff'))
          : t('inboxInheritGlobal', t(rawInbox?.global !== false ? 'inboxStateOn' : 'inboxStateOff'));
        const management = showRepos && board?.management ? {
          schedule: { task: board.management.task, label: t('repositoryScan'), empty: t('scheduleMissing') },
          trackingSchedule: { task: board.management.trackingTask, label: t('trackingPoll'), empty: t('scheduleMissing') },
          isHub: !!rawInbox?.isHub,
          globalInbox: rawInbox?.global !== false,
          inboxHelp: t(rawInbox?.isHub ? 'inboxNoticesHelp' : 'inboxNoticesTopicHelp'),
          topicInboxMode: boolToInboxPolicy(rawInbox?.topicOverride),
          topicInboxOptions: [
            { v: 'inherit', label: inheritedText },
            { v: 'on', label: t('inboxOn') },
            { v: 'off', label: t('inboxOff') },
          ],
        } : undefined;

        const page = board?.page ?? 1;
        const totalPages = board?.totalPages ?? 0;
        return {
          load,
          pending,
          busy: !!st.busy || !!pending,
          tab,
          showRepos,
          tabBoardLabel: `${t('tabBoard')} (${board?.totalItems ?? 0})`,
          tabReposLabel: `${t('tabRepos')} (${repos.length})`,
          search: searchProps(key, board?.repoOptions ?? [], filters.kind),
          groups,
          pageInfo: totalPages ? t('pageInfo', page, totalPages, board.totalItems) : '',
          previousPage: page > 1 ? page - 1 : null,
          nextPage: page < totalPages ? page + 1 : null,
          repos,
          management,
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
      pageTo({ page }) {
        if (!page) return;
        stateFor(HL.topic.id).page = page;
        render(true);
      },
      async selectItem({ subjectKey, refresh }) {
        const st = stateFor(HL.topic.id);
        st.selected = subjectKey;
        const query = new URLSearchParams({ subjectKey });
        if (refresh) query.set('refresh', 'true');
        await runBusy(() => ui.request('GET', endpoint('item?' + query)));
      },
      closeDetail() {
        const st = stateFor(HL.topic.id);
        delete st.selected;
        render(true);
      },
      repoToggle({ k }) {
        if (!repoForm || !S.dialog) return;
        syncRepoFormFromDom();
        repoForm[k] = !repoForm[k];
        S.dialog.fields = buildRepoFields(repoForm);
        render(true);
      },
      repoSet({ k, v }) {
        if (!repoForm || !S.dialog) return;
        syncRepoFormFromDom();
        repoForm[k] = v;
        S.dialog.fields = buildRepoFields(repoForm);
        render(true);
      },
      itemToggle({ k }) {
        if (!itemForm || !S.dialog) return;
        syncItemFormFromDom();
        itemForm[k] = !itemForm[k];
        S.dialog.fields = buildItemFields(itemForm);
        render(true);
      },
      async toggleGlobalInbox(_args, control) {
        const enabled = control?.getAttribute('aria-checked') === 'true';
        await runBusy(() => ui.request('POST', endpoint('inbox-notices'), { global: enabled }));
      },
      async testRepoConn() {
        if (!repoForm || !S.dialog) return;
        syncRepoFormFromDom();
        const repo = String(repoForm.repo || '').trim();
        try {
          const res = await ui.request('POST', endpoint('connection-test'), repo ? { repo } : {});
          repoForm.connFoot = res.repo
            ? `连接成功：@${res.login} 可访问 ${res.repo.fullName}${res.repo.private ? '（私有）' : '（公开）'}`
            : `连接成功：当前账号 @${res.login}（${res.source === 'config' ? '配置 PAT' : '本机 gh'}）`;
          repoForm.connTone = 'ok';
        } catch (error) {
          repoForm.connFoot = '连接失败：' + (error?.message || String(error));
          repoForm.connTone = 'danger';
        }
        S.dialog.fields = buildRepoFields(repoForm);
        render(true);
      },
      addRepo() {
        const st = stateFor(HL.topic.id);
        openRepoDialog(null, st._hubId || HL.topic.id, HL.topic.id, st._selfLogin, st._defaultIgnore, st._inboxNotices);
      },
      editRepo({ repo }) {
        const st = stateFor(HL.topic.id);
        const existing = (st._repos || []).find((r) => r.repo === repo);
        openRepoDialog(existing, st._hubId || HL.topic.id, HL.topic.id, st._selfLogin, st._defaultIgnore, st._inboxNotices);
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
        const topicId = HL.topic.id;
        const st = stateFor(topicId);
        ui.dialog({
          title: t('addTrackItem'),
          ok: t('openTrackItem'),
          fields: [{
            id: 'gh-item-url', label: t('itemUrl'), type: 'url', req: true, mono: true,
            placeholder: 'https://github.com/owner/repo/pull/123',
            foot: t('itemUrlHelp'),
          }],
          on: async () => {
            const qs = new URLSearchParams({ url: val('gh-item-url').trim() });
            const { item } = await ui.request('GET', endpoint('item?' + qs));
            if (HL.topic?.id !== topicId || S.dialog) return;
            st.selected = item.subjectKey;
            openItemDialog(st, item, true);
          },
        });
      },
      editItemDialog({ subjectKey }) {
        const st = stateFor(HL.topic.id);
        const item = st._detail;
        if (!item || item.subjectKey !== subjectKey) return;
        openItemDialog(st, item);
      },
      async retryItem({ subjectKey }) {
        await runBusy(async () => {
          await ui.request('POST', endpoint('item'), { subjectKey, retry: true });
        });
      },
    },
    changes: {
      async setTopicInboxMode(e) {
        const mode = e.target?.value;
        const enabled = inboxPolicyToBool(mode);
        await runBusy(() => ui.request('POST', endpoint('inbox-notices'), { topicId: HL.topic.id, enabled }));
      },
    },
  };
}
