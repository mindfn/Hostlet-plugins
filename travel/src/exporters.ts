import { convertPoint, convertPolyline, decodePolyline, haversineMeters } from './geo.ts';
import {
  describeTimezoneShift,
  formatDistanceKm,
  formatDurationZh,
  formatUtcOffset,
  isLegActiveInOrder,
  modeLabelZh,
  orderAllDayIndexes,
  orderTravelDayIndexes,
  referenceDateFromLocal,
  stopKindLabelZh,
  type NavLinkEntry,
  type StopKind,
  type TransportMode,
  type TripBundle,
  type TripStop,
} from './model.ts';
import { buildAmapNavUrl } from './providers/amap.ts';
import { buildGoogleMapsNavUrl, MAX_GOOGLE_MOBILE_WAYPOINTS } from './providers/google.ts';

function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

const KML_STYLE_COLORS: Record<StopKind, string> = {
  origin: 'ff2563eb',
  return: 'ff2563eb',
  sight: 'ff0ea5e9',
  food: 'fff97316',
  lodging: 'ff8b5cf6',
  supply: 'ff10b981',
  transit_hub: 'ff6366f1',
  waypoint: 'ff64748b',
  prep: 'ffec4899',
};

const DAY_LINE_COLORS = ['ff2563eb', 'ff059669', 'ffd97706', 'ffdc2626', 'ff7c3aed', 'ff0891b2'];

function stopDescriptionLines(stop: TripStop): string[] {
  const lines: string[] = [];
  lines.push(`分类：${stopKindLabelZh(stop.kind)}`);
  if (stop.city) lines.push(`城市：${stop.city}`);
  if (stop.startTime || stop.endTime || stop.timeSlot) {
    const t = [stop.startTime, stop.endTime].filter(Boolean).join('–') || stop.timeSlot || '';
    lines.push(`当地时间：${t} (${stop.timezone})`);
  }
  if (stop.elevationM != null) lines.push(`海拔：${stop.elevationM} m`);
  if (stop.poi?.address) lines.push(`地址：${stop.poi.address}`);
  if (stop.poi?.openingHours) lines.push(`营业时间：${stop.poi.openingHours}`);
  if (stop.bookingNote) lines.push(`预约/停车：${stop.bookingNote}`);
  if (stop.riskNote) lines.push(`风险提醒：${stop.riskNote}`);
  if (stop.notes) lines.push(`备注：${stop.notes}`);
  if (stop.alternatives.length > 0) {
    lines.push(`备选方案：${stop.alternatives.map((a) => `${a.name}（${a.reason}）`).join('；')}`);
  }
  return lines;
}

/** Generate Google My Maps compatible KML (WGS-84) with day Folders, styled Placemarks, and route LineStrings. */
export function buildKml(bundle: TripBundle): string {
  const { trip, days, stops, legs } = bundle;
  const styles = (Object.keys(KML_STYLE_COLORS) as StopKind[])
    .map(
      (kind) =>
        `  <Style id="pin-${kind}"><IconStyle><color>${KML_STYLE_COLORS[kind]}</color><scale>1.1</scale></IconStyle></Style>`,
    )
    .concat(
      DAY_LINE_COLORS.map(
        (color, idx) =>
          `  <Style id="line-day-${idx}"><LineStyle><color>${color}</color><width>4</width></LineStyle></Style>`,
      ),
    )
    .join('\n');

  const stopMap = new Map(stops.map((s) => [s.id, s]));
  const folders: string[] = [];

  // Only emit standalone anchor folder when origin/return aren't already materialized as day stops
  const anchors: string[] = [];
  if (trip.origin.coord && !stops.some((s) => s.kind === 'origin' && s.status !== 'skipped')) {
    const w = convertPoint(trip.origin.coord, 'wgs84');
    anchors.push(`    <Placemark>
      <name>${escapeXml(`出发点：${trip.origin.name}`)}</name>
      <description>${escapeXml(`城市：${trip.origin.city}\n时区：${trip.origin.timezone}`)}</description>
      <styleUrl>#pin-origin</styleUrl>
      <Point><coordinates>${w.lng},${w.lat},0</coordinates></Point>
    </Placemark>`);
  }
  if (trip.returnPoint?.coord && !stops.some((s) => s.kind === 'return' && s.status !== 'skipped')) {
    const w = convertPoint(trip.returnPoint.coord, 'wgs84');
    anchors.push(`    <Placemark>
      <name>${escapeXml(`返程点：${trip.returnPoint.name}`)}</name>
      <description>${escapeXml(`城市：${trip.returnPoint.city}\n时区：${trip.returnPoint.timezone}`)}</description>
      <styleUrl>#pin-return</styleUrl>
      <Point><coordinates>${w.lng},${w.lat},0</coordinates></Point>
    </Placemark>`);
  }
  if (anchors.length > 0) {
    folders.push(`  <Folder>\n    <name>出发与返程点</name>\n${anchors.join('\n')}\n  </Folder>`);
  }

  const dayIndexes = orderTravelDayIndexes(
    days,
    stops.filter((s) => s.kind !== 'prep').map((s) => s.dayIndex),
  );
  for (const dayIndex of dayIndexes) {
    const day = days.find((d) => d.dayIndex === dayIndex);
    const dayStops = stops.filter((s) => s.dayIndex === dayIndex && s.kind !== 'prep' && s.status !== 'skipped');
    const dayLegs = legs.filter((l) => l.dayIndex === dayIndex && isLegActiveInOrder(l, days, stops));
    const items: string[] = [];

    dayStops.forEach((s, idx) => {
      if (!s.coord) return;
      const w = convertPoint(s.coord, 'wgs84');
      items.push(`    <Placemark>
      <name>${escapeXml(`D${dayIndex}-${idx + 1} ${s.name}`)}</name>
      <description>${escapeXml(stopDescriptionLines(s).join('\n'))}</description>
      <styleUrl>#pin-${s.kind}</styleUrl>
      <Point><coordinates>${w.lng},${w.lat},${s.elevationM ?? 0}</coordinates></Point>
    </Placemark>`);
    });

    for (const leg of dayLegs) {
      let pts: [number, number][] = [];
      if (leg.polyline) {
        pts = convertPolyline(leg.polyline, leg.polylineCrs ?? 'wgs84', 'wgs84');
      } else {
        const a = stopMap.get(leg.fromStopId)?.coord;
        const b = stopMap.get(leg.toStopId)?.coord;
        if (a && b) {
          const wa = convertPoint(a, 'wgs84');
          const wb = convertPoint(b, 'wgs84');
          pts = [
            [wa.lat, wa.lng],
            [wb.lat, wb.lng],
          ];
        }
      }
      if (pts.length < 2) continue;
      const fromName = stopMap.get(leg.fromStopId)?.name ?? leg.fromStopId;
      const toName = stopMap.get(leg.toStopId)?.name ?? leg.toStopId;
      const coordText = pts.map(([lat, lng]) => `${lng},${lat},0`).join(' ');
      items.push(`    <Placemark>
      <name>${escapeXml(`${fromName} → ${toName} (${modeLabelZh(leg.mode)})`)}</name>
      <description>${escapeXml(`${formatDistanceKm(leg.distanceMeters)} · ${formatDurationZh(leg.durationSeconds)} · ${leg.routeSummary ?? ''}`)}</description>
      <styleUrl>#line-day-${(dayIndex - 1) % DAY_LINE_COLORS.length}</styleUrl>
      <LineString><tessellate>1</tessellate><coordinates>${coordText}</coordinates></LineString>
    </Placemark>`);
    }

    const folderTitle = day?.title ? `Day ${dayIndex} · ${day.title}` : `Day ${dayIndex}`;
    folders.push(`  <Folder>\n    <name>${escapeXml(folderTitle)}</name>\n${items.join('\n')}\n  </Folder>`);
  }

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<kml xmlns="http://www.opengis.net/kml/2.2">',
    '<Document>',
    `  <name>${escapeXml(trip.title)}</name>`,
    `  <description>${escapeXml(`出发点：${trip.origin.name} (${trip.origin.timezone}) · 主时区：${trip.homeTimezone}`)}</description>`,
    styles,
    ...folders,
    '</Document>',
    '</kml>',
    '',
  ].join('\n');
}

/** Generate standard GPX 1.1 file (WGS-84) with waypoints and per-day tracks. */
export function buildGpx(bundle: TripBundle): string {
  const { trip, days, stops, legs } = bundle;
  const dayIndexes = orderTravelDayIndexes(days, [
    ...stops.filter((s) => s.kind !== 'prep').map((s) => s.dayIndex),
    ...legs.map((l) => l.dayIndex),
  ]);
  const wpts: string[] = [];
  for (const dayIndex of dayIndexes) {
    for (const s of stops) {
      if (s.dayIndex !== dayIndex || s.kind === 'prep' || !s.coord || s.status === 'skipped') continue;
      const w = convertPoint(s.coord, 'wgs84');
      wpts.push(`  <wpt lat="${w.lat}" lon="${w.lng}">
    ${s.elevationM != null ? `<ele>${s.elevationM}</ele>` : ''}
    <name>${escapeXml(`D${s.dayIndex} ${s.name}`)}</name>
    <desc>${escapeXml(stopDescriptionLines(s).join(' | '))}</desc>
    <type>${escapeXml(s.kind)}</type>
  </wpt>`);
    }
  }

  const trks: string[] = [];
  for (const dayIndex of dayIndexes) {
    const dayLegs = legs.filter((l) => l.dayIndex === dayIndex && isLegActiveInOrder(l, days, stops));
    const segs: string[] = [];
    for (const leg of dayLegs) {
      const pts = leg.polyline ? convertPolyline(leg.polyline, leg.polylineCrs ?? 'wgs84', 'wgs84') : [];
      if (pts.length < 2) continue;
      segs.push(
        '    <trkseg>\n' +
          pts.map(([lat, lng]) => `      <trkpt lat="${lat}" lon="${lng}" />`).join('\n') +
          '\n    </trkseg>',
      );
    }
    if (segs.length > 0) {
      trks.push(`  <trk>\n    <name>${escapeXml(`Day ${dayIndex}`)}</name>\n${segs.join('\n')}\n  </trk>`);
    }
  }

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="Hostlet Travel Plugin" xmlns="http://www.topografix.com/GPX/1/1">',
    `  <metadata><name>${escapeXml(trip.title)}</name></metadata>`,
    ...wpts,
    ...trks,
    '</gpx>',
    '',
  ].join('\n');
}

interface NavEdge {
  from: TripStop;
  to: TripStop;
  mode: TransportMode;
  avoidHighways: boolean;
}

/**
 * Build complete multi-mode navigation links per day:
 * - Respects EVERY leg's actual transport mode & avoidHighways setting (instead of forcing trip.primaryMode)
 * - Google Maps: merges consecutive same-mode navigable edges (max 9 waypoints per URL), skipping flights
 * - Amap: respects `uri.amap.com/navigation` limits (1 `via` point only in `car` mode) by chaining
 *   complete segments so ZERO intermediate stops are ever dropped!
 */
export function buildDayNavLinks(bundle: TripBundle): {
  googleDayUrls: NavLinkEntry[];
  amapDayUrls: NavLinkEntry[];
} {
  const { trip, days, stops, legs } = bundle;
  const stopMap = new Map(stops.map((s) => [s.id, s]));
  const legByPair = new Map(legs.map((l) => [`${l.fromStopId}->${l.toStopId}`, l]));
  const dayIndexes = orderTravelDayIndexes(
    days,
    stops.filter((s) => s.kind !== 'prep').map((s) => s.dayIndex),
  );

  const googleDayUrls: NavLinkEntry[] = [];
  const amapDayUrls: NavLinkEntry[] = [];

  for (let pos = 0; pos < dayIndexes.length; pos++) {
    const dayIndex = dayIndexes[pos]!;
    const dayStops = stops.filter((s) => s.dayIndex === dayIndex && s.kind !== 'prep' && s.status !== 'skipped' && s.coord);
    const dayLegs = legs.filter((l) => l.dayIndex === dayIndex);

    // Build ordered edge sequence for this day (including any inter-day opening leg targeting dayStops[0]).
    // Never emit an obsolete non-manual cross-day leg if the canonical preceding day has changed;
    // when no fresh stored opening leg exists yet (e.g. direct sync after date edit), synthesize from the canonical predecessor.
    const edges: NavEdge[] = [];
    const seenPairs = new Set<string>();

    if (dayStops.length > 0 && dayStops[0]!.kind !== 'origin') {
      const todayFirst = dayStops[0]!;
      const prevDayStops =
        pos > 0
          ? stops.filter((s) => s.dayIndex === dayIndexes[pos - 1]! && s.kind !== 'prep' && s.status !== 'skipped' && s.coord)
          : [];
      const expectedPrevLast = prevDayStops[prevDayStops.length - 1];
      if (expectedPrevLast?.coord && todayFirst.coord) {
        // Match ONLY a stored leg (auto or manual) connecting the current canonical predecessor -> todayFirst.
        // Retained obsolete/backward cross-day manual legs remain stored for editing but never hijack active navigation.
        const activeOpening = legByPair.get(`${expectedPrevLast.id}->${todayFirst.id}`);
        if (activeOpening) {
          edges.push({
            from: expectedPrevLast,
            to: todayFirst,
            mode: activeOpening.mode,
            avoidHighways: !!activeOpening.avoidHighways,
          });
          seenPairs.add(`${expectedPrevLast.id}->${todayFirst.id}`);
        } else if (haversineMeters(expectedPrevLast.coord, todayFirst.coord) >= 50) {
          const mode = trip.primaryMode;
          edges.push({
            from: expectedPrevLast,
            to: todayFirst,
            mode,
            avoidHighways: mode === 'motorcycle',
          });
          seenPairs.add(`${expectedPrevLast.id}->${todayFirst.id}`);
        }
      }
    }

    for (let i = 0; i < dayStops.length - 1; i++) {
      const from = dayStops[i]!;
      const to = dayStops[i + 1]!;
      const key = `${from.id}->${to.id}`;
      if (seenPairs.has(key)) continue;
      seenPairs.add(key);
      const leg = legByPair.get(key);
      const mode = leg?.mode ?? trip.primaryMode;
      edges.push({
        from,
        to,
        mode,
        avoidHighways: leg ? !!leg.avoidHighways : mode === 'motorcycle',
      });
    }

    const navigableEdges = edges.filter((e) => e.mode !== 'flight');
    if (navigableEdges.length === 0) continue;

    // 1. Google Maps: group contiguous runs with identical mode, avoidHighways, & chain continuity
    // Enforce Google Maps URLs mobile browser waypoint cap (max 3 waypoints = 5 stops per link)
    const googleRuns: { mode: TransportMode; avoidHighways: boolean; stops: TripStop[] }[] = [];
    for (const edge of navigableEdges) {
      const lastRun = googleRuns[googleRuns.length - 1];
      if (
        lastRun &&
        lastRun.mode === edge.mode &&
        lastRun.avoidHighways === edge.avoidHighways &&
        lastRun.stops[lastRun.stops.length - 1]?.id === edge.from.id
      ) {
        lastRun.stops.push(edge.to);
      } else {
        googleRuns.push({ mode: edge.mode, avoidHighways: edge.avoidHighways, stops: [edge.from, edge.to] });
      }
    }

    for (const run of googleRuns) {
      // Google Maps transit URLs do not support multi-waypoints; mobile browsers allow max 3 waypoints (5 stops)
      const maxStopsPerLink = run.mode === 'transit' ? 2 : MAX_GOOGLE_MOBILE_WAYPOINTS + 2;
      const step = maxStopsPerLink - 1;
      for (let start = 0; start < run.stops.length - 1; start += step) {
        const slice = run.stops.slice(start, Math.min(run.stops.length, start + maxStopsPerLink));
        if (slice.length < 2) break;
        const first = slice[0]!;
        const last = slice[slice.length - 1]!;
        const mid = slice.slice(1, -1).map((s) => s.coord!);
        const avoidTag = run.avoidHighways && (run.mode === 'drive' || run.mode === 'motorcycle') ? '·避高速' : '';
        googleDayUrls.push({
          dayIndex,
          mode: run.mode,
          label: `Day ${dayIndex} [${modeLabelZh(run.mode)}${avoidTag}] ${first.name} → ${last.name}${slice.length > 2 ? `（经 ${slice.length - 2} 站）` : ''}`,
          url: buildGoogleMapsNavUrl({
            origin: first.coord!,
            destination: last.coord!,
            waypoints: mid,
            mode: run.mode,
            avoidHighways: run.avoidHighways,
          }),
        });
      }
    }

    // 2. Amap: complete chained segments covering every stop!
    // `uri.amap.com/navigation` supports `via` (max 1) ONLY in car mode (drive/motorcycle).
    let idx = 0;
    while (idx < navigableEdges.length) {
      const e1 = navigableEdges[idx]!;
      const e2 = navigableEdges[idx + 1];
      const isCar1 = e1.mode === 'drive' || e1.mode === 'motorcycle';
      const canPairVia =
        isCar1 &&
        e2 &&
        e2.mode === e1.mode &&
        e2.avoidHighways === e1.avoidHighways &&
        e1.to.id === e2.from.id;

      if (canPairVia) {
        amapDayUrls.push({
          dayIndex,
          mode: e1.mode,
          label: `Day ${dayIndex} [${modeLabelZh(e1.mode)}] ${e1.from.name} → 经 ${e1.to.name} → ${e2.to.name}`,
          url: buildAmapNavUrl({
            from: { coord: e1.from.coord!, name: e1.from.name },
            via: { coord: e1.to.coord!, name: e1.to.name },
            to: { coord: e2.to.coord!, name: e2.to.name },
            mode: e1.mode,
            avoidHighways: e1.avoidHighways,
          }),
        });
        idx += 2;
      } else {
        amapDayUrls.push({
          dayIndex,
          mode: e1.mode,
          label: `Day ${dayIndex} [${modeLabelZh(e1.mode)}] ${e1.from.name} → ${e1.to.name}`,
          url: buildAmapNavUrl({
            from: { coord: e1.from.coord!, name: e1.from.name },
            to: { coord: e1.to.coord!, name: e1.to.name },
            mode: e1.mode,
            avoidHighways: e1.avoidHighways,
          }),
        });
        idx += 1;
      }
    }
  }

  return { googleDayUrls, amapDayUrls };
}

/** Generate human-readable Markdown itinerary synced into the trip topic's `artifacts/plans/<tripId>/itinerary.md`. */
export function buildItineraryMarkdown(bundle: TripBundle): string {
  const { trip, days, stops, legs, stats, checklist } = bundle;
  const stopMap = new Map(stops.map((s) => [s.id, s]));
  const lines: string[] = [];

  lines.push(`# ${trip.title}`);
  lines.push('');
  const refStart = referenceDateFromLocal(trip.startDate);
  lines.push(`- **出发点**：${trip.origin.name}（${trip.origin.city} · \`${trip.origin.timezone}\` ${formatUtcOffset(trip.origin.timezone, refStart)}）`);
  if (trip.returnPoint) {
    lines.push(`- **返程点**：${trip.returnPoint.name}（${trip.returnPoint.city} · \`${trip.returnPoint.timezone}\`）`);
  }
  lines.push(`- **主时区**：\`${trip.homeTimezone}\`${stats.hasCrossTimezone ? `（跨时区行程：${stats.timezones.join(' / ')}）` : ''}`);
  if (trip.startDate) {
    lines.push(`- **出行日期**：${trip.startDate}${trip.endDate ? ` ~ ${trip.endDate}` : ''}`);
  }
  lines.push(
    `- **行程总览**：${stats.totalDays} 天 · ${stats.totalStops} 个点位 · 累计交通 ${formatDistanceKm(stats.totalDistanceMeters)} / ${formatDurationZh(stats.totalDurationSeconds)} · 估算费用 ${trip.currency} ${Math.round(stats.estimatedCost)}`,
  );
  if (trip.gearAndSafetyNotes) {
    lines.push(`- **装备与安全总注**：${trip.gearAndSafetyNotes}`);
  }
  lines.push('');

  if (trip.phoneSync) {
    lines.push('## 手机端地图同步');
    lines.push('');
    if (trip.phoneSync.amapPersonalMapUrl) {
      lines.push(`- **高德个人专属地图**：[打开高德 App 专属地图](${trip.phoneSync.amapPersonalMapUrl})（二维码见 \`${trip.phoneSync.amapQrFile ?? `artifacts/plans/${trip.id}/amap-personal-map-qr.svg`}\`）`);
    } else if (trip.phoneSync.amapNote) {
      lines.push(`- **高德同步说明**：${trip.phoneSync.amapNote}`);
    }
    if (trip.phoneSync.kmlFile) lines.push(`- **Google My Maps 路书**：\`${trip.phoneSync.kmlFile}\``);
    if (trip.phoneSync.gpxFile) lines.push(`- **GPX 轨迹**：\`${trip.phoneSync.gpxFile}\``);
    for (const a of trip.phoneSync.amapDayUrls ?? []) {
      lines.push(`- **高德 ${a.label}**：[一键导航](${a.url})`);
    }
    for (const g of trip.phoneSync.googleDayUrls ?? []) {
      lines.push(`- **Google ${g.label}**：[一键打开导航](${g.url})`);
    }
    lines.push('');
  }

  lines.push('## 每日行程总表');
  lines.push('');
  const dayIndexes = orderAllDayIndexes(
    days,
    stops.map((s) => s.dayIndex),
  );
  for (const dayIndex of dayIndexes) {
    const day = days.find((d) => d.dayIndex === dayIndex);
    const dayStops = stops.filter((s) => s.dayIndex === dayIndex);
    const dayLegs = legs.filter((l) => l.dayIndex === dayIndex && isLegActiveInOrder(l, days, stops));
    const heading = [
      dayIndex >= 1 ? `### Day ${dayIndex}` : '### 行前筹备',
      day?.date ? `(${day.date})` : '',
      day?.title ? `· ${day.title}` : '',
    ]
      .filter(Boolean)
      .join(' ');
    lines.push(heading);
    const meta: string[] = [];
    if (day?.timezone) meta.push(`时区：\`${day.timezone}\``);
    if (day?.cities.length) meta.push(`城市：${day.cities.join(' → ')}`);
    if (day?.physicalLoad) meta.push(`体能负荷：${day.physicalLoad}`);
    if (day?.weather) meta.push(`天气：${day.weather.summary}`);
    if (meta.length) lines.push(`> ${meta.join(' ｜ ')}`);
    if (day?.environmentNotes) lines.push(`> 环境与路况：${day.environmentNotes}`);
    if (day?.safetyNotes) lines.push(`> 安全与应急：${day.safetyNotes}`);
    lines.push('');

    lines.push('| 顺序 | 当地时间 | 点位 | 分类 | 海拔/预算 | 预约与风险提示 |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    dayStops.forEach((s, idx) => {
      const timeText = [s.startTime, s.endTime].filter(Boolean).join('–') || s.timeSlot || '—';
      const tzTag = s.timezone !== trip.homeTimezone ? ` (${s.timezone})` : '';
      const metaCol = [
        s.elevationM != null ? `${s.elevationM}m` : '',
        s.costEstimate != null ? `${trip.currency} ${s.costEstimate}` : '',
      ]
        .filter(Boolean)
        .join(' / ') || '—';
      const notesCol = [s.bookingNote, s.riskNote, s.alternatives.length ? `备选：${s.alternatives.map((a) => a.name).join('/')}` : '']
        .filter(Boolean)
        .join('；') || '—';
      lines.push(`| ${idx + 1} | ${timeText}${tzTag} | ${s.name} | ${stopKindLabelZh(s.kind)} | ${metaCol} | ${notesCol} |`);
    });
    lines.push('');

    if (dayLegs.length > 0) {
      lines.push('**点间交通衔接：**');
      for (const l of dayLegs) {
        const from = stopMap.get(l.fromStopId)?.name ?? l.fromStopId;
        const to = stopMap.get(l.toStopId)?.name ?? l.toStopId;
        const shift = describeTimezoneShift(l.departureTimezone, l.arrivalTimezone, {
          departureLocal: l.departureLocalTime,
          arrivalLocal: l.arrivalLocalTime,
          fallbackDate: day?.date || trip.startDate,
        });
        const parts = [
          `**${from} → ${to}**`,
          modeLabelZh(l.mode),
          formatDistanceKm(l.distanceMeters),
          formatDurationZh(l.durationSeconds),
          l.transitDetails?.lineOrNumber ? `班次：${l.transitDetails.lineOrNumber}` : '',
          l.departureLocalTime ? `出发 ${l.departureLocalTime}${l.departureTimezone ? ` (${l.departureTimezone})` : ''}` : '',
          l.arrivalLocalTime ? `到达 ${l.arrivalLocalTime}${l.arrivalTimezone ? ` (${l.arrivalTimezone})` : ''}` : '',
          shift ?? '',
          l.transferBufferMinutes != null ? `换乘缓冲 ${l.transferBufferMinutes} 分钟` : '',
          l.routeSummary ?? '',
          l.navUrl ? `[导航](${l.navUrl})` : '',
        ].filter(Boolean);
        lines.push(`- ${parts.join(' · ')}`);
        for (const w of l.warnings) lines.push(`  - ⚠️ ${w}`);
      }
      lines.push('');
    }
  }

  lines.push('## 8 维度核对');
  lines.push('');
  for (const item of checklist) {
    const icon = item.status === 'ok' ? '✅' : item.status === 'warn' ? '⚠️' : '❌';
    lines.push(`- ${icon} **${item.label}**：${item.summary}`);
  }
  lines.push('');
  if (bundle.prepItems && bundle.prepItems.length > 0) {
    lines.push('## 行前准备清单');
    lines.push('');
    for (const p of bundle.prepItems) {
      lines.push(`- [${p.done ? 'x' : ' '}] ${p.text}${p.note ? `（${p.note}）` : ''}`);
    }
    lines.push('');
  }
  lines.push(`> 由 Hostlet 旅行与地图规划插件自动同步（版本 v${trip.version}）`);
  lines.push('');
  return lines.join('\n');
}

export function extractLegWgs84Points(bundle: TripBundle): Record<string, [number, number][]> {
  const stopMap = new Map(bundle.stops.map((s) => [s.id, s]));
  const out: Record<string, [number, number][]> = {};
  for (const leg of bundle.legs) {
    if (leg.polyline) {
      out[leg.id] = convertPolyline(leg.polyline, leg.polylineCrs ?? 'wgs84', 'wgs84');
    } else {
      const a = stopMap.get(leg.fromStopId)?.coord;
      const b = stopMap.get(leg.toStopId)?.coord;
      if (a && b) {
        const wa = convertPoint(a, 'wgs84');
        const wb = convertPoint(b, 'wgs84');
        out[leg.id] = [
          [wa.lat, wa.lng],
          [wb.lat, wb.lng],
        ];
      }
    }
  }
  return out;
}

export function extractLegGcj02Points(bundle: TripBundle): Record<string, [number, number][]> {
  const stopMap = new Map(bundle.stops.map((s) => [s.id, s]));
  const out: Record<string, [number, number][]> = {};
  for (const leg of bundle.legs) {
    if (leg.polyline) {
      out[leg.id] = convertPolyline(leg.polyline, leg.polylineCrs ?? 'wgs84', 'gcj02');
    } else {
      const a = stopMap.get(leg.fromStopId)?.coord;
      const b = stopMap.get(leg.toStopId)?.coord;
      if (a && b) {
        const ga = convertPoint(a, 'gcj02');
        const gb = convertPoint(b, 'gcj02');
        out[leg.id] = [
          [ga.lat, ga.lng],
          [gb.lat, gb.lng],
        ];
      }
    }
  }
  return out;
}

export { decodePolyline };
