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

  const SLOT_RANK = {
    morning: { label: '上午', mins: 510 },
    noon: { label: '中午', mins: 720 },
    afternoon: { label: '下午', mins: 870 },
    evening: { label: '傍晚', mins: 1080 },
    night: { label: '夜间', mins: 1260 },
  };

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

  /** Allow only safe navigation protocols (https/http/amapuri) in rendered links. */
  function safeHref(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return '';
    try {
      const u = new URL(raw.trim());
      return (u.protocol === 'https:' || u.protocol === 'http:' || u.protocol === 'amapuri:') ? u.href : '';
    } catch {
      return '';
    }
  }

  function parseClockMinutes(hm) {
    if (typeof hm !== 'string') return null;
    const m = hm.trim().match(/^(\d{2}):(\d{2})$/);
    if (!m) return null;
    return Number(m[1]) * 60 + Number(m[2]);
  }

  function stopTimeSlotKey(stop, idx) {
    const mins = parseClockMinutes(stop.startTime);
    if (mins !== null) {
      return {
        key: `t:${stop.startTime}`,
        label: stop.startTime,
        sortVal: mins,
        tz: stop.timezone,
      };
    }
    if (stop.kind === 'origin') {
      return { key: 'anchor:origin', label: '出发', sortVal: -100, tz: stop.timezone };
    }
    if (stop.kind === 'return') {
      return { key: 'anchor:return', label: '返程', sortVal: 2000, tz: stop.timezone };
    }
    if (stop.timeSlot && SLOT_RANK[stop.timeSlot]) {
      return {
        key: `s:${stop.timeSlot}`,
        label: SLOT_RANK[stop.timeSlot].label,
        sortVal: SLOT_RANK[stop.timeSlot].mins,
        tz: stop.timezone,
      };
    }
    return {
      key: `o:${idx}`,
      label: `#${idx + 1}`,
      sortVal: 1500 + idx * 10,
      tz: stop.timezone,
    };
  }

  PDL_COMPONENTS['plugin:travel/header'] = (props) => {
    const trip = props?.trip;
    const stats = props?.stats;
    if (!trip || !stats) return '';
    const originText = trip.origin ? `${trip.origin.name} (${trip.origin.timezone})` : '未设出发点';
    const returnText = trip.returnPoint ? ` → 返程 ${trip.returnPoint.name}` : '';
    const dateRange = trip.startDate ? `${trip.startDate}${trip.endDate ? ' ~ ' + trip.endDate : ''}` : `共 ${stats.totalDays} 天`;
    const tzBadge = stats.hasCrossTimezone
      ? `<span class="tr-badge tr-badge-warn">跨时区: ${h(stats.timezones.join(' / '))}</span>`
      : `<span class="tr-badge">时区: ${h(trip.homeTimezone)}</span>`;
    return `
      <div class="tr-header">
        <div class="tr-header-main">
          <div class="tr-title">${h(trip.title)}</div>
          <div class="tr-meta">
            <span>出发: ${h(originText + returnText)}</span>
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

  function renderMapStatusChips(cfg) {
    return [
      cfg.hasAmapKey ? '<span class="tr-badge tr-badge-ok">高德 Web服务已就绪</span>' : '<span class="tr-badge">高德 Key 未配</span>',
      cfg.hasAmapJsKey ? '<span class="tr-badge tr-badge-ok">高德原生交互底图</span>' : '<span class="tr-badge">开源交互底图模式</span>',
      cfg.hasGoogleKey ? '<span class="tr-badge tr-badge-ok">Google 服务端已就绪</span>' : '<span class="tr-badge">Google 服务端未配</span>',
      cfg.hasGoogleJsKey ? '<span class="tr-badge tr-badge-ok">Google JS 底图已就绪</span>' : '',
    ].filter(Boolean).join(' ');
  }

  /** Current-topic empty onboarding card (1 topic = 1 trip; never mixes in unrelated topics' jump cards). */
  PDL_COMPONENTS['plugin:travel/tripIndex'] = (props) => {
    const cfg = props?.mapConfig || {};
    const statusChips = renderMapStatusChips(cfg);
    const topicTitle = props?.topicTitle ? `「${props.topicTitle}」` : '当前主题';
    const tripCount = Number(props?.tripCount || 0);

    return `
      <div class="tr-side-scroll">
        <div class="tr-card">
          <div class="tr-card-h">
            <span>开始规划 ${h(topicTitle)}</span>
            <span class="tr-badge">一主题一行程</span>
          </div>
          <div class="tr-chips">${statusChips}</div>
          <div class="tr-guide-steps">
            <div class="tr-guide-step">
              <span class="tr-step-num">1</span>
              <div>
                <div class="tr-guide-title">对话一键生成（推荐）</div>
                <div class="tr-guide-desc">在右侧对话里告诉成员你的<b>出发地、日期与想去的地方</b>，成员会自动调用高德/天气接口查点算路，并把结果写入本面板。</div>
              </div>
            </div>
            <div class="tr-guide-step">
              <span class="tr-step-num">2</span>
              <div>
                <div class="tr-guide-title">或手动初始化元信息</div>
                <div class="tr-guide-desc">先设置出发点、下拉选择 IANA 时区与日期范围，随后再逐步补充点位。</div>
              </div>
            </div>
            <div class="tr-guide-step">
              <span class="tr-step-num">3</span>
              <div>
                <div class="tr-guide-title">建好后解锁四视图与手机同步</div>
                <div class="tr-guide-desc">左侧实时渲染<b>交互地图与路线折线</b>，顶部可切换<b>行程总表</b>、<b>5 泳道图</b>（吃/住/行/玩/补给）与<b>8 维度核对</b>，并一键生成高德扫码二维码与 KML/GPX。</div>
              </div>
            </div>
          </div>
          <div class="tr-actions">
            <button type="button" class="tr-link-btn primary" data-act="plugin:travel/openTripDialog">＋ 初始化当前主题行程</button>
          </div>
          ${tripCount > 0 ? `<div class="tr-note-sm">提示：如需查看或跳转到其他主题里已建的 ${tripCount} 套行程，可点击顶部「全部行程」切换。</div>` : ''}
        </div>
      </div>`;
  };

  /** Dedicated "All Trips" directory — clearly shows owning topic and jumps intentionally on click. */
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
            <p class="tr-empty-sub">切回「当前行程」点击初始化，或在任意旅行子主题对话里让成员创建行程后，这里会汇总列出全部行程以便一键跳转。</p>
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
            <span>全部已建行程（一主题一行程）</span>
            <span class="tr-muted">共 ${trips.length} 套 · 点击跳转对应主题</span>
          </div>
          <div class="tr-chips">${statusChips}</div>
          <div class="tr-trip-grid">${cards}</div>
        </div>
      </div>`;
  };

  PDL_COMPONENTS['plugin:travel/syncCard'] = (props) => {
    const trip = props?.trip;
    const topicId = props?.topicId || '';
    const sync = trip?.phoneSync;
    const stop = props?.selectedStop;
    const cfg = props?.mapConfig || {};

    const stopUrl = safeHref(stop?.poi?.url);
    const stopCard = stop
      ? `
      <div class="tr-card tr-card-focus">
        <div class="tr-card-h">
          <span>已选点位 · D${stop.dayIndex}</span>
          <span class="tr-tag tr-tag-${(KIND_META[stop.kind] || {}).cls || 'sight'}">${h((KIND_META[stop.kind] || {}).label || stop.kind)}</span>
        </div>
        <div class="tr-stop-focus-name">${h(stop.name)}</div>
        <div class="tr-kv-mini">
          ${stop.city ? `<div><span>城市</span><b>${h(stop.city)}</b></div>` : ''}
          <div><span>时区</span><b>${h(stop.timezone)}</b></div>
          ${stop.startTime || stop.endTime ? `<div><span>当地时段</span><b>${h([stop.startTime, stop.endTime].filter(Boolean).join('–'))}</b></div>` : ''}
          ${stop.elevationM != null ? `<div><span>海拔</span><b>${stop.elevationM} m</b></div>` : ''}
          ${stop.poi?.address ? `<div><span>地址</span><b>${h(stop.poi.address)}</b></div>` : ''}
          ${stop.poi?.openingHours ? `<div><span>营业</span><b>${h(stop.poi.openingHours)}</b></div>` : ''}
          ${stop.bookingNote ? `<div><span>预约/停车</span><b>${h(stop.bookingNote)}</b></div>` : ''}
          ${stop.riskNote ? `<div class="tr-warn-line"><span>⚠️ 风险</span><b>${h(stop.riskNote)}</b></div>` : ''}
        </div>
        ${stopUrl ? `<div class="tr-actions"><a class="tr-link-btn" href="${h(stopUrl)}" target="_blank" rel="noopener noreferrer">在高德/地图打开</a></div>` : ''}
      </div>`
      : '';

    const personalUrl = safeHref(sync?.amapPersonalMapUrl);
    const amapSection = `
      <div class="tr-card">
        <div class="tr-card-h">
          <span>高德地图（国内同步）</span>
          <span class="tr-badge ${cfg.hasAmapKey ? 'tr-badge-ok' : ''}">${cfg.hasAmapKey ? 'Key 已配' : '未配 Key'}</span>
        </div>
        ${sync?.amapQrSvg ? `<div class="tr-qr-wrap">${sync.amapQrSvg}<div class="tr-qr-cap">${personalUrl ? '手机高德扫码打开个人专属地图' : '手机扫码打开首段高德导航'}</div></div>` : '<div class="tr-muted">点击顶部「刷新手机同步」生成高德专属地图二维码与分段导航链接。</div>'}
        ${
          personalUrl
            ? `<div class="tr-actions">
                <a class="tr-link-btn primary" href="${h(personalUrl)}" target="_blank" rel="noopener noreferrer">打开高德专属地图</a>
                <button type="button" class="tr-btn-sm" data-act="copy" data-text="${h(personalUrl)}">复制链接</button>
              </div>`
            : ''
        }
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
        }
      </div>`;

    const googleSection = `
      <div class="tr-card">
        <div class="tr-card-h">
          <span>Google Maps & 离线轨迹</span>
          <span class="tr-badge ${cfg.hasGoogleKey ? 'tr-badge-ok' : ''}">${cfg.hasGoogleKey ? 'Key 已配' : '无 Key 仍可导出'}</span>
        </div>
        <div class="tr-actions">
          <a class="tr-link-btn" href="/api/plugins/travel/export.kml?topicId=${encodeURIComponent(topicId)}" download>下载 KML（导入 My Maps）</a>
          <a class="tr-link-btn" href="/api/plugins/travel/export.gpx?topicId=${encodeURIComponent(topicId)}" download>下载 GPX</a>
        </div>
        <div class="tr-note-sm">海外同步：打开 mymaps.google.com → 新建地图 → 导入 KML，登录后在手机 Google Maps「已保存 → 地图」即可查看。</div>
        ${
          (sync?.googleDayUrls || []).length
            ? `<div class="tr-link-list">${sync.googleDayUrls
                .map((u) => {
                  const href = safeHref(u.url);
                  return href ? `<a class="tr-day-link" href="${h(href)}" target="_blank" rel="noopener noreferrer">📍 Google ${h(u.label)}</a>` : '';
                })
                .filter(Boolean)
                .join('')}</div>`
            : ''
        }
      </div>`;

    return `<div class="tr-side-scroll">${stopCard}${amapSection}${googleSection}</div>`;
  };

  PDL_COMPONENTS['plugin:travel/itineraryTable'] = (props) => {
    const bundle = props?.bundle;
    if (!bundle) return '';
    const { trip, days, stops, legs, stats } = bundle;
    const dayFilter = props.dayFilter || 'all';
    const kindFilter = props.kindFilter || 'all';
    const selectedStopId = props.selectedStopId || '';

    const kinds = [
      ['all', '全部'],
      ['sight', '玩'],
      ['food', '吃'],
      ['lodging', '住'],
      ['supply', '补给'],
      ['transit_hub', '枢纽'],
    ];
    const filterBar = `<div class="tr-filter-pills">${kinds
      .map(
        ([k, lbl]) =>
          `<button type="button" class="tr-pill ${kindFilter === k ? 'on' : ''}" data-act="plugin:travel/setKindFilter" data-kind="${k}">${lbl}</button>`,
      )
      .join('')}</div>`;

    const dayIndexes = Array.from(new Set([...days.map((d) => d.dayIndex), ...stops.map((s) => s.dayIndex)]))
      .sort((a, b) => a - b)
      .filter((d) => dayFilter === 'all' || String(d) === String(dayFilter));

    const sections = dayIndexes
      .map((dayIndex) => {
        const day = days.find((d) => d.dayIndex === dayIndex);
        const stat = stats.dayStats.find((s) => s.dayIndex === dayIndex);
        const dayStops = stops
          .filter((s) => s.dayIndex === dayIndex)
          .filter((s) => kindFilter === 'all' || s.kind === kindFilter);
        const dayLegs = legs.filter((l) => l.dayIndex === dayIndex);

        const loadBadge = day?.physicalLoad && LOAD_LABEL[day.physicalLoad]
          ? `<span class="tr-badge tr-badge-${LOAD_LABEL[day.physicalLoad].cls}">${LOAD_LABEL[day.physicalLoad].label}</span>`
          : '';
        const moveBadge = stat?.moveHoursWarn
          ? `<span class="tr-badge tr-badge-danger">⚠️ 移动 ${h(fmtDur(stat.durationSeconds))}</span>`
          : stat?.durationSeconds
            ? `<span class="tr-badge">${h(fmtDist(stat.distanceMeters))} · ${h(fmtDur(stat.durationSeconds))}</span>`
            : '';
        const weatherBadge = day?.weather
          ? `<span class="tr-badge ${day.weather.unavailable ? 'tr-badge-warn' : ''}">🌤 ${h(day.weather.summary)}</span>`
          : '';

        const rows = dayStops
          .map((s, idx) => {
            const km = KIND_META[s.kind] || { label: s.kind, cls: 'sight' };
            const timeStr = [s.startTime, s.endTime].filter(Boolean).join('–') || s.timeSlot || '—';
            const tzNote = s.timezone !== trip.homeTimezone ? `<div class="tr-tz-tag">${h(s.timezone)}</div>` : '';
            const nextLeg = dayLegs.find((l) => l.fromStopId === s.id);
            const isSel = s.id === selectedStopId;
            const nextStatus = s.status === 'done' ? 'planned' : 'done';
            const legHref = safeHref(nextLeg?.navUrl);

            const legRow = nextLeg
              ? `<tr class="tr-leg-row">
                  <td colspan="6">
                    <div class="tr-leg-bar">
                      <span class="tr-leg-mode">${h(MODE_LABEL[nextLeg.mode] || nextLeg.mode)}</span>
                      <span>${h(fmtDist(nextLeg.distanceMeters))} · ${h(fmtDur(nextLeg.durationSeconds))}</span>
                      ${nextLeg.transitDetails?.lineOrNumber ? `<span>班次: <b>${h(nextLeg.transitDetails.lineOrNumber)}</b></span>` : ''}
                      ${nextLeg.departureLocalTime ? `<span>${h(nextLeg.departureLocalTime)}${nextLeg.departureTimezone ? ' (' + h(nextLeg.departureTimezone) + ')' : ''} → ${h(nextLeg.arrivalLocalTime || '')}${nextLeg.arrivalTimezone && nextLeg.arrivalTimezone !== nextLeg.departureTimezone ? ' (' + h(nextLeg.arrivalTimezone) + ')' : ''}</span>` : ''}
                      ${nextLeg.transferBufferMinutes != null ? `<span class="${nextLeg.transferBufferMinutes < 30 ? 'tr-txt-danger' : ''}">换乘缓冲 ${nextLeg.transferBufferMinutes}分</span>` : ''}
                      ${nextLeg.routeSummary ? `<span class="tr-muted">${h(nextLeg.routeSummary)}</span>` : ''}
                      ${legHref ? `<a class="tr-mini-nav" href="${h(legHref)}" target="_blank" rel="noopener noreferrer">一键导航 ↗</a>` : ''}
                    </div>
                    ${(nextLeg.warnings || []).map((w) => `<div class="tr-leg-warn">⚠️ ${h(w)}</div>`).join('')}
                  </td>
                </tr>`
              : '';

            return `
              <tr class="tr-stop-row ${isSel ? 'sel' : ''} ${s.status === 'done' ? 'done' : ''}" data-act="plugin:travel/selectStop" data-stop-id="${h(s.id)}">
                <td class="tr-col-idx">${idx + 1}</td>
                <td class="tr-col-time"><div>${h(timeStr)}</div>${tzNote}</td>
                <td class="tr-col-name">
                  <div class="tr-name-line">
                    <span class="tr-tag tr-tag-${km.cls}">${h(km.label)}</span>
                    <b>${h(s.name)}</b>
                    ${s.city ? `<span class="tr-muted">${h(s.city)}</span>` : ''}
                  </div>
                  ${s.poi?.address ? `<div class="tr-sub-line">${h(s.poi.address)}</div>` : ''}
                  ${s.poi?.openingHours ? `<div class="tr-sub-line">营业: ${h(s.poi.openingHours)}</div>` : ''}
                </td>
                <td class="tr-col-meta">
                  ${s.elevationM != null ? `<div>⛰️ ${s.elevationM}m</div>` : ''}
                  ${s.costEstimate != null ? `<div>${h(trip.currency)} ${s.costEstimate}</div>` : ''}
                </td>
                <td class="tr-col-notes">
                  ${s.bookingNote ? `<div>🎫 ${h(s.bookingNote)}</div>` : ''}
                  ${s.riskNote ? `<div class="tr-txt-danger">⚠️ ${h(s.riskNote)}</div>` : ''}
                  ${s.notes ? `<div class="tr-muted">${h(s.notes)}</div>` : ''}
                  ${(s.alternatives || []).length ? `<div class="tr-alt-line">备选: ${h(s.alternatives.map((a) => `${a.name}(${a.reason})`).join('；'))}</div>` : ''}
                </td>
                <td class="tr-col-acts">
                  <button type="button" class="tr-btn-xs" data-act="plugin:travel/selectStop" data-stop-id="${h(s.id)}" data-switch-to-map="1">地图</button>
                  <button type="button" class="tr-btn-xs" data-act="plugin:travel/toggleStopStatus" data-stop-id="${h(s.id)}" data-next-status="${nextStatus}" data-day-index="${s.dayIndex}" data-kind="${h(s.kind)}" data-name="${h(s.name)}">${s.status === 'done' ? '恢复' : '完成'}</button>
                  <button type="button" class="tr-btn-xs danger" data-act="plugin:travel/removeStop" data-stop-id="${h(s.id)}">删</button>
                </td>
              </tr>
              ${legRow}`;
          })
          .join('');

        return `
          <div class="tr-day-block">
            <div class="tr-day-head">
              <div>
                <b>Day ${dayIndex}</b>
                ${day?.date ? `<span class="tr-muted">${h(day.date)}</span>` : ''}
                ${day?.title ? `<span>· ${h(day.title)}</span>` : ''}
                ${day?.cities?.length ? `<span class="tr-badge">${h(day.cities.join(' → '))}</span>` : ''}
              </div>
              <div class="tr-day-badges">
                ${weatherBadge}
                ${loadBadge}
                ${moveBadge}
              </div>
            </div>
            ${day?.environmentNotes || day?.safetyNotes ? `<div class="tr-day-notes">${day.environmentNotes ? `<div><b>环境/路况：</b>${h(day.environmentNotes)}</div>` : ''}${day.safetyNotes ? `<div><b>安全/应急：</b>${h(day.safetyNotes)}</div>` : ''}</div>` : ''}
            <div class="tr-table-wrap">
              <table class="tr-table">
                <thead>
                  <tr><th>#</th><th>当地时间</th><th>点位与地址</th><th>海拔/预算</th><th>预约、风险与备选</th><th>操作</th></tr>
                </thead>
                <tbody>${rows || '<tr><td colspan="6" class="tr-muted">当前筛选下无点位</td></tr>'}</tbody>
              </table>
            </div>
          </div>`;
      })
      .join('');

    return `<div class="tr-scroll-body">${filterBar}${sections}</div>`;
  };

  /**
   * Time-aligned 5-swimlane timeline:
   * Builds a shared chronological time-column axis per day so cards across all 5 lanes align vertically
   * by their local clock time, and leg connectors span from departure column to arrival column.
   */
  PDL_COMPONENTS['plugin:travel/swimlaneBoard'] = (props) => {
    const bundle = props?.bundle;
    if (!bundle) return '';
    const { trip, days, stops, legs, stats } = bundle;
    const dayFilter = props.dayFilter || 'all';
    const selectedStopId = props.selectedStopId || '';
    const stopMap = new Map(stops.map((s) => [s.id, s]));

    const lanes = [
      { id: 'transport', label: '交通 / 骑行与大交通' },
      { id: 'sight', label: '景点 / 玩与途经' },
      { id: 'food', label: '饮食 / 餐饮' },
      { id: 'lodging', label: '住宿 / 落脚点' },
      { id: 'supply', label: '补给与安全预警' },
    ];

    const dayIndexes = Array.from(new Set([...days.map((d) => d.dayIndex), ...stops.map((s) => s.dayIndex)]))
      .sort((a, b) => a - b)
      .filter((d) => dayFilter === 'all' || String(d) === String(dayFilter));

    const html = dayIndexes
      .map((dayIndex) => {
        const day = days.find((d) => d.dayIndex === dayIndex);
        const stat = stats.dayStats.find((s) => s.dayIndex === dayIndex);
        const dayStops = stops.filter((s) => s.dayIndex === dayIndex && s.status !== 'skipped');
        const dayLegs = legs.filter((l) => l.dayIndex === dayIndex);

        // Build chronological columns shared across all 5 lanes
        const colByKey = new Map();
        const stopToColKey = new Map();
        dayStops.forEach((s, idx) => {
          const info = stopTimeSlotKey(s, idx);
          stopToColKey.set(s.id, info.key);
          if (!colByKey.has(info.key)) {
            colByKey.set(info.key, { ...info, tzs: new Set([s.timezone]) });
          } else {
            colByKey.get(info.key).tzs.add(s.timezone);
          }
        });
        const columns = [...colByKey.values()].sort((a, b) => a.sortVal - b.sortVal);
        const colIdxByKey = new Map(columns.map((c, i) => [c.key, i + 2])); // col 1 = lane label
        const colCount = Math.max(1, columns.length);
        const gridStyle = `grid-template-columns: 124px repeat(${colCount}, minmax(156px, 1fr));`;

        const rulerCells = columns.length
          ? columns
              .map((c) => {
                const extraTz = [...c.tzs].filter((tz) => tz && tz !== trip.homeTimezone);
                return `<div class="tr-tl-tick"><b>${h(c.label)}</b>${extraTz.length ? ` <span class="tr-tz-inline">${h(extraTz.join('/'))}</span>` : ''}</div>`;
              })
              .join('')
          : '<div class="tr-tl-tick">未排时段</div>';

        const rulerRow = `<div class="tr-tl-grid tr-tl-ruler" style="${gridStyle}"><div class="tr-lane-label tr-tl-corner">当地时刻</div>${rulerCells}</div>`;

        const laneRows = lanes
          .map((lane) => {
            const cellHtml = new Map(); // colIdx (2..colCount+1) -> string[]
            const addToCol = (colIdx, card) => {
              if (!cellHtml.has(colIdx)) cellHtml.set(colIdx, []);
              cellHtml.get(colIdx).push(card);
            };
            const spanCards = []; // spanning leg cards

            if (lane.id === 'transport') {
              for (const s of dayStops.filter((x) => (KIND_META[x.kind] || {}).lane === 'transport')) {
                const col = colIdxByKey.get(stopToColKey.get(s.id)) || 2;
                addToCol(
                  col,
                  `<div class="tr-lane-card transport ${s.id === selectedStopId ? 'sel' : ''}" data-act="plugin:travel/selectStop" data-stop-id="${h(s.id)}">
                    <div class="tr-lc-time">${h(s.startTime || s.timeSlot || '—')} · ${h((KIND_META[s.kind] || {}).label || s.kind)}</div>
                    <div class="tr-lc-title">${h(s.name)}</div>
                    ${s.timezone !== trip.homeTimezone ? `<div class="tr-lc-sub">${h(s.timezone)}</div>` : ''}
                  </div>`,
                );
              }
              for (const l of dayLegs) {
                const fromName = stopMap.get(l.fromStopId)?.name || '起点';
                const toName = stopMap.get(l.toStopId)?.name || '终点';
                const fromCol = colIdxByKey.get(stopToColKey.get(l.fromStopId)) || 2;
                const toCol = colIdxByKey.get(stopToColKey.get(l.toStopId)) || fromCol;
                const startCol = Math.min(fromCol, toCol);
                const endCol = Math.max(fromCol, toCol) + 1;
                const legHref = safeHref(l.navUrl);
                spanCards.push(
                  `<div class="tr-lane-card leg ${l.warnings?.length ? 'has-warn' : ''}" style="grid-column:${startCol} / ${endCol}">
                    <div class="tr-lc-time">${h(MODE_LABEL[l.mode] || l.mode)} · ${h(fmtDist(l.distanceMeters))} · ${h(fmtDur(l.durationSeconds))}${legHref ? ` · <a class="tr-mini-nav" href="${h(legHref)}" target="_blank" rel="noopener noreferrer">导航↗</a>` : ''}</div>
                    <div class="tr-lc-title">${h(fromName)} → ${h(toName)}</div>
                    ${l.transitDetails?.lineOrNumber ? `<div class="tr-lc-sub">班次: ${h(l.transitDetails.lineOrNumber)}</div>` : ''}
                    ${l.warnings?.length ? `<div class="tr-lc-warn">⚠️ ${h(l.warnings[0])}</div>` : ''}
                  </div>`,
                );
              }
            } else if (lane.id === 'supply') {
              for (const s of dayStops.filter((x) => x.kind === 'supply')) {
                const col = colIdxByKey.get(stopToColKey.get(s.id)) || 2;
                addToCol(
                  col,
                  `<div class="tr-lane-card supply ${s.id === selectedStopId ? 'sel' : ''}" data-act="plugin:travel/selectStop" data-stop-id="${h(s.id)}">
                    <div class="tr-lc-time">${h(s.startTime || s.timeSlot || '补给')}</div>
                    <div class="tr-lc-title">${h(s.name)}</div>
                    ${s.notes ? `<div class="tr-lc-sub">${h(s.notes)}</div>` : ''}
                  </div>`,
                );
              }
              for (const s of dayStops.filter((x) => x.riskNote)) {
                const col = colIdxByKey.get(stopToColKey.get(s.id)) || 2;
                addToCol(
                  col,
                  `<div class="tr-lane-card warn">
                    <div class="tr-lc-time">⚠️ 点位风险 · ${h(s.name)}</div>
                    <div class="tr-lc-title">${h(s.riskNote)}</div>
                  </div>`,
                );
              }
              if (day?.safetyNotes) {
                spanCards.push(
                  `<div class="tr-lane-card warn" style="grid-column:2 / ${colCount + 2}">
                    <div class="tr-lc-time">🛡️ 当日安全与应急</div>
                    <div class="tr-lc-title">${h(day.safetyNotes)}</div>
                  </div>`,
                );
              }
              if (stat?.moveHoursWarn) {
                spanCards.push(
                  `<div class="tr-lane-card danger" style="grid-column:2 / ${colCount + 2}">
                    <div class="tr-lc-time">⏱ 疲劳预警</div>
                    <div class="tr-lc-title">当日移动 ${h(fmtDur(stat.durationSeconds))}，建议拆分或增加休整点</div>
                  </div>`,
                );
              }
            } else {
              for (const s of dayStops.filter((x) => (KIND_META[x.kind] || {}).lane === lane.id)) {
                const col = colIdxByKey.get(stopToColKey.get(s.id)) || 2;
                addToCol(
                  col,
                  `<div class="tr-lane-card ${lane.id} ${s.id === selectedStopId ? 'sel' : ''}" data-act="plugin:travel/selectStop" data-stop-id="${h(s.id)}">
                    <div class="tr-lc-time">${h([s.startTime, s.endTime].filter(Boolean).join('–') || s.timeSlot || '—')}${s.elevationM != null ? ` · ⛰️${s.elevationM}m` : ''}</div>
                    <div class="tr-lc-title">${h(s.name)}</div>
                    ${s.bookingNote ? `<div class="tr-lc-sub">🎫 ${h(s.bookingNote)}</div>` : ''}
                    ${s.alternatives?.length ? `<div class="tr-lc-sub">备选: ${h(s.alternatives[0].name)}</div>` : ''}
                  </div>`,
                );
              }
            }

            const cells = [];
            for (let c = 2; c < colCount + 2; c++) {
              const items = cellHtml.get(c) || [];
              cells.push(`<div class="tr-tl-cell">${items.join('') || '<span class="tr-lane-empty">·</span>'}</div>`);
            }
            const spanTrack = spanCards.length
              ? `<div class="tr-tl-grid tr-tl-span-row" style="${gridStyle}"><div class="tr-lane-label tr-tl-span-label">衔接 / 全日</div>${spanCards.join('')}</div>`
              : '';

            return `
              <div class="tr-tl-grid tr-tl-lane" style="${gridStyle}">
                <div class="tr-lane-label">${h(lane.label)}</div>
                ${cells.join('')}
              </div>${spanTrack}`;
          })
          .join('');

        return `
          <div class="tr-day-block">
            <div class="tr-day-head">
              <div>
                <b>Day ${dayIndex}</b>
                ${day?.date ? `<span class="tr-muted">${h(day.date)}</span>` : ''}
                ${day?.title ? `<span>· ${h(day.title)}</span>` : ''}
                <span class="tr-badge">${h(day?.timezone || trip.homeTimezone)}</span>
              </div>
              <div class="tr-day-badges">
                ${day?.weather ? `<span class="tr-badge ${day.weather.unavailable ? 'tr-badge-warn' : ''}">🌤 ${h(day.weather.summary)}</span>` : ''}
                ${day?.physicalLoad && LOAD_LABEL[day.physicalLoad] ? `<span class="tr-badge tr-badge-${LOAD_LABEL[day.physicalLoad].cls}">${LOAD_LABEL[day.physicalLoad].label}</span>` : ''}
                ${stat?.timezoneChanges?.length ? `<span class="tr-badge tr-badge-warn">${h(stat.timezoneChanges[0])}</span>` : ''}
              </div>
            </div>
            <div class="tr-swimlane-scroll">${rulerRow}${laneRows}</div>
          </div>`;
      })
      .join('');

    return `<div class="tr-scroll-body">${html}</div>`;
  };

  PDL_COMPONENTS['plugin:travel/checklistBoard'] = (props) => {
    const checklist = props?.bundle?.checklist || [];
    const cards = checklist
      .map((item) => {
        const icon = item.status === 'ok' ? '✅' : item.status === 'warn' ? '⚠️' : '❌';
        return `
          <div class="tr-check-card status-${item.status}">
            <div class="tr-check-h"><span>${icon} <b>${h(item.label)}</b></span><span class="tr-badge tr-badge-${item.status === 'ok' ? 'ok' : item.status === 'warn' ? 'warn' : 'danger'}">${item.status === 'ok' ? '已闭环' : item.status === 'warn' ? '待补充' : '缺失'}</span></div>
            <div class="tr-check-sum">${h(item.summary)}</div>
            ${item.issues.length > 1 ? `<ul class="tr-check-list">${item.issues.map((i) => `<li>${h(i)}</li>`).join('')}</ul>` : ''}
          </div>`;
      })
      .join('');
    return `<div class="tr-scroll-body"><div class="tr-check-grid">${cards}</div></div>`;
  };
})();
