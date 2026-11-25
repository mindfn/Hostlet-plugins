import { graphCanvas } from './graph.mjs';

const api = '/api/memory-atlas';
const dimensions = { taste: '品味', principle: '原则', fact: '事实', habit: '习惯' };
const entityTypes = { person: '人物', project: '项目主题', concept: '概念', tool: '工具组件', artifact: '产物文件' };
const eventKinds = { decision: '决定', correction: '纠错', milestone: '里程碑', preference: '偏好' };
const edgeKinds = { parent: '父子主题', topic_ref: '主题引用', thread: '同楼回复', chat_link: '文内链接', mentions: '实体提及', about: '认知关联' };
const nodeKinds = { entity: '实体', document: '文档', profile: '画像', event: '事件' };
const states = { active: '有效', retired: '已退役' };
const labels = { profiles: '人物与画像', entities: '实体与别名', events: '事件时间线', graph: '知识图谱', health: '索引与健康度' };
const edits = { profiles: '画像', entities: '实体', events: '认知事件' };
const controls = { profiles: {}, entities: {}, events: {}, graph: { depth: '1' } };
const pageSize = 24;
const main = document.querySelector('#workspace');
const toast = document.querySelector('#notice');
const status = document.querySelector('#index-status');
const editor = document.querySelector('#editor');
const editorForm = document.querySelector('#editor-form');
const editorError = document.querySelector('#editor-error');
const submit = document.querySelector('#editor-submit');
let current, requestId = 0, graphView, save, toastTimer;

const h = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const localDate = (at) => new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium' }).format(at);
const time = (at) => new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(at);
const dateInput = (at) => {
  const value = new Date(at);
  return new Date(at - value.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};
const pill = (key, names) => `<span class="tag" data-kind="${h(key)}">${h(names[key] ?? key)}</span>`;
const empty = (text) => `<div class="empty">${h(text)}</div>`;
const source = (value, label) => {
  if (!value?.topicId) return '';
  const address = '/#chat-' + encodeURIComponent(value.topicId) + (value.messageId ? '/' + encodeURIComponent(value.messageId) : '');
  return `<a class="citation" href="${address}">${h(label ?? (value.doc || (value.messageId ? '查看原消息' : '查看主题')))}</a>`;
};
const button = (act, name, id, cls = 'small') => `<button type="button" class="${cls}" data-${act}="${h(id)}">${h(name)}</button>`;
const options = (map, value, blank) => (blank ? `<option value="">${h(blank)}</option>` : '') +
  Object.entries(map).map(([id, label]) => `<option value="${h(id)}"${id === value ? ' selected' : ''}>${h(label)}</option>`).join('');
const field = (name, label, value, opts = {}) => `<label class="${opts.wide ? 'wide' : 'field'}"><span>${h(label)}</span>${fieldBody(name, value, opts)}</label>`;
function fieldBody(name, value, opts) {
  const required = opts.required ? ' required' : '';
  if (opts.options) return `<select name="${name}"${required}>${options(opts.options, value, opts.blank)}</select>`;
  if (opts.area) return `<textarea name="${name}"${required}>${h(value)}</textarea>`;
  return `<input name="${name}" type="${opts.type || 'text'}" value="${h(value)}"${required}${opts.placeholder ? ' placeholder="' + h(opts.placeholder) + '"' : ''}>`;
}
const labelBy = (map, key) => map[key] ?? key;
const query = (params) => new URLSearchParams(Object.entries(params).filter(([, value]) => value != null && value !== '')).toString();
const split = (text) => text.split(/[,，、\n]/).map((term) => term.trim()).filter(Boolean);

async function request(path, method = 'GET', body) {
  const res = await fetch(path, { method, ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
  if (!res.ok) {
    const error = await res.json().catch(() => null);
    throw new Error(error?.error || '请求失败 ' + res.status);
  }
  return res.json();
}

function notice(message) {
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 4000);
}

function editorOpen(title, fields, action, label = '保存') {
  document.querySelector('#editor-title').textContent = title;
  document.querySelector('#editor-fields').innerHTML = fields;
  editorError.hidden = true;
  submit.textContent = label;
  save = action;
  editor.showModal();
}
document.querySelector('#editor-close').onclick = () => editor.close();
document.querySelector('#editor-cancel').onclick = () => editor.close();
editorForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  submit.disabled = true;
  editorError.hidden = true;
  try {
    const result = await save(Object.fromEntries(new FormData(editorForm)));
    if (result?.conflict) {
      throw new Error('此记录已更新到 v' + result.record.version + '。请关闭弹窗后打开最新版本。');
    }
    editor.close();
    notice('已保存');
    refresh();
  } catch (error) {
    editorError.textContent = error.message;
    editorError.hidden = false;
    if (/已更新到/.test(error.message)) refresh();
  } finally { submit.disabled = false; }
});

function sourceFields(item) {
  return `<fieldset><legend>出处</legend>${field('sourceTopic', '主题编号', item?.topicId, { required: true, placeholder: 'top_…' })}
  ${field('sourceMessage', '消息编号', item?.messageId, { placeholder: 'msg_…' })}
  ${field('sourceDoc', '文件路径', item?.doc, { placeholder: 'files/手册.md 或 summary.md' })}</fieldset>`;
}
function edit(tab, item) {
  const required = { required: true };
  let fields;
  if (tab === 'profiles') {
    fields = field('subject', '人物', item?.subjectName, required) + field('dimension', '维度', item?.dimension, { options: dimensions, required: true }) +
      field('text', '画像内容', item?.text, { area: true, required: true }) + sourceFields(item?.source);
  } else if (tab === 'entities') {
    fields = field('name', '名称', item?.name, required) + field('type', '类型', item?.type, { options: entityTypes, required: true }) +
      field('aliases', '别名', item?.aliases?.join('、'), { placeholder: '用逗号或顿号分隔' }) + field('summary', '简介', item?.summary, { area: true });
  } else {
    fields = field('title', '标题', item?.title, required) + field('kind', '类型', item?.kind, { options: eventKinds, required: true }) +
      field('at', '发生时间', dateInput(item?.at ?? Date.now()), { required: true, type: 'datetime-local' }) +
      field('who', '当事人', item?.whoName) + field('entities', '关联实体', item?.entityNames?.join('、'), { placeholder: '可用实体名或别名，多个用顿号分隔' }) +
      field('summary', '摘要', item?.summary, { area: true, required: true }) + sourceFields(item?.source);
  }
  editorOpen((item ? '编辑' : '登记') + edits[tab], fields, (data) => {
    const { sourceTopic, sourceMessage, sourceDoc, ...body } = data;
    if (tab !== 'entities') {
      if (!sourceMessage.trim() && !sourceDoc.trim()) throw new Error('请填写消息编号或文件路径。');
      body.source = { topicId: sourceTopic.trim(), ...(sourceMessage.trim() ? { messageId: sourceMessage.trim() } : {}),
        ...(sourceDoc.trim() ? { doc: sourceDoc.trim() } : {}) };
    }
    if (tab === 'entities') body.aliases = split(body.aliases);
    if (tab === 'events') {
      body.entities = split(body.entities);
      body.at = new Date(body.at).getTime();
      if (!Number.isFinite(body.at)) throw new Error('请选择有效的日期时间。');
      if (!body.who.trim()) delete body.who;
    }
    if (item) body.baseVersion = item.version;
    return request(api + '/' + tab + (item ? '/' + encodeURIComponent(item.id) : ''), item ? 'PATCH' : 'POST', body);
  });
}

function retire(tab, item) {
  const name = item.name || item.title || item.text.slice(0, 55);
  const reason = tab === 'entities' ? '' : field('reason', '退役说明', '', { area: true });
  editorOpen('退役' + edits[tab], `<p class="prose">${h(name)}</p>` + reason,
    (values) => request(api + '/' + tab + '/' + encodeURIComponent(item.id), 'PATCH', { state: 'retired', baseVersion: item.version, ...values }), '退役');
}
function merge(item) {
  editorOpen('合并同义实体', `<p>将「${h(item.name)}」的别名与提及归到同类型的目标实体。</p>` +
    field('targetId', '目标实体名称或编号', '', { required: true }), ({ targetId }) =>
      request(api + '/entities/merge', 'POST', { id: item.id, targetId: targetId.trim(), baseVersion: item.version }), '合并');
}
function rowActions(tab, item) {
  if (item.state !== 'active') return '';
  return `<div class="actions">${button('edit', '编辑', item.id)}${tab === 'entities' ? button('merge', '合并', item.id) : ''}${button('retire', '退役', item.id, 'small danger')}</div>`;
}
const stateTag = (item) => item.state === 'retired' ? '<span class="tag retired">已退役</span>' : '';
const version = (item) => item.version ? 'v' + item.version : '自动引导';
const filter = (tab) => controls[tab];

function listQuery(tab) {
  const params = { ...filter(tab), limit: pageSize };
  if (tab === 'events') {
    if (params.since) params.since = new Date(params.since + 'T00:00:00').toISOString();
    if (params.until) params.until = new Date(params.until + 'T23:59:59.999').toISOString();
  }
  return query(params);
}

function listToolbar(tab) {
  const f = filter(tab);
  const terms = tab === 'profiles' ?
    field('subject', '人物', f.subject, { wide: true }) + field('dimension', '维度', f.dimension, { options: dimensions, blank: '全部维度' }) :
    tab === 'entities' ? field('query', '名称或别名', f.query, { wide: true, placeholder: '搜索实体' }) + field('type', '类型', f.type, { options: entityTypes, blank: '全部类型' }) :
    field('kind', '类型', f.kind, { options: eventKinds, blank: '全部类型' }) + field('who', '当事人', f.who) + field('entity', '关联实体', f.entity) +
    field('since', '起始日期', f.since, { type: 'date' }) + field('until', '结束日期', f.until, { type: 'date' }) + field('topicId', '主题编号', f.topicId);
  return `<form class="toolbar" id="list-filter">${terms}${field('state', '状态', f.state ?? 'active', { options: states })}<button type="submit">筛选</button>
    ${button('add', '登记' + edits[tab], tab, 'primary tail')}</form>`;
}

function paginate(data, f) {
  const offset = f.offset ?? 0;
  return data.total > pageSize ? `<div class="pagination"><span class="meta">${offset + 1}–${Math.min(data.total, offset + pageSize)} / ${data.total}</span>
    <div class="line"><button data-page="-1" type="button"${offset ? '' : ' disabled'}>上一页</button>
    <button data-page="1" type="button"${offset + pageSize < data.total ? '' : ' disabled'}>下一页</button></div></div>` : '';
}

function profilesPage(items) {
  const groups = Map.groupBy(items, (item) => item.subjectName);
  return [...groups].map(([name, rows]) => `<section class="list-section"><h2>${h(name)}</h2><div class="grid">${rows.map((item) =>
    `<article class="card"><div class="card-top"><span>${pill(item.dimension, dimensions)} ${stateTag(item)}</span><span class="meta">${version(item)}</span></div>
      <p class="prose">${h(item.text)}</p>${source(item.source)}${rowActions('profiles', item)}</article>`).join('')}</div></section>`).join('');
}

function entitiesPage(items) {
  return `<div class="grid">${items.map((item) => `<article class="card">
    <div class="card-top"><h3>${h(item.name)}</h3><span>${pill(item.type, entityTypes)} ${stateTag(item)}</span></div>
    ${item.aliases.length ? '<div class="line">' + item.aliases.map((name) => `<span class="tag">${h(name)}</span>`).join('') + '</div>' : ''}
    ${item.summary ? `<p class="prose">${h(item.summary)}</p>` : ''}
    <span class="meta">${h(item.id)} · ${version(item)}</span>
    <details data-entity="${h(item.id)}"><summary>提及与关联记录</summary><div class="detail"></div></details>
    ${rowActions('entities', item)}${item.state === 'active' ? `<div>${button('focus', '图谱聚焦', item.id)}</div>` : ''}
  </article>`).join('')}</div>`;
}

function eventsPage(items) {
  const groups = Map.groupBy(items, (item) => localDate(item.at));
  return `<div class="timeline">${[...groups].map(([day, rows]) => `<h2 class="day">${day}</h2>${rows.map((item) => `<article class="card timeline-only">
    <div class="card-top"><div class="line">${pill(item.kind, eventKinds)}${stateTag(item)}<h3>${h(item.title)}</h3></div><time class="meta">${time(item.at)}</time></div>
    <p class="prose">${h(item.summary)}</p>
    <span class="meta">${h([item.whoName, ...item.entityNames, version(item)].filter(Boolean).join(' · '))}</span>
    ${source(item.source)}${rowActions('events', item)}</article>`).join('')}`).join('')}</div>`;
}

async function entityDetails(detail) {
  if (detail.dataset.loaded || !detail.open) return;
  detail.dataset.loaded = '';
  const pane = detail.querySelector('.detail');
  try {
    const data = await request(api + '/entities?' + query({ id: detail.dataset.entity, limit: 12 }));
    pane.innerHTML = entityEvidence(data);
  } catch (error) {
    pane.textContent = error.message;
    delete detail.dataset.loaded;
  }
}
function entityEvidence(data) {
  const mentions = data.mentions.map((m) => `<li>${source(m.source, m.source.doc ? m.source.doc + (m.heading ? ' §' + m.heading : '') + ' L' + m.line + (m.endLine !== m.line ? '–L' + m.endLine : '') : undefined)}
    <p class="meta">${h(m.excerpt)}</p></li>`).join('');
  return (data.canonical ? `<p>合并到 ${h(data.canonical.name)}</p>` : '') +
    (data.profileItems.length ? '<h3>人物画像</h3>' + data.profileItems.map((p) => `<p>${pill(p.dimension, dimensions)} ${h(p.text.slice(0, 120))} ${source(p.source)}</p>`).join('') : '') +
    (data.events.length ? '<h3>关联事件</h3>' + data.events.map((e) => `<p>${h(e.title)} ${source(e.source)}</p>`).join('') : '') +
    (mentions ? '<h3>文档提及</h3><ul>' + mentions + '</ul>' : '<p class="meta">暂未发现文档提及。</p>');
}

function bindList(tab, data) {
  const byId = new Map(data.items.map((item) => [item.id, item]));
  main.querySelector('#list-filter').onsubmit = (event) => {
    event.preventDefault();
    controls[tab] = Object.fromEntries(new FormData(event.currentTarget));
    refresh();
  };
  main.querySelectorAll('[data-add]').forEach((el) => { el.onclick = () => edit(tab); });
  main.querySelectorAll('[data-edit]').forEach((el) => { el.onclick = () => edit(tab, byId.get(el.dataset.edit)); });
  main.querySelectorAll('[data-retire]').forEach((el) => { el.onclick = () => retire(tab, byId.get(el.dataset.retire)); });
  main.querySelectorAll('[data-merge]').forEach((el) => { el.onclick = () => merge(byId.get(el.dataset.merge)); });
  main.querySelectorAll('[data-entity]').forEach((el) => el.addEventListener('toggle', () => entityDetails(el)));
  main.querySelectorAll('[data-focus]').forEach((el) => { el.onclick = () => { controls.graph.focus = el.dataset.focus; location.hash = 'graph'; }; });
  main.querySelectorAll('[data-page]').forEach((el) => { el.onclick = () => {
    const f = filter(tab);
    f.offset = Math.max(0, (f.offset ?? 0) + Number(el.dataset.page) * pageSize);
    refresh();
  }; });
}

const checks = (group, names) => `<div class="checks">${Object.entries(names).map(([value, label]) =>
  `<label><input type="checkbox" data-${group}="${value}" checked> ${h(label)}</label>`).join('')}</div>`;

function graphPage(graph, overview) {
  const f = controls.graph;
  return `<form class="toolbar" id="graph-filter">${field('focus', '聚焦实体或主题', f.focus, { wide: true, placeholder: '实体、别名或主题编号' })}
    ${field('depth', '关系范围', f.depth, { options: { 1: '一跳', 2: '两跳' } })}<button type="submit">聚焦</button></form>` +
    (!overview.available ? empty('在记忆页选用「认知图谱记忆」即可浏览关系。') : !graph.nodes.length ? empty(f.focus ? '没有找到这个实体或主题。' : '索引中暂时没有关系。') :
    `<div class="graph-region"><div class="graph-pane">
      <div class="graph-stage"><canvas id="atlas-canvas" aria-label="知识关系图"></canvas>
        <div class="zoom"><button type="button" data-zoom="out" aria-label="缩小">−</button><button type="button" data-zoom="in" aria-label="放大">＋</button><button type="button" data-zoom="center">居中</button></div>
      </div>
      <div class="graph-filters"><span class="meta">节点类型</span>${checks('node', nodeKinds)}
        <span class="meta">关系类型</span>${checks('edge', edgeKinds)}</div>
    </div><aside class="card graph-aside"><h2>节点详情</h2>
      <select id="graph-selection" aria-label="选择节点">${options(Object.fromEntries(graph.nodes.map((node) => [node.id, node.label])), graph.focus, '选择图中节点')}</select>
      <div class="detail" id="graph-detail"></div></aside></div>`);
}

function bindGraph(graph) {
  main.querySelector('#graph-filter').onsubmit = (event) => {
    event.preventDefault();
    controls.graph = Object.fromEntries(new FormData(event.currentTarget));
    refresh();
  };
  const canvas = main.querySelector('#atlas-canvas');
  if (!canvas) return;
  const detail = main.querySelector('#graph-detail'), choose = main.querySelector('#graph-selection');
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const css = getComputedStyle(main), prop = (name) => css.getPropertyValue(name).trim();
  let chosen;
  async function selection(id) {
    chosen = id;
    choose.value = id ?? '';
    const node = nodes.get(id);
    if (!node) { detail.textContent = ''; return; }
    detail.innerHTML = `<div class="line"><h3>${h(node.label)}</h3>${pill(node.kind, nodeKinds)}</div>
      ${node.text ? '<p class="prose">' + h(node.text) + '</p>' : ''}${source(node.source)}<div class="detail" data-links></div>`;
    const linked = detail.querySelector('[data-links]');
    if (node.kind === 'entity') {
      try {
        const entity = await request(api + '/entities?' + query({ id, limit: 5 }));
        if (chosen === id) linked.innerHTML = entityEvidence(entity);
      } catch (error) { if (chosen === id) linked.textContent = error.message; }
    } else {
      const related = graph.edges.flatMap((edge) => edge.source === id ? [edge.target] : edge.target === id ? [edge.source] : []);
      linked.innerHTML = [...new Set(related)].slice(0, 8).map((neighbor) =>
        `<div class="line">${button('neighbor', nodes.get(neighbor).label, neighbor)}${source(nodes.get(neighbor).source)}</div>`).join('');
      linked.querySelectorAll('[data-neighbor]').forEach((el) => { el.onclick = () => graphView.select(el.dataset.neighbor); });
    }
  }
  graphView = graphCanvas(canvas, graph, {
    entity: prop('--accent'), document: prop('--muted'), profile: '#5679a9', event: '#ba7732',
    edge: prop('--line'), text: prop('--ink'), background: prop('--card'),
  }, selection);
  const checked = (group) => new Set([...main.querySelectorAll('[data-' + group + ']:checked')].map((el) => el.dataset[group]));
  const update = () => graphView.filters(checked('node'), checked('edge'));
  main.querySelectorAll('[data-node],[data-edge]').forEach((el) => { el.onchange = update; });
  main.querySelectorAll('[data-zoom]').forEach((el) => { el.onclick = () => {
    if (el.dataset.zoom === 'center') graphView.center();
    else graphView.scale(el.dataset.zoom === 'in' ? 1.25 : .8);
  }; });
  choose.onchange = () => graphView.select(choose.value);
  if (graph.focus) graphView.select(graph.focus);
}

function healthPage(data) {
  const corpus = Object.values(data.counts).reduce((sum,n) => sum + n, 0);
  const sync = data.sync;
  const bars = Object.entries(data.edges.byKind).map(([kind, n]) => `<div class="measure">
    <span>${labelBy(edgeKinds, kind)}</span><progress value="${n}" max="${Math.max(1, data.edges.total)}" aria-label="${labelBy(edgeKinds, kind)}"></progress><span>${n}</span></div>`).join('');
  return `<div class="health"><section class="card"><div class="card-top"><h2>语料覆盖</h2>
    <button type="button" class="primary" data-rebuild${data.available && sync?.state === 'ready' ? '' : ' disabled'}>重建索引</button></div>
    <progress value="${data.documents}" max="${Math.max(1, corpus, data.documents)}" aria-label="语料覆盖"></progress>
    <p>${data.documents} / ${corpus} 份文档 · ${data.passages} 个段落 · ${(data.indexBytes / 1024 ** 2).toFixed(1)} MB</p>
    <p class="meta">上次同步 ${sync?.syncedAt ? time(sync.syncedAt) : '—'} · 上次重建 ${sync?.rebuiltAt ? time(sync.rebuiltAt) : '—'}</p>
    ${!data.available ? '<p>在记忆页选用认知图谱后可重建。</p>' : ''}</section>
    <section class="card"><h2>关系分布</h2>${bars}</section>
    <div class="grid"><section class="card"><h2>出处待核查 · ${data.missingSources.length}</h2>
      ${data.missingSources.length ? '<ul>' + data.missingSources.slice(0, 12).map((x) => `<li>${h(x.title)} ${source(x.source)}</li>`).join('') + '</ul>' : '<p class="meta">有效画像和事件均有可定位出处。</p>'}</section>
    <section class="card"><h2>孤立实体 · ${data.orphans.length}</h2>
      ${data.orphans.length ? '<ul>' + data.orphans.slice(0, 12).map((x) => `<li>${h(x.name)}</li>`).join('') + '</ul>' : '<p class="meta">暂无孤立实体。</p>'}</section></div>
    </div>`;
}

async function refresh() {
  const tab = Object.hasOwn(labels, location.hash.slice(1)) ? location.hash.slice(1) : 'profiles';
  const stamp = ++requestId;
  graphView?.dispose(); graphView = undefined;
  document.querySelectorAll('.tabs a').forEach((link) => {
    if (link.hash === '#' + tab) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
  if (current !== tab) main.innerHTML = empty('正在读取' + labels[tab] + '…');
  current = tab;
  try {
    const [overview, data] = await Promise.all([
      request(api + '/overview'),
      tab === 'health' ? null : request(api + '/' + tab + '?' + (tab === 'graph' ? query({ ...filter(tab), limit: 52 }) : listQuery(tab))),
    ]);
    if (stamp !== requestId) return;
    status.toggleAttribute('data-waiting', overview.sync?.state !== 'ready');
    status.textContent = { ready: '索引已同步', syncing: '同步中', error: '同步失败' }[overview.sync?.state] || 'Atlas 索引未启用';
    if (tab === 'graph') {
      main.innerHTML = graphPage(data, overview);
      bindGraph(data);
    } else if (tab === 'health') {
      main.innerHTML = healthPage(overview);
      const rebuild = main.querySelector('[data-rebuild]');
      rebuild.onclick = async () => {
        rebuild.disabled = true;
        status.textContent = '正在重建';
        try {
          await request('/api/memory/rebuild', 'POST');
          notice('索引已重建');
        } catch (error) { notice(error.message); }
        refresh();
      };
    } else {
      const display = { profiles: profilesPage, entities: entitiesPage, events: eventsPage }[tab];
      main.innerHTML = listToolbar(tab) + (data.items.length ? display(data.items) : empty('当前筛选没有记录。')) + paginate(data, filter(tab));
      bindList(tab, data);
    }
  } catch (error) {
    if (stamp !== requestId) return;
    main.innerHTML = empty(error.message) + '<p><button type="button" data-retry>重新读取</button></p>';
    main.querySelector('[data-retry]').onclick = refresh;
  }
}
window.addEventListener('hashchange', refresh);
refresh();
