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
      if (typeof toast === 'function') toast(lastError, 'err');
      throw err;
    } finally {
      busy = false;
      if (typeof ui.invalidate === 'function') ui.invalidate();
      render(true);
    }
  }

  function buildTripDialog(existing) {
    const t = existing || {};
    const o = t.origin || {};
    return {
      title: existing ? '编辑行程元信息' : '初始化行程（需显式出发点与时区）',
      ok: '保存',
      fields: [
        { id: 'tr-title', label: '行程标题', req: true, value: t.title || HL.topic?.title || '' },
        {
          id: 'tr-region',
          label: '区域',
          type: 'select',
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
          type: 'select',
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
        { id: 'tr-origin-tz', label: '出发地 IANA 时区（如 Asia/Shanghai）', req: true, value: o.timezone || t.homeTimezone || 'Asia/Shanghai' },
        { id: 'tr-start', label: '出发日期（YYYY-MM-DD，可选）', value: t.startDate || '' },
        { id: 'tr-end', label: '返程日期（YYYY-MM-DD，可选）', value: t.endDate || '' },
        { id: 'tr-safety', label: '装备、法规与应急总注（可选）', value: t.gearAndSafetyNotes || '' },
      ],
      on: async () => {
        const topicId = currentTopicId();
        const title = (val('tr-title') || '').trim();
        const originName = (val('tr-origin-name') || '').trim();
        const originCity = (val('tr-origin-city') || '').trim();
        const originTz = (val('tr-origin-tz') || '').trim();
        if (!title || !originName || !originCity || !originTz) {
          throw new Error('请填写行程标题、出发点名称、出发城市和显式 IANA 时区');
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
          startDate: (val('tr-start') || '').trim() || null,
          endDate: (val('tr-end') || '').trim() || null,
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
            hasTrip: false,
            showEmptyIndex: false,
            error: lastError,
          };
        }

        if (!board.hasTrip) {
          return {
            load,
            pending,
            loading: false,
            hasTrip: false,
            showEmptyIndex: true,
            error: lastError,
            tripIndexProps: {
              topicId,
              trips: board.trips || [],
              mapConfig: board.mapConfig || {},
            },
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
          hasTrip: true,
          showEmptyIndex: false,
          busy: busy || !!pending,
          error: lastError,
          tab,
          dayFilter,
          dayOptions,
          isMapTab: tab === 'map',
          isTableTab: tab === 'table',
          isSwimlaneTab: tab === 'swimlane',
          isChecklistTab: tab === 'checklist',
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
        await postJson('sync-phone', { topicId });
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
