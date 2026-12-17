/* Travel & Map Planning Plugin — Custom PDL Components (0.3.0 minimal UI + 24h schedule timeline) */
'use strict';
(() => {
  const esc = (v) =>
    String(v ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  const h = typeof globalThis.h === 'function' ? globalThis.h : esc;

  const safeHref = (raw) => {
    if (typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    if (!trimmed) return '';
    try {
      const u = new URL(trimmed);
      if (u.protocol === 'https:' || u.protocol === 'http:' || u.protocol === 'amapuri:') return u.toString();
    } catch {
      return '';
    }
    return '';
  };

  const safeImgSrc = (raw) => {
    if (typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    if (!trimmed) return '';
    if (/^\/api\/plugins\/travel\/media\/[A-Za-z0-9_%-]+\/img_[a-z0-9]+_[a-f0-9]+\.(png|jpg|webp|gif)$/.test(trimmed)) {
      return trimmed;
    }
    try {
      const u = new URL(trimmed);
      if (u.protocol === 'https:' || u.protocol === 'http:') return u.toString();
    } catch {
      return '';
    }
    return '';
  };

  /** Safe lightweight Markdown + pasted image + auto-link renderer (HTML-escaped first). */
  const renderRichNotes = (rawText, legacyRefs = []) => {
    const text = String(rawText ?? '').replace(/\r\n/g, '\n');
    const formatInline = (line) => {
      const tokens = [];
      const put = (html) => {
        const key = `\x00TOK${tokens.length}\x00`;
        tokens.push(html);
        return key;
      };
      let s = line;
      // 1. Images: ![alt](src)
      s = s.replace(/!\[([^\]]*)\]\(((?:[^()\s]+|\([^()\s]*\))+)\)/g, (_m, alt, url) => {
        const src = safeImgSrc(url);
        if (!src) return h(_m);
        const safeAlt = h(alt || '图片');
        return put(
          `<a class="tr-md-img-link" href="${h(src)}" target="_blank" rel="noopener noreferrer"><img class="tr-md-img" src="${h(src)}" alt="${safeAlt}" loading="lazy" /></a>`,
        );
      });
      // 2. Markdown links: [label](url) (supports balanced parentheses in URLs)
      s = s.replace(/\[([^\]]+)\]\(((?:[^()\s]+|\([^()\s]*\))+)\)/g, (_m, label, url) => {
        const href = safeHref(url);
        if (!href) return h(label);
        return put(`<a class="tr-md-link" href="${h(href)}" target="_blank" rel="noopener noreferrer">${h(label)} ↗</a>`);
      });
      // 3. Inline code: `code`
      s = s.replace(/`([^`\n]+)`/g, (_m, code) => put(`<code class="tr-md-code">${h(code)}</code>`));
      // 4. Bare http/https URLs
      s = s.replace(/(https?:\/\/[^\s<>"'`)\]]+)/g, (rawUrl) => {
        const href = safeHref(rawUrl);
        if (!href) return h(rawUrl);
        return put(`<a class="tr-md-link" href="${h(href)}" target="_blank" rel="noopener noreferrer">${h(rawUrl)} ↗</a>`);
      });
      // Escape remaining plain text, then apply simple bold
      let escaped = h(s);
      escaped = escaped.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
      return escaped.replace(/\x00TOK(\d+)\x00/g, (_m, idx) => tokens[Number(idx)] || '');
    };

    const parts = [];
    const lines = text.split('\n');
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) {
        if (parts.length && parts[parts.length - 1] !== '<div class="tr-md-gap"></div>') {
          parts.push('<div class="tr-md-gap"></div>');
        }
        continue;
      }
      const hMatch = /^(#{1,3})\s+(.+)$/.exec(trimmed);
      if (hMatch) {
        parts.push(`<div class="tr-md-h">${formatInline(hMatch[2])}</div>`);
        continue;
      }
      const liMatch = /^[-*•]\s+(.+)$/.exec(trimmed);
      if (liMatch) {
        parts.push(`<div class="tr-md-li"><span class="tr-md-bullet">•</span><span>${formatInline(liMatch[1])}</span></div>`);
        continue;
      }
      parts.push(`<div class="tr-md-p">${formatInline(trimmed)}</div>`);
    }

    const refLinks = (Array.isArray(legacyRefs) ? legacyRefs : [])
      .map((r) => {
        const href = safeHref(r?.url);
        if (!href) return '';
        return `<a class="tr-md-link" href="${h(href)}" target="_blank" rel="noopener noreferrer">${h(r.title || href)} ↗</a>`;
      })
      .filter(Boolean);
    if (refLinks.length) {
      parts.push(`<div class="tr-md-refs">${refLinks.join('')}</div>`);
    }
    return parts.join('');
  };
  globalThis.__travelRenderRichNotes = renderRichNotes;

  /** Shared canonical day order (identical to model.ts sortTripDaysCanonical). */
  const sortDaysCanonical = (days) => {
    const list = Array.isArray(days) ? days : [];
    const dated = list
      .filter((d) => typeof d?.date === 'string' && d.date.length > 0)
      .sort((a, b) => a.date.localeCompare(b.date) || a.dayIndex - b.dayIndex);
    const undated = list
      .filter((d) => !(typeof d?.date === 'string' && d.date.length > 0))
      .sort((a, b) => a.dayIndex - b.dayIndex);
    const out = [];
    let i = 0;
    let j = 0;
    while (i < dated.length && j < undated.length) {
      if (undated[j].dayIndex < dated[i].dayIndex) out.push(undated[j++]);
      else out.push(dated[i++]);
    }
    while (i < dated.length) out.push(dated[i++]);
    while (j < undated.length) out.push(undated[j++]);
    return out;
  };

  const MODE_LABELS = {
    motorcycle: '摩旅',
    drive: '自驾',
    transit: '高铁/公交',
    flight: '航班',
    walk: '步行',
    bike: '骑行',
    ferry: '轮渡',
    cablecar: '索道',
    other: '交通',
  };

  const KIND_COLORS = {
    origin: '#2563eb',
    return: '#2563eb',
    sight: '#0284c7',
    food: '#ea580c',
    lodging: '#7c3aed',
    supply: '#059669',
    transit_hub: '#4f46e5',
    waypoint: '#64748b',
    prep: '#db2777',
  };

  const KIND_SHORT_LABELS = {
    origin: '出发',
    return: '返程',
    sight: '游览',
    food: '饮食',
    lodging: '住宿',
    supply: '补给',
    transit_hub: '交通',
    waypoint: '途经',
    prep: '筹备',
  };

  const DAY_COLORS = ['#2563eb', '#059669', '#d97706', '#dc2626', '#7c3aed', '#0891b2'];
  const dayColor = (dayIndex) => DAY_COLORS[(Math.max(1, Number(dayIndex) || 1) - 1) % DAY_COLORS.length];

  const fmtDist = (m) => (m == null ? '' : m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`);
  const fmtDur = (sec) => {
    if (sec == null) return '';
    const mins = Math.round(sec / 60);
    if (mins < 60) return `${mins}分`;
    const hr = Math.floor(mins / 60);
    const rem = mins % 60;
    return rem ? `${hr}h ${rem}m` : `${hr}h`;
  };

  const parseClockMin = (hhmm) => {
    if (typeof hhmm !== 'string') return null;
    const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
    if (!m) return null;
    const hh = Number(m[1]);
    const mm = Number(m[2]);
    if (hh < 0 || hh > 24 || mm < 0 || mm > 59) return null;
    if (hh === 24 && mm > 0) return null;
    return hh * 60 + mm;
  };

  const diffIsoDays = (a, b) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(a || '') || !/^\d{4}-\d{2}-\d{2}$/.test(b || '')) return 0;
    const [ay, am, ad] = a.split('-').map(Number);
    const [by, bm, bd] = b.split('-').map(Number);
    return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86400000);
  };

  const addIsoDays = (iso, delta) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso || '')) return '';
    const [y, m, d] = iso.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + delta));
    return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
  };

  /** Shared date-range selector reusing Hostlet's native PDL_COMPONENTS.calendar */
  const renderRangePicker = (rp) => {
    if (!rp) return '';
    if (!rp.hasDates) {
      const opts = (rp.dayFallbackOptions || [])
        .map(([val, label]) => `<option value="${h(val)}" ${String(rp.dayFilter) === String(val) ? 'selected' : ''}>${h(label)}</option>`)
        .join('');
      return `<select class="tr-day-sel" data-change="plugin:travel/selectDayFallback" aria-label="日期范围">${opts}</select>`;
    }

    const filtered = Boolean(rp.rangeStart && rp.rangeEnd);
    const calHtml =
      rp.open && typeof PDL_COMPONENTS.calendar === 'function'
        ? PDL_COMPONENTS.calendar(rp.calendar, {})
        : '';

    return `
      <div class="tr-range-wrap">
        <div class="tr-range-trigger-group">
          <button type="button" class="tr-range-btn ${filtered ? 'on' : ''}" data-act="plugin:travel/toggleRangePicker">
            <span>${h(rp.rangeLabel || '全部日期')}</span>
          </button>
          ${filtered ? `<button type="button" class="tr-range-clear" data-act="plugin:travel/clearDateRange" title="查看全部">×</button>` : ''}
        </div>
        ${
          rp.open
            ? `<div class="tr-range-pop" role="dialog" aria-label="选择日期范围">
                <div class="tr-range-pop-h">
                  <button type="button" class="tr-icon-btn" data-act="plugin:travel/moveRangeMonth" data-delta="-1" aria-label="上个月">‹</button>
                  <span class="tr-range-month">${h(rp.monthTitle)}</span>
                  <button type="button" class="tr-icon-btn" data-act="plugin:travel/moveRangeMonth" data-delta="1" aria-label="下个月">›</button>
                  <button type="button" class="tr-mini-btn" data-act="plugin:travel/clearDateRange">全部</button>
                </div>
                ${rp.pickingEnd ? '<div class="tr-range-hint">再点一天作为结束日期</div>' : ''}
                ${calHtml}
              </div>`
            : ''
        }
      </div>`;
  };

  /** Empty current topic right card */
  PDL_COMPONENTS['plugin:travel/tripIndex'] = () => `
    <div class="tr-empty-side tr-hud-float-right">
      <button type="button" class="tr-btn primary" data-act="plugin:travel/openTripDialog">＋ 新建方案</button>
      <div class="tr-muted">也可直接在地图搜点或点「标点」开始。</div>
    </div>`;

  const EYE_OPEN_SVG =
    '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>';
  const EYE_OFF_SVG =
    '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" x2="22" y1="2" y2="22"/></svg>';

  function renderPlanPopover(props) {
    if (!props?.planMenuOpen) return '';
    const hasTrip = !!props.hasTrip;
    const planOptions = Array.isArray(props.planOptions) ? props.planOptions : [];
    const activeTripId = props.activeTripId || '';
    const planSelectHtml =
      planOptions.length > 1
        ? `<select id="tr-plan-select" class="tr-hud-select" data-change="plugin:travel/selectPlan" aria-label="切换方案">
            ${planOptions
              .map(([id, label]) => `<option value="${h(id)}" ${id === activeTripId ? 'selected' : ''}>${h(label)}</option>`)
              .join('')}
           </select>`
        : '';
    return `<div class="tr-hud-plan-pop" role="dialog" aria-label="方案管理">
      ${planSelectHtml}
      <div class="tr-hud-plan-acts">
        ${
          hasTrip
            ? `<button type="button" class="tr-mini-btn" data-act="plugin:travel/openNewTripDialog">＋ 新建</button>
               <button type="button" class="tr-mini-btn" data-act="plugin:travel/openTripDialog">✎ 编辑</button>
               <button type="button" class="tr-mini-btn" data-act="plugin:travel/recompute" ${props.busy ? 'disabled' : ''}>↻ 重算</button>
               <button type="button" class="tr-mini-btn primary" data-act="plugin:travel/openSyncModal" ${props.busy ? 'disabled' : ''}>同步手机</button>
               <button type="button" class="tr-mini-btn" data-act="plugin:travel/switchViewScope" data-scope="all">全部方案</button>
               <button type="button" class="tr-mini-btn danger" data-act="plugin:travel/confirmDeleteCurrentPlan" ${props.busy ? 'disabled' : ''}>删除</button>`
            : `<button type="button" class="tr-mini-btn primary" data-act="plugin:travel/openTripDialog">＋ 新建方案</button>
               <button type="button" class="tr-mini-btn" data-act="plugin:travel/switchViewScope" data-scope="all">全部方案</button>`
        }
      </div>
    </div>`;
  }

  /**
   * Unified Single-Row Top Header for Schedule / Checklist / All-Plans
   * Left: view tabs (路线与地图 / 日程安排 / 准备清单) + compact plan menu pill
   * Right: date range picker + primary add action (on Schedule) or sync (on Checklist)
   */
  PDL_COMPONENTS['plugin:travel/topHeader'] = (props) => {
    if (!props) return '';
    const scope = props.scope === 'all' ? 'all' : 'current';
    const hasTrip = !!props.hasTrip;
    const tab = props.tab || 'schedule';
    const title = props.title || '行程规划';

    if (scope === 'all') {
      return `
        <header class="tr-top-header">
          <div class="tr-top-left">
            ${
              hasTrip
                ? `<button type="button" class="tr-top-back-btn" data-act="plugin:travel/switchViewScope" data-scope="current">← 返回当前方案</button>`
                : ''
            }
            <span class="tr-top-scope-title">全部方案</span>
          </div>
          <div class="tr-top-right">
            <button type="button" class="tr-mini-btn primary" data-act="plugin:travel/openNewTripDialog">＋ 新建方案</button>
          </div>
        </header>`;
    }

    const planPopHtml = renderPlanPopover(props);
    const rightHtml =
      tab === 'schedule'
        ? `${renderRangePicker(props.rangePicker)}
           <button type="button" class="tr-mini-btn primary tr-top-add-btn" data-act="plugin:travel/openAddActivityDialog">＋ 添加活动</button>`
        : tab === 'checklist'
          ? `<button type="button" class="tr-mini-btn" data-act="plugin:travel/openSyncModal" ${props.busy ? 'disabled' : ''}>同步手机</button>`
          : '';

    return `
      <header class="tr-top-header">
        <div class="tr-top-left">
          <nav class="tr-top-tabs" role="tablist" aria-label="视图切换">
            <button type="button" class="tr-top-tab ${tab === 'map' ? 'on' : ''}" data-act="plugin:travel/switchViewTab" data-tab="map">路线与地图</button>
            <button type="button" class="tr-top-tab ${tab === 'schedule' ? 'on' : ''}" data-act="plugin:travel/switchViewTab" data-tab="schedule">日程安排</button>
            <button type="button" class="tr-top-tab ${tab === 'checklist' ? 'on' : ''}" data-act="plugin:travel/switchViewTab" data-tab="checklist">准备清单</button>
          </nav>
          <div class="tr-top-plan-wrap">
            <button type="button" class="tr-top-plan-btn" data-act="plugin:travel/togglePlanMenu" title="切换方案、编辑、重算或同步手机">
              <span class="tr-top-plan-name">${h(title)}</span>
              <span class="tr-hud-caret" aria-hidden="true">▾</span>
            </button>
            ${planPopHtml}
          </div>
        </div>
        <div class="tr-top-right">
          ${rightHtml}
        </div>
      </header>`;
  };

  /**
   * Floating Left HUD + Top-Center Scope Pill over Full-Bleed Map Stage
   */
  PDL_COMPONENTS['plugin:travel/mapHudLeft'] = (props) => {
    if (!props || props.focusMode) return '';
    const hasTrip = !!props.hasTrip;
    const leftOpen = props.leftHudOpen !== false;
    const tab = props.tab || 'map';
    const title = props.title || '行程规划';
    const subtitle = props.subtitle || '';
    const mapScope = props.mapScope || 'full';
    const hasLongHaul = !!props.hasLongHaul;

    const planPopHtml = renderPlanPopover(props);

    const railHtml = leftOpen && hasTrip
      ? `<nav class="tr-hud-rail" aria-label="视图切换">
          <button type="button" class="tr-rail-btn ${tab === 'map' ? 'on' : ''}" data-act="plugin:travel/switchViewTab" data-tab="map" title="路线与地图">
            <span class="tr-rail-ic" aria-hidden="true">⌖</span>
            <span>路线</span>
          </button>
          <button type="button" class="tr-rail-btn ${tab === 'schedule' ? 'on' : ''}" data-act="plugin:travel/switchViewTab" data-tab="schedule" title="日程安排">
            <span class="tr-rail-ic" aria-hidden="true">◫</span>
            <span>日程</span>
          </button>
          <button type="button" class="tr-rail-btn ${tab === 'checklist' ? 'on' : ''}" data-act="plugin:travel/switchViewTab" data-tab="checklist" title="准备清单">
            <span class="tr-rail-ic" aria-hidden="true">☑</span>
            <span>清单</span>
          </button>
        </nav>`
      : '';

    const scopePillHtml = hasTrip
      ? `<div class="tr-hud-scope-pill" role="group" aria-label="地图显示范围">
          ${
            hasLongHaul
              ? `<button type="button" class="tr-scope-btn ${mapScope === 'main' ? 'on' : ''}" data-act="plugin:travel/setMapScope" data-scope="main" title="仅看目的地当地行程，隐藏跨省往返大交通">仅当地</button>
                 <button type="button" class="tr-scope-btn ${mapScope === 'full' ? 'on' : ''}" data-act="plugin:travel/setMapScope" data-scope="full" title="查看含出发地与返程大交通的完整路线">含往返</button>`
              : `<button type="button" class="tr-scope-btn ${mapScope === 'full' ? 'on' : ''}" data-act="plugin:travel/setMapScope" data-scope="full" title="查看全部行程点位">全部</button>`
          }
          <button type="button" class="tr-scope-btn ${mapScope === 'day' ? 'on' : ''}" data-act="plugin:travel/setMapScope" data-scope="day" title="逐日聚焦单天行程，支持左右切天">按天</button>
        </div>`
      : '';

    return `
      <div class="tr-hud-top-left">
        <div class="tr-hud-head-bar">
          <button type="button" class="tr-hud-menu-btn ${leftOpen ? 'on' : ''}" data-act="plugin:travel/toggleLeftHud" title="${leftOpen ? '收起左侧菜单' : '展开左侧菜单'}" aria-label="收起或展开左侧菜单">≡</button>
          <button type="button" class="tr-hud-title-btn" data-act="plugin:travel/togglePlanMenu" title="切换方案与同步操作">
            <span class="tr-hud-title-main">${h(title)}</span>
            ${subtitle ? `<span class="tr-hud-title-sub">${h(subtitle)}</span>` : ''}
            <span class="tr-hud-caret" aria-hidden="true">▾</span>
          </button>
        </div>
        ${planPopHtml}
        ${railHtml}
      </div>
      ${scopePillHtml}`;
  };

  /** All-plans list view (`scope === 'all'`) */
  PDL_COMPONENTS['plugin:travel/tripList'] = (props) => {
    const trips = props?.trips || [];
    if (!trips.length) {
      return '<div class="tr-muted tr-pad">暂无行程方案。</div>';
    }
    const cards = trips
      .map(
        (t) => `
      <a class="tr-trip-row" href="#chat-${h(t.topicId)}">
        <div class="tr-trip-row-main">
          <div class="tr-trip-row-t">${h(t.title)}</div>
          <div class="tr-muted">${h(t.topicTitle || '')}${t.startDate ? ` · ${h(t.startDate)}${t.endDate ? ' ~ ' + h(t.endDate) : ''}` : ''}</div>
        </div>
        <span class="tr-muted">${t.dayCount}天 · ${t.stopCount}站</span>
      </a>`,
      )
      .join('');
    return `<div class="tr-scroll-body"><div class="tr-trip-list">${cards}</div></div>`;
  };

  /**
   * Tab 1 Right Panel: Collapsible Floating Route Drawer (date range, day stepper, temp stop skip A->C, candidates, route cruise)
   */
  PDL_COMPONENTS['plugin:travel/routePanel'] = (props) => {
    const bundle = props?.bundle;
    if (!bundle) return '';
    if (props?.focusMode) return '';
    const { stops = [], legs = [] } = bundle;
    const isFloating = !!props?.floating;
    const isOpen = props?.open !== false;
    const visibleDays = sortDaysCanonical((props?.visibleDays || bundle.days || []).filter((d) => d.dayIndex >= 1));
    const selectedStopId = props?.selectedStopId || '';
    const longHaulExcludedSet = new Set(Array.isArray(props?.longHaulExcludedIds) ? props.longHaulExcludedIds : []);
    const tempSkippedSet = new Set(Array.isArray(props?.tempSkippedIds) ? props.tempSkippedIds : []);
    const bypassByFromId = props?.bypassByFromId && typeof props.bypassByFromId === 'object' ? props.bypassByFromId : {};
    const legByPair = new Map();
    for (const l of legs) legByPair.set(`${l.fromStopId}->${l.toStopId}`, l);

    const orderedRouteStops = [];
    for (const day of visibleDays) {
      for (const s of stops.filter(
        (x) =>
          x.dayIndex === day.dayIndex &&
          x.kind !== 'prep' &&
          x.status !== 'skipped' &&
          !longHaulExcludedSet.has(x.id),
      )) {
        orderedRouteStops.push(s);
      }
    }
    const activeStopCount = orderedRouteStops.filter((s) => !tempSkippedSet.has(s.id)).length;

    if (isFloating && !isOpen) {
      return `
        <button type="button" class="tr-route-collapsed-pill" data-act="plugin:travel/toggleRightHud" title="展开途经点浮窗">
          <span>途经点 · ${activeStopCount} 站</span>
          <span aria-hidden="true">◂</span>
        </button>`;
    }

    const nextStopById = new Map();
    for (let i = 0; i < orderedRouteStops.length - 1; i++) {
      nextStopById.set(orderedRouteStops[i].id, orderedRouteStops[i + 1].id);
    }

    const groupsHtml = visibleDays
      .map((day) => {
        const dayStops = stops.filter(
          (s) =>
            s.dayIndex === day.dayIndex &&
            s.kind !== 'prep' &&
            s.status !== 'skipped' &&
            !longHaulExcludedSet.has(s.id),
        );
        if (!dayStops.length) return '';
        const color = dayColor(day.dayIndex);
        const dayTag = day.date ? `D${day.dayIndex} · ${day.date.slice(5)}` : `Day ${day.dayIndex}`;
        const itemsHtml = dayStops
          .map((stop, idx) => {
            const isSkipped = tempSkippedSet.has(stop.id);
            const nextId = nextStopById.get(stop.id);
            const nextIsSkipped = nextId ? tempSkippedSet.has(nextId) : false;
            const bypass = !isSkipped ? bypassByFromId[stop.id] : null;
            // Strict rule: if current or next stop is temp-skipped, NEVER display stale old leg distance/duration!
            const leg = !isSkipped && nextId && !nextIsSkipped ? legByPair.get(`${stop.id}->${nextId}`) : undefined;
            const isSelected = !isSkipped && stop.id === selectedStopId;
            const badgeText = stop.kind === 'origin' ? '起' : stop.kind === 'return' ? '终' : String(idx + 1);
            const legInfo = leg
              ? [MODE_LABELS[leg.mode] || leg.mode, fmtDist(leg.distanceMeters), fmtDur(leg.durationSeconds)].filter(Boolean).join(' · ')
              : '';
            const bypassHtml = bypass
              ? `<div class="tr-route-leg bypass" data-bypass-from="${h(stop.id)}" data-bypass-to="${h(bypass.toId)}">┆ 直连「${h(bypass.toName)}」· 待算路</div>`
              : '';

            const itemCls = ['tr-route-item', isSelected ? 'selected' : '', isSkipped ? 'temp-skipped' : ''].filter(Boolean).join(' ');
            return `
              <div class="${itemCls}" data-stop-id="${h(stop.id)}">
                <button type="button" class="tr-route-row" data-act="plugin:travel/toggleRouteStop" data-stop-id="${h(stop.id)}" ${isSkipped ? 'disabled' : ''}>
                  <span class="tr-route-dot" style="background:${isSkipped ? 'var(--fg-muted)' : color}">${h(badgeText)}</span>
                  <span class="tr-route-name">${h(stop.name)}</span>
                </button>
                <button type="button" class="tr-route-vis-btn ${isSkipped ? 'hidden-stop' : ''}" data-act="plugin:travel/toggleSkipStop" data-stop-id="${h(stop.id)}" aria-pressed="${isSkipped ? 'true' : 'false'}" aria-label="${isSkipped ? '显示该点位' : '隐藏该点位'}" title="${isSkipped ? '恢复显示' : '临时隐藏'}">${isSkipped ? EYE_OFF_SVG : EYE_OPEN_SVG}</button>
              </div>
              ${legInfo ? `<div class="tr-route-leg">↓ ${h(legInfo)}</div>` : ''}
              ${bypassHtml}`;
          })
          .join('');

        return `
          <div class="tr-route-day">
            <div class="tr-route-day-h">
              <span class="tr-day-dot" style="background:${color}"></span>
              <span>${h(dayTag)}</span>
            </div>
            ${itemsHtml}
          </div>`;
      })
      .filter(Boolean)
      .join('');

    const draftMarkers = Array.isArray(props?.visibleDraftMarkers) ? props.visibleDraftMarkers : (bundle.draftMarkers || []);
    const draftRoutes = Array.isArray(props?.visibleDraftRoutes) ? props.visibleDraftRoutes : (bundle.draftRoutes || []);
    const selectedDraftMarkerId = props?.selectedDraftMarkerId || '';
    const selectedDraftRouteId = props?.selectedDraftRouteId || '';
    const draftTotal = draftMarkers.length + draftRoutes.length;
    const draftSectionHtml = draftTotal
      ? `
        <div class="tr-draft-box">
          <div class="tr-draft-head">
            <span class="tr-draft-title">◇ 候选预标记 (${draftTotal})</span>
            <button type="button" class="tr-mini-btn" data-act="plugin:travel/clearDrafts" title="清空全部候选预标记与临时路线">清空</button>
          </div>
          ${draftRoutes
            .map((r) => {
              const color = /^#[0-9a-fA-F]{6}$/.test(r.color || '') ? r.color : '#7c3aed';
              const meta = [
                MODE_LABELS[r.mode] || r.mode,
                fmtDist(r.distanceMeters),
                fmtDur(r.durationSeconds),
                r.suggestedDay ? `D${r.suggestedDay}` : '',
              ]
                .filter(Boolean)
                .join(' · ');
              return `
                <div class="tr-draft-item ${r.id === selectedDraftRouteId ? 'sel' : ''}" data-draft-kind="route" data-draft-id="${h(r.id)}">
                  <button type="button" class="tr-draft-main" data-act="plugin:travel/focusDraftRoute" data-route-id="${h(r.id)}">
                    <span class="tr-draft-dot route" style="border-color:${color};color:${color}">┄</span>
                    <span class="tr-draft-text">
                      <span class="tr-draft-name">${h(r.name)}</span>
                      ${meta ? `<span class="tr-draft-meta">${h(meta)}</span>` : ''}
                    </span>
                  </button>
                  <div class="tr-draft-acts">
                    <button type="button" class="tr-mini-btn primary" data-act="plugin:travel/promoteDraftRoute" data-route-id="${h(r.id)}">纳入</button>
                    <button type="button" class="tr-mini-btn" data-act="plugin:travel/removeDraftRoute" data-route-id="${h(r.id)}" title="移除">×</button>
                  </div>
                </div>`;
            })
            .join('')}
          ${draftMarkers
            .map((m) => {
              const color = /^#[0-9a-fA-F]{6}$/.test(m.color || '') ? m.color : '#7c3aed';
              const meta = [m.groupName, m.suggestedDay ? `建议 D${m.suggestedDay}` : '', m.note].filter(Boolean).join(' · ');
              return `
                <div class="tr-draft-item ${m.id === selectedDraftMarkerId ? 'sel' : ''}" data-draft-kind="marker" data-draft-id="${h(m.id)}">
                  <button type="button" class="tr-draft-main" data-act="plugin:travel/focusDraftMarker" data-marker-id="${h(m.id)}">
                    <span class="tr-draft-dot" style="background:${color}">◇</span>
                    <span class="tr-draft-text">
                      <span class="tr-draft-name">${h(m.name)}</span>
                      ${meta ? `<span class="tr-draft-meta">${h(meta)}</span>` : ''}
                    </span>
                  </button>
                  <div class="tr-draft-acts">
                    <button type="button" class="tr-mini-btn primary" data-act="plugin:travel/promoteDraftMarker" data-marker-id="${h(m.id)}">纳入</button>
                    <button type="button" class="tr-mini-btn" data-act="plugin:travel/removeDraftMarker" data-marker-id="${h(m.id)}" title="移除">×</button>
                  </div>
                </div>`;
            })
            .join('')}
        </div>`
      : '';

    const stepper = props?.activeDayStepper;
    const stepperHtml = stepper
      ? `<div class="tr-day-stepper">
          <button type="button" class="tr-icon-btn" data-act="plugin:travel/stepFocusDay" data-delta="-1" ${stepper.hasPrev ? '' : 'disabled'} aria-label="上一天">‹</button>
          <span class="tr-day-stepper-label">${h(stepper.label)}</span>
          <button type="button" class="tr-icon-btn" data-act="plugin:travel/stepFocusDay" data-delta="1" ${stepper.hasNext ? '' : 'disabled'} aria-label="下一天">›</button>
        </div>`
      : '';

    const skippedBannerHtml = tempSkippedSet.size > 0
      ? `<div class="tr-skip-banner">
          <span>已临时隐藏 ${tempSkippedSet.size} 站 · 虚线仅示意衔接，原日程与同步不变</span>
          <button type="button" class="tr-mini-btn" data-act="plugin:travel/clearTempSkipped">全部显示</button>
        </div>`
      : '';

    const cruiseBtnHtml = isFloating && props?.canCruise
      ? `<button type="button" class="tr-cruise-btn" data-act="plugin:travel/startRouteCruise" title="收起浮窗并沿当前可见路线巡航浏览">▶ 沿线预演</button>`
      : '';

    const drawerHeaderHtml = isFloating
      ? `<div class="tr-drawer-head">
          <span class="tr-drawer-title">途经点 <span class="tr-muted">${activeStopCount} 站</span></span>
          <div class="tr-drawer-head-acts">
            <button type="button" class="tr-icon-btn" data-act="plugin:travel/openAddStopDialog" title="添加点位" aria-label="添加点位">＋</button>
            <button type="button" class="tr-icon-btn" data-act="plugin:travel/toggleRightHud" title="收起途经点浮窗" aria-label="收起途经点浮窗">⇥</button>
          </div>
        </div>`
      : '';

    return `
      <div class="tr-route-panel ${isFloating ? 'floating' : ''}">
        ${drawerHeaderHtml}
        <div class="tr-panel-bar">
          ${renderRangePicker(props?.rangePicker)}
          ${!isFloating ? `<button type="button" class="tr-icon-btn" data-act="plugin:travel/openAddStopDialog" title="添加点位" aria-label="添加点位">＋</button>` : ''}
        </div>
        ${stepperHtml}
        <div class="tr-scroll-body">
          ${draftSectionHtml}
          ${groupsHtml || (draftTotal ? '' : '<div class="tr-muted tr-pad">该范围内暂无点位。</div>')}
        </div>
        ${skippedBannerHtml}
        ${cruiseBtnHtml}
      </div>`;
  };

  /**
   * Tab 2: 日程安排 — 24-Hour Wide Zoomable Horizontal Axis × Roomy Day Rows
   * Exact-duration proportional bars with strictly inline full titles / dynamic short labels / compact hidden-text narrow blocks
   */
  PDL_COMPONENTS['plugin:travel/scheduleTimeline'] = (props) => {
    const bundle = props?.bundle;
    if (!bundle) return '';
    const { stops = [] } = bundle;
    const selectedStopId = props?.selectedStopId || '';
    const detailStop = props?.detailStop || null;
    const hourPx = Math.max(40, Math.min(300, Number(props?.hourPx) || 100));
    const collapseEmptyHours = props?.collapseEmptyHours !== false;
    const expandedBands = new Set(Array.isArray(props?.expandedHourBands) ? props.expandedHourBands.map(String) : []);
    const COLLAPSED_COL_PX = 56;
    const MIN_COLLAPSE_HOURS = 2;
    const LANE_STEP = 36;
    const TOP_PAD = 10;
    const MIN_TRACK_HEIGHT = 76;

    const estimateTextPx = (text, fontSize = 12) => {
      let px = 0;
      for (const ch of String(text || '')) {
        px += ch.charCodeAt(0) > 0x7f ? fontSize * 1.04 : fontSize * 0.58;
      }
      return px;
    };

    const resolveBarLabel = (stop, barPx) => {
      const fullName = String(stop.name || '').trim();
      const customShort = typeof stop.shortLabel === 'string' ? stop.shortLabel.trim() : '';
      const kindShort = KIND_SHORT_LABELS[stop.kind] || '';

      if (fullName && barPx >= estimateTextPx(fullName, 12) + 12) {
        return { mode: 'full', text: fullName };
      }
      if (customShort) {
        if (barPx >= estimateTextPx(customShort, 11) + 6 || barPx >= 60) {
          return { mode: 'short', text: customShort };
        }
        return { mode: 'hidden', text: '' };
      }
      if (fullName && barPx >= 60) {
        return { mode: 'clipped', text: fullName };
      }
      if (fullName && barPx >= estimateTextPx(fullName, 11) + 6) {
        return { mode: 'short', text: fullName };
      }
      if (kindShort && barPx >= estimateTextPx(kindShort, 11) + 6) {
        return { mode: 'kind', text: kindShort };
      }
      return { mode: 'hidden', text: '' };
    };

    // Sort visible days using canonical shared ordering (dated chronological, undated preserving dayIndex slot)
    const rawDays = sortDaysCanonical(props?.visibleDays || bundle.days || []);

    // Pass 1: parse timed vs untimed stops for every visible day and mark occupied hour buckets [0..23]
    const occupiedHours = new Array(24).fill(false);
    let earliestStartMin = null;
    const dayPlans = rawDays.map((day) => {
      const dayStops = stops.filter((s) => s.dayIndex === day.dayIndex && s.status !== 'skipped');
      const timed = [];
      const untimed = [];
      for (const s of dayStops) {
        const startMin = parseClockMin(s.startTime);
        if (startMin != null) {
          if (earliestStartMin == null || startMin < earliestStartMin) earliestStartMin = startMin;
          const rawEndMin = parseClockMin(s.endTime);
          const isInstant =
            rawEndMin === startMin ||
            (rawEndMin == null && !s.stayMinutes && s.kind === 'prep');
          if (isInstant) {
            const pillTextPx = Math.min(168, Math.max(24, estimateTextPx(s.name, 12)));
            const pillPx = Math.min(172, pillTextPx + 30);
            const reserveMin = Math.ceil((pillPx / hourPx) * 60);
            const placeLeft = startMin >= 1260 || startMin + reserveMin > 1440;
            const laneReserveStart = placeLeft ? Math.max(0, startMin - reserveMin) : startMin;
            const laneReserveEnd = placeLeft
              ? Math.min(1440, startMin + Math.ceil((10 / hourPx) * 60))
              : Math.min(1440, startMin + reserveMin);
            const occStart = Math.max(0, Math.min(23, Math.floor(laneReserveStart / 60)));
            const occEnd = Math.max(occStart, Math.min(23, Math.floor(Math.max(laneReserveStart, laneReserveEnd - 1) / 60)));
            for (let hr = occStart; hr <= occEnd; hr++) occupiedHours[hr] = true;
            timed.push({
              stop: s,
              startMin,
              endMin: startMin,
              isInstant: true,
              placeLeft,
              laneReserveStart,
              laneReserveEnd,
            });
          } else {
            let endMin = rawEndMin;
            if (endMin == null) endMin = Math.min(1440, startMin + (s.stayMinutes || 60));
            else if (endMin < startMin) endMin = 1440; // genuine cross-midnight span
            endMin = Math.min(1440, endMin);
            const occStart = Math.max(0, Math.min(23, Math.floor(startMin / 60)));
            const occEnd = Math.max(occStart, Math.min(23, Math.floor(Math.max(startMin, endMin - 1) / 60)));
            for (let hr = occStart; hr <= occEnd; hr++) occupiedHours[hr] = true;
            timed.push({
              stop: s,
              startMin,
              endMin,
              isInstant: false,
              placeLeft: false,
              laneReserveStart: startMin,
              laneReserveEnd: endMin,
            });
          }
        } else {
          untimed.push(s);
        }
      }
      timed.sort((a, b) => a.startMin - b.startMin || a.endMin - b.endMin);
      return { day, timed, untimed };
    });

    // Pass 2: detect contiguous empty hour runs (>= 2h across all visible days) and build piecewise-linear axis segments.
    // Never collapse when the entire visible schedule has zero timed activities.
    const hasAnyOccupied = occupiedHours.some(Boolean);
    const collapsibleBands = [];
    if (hasAnyOccupied) {
      let hr = 0;
      while (hr < 24) {
        if (!occupiedHours[hr]) {
          const startHr = hr;
          while (hr < 24 && !occupiedHours[hr]) hr++;
          const endHr = hr;
          if (endHr - startHr >= MIN_COLLAPSE_HOURS) {
            collapsibleBands.push({ key: `${startHr}-${endHr}`, startHr, endHr, hours: endHr - startHr });
          }
        } else {
          hr++;
        }
      }
    }

    const segments = [];
    let cursorHr = 0;
    let cursorPx = 0;
    const pushActive = (startHr, endHr) => {
      if (endHr <= startHr) return;
      const widthPx = (endHr - startHr) * hourPx;
      segments.push({ kind: 'active', startHr, endHr, xStart: cursorPx, widthPx });
      cursorPx += widthPx;
    };
    for (const band of collapsibleBands) {
      const shouldCollapse = collapseEmptyHours && !expandedBands.has(band.key);
      if (shouldCollapse) {
        pushActive(cursorHr, band.startHr);
        segments.push({
          kind: 'collapsed',
          key: band.key,
          startHr: band.startHr,
          endHr: band.endHr,
          hours: band.hours,
          xStart: cursorPx,
          widthPx: COLLAPSED_COL_PX,
        });
        cursorPx += COLLAPSED_COL_PX;
        cursorHr = band.endHr;
      }
    }
    pushActive(cursorHr, 24);

    const trackPx = Math.max(1, cursorPx);
    const canvasWidthPx = trackPx + 88;
    const pct = (px) => ((px / trackPx) * 100).toFixed(2);
    const pad2 = (n) => String(n).padStart(2, '0');
    const minToPx = (min) => {
      const clamped = Math.max(0, Math.min(1440, min));
      for (const seg of segments) {
        const sMin = seg.startHr * 60;
        const eMin = seg.endHr * 60;
        if (clamped <= eMin) {
          const span = Math.max(1, eMin - sMin);
          return seg.xStart + ((clamped - sMin) / span) * seg.widthPx;
        }
      }
      return trackPx;
    };

    const collapsedSegments = segments.filter((s) => s.kind === 'collapsed');
    const collapsedHoursTotal = collapsedSegments.reduce((sum, s) => sum + s.hours, 0);
    const collapsibleHoursTotal = collapsibleBands.reduce((sum, b) => sum + b.hours, 0);
    const firstActiveSeg = segments.find((s) => s.kind === 'active');
    const emptyHintLeftPct = firstActiveSeg ? pct(firstActiveSeg.xStart) : '0.00';

    // Build ruler ticks, collapsed column headers, and row gridlines / fold strips
    const hourStep = hourPx >= 60 ? 1 : 2;
    const rulerParts = [];
    const gridParts = [];
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (seg.kind === 'collapsed') {
        const label = `${pad2(seg.startHr)}–${pad2(seg.endHr)}`;
        const tip = `点击展开 ${pad2(seg.startHr)}:00–${pad2(seg.endHr)}:00（全日程空 ${seg.hours} 小时）`;
        rulerParts.push(
          `<button type="button" class="tr-tl-fold-head" data-act="plugin:travel/toggleTimelineHourBand" data-band="${h(seg.key)}" data-start-hr="${seg.startHr}" data-end-hr="${seg.endHr}" style="left:${pct(seg.xStart)}%;width:${pct(seg.widthPx)}%" title="${h(tip)}" aria-label="${h(tip)}"><span>${h(label)}</span></button>`,
        );
        gridParts.push(
          `<button type="button" class="tr-tl-fold-band" data-act="plugin:travel/toggleTimelineHourBand" data-band="${h(seg.key)}" data-start-hr="${seg.startHr}" data-end-hr="${seg.endHr}" style="left:${pct(seg.xStart)}%;width:${pct(seg.widthPx)}%" title="${h(tip)}" aria-label="${h(tip)}"><span class="tr-tl-fold-dots" aria-hidden="true">⋯</span></button>`,
        );
        continue;
      }
      const prevCollapsed = i > 0 && segments[i - 1].kind === 'collapsed';
      const nextCollapsed = i < segments.length - 1 && segments[i + 1].kind === 'collapsed';
      for (let hr = seg.startHr; hr <= seg.endHr; hr++) {
        const isStart = hr === seg.startHr;
        const isEnd = hr === seg.endHr;
        if (!isStart && !isEnd && hr % hourStep !== 0) continue;
        // Skip end tick if the active segment is too narrow for both start & end labels
        if (isEnd && seg.widthPx < 72) continue;
        const xPx = seg.xStart + (hr - seg.startHr) * hourPx;
        const alignClass =
          isStart && (hr === 0 || prevCollapsed)
            ? 'edge-start'
            : isEnd && (hr === 24 || nextCollapsed)
              ? 'edge-end'
              : '';
        rulerParts.push(
          `<span class="tr-tl-tick ${alignClass}" style="left:${pct(xPx)}%">${pad2(hr)}:00</span>`,
        );
        if (hr > 0 && hr < 24 && !(isStart && prevCollapsed) && !(isEnd && nextCollapsed)) {
          gridParts.push(`<span class="tr-tl-gridline" style="left:${pct(xPx)}%"></span>`);
        }
      }
    }
    const rulerHtml = rulerParts.join('');
    const gridLinesHtml = gridParts.join('');

    const rowsParts = [];
    let prevDated = null;

    for (const { day, timed, untimed } of dayPlans) {
      // Auto-collapse empty gap days between non-consecutive active dates (e.g. Dec 20 prep -> Dec 31 trip)
      if (prevDated && day.date) {
        const gap = diffIsoDays(prevDated, day.date) - 1;
        if (gap >= 1) {
          const insertDate = addIsoDays(prevDated, 1);
          rowsParts.push(`
            <div class="tr-tl-gap">
              <div class="tr-tl-gap-inner">
                <span class="tr-tl-gap-label">⋯ 间隔 ${gap} 天</span>
                <button type="button" class="tr-tl-gap-add" data-act="plugin:travel/openAddActivityDialog" data-date="${h(insertDate)}" data-kind="prep">＋ 插入活动</button>
              </div>
            </div>`);
        }
      }
      if (day.date) prevDated = day.date;
      else prevDated = null;

      // Overlap-based lane packing: duration bars occupy strictly their real time span [startMin, endMin],
      // while instant point-in-time pills reserve their pill footprint so badges never collide.
      const laneIntervals = [];
      const placed = timed.map((item) => {
        let lane = laneIntervals.findIndex((intervals) =>
          intervals.every(([s, e]) => e <= item.laneReserveStart || s >= item.laneReserveEnd),
        );
        if (lane === -1) {
          lane = laneIntervals.length;
          laneIntervals.push([[item.laneReserveStart, item.laneReserveEnd]]);
        } else {
          laneIntervals[lane].push([item.laneReserveStart, item.laneReserveEnd]);
        }
        if (item.isInstant) {
          return { ...item, lane };
        }
        const leftPx = minToPx(item.startMin);
        const rightPx = minToPx(item.endMin);
        const barPx = Math.max(0, rightPx - leftPx);
        const leftPctNum = (leftPx / trackPx) * 100;
        const widthPctNum = Math.min((barPx / trackPx) * 100, 100 - leftPctNum);
        const label = resolveBarLabel(item.stop, barPx);
        return { ...item, lane, leftPct: leftPctNum, widthPct: widthPctNum, label };
      });
      const laneCount = Math.max(1, laneIntervals.length);
      const trackHeight = Math.max(MIN_TRACK_HEIGHT, laneCount * LANE_STEP + TOP_PAD * 2);

      const barsHtml = placed
        .map(({ stop, startMin, leftPct, widthPct, label, isInstant, placeLeft, lane }) => {
          const pointLeftPct = (minToPx(startMin) / trackPx) * 100;
          const laneTop = lane * LANE_STEP + TOP_PAD;
          const bg = KIND_COLORS[stop.kind] || dayColor(day.dayIndex);
          const selected = stop.id === selectedStopId;
          const shortTag = typeof stop.shortLabel === 'string' && stop.shortLabel.trim() ? ` · ${stop.shortLabel.trim()}` : '';
          const timeRange = isInstant
            ? `${stop.startTime || ''}`
            : `${stop.startTime || ''}${stop.endTime ? '~' + stop.endTime : ''}`;
          const tip = `${stop.name}${shortTag} (${timeRange})`;
          if (isInstant) {
            const instPosStyle = placeLeft
              ? `right:${(100 - pointLeftPct).toFixed(2)}%;`
              : `left:${pointLeftPct.toFixed(2)}%;`;
            return `
              <button type="button"
                class="tr-tl-bar instant ${selected ? 'selected' : ''}"
                data-act="plugin:travel/selectScheduleStop"
                data-stop-id="${h(stop.id)}"
                data-instant="true"
                title="${h(tip)}"
                aria-label="${h(tip)}"
                style="${instPosStyle}top:${laneTop}px;--bar-c:${bg}">
                <span class="tr-tl-node-dot" style="background:${bg}"></span>
                <span class="tr-tl-bar-t">${h(stop.name)}</span>
              </button>`;
          }
          const modeClass =
            label.mode === 'hidden'
              ? 'compact'
              : label.mode === 'short' || label.mode === 'kind'
                ? 'labeled'
                : '';
          const barClasses = ['tr-tl-bar', modeClass, selected ? 'selected' : ''].filter(Boolean).join(' ');
          const innerHtml =
            label.mode === 'hidden'
              ? ''
              : label.mode === 'short' || label.mode === 'kind'
                ? `<span class="tr-tl-bar-label">${h(label.text)}</span>`
                : `<span class="tr-tl-bar-t">${h(label.text)}</span>`;
          return `
            <button type="button"
              class="${barClasses}"
              data-act="plugin:travel/selectScheduleStop"
              data-stop-id="${h(stop.id)}"
              data-label-mode="${h(label.mode)}"
              title="${h(tip)}"
              aria-label="${h(tip)}"
              style="left:${leftPct.toFixed(2)}%;width:${widthPct.toFixed(2)}%;top:${laneTop}px;--bar-c:${bg}">
              ${innerHtml}
            </button>`;
        })
        .join('');

      const untimedHtml = untimed.length
        ? `<div class="tr-tl-untimed">${untimed
            .map(
              (s) =>
                `<button type="button" class="tr-tl-chip ${s.id === selectedStopId ? 'selected' : ''}" data-act="plugin:travel/selectScheduleStop" data-stop-id="${h(s.id)}">${h(s.name)}</button>`,
            )
            .join('')}</div>`
        : '';

      const dayMainLabel = day.date ? day.date.slice(5) : day.dayIndex >= 1 ? `Day ${day.dayIndex}` : '筹备';
      const daySubLabel = day.dayIndex <= 0 ? '筹备' : `D${day.dayIndex}`;

      rowsParts.push(`
        <div class="tr-tl-row">
          <div class="tr-tl-day-cell">
            <div class="tr-tl-day-label">
              <span class="tr-tl-day-date">${h(dayMainLabel)}</span>
              <span class="tr-tl-day-sub">${h(daySubLabel)}</span>
            </div>
            <button type="button" class="tr-tl-day-add" data-act="plugin:travel/openAddActivityDialog" data-day-index="${h(day.dayIndex)}" data-date="${h(day.date || '')}" title="该日加活动">＋</button>
          </div>
          <div class="tr-tl-track-col">
            ${untimedHtml}
            <div class="tr-tl-track" style="height:${trackHeight}px">
              ${gridLinesHtml}
              ${barsHtml || (untimed.length ? '' : `<span class="tr-tl-empty-hint" style="left:${emptyHintLeftPct}%;margin-left:10px">—</span>`)}
            </div>
          </div>
        </div>`);
    }

    // Minimal right detail card (Title, Short Label, Time, and unified typing + image-paste + Markdown preview notes)
    let detailHtml = '';
    if (detailStop) {
      const detailDay = (bundle.days || []).find((d) => d.dayIndex === detailStop.dayIndex);
      const detailDate = detailDay?.date || '';
      const timeDisplay =
        detailStop.startTime || detailStop.endTime
          ? `${detailStop.startTime || '—'} ~ ${detailStop.endTime || '—'}`
          : '未设时段';
      const combinedNotes = detailStop.notes || [detailStop.bookingNote, detailStop.riskNote].filter(Boolean).join('\n');
      const legacyRefs = Array.isArray(detailStop.references) ? detailStop.references : [];
      const poiHref = detailStop.poi?.url ? safeHref(detailStop.poi.url) : '';
      const extraRefs = poiHref && !legacyRefs.some((r) => r.url === poiHref)
        ? [...legacyRefs, { title: '参考页', url: poiHref }]
        : legacyRefs;
      const previewHtml = renderRichNotes(combinedNotes, extraRefs);

      detailHtml = `
        <aside class="tr-tl-detail" aria-label="活动详情">
          <div class="tr-sd-head">
            <input id="tr-sd-name" class="tr-sd-title-input" type="text" value="${h(detailStop.name)}" placeholder="活动标题" />
            <button type="button" class="tr-icon-btn" data-act="plugin:travel/closeScheduleDetail" aria-label="关闭">×</button>
          </div>

          <div class="tr-sd-field">
            <span class="tr-sd-label">短标签</span>
            <input id="tr-sd-short-label" class="tr-input" type="text" maxlength="24" value="${h(detailStop.shortLabel || '')}" placeholder="窄色块显示，如 住宿 / 爬山 / 参观 / 饮食" />
          </div>

          <div class="tr-sd-field">
            <span class="tr-sd-label">时间</span>
            <div class="tr-sd-time-row">
              <input id="tr-sd-date" class="tr-input" type="date" value="${h(detailDate)}" />
              <input id="tr-sd-start" class="tr-input tr-time-in" type="time" value="${h(detailStop.startTime || '')}" />
              <span class="tr-muted">~</span>
              <input id="tr-sd-end" class="tr-input tr-time-in" type="time" value="${h(detailStop.endTime || '')}" />
            </div>
            <div class="tr-sd-time-preview">${h(detailDate ? `${detailDate}  ${timeDisplay}` : timeDisplay)}</div>
          </div>

          <div class="tr-sd-field">
            <div class="tr-sd-field-bar">
              <span class="tr-sd-label">说明与贴图</span>
              <button type="button" class="tr-mini-btn" data-act="plugin:travel/pickScheduleImage" title="选择或直接粘贴图片到说明中">🖼 贴图</button>
              <input id="tr-sd-img-file" type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden />
            </div>
            <textarea id="tr-sd-notes" class="tr-sd-textarea" rows="5" placeholder="直接打字、贴网址，或直接粘贴截图…">${h(combinedNotes)}</textarea>
            <div id="tr-sd-notes-preview" class="tr-md-preview ${previewHtml ? '' : 'empty'}">${previewHtml}</div>
          </div>

          <div class="tr-sd-foot">
            <button type="button" class="tr-btn primary" data-act="plugin:travel/saveScheduleDetail" data-stop-id="${h(detailStop.id)}">保存</button>
            ${
              detailStop.kind !== 'origin' && detailStop.kind !== 'return'
                ? `<button type="button" class="tr-btn danger" data-act="plugin:travel/removeStop" data-stop-id="${h(detailStop.id)}">删除</button>`
                : ''
            }
          </div>
        </aside>`;
    }

    const initialScrollPx =
      earliestStartMin != null
        ? Math.max(0, Math.floor(minToPx(earliestStartMin) - Math.round((45 / 60) * hourPx)))
        : 0;
    const axisMapJson = JSON.stringify({
      trackPx,
      rulerMarginRight: 10,
      segments: segments.map((s) => [s.startHr, s.endHr, s.xStart, s.widthPx]),
    });
    const zoomTag = hourPx === 100 ? '1x' : `${(hourPx / 100).toFixed(1).replace(/\.0$/, '')}x`;
    const foldToggleHtml = collapsibleBands.length
      ? collapsedSegments.length === collapsibleBands.length
        ? `<button type="button" class="tr-tl-fold-toggle" data-act="plugin:travel/toggleTimelineCollapseAll" data-mode="expand" title="展开全部 24 小时（当前已折叠 ${collapsedHoursTotal} 小时无安排时段）">展开 24h</button>`
        : `<button type="button" class="tr-tl-fold-toggle active" data-act="plugin:travel/toggleTimelineCollapseAll" data-mode="collapse" title="折叠全日程无安排的连续空时段（共 ${collapsibleHoursTotal} 小时）">折叠空时段</button>`
      : '';

    const topBarHtml = props?.hideTopBar
      ? ''
      : `<div class="tr-panel-bar">
          ${renderRangePicker(props?.rangePicker)}
          <div class="tr-tl-bar-actions">
            <button type="button" class="tr-mini-btn primary" data-act="plugin:travel/openAddActivityDialog">＋ 添加活动</button>
          </div>
        </div>`;

    return `
      <div class="tr-tl-page">
        ${topBarHtml}
        <div class="tr-tl-layout ${detailStop ? 'with-detail' : ''}">
          <div class="tr-tl-main-wrap">
            <div class="tr-tl-main" data-initial-scroll-px="${initialScrollPx}" data-axis-map="${h(axisMapJson)}">
              <div class="tr-tl-canvas" style="width:${canvasWidthPx}px;min-width:${canvasWidthPx}px">
                <div class="tr-tl-ruler-row">
                  <div class="tr-tl-day-corner">Day</div>
                  <div class="tr-tl-ruler">${rulerHtml}</div>
                </div>
                <div class="tr-tl-body">
                  ${rowsParts.join('') || '<div class="tr-muted tr-pad">暂无日程活动，点「＋ 添加活动」开始排期。</div>'}
                </div>
              </div>
            </div>
            <div class="tr-tl-float-ctrl" role="group" aria-label="时间轴视图控制">
              ${foldToggleHtml}
              <div class="tr-tl-zoom" role="group" aria-label="时间轴缩放（支持双指捏合 / Ctrl+滚轮）">
                <button type="button" class="tr-icon-btn" data-act="plugin:travel/zoomTimelineOut" title="缩小时间刻度（支持双指捏合）" aria-label="缩小时间刻度" ${hourPx <= 50 ? 'disabled' : ''}>－</button>
                <button type="button" class="tr-tl-zoom-val" data-act="plugin:travel/resetTimelineZoom" title="恢复 1x 默认刻度">${h(zoomTag)}</button>
                <button type="button" class="tr-icon-btn" data-act="plugin:travel/zoomTimelineIn" title="放大时间刻度（支持双指捏合）" aria-label="放大时间刻度" ${hourPx >= 260 ? 'disabled' : ''}>＋</button>
              </div>
            </div>
          </div>
          ${detailHtml}
        </div>
      </div>`;
  };

  /**
   * Tab 3: 准备清单 — Ultra-Minimal Flat Checklist ([] [] [] +)
   */
  PDL_COMPONENTS['plugin:travel/prepWorkspace'] = (props) => {
    const bundle = props?.bundle;
    if (!bundle) return '';
    const { prepItems = [] } = bundle;

    const rowsHtml = prepItems
      .map(
        (item) => `
      <div class="tr-flat-prep-row ${item.done ? 'done' : ''}">
        <button type="button"
          class="tr-prep-check ${item.done ? 'on' : ''}"
          data-act="plugin:travel/togglePrepItem"
          data-item-id="${h(item.id)}"
          data-done="${item.done ? 'false' : 'true'}"
          aria-pressed="${item.done ? 'true' : 'false'}"
          aria-label="${item.done ? '取消完成' : '标记完成'}">${item.done ? '✓' : ''}</button>
        <button type="button" class="tr-flat-prep-text" data-act="plugin:travel/editPrepItem" data-item-id="${h(item.id)}">${h(item.text)}</button>
        <button type="button" class="tr-flat-prep-del" data-act="plugin:travel/deletePrepItem" data-item-id="${h(item.id)}" aria-label="删除">×</button>
      </div>`,
      )
      .join('');

    return `
      <div class="tr-scroll-body">
        <div class="tr-flat-prep">
          ${rowsHtml}
          <div class="tr-flat-prep-add">
            <button type="button" class="tr-flat-add-plus" data-act="plugin:travel/addPrepItem" aria-label="添加">＋</button>
            <input id="tr-prep-text" class="tr-flat-add-input" type="text" placeholder="添加事项，回车保存…" />
          </div>
        </div>
      </div>`;
  };

  /**
   * Phone Sync Modal (opened from top-right icon button — never permanently clutters the map view!)
   */
  PDL_COMPONENTS['plugin:travel/syncModal'] = (props) => {
    const bundle = props?.bundle;
    if (!bundle) return '';
    const { trip } = bundle;
    const topicId = props?.topicId || '';
    const sync = trip.phoneSync;
    const activeMapProvider = props?.activeMapProvider === 'google' ? 'google' : 'amap';
    const exportQ = `topicId=${encodeURIComponent(topicId)}&tripId=${encodeURIComponent(trip.id)}`;

    let bodyHtml = '';
    if (activeMapProvider === 'amap') {
      const personalUrl = safeHref(sync?.amapPersonalMapUrl);
      const amapLinks = (sync?.amapDayUrls || [])
        .map((u) => {
          const href = safeHref(u.url);
          return href ? `<a class="tr-link-btn" href="${h(href)}" target="_blank" rel="noopener noreferrer">${h(u.label)} ↗</a>` : '';
        })
        .filter(Boolean)
        .join('');
      bodyHtml = `
        ${sync?.amapQrSvg ? `<div class="tr-qr-wrap">${sync.amapQrSvg}</div>` : '<div class="tr-muted">尚未生成二维码，点击下方「刷新同步」。</div>'}
        <div class="tr-link-row">
          ${personalUrl ? `<a class="tr-link-btn primary" href="${h(personalUrl)}" target="_blank" rel="noopener noreferrer">高德个人地图 ↗</a>` : ''}
          <a class="tr-link-btn" href="/api/plugins/travel/export.gpx?${exportQ}" download="route.gpx">下载 GPX</a>
        </div>
        ${amapLinks ? `<div class="tr-link-row">${amapLinks}</div>` : ''}`;
    } else {
      const gLinks = (sync?.googleDayUrls || [])
        .map((u) => {
          const href = safeHref(u.url);
          return href ? `<a class="tr-link-btn" href="${h(href)}" target="_blank" rel="noopener noreferrer">${h(u.label)} ↗</a>` : '';
        })
        .filter(Boolean)
        .join('');
      bodyHtml = `
        ${gLinks ? `<div class="tr-link-row">${gLinks}</div>` : '<div class="tr-muted">尚未生成导航链接，点击下方「刷新同步」。</div>'}
        <div class="tr-link-row">
          <a class="tr-link-btn primary" href="/api/plugins/travel/export.kml?${exportQ}" download="route.kml">导出 KML</a>
          <a class="tr-link-btn" href="/api/plugins/travel/export.gpx?${exportQ}" download="route.gpx">导出 GPX</a>
        </div>`;
    }

    return `
      <div class="tr-modal-mask">
        <div class="tr-modal-backdrop" data-act="plugin:travel/closeSyncModal"></div>
        <div class="tr-modal-card" role="dialog" aria-modal="true" aria-label="同步到手机">
          <div class="tr-modal-head">
            <span class="tr-modal-title">同步到手机</span>
            <div class="tr-modal-switch">
              <button type="button" class="tr-mini-btn ${activeMapProvider === 'amap' ? 'primary' : ''}" data-act="plugin:travel/setSyncMap" data-provider="amap">高德</button>
              <button type="button" class="tr-mini-btn ${activeMapProvider === 'google' ? 'primary' : ''}" data-act="plugin:travel/setSyncMap" data-provider="google">Google</button>
            </div>
            <button type="button" class="tr-icon-btn" data-act="plugin:travel/closeSyncModal" aria-label="关闭">×</button>
          </div>
          <div class="tr-modal-body">${bodyHtml}</div>
          <div class="tr-modal-foot">
            <button type="button" class="tr-btn primary" data-act="plugin:travel/syncPhone" ${props?.busy ? 'disabled' : ''}>刷新同步</button>
            <button type="button" class="tr-btn" data-act="plugin:travel/closeSyncModal">关闭</button>
          </div>
        </div>
      </div>`;
  };
})();
