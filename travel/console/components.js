(() => {
  'use strict';

  const KIND_META = {
    origin: { label: '出发', cls: 'origin', lane: 'transport' },
    return: { label: '返程', cls: 'return', lane: 'transport' },
    transit_hub: { label: '枢纽', cls: 'hub', lane: 'transport' },
    sight: { label: '玩', cls: 'sight', lane: 'sight' },
    waypoint: { label: '途经', cls: 'waypoint', lane: 'sight' },
    food: { label: '吃', cls: 'food', lane: 'food' },
    lodging: { label: '住', cls: 'lodging', lane: 'lodging' },
    supply: { label: '补给', cls: 'supply', lane: 'supply' },
  };

  const MODE_LABEL = {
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

  const LOAD_LABEL = {
    light: { label: '体能·轻', cls: 'ok' },
    moderate: { label: '体能·中', cls: 'warn' },
    heavy: { label: '体能·高负荷', cls: 'danger' },
  };

  const STATUS_LABEL = {
    planned: '计划中',
    optional: '备选',
    done: '已完成',
    skipped: '已跳过',
  };

  const PREP_CAT_META = {
    docs: { label: '证件票务', cls: 'hub' },
    electronics: { label: '电子充电', cls: 'sight' },
    gear: { label: '衣物装备', cls: 'supply' },
    health: { label: '药品应急', cls: 'food' },
    booking: { label: '预订核对', cls: 'lodging' },
    general: { label: '其他', cls: 'waypoint' },
  };

  const DAY_COLORS = ['#2563eb', '#059669', '#d97706', '#dc2626', '#7c3aed', '#0891b2', '#be185d'];
  const dayColor = (dayIndex) => DAY_COLORS[(Math.max(1, Number(dayIndex) || 1) - 1) % DAY_COLORS.length];

  const fmtDist = (m) => {
    if (!m || m <= 0) return '—';
    return m < 1000 ? Math.round(m) + 'm' : (m / 1000).toFixed(m >= 100000 ? 0 : 1) + ' km';
  };
  const fmtDur = (sec) => {
    if (!sec || sec <= 0) return '—';
    const mins = Math.round(sec / 60);
    const hr = Math.floor(mins / 60);
    const mm = mins % 60;
    return hr === 0 ? mm + '分' : mm === 0 ? hr + 'h' : hr + 'h ' + mm + 'm';
  };

  function safeHref(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return '';
    try {
      const u = new URL(raw.trim());
      return u.protocol === 'https:' || u.protocol === 'http:' || u.protocol === 'amapuri:' ? u.href : '';
    } catch {
      return '';
    }
  }

  function renderMapStatusChips(cfg) {
    return [
      cfg.hasAmapKey ? '<span class="tr-badge tr-badge-ok">高德 API 已就绪</span>' : '<span class="tr-badge">高德 Key 未配</span>',
      cfg.hasAmapJsKey ? '<span class="tr-badge tr-badge-ok">高德原生底图</span>' : '<span class="tr-badge">OSM/地形底图</span>',
      cfg.hasGoogleKey ? '<span class="tr-badge tr-badge-ok">Google API 已就绪</span>' : '',
    ]
      .filter(Boolean)
      .join(' ');
  }

  PDL_COMPONENTS['plugin:travel/header'] = (props) => {
    const trip = props?.trip;
    const stats = props?.stats;
    if (!trip || !stats) return '';
    const originText = trip.origin ? `${trip.origin.name}` : '未设出发点';
    const returnText = trip.returnPoint && trip.returnPoint.name !== trip.origin?.name ? ` → ${trip.returnPoint.name}` : '';
    const dateRange = trip.startDate ? `${trip.startDate}${trip.endDate ? ' ~ ' + trip.endDate : ''}` : `共 ${stats.totalDays} 天`;
    const tzBadge = stats.hasCrossTimezone
      ? `<span class="tr-badge tr-badge-warn">跨时区 ${h(stats.timezones.join(' / '))}</span>`
      : `<span class="tr-badge">${h(trip.homeTimezone)}</span>`;
    const planCount = Number(props?.planCount || 1);
    return `
      <div class="tr-header">
        <div class="tr-header-main">
          <div class="tr-title-row">
            <span class="tr-title">${h(trip.title)}</span>
            ${planCount > 1 ? `<span class="tr-badge tr-badge-ok">本主题 ${planCount} 套方案</span>` : ''}
          </div>
          <div class="tr-meta">
            <span>${h(originText + returnText)}</span>
            <span>·</span>
            <span>${h(dateRange)}</span>
            <span>·</span>
            <span>${h(MODE_LABEL[trip.primaryMode] || trip.primaryMode)}</span>
          </div>
        </div>
        <div class="tr-header-kpis">
          ${tzBadge}
          <span class="tr-kpi"><b>${stats.totalDays}</b> 天</span>
          <span class="tr-kpi"><b>${stats.totalStops}</b> 站</span>
          <span class="tr-kpi"><b>${h(fmtDist(stats.totalDistanceMeters))}</b></span>
          <span class="tr-kpi"><b>${h(fmtDur(stats.totalDurationSeconds))}</b></span>
          ${stats.estimatedCost > 0 ? `<span class="tr-kpi"><b>${h(trip.currency)} ${Math.round(stats.estimatedCost)}</b></span>` : ''}
        </div>
      </div>`;
  };

  PDL_COMPONENTS['plugin:travel/tripIndex'] = (props) => {
    const cfg = props?.mapConfig || {};
    const statusChips = renderMapStatusChips(cfg);
    const topicTitle = props?.topicTitle ? `「${props.topicTitle}」` : '当前主题';
    const tripCount = Number(props?.tripCount || 0);

    return `
      <div class="tr-side-scroll tr-map-side">
        <div class="tr-card">
          <div class="tr-card-h">
            <span>开始规划 ${h(topicTitle)}</span>
            <span class="tr-badge">支持同主题多方案</span>
          </div>
          <div class="tr-chips">${statusChips}</div>
          <div class="tr-guide-steps">
            <div class="tr-guide-step">
              <span class="tr-step-num">1</span>
              <div>
                <div class="tr-guide-title">直接在地图上搜点或标点</div>
                <div class="tr-guide-desc">在地图上方搜索框搜地点并点击「＋ 加入」，或点「📍 标点」直接在地图点击落点，人与成员双向共享。</div>
              </div>
            </div>
            <div class="tr-guide-step">
              <span class="tr-step-num">2</span>
              <div>
                <div class="tr-guide-title">或对话让成员生成多套方案</div>
                <div class="tr-guide-desc">告诉成员出发地、日期与偏好，同一主题内可并存多套候选方案并在顶栏下拉切换对比。</div>
              </div>
            </div>
            <div class="tr-guide-step">
              <span class="tr-step-num">3</span>
              <div>
                <div class="tr-guide-title">三视图一体：路线地图 · 日程泳道 · 行前清单</div>
                <div class="tr-guide-desc">泳道左选右编、行前清单随手勾选保存，并一键同步到高德或 Google Maps。</div>
              </div>
            </div>
          </div>
          <div class="tr-actions">
            <button type="button" class="tr-link-btn primary" data-act="plugin:travel/openNewTripDialog">＋ 新建行程方案</button>
          </div>
          ${tripCount > 0 ? `<div class="tr-note-sm">提示：其他主题已有 ${tripCount} 套行程，可切顶部「全部主题」查看跳转。</div>` : ''}
        </div>
      </div>`;
  };

  PDL_COMPONENTS['plugin:travel/tripList'] = (props) => {
    const trips = props?.trips || [];
    const currentTopicId = props?.topicId || '';
    const cfg = props?.mapConfig || {};
    const statusChips = renderMapStatusChips(cfg);

    if (!trips.length) {
      return `
        <div class="tr-scroll-body">
          <div class="tr-empty">
            <div class="tr-chips">${statusChips}</div>
            <p class="tr-empty-title">Hostlet 中还没有已建行程</p>
            <p class="tr-empty-sub">切回「当前主题」新建方案，或直接在地图上搜索添加第一个地点。</p>
          </div>
        </div>`;
    }

    const cards = trips
      .map((t) => {
        const isCurrent = t.topicId === currentTopicId;
        const dateRange = t.startDate ? `${t.startDate}${t.endDate ? ' ~ ' + t.endDate : ''}` : `${t.totalDays} 天`;
        const ownerLabel = t.topicTitle ? `主题：${t.topicTitle}` : `主题：${t.topicId}`;
        return `
          <button type="button" class="tr-trip-card ${isCurrent ? 'tr-trip-card-current' : ''}" data-act="openTopic" data-id="${h(t.topicId)}">
            <div class="tr-trip-card-head">
              <div class="tr-trip-card-title">${h(t.title)}</div>
              <span class="tr-badge ${isCurrent ? 'tr-badge-ok' : ''}">${isCurrent ? '当前主题' : '前往主题 ↗'}</span>
            </div>
            <div class="tr-trip-card-topic">${h(ownerLabel)}</div>
            <div class="tr-trip-card-sub">
              出发: ${h(t.originName || t.originCity || '—')} · ${h(t.homeTimezone)} · ${h(dateRange)} · ${t.totalStops} 站 · ${h(fmtDist(t.totalDistanceMeters))}
            </div>
          </button>`;
      })
      .join('');

    return `
      <div class="tr-scroll-body">
        <div class="tr-card">
          <div class="tr-card-h">
            <span>全部主题行程索引</span>
            <span class="tr-muted">共 ${trips.length} 套方案 · 点击跳转对应主题</span>
          </div>
          <div class="tr-chips">${statusChips}</div>
          <div class="tr-trip-grid">${cards}</div>
        </div>
      </div>`;
  };

  /**
   * Tab 1 Right/Bottom Panel:
   * 1. Day/Date selector pills
   * 2. Ordered stops list for selected day (click pans map, quick jump to detail/edit)
   * 3. Single active map sync panel (ONLY Amap OR Google at a time, cleanly collapsible!)
   */
  PDL_COMPONENTS['plugin:travel/routeSidePanel'] = (props) => {
    const bundle = props?.bundle;
    const topicId = props?.topicId || '';
    if (!bundle) return '';
    const { trip, days = [], stops = [], legs = [] } = bundle;
    const dayFilter = props?.dayFilter || 'all';
    const selectedStopId = props?.selectedStopId || '';
    const activeMap = props?.activeMapProvider === 'google' ? 'google' : 'amap';
    const syncOpen = !!props?.syncOpen;
    const cfg = props?.mapConfig || {};
    const sync = trip.phoneSync;

    const legByFrom = new Map(legs.map((l) => [l.fromStopId, l]));
    const dayIndexes = Array.from(new Set([...days.map((d) => d.dayIndex), ...stops.map((s) => s.dayIndex)])).sort((a, b) => a - b);

    const dayPills = [
      `<button type="button" class="tr-pill ${dayFilter === 'all' ? 'on' : ''}" data-act="plugin:travel/selectDay" data-day="all">全部 (${stops.length})</button>`,
      ...dayIndexes.map((di) => {
        const d = days.find((x) => x.dayIndex === di);
        const dateShort = d?.date ? d.date.slice(5) : '';
        const cnt = stops.filter((s) => s.dayIndex === di).length;
        return `<button type="button" class="tr-pill ${String(dayFilter) === String(di) ? 'on' : ''}" data-act="plugin:travel/selectDay" data-day="${di}"><span class="tr-dot-mini" style="background:${dayColor(di)}"></span>D${di}${dateShort ? ' · ' + h(dateShort) : ''} (${cnt})</button>`;
      }),
    ].join('');

    const visibleDays = dayIndexes.filter((di) => dayFilter === 'all' || String(dayFilter) === String(di));
    const stopsListHtml = visibleDays
      .map((di) => {
        const d = days.find((x) => x.dayIndex === di);
        const dayStops = stops.filter((s) => s.dayIndex === di);
        const header = `
          <div class="tr-side-day-h">
            <span><span class="tr-dot-mini" style="background:${dayColor(di)}"></span><b>Day ${di}</b>${d?.date ? ` · ${h(d.date)}` : ''}${d?.title ? ` · ${h(d.title)}` : ''}</span>
            <button type="button" class="tr-mini-btn" data-act="plugin:travel/openAddStopDialog" data-day-index="${di}">＋ 加点</button>
          </div>`;
        if (!dayStops.length) {
          return `${header}<div class="tr-muted tr-side-empty">当日暂无点位，可在地图搜索或点「＋ 加点」添加</div>`;
        }
        const rows = dayStops
          .map((s, idx) => {
            const km = KIND_META[s.kind] || KIND_META.sight;
            const isSel = s.id === selectedStopId;
            const timeText = [s.startTime, s.endTime].filter(Boolean).join('–') || '';
            const nextLeg = legByFrom.get(s.id);
            const legLine =
              nextLeg && (nextLeg.distanceMeters || nextLeg.durationSeconds || nextLeg.routeSummary)
                ? `<div class="tr-side-leg">↓ ${h(MODE_LABEL[nextLeg.mode] || nextLeg.mode)} · ${h(fmtDist(nextLeg.distanceMeters))} · ${h(fmtDur(nextLeg.durationSeconds))}${nextLeg.transitDetails?.lineOrNumber ? ' · ' + h(nextLeg.transitDetails.lineOrNumber) : ''}</div>`
                : '';
            return `
              <div class="tr-side-stop ${isSel ? 'sel' : ''} ${s.status === 'done' ? 'done' : ''}">
                <button type="button" class="tr-side-stop-main" data-act="plugin:travel/selectStop" data-stop-id="${h(s.id)}">
                  <span class="tr-side-idx" style="background:${dayColor(di)}">${s.kind === 'origin' ? '起' : s.kind === 'return' ? '返' : idx + 1}</span>
                  <div class="tr-side-stop-body">
                    <div class="tr-side-stop-top">
                      <span class="tr-tag tr-tag-${km.cls}">${h(km.label)}</span>
                      <span class="tr-side-stop-name">${h(s.name)}</span>
                    </div>
                    <div class="tr-side-stop-sub">${h([timeText, s.city, s.poi?.address].filter(Boolean).join(' · ') || '点击在地图定位')}</div>
                  </div>
                </button>
                <button type="button" class="tr-mini-btn" data-act="plugin:travel/selectStop" data-stop-id="${h(s.id)}" data-switch-to-swimlane="true" title="查看并编辑详情">详情</button>
              </div>
              ${legLine}`;
          })
          .join('');
        return `${header}${rows}`;
      })
      .join('');

    // Single Selected Map Sync Card (NEVER render Amap & Google simultaneously!)
    const personalUrl = safeHref(sync?.amapPersonalMapUrl);
    const exportQ = `topicId=${encodeURIComponent(topicId)}&tripId=${encodeURIComponent(trip.id)}`;
    const amapBody = `
      ${sync?.amapQrSvg ? `<div class="tr-qr-wrap">${sync.amapQrSvg}<div class="tr-qr-cap">${personalUrl ? '手机高德扫码打开个人专属地图' : '手机扫码打开高德导航'}</div></div>` : '<div class="tr-muted">点击顶部「同步手机」生成高德个人专属地图二维码与分段导航。</div>'}
      <div class="tr-actions">
        ${personalUrl ? `<a class="tr-link-btn primary" href="${h(personalUrl)}" target="_blank" rel="noopener noreferrer">打开高德专属地图</a>` : ''}
        ${personalUrl ? `<button type="button" class="tr-btn-sm" data-act="copy" data-text="${h(personalUrl)}">复制链接</button>` : ''}
        <a class="tr-link-btn" href="/api/plugins/travel/export.gpx?${exportQ}" download="route.gpx">下载 GPX</a>
      </div>
      ${sync?.amapNote ? `<div class="tr-note-sm">${h(sync.amapNote)}</div>` : ''}
      ${
        (sync?.amapDayUrls || []).length
          ? `<div class="tr-link-list">${sync.amapDayUrls
              .map((u) => {
                const href = safeHref(u.url);
                return href ? `<a class="tr-day-link" href="${h(href)}" target="_blank" rel="noopener noreferrer">🧭 ${h(u.label)}</a>` : '';
              })
              .filter(Boolean)
              .join('')}</div>`
          : ''
      }`;

    const googleBody = `
      <div class="tr-actions">
        <a class="tr-link-btn primary" href="/api/plugins/travel/export.kml?${exportQ}" download="route.kml">导出 KML (My Maps)</a>
        <a class="tr-link-btn" href="/api/plugins/travel/export.gpx?${exportQ}" download="route.gpx">导出 GPX</a>
      </div>
      ${
        (sync?.googleDayUrls || []).length
          ? `<div class="tr-link-list">${sync.googleDayUrls
              .map((u) => {
                const href = safeHref(u.url);
                return href ? `<a class="tr-day-link" href="${h(href)}" target="_blank" rel="noopener noreferrer">🗺️ ${h(u.label)}</a>` : '';
              })
              .filter(Boolean)
              .join('')}</div>`
          : '<div class="tr-muted">点击顶部「同步手机」生成 Google Maps 按天分段导航链接。</div>'
      }`;

    const syncCard = `
      <div class="tr-card">
        <div class="tr-card-h">
          <span>${activeMap === 'google' ? 'Google Maps 同步' : '高德地图同步'}</span>
          <div class="tr-inline-acts">
            <button type="button" class="tr-mini-btn" data-act="plugin:travel/setSyncMap" data-provider="${activeMap === 'google' ? 'amap' : 'google'}">切到${activeMap === 'google' ? '高德' : 'Google'}</button>
            <button type="button" class="tr-mini-btn" data-act="plugin:travel/toggleSyncDrawer">${syncOpen ? '收起' : '展开二维码/导出'}</button>
          </div>
        </div>
        ${
          syncOpen
            ? activeMap === 'google'
              ? googleBody
              : amapBody
            : `<div class="tr-sync-compact">
                <span class="tr-muted">${sync?.syncedAt ? '已同步手机链接与交付件' : '尚未同步到手机'} · ${activeMap === 'google' ? (cfg.hasGoogleKey ? 'Google Key 已配' : '支持导出 KML/GPX') : cfg.hasAmapKey ? '高德 Key 已配' : '未配高德 Key'}</span>
                <button type="button" class="tr-mini-btn" data-act="plugin:travel/toggleSyncDrawer">查看</button>
              </div>`
        }
      </div>`;

    return `
      <div class="tr-side-scroll tr-map-side">
        <div class="tr-card">
          <div class="tr-card-h">
            <span>日程与点位</span>
            <button type="button" class="tr-mini-btn" data-act="plugin:travel/openAddStopDialog">＋ 手动加点</button>
          </div>
          <div class="tr-day-pills">${dayPills}</div>
          <div class="tr-side-stops">${stopsListHtml}</div>
        </div>
        ${syncCard}
      </div>`;
  };

  /**
   * Tab 2: Merged Itinerary Table + Swimlane Workspace
   * Left: Swimlane schedule grouped by Day (filterable by day & kind)
   * Right: Selected stop detail, connecting legs & direct inline editor!
   */
  PDL_COMPONENTS['plugin:travel/swimlaneWorkspace'] = (props) => {
    const bundle = props?.bundle;
    if (!bundle) return '';
    const { trip, days = [], stops = [], legs = [], stats } = bundle;
    const dayFilter = props?.dayFilter || 'all';
    const kindFilter = props?.kindFilter || 'all';
    const selectedStopId = props?.selectedStopId || '';
    const detailStop = props?.detailStop || null;

    const dayIndexes = Array.from(new Set([...days.map((d) => d.dayIndex), ...stops.map((s) => s.dayIndex)])).sort((a, b) => a - b);
    const stopMap = new Map(stops.map((s) => [s.id, s]));
    const legByFrom = new Map(legs.map((l) => [l.fromStopId, l]));
    const legByTo = new Map(legs.map((l) => [l.toStopId, l]));

    const dayPills = [
      `<button type="button" class="tr-pill ${dayFilter === 'all' ? 'on' : ''}" data-act="plugin:travel/selectDay" data-day="all">全部天数</button>`,
      ...dayIndexes.map((di) => {
        const d = days.find((x) => x.dayIndex === di);
        const dateShort = d?.date ? d.date.slice(5) : '';
        return `<button type="button" class="tr-pill ${String(dayFilter) === String(di) ? 'on' : ''}" data-act="plugin:travel/selectDay" data-day="${di}"><span class="tr-dot-mini" style="background:${dayColor(di)}"></span>D${di}${dateShort ? ' · ' + h(dateShort) : ''}</button>`;
      }),
    ].join('');

    const kindPills = [
      ['all', '全部'],
      ['sight', '玩'],
      ['food', '吃'],
      ['lodging', '住'],
      ['supply', '补给'],
      ['transit_hub', '枢纽'],
    ]
      .map(
        ([k, lbl]) =>
          `<button type="button" class="tr-pill ${kindFilter === k ? 'on' : ''}" data-act="plugin:travel/setKindFilter" data-kind="${k}">${lbl}</button>`,
      )
      .join('');

    const visibleDays = dayIndexes.filter((di) => dayFilter === 'all' || String(dayFilter) === String(di));
    const lanes = [
      { id: 'transport', label: '行 · 交通枢纽' },
      { id: 'sight', label: '玩 · 景点途经' },
      { id: 'food', label: '吃 · 餐饮美食' },
      { id: 'lodging', label: '住 · 酒店营地' },
      { id: 'supply', label: '补 · 补给保障' },
    ];

    const swimlaneHtml = visibleDays
      .map((di) => {
        const day = days.find((d) => d.dayIndex === di);
        const dStat = stats?.dayStats?.find((s) => s.dayIndex === di);
        const dayStops = stops.filter((s) => s.dayIndex === di && (kindFilter === 'all' || s.kind === kindFilter));
        const loadMeta = day?.physicalLoad ? LOAD_LABEL[day.physicalLoad] : null;
        const weatherHtml = day?.weather
          ? `<span class="tr-badge ${day.weather.unavailable ? 'tr-badge-warn' : ''}">⛅ ${h(day.weather.summary)}</span>`
          : '';

        const laneRows = lanes
          .map((lane) => {
            const laneStops = dayStops.filter((s) => (KIND_META[s.kind]?.lane || 'sight') === lane.id);
            if (!laneStops.length && kindFilter !== 'all') return '';
            const cards = laneStops
              .map((s) => {
                const km = KIND_META[s.kind] || KIND_META.sight;
                const isSel = s.id === selectedStopId;
                const timeText = [s.startTime, s.endTime].filter(Boolean).join('–') || s.timeSlot || '';
                const outLeg = legByFrom.get(s.id);
                const subParts = [
                  timeText,
                  s.costEstimate != null ? `${trip.currency} ${s.costEstimate}` : '',
                  outLeg && (outLeg.distanceMeters || outLeg.durationSeconds)
                    ? `→ ${MODE_LABEL[outLeg.mode] || outLeg.mode} ${fmtDist(outLeg.distanceMeters)}/${fmtDur(outLeg.durationSeconds)}`
                    : '',
                ].filter(Boolean);
                return `
                  <button type="button" class="tr-lane-item ${isSel ? 'sel' : ''} ${s.status === 'done' ? 'done' : ''} ${s.status === 'skipped' ? 'skipped' : ''}" data-act="plugin:travel/selectStop" data-stop-id="${h(s.id)}">
                    <div class="tr-lane-item-top">
                      <span class="tr-tag tr-tag-${km.cls}">${h(km.label)}</span>
                      <span class="tr-lane-item-name">${h(s.name)}</span>
                      ${s.status === 'done' ? '<span class="tr-badge tr-badge-ok">✓</span>' : ''}
                      ${s.riskNote ? '<span class="tr-warn-dot" title="有风险提醒">⚠️</span>' : ''}
                    </div>
                    ${subParts.length ? `<div class="tr-lane-item-sub">${h(subParts.join(' · '))}</div>` : ''}
                  </button>`;
              })
              .join('');

            return `
              <div class="tr-lane-row">
                <div class="tr-lane-label">${h(lane.label)}</div>
                <div class="tr-lane-cards">${cards || '<span class="tr-lane-empty">—</span>'}</div>
              </div>`;
          })
          .filter(Boolean)
          .join('');

        return `
          <div class="tr-day-card">
            <div class="tr-day-head">
              <div>
                <span class="tr-day-title"><span class="tr-dot-mini" style="background:${dayColor(di)}"></span>Day ${di}${day?.date ? ` · ${h(day.date)}` : ''}</span>
                ${day?.title ? `<span class="tr-day-sub">${h(day.title)}</span>` : ''}
              </div>
              <div class="tr-day-badges">
                ${weatherHtml}
                ${loadMeta ? `<span class="tr-badge tr-badge-${loadMeta.cls}">${h(loadMeta.label)}</span>` : ''}
                ${dStat ? `<span class="tr-badge ${dStat.moveHoursWarn ? 'tr-badge-danger' : ''}">${h(fmtDist(dStat.distanceMeters))} · ${h(fmtDur(dStat.durationSeconds))}</span>` : ''}
                <button type="button" class="tr-mini-btn" data-act="plugin:travel/openAddStopDialog" data-day-index="${di}">＋ 加点</button>
              </div>
            </div>
            ${day?.environmentNotes || day?.safetyNotes ? `<div class="tr-day-notes">${day?.environmentNotes ? `<div><b>环境：</b>${h(day.environmentNotes)}</div>` : ''}${day?.safetyNotes ? `<div><b>安全：</b>${h(day.safetyNotes)}</div>` : ''}</div>` : ''}
            <div class="tr-lane-stack">${laneRows}</div>
          </div>`;
      })
      .join('');

    // Right Detail & Direct Inline Editor Panel
    let detailHtml = `
      <div class="tr-card tr-detail-empty">
        <div class="tr-card-h"><span>点位介绍与编辑</span></div>
        <div class="tr-muted">点击左侧泳道中的任意点位卡片，即可在此查看完整时间、地点、交通衔接、介绍说明并直接编辑备注。</div>
      </div>`;

    if (detailStop) {
      const s = detailStop;
      const km = KIND_META[s.kind] || KIND_META.sight;
      const inLeg = legByTo.get(s.id);
      const outLeg = legByFrom.get(s.id);
      const stopUrl = safeHref(s.poi?.url);

      const renderLegBadge = (dirLabel, leg, otherId) => {
        if (!leg) return '';
        const otherName = stopMap.get(otherId)?.name || otherId;
        const navHref = safeHref(leg.navUrl);
        return `
          <div class="tr-det-leg">
            <div class="tr-det-leg-head">
              <b>${h(dirLabel)}：${h(otherName)}</b>
              <span class="tr-badge">${h(MODE_LABEL[leg.mode] || leg.mode)} · ${h(fmtDist(leg.distanceMeters))} · ${h(fmtDur(leg.durationSeconds))}</span>
            </div>
            ${leg.transitDetails?.lineOrNumber ? `<div class="tr-muted">班次：${h(leg.transitDetails.lineOrNumber)}</div>` : ''}
            ${leg.routeSummary ? `<div class="tr-muted">${h(leg.routeSummary)}</div>` : ''}
            ${leg.transferBufferMinutes != null ? `<div class="tr-muted">换乘/衔接缓冲：${leg.transferBufferMinutes} 分钟</div>` : ''}
            ${(leg.warnings || []).map((w) => `<div class="tr-txt-danger">⚠️ ${h(w)}</div>`).join('')}
            ${navHref ? `<a class="tr-day-link" href="${h(navHref)}" target="_blank" rel="noopener noreferrer">🧭 打开该段导航 ↗</a>` : ''}
          </div>`;
      };

      const maxDay = Math.max(days.length, s.dayIndex, 1);
      const dayOptsHtml = Array.from({ length: maxDay + 1 }, (_, i) => i + 1)
        .map((d) => `<option value="${d}" ${d === s.dayIndex ? 'selected' : ''}>Day ${d}</option>`)
        .join('');
      const kindOptsHtml = Object.entries(KIND_META)
        .map(([k, v]) => `<option value="${k}" ${k === s.kind ? 'selected' : ''}>${h(v.label)}</option>`)
        .join('');
      const statusOptsHtml = Object.entries(STATUS_LABEL)
        .map(([k, v]) => `<option value="${k}" ${k === s.status ? 'selected' : ''}>${h(v)}</option>`)
        .join('');

      detailHtml = `
        <div class="tr-card tr-card-focus tr-detail-card">
          <div class="tr-card-h">
            <span><span class="tr-tag tr-tag-${km.cls}">${h(km.label)}</span> Day ${s.dayIndex} · 点位详情</span>
            <div class="tr-inline-acts">
              <button type="button" class="tr-mini-btn" data-act="plugin:travel/selectStop" data-stop-id="${h(s.id)}" data-switch-to-map="true">在地图看</button>
              ${stopUrl ? `<a class="tr-mini-btn" href="${h(stopUrl)}" target="_blank" rel="noopener noreferrer">地图 App ↗</a>` : ''}
            </div>
          </div>

          <div class="tr-kv-mini">
            <div><span>时区</span><b>${h(s.timezone)}</b></div>
            ${s.city ? `<div><span>城市</span><b>${h(s.city)}</b></div>` : ''}
            ${s.poi?.address ? `<div><span>地址</span><b>${h(s.poi.address)}</b></div>` : ''}
            ${s.poi?.openingHours ? `<div><span>营业</span><b>${h(s.poi.openingHours)}</b></div>` : ''}
            ${s.elevationM != null ? `<div><span>海拔</span><b>${s.elevationM} m</b></div>` : ''}
            ${s.coord ? `<div><span>坐标</span><b>${s.coord.lat.toFixed(5)}, ${s.coord.lng.toFixed(5)} (${h(s.coord.crs)})</b></div>` : ''}
          </div>

          ${inLeg || outLeg ? `<div class="tr-det-legs">${renderLegBadge('上一段来自', inLeg, inLeg?.fromStopId)}${renderLegBadge('下一段前往', outLeg, outLeg?.toStopId)}</div>` : ''}

          ${
            (s.alternatives || []).length
              ? `<div class="tr-det-alts"><b>备选方案：</b>${s.alternatives.map((a) => `${h(a.name)}（${h(a.reason)}）`).join('；')}</div>`
              : ''
          }

          <div class="tr-det-form">
            <label class="tr-field">
              <span>名称</span>
              <input id="tr-det-name" class="tr-input" type="text" value="${h(s.name)}" />
            </label>
            <div class="tr-field-grid-3">
              <label class="tr-field">
                <span>天数</span>
                <select id="tr-det-day" class="tr-select">${dayOptsHtml}</select>
              </label>
              <label class="tr-field">
                <span>分类</span>
                <select id="tr-det-kind" class="tr-select">${kindOptsHtml}</select>
              </label>
              <label class="tr-field">
                <span>状态</span>
                <select id="tr-det-status" class="tr-select">${statusOptsHtml}</select>
              </label>
            </div>
            <div class="tr-field-grid-3">
              <label class="tr-field">
                <span>开始时间</span>
                <input id="tr-det-start" class="tr-input" type="text" placeholder="09:00" value="${h(s.startTime || '')}" />
              </label>
              <label class="tr-field">
                <span>结束时间</span>
                <input id="tr-det-end" class="tr-input" type="text" placeholder="11:30" value="${h(s.endTime || '')}" />
              </label>
              <label class="tr-field">
                <span>预算 (${h(trip.currency)})</span>
                <input id="tr-det-cost" class="tr-input" type="number" step="1" value="${s.costEstimate != null ? h(String(s.costEstimate)) : ''}" />
              </label>
            </div>
            <label class="tr-field">
              <span>预约 / 门票 / 停车说明</span>
              <input id="tr-det-booking" class="tr-input" type="text" placeholder="提前实名购票 / 停车位说明…" value="${h(s.bookingNote || '')}" />
            </label>
            <label class="tr-field">
              <span>风险提醒</span>
              <input id="tr-det-risk" class="tr-input" type="text" placeholder="天气敏感 / 末班车时间 / 体力风险…" value="${h(s.riskNote || '')}" />
            </label>
            <label class="tr-field">
              <span>介绍与备注（人与成员共享）</span>
              <textarea id="tr-det-notes" class="tr-textarea" rows="3" placeholder="写下地点介绍、注意事项或个人备注…">${h(s.notes || '')}</textarea>
            </label>
            <div class="tr-actions tr-det-actions">
              <button type="button" class="tr-link-btn primary" data-act="plugin:travel/saveStopDetail" data-stop-id="${h(s.id)}">保存修改</button>
              <button type="button" class="tr-btn-sm tr-btn-danger-outline" data-act="plugin:travel/removeStop" data-stop-id="${h(s.id)}">删除点位</button>
            </div>
          </div>
        </div>`;
    }

    return `
      <div class="tr-scroll-body">
        <div class="tr-filter-row">
          <div class="tr-day-pills">${dayPills}</div>
          <div class="tr-kind-pills">${kindPills}</div>
        </div>
        <div class="tr-lane-workspace">
          <div class="tr-lane-col">${swimlaneHtml || '<div class="tr-empty">当前筛选条件下暂无点位</div>'}</div>
          <div class="tr-detail-col">${detailHtml}</div>
        </div>
      </div>`;
  };

  /**
   * Tab 3: Compact 8-Dimension Health Strip + Interactive Line-by-Line Prep Todo Checklist
   */
  PDL_COMPONENTS['plugin:travel/prepWorkspace'] = (props) => {
    const bundle = props?.bundle;
    if (!bundle) return '';
    const { trip, checklist = [], prepItems = [] } = bundle;
    const expandedDimId = props?.expandedDimId || '';

    const dimPills = checklist
      .map((item) => {
        const icon = item.status === 'ok' ? '✓' : item.status === 'warn' ? '!' : '×';
        const cls = item.status === 'ok' ? 'ok' : item.status === 'warn' ? 'warn' : 'danger';
        const active = expandedDimId === item.id;
        return `<button type="button" class="tr-dim-pill tr-badge-${cls} ${active ? 'active' : ''}" data-act="plugin:travel/toggleCheckDim" data-dim-id="${h(item.id)}" title="${h(item.summary)}">${icon} ${h(item.label)}</button>`;
      })
      .join('');

    const expandedDim = checklist.find((c) => c.id === expandedDimId);
    const expandedBox = expandedDim
      ? `
        <div class="tr-dim-detail">
          <div class="tr-dim-detail-head"><b>${h(expandedDim.label)}</b> · ${h(expandedDim.summary)}</div>
          ${expandedDim.issues.length ? `<ul class="tr-chk-issues">${expandedDim.issues.map((x) => `<li>${h(x)}</li>`).join('')}</ul>` : '<div class="tr-muted">该维度无异常项。</div>'}
        </div>`
      : '';

    const doneCount = prepItems.filter((p) => p.done).length;
    const catOpts = Object.entries(PREP_CAT_META)
      .map(([k, v]) => `<option value="${k}">${h(v.label)}</option>`)
      .join('');

    const rowsHtml = prepItems.length
      ? prepItems
          .map((p) => {
            const cm = PREP_CAT_META[p.category] || PREP_CAT_META.general;
            return `
              <div class="tr-prep-row ${p.done ? 'done' : ''}">
                <button type="button" class="tr-prep-check" data-act="plugin:travel/togglePrepItem" data-item-id="${h(p.id)}" data-done="${p.done ? 'false' : 'true'}" aria-pressed="${p.done ? 'true' : 'false'}" title="${p.done ? '取消勾选' : '标记已准备'}">${p.done ? '✓' : ''}</button>
                <div class="tr-prep-body">
                  <div class="tr-prep-line">
                    <span class="tr-tag tr-tag-${cm.cls}">${h(cm.label)}</span>
                    <span class="tr-prep-text">${h(p.text)}</span>
                  </div>
                  ${p.note ? `<div class="tr-prep-note">${h(p.note)}</div>` : ''}
                </div>
                <div class="tr-prep-acts">
                  <button type="button" class="tr-mini-btn" data-act="plugin:travel/editPrepItem" data-item-id="${h(p.id)}">改</button>
                  <button type="button" class="tr-mini-btn danger" data-act="plugin:travel/deletePrepItem" data-item-id="${h(p.id)}">删</button>
                </div>
              </div>`;
          })
          .join('')
      : `<div class="tr-prep-empty">
          <span>还没有行前准备事项，可以直接在上方输入添加（如 身份证 / 手机 / 充电宝），或点击「载入常用清单」一键生成。</span>
        </div>`;

    return `
      <div class="tr-scroll-body">
        <div class="tr-card tr-dim-card">
          <div class="tr-card-h">
            <span>8 维度自动核对（点任意项看详情）</span>
            <span class="tr-muted">${checklist.filter((c) => c.status === 'ok').length} / ${checklist.length} 项通过</span>
          </div>
          <div class="tr-dim-strip">${dimPills}</div>
          ${expandedBox}
          ${trip.gearAndSafetyNotes ? `<div class="tr-note-sm"><b>装备与安全总注：</b>${h(trip.gearAndSafetyNotes)}</div>` : ''}
        </div>

        <div class="tr-card">
          <div class="tr-card-h">
            <span>行前准备清单（人与成员共享保存）</span>
            <div class="tr-inline-acts">
              <span class="tr-badge ${prepItems.length && doneCount === prepItems.length ? 'tr-badge-ok' : ''}">已准备 ${doneCount} / ${prepItems.length}</span>
              <button type="button" class="tr-mini-btn" data-act="plugin:travel/loadPrepTemplate">＋ 载入常用清单</button>
            </div>
          </div>

          <div class="tr-prep-add-bar">
            <select id="tr-prep-cat" class="tr-select tr-prep-cat-sel" aria-label="事项分类">${catOpts}</select>
            <input id="tr-prep-text" class="tr-input tr-prep-text-in" type="text" placeholder="添加要准备的事项（如 身份证、手机、充电宝、冰爪…）回车保存" />
            <input id="tr-prep-note" class="tr-input tr-prep-note-in" type="text" placeholder="备注（可选）" />
            <button type="button" class="tr-link-btn primary" data-act="plugin:travel/addPrepItem">＋ 添加</button>
          </div>

          <div class="tr-prep-list">${rowsHtml}</div>
        </div>
      </div>`;
  };
})();
