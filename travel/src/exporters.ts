import { convertPoint, convertPolyline, decodePolyline } from './geo.ts';
import {
  describeTimezoneShift,
  formatDistanceKm,
  formatDurationZh,
  formatUtcOffset,
  modeLabelZh,
  stopKindLabelZh,
  type StopKind,
  type TripBundle,
  type TripStop,
} from './model.ts';
import { buildAmapNavUrl } from './providers/amap.ts';
import { buildGoogleMapsNavUrl } from './providers/google.ts';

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

  // Origin & return folder if coordinates exist
  const anchors: string[] = [];
  if (trip.origin.coord) {
    const w = convertPoint(trip.origin.coord, 'wgs84');
    anchors.push(`    <Placemark>
      <name>${escapeXml(`出发点：${trip.origin.name}`)}</name>
      <description>${escapeXml(`城市：${trip.origin.city}\n时区：${trip.origin.timezone}`)}</description>
      <styleUrl>#pin-origin</styleUrl>
      <Point><coordinates>${w.lng},${w.lat},0</coordinates></Point>
    </Placemark>`);
  }
  if (trip.returnPoint?.coord) {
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

  const dayIndexes = Array.from(new Set([...days.map((d) => d.dayIndex), ...stops.map((s) => s.dayIndex)])).sort((a, b) => a - b);
  for (const dayIndex of dayIndexes) {
    const day = days.find((d) => d.dayIndex === dayIndex);
    const dayStops = stops.filter((s) => s.dayIndex === dayIndex && s.status !== 'skipped');
    const dayLegs = legs.filter((l) => l.dayIndex === dayIndex);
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
  const wpts: string[] = [];
  for (const s of stops) {
    if (!s.coord || s.status === 'skipped') continue;
    const w = convertPoint(s.coord, 'wgs84');
    wpts.push(`  <wpt lat="${w.lat}" lon="${w.lng}">
    ${s.elevationM != null ? `<ele>${s.elevationM}</ele>` : ''}
    <name>${escapeXml(`D${s.dayIndex} ${s.name}`)}</name>
    <desc>${escapeXml(stopDescriptionLines(s).join(' | '))}</desc>
    <type>${escapeXml(s.kind)}</type>
  </wpt>`);
  }

  const trks: string[] = [];
  const dayIndexes = Array.from(new Set([...days.map((d) => d.dayIndex), ...legs.map((l) => l.dayIndex)])).sort((a, b) => a - b);
  for (const dayIndex of dayIndexes) {
    const dayLegs = legs.filter((l) => l.dayIndex === dayIndex);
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

/** Build per-day Google Maps & Amap multi-stop quick links. */
export function buildDayNavLinks(bundle: TripBundle): {
  googleDayUrls: { dayIndex: number; label: string; url: string }[];
  amapDayUrls: { dayIndex: number; label: string; url: string }[];
} {
  const { trip, days, stops } = bundle;
  const dayIndexes = Array.from(new Set([...days.map((d) => d.dayIndex), ...stops.map((s) => s.dayIndex)])).sort((a, b) => a - b);
  const googleDayUrls: { dayIndex: number; label: string; url: string }[] = [];
  const amapDayUrls: { dayIndex: number; label: string; url: string }[] = [];

  for (const dayIndex of dayIndexes) {
    const pts = stops.filter((s) => s.dayIndex === dayIndex && s.status !== 'skipped' && s.coord);
    if (pts.length < 2) continue;
    // Chunk Google Maps URLs by 11 stops (origin + 9 waypoints + destination)
    for (let start = 0; start < pts.length - 1; start += 10) {
      const slice = pts.slice(start, Math.min(pts.length, start + 11));
      if (slice.length < 2) break;
      const first = slice[0]!;
      const last = slice[slice.length - 1]!;
      const mid = slice.slice(1, -1).map((s) => s.coord!);
      googleDayUrls.push({
        dayIndex,
        label: pts.length > 11 ? `Day ${dayIndex} (${start + 1}→${start + slice.length})` : `Day ${dayIndex} 全程`,
        url: buildGoogleMapsNavUrl({
          origin: first.coord!,
          destination: last.coord!,
          waypoints: mid,
          mode: trip.primaryMode,
        }),
      });
    }
    const first = pts[0]!;
    const last = pts[pts.length - 1]!;
    amapDayUrls.push({
      dayIndex,
      label: `Day ${dayIndex} (${first.name} → ${last.name})`,
      url: buildAmapNavUrl({
        from: { coord: first.coord!, name: first.name },
        to: { coord: last.coord!, name: last.name },
        via: pts.length >= 3 ? { coord: pts[1]!.coord!, name: pts[1]!.name } : undefined,
        mode: trip.primaryMode,
        avoidHighways: trip.primaryMode === 'motorcycle',
      }),
    });
  }
  return { googleDayUrls, amapDayUrls };
}

/** Generate human-readable Markdown itinerary synced into the trip topic's `files/itinerary.md`. */
export function buildItineraryMarkdown(bundle: TripBundle): string {
  const { trip, days, stops, legs, stats, checklist } = bundle;
  const stopMap = new Map(stops.map((s) => [s.id, s]));
  const lines: string[] = [];

  lines.push(`# ${trip.title}`);
  lines.push('');
  lines.push(`- **出发点**：${trip.origin.name}（${trip.origin.city} · \`${trip.origin.timezone}\` ${formatUtcOffset(trip.origin.timezone)}）`);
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
      lines.push(`- **高德个人专属地图**：[打开高德 App 专属地图](${trip.phoneSync.amapPersonalMapUrl})（二维码见 \`${trip.phoneSync.amapQrFile ?? 'files/amap-personal-map-qr.svg'}\`）`);
    } else if (trip.phoneSync.amapNote) {
      lines.push(`- **高德同步说明**：${trip.phoneSync.amapNote}`);
    }
    if (trip.phoneSync.kmlFile) lines.push(`- **Google My Maps 路书**：\`${trip.phoneSync.kmlFile}\``);
    if (trip.phoneSync.gpxFile) lines.push(`- **GPX 轨迹**：\`${trip.phoneSync.gpxFile}\``);
    for (const g of trip.phoneSync.googleDayUrls ?? []) {
      lines.push(`- **Google Maps ${g.label}**：[一键打开导航](${g.url})`);
    }
    lines.push('');
  }

  lines.push('## 每日行程总表');
  lines.push('');
  const dayIndexes = Array.from(new Set([...days.map((d) => d.dayIndex), ...stops.map((s) => s.dayIndex)])).sort((a, b) => a - b);
  for (const dayIndex of dayIndexes) {
    const day = days.find((d) => d.dayIndex === dayIndex);
    const dayStops = stops.filter((s) => s.dayIndex === dayIndex);
    const dayLegs = legs.filter((l) => l.dayIndex === dayIndex);
    const heading = [
      `### Day ${dayIndex}`,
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
        const shift = describeTimezoneShift(l.departureTimezone, l.arrivalTimezone);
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
