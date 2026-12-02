export default function (ui) {
  const api = (path) => '/api/plugins/travel/' + path;
  const stateFor = (topicId) => (S.plug.travel ||= Object.create(null))[topicId] ||= Object.create(null);

  let busy = false;
  let lastError = '';

  function currentTopicId() {
    return HL.topic?.id || '';
  }

  function visibleTripIdFor(topicId) {
    const st = stateFor(topicId);
    if (st._board) {
      if (!st._board.hasTrip) return '';
      return st._board.bundle?.trip?.id || st._board.activeTripId || '';
    }
    return st.tripId || '';
  }

  async function postJson(path, body) {
    busy = true;
    lastError = '';
    render(true);
    try {
      const res = await ui.request('POST', api(path), body);
      return res;
    } catch (err) {
      lastError = err?.message || String(err);
      if (typeof toast === 'function') toast(lastError, null, 'danger');
      throw err;
    } finally {
      busy = false;
      render(true);
    }
  }

  const CURATED_IANA_TIMEZONES = [
    ['Asia/Shanghai', 'Asia/Shanghai · 北京 / 上海 (UTC+8)'],
    ['Asia/Hong_Kong', 'Asia/Hong_Kong · 香港 (UTC+8)'],
    ['Asia/Taipei', 'Asia/Taipei · 台北 (UTC+8)'],
    ['Asia/Urumqi', 'Asia/Urumqi · 乌鲁木齐 (UTC+6)'],
    ['Asia/Tokyo', 'Asia/Tokyo · 东京 (UTC+9)'],
    ['Asia/Seoul', 'Asia/Seoul · 首尔 (UTC+9)'],
    ['Asia/Singapore', 'Asia/Singapore · 新加坡 (UTC+8)'],
    ['Asia/Bangkok', 'Asia/Bangkok · 曼谷 (UTC+7)'],
    ['Asia/Kuala_Lumpur', 'Asia/Kuala_Lumpur · 吉隆坡 (UTC+8)'],
    ['Asia/Kolkata', 'Asia/Kolkata · 新德里 / 孟买 (UTC+5:30)'],
    ['Asia/Kathmandu', 'Asia/Kathmandu · 加德满都 (UTC+5:45)'],
    ['Asia/Dubai', 'Asia/Dubai · 迪拜 (UTC+4)'],
    ['Europe/London', 'Europe/London · 伦敦 (UTC+0/+1)'],
    ['Europe/Paris', 'Europe/Paris · 巴黎 (UTC+1/+2)'],
    ['Europe/Berlin', 'Europe/Berlin · 柏林 (UTC+1/+2)'],
    ['Europe/Zurich', 'Europe/Zurich · 苏黎世 (UTC+1/+2)'],
    ['Europe/Rome', 'Europe/Rome · 罗马 (UTC+1/+2)'],
    ['America/Los_Angeles', 'America/Los_Angeles · 洛杉矶 / 旧金山 (UTC-8/-7)'],
    ['America/Vancouver', 'America/Vancouver · 温哥华 (UTC-8/-7)'],
    ['America/Denver', 'America/Denver · 丹佛 (UTC-7/-6)'],
    ['America/Chicago', 'America/Chicago · 芝加哥 (UTC-6/-5)'],
    ['America/New_York', 'America/New_York · 纽约 (UTC-5/-4)'],
    ['Australia/Sydney', 'Australia/Sydney · 悉尼 (UTC+10/+11)'],
    ['Pacific/Auckland', 'Pacific/Auckland · 奥克兰 (UTC+12/+13)'],
    ['UTC', 'UTC · 协调世界时 (UTC+0)'],
  ];

  function buildFullIanaTimezoneOptions() {
    const out = CURATED_IANA_TIMEZONES.slice();
    const seen = new Set(out.map((opt) => opt[0]));
    if (typeof Intl !== 'undefined' && typeof Intl.supportedValuesOf === 'function') {
      try {
        const now = new Date();
        for (const tz of Intl.supportedValuesOf('timeZone')) {
          if (!tz || seen.has(tz)) continue;
          if (tz !== 'UTC' && !tz.includes('/')) continue;
          seen.add(tz);
          let offsetTag = '';
          try {
            const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'shortOffset' }).formatToParts(now);
            const name = parts.find((p) => p.type === 'timeZoneName')?.value || '';
            offsetTag = name.replace(/^GMT/, 'UTC');
          } catch {
            // fallback without offset label
          }
          out.push([tz, offsetTag ? `${tz} (${offsetTag})` : tz]);
        }
      } catch {
        // fallback to curated list
      }
    }
    return out;
  }

  const IANA_TIMEZONE_OPTIONS = buildFullIanaTimezoneOptions();

  const STOP_KIND_OPTIONS = [
    ['sight', '景点 / 玩'],
    ['food', '餐饮 / 吃'],
    ['lodging', '住宿 / 住'],
    ['supply', '补给 / 加油 / 充电'],
    ['transit_hub', '交通枢纽（车站/机场/索道）'],
    ['waypoint', '途经 / 集合点'],
    ['origin', '出发点'],
    ['return', '返程点'],
  ];

  const PREP_CATEGORY_OPTIONS = [
    ['docs', '证件与票务'],
    ['electronics', '电子与充电'],
    ['gear', '衣物与装备'],
    ['health', '药品与应急'],
    ['booking', '预订核对'],
    ['general', '其他事项'],
  ];

  const STARTER_PREP_ITEMS = [
    { category: 'docs', text: '身份证 / 护照与往返车票机票核对' },
    { category: 'electronics', text: '手机、充电器与充电宝（提前充满电）' },
    { category: 'gear', text: '对应天气的防风保暖衣物、舒适鞋袜与雨具' },
    { category: 'health', text: '个人常用药、创可贴与应急保温/防晒用品' },
    { category: 'booking', text: '酒店入住政策、景区预约时段与末班车/索道确认' },
    { category: 'general', text: '水杯、少量路餐与高德/离线地图提前缓存' },
  ];

  function buildTripDialog(existing, createNew = false) {
    const targetTopicId = currentTopicId();
    const targetTripId = createNew ? '' : (existing?.id || '');
    const isCreate = createNew || !targetTripId;
    const t = isCreate ? {} : (existing || {});
    const o = t.origin || {};
    const currentTz = o.timezone || t.homeTimezone || 'Asia/Shanghai';
    const tzOptions = IANA_TIMEZONE_OPTIONS.some((opt) => opt[0] === currentTz)
      ? IANA_TIMEZONE_OPTIONS
      : [[currentTz, `${currentTz}（当前行程）`], ...IANA_TIMEZONE_OPTIONS];
    const defaultProvider = t.defaultProvider || (t.region === 'intl' ? 'google' : 'amap');

    return {
      title: createNew ? '在当前主题新建候选方案' : existing ? '编辑当前方案信息' : '新建行程方案（需显式出发点与时区）',
      ok: '保存',
      fields: [
        { id: 'tr-title', label: '方案标题（如 方案 A · 西峰上北峰下）', req: true, value: createNew ? '' : (t.title || HL.topic?.title || '') },
        {
          id: 'tr-region',
          label: '区域与常用地图',
          value: t.region || 'cn',
          options: [
            ['cn', '国内（默认高德地图）'],
            ['intl', '海外（默认 Google Maps）'],
            ['mixed', '跨境混合'],
          ],
        },
        {
          id: 'tr-provider',
          label: '首选同步地图',
          value: defaultProvider === 'google' ? 'google' : 'amap',
          options: [
            ['amap', '高德地图'],
            ['google', 'Google Maps'],
          ],
        },
        {
          id: 'tr-mode',
          label: '默认出行方式（每段可单独改）',
          value: t.primaryMode || 'drive',
          options: [
            ['motorcycle', '摩旅骑行'],
            ['drive', '汽车自驾'],
            ['transit', '高铁/城际/公交'],
            ['flight', '航班为主'],
            ['walk', '城市步行探索'],
          ],
        },
        { id: 'tr-origin-name', label: '出发点名称（如深圳北站 / 北京市区）', req: true, value: o.name || '' },
        { id: 'tr-origin-city', label: '出发城市', req: true, value: o.city || '' },
        {
          id: 'tr-origin-tz',
          label: '出发地时区（IANA）',
          req: true,
          value: currentTz,
          options: tzOptions,
        },
        { id: 'tr-start', label: '出发日期（可选）', type: 'date', value: t.startDate || '' },
        { id: 'tr-end', label: '返程日期（可选）', type: 'date', value: t.endDate || '' },
        { id: 'tr-safety', label: '装备、法规与应急总注（可选）', value: t.gearAndSafetyNotes || '' },
      ],
      on: async () => {
        const title = (val('tr-title') || '').trim();
        const originName = (val('tr-origin-name') || '').trim();
        const originCity = (val('tr-origin-city') || '').trim();
        const originTz = (val('tr-origin-tz') || '').trim();
        const startDate = (val('tr-start') || '').trim() || null;
        const endDate = (val('tr-end') || '').trim() || null;
        if (!title || !originName || !originCity || !originTz) {
          throw new Error('请填写方案标题、出发点名称、出发城市和显式 IANA 时区');
        }
        if (startDate && endDate && endDate < startDate) {
          throw new Error('返程日期不能早于出发日期');
        }
        const saved = await postJson('trip', {
          topicId: targetTopicId,
          ...(isCreate ? { createNew: true } : { tripId: targetTripId }),
          title,
          region: val('tr-region') || 'cn',
          defaultProvider: val('tr-provider') || 'amap',
          primaryMode: val('tr-mode') || 'drive',
          homeTimezone: originTz,
          origin: {
            ...(o.coord && !isCreate ? { coord: o.coord } : {}),
            ...(o.poiId && !isCreate ? { poiId: o.poiId } : {}),
            ...(o.provider && !isCreate ? { provider: o.provider } : {}),
            name: originName,
            city: originCity,
            timezone: originTz,
          },
          startDate,
          endDate,
          gearAndSafetyNotes: (val('tr-safety') || '').trim() || null,
        });
        const st = stateFor(targetTopicId);
        const boundId = saved?.trip?.id || targetTripId;
        if (boundId) st.tripId = boundId;
        st.scope = 'current';
        st.boardRev = (st.boardRev || 0) + 1;
        render(true);
        if (typeof toast === 'function') toast(isCreate ? '已新建候选方案并切换为当前方案' : '方案信息已保存');
      },
    };
  }

  function isOutsideChina(pt) {
    if (!pt || typeof pt.lat !== 'number' || typeof pt.lng !== 'number') return false;
    return pt.lng < 72.004 || pt.lng > 137.8347 || pt.lat < 0.8293 || pt.lat > 55.8271;
  }

  function isInJapan(pt) {
    if (!pt || typeof pt.lat !== 'number' || typeof pt.lng !== 'number') return false;
    return pt.lat >= 24 && pt.lat <= 46 && pt.lng >= 128 && pt.lng <= 146 && isOutsideChina(pt);
  }

  function buildAddStopDialog(opts = {}) {
    const targetTopicId = currentTopicId();
    const st = stateFor(targetTopicId);
    const bundle = st._board?.hasTrip ? st._board.bundle : null;
    const pinnedTripId = visibleTripIdFor(targetTopicId);
    const hasExistingTrip = Boolean(pinnedTripId);
    const days = bundle?.days || [];
    const defaultDay = opts.dayIndex || (st.dayFilter && st.dayFilter !== 'all' ? Number(st.dayFilter) : 1);
    const maxDay = Math.max(days.length, defaultDay, 1);
    const dayOptions = [];
    for (let d = 1; d <= maxDay + 1; d++) {
      const found = days.find((x) => x.dayIndex === d);
      dayOptions.push([String(d), `Day ${d}${found?.date ? ' · ' + found.date : found?.title ? ' · ' + found.title : '（新增一天）'}`]);
    }
    const coord = opts.coord || null;
    const poi = opts.poi || null;
    const coordLabel = coord ? `${Number(coord.lat).toFixed(5)}, ${Number(coord.lng).toFixed(5)} (${coord.crs || 'wgs84'})` : '';
    const looksIntl = poi?.provider === 'google' || isOutsideChina(coord);
    const defaultStopTz = bundle?.trip?.homeTimezone || (looksIntl ? (isInJapan(coord) ? 'Asia/Tokyo' : '') : 'Asia/Shanghai');
    const stopTzOptions = defaultStopTz ? IANA_TIMEZONE_OPTIONS : [['', '请选择点位 IANA 时区'], ...IANA_TIMEZONE_OPTIONS];

    const initFields = hasExistingTrip
      ? []
      : [
          { id: 'tr-init-title', label: '新方案标题', req: true, value: HL.topic?.title || '' },
          {
            id: 'tr-init-region',
            label: '区域与常用地图',
            value: looksIntl ? 'intl' : 'cn',
            options: [
              ['cn', '国内（默认高德地图）'],
              ['intl', '海外（默认 Google Maps）'],
              ['mixed', '跨境混合'],
            ],
          },
          {
            id: 'tr-init-provider',
            label: '首选同步地图',
            value: looksIntl ? 'google' : 'amap',
            options: [
              ['amap', '高德地图'],
              ['google', 'Google Maps'],
            ],
          },
          { id: 'tr-init-origin-name', label: '出发点名称（必填，如深圳北站 / 羽田机场）', req: true, value: '' },
          { id: 'tr-init-origin-city', label: '出发城市（必填）', req: true, value: '' },
          {
            id: 'tr-init-origin-tz',
            label: '出发地时区（IANA，必填）',
            req: true,
            value: 'Asia/Shanghai',
            options: IANA_TIMEZONE_OPTIONS,
          },
        ];

    return {
      title: !hasExistingTrip
        ? '首次建方案并加入该点位（请确认出发点与时区）'
        : opts.title || (poi ? '将搜索地点加入行程' : coord ? '在地图所选位置标记点位' : '新增行程点位'),
      ok: hasExistingTrip ? '加入行程' : '建方案并加入点位',
      fields: [
        ...initFields,
        { id: 'tr-st-name', label: '目标点位名称', req: true, value: poi?.name || opts.name || '' },
        { id: 'tr-st-day', label: '归属第几天', value: String(defaultDay), options: dayOptions },
        { id: 'tr-st-kind', label: '点位分类', value: opts.kind || 'sight', options: STOP_KIND_OPTIONS },
        { id: 'tr-st-tz', label: '点位时区（IANA）', req: true, value: defaultStopTz, options: stopTzOptions },
        { id: 'tr-st-start', label: '开始时间（可选，如 09:30）', value: '' },
        { id: 'tr-st-end', label: '结束时间（可选，如 11:30）', value: '' },
        { id: 'tr-st-city', label: '城市（可选）', value: poi?.city || '' },
        { id: 'tr-st-note', label: '说明 / 备注（可选）', value: [poi?.address, coordLabel ? `坐标 ${coordLabel}` : ''].filter(Boolean).join(' · ') },
      ],
      on: async () => {
        const name = (val('tr-st-name') || '').trim();
        const dayIndex = Math.max(1, Number(val('tr-st-day') || 1));
        const kind = val('tr-st-kind') || 'sight';
        const stopTz = (val('tr-st-tz') || '').trim();
        const startTime = (val('tr-st-start') || '').trim() || null;
        const endTime = (val('tr-st-end') || '').trim() || null;
        const city = (val('tr-st-city') || '').trim() || null;
        const notes = (val('tr-st-note') || '').trim() || null;
        if (!name || !stopTz) throw new Error('请填写目标点位名称与显式 IANA 时区');

        let targetTripId = pinnedTripId;
        if (!targetTripId) {
          const initTitle = (val('tr-init-title') || '').trim();
          const originName = (val('tr-init-origin-name') || '').trim();
          const originCity = (val('tr-init-origin-city') || '').trim();
          const originTz = (val('tr-init-origin-tz') || '').trim();
          if (!initTitle || !originName || !originCity || !originTz) {
            throw new Error('首次建方案请显式填写方案标题、出发点名称、出发城市与出发地 IANA 时区');
          }
          const created = await postJson('trip', {
            topicId: targetTopicId,
            createNew: true,
            title: initTitle,
            region: val('tr-init-region') || (looksIntl ? 'intl' : 'cn'),
            defaultProvider: val('tr-init-provider') || (looksIntl ? 'google' : 'amap'),
            primaryMode: 'drive',
            homeTimezone: originTz,
            origin: {
              name: originName,
              city: originCity,
              timezone: originTz,
            },
          });
          const createdTripId = created?.trip?.id || '';
          if (!createdTripId) {
            throw new Error('新建方案未返回有效的方案编号，已取消写入点位');
          }
          targetTripId = createdTripId;
          st.tripId = createdTripId;
        }

        const res = await postJson('stop', {
          topicId: targetTopicId,
          tripId: targetTripId,
          dayIndex,
          kind,
          name,
          city,
          timezone: stopTz,
          startTime,
          endTime,
          notes,
          ...(coord ? { coord } : {}),
          ...(poi
            ? {
                poi: {
                  provider: poi.provider || 'amap',
                  ...(poi.poiId ? { poiId: poi.poiId } : {}),
                  ...(poi.address ? { address: poi.address } : {}),
                  ...(poi.openingHours ? { openingHours: poi.openingHours } : {}),
                  ...(poi.phone ? { phone: poi.phone } : {}),
                  ...(poi.url ? { url: poi.url } : {}),
                },
              }
            : {}),
          recomputeAdjacent: !!coord,
        });
        if (res?.stop?.id) st.selectedStopId = res.stop.id;
        st.boardRev = (st.boardRev || 0) + 1;
        if (opts.frameEl?.contentWindow) {
          opts.frameEl.contentWindow.postMessage({ type: 'travel-clear-draft' }, window.location.origin);
        }
        render(true);
        if (typeof toast === 'function') toast(`已将「${name}」加入 Day ${dayIndex}`);
      },
    };
  }

  async function addPrepItemImpl() {
    const topicId = currentTopicId();
    const tripId = visibleTripIdFor(topicId);
    if (!tripId) return;
    const textEl = document.getElementById('tr-prep-text');
    const catEl = document.getElementById('tr-prep-cat');
    const noteEl = document.getElementById('tr-prep-note');
    const text = (textEl?.value || '').trim();
    if (!text) {
      if (typeof toast === 'function') toast('请先输入要准备的事项内容', null, 'warn');
      return;
    }
    const category = catEl?.value || 'general';
    const note = (noteEl?.value || '').trim() || null;
    await postJson('prep', { topicId, tripId, category, text, note, done: false });
    if (textEl) textEl.value = '';
    if (noteEl) noteEl.value = '';
    if (typeof toast === 'function') toast(`已添加到行前清单：${text}`);
  }

  async function handleMapMessage(msg, frameEl) {
    if (!msg || typeof msg !== 'object') return;
    const topicId = currentTopicId();
    const st = stateFor(topicId);
    if (msg.type === 'selectStop' && typeof msg.stopId === 'string') {
      st.selectedStopId = msg.stopId;
      render(true);
    } else if (msg.type === 'openStopDetail' && typeof msg.stopId === 'string') {
      st.selectedStopId = msg.stopId;
      st.tab = 'swimlane';
      render(true);
    } else if (msg.type === 'searchPoi' && typeof msg.query === 'string') {
      const bundle = st._board?.bundle;
      const provider = bundle?.trip?.region === 'intl' ? 'google' : bundle?.trip?.region === 'cn' ? 'amap' : 'auto';
      try {
        const res = await ui.request('POST', api('search-poi'), {
          query: msg.query,
          limit: 8,
          provider,
        });
        frameEl?.contentWindow?.postMessage(
          {
            type: 'travel-search-results',
            query: msg.query,
            results: res?.candidates || [],
            error: (res?.candidates || []).length ? '' : '未搜到匹配地点，请换个关键词或直接点「标点」',
          },
          window.location.origin,
        );
      } catch (err) {
        frameEl?.contentWindow?.postMessage(
          {
            type: 'travel-search-results',
            query: msg.query,
            results: [],
            error: `搜索失败：${err?.message || String(err)}`,
          },
          window.location.origin,
        );
      }
    } else if (msg.type === 'addSearchPoi' && msg.poi && typeof msg.poi === 'object') {
      ui.dialog(buildAddStopDialog({ poi: msg.poi, coord: msg.poi.coord || null, frameEl }));
    } else if (msg.type === 'pickCoord' && msg.coord && typeof msg.coord === 'object') {
      ui.dialog(buildAddStopDialog({ coord: msg.coord, frameEl }));
    } else if (msg.type === 'openUrl' && typeof msg.url === 'string') {
      try {
        const u = new URL(msg.url);
        if (u.protocol === 'https:' || u.protocol === 'http:' || u.protocol === 'amapuri:') {
          window.open(u.href, '_blank', 'noopener,noreferrer');
        }
      } catch {
        // reject malformed URL
      }
    }
  }

  // CSP-safe Enter-to-add keyboard binding on prep input & trusted same-origin bridge for travel map iframe
  // (Hostlet's PDL `pdlFrameOf` reserves `on.message` for `pluginFrameMessage` / `hostlet-frame/v1`,
  // so plugin-scoped `travel-map/v1` messages are handled here and auto-cleaned via `ui.signal`.)
  if (typeof document !== 'undefined' && ui?.signal) {
    document.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Enter' && !e.isComposing && e.target && (e.target.id === 'tr-prep-text' || e.target.id === 'tr-prep-note')) {
          e.preventDefault();
          addPrepItemImpl().catch(() => {});
        }
      },
      { signal: ui.signal },
    );
  }
  if (typeof window !== 'undefined' && ui?.signal) {
    window.addEventListener(
      'message',
      (e) => {
        if (e.origin !== window.location.origin) return;
        const msg = e.data;
        if (!msg || typeof msg !== 'object' || msg.channel !== 'travel-map/v1') return;
        if (typeof document === 'undefined') return;
        const frameEl = Array.from(document.querySelectorAll('iframe[src*="/travel-ui/map.html"]')).find(
          (f) => f.contentWindow === e.source && !f.closest('[inert]'),
        );
        if (!frameEl) return;
        handleMapMessage(msg, frameEl).catch(() => {});
      },
      { signal: ui.signal },
    );
  }

  return {
    models: {
      workbench() {
        const topicId = currentTopicId();
        const st = stateFor(topicId);
        const { board, load, pending } = VM.plugin('travel', { board: 'board' });
        st._board = board || null;

        if (!board) {
          return {
            load,
            pending,
            loading: true,
            ready: false,
            hasTrip: false,
            showPlanSelect: false,
            showCurrentAny: false,
            showCurrentEmpty: false,
            showCurrentTrip: false,
            showAllTrips: false,
            error: lastError,
          };
        }

        const scope = st.scope === 'all' ? 'all' : 'current';
        const topicPlans = board.topicPlans || [];
        const trips = board.trips || [];
        const activeTripId = board.hasTrip ? (board.bundle?.trip?.id || board.activeTripId || '') : '';
        st.tripId = activeTripId;

        const planOptions = topicPlans.map((p, idx) => [
          p.id,
          `${topicPlans.length > 1 ? `方案 ${idx + 1} · ` : ''}${p.title}`,
        ]);

        const tripListProps = {
          topicId,
          trips,
          mapConfig: board.mapConfig || {},
        };

        if (!board.hasTrip) {
          return {
            load,
            pending,
            loading: false,
            ready: true,
            scope,
            hasTrip: false,
            activeTripId: '',
            planOptions: [],
            showPlanSelect: false,
            showCurrentAny: scope === 'current',
            showCurrentEmpty: scope === 'current',
            showCurrentTrip: false,
            showAllTrips: scope === 'all',
            error: lastError,
            mapFrameKey: `travel-map-${topicId}`,
            mapSrc: '/travel-ui/map.html',
            emptyMapPayload: {
              type: 'travel-map-state',
              topicId,
              dayFilter: 'all',
              selectedStopId: '',
              mapConfig: board.mapConfig || {},
              mapData: {
                tripId: '',
                tripTitle: HL.topic?.title || '预览地图',
                region: 'cn',
                defaultProvider: 'amap',
                origin: null,
                returnPoint: null,
                stops: [],
                legs: [],
              },
            },
            tripIndexProps: {
              topicId,
              topicTitle: HL.topic?.title || '',
              tripCount: trips.length,
              mapConfig: board.mapConfig || {},
            },
            tripListProps,
          };
        }

        const bundle = board.bundle;
        // Map legacy 'table' tab cleanly to merged 'swimlane' tab
        const rawTab = st.tab || 'map';
        const tab = rawTab === 'table' ? 'swimlane' : rawTab;
        const dayFilter = st.dayFilter || 'all';
        const kindFilter = st.kindFilter || 'all';

        const stops = bundle.stops || [];
        const filteredStops = stops.filter(
          (s) => (dayFilter === 'all' || String(s.dayIndex) === String(dayFilter)) && (kindFilter === 'all' || s.kind === kindFilter),
        );
        let selectedStopId = st.selectedStopId || '';
        if (selectedStopId && !stops.some((s) => s.id === selectedStopId)) {
          selectedStopId = '';
        }
        const detailStop =
          stops.find((s) => s.id === selectedStopId) || filteredStops[0] || stops[0] || null;

        // Single selected map provider (never stack Amap & Google simultaneously!)
        const defaultMapProvider =
          bundle.trip.defaultProvider === 'google' || bundle.trip.region === 'intl' ? 'google' : 'amap';
        const activeMapProvider = st.syncMapProvider || defaultMapProvider;
        const syncOpen = !!st.syncOpen;

        return {
          load,
          pending,
          loading: false,
          ready: true,
          scope,
          hasTrip: true,
          activeTripId,
          planOptions,
          showPlanSelect: scope === 'current' && planOptions.length > 0,
          showCurrentAny: scope === 'current',
          showCurrentEmpty: false,
          showCurrentTrip: scope === 'current',
          showAllTrips: scope === 'all',
          busy: busy || !!pending,
          error: lastError,
          tab,
          isMapTab: tab === 'map',
          isSwimlaneTab: tab === 'swimlane',
          isChecklistTab: tab === 'checklist',
          tripListProps,
          headerProps: {
            trip: bundle.trip,
            stats: bundle.stats,
            planCount: topicPlans.length,
            activeMapProvider,
          },
          mapFrameKey: `travel-map-${topicId}`,
          mapSrc: '/travel-ui/map.html',
          mapPayload: {
            type: 'travel-map-state',
            topicId,
            dayFilter,
            selectedStopId,
            mapConfig: board.mapConfig,
            mapData: board.mapData,
          },
          routeSideProps: {
            topicId,
            bundle,
            topicPlans,
            dayFilter,
            selectedStopId,
            activeMapProvider,
            syncOpen,
            mapConfig: board.mapConfig || {},
          },
          swimlaneProps: {
            topicId,
            bundle,
            dayFilter,
            kindFilter,
            selectedStopId: detailStop?.id || '',
            detailStop,
          },
          checklistProps: {
            topicId,
            bundle,
            expandedDimId: st.expandedDimId || '',
          },
        };
      },
    },
    actions: {
      openTripDialog() {
        const topicId = currentTopicId();
        const board = stateFor(topicId)._board;
        const existing = board?.hasTrip ? (board.bundle?.trip || null) : null;
        ui.dialog(buildTripDialog(existing, false));
      },
      openNewTripDialog() {
        ui.dialog(buildTripDialog(null, true));
      },
      openAddStopDialog({ dayIndex } = {}) {
        ui.dialog(buildAddStopDialog({ dayIndex: dayIndex ? Number(dayIndex) : undefined }));
      },
      async deleteCurrentPlan() {
        const topicId = currentTopicId();
        const tripId = visibleTripIdFor(topicId);
        if (!tripId) return;
        await postJson('trip-delete', { topicId, tripId });
        const st = stateFor(topicId);
        st.tripId = '';
        st.selectedStopId = '';
        st.dayFilter = 'all';
        st.boardRev = (st.boardRev || 0) + 1;
        render(true);
        if (typeof toast === 'function') toast('已删除当前方案');
      },
      async recompute() {
        const topicId = currentTopicId();
        const tripId = visibleTripIdFor(topicId);
        if (!tripId) return;
        const st = stateFor(topicId);
        const dayNum = st.dayFilter && st.dayFilter !== 'all' ? Number(st.dayFilter) : undefined;
        await postJson('recompute', {
          topicId,
          tripId,
          ...(dayNum ? { dayIndex: dayNum } : {}),
          refreshWeather: true,
        });
        if (typeof toast === 'function') toast('已重算路线并刷新天气');
      },
      async syncPhone() {
        const topicId = currentTopicId();
        const tripId = visibleTripIdFor(topicId);
        if (!tripId) return;
        const res = await postJson('sync-phone', { topicId, tripId });
        const st = stateFor(topicId);
        if (res?.discarded) {
          st.boardRev = (st.boardRev || 0) + 1;
          render(true);
          if (typeof toast === 'function') toast('同步期间行程已变更，本次同步结果已丢弃，请刷新后重试', null, 'warn');
          return;
        }
        st.syncOpen = true;
        render(true);
        if (typeof toast === 'function') toast('已刷新手机地图链接、二维码与主题交付件');
      },
      selectDay({ day }) {
        const topicId = currentTopicId();
        const st = stateFor(topicId);
        st.dayFilter = day ? String(day) : 'all';
        render(true);
      },
      selectStop({ stopId, switchToMap, switchToSwimlane }) {
        const topicId = currentTopicId();
        const st = stateFor(topicId);
        st.selectedStopId = stopId || '';
        if (switchToMap) st.tab = 'map';
        if (switchToSwimlane) st.tab = 'swimlane';
        render(true);
      },
      setKindFilter({ kind }) {
        const topicId = currentTopicId();
        stateFor(topicId).kindFilter = kind || 'all';
        render(true);
      },
      setSyncMap({ provider }) {
        const topicId = currentTopicId();
        stateFor(topicId).syncMapProvider = provider === 'google' ? 'google' : 'amap';
        render(true);
      },
      toggleSyncDrawer() {
        const topicId = currentTopicId();
        const st = stateFor(topicId);
        st.syncOpen = !st.syncOpen;
        render(true);
      },
      toggleCheckDim({ dimId }) {
        const topicId = currentTopicId();
        const st = stateFor(topicId);
        st.expandedDimId = st.expandedDimId === dimId ? '' : (dimId || '');
        render(true);
      },
      async toggleStopStatus({ stopId, nextStatus, dayIndex, kind, name }) {
        const topicId = currentTopicId();
        const stops = stateFor(topicId)._board?.bundle?.stops || [];
        const stop = stops.find((s) => s.id === stopId);
        const tripId = stop?.tripId || visibleTripIdFor(topicId);
        if (!tripId) return;
        await postJson('stop', {
          topicId,
          tripId,
          id: stopId,
          dayIndex: Number(dayIndex),
          kind,
          name,
          status: nextStatus,
        });
      },
      async saveStopDetail({ stopId }) {
        const topicId = currentTopicId();
        const bundle = stateFor(topicId)._board?.bundle;
        const stop = (bundle?.stops || []).find((s) => s.id === stopId);
        if (!stop) return;
        const tripId = stop.tripId || visibleTripIdFor(topicId);
        if (!tripId) return;

        const name = (document.getElementById('tr-det-name')?.value || '').trim();
        if (!name) {
          if (typeof toast === 'function') toast('点位名称不能为空', null, 'warn');
          return;
        }
        const dayIndex = Math.max(1, Number(document.getElementById('tr-det-day')?.value || stop.dayIndex));
        const kind = document.getElementById('tr-det-kind')?.value || stop.kind;
        const status = document.getElementById('tr-det-status')?.value || stop.status;
        const startTime = (document.getElementById('tr-det-start')?.value || '').trim() || null;
        const endTime = (document.getElementById('tr-det-end')?.value || '').trim() || null;
        const costRaw = (document.getElementById('tr-det-cost')?.value || '').trim();
        const costEstimate = costRaw === '' ? null : Number(costRaw);
        if (costEstimate !== null && !Number.isFinite(costEstimate)) {
          if (typeof toast === 'function') toast('预算估算必须为数字', null, 'warn');
          return;
        }
        const bookingNote = (document.getElementById('tr-det-booking')?.value || '').trim() || null;
        const riskNote = (document.getElementById('tr-det-risk')?.value || '').trim() || null;
        const notes = (document.getElementById('tr-det-notes')?.value || '').trim() || null;

        await postJson('stop', {
          topicId,
          tripId,
          id: stop.id,
          dayIndex,
          kind,
          name,
          status,
          startTime,
          endTime,
          costEstimate,
          bookingNote,
          riskNote,
          notes,
        });
        if (typeof toast === 'function') toast(`已保存「${name}」的修改（成员同步可见）`);
      },
      async removeStop({ stopId }) {
        const topicId = currentTopicId();
        const stops = stateFor(topicId)._board?.bundle?.stops || [];
        const stop = stops.find((s) => s.id === stopId);
        const tripId = stop?.tripId || visibleTripIdFor(topicId);
        if (!tripId) return;
        await postJson('stop-remove', { topicId, tripId, stopId, recomputeAdjacent: true });
        if (stateFor(topicId).selectedStopId === stopId) stateFor(topicId).selectedStopId = '';
        if (typeof toast === 'function') toast('已删除点位并更新路段');
      },
      async addPrepItem() {
        await addPrepItemImpl();
      },
      async togglePrepItem({ itemId, done }) {
        const topicId = currentTopicId();
        const items = stateFor(topicId)._board?.bundle?.prepItems || [];
        const item = items.find((p) => p.id === itemId);
        const tripId = item?.tripId || visibleTripIdFor(topicId);
        if (!tripId || !itemId) return;
        const nextDone = done === true || done === 'true';
        await postJson('prep', { topicId, tripId, id: itemId, done: nextDone });
      },
      editPrepItem({ itemId }) {
        const topicId = currentTopicId();
        const items = stateFor(topicId)._board?.bundle?.prepItems || [];
        const item = items.find((p) => p.id === itemId);
        if (!item) return;
        const tripId = item.tripId || visibleTripIdFor(topicId);
        if (!tripId) return;
        ui.dialog({
          title: '编辑行前准备事项',
          ok: '保存',
          fields: [
            { id: 'tr-pe-cat', label: '分类', value: item.category || 'general', options: PREP_CATEGORY_OPTIONS },
            { id: 'tr-pe-text', label: '事项内容', req: true, value: item.text || '' },
            { id: 'tr-pe-note', label: '备注（可选）', value: item.note || '' },
          ],
          on: async () => {
            const text = (val('tr-pe-text') || '').trim();
            if (!text) throw new Error('事项内容不能为空');
            await postJson('prep', {
              topicId,
              tripId,
              id: item.id,
              category: val('tr-pe-cat') || 'general',
              text,
              note: (val('tr-pe-note') || '').trim() || null,
            });
            if (typeof toast === 'function') toast('已更新准备事项');
          },
        });
      },
      async deletePrepItem({ itemId }) {
        const topicId = currentTopicId();
        const items = stateFor(topicId)._board?.bundle?.prepItems || [];
        const item = items.find((p) => p.id === itemId);
        const tripId = item?.tripId || visibleTripIdFor(topicId);
        if (!tripId || !itemId) return;
        await postJson('prep-delete', { topicId, tripId, id: itemId });
      },
      async loadPrepTemplate() {
        const topicId = currentTopicId();
        const tripId = visibleTripIdFor(topicId);
        if (!tripId) return;
        for (const row of STARTER_PREP_ITEMS) {
          await postJson('prep', { topicId, tripId, category: row.category, text: row.text, done: false });
        }
        if (typeof toast === 'function') toast('已载入常用行前准备清单，可直接勾选或增删');
      },
      async mapMessage(msg, frameEl) {
        return handleMapMessage(msg, frameEl);
      },
    },
    changes: {
      async selectPlan(e) {
        const topicId = currentTopicId();
        const nextTripId = (e?.target?.value ?? e?.value ?? '').trim();
        if (!nextTripId) return;
        await postJson('trip-activate', { topicId, tripId: nextTripId });
        const st = stateFor(topicId);
        st.tripId = nextTripId;
        st.selectedStopId = '';
        st.dayFilter = 'all';
        st.syncMapProvider = '';
        st.boardRev = (st.boardRev || 0) + 1;
        render(true);
      },
    },
  };
}
