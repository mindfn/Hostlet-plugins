const api = '/api/memory-atlas';
const entityTypes = { person: '人物', project: '项目主题', concept: '概念', tool: '工具组件', artifact: '产物文件' };
const edgeKinds = { parent: '父子主题', topic_ref: '主题引用', belongs: '所属主题', thread: '同楼回复', chat_link: '文内链接', mentions: '实体提及' };
const nodeKinds = { entity: '实体', document: '文档' };
const kindKeys = [['topic', 'kindTopic'], ['message', 'kindMessage'], ['note', 'kindNote'], ['page', 'kindPage'], ['file', 'kindFile']];
const values = (map) => Object.entries(map).map(([id, label]) => ({ id, label }));
const field = (key, label, value = '', opts) => ({ id: 'atlas-edit-' + key, label, value, ...opts });
const required = { req: true };
const names = (text) => text.split(/[,，、\n]/).map((name) => name.trim()).filter(Boolean);
const indexReady = (status) => status?.available && status.sync?.state === 'ready';
const countsEqual = (a, b) => a === b || (!!a && !!b
  && a.topic === b.topic && a.message === b.message && a.note === b.note && a.page === b.page && a.file === b.file);
const pageSize = 24;
const notesPageSize = 20;
const corpusRefreshMs = 10_000;
const corpusQuietMs = 1_000;
const graphWidth = 720, graphHeight = 520;
const initialCamera = () => ({ zoom: 1, x: 0, y: 0 });

function layout({ nodes, edges, focus }) {
  const points = new Map(nodes.map((node, i) => {
    const angle = i * Math.PI * (3 - Math.sqrt(5)), r = node.id === focus ? 0 : 75 + Math.sqrt(i) * 33;
    return [node.id, [Math.cos(angle) * r, Math.sin(angle) * r]];
  }));
  for (let pass = 0; pass < 28; pass++) {
    const all = [...points.values()];
    for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) {
      const a = all[i], b = all[j], dx = a[0] - b[0], dy = a[1] - b[1];
      const impact = 9200 / Math.max(26, Math.hypot(dx, dy)) ** 3;
      a[0] += dx * impact; a[1] += dy * impact;
      b[0] -= dx * impact; b[1] -= dy * impact;
    }
    for (const { source, target } of edges) {
      const a = points.get(source), b = points.get(target), dx = b[0] - a[0], dy = b[1] - a[1];
      const distance = Math.max(1, Math.hypot(dx, dy)), pull = 0.017 * (distance - 110) / distance;
      a[0] += dx * pull; a[1] += dy * pull;
      b[0] -= dx * pull; b[1] -= dy * pull;
    }
  }
  const spread = Math.max(1, ...[...points.values()].flatMap(([x, y]) => [Math.abs(x) / 225, Math.abs(y) / 130]));
  return new Map([...points].map(([id, [x, y]]) => [id, [Math.round(x / spread), Math.round(y / spread)]]));
}

function entityRow(item) {
  return {
    id: item.id, body: item.summary, editable: item.state === 'active', mergeable: item.state === 'active',
    title: item.name,
    sub: [entityTypes[item.type], ...item.aliases, item.state === 'retired' ? '已退役' : '',
      item.version ? 'v' + item.version : '自动引导'].filter(Boolean).join(' · '),
  };
}

function evidenceRow({ id, title, text, source, origin, heading, line, endLine, excerpt }, i) {
  const location = source?.doc && line ? source.doc + (heading ? ' §' + heading : '') +
    ' L' + line + (endLine > line ? '–L' + endLine : '') : source?.doc;
  const address = origin?.url || source?.url;
  return {
    id: id || source?.messageId || (source?.doc ?? '') + ':' + i, title: title || text || location || '查看原消息',
    sub: title || text ? location : '', body: excerpt || (title && text),
    address: address && address !== '#memory' ? address : undefined,
  };
}

function noteEvidenceRow(item, formatTime) {
  const place = item.topicPath?.length ? item.topicPath.join(' › ') : '';
  const tags = item.tags?.length ? item.tags.join(' / ') : '';
  return {
    id: item.id,
    title: item.title || item.excerpt.slice(0, 90),
    sub: [place, tags, 'v' + item.version, formatTime(item.updatedAt)].filter(Boolean).join(' · '),
    body: item.excerpt,
    address: item.url,
  };
}

export default function (ui) {
  const { t } = ui;
  const actions = {}, changes = {};
  const entered = (key) => ui.val('atlas-edit-' + key);
  const lists = new Map(), offsets = new Map();
  let tab = 'overview', serial = 0, visible = false, pending = false, tabDirty = false, error;
  let corpusTimer = null, lastCorpusPushAt = 0;
  let status, overview, notesList = [], found, submitted, mode, searchReq, searchRefresh = false, busyAction = false;
  let embedCtl = { on: false, locked: true, editable: false, missing: true, removable: false, retryable: false };
  let graph, graphKey, points, focus = '', depth = '1', camera = initialCamera(), selected, detail, detailSerial = 0;
  let personSelected, personDetail, personDetailSerial = 0, personPending = false, personLoadingMore = false;

  const validTabs = new Set(['overview', 'search', 'notes', 'people', 'entities', 'graph']);
  const modeOf = () => mode ?? status?.modes[0]?.id;
  const ready = () => indexReady(overview);
  const get = (name, params) => ui.request('GET', api + '/' + name + (params ? '?' + new URLSearchParams(params) : ''));
  const control = (label, action, args, icon) => ({ type: 'button', label, act: ui.key(action), args, icon });
  const searchProps = (key, placeholder, types, action = 'filter') => ({
    key: 'atlas-' + key, placeholder, types, scope: false, defaultScope: false, enter: ui.key(action), change: ui.key(action),
  });
  const conditions = (key) => ui.search.value('atlas-' + key, { defaultScope: false });
  const stateFilter = { id: 'state', label: '状态', icon: 'filter', values: values({ retired: '已退役' }) };
  const entityFilterTypes = [{ id: 'type', label: '实体类型', icon: 'tag', values: values(entityTypes) }, stateFilter];

  const peopleQuery = () => {
    const { q } = conditions('people');
    const params = { type: 'person', limit: pageSize, offset: offsets.get('people') ?? 0 };
    if (q.trim()) params.query = q.trim();
    return params;
  };
  const entityQuery = () => {
    const { q, conds } = conditions('entities'), params = { limit: pageSize, offset: offsets.get('entities') ?? 0 };
    if (q.trim()) params.query = q.trim();
    for (const cond of conds) params[cond.type] = cond.id;
    return params;
  };
  const graphSearch = searchProps('graph', '聚焦实体、别名或主题编号', [
    { id: 'node', label: '节点类型', icon: 'tag', multiple: true, values: values(nodeKinds) },
    { id: 'edge', label: '关系类型', icon: 'tag', multiple: true, values: values(edgeKinds) },
  ], 'graphFilter');
  const graphFilters = () => {
    const { conds } = conditions('graph');
    const chosen = (type) => new Set(conds.filter((cond) => cond.type === type).map(({ id }) => id));
    return [chosen('node'), chosen('edge')];
  };

  function graphModel() {
    const [kinds, relations] = graphFilters();
    const shown = graph.nodes.filter((node) => !kinds.size || kinds.has(node.kind));
    const nodes = shown.map((node) => {
      const [x, y] = points.get(node.id);
      const caption = node.label.length > 12 ? node.label.slice(0, 11) + '…' : node.label;
      const label = shown.length <= 10 || node.id === selected || node.id === graph.focus || (shown.length <= 22 && node.kind === 'entity');
      return {
        id: node.id, x, y, text: label ? caption : '',
        shape: 'bubble', hub: node.id === selected, tip: node.label + ' · ' + nodeKinds[node.kind],
        act: ui.key('pickNode'), args: { id: node.id },
      };
    });
    const ids = new Set(nodes.map(({ id }) => id));
    const width = graphWidth / camera.zoom, height = graphHeight / camera.zoom;
    return {
      label: 'Atlas 知识图谱', fill: true, nodes, view: [camera.x - width / 2, camera.y - height / 2, width, height],
      edges: graph.edges.filter(({ source, target, kind }) =>
        ids.has(source) && ids.has(target) && (!relations.size || relations.has(kind)))
        .map(({ source, target }) => ({ from: source, to: target })),
      pan: { act: ui.key('pan') },
      empty: focus ? '没有符合条件的节点。' : '索引中暂时没有关系。',
    };
  }

  function entityEvidence(data, withFocus = false, withClose = false) {
    const topicItems = (data.topicSummaries ?? []).map((item) => ({
      id: item.topicId,
      title: item.title,
      sub: [item.path?.join(' › '), item.archived ? '已归档' : ''].filter(Boolean).join(' · '),
      body: item.summary,
      address: item.url,
    }));
    const globalItems = (data.notes?.global?.items ?? []).map((item) => noteEvidenceRow(item, ui.formatTime));
    const topicNoteItems = (data.notes?.topic?.items ?? []).map((item) => noteEvidenceRow(item, ui.formatTime));
    return {
      title: data.name, meta: [entityTypes[data.type], ...data.aliases].join(' · '), text: data.summary,
      listId: 'atlas-evidence-' + data.id,
      controls: [
        ...(withFocus && data.state === 'active' && ready()
          ? [control('在图谱中聚焦', 'focusEntity', { id: data.id }, 'jump')] : []),
        ...(withClose ? [control('收起详情', 'closeNode', {})] : []),
      ],
      groups: [
        ...(data.canonical ? [{ title: '已合并到', items: [{ id: data.canonical.id, title: data.canonical.name }] }] : []),
        ...(topicItems.length ? [{ title: '专属主题摘要', items: topicItems }] : []),
        ...(globalItems.length ? [{ title: '全局笔记 · ' + data.notes.global.total, items: globalItems }] : []),
        ...(topicNoteItems.length ? [{ title: '主题笔记 · ' + data.notes.topic.total, items: topicNoteItems }] : []),
        { title: '文档提及', items: (data.mentions ?? []).map((item, i) => evidenceRow(item, i)) },
      ],
    };
  }

  function personDetailModel() {
    if (!personSelected) return null;
    const item = personDetail?.id === personSelected ? personDetail
      : lists.get('people')?.items.find((entry) => entry.id === personSelected);
    if (!item) return null;
    const loaded = personDetail?.id === personSelected;
    const topicSummaries = (loaded ? personDetail.topicSummaries ?? [] : []).map((entry) => {
      const parentPath = entry.path?.length > 1 ? entry.path.slice(0, -1).join(' › ') : '';
      return {
        topicId: entry.topicId,
        title: entry.title,
        sub: [parentPath, entry.archived ? '已归档' : ''].filter(Boolean).join(' · '),
        summary: entry.summary,
        url: entry.url,
      };
    });
    const globalTotal = loaded ? personDetail.notes?.global?.total ?? 0 : 0;
    const topicTotal = loaded ? personDetail.notes?.topic?.total ?? 0 : 0;
    const globalNotes = (loaded ? personDetail.notes?.global?.items ?? [] : []).map((entry) => noteEvidenceRow(entry, ui.formatTime));
    const topicNotes = (loaded ? personDetail.notes?.topic?.items ?? [] : []).map((entry) => noteEvidenceRow(entry, ui.formatTime));
    const mentions = (loaded ? personDetail.mentions ?? [] : []).map((entry, i) => evidenceRow(entry, i));
    return {
      id: item.id,
      title: item.name,
      meta: item.aliases?.length ? item.aliases.join(' · ') : (item.automatic ? '自动识别' : '已登记'),
      summary: item.summary,
      canFocus: item.state === 'active' && status?.sync?.state === 'ready',
      pending: personPending && !loaded,
      ready: loaded,
      loadingMore: personLoadingMore,
      hasTopics: loaded && topicSummaries.length > 0,
      topicSummaries,
      globalNotesTitle: t('globalNotesTitle', globalTotal),
      globalListId: 'atlas-person-global-' + item.id,
      globalNotes,
      hasMoreGlobal: loaded && globalNotes.length < globalTotal,
      topicNotesKey: 'atlas-person-topic-notes-' + item.id,
      topicNotesTotal: topicTotal,
      hasTopicNotes: loaded && topicTotal > 0,
      topicListId: 'atlas-person-topic-' + item.id,
      topicNotes,
      hasMoreTopic: loaded && topicNotes.length < topicTotal,
      mentionsKey: 'atlas-person-mentions-' + item.id,
      mentionsCount: mentions.length,
      hasMentions: loaded && mentions.length > 0,
      mentionsListId: 'atlas-person-mentions-' + item.id,
      mentions,
    };
  }

  function nodeEvidence() {
    const node = graph?.nodes.find(({ id }) => id === selected);
    if (!node) return;
    if (detail?.id === node.id) return entityEvidence(detail, false, true);
    const address = node.source?.url;
    const linked = new Set(graph.edges.flatMap(({ source, target }) =>
      source === selected ? [target] : target === selected ? [source] : []));
    return {
      title: node.label, meta: nodeKinds[node.kind], text: node.text, listId: 'atlas-node-' + node.id,
      controls: [
        ...(address && address !== '#memory' ? [control('打开出处', 'openSource', { address }, 'jump')] : []),
        control('收起详情', 'closeNode', {}),
      ],
      pending: node.kind === 'entity' && !detail,
      groups: [{ title: '关联节点', items: graph.nodes.filter(({ id }) => linked.has(id)).slice(0, 12).map((item) => ({
        ...evidenceRow({ id: item.id, title: item.label, source: item.source }), node: item.id,
      })) }],
    };
  }

  function healthModel() {
    if (!overview) return {};
    return {
      indexSize: overview.available ? (overview.indexBytes / 1024 ** 2).toFixed(1) + ' MiB' : '',
      metrics: [
        ...(overview.available ? [{ key: 'm:passages', label: '段落块', value: String(overview.passages) }] : []),
        { key: 'm:entities', label: '实体', value: String(overview.entities) },
        { key: 'm:aliases', label: '别名', value: String(overview.aliases) },
      ],
      relations: overview.available ? Object.entries(overview.edges.byKind).map(([kind, value]) => ({
        key: 'r:' + kind, label: edgeKinds[kind], value: String(value),
      })) : null,
      healthGroups: overview.available ? [
        { title: '孤立实体 · ' + overview.orphans.length, keep: true,
          items: overview.orphans.slice(0, 12).map(({ id, name }) => ({ id, title: name })) },
      ] : null,
    };
  }

  function view() {
    const m = status, e = m?.engine, f = found;
    const busy = busyAction || m?.sync.state === 'syncing';
    const embed = e?.embed;
    const embedOn = embed?.state === 'running' || embed?.state === 'starting';
    const embedLocked = busy || embed?.state === 'installing' || embed?.state === 'starting';
    const embedEditable = !!embed && !embedLocked && !embedOn;
    const embedError = embed?.error ? embed.error.split('\n')[0] : '';
    const embedRetryable = !!embed && !embedLocked && embed.state === 'missing' && (!!embed.interrupted || !!embedError);
    embedCtl = {
      on: embedOn, locked: embedLocked, editable: embedEditable,
      missing: embed?.state === 'missing', removable: embedEditable && !!embed?.canUninstall,
      retryable: embedRetryable,
    };
    const embedSub = embed
      ? embed.state === 'running'
        ? `${embed.model} · ${embed.label} · 已向量化 ${embed.vectorized}/${embed.total}`
        : embed.state === 'installing'
          ? `${embed.model} · ${embed.progress || embed.label}（${t('installingWait')}）`
          : embedError
            ? `${embed.model} · ${embedError}`
            : `${embed.model} · ${embed.label}`
      : '';
    const embedTone = embed?.state === 'running'
      ? 'ok'
      : embed?.state === 'installing' || embed?.state === 'starting'
        ? 'warn'
        : embedError || embed?.state === 'failed'
          ? 'danger'
          : undefined;
    const embedLogs = Array.isArray(embed?.log) ? embed.log : [];
    const showEmbedLog = !!embed && embedLogs.length > 0 && (embed.state === 'failed' || (embed.state === 'missing' && !!embedError));

    const states = { syncing: t('syncSyncing'), ready: t('syncReady'), error: t('syncError') };
    const counts = m?.counts;
    const corpusTotal = counts ? (counts.topic + counts.message + counts.note + counts.page + counts.file) : 0;
    const indexedDiff = overview?.available && counts && overview.documents !== corpusTotal
      ? t('cntIndexedDiff', overview.documents, corpusTotal) : '';
    const countsText = counts && t('cntTotal', corpusTotal, [
      t('cntTopic', counts.topic), t('cntMessage', counts.message), t('cntNote', counts.note),
      t('cntPage', counts.page), t('cntFile', counts.file),
    ].join(' · ')) + indexedDiff;

    const hits = f?.hits.filter((x) => !ui.isMessageDeleted(x.id) && (!x.topicId || ui.topicRef(x.topicId))).map((x) => ({
      key: x.id, title: x.title || ui.line(x.text, 120), text: x.text,
      sub: [x.path, x.who === x.where.file ? '' : x.who, x.state === 'retired' ? t('retired') : '', ui.formatTime(x.createdAt), x.where.label].filter(Boolean).join(' · '),
      score: x.score == null ? '' : Math.round(x.score * 100) + '%',
      url: x.where.url === '#memory' ? '' : x.where.url,
    }));
    const degradedKeys = { broad: 'degradedBroad', busy: 'degradedBusy', connection: 'degradedConnection', author: 'degradedAuthor' };
    const byLabel = f && (f.degraded ? t('byDegraded', f.by, degradedKeys[f.degraded] ? t(degradedKeys[f.degraded]) : f.degraded) : f.by);
    /* A note names its topic only by id: where it sits and whether it is archived come from the topics. */
    const notes = (notesList || []).filter((x) => !x.topicId || ui.topicRef(x.topicId)).map((x) => {
      const path = x.topicId ? ui.topicPath(x.topicId) : [];
      const place = path.map((topic) => topic.title).join(' › ') || (x.topicId ? ui.topicTitle?.(x.topicId) : '');
      return {
        key: x.id, title: x.title || ui.line(x.text, 120), text: x.text, editable: path.at(-1)?.archivedAt == null,
        sub: [place || t('global'), x.who, 'v' + x.version, x.state === 'retired' ? t('retired') : '', ui.formatTime(x.updatedAt)].filter(Boolean).join(' · '),
      };
    });

    const showOverview = tab === 'overview', showSearch = tab === 'search', showNotes = tab === 'notes';
    const showPeople = tab === 'people', showEntities = tab === 'entities', showGraph = tab === 'graph';

    const peopleData = lists.get('people'), peopleOffset = offsets.get('people') ?? 0;
    const peopleRows = (peopleData?.items ?? []).map((item) => ({
      id: item.id,
      title: item.name,
      sub: [...item.aliases.slice(0, 4), item.automatic ? '自动识别' : '已登记'].filter(Boolean).join(' · '),
      cur: item.id === personSelected,
    }));
    const personView = showPeople ? personDetailModel() : null;

    const entityData = lists.get('entities'), entityOffset = offsets.get('entities') ?? 0;
    const entityRows = entityData ? entityData.items.map(entityRow) : [];
    const g = showGraph && ready() && graph ? graphModel() : null;
    const nodeDetail = g && nodeEvidence();

    return {
      tab,
      tabs: [
        { v: 'overview', label: t('tabOverview') },
        { v: 'search', label: t('tabSearch') },
        { v: 'notes', label: t('tabNotes') },
        { v: 'people', label: t('tabPeople') },
        { v: 'entities', label: t('tabEntities') },
        { v: 'graph', label: t('tabGraph') },
      ],
      showOverview, showSearch, showNotes, showPeople, showEntities, showGraph, error,
      loaded: !!m, busy,
      engineTitle: m?.title, engineAbout: m?.about, engineState: e?.label, engineTone: e?.tone,
      syncText: m ? states[m.sync.state] : t('loading'),
      syncTone: m?.sync.state === 'error' ? 'danger' : m?.sync.state === 'syncing' ? 'warn' : '',
      countsText, syncedAt: m && (ui.formatTime(m.sync.syncedAt) || '—'), rebuiltAt: m && (ui.formatTime(m.sync.rebuiltAt) || '—'),
      syncError: m?.sync.error,
      hasEmbed: !!embed, embedOn, embedLocked, embedEditable, embedRemovable: embedCtl.removable,
      embedSub, embedTone, embedRetryable, showEmbedLog,
      embedLogLast: embedLogs.at(-1) || '', embedLogCount: embedLogs.length, embedLogText: embedLogs.join('\n'),
      ...healthModel(),
      mode: modeOf(), hasModes: (m?.modes.length || 0) > 1,
      modes: m?.modes.map((x) => ({ v: x.id, label: x.label, sub: x.about })) || [],
      memSearch: {
        key: 'memory', inputId: 'hl-mem-q', placeholder: t('searchPlaceholder'), scope: false, defaultScope: false,
        types: [
          { id: 'kind', label: t('kindLabel'), icon: 'tag', multiple: true,
            values: kindKeys.map(([id, key]) => ({ id, label: t(key) })) },
          { id: 'since', label: t('sinceLabel'), icon: 'clock', date: true,
            values: [
              { id: 'today', label: t('labelSearch.today'), days: 0 },
              { id: 'yesterday', label: t('labelSearch.yesterday'), days: 1, untilDays: 1 },
              { id: 'week', label: t('labelSearch.week'), days: 6 },
              { id: 'month', label: t('labelSearch.month'), days: 29 },
            ] },
        ],
        enter: ui.key('memSearch'), change: ui.key('memSearch'),
      },
      searched: !!f,
      by: f && t(f.partial ? 'searchPartial' : 'searchStats', byLabel, f.total, hits.length),
      hits: hits || [],
      notes,
      peopleSearch: showPeople && searchProps('people', '搜索人物或别名', []),
      peopleRows,
      peopleLoading: showPeople && pending && !peopleData,
      peopleLoaded: !!peopleData,
      peoplePages: peopleData && peopleData.total > pageSize
        ? (peopleOffset + 1) + '–' + Math.min(peopleOffset + pageSize, peopleData.total) + ' / ' + peopleData.total : '',
      peopleFirstPage: !peopleOffset,
      peopleLastPage: peopleData && peopleOffset + pageSize >= peopleData.total,
      personPicked: !!personView,
      personView,
      search: showEntities && searchProps('entities', '搜索实体或别名', entityFilterTypes),
      groups: [{ items: entityRows }],
      loading: showEntities && pending && !entityData,
      recordsLoaded: !!entityData,
      pages: entityData && entityData.total > pageSize
        ? (entityOffset + 1) + '–' + Math.min(entityOffset + pageSize, entityData.total) + ' / ' + entityData.total : '',
      firstPage: !entityOffset,
      lastPage: entityData && entityOffset + pageSize >= entityData.total,
      graphSearch, depth, graph: g, graphVisible: !!g, graphSolo: !!g && !nodeDetail, graphSplit: !!g && !!nodeDetail, hasNodes: !!g?.nodes.length,
      graphLoading: showGraph && pending && !g, nodeDetail, pickNode: g?.nodes.length && !selected,
      indexReady: ready(), overview,
      indexNotice: !overview ? (pending ? '正在读取索引状态' : '')
        : overview.sync?.state === 'error' ? overview.sync.error : !ready() ? 'Atlas 索引正在同步' : '',
    };
  }

  async function loadPersonDetail(id) {
    const request = ++personDetailSerial;
    const same = personDetail?.id === id;
    const loaded = same
      ? Math.max(notesPageSize, personDetail.notes?.global?.items?.length ?? 0, personDetail.notes?.topic?.items?.length ?? 0)
      : notesPageSize;
    const notesLimit = Math.min(200, loaded);
    personPending = true;
    ui.render();
    try {
      const data = await get('entities', { id, limit: 8, notesLimit, notesOffset: 0, notesScope: 'all' });
      if (request === personDetailSerial && personSelected === id && tab === 'people') {
        personDetail = data;
      }
    } catch (reason) {
      if (request === personDetailSerial) error = reason.message;
    } finally {
      if (request === personDetailSerial) {
        personPending = false;
        ui.render();
      }
    }
  }

  async function pickNode(id) {
    const request = ++detailSerial;
    if (selected !== id) detail = undefined;
    selected = id;
    ui.render();
    if (graph.nodes.find((node) => node.id === id)?.kind !== 'entity') return;
    const foundEntity = await get('entities', { id, limit: 8 });
    if (request === detailSerial && selected === id && tab === 'graph') {
      detail = foundEntity;
      ui.render();
    }
  }

  function setGraph(next) {
    const key = JSON.stringify([focus, depth, next.nodes.map(({ id }) => id), next.edges]);
    graph = next;
    if (graphKey === key) return pickNode(selected);
    graphKey = key;
    points = layout(next);
    camera = initialCamera();
    return pickNode(next.focus);
  }

  function cancelCorpusRefresh() {
    if (!corpusTimer) return;
    clearTimeout(corpusTimer);
    corpusTimer = null;
  }

  function scheduleCorpusRefresh() {
    if (ui.signal.aborted || !ui.shown('memory') || tab === 'notes') return;
    if (tab === 'search' && !submitted) return;
    if (corpusTimer) return;
    const fire = () => {
      corpusTimer = null;
      if (ui.signal.aborted || !ui.shown('memory') || !tabDirty) return;
      const quietLeft = corpusQuietMs - (Date.now() - lastCorpusPushAt);
      if (quietLeft > 0) {
        corpusTimer = setTimeout(fire, quietLeft);
        return;
      }
      tabDirty = false;
      void refreshTab();
    };
    corpusTimer = setTimeout(fire, corpusRefreshMs);
  }

  ui.signal.addEventListener('abort', cancelCorpusRefresh, { once: true });

  /* The engine's status and the notes, owned by the active memory plugin and released when it unloads. */
  const memoryList = ui.resource('memory', {
    key: () => 'status',
    read: () => ui.request('GET', '/api/memory').then((status) => [status]),
  });
  memoryList.hold('memory');
  memoryList.on((items) => {
    const value = items[0];
    if (!value) return;
    const previous = status, oldMode = modeOf();
    status = value;
    if (value.sync.state === 'ready' && mode && !value.modes.some((entry) => entry.id === mode)) mode = undefined;
    if (ui.shown('memory')) ui.render();
    const immediateChanged = !previous
      || previous.sync.state !== value.sync.state
      || previous.sync.rebuiltAt !== value.sync.rebuiltAt
      || previous.engine?.factsRevision !== value.engine?.factsRevision;
    const corpusChanged = !immediateChanged
      && (previous.sync.syncedAt !== value.sync.syncedAt || !countsEqual(previous.counts, value.counts));
    if (oldMode !== modeOf() || immediateChanged || corpusChanged) searchRefresh = true;
    if (immediateChanged || (oldMode !== modeOf() && tab === 'search')) {
      cancelCorpusRefresh();
      if (ui.shown('memory')) {
        tabDirty = false;
        void refreshTab();
      } else {
        tabDirty = true;
      }
    } else if (corpusChanged) {
      lastCorpusPushAt = Date.now();
      tabDirty = true;
      scheduleCorpusRefresh();
    } else if (tabDirty && !corpusTimer && ui.shown('memory')) {
      tabDirty = false;
      void refreshTab();
    }
  });

  const noteList = ui.resource('notes', {
    read: () => ui.request('GET', '/api/notes?scope=all'),
  });
  noteList.hold('memory');
  noteList.on((items) => {
    notesList = items.slice().sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.id.localeCompare(b.id));
    if (ui.shown('memory')) ui.render();
  });

  function find(q) {
    submitted = q;
    if (!q) { searchReq = null; found = null; ui.render(); return Promise.resolve(); }
    const params = new URLSearchParams({ q });
    if (mode) params.set('mode', mode);
    const ls = ui.search.value('memory', { defaultScope: false }), conds = ls.conds || [];
    const kinds = conds.filter((c) => c.type === 'kind').map((c) => c.id);
    const since = conds.find((c) => c.type === 'since') || {};
    if (kinds.length) params.set('kinds', kinds.join(','));
    if (since.since) params.set('since', since.since);
    if (since.until) params.set('until', since.until);
    const request = searchReq = ui.request('GET', '/api/memory/search?' + params);
    return request.then((r) => {
      if (searchReq === request) { found = r; ui.render(); }
    }, (err) => {
      if (searchReq === request) throw err;
    });
  }

  async function refreshTab() {
    if (ui.signal.aborted || !tab || !ui.shown('memory')) return;
    if (tab === 'notes') return noteList.load().catch(ui.fail);
    cancelCorpusRefresh();
    if (tab === 'search') {
      if (searchRefresh && submitted && status?.sync.state === 'ready') {
        searchRefresh = false;
        return find(submitted).catch(ui.fail);
      }
      return;
    }
    const kind = tab, request = ++serial;
    pending = true;
    error = undefined;
    ui.render();
    try {
      if (kind === 'people' || kind === 'entities') {
        const data = await get('entities', kind === 'people' ? peopleQuery() : entityQuery());
        if (request === serial) {
          lists.set(kind, data);
          if (data.total > 0 && (offsets.get(kind) ?? 0) >= data.total) {
            offsets.set(kind, Math.floor((data.total - 1) / pageSize) * pageSize);
            return refreshTab();
          }
          if (kind === 'people' && personSelected) {
            if (data.items.some((entry) => entry.id === personSelected)) {
              void loadPersonDetail(personSelected);
            } else {
              personSelected = undefined;
              personDetail = undefined;
            }
          }
        }
      } else {
        if (status?.sync.state === 'ready') {
          const ov = await get('overview');
          if (request !== serial) return;
          overview = ov;
          if (kind === 'graph' && indexReady(ov)) {
            const next = await get('graph', { focus, depth, limit: 48 });
            if (request === serial) await setGraph(next);
          }
        }
      }
    } catch (reason) {
      if (request === serial) error = reason.message;
    } finally {
      if (request === serial) { pending = false; ui.render(); }
    }
  }

  function bindNodeDrag(signal) {
    let drag;
    const selector = 'svg [data-act="' + ui.key('pickNode') + '"]';
    document.addEventListener('pointerdown', (e) => {
      if (!e.isPrimary || e.button !== 0) return;
      const node = e.target.closest(selector);
      if (!node) return;
      e.preventDefault();
      const { id } = ui.actionArgs(node), svg = node.ownerSVGElement;
      drag = {
        id, svg, points, start: points.get(id), matrix: svg.getScreenCTM().inverse(),
        pointer: e.pointerId, x: e.clientX, y: e.clientY,
      };
    }, { signal });
    document.addEventListener('pointermove', (e) => {
      if (drag?.pointer !== e.pointerId) return;
      if (!drag.svg.isConnected || !(e.buttons & 1)) { drag = undefined; return; }
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (!drag.moved) {
        if (Math.hypot(dx, dy) < 5) return;
        drag.svg.setPointerCapture(e.pointerId);
        drag.moved = true;
      }
      const delta = new DOMPoint(dx, dy, 0, 0).matrixTransform(drag.matrix);
      drag.points.set(drag.id, [Math.round(drag.start[0] + delta.x), Math.round(drag.start[1] + delta.y)]);
      ui.drawSoon();
    }, { signal });
    const end = (e) => {
      if (drag?.pointer !== e.pointerId) return;
      if (e.type === 'pointercancel' && drag.moved) {
        drag.points.set(drag.id, drag.start);
        ui.drawSoon();
      }
      drag = undefined;
    };
    document.addEventListener('pointerup', end, { signal });
    document.addEventListener('pointercancel', end, { signal });
  }

  let graphTab;
  function tabTo(next) {
    if (!validTabs.has(next)) return;
    cancelCorpusRefresh();
    graphTab?.abort();
    graphTab = undefined;
    if (next === 'graph') {
      graphTab = new AbortController();
      bindNodeDrag(AbortSignal.any([ui.signal, graphTab.signal]));
    }
    tab = next;
    detailSerial++;
    error = undefined;
    ui.render();
    return refreshTab();
  }

  const entityItem = (id) => lists.get('entities')?.items.find((item) => item.id === id);

  async function save(method, path, body) {
    const result = await ui.request(method, api + '/' + path, body);
    if (result.conflict) {
      await refreshTab();
      throw new Error('记录已更新到 v' + result.record.version + '，请重新打开该记录。');
    }
    await refreshTab();
  }

  actions.tab = ({ v }) => tabTo(v);
  actions.openSource = ({ address }) => {
    ui.closeDialog();
    if (ui.route().panelWide) ui.setPanelWide(false);
    return ui.go(address);
  };
  actions.pickPerson = ({ id }) => {
    if (!id) return;
    if (personSelected !== id) personDetail = undefined;
    personSelected = id;
    return loadPersonDetail(id);
  };
  actions.clearPerson = () => {
    personDetailSerial++;
    personSelected = undefined;
    personDetail = undefined;
    personPending = false;
    ui.render();
  };
  actions.morePersonNotes = async ({ scope }) => {
    if (!personSelected || !personDetail || personLoadingMore || (scope !== 'global' && scope !== 'topic')) return;
    const current = personDetail.notes?.[scope]?.items ?? [];
    personLoadingMore = true;
    ui.render();
    try {
      const more = await get('entities', {
        id: personSelected, limit: 1, notesLimit: notesPageSize, notesOffset: current.length, notesScope: scope,
      });
      if (personDetail?.id === personSelected && more.notes?.[scope]) {
        const seen = new Set(current.map((entry) => entry.id));
        const merged = [...current, ...more.notes[scope].items.filter((entry) => !seen.has(entry.id))];
        personDetail = {
          ...personDetail,
          notes: { ...personDetail.notes, [scope]: { total: more.notes[scope].total, items: merged } },
        };
      }
    } catch (reason) {
      ui.fail(reason);
    } finally {
      personLoadingMore = false;
      ui.render();
    }
  };
  actions.openEntityTab = ({ name }) => {
    if (name) {
      conditions('entities').q = name;
      offsets.set('entities', 0);
    }
    return tabTo('entities');
  };
  actions.memSearch = () => {
    if (busyAction || status?.sync.state !== 'ready') return;
    const ls = ui.search.value('memory', { defaultScope: false });
    return find((ls.q || '').trim()).catch(ui.fail);
  };
  changes.mode = (e) => {
    const id = e.target.value;
    mode = id === status?.modes[0]?.id ? undefined : id;
    if (submitted) return find(submitted).catch(ui.fail);
    ui.render();
  };
  actions.note = async (d = {}) => {
    const note = d.id && (notesList || []).find((x) => x.id === d.id);
    const topic = ui.route().route === 'chat' && ui.topicById(ui.topic()?.id);
    const fields = [
      { id: 'hl-mem-title', label: t('noteTitle'), value: note?.title || '' },
      { id: 'hl-mem-note', label: t('noteContent'), value: note?.text || '', area: true, rows: 5, req: true },
      { id: 'hl-mem-tags', label: t('noteTags'), value: note?.tags.join(', ') || '', placeholder: t('noteTagsPh') },
    ];
    if (note) fields.push({ id: 'hl-mem-state', label: t('noteState'), value: note.state, options: [['active', t('noteActive')], ['retired', t('retired')]] });
    else if (topic && topic.archivedAt == null) fields.push({ id: 'hl-mem-scope', label: t('noteScope'), value: '', options: [['', t('global')], [topic.id, topic.title]] });
    ui.dialog({
      title: note ? t('noteEdit') : t('noteNew'), ok: note ? t('save') : t('noteSaveNew'), fields,
      on() {
        const text = ui.val('hl-mem-note');
        if (!text) return false;
        const body = { text, title: ui.val('hl-mem-title'), tags: ui.val('hl-mem-tags').split(/[，,]/).map((s) => s.trim()).filter(Boolean) };
        if (note) { body.state = ui.val('hl-mem-state'); body.baseVersion = note.version; }
        else if (ui.val('hl-mem-scope')) body.topicId = ui.val('hl-mem-scope');
        return ui.request(note ? 'PATCH' : 'POST', '/api/notes' + (note ? '/' + encodeURIComponent(note.id) : ''), body).then((r) => {
          if (r.conflict) throw new Error(t('noteConflict', r.note.version));   /* the stored note is pushed */
        });
      },
    });
    if (!note || status?.sync.state !== 'ready') return;
    const usage = await ui.request('POST', api + '/consumption', { id: note.id }).catch(() => null);
    if (!usage || usage.version !== note.version || ui.dialogState()?.fields !== fields) return;
    const { search, get, cite } = usage.counts;
    const suggestion = usage.promote ? t('notePromote', usage.promote) : '';
    ui.syncDialog();
    fields.push({ label: t('noteUsage'), text: t('noteCounts', search, get, cite) + suggestion });
    ui.render();
  };
  actions.forget = (d) => {
    ui.dialog({
      title: t('noteDeleteTitle'), text: t('noteDeleteText'), ok: t('delete'), danger: true,
      on: () => ui.request('DELETE', '/api/notes/' + encodeURIComponent(d.id)),
    });
  };
  actions.filter = () => { offsets.set(tab, 0); return refreshTab(); };
  actions.page = ({ v }) => { offsets.set(tab, (offsets.get(tab) ?? 0) + Number(v) * pageSize); return refreshTab(); };
  actions.edit = ({ id } = {}) => {
    const item = entityItem(id);
    const fields = [
      field('name', '名称', item?.name, required),
      field('type', '类型', item?.type || 'person', { options: Object.entries(entityTypes) }),
      field('aliases', '别名', item?.aliases.join('、'), { placeholder: '用逗号或顿号分隔' }),
      field('summary', '简介', item?.summary, { area: true, rows: 3 }),
    ];
    ui.dialog({
      title: (item ? '编辑' : '登记') + '实体', ok: '保存', fields,
      on: () => save(item ? 'PATCH' : 'POST', 'entities' + (item ? '/' + item.id : ''), {
        name: entered('name'), type: entered('type'), aliases: names(entered('aliases')), summary: entered('summary'),
        ...(item ? { baseVersion: item.version } : {}),
      }),
    });
  };
  actions.retire = ({ id }) => {
    const item = entityItem(id);
    if (!item) return;
    ui.dialog({
      title: '退役实体', ok: '退役', danger: true,
      fields: [{ label: '记录', text: item.name }],
      on: () => save('PATCH', 'entities/' + id, { state: 'retired', baseVersion: item.version }),
    });
  };
  actions.merge = ({ id }) => {
    const item = entityItem(id);
    if (!item) return;
    ui.dialog({
      title: '合并同义实体', ok: '合并', fields: [{ label: '来源实体', text: item.name },
        field('target', '目标实体名称或编号', '', required)],
      on: () => save('POST', 'entities/merge', { id, targetId: entered('target'), baseVersion: item.version }),
    });
  };
  actions.entityDetail = async ({ id }) => {
    try {
      const [item, ov] = await Promise.all([get('entities', { id, limit: 12 }), get('overview')]);
      if (ui.signal.aborted || tab !== 'entities' || !ui.shown('memory')) return;
      overview = ov;
      ui.dialog({
        title: '提及与关联记录', detail: entityEvidence(item, true),
        body: { type: 'view', id: 'atlas.evidence', data: '$.detail' },
      });
    } catch (reason) { ui.fail(reason); }
  };
  actions.focusEntity = ({ id }) => {
    ui.closeDialog();
    conditions('graph').q = focus = id;
    return tabTo('graph');
  };
  actions.graphFilter = () => {
    focus = conditions('graph').q.trim();
    const [kinds] = graphFilters(), node = graph?.nodes.find(({ id }) => id === selected);
    if (node && kinds.size && !kinds.has(node.kind)) { selected = undefined; detail = undefined; }
    return refreshTab();
  };
  changes.depth = (event) => { depth = event.target.value; return refreshTab(); };
  actions.pickNode = ({ id }) => pickNode(id).catch(ui.fail);
  actions.closeNode = () => {
    detailSerial++;
    selected = undefined;
    detail = undefined;
    ui.render();
  };
  actions.pan = ({ x, y }) => {
    camera.x = x + graphWidth / camera.zoom / 2;
    camera.y = y + graphHeight / camera.zoom / 2;
    ui.render();
  };
  actions.zoom = ({ v }) => {
    if (v === 'center') camera = initialCamera();
    else camera.zoom = Math.max(0.5, Math.min(4, camera.zoom * (v === 'in' ? 1.25 : 0.8)));
    ui.render();
  };
  actions.embedConfigure = async () => {
    if (!embedCtl.editable) return;
    try {
      const preview = await ui.request('GET', api + '/embed/preview');
      if (ui.signal.aborted || !ui.shown('memory') || !embedCtl.editable) return;
      const env = preview.environment;
      const tools = [env.uv && 'uv', env.python3 && 'python3'].filter(Boolean).join(ui.lang() === 'en' ? ', ' : '、');
      const selectedModel = preview.models.find((option) => option.current);
      const items = preview.models.map((option) => ({
        v: option.id, title: option.id + (option.recommended ? t('recommended') : '') + (option.current ? t('current') : ''),
        sub: [option.about, t('modelSpec', option.sizeGB, option.dimensions, option.contextTokens),
          t('modelReq', option.memoryGB, option.diskGB), option.hint].join(' · '),
      }));
      items.push({ v: 'custom', title: t('customModel'), sub: preview.customHint });
      const environment = [
        ({ darwin: 'macOS', win32: 'Windows', linux: 'Linux' })[env.os] || env.os, env.arch,
        t('envRam', env.memoryGB), t('envDisk', env.diskGB), tools || t('needPython'),
      ].join(' · ');
      ui.config.modelInstallDialog(ui.dialog, {
        id: 'hl-mem-model', title: t('title'), ok: t('install'), environment, items, selected: selectedModel?.id || 'custom',
        custom: { id: 'hl-mem-custom-model', value: selectedModel ? '' : preview.model, placeholder: t('customPlaceholder') },
        missing: t('errModelId'), install: (model) => ui.request('POST', api + '/embed/configure', { model, install: true }),
      });
    } catch (reason) { ui.fail(reason); }
  };
  actions.embedToggle = () => {
    if (embedCtl.locked) return;
    if (embedCtl.missing) return actions.embedConfigure();
    return ui.request('POST', api + '/embed/model/' + (embedCtl.on ? 'stop' : 'start')).catch(ui.fail);
  };
  actions.embedRetry = () => {
    if (!embedCtl.retryable) return;
    return ui.request('POST', api + '/embed/model/install').catch(ui.fail);
  };
  actions.embedUninstall = () => {
    if (embedCtl.removable) {
      ui.dialog({
        title: t('confirm'), ok: t('uninstall'), danger: true,
        on: () => ui.request('POST', api + '/embed/model/uninstall'),
      });
    }
  };
  actions.rebuild = () => {
    busyAction = true;
    ui.render();
    return ui.request('POST', '/api/memory/rebuild').then(() => {
      searchRefresh = true;
      return refreshTab();
    }).catch(ui.fail).finally(() => {
      busyAction = false;
      ui.render();
    });
  };

  return {
    models: { view }, actions, changes,
    update() {
      const shown = ui.shown('memory');
      if (!shown) {
        cancelCorpusRefresh();
        if (visible) {
          if (pending) { pending = false; tabDirty = true; }
          serial++;
        }
        visible = false;
        return;
      }
      if (!visible) {
        visible = true;
        let tabSwitched = false;
        if (typeof location !== 'undefined') {
          const url = new URL(location.href);
          const requested = url.hash === '#memory' ? url.searchParams.get('memory-atlas') : null;
          if (requested !== null) {
            url.searchParams.delete('memory-atlas');
            history.replaceState(history.state, '', url);
            if (validTabs.has(requested) && requested !== tab) {
              tab = requested;
              tabSwitched = true;
            }
          }
        }
        if (tab === 'graph' && !graphTab) {
          graphTab = new AbortController();
          bindNodeDrag(AbortSignal.any([ui.signal, graphTab.signal]));
        }
        const loads = [];
        if (!memoryList.ready()) loads.push(memoryList.load().catch(ui.fail));
        if (tab === 'notes' && !noteList.ready()) loads.push(noteList.load().catch(ui.fail));
        if (loads.length) return Promise.all(loads);
        const needsData = tabDirty || tabSwitched
          || (tab === 'overview' && !overview && status?.sync.state === 'ready')
          || ((tab === 'people' || tab === 'entities') && !lists.has(tab))
          || (tab === 'graph' && !graph && status?.sync.state === 'ready');
        if (needsData) {
          tabDirty = false;
          return refreshTab();
        }
      }
    },
    dispose() {
      cancelCorpusRefresh();
      graphTab?.abort();
      graphTab = undefined;
      serial++;
      detailSerial++;
      personDetailSerial++;
      for (const key of ['people', 'entities', 'graph']) ui.search.clear('atlas-' + key);
    },
  };
}
