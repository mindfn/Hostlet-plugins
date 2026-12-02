import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { convertPoint } from './geo.ts';
import {
  buildDayNavLinks,
  buildGpx,
  buildItineraryMarkdown,
  buildKml,
  extractLegGcj02Points,
  extractLegWgs84Points,
} from './exporters.ts';
import {
  describeTimezoneShift,
  type MapProviderId,
  type PhoneSyncSummary,
  type TransportMode,
  type TripBundle,
  type TripStop,
} from './model.ts';
import { renderQrSvg } from './qr.ts';
import type { AmapPersonalMapLine } from './providers/amap.ts';
import type { MapRouter } from './providers/index.ts';
import type { TravelStore, UpsertDayInput, UpsertLegInput, UpsertStopInput, UpsertTripInput } from './store.ts';

export interface TravelServiceOptions {
  store: TravelStore;
  router: MapRouter;
  getTopicDir: (topicId: string) => string | undefined;
  getDailyMoveHoursWarn: () => number;
  getMapClientConfig: () => {
    amapJsKey?: string;
    hasAmapProxy: boolean;
    googleMapsKey?: string;
    hasAmapKey: boolean;
    hasGoogleKey: boolean;
  };
  onChanged?: (topicId: string) => void;
}

export class TravelService {
  readonly store: TravelStore;
  readonly router: MapRouter;
  private readonly getTopicDir: (topicId: string) => string | undefined;
  private readonly getDailyMoveHoursWarn: () => number;
  private readonly getMapClientConfig: TravelServiceOptions['getMapClientConfig'];
  private readonly onChanged?: (topicId: string) => void;

  constructor(opts: TravelServiceOptions) {
    this.store = opts.store;
    this.router = opts.router;
    this.getTopicDir = opts.getTopicDir;
    this.getDailyMoveHoursWarn = opts.getDailyMoveHoursWarn;
    this.getMapClientConfig = opts.getMapClientConfig;
    this.onChanged = opts.onChanged;
  }

  getBundle(topicId: string): TripBundle | undefined {
    return this.store.getBundle(topicId, this.getDailyMoveHoursWarn());
  }

  requireBundle(topicId: string): TripBundle {
    const b = this.getBundle(topicId);
    if (!b) throw new Error('当前主题尚未初始化行程，请先调用 travel.trip_upsert 创建行程。');
    return b;
  }

  listTripsSummary() {
    const warnHours = this.getDailyMoveHoursWarn();
    return this.store.listTrips().map((t) => {
      const b = this.store.getBundle(t.topicId, warnHours)!;
      return {
        id: t.id,
        topicId: t.topicId,
        title: t.title,
        region: t.region,
        primaryMode: t.primaryMode,
        homeTimezone: t.homeTimezone,
        originName: t.origin.name,
        originCity: t.origin.city,
        startDate: t.startDate,
        endDate: t.endDate,
        totalDays: b.stats.totalDays,
        totalStops: b.stats.totalStops,
        totalDistanceMeters: b.stats.totalDistanceMeters,
        totalDurationSeconds: b.stats.totalDurationSeconds,
        hasCrossTimezone: b.stats.hasCrossTimezone,
        updatedAt: t.updatedAt,
      };
    });
  }

  upsertTrip(input: UpsertTripInput): TripBundle {
    const trip = this.store.upsertTrip(input);
    // Ensure Day 1 exists if trip was just created and has no days yet
    if (this.store.listDays(trip.id).length === 0) {
      this.store.upsertDay({
        tripId: trip.id,
        dayIndex: 1,
        date: trip.startDate,
        timezone: trip.origin.timezone,
        title: `Day 1 · 从 ${trip.origin.name} 出发`,
        cities: [trip.origin.city].filter(Boolean),
      });
    }
    this.onChanged?.(trip.topicId);
    return this.requireBundle(trip.topicId);
  }

  upsertDay(topicId: string, input: Omit<UpsertDayInput, 'tripId'>): TripBundle {
    const trip = this.store.getTripByTopic(topicId);
    if (!trip) throw new Error('当前主题尚未创建行程，请先调用 travel.trip_upsert。');
    this.store.upsertDay({ ...input, tripId: trip.id });
    this.onChanged?.(topicId);
    return this.requireBundle(topicId);
  }

  async upsertStop(
    topicId: string,
    input: Omit<UpsertStopInput, 'tripId'> & { recomputeAdjacent?: boolean },
  ): Promise<{ stop: TripStop; bundle: TripBundle }> {
    const trip = this.store.getTripByTopic(topicId);
    if (!trip) throw new Error('当前主题尚未创建行程，请先调用 travel.trip_upsert。');
    const { recomputeAdjacent, ...stopInput } = input;
    const stop = this.store.upsertStop({ ...stopInput, tripId: trip.id });
    if (recomputeAdjacent) {
      await this.recomputeRoutes(topicId, { dayIndex: stop.dayIndex, refreshWeather: false });
    } else {
      this.onChanged?.(topicId);
    }
    return { stop, bundle: this.requireBundle(topicId) };
  }

  async removeStop(topicId: string, stopId: string, recomputeAdjacent = false): Promise<TripBundle> {
    const trip = this.store.getTripByTopic(topicId);
    if (!trip) throw new Error('当前主题尚未创建行程。');
    const prev = this.store.getStop(stopId);
    if (!prev || prev.tripId !== trip.id) throw new Error(`点位不存在: ${stopId}`);
    this.store.removeStop(trip.id, stopId);
    if (recomputeAdjacent) {
      await this.recomputeRoutes(topicId, { dayIndex: prev.dayIndex, refreshWeather: false });
    } else {
      this.onChanged?.(topicId);
    }
    return this.requireBundle(topicId);
  }

  async reorderStops(
    topicId: string,
    items: { stopId: string; dayIndex: number; orderIndex: number }[],
    recompute = false,
  ): Promise<TripBundle> {
    const trip = this.store.getTripByTopic(topicId);
    if (!trip) throw new Error('当前主题尚未创建行程。');
    this.store.reorderStops(trip.id, items);
    if (recompute) {
      const days = new Set(items.map((i) => i.dayIndex));
      for (const d of days) await this.recomputeRoutes(topicId, { dayIndex: d, refreshWeather: false });
    } else {
      this.onChanged?.(topicId);
    }
    return this.requireBundle(topicId);
  }

  upsertLeg(topicId: string, input: Omit<UpsertLegInput, 'tripId'>): TripBundle {
    const trip = this.store.getTripByTopic(topicId);
    if (!trip) throw new Error('当前主题尚未创建行程。');
    const warnings = [...(input.warnings ?? [])];
    const shift = describeTimezoneShift(input.departureTimezone ?? undefined, input.arrivalTimezone ?? undefined);
    if (shift && !warnings.some((w) => w.includes('跨时区'))) warnings.push(shift);
    if (input.transferBufferMinutes != null && input.transferBufferMinutes < 30 && !warnings.some((w) => w.includes('换乘缓冲'))) {
      warnings.push(`换乘缓冲仅 ${input.transferBufferMinutes} 分钟，建议预留至少 30–45 分钟`);
    }
    this.store.upsertLeg({
      ...input,
      tripId: trip.id,
      warnings,
      manualOverride: input.manualOverride ?? true,
    });
    this.onChanged?.(topicId);
    return this.requireBundle(topicId);
  }

  async recomputeRoutes(
    topicId: string,
    opts: { dayIndex?: number; refreshWeather?: boolean; forceOverwriteManual?: boolean } = {},
  ): Promise<{ recomputedLegs: number; updatedWeatherDays: number; bundle: TripBundle }> {
    const bundle = this.requireBundle(topicId);
    const { trip } = bundle;
    const targetDays =
      opts.dayIndex != null
        ? [opts.dayIndex]
        : Array.from(new Set([...bundle.days.map((d) => d.dayIndex), ...bundle.stops.map((s) => s.dayIndex)])).sort((a, b) => a - b);

    let recomputedLegs = 0;
    let updatedWeatherDays = 0;

    for (const dayIndex of targetDays) {
      const dayStops = this.store.listStops(trip.id, dayIndex).filter((s) => s.status !== 'skipped');
      if (!opts.forceOverwriteManual) {
        this.store.deleteAutoLegsForDay(trip.id, dayIndex);
      }
      for (let i = 0; i < dayStops.length - 1; i++) {
        const from = dayStops[i]!;
        const to = dayStops[i + 1]!;
        const existing = this.store.getLegBetween(trip.id, from.id, to.id);
        if (existing?.manualOverride && !opts.forceOverwriteManual) continue;
        if (!from.coord || !to.coord) continue;

        const mode: TransportMode = existing?.mode ?? trip.primaryMode;
        const providerPref: MapProviderId | 'auto' =
          trip.defaultProvider === 'baidu' ? 'auto' : trip.defaultProvider;
        const planned = await this.router.planRoute({
          origin: from.coord,
          destination: to.coord,
          mode,
          avoidHighways: existing?.avoidHighways ?? mode === 'motorcycle',
          provider: providerPref,
          originName: from.name,
          destinationName: to.name,
        });
        const warnings = [...planned.warnings];
        const shift = describeTimezoneShift(from.timezone, to.timezone);
        if (shift) warnings.push(shift);

        this.store.upsertLeg({
          tripId: trip.id,
          dayIndex,
          fromStopId: from.id,
          toStopId: to.id,
          mode,
          provider: planned.provider,
          avoidHighways: existing?.avoidHighways ?? mode === 'motorcycle',
          departureTimezone: from.timezone,
          arrivalTimezone: to.timezone,
          distanceMeters: planned.distanceMeters,
          durationSeconds: planned.durationSeconds,
          tollYuan: planned.tollYuan,
          routeSummary: planned.routeSummary,
          polyline: planned.polyline,
          polylineCrs: planned.polylineCrs,
          warnings,
          navUrl: planned.navUrl,
          manualOverride: false,
        });
        recomputedLegs++;
      }

      if (opts.refreshWeather) {
        const day = this.store.listDays(trip.id).find((d) => d.dayIndex === dayIndex);
        const anchorStop = dayStops.find((s) => s.coord && s.kind !== 'origin') ?? dayStops.find((s) => s.coord);
        if (day && anchorStop?.coord) {
          try {
            const w = await this.router.getWeather({
              coord: anchorStop.coord,
              timezone: day.timezone,
              days: 14,
            });
            const matched =
              (day.date ? w.forecast.find((f) => f.date === day.date) : undefined) ?? w.forecast[Math.min(dayIndex - 1, w.forecast.length - 1)];
            if (matched) {
              this.store.upsertDay({
                tripId: trip.id,
                dayIndex,
                title: day.title,
                weather: {
                  source: w.source,
                  summary: matched.summary,
                  tempMinC: matched.tempMinC,
                  tempMaxC: matched.tempMaxC,
                  precipProb: matched.precipProb,
                  windMaxKmh: matched.windMaxKmh,
                  fetchedAt: Date.now(),
                },
              });
              updatedWeatherDays++;
            }
            if (w.elevationM != null && anchorStop.elevationM == null) {
              this.store.upsertStop({
                id: anchorStop.id,
                tripId: trip.id,
                dayIndex: anchorStop.dayIndex,
                kind: anchorStop.kind,
                name: anchorStop.name,
                elevationM: w.elevationM,
              });
            }
          } catch {
            // Keep existing weather snapshot if upstream weather temporarily unavailable
          }
        }
      }
    }

    this.onChanged?.(topicId);
    return { recomputedLegs, updatedWeatherDays, bundle: this.requireBundle(topicId) };
  }

  /**
   * Generate phone sync deliverables (Amap personal map + QR SVG, Google Maps day links, KML/GPX, itinerary.md)
   * and persist them into the bound topic's `files/` directory.
   */
  async syncPhoneAndExports(topicId: string): Promise<{ sync: PhoneSyncSummary; bundle: TripBundle }> {
    const bundle = this.requireBundle(topicId);
    const { trip, days, stops } = bundle;
    const { googleDayUrls, amapDayUrls } = buildDayNavLinks(bundle);

    let amapPersonalMapUrl: string | undefined;
    let amapQrSvg: string | undefined;
    let amapNote: string | undefined;

    const dayIndexes = Array.from(new Set([...days.map((d) => d.dayIndex), ...stops.map((s) => s.dayIndex)])).sort((a, b) => a - b);
    const lines: AmapPersonalMapLine[] = [];
    for (const dayIndex of dayIndexes) {
      const day = days.find((d) => d.dayIndex === dayIndex);
      const pts = stops
        .filter((s) => s.dayIndex === dayIndex && s.status !== 'skipped' && s.coord && s.poi?.provider === 'amap' && s.poi.poiId)
        .map((s) => {
          const g = convertPoint(s.coord!, 'gcj02');
          return { name: s.name, lon: g.lng, lat: g.lat, poiId: s.poi!.poiId! };
        });
      if (pts.length > 0) {
        lines.push({ title: day?.title || `Day ${dayIndex}`, pointInfoList: pts });
      }
    }

    if (trip.region !== 'intl') {
      if (!this.router.amap.hasKey()) {
        amapNote = '未配置高德 Web服务 Key，暂未生成高德个人专属地图；已生成分段高德导航链接与 KML/GPX。';
      } else if (lines.length === 0) {
        amapNote = '当前点位缺少高德 poiId（请先用 travel.search_poi 绑定真实高德 POI），已生成分段导航链接。';
      } else {
        try {
          const created = await this.router.createAmapPersonalMap(trip.title, lines);
          amapPersonalMapUrl = created.url;
          amapQrSvg = renderQrSvg(created.url, { title: `${trip.title} · 高德个人专属地图` });
        } catch (err) {
          amapNote = `高德个人专属地图生成失败（${err instanceof Error ? err.message : String(err)}），已保留分段高德导航链接。`;
        }
      }
    }

    // Fallback QR for the primary day navigation link if personal map wasn't generated
    if (!amapQrSvg && amapDayUrls[0]?.url) {
      amapQrSvg = renderQrSvg(amapDayUrls[0].url, { title: `${trip.title} · Day 1 高德导航` });
    }

    const topicDir = this.getTopicDir(topicId);
    let kmlFile: string | undefined;
    let gpxFile: string | undefined;
    let itineraryFile: string | undefined;
    let amapQrFile: string | undefined;

    const draftSync: PhoneSyncSummary = {
      amapPersonalMapUrl,
      amapPersonalMapAt: amapPersonalMapUrl ? Date.now() : undefined,
      amapQrSvg,
      amapNote,
      googleDayUrls,
      amapDayUrls,
      syncedAt: Date.now(),
    };

    if (topicDir) {
      const filesDir = join(topicDir, 'files');
      mkdirSync(filesDir, { recursive: true });
      kmlFile = 'files/route.kml';
      gpxFile = 'files/route.gpx';
      itineraryFile = 'files/itinerary.md';
      writeFileSync(join(topicDir, kmlFile), buildKml(bundle), 'utf8');
      writeFileSync(join(topicDir, gpxFile), buildGpx(bundle), 'utf8');
      if (amapQrSvg) {
        amapQrFile = 'files/amap-personal-map-qr.svg';
        writeFileSync(join(topicDir, amapQrFile), amapQrSvg, 'utf8');
      }
      draftSync.kmlFile = kmlFile;
      draftSync.gpxFile = gpxFile;
      draftSync.itineraryFile = itineraryFile;
      draftSync.amapQrFile = amapQrFile;
    }

    this.store.savePhoneSync(trip.id, draftSync);
    const updatedBundle = this.requireBundle(topicId);

    if (topicDir && itineraryFile) {
      writeFileSync(join(topicDir, itineraryFile), buildItineraryMarkdown(updatedBundle), 'utf8');
    }

    this.onChanged?.(topicId);
    return { sync: draftSync, bundle: updatedBundle };
  }

  /** Build complete board payload consumed by Hostlet console PDL view & map iframe island. */
  buildBoardPayload(topicId: string) {
    const bundle = this.getBundle(topicId);
    const mapConfig = this.getMapClientConfig();
    if (!bundle) {
      return {
        hasTrip: false,
        topicId,
        mapConfig,
        trips: this.listTripsSummary(),
      };
    }

    const wgsLegs = extractLegWgs84Points(bundle);
    const gcjLegs = extractLegGcj02Points(bundle);

    const mapStops = bundle.stops
      .filter((s) => s.status !== 'skipped' && s.coord)
      .map((s) => ({
        id: s.id,
        dayIndex: s.dayIndex,
        orderIndex: s.orderIndex,
        kind: s.kind,
        name: s.name,
        city: s.city ?? '',
        timezone: s.timezone,
        startTime: s.startTime ?? '',
        endTime: s.endTime ?? '',
        elevationM: s.elevationM,
        address: s.poi?.address ?? '',
        openingHours: s.poi?.openingHours ?? '',
        riskNote: s.riskNote ?? '',
        bookingNote: s.bookingNote ?? '',
        wgs84: convertPoint(s.coord!, 'wgs84'),
        gcj02: convertPoint(s.coord!, 'gcj02'),
        amapNavUrl: s.poi?.url ?? '',
      }));

    const mapLegs = bundle.legs.map((l) => ({
      id: l.id,
      dayIndex: l.dayIndex,
      fromStopId: l.fromStopId,
      toStopId: l.toStopId,
      mode: l.mode,
      distanceMeters: l.distanceMeters ?? 0,
      durationSeconds: l.durationSeconds ?? 0,
      routeSummary: l.routeSummary ?? '',
      navUrl: l.navUrl ?? '',
      wgs84: wgsLegs[l.id] ?? [],
      gcj02: gcjLegs[l.id] ?? [],
    }));

    return {
      hasTrip: true,
      topicId,
      mapConfig,
      bundle,
      mapData: {
        tripTitle: bundle.trip.title,
        region: bundle.trip.region,
        origin: bundle.trip.origin.coord
          ? {
              name: bundle.trip.origin.name,
              city: bundle.trip.origin.city,
              timezone: bundle.trip.origin.timezone,
              wgs84: convertPoint(bundle.trip.origin.coord, 'wgs84'),
              gcj02: convertPoint(bundle.trip.origin.coord, 'gcj02'),
            }
          : null,
        returnPoint: bundle.trip.returnPoint?.coord
          ? {
              name: bundle.trip.returnPoint.name,
              city: bundle.trip.returnPoint.city,
              timezone: bundle.trip.returnPoint.timezone,
              wgs84: convertPoint(bundle.trip.returnPoint.coord, 'wgs84'),
              gcj02: convertPoint(bundle.trip.returnPoint.coord, 'gcj02'),
            }
          : null,
        stops: mapStops,
        legs: mapLegs,
      },
      trips: this.listTripsSummary(),
    };
  }
}
