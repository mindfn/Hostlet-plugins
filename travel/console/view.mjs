export default function (ui) {
  const api = (path) => '/api/plugins/travel/' + path;
  const stateFor = (topicId) => (S.plug.travel ||= Object.create(null))[topicId] ||= Object.create(null);

  let busy = false;
  let lastError = '';

  function currentTopicId() {
    return HL.topic?.id || '';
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

  function buildTripDialog(existing) {
    const t = existing || {};
    const o = t.origin || {};
    const currentTz = o.timezone || t.homeTimezone || 'Asia/Shanghai';
    const tzOptions = IANA_TIMEZONE_OPTIONS.some((opt) => opt[0] === currentTz)
      ? IANA_TIMEZONE_OPTIONS
      : [[currentTz, `${currentTz}（当前行程）`], ...IANA_TIMEZONE_OPTIONS];

    return {
      title: existing ? '编辑行程元信息' : '初始化行程（需显式出发点与时区）',
      ok: '保存',
      fields: [
        { id: 'tr-title', label: '行程标题', req: true, value: t.title || HL.topic?.title || '' },
        {
          id: 'tr-region',
          label: '区域',
          value: t.region || 'cn',
          options: [
            ['cn', '国内（优先高德）'],
            ['intl', '海外（优先 Google Maps）'],
            ['mixed', '跨境混合'],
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
        { id: 'tr-origin-name', label: '出发点名称（如上海虹桥站 / 北京市区）', req: true, value: o.name || '' },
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
        const topicId = currentTopicId();
        const title = (val('tr-title') || '').trim();
        const originName = (val('tr-origin-name') || '').trim();
        const originCity = (val('tr-origin-city') || '').trim();
        const originTz = (val('tr-origin-tz') || '').trim();
        const startDate = (val('tr-start') || '').trim() || null;
        const endDate = (val('tr-end') || '').trim() || null;
        if (!title || !originName || !originCity || !originTz) {
          throw new Error('请填写行程标题、出发点名称、出发城市和显式 IANA 时区');
        }
        if (startDate && endDate && endDate < startDate) {
          throw new Error('返程日期不能早于出发日期');
        }
        await postJson('trip', {
          topicId,
          title,
          region: val('tr-region') || 'cn',
          primaryMode: val('tr-mode') || 'drive',
          homeTimezone: originTz,
          origin: {
            ...(o.coord ? { coord: o.coord } : {}),
            ...(o.poiId ? { poiId: o.poiId } : {}),
            ...(o.provider ? { provider: o.provider } : {}),
            name: originName,
            city: originCity,
            timezone: originTz,
          },
          startDate,
          endDate,
          gearAndSafetyNotes: (val('tr-safety') || '').trim() || null,
        });
        if (typeof toast === 'function') toast('行程元信息已保存');
      },
    };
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
            showCurrentEmpty: false,
            showCurrentTrip: false,
            showAllTrips: false,
            showCreateBtn: false,
            error: lastError,
          };
        }

        const scope = st.scope === 'all' ? 'all' : 'current';
        const trips = board.trips || [];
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
            showCurrentEmpty: scope === 'current',
            showCurrentTrip: false,
            showAllTrips: scope === 'all',
            showCreateBtn: scope === 'current',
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
                tripTitle: HL.topic?.title || '预览地图',
                region: 'cn',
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
        const tab = st.tab || 'map';
        const dayFilter = st.dayFilter || 'all';
        const kindFilter = st.kindFilter || 'all';
        const selectedStopId = st.selectedStopId || '';

        const dayOptions = [
          ['all', '全部天数'],
          ...(bundle.days || []).map((d) => [String(d.dayIndex), `Day ${d.dayIndex}${d.date ? ' · ' + d.date : ''}`]),
        ];

        const selectedStop = (bundle.stops || []).find((s) => s.id === selectedStopId) || null;

        return {
          load,
          pending,
          loading: false,
          ready: true,
          scope,
          hasTrip: true,
          showCurrentEmpty: false,
          showCurrentTrip: scope === 'current',
          showAllTrips: scope === 'all',
          showCreateBtn: false,
          busy: busy || !!pending,
          error: lastError,
          tab,
          dayFilter,
          dayOptions,
          isMapTab: tab === 'map',
          isTableTab: tab === 'table',
          isSwimlaneTab: tab === 'swimlane',
          isChecklistTab: tab === 'checklist',
          tripListProps,
          headerProps: {
            trip: bundle.trip,
            stats: bundle.stats,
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
          syncProps: {
            topicId,
            trip: bundle.trip,
            stats: bundle.stats,
            selectedStop,
            mapConfig: board.mapConfig,
          },
          tableProps: {
            topicId,
            bundle,
            dayFilter,
            kindFilter,
            selectedStopId,
          },
          swimlaneProps: {
            topicId,
            bundle,
            dayFilter,
            selectedStopId,
          },
          checklistProps: {
            bundle,
          },
        };
      },
    },
    actions: {
      openTripDialog() {
        const topicId = currentTopicId();
        const existing = stateFor(topicId)._board?.bundle?.trip || null;
        ui.dialog(buildTripDialog(existing));
      },
      async recompute() {
        const topicId = currentTopicId();
        const st = stateFor(topicId);
        const dayNum = st.dayFilter && st.dayFilter !== 'all' ? Number(st.dayFilter) : undefined;
        await postJson('recompute', {
          topicId,
          ...(dayNum ? { dayIndex: dayNum } : {}),
          refreshWeather: true,
        });
        if (typeof toast === 'function') toast('已重算路线并刷新天气');
      },
      async syncPhone() {
        const topicId = currentTopicId();
        const res = await postJson('sync-phone', { topicId });
        if (res?.discarded) {
          const st = stateFor(topicId);
          st.boardRev = (st.boardRev || 0) + 1;
          render(true);
          if (typeof toast === 'function') toast('同步期间行程已变更，本次同步结果已丢弃，请刷新后重试', null, 'warn');
          return;
        }
        if (typeof toast === 'function') toast('已刷新手机地图链接、二维码与主题交付件');
      },
      selectStop({ stopId, switchToMap }) {
        const topicId = currentTopicId();
        const st = stateFor(topicId);
        st.selectedStopId = stopId || '';
        if (switchToMap) st.tab = 'map';
        render(true);
      },
      setKindFilter({ kind }) {
        const topicId = currentTopicId();
        stateFor(topicId).kindFilter = kind || 'all';
        render(true);
      },
      async toggleStopStatus({ stopId, nextStatus, dayIndex, kind, name }) {
        const topicId = currentTopicId();
        await postJson('stop', {
          topicId,
          id: stopId,
          dayIndex: Number(dayIndex),
          kind,
          name,
          status: nextStatus,
        });
      },
      async removeStop({ stopId }) {
        const topicId = currentTopicId();
        await postJson('stop-remove', { topicId, stopId, recomputeAdjacent: true });
        if (typeof toast === 'function') toast('已删除点位并更新路段');
      },
      mapMessage(msg) {
        if (!msg || typeof msg !== 'object') return;
        const topicId = currentTopicId();
        const st = stateFor(topicId);
        if (msg.type === 'selectStop' && typeof msg.stopId === 'string') {
          st.selectedStopId = msg.stopId;
          render(true);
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
      },
    },
    changes: {
      filterDay(el) {
        const topicId = currentTopicId();
        stateFor(topicId).dayFilter = el?.value || 'all';
        render(true);
      },
    },
  };
}
