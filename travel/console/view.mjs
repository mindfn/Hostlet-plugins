export default function (ui) {
  const api = (path) => '/api/plugins/travel/' + path;
  const stateFor = (topicId) => (S.plug.travel ||= Object.create(null))[topicId] ||= Object.create(null);

  let busy = false;
  let lastError = '';
  let lastRenderedTopicId = '';
  // Keep Window references & iframe payload push cache outside S.plug.travel because PDL stateSnap JSON-serializes S!
  const cruiseFrameWins = new Map();
  const cruisePendingWins = new Map();
  const latestMapPayloadByTopic = new Map();
  const lastSentPayloadSigByWin = new WeakMap();

  function livePayloadSig(payload) {
    if (!payload || typeof payload !== 'object') return '';
    // Exclude preservedView so a live iframe's own viewportChange never echoes back to itself;
    // freshly mounted iframes still receive the full payload (including preservedView) on init via force: true.
    const { preservedView: _ignored, ...rest } = payload;
    try {
      return JSON.stringify(rest);
    } catch {
      return '';
    }
  }

  function syncIframeOwnPayloadPatch(topicId, frameEl, patch) {
    const cached = latestMapPayloadByTopic.get(topicId);
    if (!cached || !patch) return;
    const next = { ...cached, ...patch };
    latestMapPayloadByTopic.set(topicId, next);
    if (frameEl?.contentWindow) {
      const sig = livePayloadSig(next);
      if (sig) lastSentPayloadSigByWin.set(frameEl.contentWindow, sig);
    }
  }

  function pushMapPayloadToFrame(topicId, frameEl, { force = false } = {}) {
    if (!topicId || !frameEl?.contentWindow) return false;
    const payload = latestMapPayloadByTopic.get(topicId);
    if (!payload) return false;
    const win = frameEl.contentWindow;
    const sig = livePayloadSig(payload);
    if (!force && sig && lastSentPayloadSigByWin.get(win) === sig) return false;
    try {
      win.postMessage(payload, window.location.origin);
      if (sig) lastSentPayloadSigByWin.set(win, sig);
      return true;
    } catch {
      return false;
    }
  }

  function scheduleSyncMapPayload(topicId, payload) {
    if (!topicId || !payload) return;
    latestMapPayloadByTopic.set(topicId, payload);
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
    const run = () => {
      if (ui?.signal?.aborted) return;
      if (currentTopicId() !== topicId) return;
      const frameEl = getActiveMapFrame();
      if (frameEl) pushMapPayloadToFrame(topicId, frameEl, { force: false });
    };
    if (typeof queueMicrotask === 'function') queueMicrotask(run);
    else setTimeout(run, 0);
  }

  function currentTopicId() {
    return typeof HL !== 'undefined' && HL ? (HL.topic?.id || '') : '';
  }

  function getActiveMapFrame() {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return null;
    return (
      Array.from(document.querySelectorAll('iframe[src*="/travel-ui/map.html"]')).find(
        (f) => f.contentWindow && !f.closest('[inert]'),
      ) || null
    );
  }

  function clearCruiseState(topicId, { notifyFrame = false } = {}) {
    if (!topicId) return false;
    const st = stateFor(topicId);
    const ownerWin = cruiseFrameWins.get(topicId) || null;
    const pendingWin = cruisePendingWins.get(topicId) || null;
    const had = Boolean(st.cruiseActive || pendingWin);
    if (notifyFrame && had) {
      const targetWin =
        (ownerWin && !ownerWin.closed ? ownerWin : null) ||
        (pendingWin && !pendingWin.closed ? pendingWin : null) ||
        getActiveMapFrame()?.contentWindow ||
        null;
      try {
        targetWin?.postMessage({ type: 'travel-cruise-stop' }, window.location.origin);
      } catch {}
    }
    st.cruiseActive = false;
    cruiseFrameWins.delete(topicId);
    cruisePendingWins.delete(topicId);
    return had;
  }

  function syncCruiseStateForActiveFrame(topicId, st, isMapTabVisible) {
    if (!topicId || !st) return;
    if (!isMapTabVisible) {
      clearCruiseState(topicId, { notifyFrame: true });
      return;
    }
    const owner = cruiseFrameWins.get(topicId) || cruisePendingWins.get(topicId) || null;
    if (!st.cruiseActive && !owner) return;
    const hasDom = typeof document !== 'undefined' && typeof document.querySelectorAll === 'function';
    if (owner && owner.closed) {
      clearCruiseState(topicId);
      return;
    }
    if (hasDom) {
      const activeFrame = getActiveMapFrame();
      if (!activeFrame || !activeFrame.contentWindow || (owner && activeFrame.contentWindow !== owner)) {
        clearCruiseState(topicId);
      }
    }
  }

  function stopRouteCruise(topicId = currentTopicId()) {
    if (!topicId) return;
    const activeFrame = getActiveMapFrame();
    const owner = cruiseFrameWins.get(topicId) || cruisePendingWins.get(topicId) || null;
    const targetWin =
      activeFrame?.contentWindow && (!owner || activeFrame.contentWindow === owner)
        ? activeFrame.contentWindow
        : owner && !owner.closed
          ? owner
          : null;
    cruisePendingWins.delete(topicId);
    if (targetWin && typeof targetWin.postMessage === 'function') {
      try {
        targetWin.postMessage({ type: 'travel-cruise-stop' }, window.location.origin);
        return;
      } catch {}
    }
    if (clearCruiseState(topicId)) render(true);
  }

  function visibleTripIdFor(topicId) {
    const st = stateFor(topicId);
    if (st._board) {
      if (!st._board.hasTrip) return '';
      return st._board.bundle?.trip?.id || st._board.activeTripId || '';
    }
    return st.tripId || '';
  }

  function parseAxisMap(el) {
    const raw = el?.getAttribute?.('data-axis-map');
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || !Number.isFinite(parsed.trackPx) || parsed.trackPx <= 0 || !Array.isArray(parsed.segments) || !parsed.segments.length) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  function effectiveDomTrackPx(el, map) {
    const rulerW = el?.querySelector?.('.tr-tl-ruler')?.clientWidth;
    if (Number.isFinite(rulerW) && rulerW > 0) return rulerW;
    return Math.max(1, map.trackPx - (Number(map.rulerMarginRight) || 0));
  }

  function pxToAxisMinute(scrollPx, map, domTrackPx) {
    if (!map || !Number.isFinite(scrollPx) || !Number.isFinite(domTrackPx) || domTrackPx <= 0) return null;
    const axisPx = Math.max(0, Math.min(map.trackPx, (scrollPx / domTrackPx) * map.trackPx));
    for (const seg of map.segments) {
      const [startHr, endHr, xStart, widthPx] = seg;
      if (axisPx <= xStart + widthPx + 1e-6) {
        const frac = widthPx > 0 ? Math.max(0, Math.min(1, (axisPx - xStart) / widthPx)) : 0;
        return startHr * 60 + frac * (endHr - startHr) * 60;
      }
    }
    return 1440;
  }

  function axisMinuteToPxExact(minute, map, domTrackPx) {
    if (!map || !Number.isFinite(minute) || !Number.isFinite(domTrackPx) || domTrackPx <= 0) return null;
    const clamped = Math.max(0, Math.min(1440, minute));
    for (const seg of map.segments) {
      const [startHr, endHr, xStart, widthPx] = seg;
      const sMin = startHr * 60;
      const eMin = endHr * 60;
      if (clamped <= eMin + 1e-6) {
        const span = Math.max(1, eMin - sMin);
        const axisPx = xStart + ((clamped - sMin) / span) * widthPx;
        return Math.max(0, (axisPx / map.trackPx) * domTrackPx);
      }
    }
    return Math.max(0, domTrackPx);
  }

  function axisMinuteToPx(minute, map, domTrackPx) {
    const exact = axisMinuteToPxExact(minute, map, domTrackPx);
    return exact == null ? null : Math.max(0, Math.round(exact));
  }

  const TIMELINE_ZOOM_MIN = 50;
  const TIMELINE_ZOOM_MAX = 260;
  const TIMELINE_ZOOM_LEVELS = [50, 60, 100, 150, 240, 260];

  function clampTimelineHourPx(val) {
    const n = Math.round(Number(val));
    if (!Number.isFinite(n) || n <= 0) return 100;
    return Math.max(TIMELINE_ZOOM_MIN, Math.min(TIMELINE_ZOOM_MAX, n));
  }

  function snapshotTimelineScrollBeforeChange(st, anchorOffsetPx = 0) {
    if (typeof document === 'undefined') return;
    const el = document.querySelector?.('.tr-tl-main');
    if (!el) return;
    const offsetPx = Number.isFinite(anchorOffsetPx) ? Math.max(0, anchorOffsetPx) : 0;
    const meta = el._trScrollMeta;
    if (meta && el.getAttribute('data-tr-applied-key') === meta.key) {
      const liveAxisMapRaw = el.getAttribute?.('data-axis-map') || '';
      const liveMap = parseAxisMap(el) || meta.axisMap;
      const liveDomTrackPx = liveMap ? effectiveDomTrackPx(el, liveMap) : meta.domTrackPx;
      const prevOffset = Number.isFinite(st._tlSavedScroll?.anchorOffsetPx) ? st._tlSavedScroll.anchorOffsetPx : 0;
      const expectedLeft =
        liveMap && Number.isFinite(st._tlSavedScroll?.anchorMin)
          ? Math.max(0, Math.round(axisMinuteToPxExact(st._tlSavedScroll.anchorMin, liveMap, liveDomTrackPx) - offsetPx))
          : null;
      const canReuseAnchor =
        Boolean(liveMap) &&
        st._tlSavedScroll &&
        st._tlSavedScroll.key === meta.key &&
        st._tlSavedScroll.axisMapSig === liveAxisMapRaw &&
        Math.abs((st._tlSavedScroll.left ?? -999) - el.scrollLeft) <= 0.5 &&
        Math.abs(prevOffset - offsetPx) <= 0.5 &&
        expectedLeft != null &&
        Math.abs(expectedLeft - el.scrollLeft) <= 1;
      const anchorMin = canReuseAnchor
        ? st._tlSavedScroll.anchorMin
        : liveMap
          ? pxToAxisMinute(el.scrollLeft + offsetPx, liveMap, liveDomTrackPx)
          : null;
      st._tlSavedScroll = {
        key: meta.key,
        hourPx: meta.hourPx,
        tripId: meta.tripId,
        viewportKey: meta.viewportKey,
        collapseMode: meta.collapseMode,
        left: el.scrollLeft,
        axisMapSig: liveAxisMapRaw,
        anchorMin,
        anchorOffsetPx: canReuseAnchor ? prevOffset : offsetPx,
      };
    }
    el._trScrollMeta = null;
  }

  function haversineKm(a, b) {
    if (!a || !b || !Number.isFinite(a.lat) || !Number.isFinite(a.lng) || !Number.isFinite(b.lat) || !Number.isFinite(b.lng)) return 0;
    const R = 6371;
    const dLat = ((b.lat - a.lat) * Math.PI) / 180;
    const dLng = ((b.lng - a.lng) * Math.PI) / 180;
    const la1 = (a.lat * Math.PI) / 180;
    const la2 = (b.lat * Math.PI) / 180;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  function stopWgsPoint(s) {
    if (!s) return null;
    if (s.wgs84 && Number.isFinite(s.wgs84.lat) && Number.isFinite(s.wgs84.lng)) return s.wgs84;
    if (s.coord && Number.isFinite(s.coord.lat) && Number.isFinite(s.coord.lng)) return s.coord;
    return null;
  }

  function detectLongHaul(orderedStops, legs) {
    const LONG_HAUL_KM = 350;
    const stopById = new Map(orderedStops.map((s) => [s.id, s]));
    const legByPair = new Map();
    for (const l of legs || []) legByPair.set(`${l.fromStopId}->${l.toStopId}`, l);
    const isLongHaulPair = (a, b) => {
      if (!a || !b) return false;
      const leg = legByPair.get(`${a.id}->${b.id}`);
      const distKm = leg && Number.isFinite(leg.distanceMeters) && leg.distanceMeters > 0
        ? leg.distanceMeters / 1000
        : haversineKm(stopWgsPoint(a), stopWgsPoint(b));
      if (leg?.mode === 'flight') return true;
      if (leg?.mode === 'transit' && distKm >= LONG_HAUL_KM) return true;
      if ((a.kind === 'origin' || b.kind === 'return') && distKm >= LONG_HAUL_KM) return true;
      return false;
    };

    const excludedStopIds = new Set();
    const longHaulLegIds = new Set();
    for (const l of legs || []) {
      const a = stopById.get(l.fromStopId);
      const b = stopById.get(l.toStopId);
      if (isLongHaulPair(a, b)) longHaulLegIds.add(l.id);
    }

    if (orderedStops.length >= 3) {
      const first = orderedStops[0];
      const second = orderedStops[1];
      if (first.kind === 'origin' && isLongHaulPair(first, second)) {
        excludedStopIds.add(first.id);
      }
      const last = orderedStops[orderedStops.length - 1];
      const prev = orderedStops[orderedStops.length - 2];
      if (last.kind === 'return' && last.id !== first.id && isLongHaulPair(prev, last)) {
        if (orderedStops.length - excludedStopIds.size - 1 >= 2) {
          excludedStopIds.add(last.id);
        }
      }
    }
    return {
      hasLongHaul: excludedStopIds.size > 0 || longHaulLegIds.size > 0,
      excludedStopIds,
      longHaulLegIds,
    };
  }

  function getTempSkippedSet(st, tripId) {
    if (!tripId || !st.tempSkippedByTrip || !Array.isArray(st.tempSkippedByTrip[tripId])) return new Set();
    return new Set(st.tempSkippedByTrip[tripId]);
  }

  function buildEffectiveRoute(orderedStops, legs, tempSkippedSet) {
    const skipped = tempSkippedSet && tempSkippedSet.size > 0 ? tempSkippedSet : null;
    const indexById = new Map();
    orderedStops.forEach((s, i) => indexById.set(s.id, i));
    const legByPair = new Map();
    for (const l of legs || []) {
      const key = `${l.fromStopId}->${l.toStopId}`;
      if (!legByPair.has(key)) legByPair.set(key, l);
    }

    const activeStops = skipped ? orderedStops.filter((s) => !skipped.has(s.id)) : orderedStops;
    const outLegs = [];
    const usedLegIds = new Set();
    const bypassByFromId = {};
    for (let i = 0; i < activeStops.length - 1; i++) {
      const a = activeStops[i];
      const c = activeStops[i + 1];
      const idxA = indexById.get(a.id);
      const idxC = indexById.get(c.id);
      if (idxC === idxA + 1) {
        const existing = legByPair.get(`${a.id}->${c.id}`);
        if (existing) {
          outLegs.push(existing);
          usedLegIds.add(existing.id);
        }
      } else {
        // One or more stops between A and C were temporarily skipped:
        // drop stale A->B & B->C legs completely and draw an explicit unrouted dashed bypass A -> C.
        const aWgs = a.wgs84 || (a.coord ? a.coord : null);
        const cWgs = c.wgs84 || (c.coord ? c.coord : null);
        const aGcj = a.gcj02 || null;
        const cGcj = c.gcj02 || null;
        const bypassLeg = {
          id: `temp-bypass:${a.id}->${c.id}`,
          dayIndex: c.dayIndex,
          fromStopId: a.id,
          toStopId: c.id,
          mode: 'bypass',
          isTempBypass: true,
          distanceMeters: null,
          durationSeconds: null,
          wgs84: aWgs && cWgs ? [[aWgs.lat, aWgs.lng], [cWgs.lat, cWgs.lng]] : [],
          gcj02: aGcj && cGcj ? [[aGcj.lat, aGcj.lng], [cGcj.lat, cGcj.lng]] : [],
        };
        outLegs.push(bypassLeg);
        bypassByFromId[a.id] = { fromId: a.id, fromName: a.name, toId: c.id, toName: c.name };
      }
    }
    if (!skipped) {
      const leftovers = (legs || []).filter((l) => !usedLegIds.has(l.id));
      if (leftovers.length) {
        leftovers.sort(
          (a, b) =>
            (indexById.get(a.fromStopId) ?? 9999) - (indexById.get(b.fromStopId) ?? 9999) ||
            (indexById.get(a.toStopId) ?? 9999) - (indexById.get(b.toStopId) ?? 9999),
        );
        outLegs.push(...leftovers);
      }
    }
    return { activeStops, legs: outLegs, bypassByFromId };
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

  function formatIsoDateLocal(ts) {
    const d = new Date(Number(ts));
    if (Number.isNaN(d.getTime())) return '';
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function parseIsoDateNoon(iso) {
    if (typeof iso !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
    const [y, m, d] = iso.split('-').map(Number);
    return new Date(y, m - 1, d, 12, 0, 0, 0);
  }

  function sortDaysCanonical(days) {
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
  }

  function buildRangeCalendarProps(bundle, st) {
    const days = bundle?.days || [];
    const stops = bundle?.stops || [];
    const datedDays = days.filter((d) => typeof d.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d.date));
    const hasDates = datedDays.length > 0;
    const stopsByDay = new Map();
    for (const s of stops) {
      if (s.status === 'skipped') continue;
      stopsByDay.set(s.dayIndex, (stopsByDay.get(s.dayIndex) || 0) + 1);
    }

    const firstDateStr =
      st.rangeStart ||
      datedDays
        .map((d) => d.date)
        .sort()[0] ||
      bundle?.trip?.startDate ||
      '';
    const anchorDate = st.rangeAnchor
      ? new Date(st.rangeAnchor)
      : parseIsoDateNoon(firstDateStr) || new Date();
    const anchorTs = new Date(anchorDate.getFullYear(), anchorDate.getMonth(), 1, 12, 0, 0, 0).getTime();

    const marks = [];
    for (const d of datedDays) {
      const dt = parseIsoDateNoon(d.date);
      if (!dt) continue;
      const count = stopsByDay.get(d.dayIndex) || 1;
      for (let i = 0; i < Math.min(count, 99); i++) {
        marks.push({ at: dt.getTime() });
      }
    }

    const highlights = [];
    if (st.rangeStart && st.rangeEnd) {
      const startDt = parseIsoDateNoon(st.rangeStart);
      const endDt = parseIsoDateNoon(st.rangeEnd);
      if (startDt && endDt) {
        const cur = new Date(startDt.getTime());
        while (cur.getTime() <= endDt.getTime() && highlights.length < 90) {
          const isStart = cur.getTime() === startDt.getTime();
          const isEnd = cur.getTime() === endDt.getTime();
          const span = isStart && isEnd ? 'single' : isStart ? 'start' : isEnd ? 'end' : 'mid';
          highlights.push({ at: cur.getTime(), span });
          cur.setDate(cur.getDate() + 1);
        }
      }
    }

    const valueDate = parseIsoDateNoon(st.rangeEnd || st.rangeStart) || new Date(0);
    const monthTitle = `${anchorDate.getFullYear()}年${anchorDate.getMonth() + 1}月`;
    const rangeLabel =
      st.rangeStart && st.rangeEnd
        ? st.rangeStart === st.rangeEnd
          ? st.rangeStart.slice(5)
          : `${st.rangeStart.slice(5)} ~ ${st.rangeEnd.slice(5)}`
        : st.dayFilter && st.dayFilter !== 'all'
          ? `Day ${st.dayFilter}`
          : '全部日期';

    const dayFallbackOptions = [
      ['all', '全部'],
      ...sortDaysCanonical(days)
        .map((d) => [String(d.dayIndex), d.date ? `${d.date.slice(5)}` : d.dayIndex >= 1 ? `Day ${d.dayIndex}` : '筹备']),
    ];

    return {
      hasDates,
      open: !!st.rangeOpen,
      rangeStart: st.rangeStart || '',
      rangeEnd: st.rangeEnd || '',
      pickingEnd: st.rangeStep === 1 && !!st.rangeStart,
      rangeLabel,
      monthTitle,
      dayFilter: st.dayFilter || 'all',
      dayFallbackOptions,
      calendar: {
        anchor: anchorTs,
        value: valueDate.getTime(),
        today: Date.now(),
        mode: 'month',
        marks,
        highlights,
        act: 'plugin:travel/pickRangeDate',
        args: {},
      },
    };
  }

  function filterDaysByRange(days, st) {
    if (st.rangeStart && st.rangeEnd) {
      return days.filter((d) => typeof d.date === 'string' && d.date >= st.rangeStart && d.date <= st.rangeEnd);
    }
    if (st.dayFilter && st.dayFilter !== 'all') {
      return days.filter((d) => String(d.dayIndex) === String(st.dayFilter));
    }
    return days;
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
    ['sight', '游玩 / 景点'],
    ['prep', '筹备 / 抢票 / 提醒'],
    ['transit_hub', '交通 / 车次 / 航班'],
    ['food', '餐饮'],
    ['lodging', '住宿'],
    ['supply', '补给 / 休整'],
    ['waypoint', '途经 / 集合点'],
    ['origin', '出发点'],
    ['return', '返程点'],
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
      title: createNew ? '新建候选方案' : existing ? '编辑当前方案' : '新建行程方案',
      ok: '保存',
      fields: [
        { id: 'tr-title', label: '方案标题', req: true, value: createNew ? '' : (t.title || HL.topic?.title || '') },
        {
          id: 'tr-region',
          label: '区域',
          value: t.region || 'cn',
          options: [
            ['cn', '国内（高德地图）'],
            ['intl', '海外（Google Maps）'],
            ['mixed', '跨境混合'],
          ],
        },
        {
          id: 'tr-provider',
          label: '同步地图',
          value: defaultProvider === 'google' ? 'google' : 'amap',
          options: [
            ['amap', '高德地图'],
            ['google', 'Google Maps'],
          ],
        },
        {
          id: 'tr-mode',
          label: '默认出行方式',
          value: t.primaryMode || 'drive',
          options: [
            ['motorcycle', '摩旅骑行'],
            ['drive', '汽车自驾'],
            ['transit', '高铁 / 公交'],
            ['flight', '航班为主'],
            ['walk', '步行探索'],
          ],
        },
        { id: 'tr-origin-name', label: '出发点（如深圳北站 / 北京市区）', req: true, value: o.name || '' },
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
        { id: 'tr-safety', label: '备注（可选）', value: t.gearAndSafetyNotes || '' },
      ],
      on: async () => {
        const title = (val('tr-title') || '').trim();
        const originName = (val('tr-origin-name') || '').trim();
        const originCity = (val('tr-origin-city') || '').trim();
        const originTz = (val('tr-origin-tz') || '').trim();
        const startDate = (val('tr-start') || '').trim() || null;
        const endDate = (val('tr-end') || '').trim() || null;
        if (!title || !originName || !originCity || !originTz) {
          throw new Error('请填写方案标题、出发点、出发城市和显式 IANA 时区');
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
        if (isCreate) st.savedMapView = null;
        st.scope = 'current';
        st.boardRev = (st.boardRev || 0) + 1;
        render(true);
        if (typeof toast === 'function') toast(isCreate ? '已新建方案' : '方案已保存');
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
    const maxDay = Math.max(days.filter((d) => d.dayIndex >= 1).length, defaultDay, 1);
    const dayOptions = [];
    for (let d = 1; d <= maxDay + 1; d++) {
      const found = days.find((x) => x.dayIndex === d);
      dayOptions.push([String(d), `Day ${d}${found?.date ? ' · ' + found.date : ''}`]);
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
            label: '区域',
            value: looksIntl ? 'intl' : 'cn',
            options: [
              ['cn', '国内（高德地图）'],
              ['intl', '海外（Google Maps）'],
              ['mixed', '跨境混合'],
            ],
          },
          {
            id: 'tr-init-provider',
            label: '同步地图',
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
        : opts.title || (opts.asDraft ? '添加到地图候选预标记' : poi ? '将搜索地点加入行程' : coord ? '在地图所选位置标记点位' : '添加点位'),
      ok: hasExistingTrip ? (opts.asDraft ? '添加预标记' : '加入') : '建方案并加入',
      fields: [
        ...initFields,
        ...(coord
          ? [
              {
                id: 'tr-st-target',
                label: '落图方式',
                value: opts.asDraft ? 'draft' : 'formal',
                options: [
                  ['formal', '加入正式行程'],
                  ['draft', '候选预标记（先落图讨论，不进正式日程/导出）'],
                ],
              },
            ]
          : []),
        { id: 'tr-st-name', label: '目标点位名称', req: true, value: poi?.name || opts.name || '' },
        { id: 'tr-st-day', label: '归属 / 建议第几天', value: String(defaultDay), options: dayOptions },
        { id: 'tr-st-kind', label: '分类', value: opts.kind || 'sight', options: STOP_KIND_OPTIONS },
        { id: 'tr-st-tz', label: '点位时区（IANA）', req: true, value: defaultStopTz, options: stopTzOptions },
        { id: 'tr-st-start', label: '开始时间（可选，仅正式点位）', type: 'time', value: '' },
        { id: 'tr-st-end', label: '结束时间（可选，仅正式点位）', type: 'time', value: '' },
        { id: 'tr-st-city', label: '城市（可选）', value: poi?.city || '' },
        { id: 'tr-st-note', label: '说明 / 备注（可选）', value: [poi?.address, coordLabel ? `坐标 ${coordLabel}` : ''].filter(Boolean).join(' · ') },
      ],
      on: async () => {
        const targetMode = coord ? (val('tr-st-target') || (opts.asDraft ? 'draft' : 'formal')) : 'formal';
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

        const poiPayload = poi
          ? {
              provider: poi.provider || 'amap',
              ...(poi.poiId ? { poiId: poi.poiId } : {}),
              ...(poi.address ? { address: poi.address } : {}),
              ...(poi.openingHours ? { openingHours: poi.openingHours } : {}),
              ...(poi.phone ? { phone: poi.phone } : {}),
              ...(poi.url ? { url: poi.url } : {}),
            }
          : undefined;

        if (targetMode === 'draft' && coord) {
          const res = await postJson('draft-marker', {
            topicId: targetTopicId,
            tripId: targetTripId,
            name,
            kind,
            city,
            timezone: stopTz,
            coord,
            suggestedDay: dayIndex,
            note: notes,
            ...(poiPayload ? { poi: poiPayload } : {}),
          });
          st.showMapDrafts = true;
          if (res?.marker?.id) {
            st.selectedDraftMarkerId = res.marker.id;
            st.selectedDraftRouteId = '';
            st.selectedStopId = '';
          }
          st.boardRev = (st.boardRev || 0) + 1;
          if (opts.frameEl?.contentWindow) {
            opts.frameEl.contentWindow.postMessage({ type: 'travel-clear-draft' }, window.location.origin);
          }
          render(true);
          if (typeof toast === 'function') toast(`已添加候选预标记「${name}」`);
          return;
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
          ...(poiPayload ? { poi: poiPayload } : {}),
          recomputeAdjacent: !!coord,
        });
        if (res?.stop?.id) st.selectedStopId = res.stop.id;
        st.boardRev = (st.boardRev || 0) + 1;
        if (opts.frameEl?.contentWindow) {
          opts.frameEl.contentWindow.postMessage({ type: 'travel-clear-draft' }, window.location.origin);
        }
        render(true);
        if (typeof toast === 'function') toast(`已加入「${name}」`);
      },
    };
  }

  function buildPromoteDraftMarkerDialog(marker) {
    const targetTopicId = currentTopicId();
    const st = stateFor(targetTopicId);
    const bundle = st._board?.hasTrip ? st._board.bundle : null;
    const pinnedTripId = marker?.tripId || visibleTripIdFor(targetTopicId);
    if (!marker || !pinnedTripId) return null;
    const days = bundle?.days || [];
    const defaultDay = marker.suggestedDay || (st.dayFilter && st.dayFilter !== 'all' ? Number(st.dayFilter) : 1);
    const maxDay = Math.max(days.filter((d) => d.dayIndex >= 1).length, defaultDay, 1);
    const dayOptions = [];
    for (let d = 1; d <= maxDay + 1; d++) {
      const found = days.find((x) => x.dayIndex === d);
      dayOptions.push([String(d), `Day ${d}${found?.date ? ' · ' + found.date : ''}`]);
    }
    return {
      title: `纳入正式行程 · ${marker.name}`,
      ok: '纳入行程',
      fields: [
        { id: 'tr-pm-day', label: '纳入第几天', value: String(defaultDay), options: dayOptions },
        { id: 'tr-pm-start', label: '开始时间（可选）', type: 'time', value: '' },
        { id: 'tr-pm-end', label: '结束时间（可选）', type: 'time', value: '' },
        { id: 'tr-pm-note', label: '备注（可选）', value: marker.note || '' },
      ],
      on: async () => {
        const dayIndex = Math.max(1, Number(val('tr-pm-day') || defaultDay));
        const startTime = (val('tr-pm-start') || '').trim() || null;
        const endTime = (val('tr-pm-end') || '').trim() || null;
        const notes = (val('tr-pm-note') || '').trim() || null;
        const res = await postJson('draft-marker-promote', {
          topicId: targetTopicId,
          tripId: pinnedTripId,
          markerId: marker.id,
          dayIndex,
          startTime,
          endTime,
          notes,
          recomputeAdjacent: true,
        });
        st.selectedDraftMarkerId = '';
        if (res?.stop?.id) {
          st.selectedStopId = res.stop.id;
          st.expandedRouteStopId = res.stop.id;
        }
        st.boardRev = (st.boardRev || 0) + 1;
        render(true);
        if (typeof toast === 'function') toast(`已将「${marker.name}」纳入 Day ${dayIndex}`);
      },
    };
  }

  function buildPromoteDraftRouteDialog(route) {
    const targetTopicId = currentTopicId();
    const st = stateFor(targetTopicId);
    const bundle = st._board?.hasTrip ? st._board.bundle : null;
    const pinnedTripId = route?.tripId || visibleTripIdFor(targetTopicId);
    if (!route || !pinnedTripId) return null;
    const days = bundle?.days || [];
    const defaultDay = route.suggestedDay || (st.dayFilter && st.dayFilter !== 'all' ? Number(st.dayFilter) : 1);
    const maxDay = Math.max(days.filter((d) => d.dayIndex >= 1).length, defaultDay, 1);
    const dayOptions = [];
    for (let d = 1; d <= maxDay + 1; d++) {
      const found = days.find((x) => x.dayIndex === d);
      dayOptions.push([String(d), `Day ${d}${found?.date ? ' · ' + found.date : ''}`]);
    }
    const chain = (route.waypoints || []).map((w) => w.name).join(' → ');
    return {
      title: `纳入候选路线 · ${route.name}`,
      ok: '纳入正式行程',
      fields: [
        {
          kv: [
            ['路线途经', chain || '—'],
            ['说明', '自动跳过当日已有重合点位，追加新点位并重算路线'],
          ],
        },
        { id: 'tr-pr-day', label: '纳入第几天', value: String(defaultDay), options: dayOptions },
      ],
      on: async () => {
        const dayIndex = Math.max(1, Number(val('tr-pr-day') || defaultDay));
        const res = await postJson('draft-route-promote', {
          topicId: targetTopicId,
          tripId: pinnedTripId,
          routeId: route.id,
          dayIndex,
          recomputeAdjacent: true,
          removeLinkedMarkers: true,
        });
        st.selectedDraftRouteId = '';
        st.selectedDraftMarkerId = '';
        st.boardRev = (st.boardRev || 0) + 1;
        render(true);
        const count = res?.addedStops?.length || 0;
        if (typeof toast === 'function') toast(`已将候选路线纳入 Day ${dayIndex}（新增 ${count} 站）`);
      },
    };
  }

  function buildActivityDialog(opts = {}) {
    const targetTopicId = currentTopicId();
    const pinnedTripId = visibleTripIdFor(targetTopicId);
    const st = stateFor(targetTopicId);
    const bundle = st._board?.hasTrip ? st._board.bundle : null;
    if (!pinnedTripId || !bundle) return null;
    const days = bundle.days || [];
    const hasPinnedDay = opts.dayIndex !== undefined && opts.dayIndex !== '' && opts.dayIndex !== null && Number.isFinite(Number(opts.dayIndex));
    const pinnedDayIndex = hasPinnedDay ? Number(opts.dayIndex) : null;
    const pinnedDay = pinnedDayIndex != null ? days.find((d) => d.dayIndex === pinnedDayIndex) : null;
    const defaultDate =
      opts.date ||
      (pinnedDayIndex != null
        ? pinnedDay?.date || ''
        : st.rangeStart || days.find((d) => d.dayIndex >= 1 && d.date)?.date || bundle.trip?.startDate || '');
    const defaultTz = bundle.trip?.homeTimezone || 'Asia/Shanghai';
    const dlgTitle =
      pinnedDayIndex != null
        ? defaultDate
          ? `在 ${defaultDate} 添加活动`
          : `在 Day ${pinnedDayIndex} 添加活动`
        : '添加日程活动';

    return {
      title: dlgTitle,
      ok: '保存',
      fields: [
        { id: 'tr-act-name', label: '活动标题（如 爬山 / 抢票 / 买装备 / 住宿）', req: true, value: '' },
        { id: 'tr-act-short-label', label: '短标签（可选，窄色块显示，如 住宿 / 爬山 / 参观 / 饮食）', value: '' },
        {
          id: 'tr-act-date',
          label: pinnedDayIndex != null && !defaultDate ? `日期（可选；留空保存在 Day ${pinnedDayIndex}）` : '日期（支持行前筹备日，如出发前买票）',
          type: 'date',
          value: defaultDate,
        },
        { id: 'tr-act-start', label: '开始时间', type: 'time', value: opts.startTime || '09:00' },
        { id: 'tr-act-end', label: '结束时间（与开始相同表示时间节点）', type: 'time', value: opts.endTime || '10:30' },
        { id: 'tr-act-kind', label: '类型', value: opts.kind || 'sight', options: STOP_KIND_OPTIONS },
        { id: 'tr-act-notes', label: '安排要点 / 说明（可选，支持多行）', value: '' },
        { id: 'tr-act-ref-title', label: '参考链接名称（可选）', value: '' },
        { id: 'tr-act-ref-url', label: '参考链接 URL（可选，https://...）', value: '' },
      ],
      on: async () => {
        const name = (val('tr-act-name') || '').trim();
        const shortLabel = (val('tr-act-short-label') || '').trim() || null;
        const date = (val('tr-act-date') || '').trim() || null;
        const startTime = (val('tr-act-start') || '').trim() || null;
        const endTime = (val('tr-act-end') || '').trim() || null;
        const kind = val('tr-act-kind') || 'sight';
        const notes = (val('tr-act-notes') || '').trim() || null;
        const refUrl = (val('tr-act-ref-url') || '').trim();
        const refTitle = (val('tr-act-ref-title') || '').trim();
        if (!name) throw new Error('请填写活动标题');
        const references = refUrl ? [{ title: refTitle || refUrl, url: refUrl }] : undefined;
        const targetDayPayload = date
          ? { date }
          : { dayIndex: pinnedDayIndex != null ? pinnedDayIndex : 1 };
        const res = await postJson('stop', {
          topicId: targetTopicId,
          tripId: pinnedTripId,
          ...targetDayPayload,
          kind,
          name,
          shortLabel,
          timezone: defaultTz,
          startTime,
          endTime,
          notes,
          ...(references ? { references } : {}),
        });
        if (res?.stop?.id) st.scheduleStopId = res.stop.id;
        st.boardRev = (st.boardRev || 0) + 1;
        render(true);
        if (typeof toast === 'function') toast(`已添加「${name}」`);
      },
    };
  }

  async function addPrepItemImpl() {
    const topicId = currentTopicId();
    const tripId = visibleTripIdFor(topicId);
    if (!tripId) return;
    const textEl = document.getElementById('tr-prep-text');
    const text = (textEl?.value || '').trim();
    if (!text) return;
    await postJson('prep', { topicId, tripId, category: 'general', text, done: false });
    if (textEl) textEl.value = '';
  }

  function currentViewportKeyFor(st) {
    if (st.rangeStart && st.rangeEnd) return `${st.rangeStart}~${st.rangeEnd}`;
    if (st.dayFilter && st.dayFilter !== 'all') return `day:${st.dayFilter}`;
    return 'all';
  }

  function saveMapView(st, tripId, viewportKey, rawView) {
    if (!rawView || typeof rawView !== 'object') return;
    const lat = Number(rawView.center?.lat);
    const lng = Number(rawView.center?.lng);
    const zoom = Number(rawView.zoom);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || !Number.isFinite(zoom)) return;
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180 || zoom < 1 || zoom > 22) return;
    st.savedMapView = {
      tripId: typeof tripId === 'string' ? tripId : (st.tripId || ''),
      viewportKey: typeof viewportKey === 'string' && viewportKey ? viewportKey : currentViewportKeyFor(st),
      center: { lat, lng },
      zoom,
    };
  }

  function syncRouteSelectionDom(stopId) {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
    document.querySelectorAll('.tr-route-item').forEach((el) => {
      const btn = el.querySelector('.tr-route-row[data-stop-id]');
      const id = el.getAttribute('data-stop-id') || btn?.getAttribute('data-stop-id') || '';
      el.classList.toggle('selected', Boolean(stopId) && id === stopId);
    });
  }

  function syncDraftSelectionDom(markerId, routeId) {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
    document.querySelectorAll('.tr-draft-item[data-draft-id]').forEach((el) => {
      const kind = el.getAttribute('data-draft-kind');
      const id = el.getAttribute('data-draft-id');
      const isSel = (kind === 'marker' && id === markerId) || (kind === 'route' && id === routeId);
      el.classList.toggle('sel', isSel);
    });
  }

  function postToActiveMapFrame(payload) {
    const frameEl = getActiveMapFrame();
    if (!frameEl?.contentWindow) return false;
    frameEl.contentWindow.postMessage(payload, window.location.origin);
    return true;
  }

  async function handleMapMessage(msg, frameEl) {
    if (!msg || typeof msg !== 'object') return;
    const topicId = currentTopicId();
    const st = stateFor(topicId);
    if (msg.type === 'viewportChange') {
      saveMapView(st, msg.tripId || visibleTripIdFor(topicId), msg.viewportKey || currentViewportKeyFor(st), msg.view);
      return;
    }
    if (msg.preservedView) {
      saveMapView(st, visibleTripIdFor(topicId), currentViewportKeyFor(st), msg.preservedView);
    }
    if (msg.type === 'selectStop' && typeof msg.stopId === 'string') {
      st.selectedStopId = msg.stopId;
      st.selectedDraftMarkerId = '';
      st.selectedDraftRouteId = '';
      syncIframeOwnPayloadPatch(topicId, frameEl, {
        selectedStopId: st.selectedStopId,
        selectedDraftMarkerId: '',
        selectedDraftRouteId: '',
      });
      syncRouteSelectionDom(msg.stopId);
      syncDraftSelectionDom('', '');
    } else if (msg.type === 'selectDraftMarker' && typeof msg.markerId === 'string') {
      st.selectedDraftMarkerId = msg.markerId;
      st.selectedDraftRouteId = '';
      st.selectedStopId = '';
      syncIframeOwnPayloadPatch(topicId, frameEl, {
        selectedStopId: '',
        selectedDraftMarkerId: st.selectedDraftMarkerId,
        selectedDraftRouteId: '',
      });
      syncRouteSelectionDom('');
      syncDraftSelectionDom(msg.markerId, '');
    } else if (msg.type === 'selectDraftRoute' && typeof msg.routeId === 'string') {
      st.selectedDraftRouteId = msg.routeId;
      st.selectedDraftMarkerId = '';
      st.selectedStopId = '';
      syncIframeOwnPayloadPatch(topicId, frameEl, {
        selectedStopId: '',
        selectedDraftMarkerId: '',
        selectedDraftRouteId: st.selectedDraftRouteId,
      });
      syncRouteSelectionDom('');
      syncDraftSelectionDom('', msg.routeId);
    } else if (msg.type === 'toggleMapLayer') {
      if (msg.key === 'routes') {
        st.showMapRoutes = !!msg.value;
        syncIframeOwnPayloadPatch(topicId, frameEl, { showRoutes: st.showMapRoutes });
      } else if (msg.key === 'drafts') {
        st.showMapDrafts = !!msg.value;
        if (!st.showMapDrafts) {
          st.selectedDraftMarkerId = '';
          st.selectedDraftRouteId = '';
          syncDraftSelectionDom('', '');
        }
        syncIframeOwnPayloadPatch(topicId, frameEl, {
          showDrafts: st.showMapDrafts,
          selectedDraftMarkerId: st.selectedDraftMarkerId || '',
          selectedDraftRouteId: st.selectedDraftRouteId || '',
        });
      }
    } else if (msg.type === 'openStopDetail' && typeof msg.stopId === 'string') {
      st.selectedStopId = msg.stopId;
      st.scheduleStopId = msg.stopId;
      st.tab = 'schedule';
      render(true);
    } else if (msg.type === 'searchPoi' && typeof msg.query === 'string') {
      const bundle = st._board?.bundle;
      const provider = bundle?.trip?.region === 'intl' ? 'google' : bundle?.trip?.region === 'cn' ? 'amap' : 'auto';
      const vpCenter =
        msg.viewport?.center &&
        typeof msg.viewport.center.lat === 'number' &&
        typeof msg.viewport.center.lng === 'number'
          ? {
              lat: msg.viewport.center.lat,
              lng: msg.viewport.center.lng,
              crs: msg.viewport.center.crs === 'gcj02' ? 'gcj02' : 'wgs84',
            }
          : undefined;
      const expandLevel = Number.isFinite(Number(msg.expandLevel)) ? Math.max(0, Number(msg.expandLevel)) : 0;
      const rawVpRadius = Number.isFinite(Number(msg.viewport?.radiusMeters)) ? Number(msg.viewport.radiusMeters) : 5000;
      const prevRadius = Number.isFinite(Number(msg.prevRadiusMeters)) ? Number(msg.prevRadiusMeters) : rawVpRadius;
      const reqBody = {
        query: msg.query,
        limit: 8,
        provider,
      };
      if (vpCenter) {
        reqBody.near = vpCenter;
        if (expandLevel >= 2 || (expandLevel === 1 && prevRadius >= 50000)) {
          reqBody.forceGlobal = true;
        } else if (expandLevel === 1) {
          reqBody.radiusMeters = Math.min(50000, Math.max(Math.round(prevRadius * 4), 25000));
          reqBody.autoExpand = true;
        } else {
          reqBody.radiusMeters = Math.min(50000, Math.max(1500, Math.round(rawVpRadius)));
          reqBody.autoExpand = true;
        }
      }
      try {
        const res = await ui.request('POST', api('search-poi'), reqBody);
        frameEl?.contentWindow?.postMessage(
          {
            type: 'travel-search-results',
            query: msg.query,
            results: res?.candidates || [],
            scope: res?.scope || (vpCenter ? 'viewport' : 'global'),
            radiusMeters: res?.radiusMeters || reqBody.radiusMeters || 0,
            regionLabel: res?.regionLabel || '',
            error: (res?.candidates || []).length ? '' : (res?.note || '未搜到匹配地点，请换个关键词或直接点击地图选点'),
          },
          window.location.origin,
        );
      } catch (err) {
        frameEl?.contentWindow?.postMessage(
          {
            type: 'travel-search-results',
            query: msg.query,
            results: [],
            error: err?.message || '搜索失败，请确认地图服务 Key 配置',
          },
          window.location.origin,
        );
      }
    } else if (msg.type === 'inspectPoint' && msg.coord && typeof msg.coord.lat === 'number' && typeof msg.coord.lng === 'number') {
      const bundle = st._board?.bundle;
      const provider = bundle?.trip?.region === 'intl' ? 'google' : bundle?.trip?.region === 'cn' ? 'amap' : 'auto';
      const coord = {
        lat: msg.coord.lat,
        lng: msg.coord.lng,
        crs: msg.coord.crs === 'gcj02' ? 'gcj02' : 'wgs84',
      };
      try {
        const res = await ui.request('POST', api('inspect-point'), {
          coord,
          radiusMeters: 500,
          limit: 6,
          provider,
        });
        frameEl?.contentWindow?.postMessage(
          {
            type: 'travel-inspect-result',
            reqId: msg.reqId,
            result: res,
          },
          window.location.origin,
        );
      } catch (err) {
        frameEl?.contentWindow?.postMessage(
          {
            type: 'travel-inspect-result',
            reqId: msg.reqId,
            error: err?.message || '位置识别失败，仍可直接命名标点',
          },
          window.location.origin,
        );
      }
    } else if (
      (msg.type === 'quickAddPoint' || msg.type === 'quickDraftPoint') &&
      msg.coord &&
      typeof msg.coord.lat === 'number' &&
      typeof msg.coord.lng === 'number'
    ) {
      const asDraft = msg.type === 'quickDraftPoint';
      const coord = {
        lat: msg.coord.lat,
        lng: msg.coord.lng,
        crs: msg.coord.crs === 'gcj02' ? 'gcj02' : 'wgs84',
      };
      const poi = msg.poi && typeof msg.poi === 'object' ? msg.poi : undefined;
      const name = String(msg.name || poi?.name || '').trim() || `地图选点 (${coord.lat.toFixed(4)}, ${coord.lng.toFixed(4)})`;
      const kind = typeof msg.kind === 'string' && msg.kind ? msg.kind : (poi?.suggestedKind || 'sight');
      const city = typeof msg.city === 'string' && msg.city.trim() ? msg.city.trim() : (poi?.city || null);
      const pinnedTripId = visibleTripIdFor(topicId);
      const bundle = st._board?.hasTrip ? st._board.bundle : null;
      // Empty topic MUST still open first-trip setup dialog to confirm explicit origin & IANA timezone
      if (!pinnedTripId || !bundle) {
        ui.dialog(buildAddStopDialog({ poi, coord, name, kind, asDraft, frameEl }));
        return;
      }
      const defaultDay = Number.isFinite(Number(msg.dayIndex)) && Number(msg.dayIndex) >= 1
        ? Math.floor(Number(msg.dayIndex))
        : (st.dayFilter && st.dayFilter !== 'all' ? Math.max(1, Number(st.dayFilter)) : 1);
      const stopTz = bundle.trip?.homeTimezone || (isOutsideChina(coord) ? (isInJapan(coord) ? 'Asia/Tokyo' : 'UTC') : 'Asia/Shanghai');
      const poiPayload = poi
        ? {
            provider: poi.provider || 'amap',
            ...(poi.poiId ? { poiId: poi.poiId } : {}),
            ...(poi.address ? { address: poi.address } : {}),
            ...(poi.openingHours ? { openingHours: poi.openingHours } : {}),
            ...(poi.phone ? { phone: poi.phone } : {}),
            ...(poi.url ? { url: poi.url } : {}),
          }
        : msg.address
          ? { provider: 'manual', address: String(msg.address) }
          : undefined;
      if (asDraft) {
        const res = await postJson('draft-marker', {
          topicId,
          tripId: pinnedTripId,
          name,
          kind,
          city,
          timezone: stopTz,
          coord,
          suggestedDay: defaultDay,
          ...(poiPayload ? { poi: poiPayload } : {}),
        });
        st.showMapDrafts = true;
        if (res?.marker?.id) {
          st.selectedDraftMarkerId = res.marker.id;
          st.selectedDraftRouteId = '';
          st.selectedStopId = '';
        }
        st.boardRev = (st.boardRev || 0) + 1;
        frameEl?.contentWindow?.postMessage(
          { type: 'travel-clear-draft', keepSearch: Boolean(msg.fromSearch) },
          window.location.origin,
        );
        render(true);
        if (typeof toast === 'function') toast(`已预标记「${name}」`);
      } else {
        const res = await postJson('stop', {
          topicId,
          tripId: pinnedTripId,
          dayIndex: defaultDay,
          kind,
          name,
          city,
          timezone: stopTz,
          coord,
          ...(poiPayload ? { poi: poiPayload } : {}),
          recomputeAdjacent: true,
        });
        if (res?.stop?.id) {
          st.selectedStopId = res.stop.id;
          st.expandedRouteStopId = res.stop.id;
          st.selectedDraftMarkerId = '';
          st.selectedDraftRouteId = '';
        }
        st.boardRev = (st.boardRev || 0) + 1;
        frameEl?.contentWindow?.postMessage(
          { type: 'travel-clear-draft', keepSearch: Boolean(msg.fromSearch) },
          window.location.origin,
        );
        render(true);
        if (typeof toast === 'function') toast(`已加入 Day ${defaultDay}「${name}」`);
      }
    } else if (msg.type === 'pickCoord' && msg.coord && typeof msg.coord.lat === 'number' && typeof msg.coord.lng === 'number') {
      ui.dialog(buildAddStopDialog({ coord: msg.coord, name: msg.name, kind: msg.kind, poi: msg.poi, dayIndex: msg.dayIndex, frameEl }));
    } else if (msg.type === 'addSearchPoi' && msg.poi && typeof msg.poi.name === 'string') {
      ui.dialog(buildAddStopDialog({ poi: msg.poi, coord: msg.poi.coord, dayIndex: msg.dayIndex, frameEl }));
    } else if (msg.type === 'addDraftSearchPoi' && msg.poi && typeof msg.poi.name === 'string') {
      ui.dialog(buildAddStopDialog({ poi: msg.poi, coord: msg.poi.coord, asDraft: true, dayIndex: msg.dayIndex, frameEl }));
    } else if (msg.type === 'promoteDraftMarker' && typeof msg.markerId === 'string') {
      const marker = (st._board?.bundle?.draftMarkers || []).find((m) => m.id === msg.markerId);
      const dlg = buildPromoteDraftMarkerDialog(marker);
      if (dlg) ui.dialog(dlg);
    } else if (msg.type === 'removeDraftMarker' && typeof msg.markerId === 'string') {
      const tripId = visibleTripIdFor(topicId);
      if (!tripId) return;
      await postJson('draft-marker-remove', { topicId, tripId, markerId: msg.markerId });
      if (st.selectedDraftMarkerId === msg.markerId) st.selectedDraftMarkerId = '';
      if (typeof toast === 'function') toast('已移除候选预标记');
    } else if (msg.type === 'promoteDraftRoute' && typeof msg.routeId === 'string') {
      const route = (st._board?.bundle?.draftRoutes || []).find((r) => r.id === msg.routeId);
      const dlg = buildPromoteDraftRouteDialog(route);
      if (dlg) ui.dialog(dlg);
    } else if (msg.type === 'uploadNoteImage' && typeof msg.dataBase64 === 'string') {
      try {
        const res = await ui.request('POST', api('upload-image'), {
          topicId,
          mimeType: msg.mimeType || '',
          dataBase64: msg.dataBase64,
          filename: msg.filename || '图片',
        });
        frameEl?.contentWindow?.postMessage(
          {
            type: 'travel-upload-result',
            reqId: msg.reqId,
            url: res?.url || '',
            markdown: res?.markdown || '',
          },
          window.location.origin,
        );
      } catch (err) {
        frameEl?.contentWindow?.postMessage(
          {
            type: 'travel-upload-result',
            reqId: msg.reqId,
            error: err?.message || '图片上传失败',
          },
          window.location.origin,
        );
      }
    } else if (msg.type === 'saveStopInline' && typeof msg.stopId === 'string') {
      const bundle = st._board?.bundle;
      const stop = (bundle?.stops || []).find((s) => s.id === msg.stopId);
      if (!stop) return;
      const tripId = stop.tripId || visibleTripIdFor(topicId);
      if (!tripId) return;
      const nextName = typeof msg.name === 'string' && msg.name.trim() ? msg.name.trim() : stop.name;
      const nextNotes = typeof msg.notes === 'string' ? (msg.notes.trim() || null) : (stop.notes ?? null);
      await postJson('stop', {
        topicId,
        tripId,
        id: stop.id,
        dayIndex: stop.dayIndex,
        kind: stop.kind,
        name: nextName,
        notes: nextNotes,
      });
      st.selectedStopId = stop.id;
      st.boardRev = (st.boardRev || 0) + 1;
      frameEl?.contentWindow?.postMessage({ type: 'travel-inline-saved', stopId: stop.id }, window.location.origin);
      render(true);
      if (typeof toast === 'function') toast('已保存');
    } else if (msg.type === 'removeStopFromMap' && typeof msg.stopId === 'string') {
      const stops = st._board?.bundle?.stops || [];
      const stop = stops.find((s) => s.id === msg.stopId);
      if (!stop || stop.kind === 'origin' || stop.kind === 'return') return;
      const tripId = stop.tripId || visibleTripIdFor(topicId);
      if (!tripId) return;
      await postJson('stop-remove', { topicId, tripId, stopId: stop.id, recomputeAdjacent: stop.kind !== 'prep' });
      if (st.selectedStopId === stop.id) st.selectedStopId = '';
      if (st.scheduleStopId === stop.id) st.scheduleStopId = '';
      st.boardRev = (st.boardRev || 0) + 1;
      render(true);
      if (typeof toast === 'function') toast('已删除');
    } else if (msg.type === 'removeDraftRoute' && typeof msg.routeId === 'string') {
      const tripId = visibleTripIdFor(topicId);
      if (!tripId) return;
      await postJson('draft-route-remove', { topicId, tripId, routeId: msg.routeId });
      if (st.selectedDraftRouteId === msg.routeId) st.selectedDraftRouteId = '';
      if (typeof toast === 'function') toast('已移除候选路线');
    } else if (msg.type === 'toggleFocusMode') {
      st.focusMode = typeof msg.value === 'boolean' ? msg.value : !st.focusMode;
      clearCruiseState(topicId);
      if (st.focusMode) st.planMenuOpen = false;
      syncIframeOwnPayloadPatch(topicId, frameEl, { focusMode: !!st.focusMode });
      render(true);
    } else if (msg.type === 'setMapLayer' && (msg.layer === 'std' || msg.layer === 'topo' || msg.layer === 'dark')) {
      st.mapLayer = msg.layer;
      syncIframeOwnPayloadPatch(topicId, frameEl, { mapLayer: msg.layer });
    } else if (msg.type === 'toggleSkipStop' && typeof msg.stopId === 'string') {
      const tripId = visibleTripIdFor(topicId);
      if (!tripId) return;
      clearCruiseState(topicId, { notifyFrame: true });
      st.tempSkippedByTrip ||= Object.create(null);
      const cur = Array.isArray(st.tempSkippedByTrip[tripId]) ? [...st.tempSkippedByTrip[tripId]] : [];
      const idx = cur.indexOf(msg.stopId);
      if (idx >= 0) cur.splice(idx, 1);
      else cur.push(msg.stopId);
      st.tempSkippedByTrip[tripId] = cur;
      if (idx < 0 && st.selectedStopId === msg.stopId) st.selectedStopId = '';
      render(true);
    } else if (msg.type === 'cruiseState') {
      const active = !!msg.active;
      const frameWin = frameEl?.contentWindow || null;
      if (msg.reason === 'init' && frameEl) {
        pushMapPayloadToFrame(topicId, frameEl, { force: true });
      }
      if (active) {
        st.cruiseActive = true;
        if (frameWin) cruiseFrameWins.set(topicId, frameWin);
        cruisePendingWins.delete(topicId);
        st.planMenuOpen = false;
        st.rangeOpen = false;
        render(true);
      } else {
        const ownerWin = cruiseFrameWins.get(topicId) || null;
        const pendingWin = cruisePendingWins.get(topicId) || null;
        const shouldClear =
          msg.reason === 'init' ||
          !frameWin ||
          !ownerWin ||
          ownerWin === frameWin ||
          pendingWin === frameWin;
        if (shouldClear) {
          const changed = Boolean(st.cruiseActive || pendingWin);
          st.cruiseActive = false;
          cruiseFrameWins.delete(topicId);
          cruisePendingWins.delete(topicId);
          if (changed) render(true);
        }
      }
    }
  }

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      if (typeof FileReader === 'undefined') return reject(new Error('当前环境不支持读取图片'));
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('读取图片失败'));
      reader.readAsDataURL(file);
    });
  }

  function insertAtCursor(el, snippet) {
    if (!el) return;
    const valStr = String(el.value || '');
    const start = typeof el.selectionStart === 'number' ? el.selectionStart : valStr.length;
    const end = typeof el.selectionEnd === 'number' ? el.selectionEnd : start;
    const prefix = start > 0 && valStr[start - 1] !== '\n' ? '\n' : '';
    const suffix = end < valStr.length && valStr[end] !== '\n' ? '\n' : '';
    const inserted = `${prefix}${snippet}${suffix}`;
    el.value = valStr.slice(0, start) + inserted + valStr.slice(end);
    const nextPos = start + inserted.length;
    if (typeof el.setSelectionRange === 'function') el.setSelectionRange(nextPos, nextPos);
  }

  function refreshScheduleNotesPreview() {
    if (typeof document === 'undefined') return;
    const notesEl = document.getElementById('tr-sd-notes');
    const previewEl = document.getElementById('tr-sd-notes-preview');
    if (!notesEl || !previewEl) return;
    const renderFn = globalThis.__travelRenderRichNotes;
    if (typeof renderFn !== 'function') return;
    const topicId = currentTopicId();
    const st = stateFor(topicId);
    const stop = (st._board?.bundle?.stops || []).find((s) => s.id === st.scheduleStopId);
    const legacyRefs = Array.isArray(stop?.references) ? stop.references : [];
    const html = renderFn(notesEl.value || '', legacyRefs);
    previewEl.innerHTML = html;
    previewEl.classList.toggle('empty', !html);
  }

  async function uploadAndInsertScheduleImage(file) {
    const topicId = currentTopicId();
    const notesEl = document.getElementById('tr-sd-notes');
    if (!topicId || !notesEl || !file) return;
    try {
      const dataBase64 = await readFileAsDataUrl(file);
      const res = await ui.request('POST', api('upload-image'), {
        topicId,
        mimeType: file.type || '',
        dataBase64,
        filename: file.name || '图片',
      });
      if (res?.markdown) {
        insertAtCursor(notesEl, res.markdown);
        refreshScheduleNotesPreview();
        if (typeof toast === 'function') toast('图片已插入说明，点「保存」生效');
      }
    } catch (err) {
      if (typeof toast === 'function') toast(err?.message || '图片上传失败', null, 'danger');
    }
  }

  if (typeof document !== 'undefined') {
    document.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Enter' && e.target?.id === 'tr-prep-text') {
          e.preventDefault();
          addPrepItemImpl();
        } else if (e.key === 'Escape') {
          const topicId = currentTopicId();
          const st = stateFor(topicId);
          if (st.cruiseActive || cruisePendingWins.has(topicId)) {
            e.preventDefault();
            stopRouteCruise(topicId);
            return;
          }
          if (st.syncModalOpen || st.rangeOpen || st.planMenuOpen || st.focusMode) {
            st.syncModalOpen = false;
            st.rangeOpen = false;
            st.planMenuOpen = false;
            st.focusMode = false;
            render(true);
          }
        }
      },
      { signal: ui.signal },
    );
    document.addEventListener(
      'input',
      (e) => {
        if (e.target?.id === 'tr-sd-notes') refreshScheduleNotesPreview();
      },
      { signal: ui.signal },
    );
    document.addEventListener(
      'paste',
      (e) => {
        if (e.target?.id !== 'tr-sd-notes') return;
        const items = Array.from(e.clipboardData?.items || []);
        const imgItem = items.find((it) => it.kind === 'file' && typeof it.type === 'string' && it.type.startsWith('image/'));
        if (!imgItem) return;
        const file = imgItem.getAsFile?.();
        if (!file) return;
        e.preventDefault();
        uploadAndInsertScheduleImage(file);
      },
      { signal: ui.signal },
    );
    document.addEventListener(
      'change',
      (e) => {
        if (e.target?.id !== 'tr-sd-img-file') return;
        const file = e.target.files?.[0];
        e.target.value = '';
        if (file) uploadAndInsertScheduleImage(file);
      },
      { signal: ui.signal },
    );
  }

  // Bridge iframe postMessages carrying channel 'travel-map/v1'
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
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

  if (ui?.signal && typeof ui.signal.addEventListener === 'function') {
    ui.signal.addEventListener('abort', () => {
      const bag = S?.plug?.travel;
      if (!bag) return;
      for (const key of Object.keys(bag)) clearCruiseState(key);
    });
  }

  return {
    models: {
      workbench() {
        const topicId = currentTopicId();
        if (lastRenderedTopicId && lastRenderedTopicId !== topicId) {
          clearCruiseState(lastRenderedTopicId, { notifyFrame: true });
          clearCruiseState(topicId);
        }
        lastRenderedTopicId = topicId;
        const st = stateFor(topicId);
        const { board, load, pending } = VM.plugin('travel', { board: 'board' });
        st._board = board || null;

        if (!board) {
          syncCruiseStateForActiveFrame(topicId, st, false);
          return {
            load,
            pending,
            loading: true,
            ready: false,
            hasTrip: false,
            showTopChrome: false,
            showPlanSelect: false,
            showCurrentEmpty: false,
            showCurrentTrip: false,
            showAllTrips: false,
            showMapTab: false,
            showScheduleTab: false,
            showChecklistTab: false,
            showSyncModal: false,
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
          syncCruiseStateForActiveFrame(topicId, st, false);
          const emptyMapPayload = {
            type: 'travel-map-state',
            topicId,
            dayFilter: 'all',
            selectedStopId: '',
            mapLayer: st.mapLayer || 'std',
            focusMode: !!st.focusMode,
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
          };
          if (scope === 'current') scheduleSyncMapPayload(topicId, emptyMapPayload);
          return {
            load,
            pending,
            loading: false,
            ready: true,
            scope,
            hasTrip: false,
            activeTripId: '',
            planOptions: [],
            showTopChrome: scope === 'all',
            showPlanSelect: false,
            showCurrentEmpty: scope === 'current',
            showCurrentTrip: false,
            showAllTrips: scope === 'all',
            showMapTab: false,
            showScheduleTab: false,
            showChecklistTab: false,
            showSyncModal: false,
            error: lastError,
            mapFrameKey: `travel-map-${topicId}`,
            mapSrc: '/travel-ui/map.html',
            emptyMapPayload,
            emptyHudProps: {
              hasTrip: false,
              scope,
              tab: 'map',
              title: HL.topic?.title || '行程规划',
              leftHudOpen: st.leftHudOpen !== false,
              planMenuOpen: !!st.planMenuOpen,
              focusMode: !!st.focusMode,
            },
            topHeaderProps: {
              hasTrip: false,
              scope,
              tab: 'map',
              title: HL.topic?.title || '行程规划',
              planOptions: [],
              planMenuOpen: !!st.planMenuOpen,
              busy: busy || !!pending,
            },
            tripIndexProps: {
              topicId,
              topicTitle: HL.topic?.title || '',
              tripCount: trips.length,
            },
            tripListProps,
          };
        }

        const bundle = board.bundle;
        const rawTab = st.tab || 'map';
        const tab = rawTab === 'swimlane' || rawTab === 'table' ? 'schedule' : rawTab;

        const rangePicker = buildRangeCalendarProps(bundle, st);
        const visibleDays = filterDaysByRange(bundle.days || [], st);
        const visibleDaySet = new Set(visibleDays.map((d) => d.dayIndex));
        const hasRangeFilter = Boolean((st.rangeStart && st.rangeEnd) || (st.dayFilter && st.dayFilter !== 'all'));

        const baseMapData = board.mapData || { tripId: bundle.trip.id, stops: [], legs: [], draftMarkers: [], draftRoutes: [] };
        const allFormalMapStops = (baseMapData.stops || []).filter((s) => s.kind !== 'prep' && s.dayIndex >= 1);
        const allFormalMapLegs = (baseMapData.legs || []).filter((l) => l.dayIndex >= 1);
        const longHaulInfo = detectLongHaul(allFormalMapStops, allFormalMapLegs);

        const explicitMapScope =
          st.mapScopeTripId === activeTripId && (st.mapScope === 'main' || st.mapScope === 'full')
            ? st.mapScope
            : null;
        const effectiveMapScope = hasRangeFilter
          ? 'day'
          : explicitMapScope || (longHaulInfo.hasLongHaul ? 'main' : 'full');

        const tempSkippedSet = getTempSkippedSet(st, activeTripId);

        let scopeStops = allFormalMapStops;
        let scopeLegs = allFormalMapLegs;
        if (hasRangeFilter) {
          scopeStops = allFormalMapStops.filter((s) => visibleDaySet.has(s.dayIndex));
          const rangeStopIds = new Set(scopeStops.map((s) => s.id));
          scopeLegs = allFormalMapLegs.filter(
            (l) => visibleDaySet.has(l.dayIndex) && rangeStopIds.has(l.fromStopId) && rangeStopIds.has(l.toStopId),
          );
        } else if (effectiveMapScope === 'main' && longHaulInfo.hasLongHaul) {
          scopeStops = allFormalMapStops.filter((s) => !longHaulInfo.excludedStopIds.has(s.id));
          const mainStopIds = new Set(scopeStops.map((s) => s.id));
          scopeLegs = allFormalMapLegs.filter(
            (l) => !longHaulInfo.longHaulLegIds.has(l.id) && mainStopIds.has(l.fromStopId) && mainStopIds.has(l.toStopId),
          );
        }

        const effectiveRoute = buildEffectiveRoute(scopeStops, scopeLegs, tempSkippedSet);
        const draftMatchesRange = (item) => !hasRangeFilter || item?.suggestedDay == null || visibleDaySet.has(item.suggestedDay);
        const visibleMapDraftMarkers = (baseMapData.draftMarkers || []).filter(draftMatchesRange);
        const visibleMapDraftRoutes = (baseMapData.draftRoutes || []).filter(draftMatchesRange);
        const visiblePanelDraftMarkers = (bundle.draftMarkers || []).filter(draftMatchesRange);
        const visiblePanelDraftRoutes = (bundle.draftRoutes || []).filter(draftMatchesRange);
        const filteredMapData = {
          ...baseMapData,
          stops: effectiveRoute.activeStops,
          legs: effectiveRoute.legs,
          draftMarkers: visibleMapDraftMarkers,
          draftRoutes: visibleMapDraftRoutes,
        };
        const viewportKey = hasRangeFilter
          ? st.rangeStart && st.rangeEnd
            ? `${st.rangeStart}~${st.rangeEnd}`
            : `day:${st.dayFilter}`
          : effectiveMapScope === 'main' && longHaulInfo.hasLongHaul
            ? 'main'
            : 'all';

        const tlHourPx = clampTimelineHourPx(st.tlHourPx || 100);
        const tlCollapseEmpty = st.tlCollapseEmpty !== false;
        const tlExpandedBands =
          st.tlFoldTripId === bundle.trip.id && Array.isArray(st.tlExpandedBands) ? st.tlExpandedBands : [];
        const tlCollapseMode = tlCollapseEmpty ? 'fold' : 'full';

        // Preserve or initialize horizontal scroll position whenever `.tr-tl-main` mounts or trip/zoom/filter changes.
        // Because switching tabs (Schedule -> Map -> Schedule) remounts `.tr-tl-main` at scrollLeft=0,
        // track applied state on the actual DOM node and restore the user's last browse window (or initial active hours).
        // When zooming across collapsed fixed-width columns (buttons or trackpad pinch / Ctrl+wheel),
        // invert old scrollLeft + cursorOffset -> minute and re-project onto the new piecewise-linear axis map
        // so fixed-width folded bands never cause zoom drift.
        if (typeof document !== 'undefined' && scope === 'current' && tab === 'schedule') {
          const scrollKey = `${bundle.trip.id}:${tlHourPx}:${viewportKey}:${tlCollapseMode}`;
          const applyScroll = () => {
            const el = document.querySelector('.tr-tl-main');
            if (!el) return;
            const curAxisMapRaw = el.getAttribute?.('data-axis-map') || '';
            const curMap = parseAxisMap(el);
            const curDomTrackPx = curMap ? effectiveDomTrackPx(el, curMap) : 0;
            el._trScrollMeta = {
              key: scrollKey,
              hourPx: tlHourPx,
              tripId: bundle.trip.id,
              viewportKey,
              collapseMode: tlCollapseMode,
              axisMapSig: curAxisMapRaw,
              axisMap: curMap,
              domTrackPx: curDomTrackPx,
            };
            if (!el._trScrollBound) {
              el._trScrollBound = true;
              el.addEventListener(
                'scroll',
                () => {
                  const meta = el._trScrollMeta;
                  if (meta && el.getAttribute('data-tr-applied-key') === meta.key) {
                    const liveAxisMapRaw = el.getAttribute?.('data-axis-map') || '';
                    if (
                      st._tlSavedScroll &&
                      st._tlSavedScroll.key === meta.key &&
                      st._tlSavedScroll.axisMapSig === liveAxisMapRaw &&
                      Math.abs(el.scrollLeft - st._tlSavedScroll.left) <= 0.5
                    ) {
                      return;
                    }
                    const liveMap = parseAxisMap(el) || meta.axisMap;
                    const liveDomTrackPx = liveMap ? effectiveDomTrackPx(el, liveMap) : meta.domTrackPx;
                    const anchorMin = liveMap ? pxToAxisMinute(el.scrollLeft, liveMap, liveDomTrackPx) : null;
                    st._tlSavedScroll = {
                      key: meta.key,
                      hourPx: meta.hourPx,
                      tripId: meta.tripId,
                      viewportKey: meta.viewportKey,
                      collapseMode: meta.collapseMode,
                      left: el.scrollLeft,
                      axisMapSig: liveAxisMapRaw,
                      anchorMin,
                      anchorOffsetPx: 0,
                    };
                  }
                },
                { passive: true },
              );
              // Trackpad pinch (ctrlKey) / Ctrl+wheel smooth cursor-anchored timeline zoom, aligned with map UX
              el.addEventListener(
                'wheel',
                (e) => {
                  if (!e.ctrlKey && !e.metaKey) return;
                  e.preventDefault();
                  const curSt = stateFor(currentTopicId());
                  const raw = e.deltaMode === 1 ? e.deltaY * 18 : e.deltaMode === 2 ? e.deltaY * 120 : e.deltaY;
                  if (!Number.isFinite(raw) || raw === 0) return;
                  const rulerEl = el.querySelector?.('.tr-tl-ruler');
                  const dayCornerEl = el.querySelector?.('.tr-tl-day-corner');
                  let cursorViewX = 0;
                  if (Number.isFinite(e.clientX)) {
                    if (rulerEl && typeof rulerEl.getBoundingClientRect === 'function') {
                      const rulerRect = rulerEl.getBoundingClientRect();
                      cursorViewX = Math.max(0, e.clientX - (rulerRect.left + el.scrollLeft));
                    } else if (dayCornerEl && typeof dayCornerEl.getBoundingClientRect === 'function') {
                      cursorViewX = Math.max(0, e.clientX - dayCornerEl.getBoundingClientRect().right);
                    } else {
                      const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : { left: 0 };
                      const dayColW = dayCornerEl?.offsetWidth || 88;
                      cursorViewX = Math.max(0, e.clientX - rect.left - (el.clientLeft || 0) - dayColW);
                    }
                  }
                  const curPx = clampTimelineHourPx(curSt.tlHourPx || 100);
                  const factor = Math.exp(-raw * (e.ctrlKey ? 0.0055 : 0.0025));
                  let nextPx = clampTimelineHourPx(curPx * factor);
                  if (nextPx === curPx) {
                    nextPx = clampTimelineHourPx(curPx + (raw < 0 ? 4 : -4));
                  }
                  if (nextPx === curPx) return;
                  snapshotTimelineScrollBeforeChange(curSt, cursorViewX);
                  curSt.tlHourPx = nextPx;
                  render(true);
                },
                { passive: false },
              );
            }
            if (el.getAttribute('data-tr-applied-key') !== scrollKey) {
              let targetLeft;
              let preservedAnchorMin = null;
              const savedOffset = Number.isFinite(st._tlSavedScroll?.anchorOffsetPx) ? Math.max(0, st._tlSavedScroll.anchorOffsetPx) : 0;
              if (st._tlSavedScroll && st._tlSavedScroll.key === scrollKey && Number.isFinite(st._tlSavedScroll.left)) {
                targetLeft = st._tlSavedScroll.left;
                const expectedSavedLeft =
                  curMap && Number.isFinite(st._tlSavedScroll.anchorMin)
                    ? Math.max(0, Math.round(axisMinuteToPxExact(st._tlSavedScroll.anchorMin, curMap, curDomTrackPx) - savedOffset))
                    : null;
                preservedAnchorMin =
                  curMap &&
                  st._tlSavedScroll.axisMapSig === curAxisMapRaw &&
                  expectedSavedLeft != null &&
                  Math.abs(expectedSavedLeft - targetLeft) <= 1
                    ? st._tlSavedScroll.anchorMin
                    : null;
              } else if (
                st._tlSavedScroll &&
                st._tlSavedScroll.tripId === bundle.trip.id &&
                st._tlSavedScroll.viewportKey === viewportKey &&
                st._tlSavedScroll.collapseMode === tlCollapseMode &&
                Number.isFinite(st._tlSavedScroll.anchorMin) &&
                curMap
              ) {
                preservedAnchorMin = st._tlSavedScroll.anchorMin;
                targetLeft = Math.max(0, Math.round(axisMinuteToPxExact(preservedAnchorMin, curMap, curDomTrackPx) - savedOffset));
              } else if (
                st._tlSavedScroll &&
                st._tlSavedScroll.tripId === bundle.trip.id &&
                st._tlSavedScroll.viewportKey === viewportKey &&
                st._tlSavedScroll.collapseMode === tlCollapseMode &&
                st._tlSavedScroll.hourPx > 0 &&
                Number.isFinite(st._tlSavedScroll.left)
              ) {
                targetLeft = Math.round((st._tlSavedScroll.left / st._tlSavedScroll.hourPx) * tlHourPx);
              } else {
                targetLeft = Number(el.getAttribute('data-initial-scroll-px') || '0');
              }
              if (Number.isFinite(targetLeft) && targetLeft >= 0) {
                el.scrollLeft = targetLeft;
              }
              el.setAttribute('data-tr-applied-key', scrollKey);
              const appliedAnchorMin =
                preservedAnchorMin != null && Math.abs(el.scrollLeft - targetLeft) <= 1
                  ? preservedAnchorMin
                  : curMap
                    ? pxToAxisMinute(el.scrollLeft + savedOffset, curMap, curDomTrackPx)
                    : null;
              st._tlSavedScroll = {
                key: scrollKey,
                left: el.scrollLeft,
                hourPx: tlHourPx,
                tripId: bundle.trip.id,
                viewportKey,
                collapseMode: tlCollapseMode,
                axisMapSig: curAxisMapRaw,
                anchorMin: appliedAnchorMin,
                anchorOffsetPx: savedOffset,
              };
            } else if (
              curMap &&
              (!st._tlSavedScroll ||
                st._tlSavedScroll.key !== scrollKey ||
                st._tlSavedScroll.axisMapSig !== curAxisMapRaw)
            ) {
              // Axis map changed without changing scrollKey (e.g. single-band expand): re-anchor cached minute to live map!
              st._tlSavedScroll = {
                key: scrollKey,
                left: el.scrollLeft,
                hourPx: tlHourPx,
                tripId: bundle.trip.id,
                viewportKey,
                collapseMode: tlCollapseMode,
                axisMapSig: curAxisMapRaw,
                anchorMin: pxToAxisMinute(el.scrollLeft, curMap, curDomTrackPx),
                anchorOffsetPx: 0,
              };
            }
          };
          if (typeof requestAnimationFrame === 'function') requestAnimationFrame(applyScroll);
          else setTimeout(applyScroll, 0);
        }

        const stops = bundle.stops || [];
        let selectedStopId = st.selectedStopId || '';
        if (selectedStopId && !stops.some((s) => s.id === selectedStopId)) {
          selectedStopId = '';
        }
        let selectedDraftMarkerId = st.selectedDraftMarkerId || '';
        if (selectedDraftMarkerId && !visiblePanelDraftMarkers.some((m) => m.id === selectedDraftMarkerId)) {
          selectedDraftMarkerId = '';
        }
        let selectedDraftRouteId = st.selectedDraftRouteId || '';
        if (selectedDraftRouteId && !visiblePanelDraftRoutes.some((r) => r.id === selectedDraftRouteId)) {
          selectedDraftRouteId = '';
        }
        const showMapRoutes = st.showMapRoutes !== false;
        const showMapDrafts = st.showMapDrafts !== false;
        let expandedRouteStopId = st.expandedRouteStopId || '';
        if (expandedRouteStopId && !stops.some((s) => s.id === expandedRouteStopId)) {
          expandedRouteStopId = '';
        }
        let scheduleStopId = st.scheduleStopId || '';
        if (scheduleStopId && !stops.some((s) => s.id === scheduleStopId)) {
          scheduleStopId = '';
        }
        const scheduleDetailStop = scheduleStopId ? stops.find((s) => s.id === scheduleStopId) || null : null;

        const defaultMapProvider =
          bundle.trip.defaultProvider === 'google' || bundle.trip.region === 'intl' ? 'google' : 'amap';
        const activeMapProvider = st.syncMapProvider || defaultMapProvider;
        const showCurrentTrip = scope === 'current';

        const formalDaysAll = (bundle.days || []).filter((d) => d.dayIndex >= 1);
        const activeFormalDays = (hasRangeFilter ? visibleDays : bundle.days || []).filter((d) => d.dayIndex >= 1);
        const defaultDayIndex =
          st.dayFilter && st.dayFilter !== 'all' && Number(st.dayFilter) >= 1
            ? Math.floor(Number(st.dayFilter))
            : hasRangeFilter && activeFormalDays.length > 0
              ? activeFormalDays[0].dayIndex
              : 1;
        const selectedStopObj = selectedStopId ? stops.find((s) => s.id === selectedStopId) : null;
        const highlightDayIndex =
          activeFormalDays.length === 1
            ? activeFormalDays[0].dayIndex
            : selectedStopObj && selectedStopObj.dayIndex >= 1
              ? selectedStopObj.dayIndex
              : 0;
        const showMapTab = showCurrentTrip && tab === 'map';
        syncCruiseStateForActiveFrame(topicId, st, showMapTab);
        const hudHidden = Boolean(st.focusMode || st.cruiseActive);
        const showTopChrome = scope === 'all' || (showCurrentTrip && tab !== 'map');
        const activeDayIndexInAll =
          activeFormalDays.length === 1
            ? formalDaysAll.findIndex((d) => d.dayIndex === activeFormalDays[0].dayIndex)
            : -1;
        const activeDayStepper =
          effectiveMapScope === 'day' && activeFormalDays.length === 1 && formalDaysAll.length > 1
            ? {
                dayIndex: activeFormalDays[0].dayIndex,
                label: activeFormalDays[0].date
                  ? `D${activeFormalDays[0].dayIndex} · ${activeFormalDays[0].date.slice(5)}`
                  : `Day ${activeFormalDays[0].dayIndex}`,
                hasPrev: activeDayIndexInAll > 0,
                hasNext: activeDayIndexInAll >= 0 && activeDayIndexInAll < formalDaysAll.length - 1,
              }
            : null;
        const tripDateSpan =
          bundle.trip.startDate && bundle.trip.endDate
            ? `${bundle.trip.startDate.slice(5)} – ${bundle.trip.endDate.slice(5)}`
            : bundle.trip.startDate || '';

        const sv = st.savedMapView;
        const preservedView =
          sv &&
          sv.tripId === activeTripId &&
          sv.viewportKey === viewportKey &&
          sv.center &&
          Number.isFinite(sv.center.lat) &&
          Number.isFinite(sv.center.lng) &&
          Number.isFinite(sv.zoom)
            ? { center: { lat: sv.center.lat, lng: sv.center.lng }, zoom: sv.zoom }
            : null;

        const mapPayload = {
          type: 'travel-map-state',
          topicId,
          dayFilter: 'all',
          defaultDayIndex,
          viewportKey,
          hasRangeFilter,
          preservedView,
          showRoutes: showMapRoutes,
          showDrafts: showMapDrafts,
          mapLayer: st.mapLayer || 'std',
          focusMode: !!st.focusMode,
          leftHudOpen: st.leftHudOpen !== false,
          highlightDayIndex,
          mapScope: effectiveMapScope,
          selectedStopId,
          selectedDraftMarkerId,
          selectedDraftRouteId,
          mapConfig: board.mapConfig,
          mapData: filteredMapData,
        };
        if (showMapTab) scheduleSyncMapPayload(topicId, mapPayload);

        return {
          load,
          pending,
          loading: false,
          ready: true,
          scope,
          hasTrip: true,
          activeTripId,
          planOptions,
          showTopChrome,
          showPlanSelect: showCurrentTrip && planOptions.length > 0,
          showCurrentEmpty: false,
          showCurrentTrip,
          showAllTrips: scope === 'all',
          showMapTab,
          showScheduleTab: showCurrentTrip && tab === 'schedule',
          showChecklistTab: showCurrentTrip && tab === 'checklist',
          showSyncModal: showCurrentTrip && !!st.syncModalOpen,
          busy: busy || !!pending,
          error: lastError,
          tab,
          tripListProps,
          mapFrameKey: `travel-map-${topicId}`,
          mapSrc: '/travel-ui/map.html',
          topHeaderProps: {
            hasTrip: true,
            scope,
            tab,
            title: bundle.trip.title || '行程规划',
            activeTripId,
            planOptions,
            planMenuOpen: !!st.planMenuOpen,
            rangePicker,
            busy: busy || !!pending,
          },
          mapHudLeftProps: {
            hasTrip: true,
            scope,
            tab,
            title: bundle.trip.title || '行程规划',
            subtitle: tripDateSpan,
            activeTripId,
            planOptions,
            leftHudOpen: st.leftHudOpen !== false,
            planMenuOpen: !!st.planMenuOpen,
            focusMode: hudHidden,
            mapScope: effectiveMapScope,
            hasLongHaul: longHaulInfo.hasLongHaul,
            busy: busy || !!pending,
          },
          mapPayload,
          routePanelProps: {
            topicId,
            bundle,
            floating: true,
            open: st.rightHudOpen !== false,
            focusMode: hudHidden,
            mapScope: effectiveMapScope,
            hasLongHaul: longHaulInfo.hasLongHaul,
            longHaulExcludedIds: effectiveMapScope === 'main' ? [...longHaulInfo.excludedStopIds] : [],
            tempSkippedIds: [...tempSkippedSet],
            bypassByFromId: effectiveRoute.bypassByFromId,
            activeDayStepper,
            canCruise:
              effectiveRoute.legs.some((l) => !l.isTempBypass && Array.isArray(l.wgs84) && l.wgs84.length >= 2) ||
              (effectiveRoute.legs.length === 0 && effectiveRoute.activeStops.length >= 2),
            visibleDays: hasRangeFilter ? visibleDays : bundle.days || [],
            visibleDraftMarkers: visiblePanelDraftMarkers,
            visibleDraftRoutes: visiblePanelDraftRoutes,
            selectedStopId,
            selectedDraftMarkerId,
            selectedDraftRouteId,
            showRoutes: showMapRoutes,
            showDrafts: showMapDrafts,
            rangePicker,
          },
          scheduleProps: {
            topicId,
            bundle,
            visibleDays: hasRangeFilter ? visibleDays : bundle.days || [],
            selectedStopId: scheduleDetailStop?.id || '',
            detailStop: scheduleDetailStop,
            rangePicker,
            hideTopBar: true,
            hourPx: tlHourPx,
            collapseEmptyHours: tlCollapseEmpty,
            expandedHourBands: tlExpandedBands,
          },
          checklistProps: {
            bundle,
          },
          syncModalProps: {
            topicId,
            bundle,
            topicPlans,
            activeMapProvider,
            mapConfig: board.mapConfig || {},
            busy: busy || !!pending,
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
      openAddActivityDialog({ date, dayIndex, startTime, endTime, kind } = {}) {
        const dlg = buildActivityDialog({ date, dayIndex, startTime, endTime, kind });
        if (dlg) ui.dialog(dlg);
      },
      openSyncModal() {
        const topicId = currentTopicId();
        const st = stateFor(topicId);
        st.syncModalOpen = true;
        st.rangeOpen = false;
        render(true);
      },
      closeSyncModal() {
        const topicId = currentTopicId();
        stateFor(topicId).syncModalOpen = false;
        render(true);
      },
      toggleRangePicker() {
        const topicId = currentTopicId();
        const st = stateFor(topicId);
        st.rangeOpen = !st.rangeOpen;
        render(true);
      },
      closeRangePicker() {
        const topicId = currentTopicId();
        stateFor(topicId).rangeOpen = false;
        render(true);
      },
      moveRangeMonth({ delta }) {
        const topicId = currentTopicId();
        const st = stateFor(topicId);
        const bundle = st._board?.bundle;
        const firstDate =
          st.rangeStart ||
          (bundle?.days || []).map((d) => d.date).filter(Boolean).sort()[0] ||
          bundle?.trip?.startDate ||
          '';
        const base = st.rangeAnchor ? new Date(st.rangeAnchor) : parseIsoDateNoon(firstDate) || new Date();
        const next = new Date(base.getFullYear(), base.getMonth() + (Number(delta) || 0), 1, 12, 0, 0, 0);
        st.rangeAnchor = next.getTime();
        render(true);
      },
      pickRangeDate({ v }) {
        const topicId = currentTopicId();
        const st = stateFor(topicId);
        const picked = formatIsoDateLocal(v);
        if (!picked) return;
        if (st.rangeStep !== 1 || !st.rangeStart) {
          st.rangeStart = picked;
          st.rangeEnd = picked;
          st.rangeStep = 1;
        } else {
          if (picked < st.rangeStart) {
            st.rangeEnd = st.rangeStart;
            st.rangeStart = picked;
          } else {
            st.rangeEnd = picked;
          }
          st.rangeStep = 0;
          st.rangeOpen = false;
        }
        st.dayFilter = 'all';
        st.savedMapView = null;
        clearCruiseState(topicId, { notifyFrame: true });
        render(true);
      },
      clearDateRange() {
        const topicId = currentTopicId();
        const st = stateFor(topicId);
        st.rangeStart = '';
        st.rangeEnd = '';
        st.rangeStep = 0;
        st.dayFilter = 'all';
        st.rangeOpen = false;
        st.savedMapView = null;
        clearCruiseState(topicId, { notifyFrame: true });
        render(true);
      },
      confirmDeleteCurrentPlan() {
        const targetTopicId = currentTopicId();
        const st = stateFor(targetTopicId);
        const targetTrip = st._board?.hasTrip ? st._board.bundle?.trip || null : null;
        const targetTripId = targetTrip?.id || visibleTripIdFor(targetTopicId);
        if (!targetTripId) return;
        const targetTitle = targetTrip?.title || targetTripId;
        ui.dialog({
          title: `确认删除方案「${targetTitle}」？`,
          ok: '确认删除',
          danger: true,
          fields: [
            {
              kv: [
                ['目标方案', targetTitle],
                ['方案编号', targetTripId],
                ['影响范围', '删除该方案的日程、点位、路段与准备清单；保留主题对话和已导出文件'],
              ],
            },
          ],
          on: async () => {
            await postJson('trip-delete', { topicId: targetTopicId, tripId: targetTripId });
            const cur = stateFor(targetTopicId);
            cur.tripId = '';
            cur.selectedStopId = '';
            cur.selectedDraftMarkerId = '';
            cur.selectedDraftRouteId = '';
            cur.expandedRouteStopId = '';
            cur.scheduleStopId = '';
            cur.syncModalOpen = false;
            cur.rangeStart = '';
            cur.rangeEnd = '';
            cur.dayFilter = 'all';
            cur.savedMapView = null;
            clearCruiseState(targetTopicId, { notifyFrame: true });
            cur.boardRev = (cur.boardRev || 0) + 1;
            render(true);
            if (typeof toast === 'function') toast(`已删除方案「${targetTitle}」`);
          },
        });
      },
      deleteCurrentPlan() {
        this.confirmDeleteCurrentPlan();
      },
      async recompute() {
        const topicId = currentTopicId();
        const tripId = visibleTripIdFor(topicId);
        if (!tripId) return;
        await postJson('recompute', {
          topicId,
          tripId,
          refreshWeather: true,
        });
        if (typeof toast === 'function') toast('已刷新路线与天气');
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
        st.syncModalOpen = true;
        render(true);
        if (typeof toast === 'function') toast('已刷新手机地图链接、二维码与交付件');
      },
      toggleRouteStop({ stopId }) {
        const topicId = currentTopicId();
        const st = stateFor(topicId);
        if (st.selectedStopId === stopId) {
          st.selectedStopId = '';
        } else {
          st.selectedStopId = stopId || '';
          st.selectedDraftMarkerId = '';
          st.selectedDraftRouteId = '';
        }
        syncRouteSelectionDom(st.selectedStopId);
        syncDraftSelectionDom('', '');
        if (!postToActiveMapFrame({ type: 'travel-focus-stop', stopId: st.selectedStopId })) {
          render(true);
        }
      },
      toggleLeftHud() {
        const st = stateFor(currentTopicId());
        st.leftHudOpen = st.leftHudOpen === false;
        if (!st.leftHudOpen) st.planMenuOpen = false;
        render(true);
      },
      togglePlanMenu() {
        const st = stateFor(currentTopicId());
        st.planMenuOpen = !st.planMenuOpen;
        render(true);
      },
      toggleRightHud() {
        const st = stateFor(currentTopicId());
        st.rightHudOpen = st.rightHudOpen === false;
        render(true);
      },
      toggleFocusMode() {
        const topicId = currentTopicId();
        const st = stateFor(topicId);
        if (st.cruiseActive || cruisePendingWins.has(topicId)) clearCruiseState(topicId, { notifyFrame: true });
        st.focusMode = !st.focusMode;
        if (st.focusMode) st.planMenuOpen = false;
        render(true);
      },
      switchViewTab({ tab }) {
        if (!tab) return;
        const topicId = currentTopicId();
        const st = stateFor(topicId);
        if (tab !== 'map') clearCruiseState(topicId, { notifyFrame: true });
        st.scope = 'current';
        st.tab = tab;
        st.planMenuOpen = false;
        render(true);
      },
      switchViewScope({ scope }) {
        const topicId = currentTopicId();
        const st = stateFor(topicId);
        if (scope === 'all') clearCruiseState(topicId, { notifyFrame: true });
        st.scope = scope === 'all' ? 'all' : 'current';
        st.planMenuOpen = false;
        render(true);
      },
      setMapScope({ scope }) {
        const topicId = currentTopicId();
        const st = stateFor(topicId);
        const tripId = visibleTripIdFor(topicId);
        clearCruiseState(topicId, { notifyFrame: true });
        st.mapScopeTripId = tripId;
        st.savedMapView = null;
        st.rangeOpen = false;
        if (scope === 'day') {
          const formalDays = (st._board?.bundle?.days || []).filter((d) => d.dayIndex >= 1);
          const selStop = st.selectedStopId
            ? (st._board?.bundle?.stops || []).find((s) => s.id === st.selectedStopId)
            : null;
          const targetDay =
            (selStop && selStop.dayIndex >= 1 && formalDays.find((d) => d.dayIndex === selStop.dayIndex)) ||
            formalDays[0] ||
            null;
          if (targetDay?.date) {
            st.rangeStart = targetDay.date;
            st.rangeEnd = targetDay.date;
            st.dayFilter = 'all';
          } else if (targetDay) {
            st.rangeStart = '';
            st.rangeEnd = '';
            st.dayFilter = String(targetDay.dayIndex);
          }
          st.mapScope = 'day';
        } else {
          st.rangeStart = '';
          st.rangeEnd = '';
          st.rangePending = '';
          st.dayFilter = 'all';
          st.mapScope = scope === 'full' ? 'full' : 'main';
        }
        render(true);
      },
      stepFocusDay({ delta }) {
        const topicId = currentTopicId();
        const st = stateFor(topicId);
        const formalDays = (st._board?.bundle?.days || []).filter((d) => d.dayIndex >= 1);
        if (!formalDays.length) return;
        const visible = filterDaysByRange(formalDays, st);
        const curIdx = visible.length ? formalDays.findIndex((d) => d.dayIndex === visible[0].dayIndex) : 0;
        const nextIdx = Math.max(0, Math.min(formalDays.length - 1, (curIdx < 0 ? 0 : curIdx) + (Number(delta) || 0)));
        const nextDay = formalDays[nextIdx];
        if (!nextDay) return;
        st.savedMapView = null;
        clearCruiseState(topicId, { notifyFrame: true });
        if (nextDay.date) {
          st.rangeStart = nextDay.date;
          st.rangeEnd = nextDay.date;
          st.dayFilter = 'all';
        } else {
          st.rangeStart = '';
          st.rangeEnd = '';
          st.dayFilter = String(nextDay.dayIndex);
        }
        render(true);
      },
      toggleSkipStop({ stopId }) {
        if (!stopId) return;
        const topicId = currentTopicId();
        const st = stateFor(topicId);
        const tripId = visibleTripIdFor(topicId);
        if (!tripId) return;
        clearCruiseState(topicId, { notifyFrame: true });
        st.tempSkippedByTrip ||= Object.create(null);
        const cur = Array.isArray(st.tempSkippedByTrip[tripId]) ? [...st.tempSkippedByTrip[tripId]] : [];
        const idx = cur.indexOf(stopId);
        if (idx >= 0) cur.splice(idx, 1);
        else cur.push(stopId);
        st.tempSkippedByTrip[tripId] = cur;
        if (idx < 0 && st.selectedStopId === stopId) st.selectedStopId = '';
        render(true);
      },
      clearTempSkipped() {
        const topicId = currentTopicId();
        const st = stateFor(topicId);
        const tripId = visibleTripIdFor(topicId);
        if (!tripId || !st.tempSkippedByTrip) return;
        clearCruiseState(topicId, { notifyFrame: true });
        st.tempSkippedByTrip[tripId] = [];
        render(true);
      },
      startRouteCruise() {
        const topicId = currentTopicId();
        const st = stateFor(topicId);
        st.planMenuOpen = false;
        st.rangeOpen = false;
        const frameEl = getActiveMapFrame();
        if (!frameEl?.contentWindow) {
          clearCruiseState(topicId);
          render(true);
          return;
        }
        cruisePendingWins.set(topicId, frameEl.contentWindow);
        frameEl.contentWindow.postMessage({ type: 'travel-cruise-start' }, window.location.origin);
      },
      stopRouteCruise() {
        stopRouteCruise(currentTopicId());
      },
      focusDraftMarker({ markerId }) {
        const topicId = currentTopicId();
        const st = stateFor(topicId);
        st.showMapDrafts = true;
        st.selectedDraftMarkerId = markerId || '';
        st.selectedDraftRouteId = '';
        st.selectedStopId = '';
        syncRouteSelectionDom('');
        syncDraftSelectionDom(st.selectedDraftMarkerId, '');
        if (!postToActiveMapFrame({ type: 'travel-focus-draft', kind: 'marker', id: st.selectedDraftMarkerId })) {
          render(true);
        }
      },
      focusDraftRoute({ routeId }) {
        const topicId = currentTopicId();
        const st = stateFor(topicId);
        st.showMapDrafts = true;
        st.selectedDraftRouteId = routeId || '';
        st.selectedDraftMarkerId = '';
        st.selectedStopId = '';
        syncRouteSelectionDom('');
        syncDraftSelectionDom('', st.selectedDraftRouteId);
        if (!postToActiveMapFrame({ type: 'travel-focus-draft', kind: 'route', id: st.selectedDraftRouteId })) {
          render(true);
        }
      },
      promoteDraftMarker({ markerId }) {
        const topicId = currentTopicId();
        const st = stateFor(topicId);
        const marker = (st._board?.bundle?.draftMarkers || []).find((m) => m.id === markerId);
        const dlg = buildPromoteDraftMarkerDialog(marker);
        if (dlg) ui.dialog(dlg);
      },
      async removeDraftMarker({ markerId }) {
        const topicId = currentTopicId();
        const st = stateFor(topicId);
        const tripId = visibleTripIdFor(topicId);
        if (!tripId || !markerId) return;
        await postJson('draft-marker-remove', { topicId, tripId, markerId });
        if (st.selectedDraftMarkerId === markerId) st.selectedDraftMarkerId = '';
        if (typeof toast === 'function') toast('已移除候选预标记');
      },
      promoteDraftRoute({ routeId }) {
        const topicId = currentTopicId();
        const st = stateFor(topicId);
        const route = (st._board?.bundle?.draftRoutes || []).find((r) => r.id === routeId);
        const dlg = buildPromoteDraftRouteDialog(route);
        if (dlg) ui.dialog(dlg);
      },
      async removeDraftRoute({ routeId }) {
        const topicId = currentTopicId();
        const st = stateFor(topicId);
        const tripId = visibleTripIdFor(topicId);
        if (!tripId || !routeId) return;
        await postJson('draft-route-remove', { topicId, tripId, routeId });
        if (st.selectedDraftRouteId === routeId) st.selectedDraftRouteId = '';
        if (typeof toast === 'function') toast('已移除候选路线');
      },
      async clearDrafts() {
        const topicId = currentTopicId();
        const st = stateFor(topicId);
        const tripId = visibleTripIdFor(topicId);
        if (!tripId) return;
        await postJson('draft-clear', { topicId, tripId });
        st.selectedDraftMarkerId = '';
        st.selectedDraftRouteId = '';
        if (typeof toast === 'function') toast('已清空候选预标记');
      },
      pickScheduleImage() {
        const input = typeof document !== 'undefined' ? document.getElementById('tr-sd-img-file') : null;
        if (input && typeof input.click === 'function') input.click();
      },
      selectScheduleStop({ stopId }) {
        const topicId = currentTopicId();
        const st = stateFor(topicId);
        st.scheduleStopId = st.scheduleStopId === stopId ? '' : (stopId || '');
        render(true);
      },
      zoomTimelineIn() {
        const st = stateFor(currentTopicId());
        const cur = clampTimelineHourPx(st.tlHourPx || 100);
        const next = TIMELINE_ZOOM_LEVELS.find((lv) => lv > cur) ?? TIMELINE_ZOOM_MAX;
        if (next <= cur) return;
        snapshotTimelineScrollBeforeChange(st, 0);
        st.tlHourPx = next;
        render(true);
      },
      zoomTimelineOut() {
        const st = stateFor(currentTopicId());
        const cur = clampTimelineHourPx(st.tlHourPx || 100);
        const lower = TIMELINE_ZOOM_LEVELS.filter((lv) => lv < cur);
        const next = lower.length ? lower[lower.length - 1] : TIMELINE_ZOOM_MIN;
        if (next >= cur) return;
        snapshotTimelineScrollBeforeChange(st, 0);
        st.tlHourPx = next;
        render(true);
      },
      resetTimelineZoom() {
        const st = stateFor(currentTopicId());
        if (clampTimelineHourPx(st.tlHourPx || 100) === 100) return;
        snapshotTimelineScrollBeforeChange(st, 0);
        st.tlHourPx = 100;
        render(true);
      },
      toggleTimelineHourBand({ band } = {}) {
        if (!band) return;
        const topicId = currentTopicId();
        const st = stateFor(topicId);
        const tripId = st._board?.bundle?.trip?.id || st._board?.activeTripId || '';
        if (st.tlFoldTripId !== tripId) {
          st.tlFoldTripId = tripId;
          st.tlExpandedBands = [];
        }
        const key = String(band);
        const cur = Array.isArray(st.tlExpandedBands) ? [...st.tlExpandedBands] : [];
        const idx = cur.indexOf(key);
        if (idx >= 0) cur.splice(idx, 1);
        else cur.push(key);
        st.tlExpandedBands = cur;
        st.tlCollapseEmpty = true;
        render(true);
      },
      toggleTimelineCollapseAll({ mode } = {}) {
        const topicId = currentTopicId();
        const st = stateFor(topicId);
        const tripId = st._board?.bundle?.trip?.id || st._board?.activeTripId || '';
        st.tlFoldTripId = tripId;
        st.tlExpandedBands = [];
        if (mode === 'expand') st.tlCollapseEmpty = false;
        else if (mode === 'collapse') st.tlCollapseEmpty = true;
        else st.tlCollapseEmpty = st.tlCollapseEmpty === false;
        render(true);
      },
      closeScheduleDetail() {
        const topicId = currentTopicId();
        stateFor(topicId).scheduleStopId = '';
        render(true);
      },
      async saveScheduleDetail({ stopId }) {
        const topicId = currentTopicId();
        const bundle = stateFor(topicId)._board?.bundle;
        const stop = (bundle?.stops || []).find((s) => s.id === stopId);
        if (!stop) return;
        const tripId = stop.tripId || visibleTripIdFor(topicId);
        if (!tripId) return;

        const name = (document.getElementById('tr-sd-name')?.value || '').trim();
        if (!name) {
          if (typeof toast === 'function') toast('标题不能为空', null, 'warn');
          return;
        }
        const shortLabelEl = document.getElementById('tr-sd-short-label');
        const shortLabel = shortLabelEl ? (shortLabelEl.value || '').trim() || null : undefined;
        const date = (document.getElementById('tr-sd-date')?.value || '').trim() || null;
        const startTime = (document.getElementById('tr-sd-start')?.value || '').trim() || null;
        const endTime = (document.getElementById('tr-sd-end')?.value || '').trim() || null;
        const notes = (document.getElementById('tr-sd-notes')?.value || '').trim() || null;

        await postJson('stop', {
          topicId,
          tripId,
          id: stop.id,
          ...(date ? { date } : { dayIndex: stop.dayIndex }),
          kind: stop.kind,
          name,
          ...(shortLabel !== undefined ? { shortLabel } : {}),
          startTime,
          endTime,
          notes,
        });
        if (typeof toast === 'function') toast('已保存');
      },
      setSyncMap({ provider }) {
        const topicId = currentTopicId();
        stateFor(topicId).syncMapProvider = provider === 'google' ? 'google' : 'amap';
        render(true);
      },
      async removeStop({ stopId }) {
        const topicId = currentTopicId();
        const stops = stateFor(topicId)._board?.bundle?.stops || [];
        const stop = stops.find((s) => s.id === stopId);
        const tripId = stop?.tripId || visibleTripIdFor(topicId);
        if (!tripId) return;
        await postJson('stop-remove', { topicId, tripId, stopId, recomputeAdjacent: stop?.kind !== 'prep' });
        const st = stateFor(topicId);
        if (st.selectedStopId === stopId) st.selectedStopId = '';
        if (st.expandedRouteStopId === stopId) st.expandedRouteStopId = '';
        if (st.scheduleStopId === stopId) st.scheduleStopId = '';
        if (typeof toast === 'function') toast('已删除');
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
          title: '编辑准备事项',
          ok: '保存',
          fields: [
            { id: 'tr-pe-text', label: '事项内容', req: true, value: item.text || '' },
          ],
          on: async () => {
            const text = (val('tr-pe-text') || '').trim();
            if (!text) throw new Error('事项内容不能为空');
            await postJson('prep', {
              topicId,
              tripId,
              id: item.id,
              text,
            });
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
        st.planMenuOpen = false;
        clearCruiseState(topicId, { notifyFrame: true });
        st.selectedStopId = '';
        st.selectedDraftMarkerId = '';
        st.selectedDraftRouteId = '';
        st.expandedRouteStopId = '';
        st.scheduleStopId = '';
        st.rangeStart = '';
        st.rangeEnd = '';
        st.rangeStep = 0;
        st.rangeOpen = false;
        st.dayFilter = 'all';
        st.syncMapProvider = '';
        st.savedMapView = null;
        st.boardRev = (st.boardRev || 0) + 1;
        render(true);
      },
      selectDayFallback(e) {
        const topicId = currentTopicId();
        const st = stateFor(topicId);
        st.dayFilter = (e?.target?.value ?? 'all').trim() || 'all';
        st.rangeStart = '';
        st.rangeEnd = '';
        st.savedMapView = null;
        clearCruiseState(topicId, { notifyFrame: true });
        render(true);
      },
    },
  };
}
