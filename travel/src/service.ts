import { lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { convertPoint, decodePolyline, haversineMeters, type GeoPoint } from './geo.ts';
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
  isLegActiveInOrder,
  orderTravelDayIndexes,
  type DraftMarker,
  type DraftRoute,
  type DraftRouteWaypoint,
  type MapProviderId,
  type PhoneSyncSummary,
  type PrepItem,
  type StopKind,
  type TransportMode,
  type Trip,
  type TripBundle,
  type TripLeg,
  type TripStop,
} from './model.ts';
import { renderQrSvg } from './qr.ts';
import type { AmapPersonalMapLine } from './providers/amap.ts';
import type { MapRouter } from './providers/index.ts';
import type {
  TravelStore,
  UpsertDayInput,
  UpsertDraftMarkerInput,
  UpsertDraftRouteInput,
  UpsertLegInput,
  UpsertPrepItemInput,
  UpsertStopInput,
  UpsertTripInput,
} from './store.ts';

export class TravelInputError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'TravelInputError';
    this.status = status;
  }
}

export interface AtomicFileEntry {
  path: string;
  content: string;
}

export interface AtomicFsOps {
  lstatSync: typeof lstatSync;
  mkdirSync: typeof mkdirSync;
  writeFileSync: typeof writeFileSync;
  renameSync: typeof renameSync;
  rmSync: typeof rmSync;
}

const DEFAULT_ATOMIC_FS: AtomicFsOps = {
  lstatSync,
  mkdirSync,
  writeFileSync,
  renameSync,
  rmSync,
};

export interface StagedCommitHandle {
  finalize: () => void;
  rollback: () => void;
}

/**
 * Atomically replace a batch of files in the same directory:
 * 0. Pre-flight lstat every target (reject directories / stat errors before touching disk).
 * 1. Write full content of all targets to same-directory `.tmp.<batchId>` files (ENOSPC/partial writes clean up temp files without touching live files).
 * 2. Move existing targets to same-directory `.bak.<batchId>` via renameSync (works on write-only 0200 files without reading them).
 * 3. Promote all staged temp files into place via renameSync; on any error, atomically restore backups and clean temp files.
 */
export function stageAndPromoteFiles(
  dir: string,
  entries: AtomicFileEntry[],
  fsOps: AtomicFsOps = DEFAULT_ATOMIC_FS,
): StagedCommitHandle {
  fsOps.mkdirSync(dir, { recursive: true });
  const batchId = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

  const inspected: { targetPath: string; content: string; stagedPath: string; backupPath: string; exists: boolean }[] = [];
  for (const entry of entries) {
    let exists = false;
    try {
      const st = fsOps.lstatSync(entry.path);
      if (st.isDirectory()) {
        throw Object.assign(new Error(`EISDIR: illegal operation on a directory, open '${entry.path}'`), {
          code: 'EISDIR',
        });
      }
      exists = true;
    } catch (err: any) {
      if (err?.code !== 'ENOENT') throw err;
    }
    inspected.push({
      targetPath: entry.path,
      content: entry.content,
      stagedPath: `${entry.path}.tmp.${batchId}`,
      backupPath: `${entry.path}.bak.${batchId}`,
      exists,
    });
  }

  const stagedToClean: string[] = [];
  try {
    for (const item of inspected) {
      stagedToClean.push(item.stagedPath);
      fsOps.writeFileSync(item.stagedPath, item.content, 'utf8');
    }
  } catch (err) {
    for (const tmpPath of stagedToClean) {
      try {
        fsOps.rmSync(tmpPath, { force: true });
      } catch {
        // best-effort temp cleanup
      }
    }
    throw err;
  }

  const backedUp: { targetPath: string; backupPath: string }[] = [];
  const promoted: string[] = [];

  const rollback = () => {
    const restoredTargets = new Set<string>();
    for (let i = backedUp.length - 1; i >= 0; i--) {
      const b = backedUp[i]!;
      try {
        fsOps.renameSync(b.backupPath, b.targetPath);
        restoredTargets.add(b.targetPath);
      } catch {
        // best-effort restore
      }
    }
    for (let i = promoted.length - 1; i >= 0; i--) {
      const p = promoted[i]!;
      if (restoredTargets.has(p)) continue;
      try {
        fsOps.rmSync(p, { force: true });
      } catch {
        // best-effort cleanup
      }
    }
    for (const tmpPath of stagedToClean) {
      try {
        fsOps.rmSync(tmpPath, { force: true });
      } catch {
        // best-effort cleanup
      }
    }
  };

  try {
    for (const item of inspected) {
      if (!item.exists) continue;
      const st = fsOps.lstatSync(item.targetPath);
      if (st.isDirectory()) {
        throw Object.assign(new Error(`EISDIR: illegal operation on a directory, open '${item.targetPath}'`), {
          code: 'EISDIR',
        });
      }
      fsOps.renameSync(item.targetPath, item.backupPath);
      backedUp.push({ targetPath: item.targetPath, backupPath: item.backupPath });
    }

    for (const item of inspected) {
      fsOps.renameSync(item.stagedPath, item.targetPath);
      promoted.push(item.targetPath);
    }
  } catch (err) {
    rollback();
    throw err;
  }

  return {
    finalize: () => {
      for (const b of backedUp) {
        try {
          fsOps.rmSync(b.backupPath, { force: true });
        } catch {
          // best-effort backup cleanup
        }
      }
    },
    rollback,
  };
}

export interface TravelServiceOptions {
  store: TravelStore;
  router: MapRouter;
  getTopicDir: (topicId: string) => string | undefined;
  getTopicTitle?: (topicId: string) => string | undefined;
  isTopicOpenable?: (topicId: string) => boolean;
  getDailyMoveHoursWarn: () => number;
  getMapClientConfig: () => {
    amapJsKey?: string;
    hasAmapProxy: boolean;
    googleMapsJsKey?: string;
    hasAmapKey: boolean;
    hasGoogleKey: boolean;
    hasGoogleJsKey: boolean;
  };
  onChanged?: (topicId: string) => void;
  fsOps?: AtomicFsOps;
}

const originAnchorId = (tripId: string) => `anchor_origin_${tripId}`;
const returnAnchorId = (tripId: string) => `anchor_return_${tripId}`;

function sameCoord(a?: GeoPoint, b?: GeoPoint): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.lat === b.lat && a.lng === b.lng && a.crs === b.crs;
}

export class TravelService {
  readonly store: TravelStore;
  readonly router: MapRouter;
  private readonly getTopicDir: (topicId: string) => string | undefined;
  private readonly getTopicTitle?: (topicId: string) => string | undefined;
  private readonly isTopicOpenable?: (topicId: string) => boolean;
  private readonly getDailyMoveHoursWarn: () => number;
  private readonly getMapClientConfig: TravelServiceOptions['getMapClientConfig'];
  private readonly onChanged?: (topicId: string) => void;
  private readonly fsOps: AtomicFsOps;

  constructor(opts: TravelServiceOptions) {
    this.store = opts.store;
    this.router = opts.router;
    this.getTopicDir = opts.getTopicDir;
    this.getTopicTitle = opts.getTopicTitle;
    this.isTopicOpenable = opts.isTopicOpenable;
    this.getDailyMoveHoursWarn = opts.getDailyMoveHoursWarn;
    this.getMapClientConfig = opts.getMapClientConfig;
    this.onChanged = opts.onChanged;
    this.fsOps = opts.fsOps ?? DEFAULT_ATOMIC_FS;
  }

  getBundle(topicId: string, tripId?: string): TripBundle | undefined {
    return this.store.getBundle(topicId, this.getDailyMoveHoursWarn(), tripId);
  }

  requireBundle(topicId: string, tripId?: string): TripBundle {
    const b = this.getBundle(topicId, tripId);
    if (!b) throw new Error('当前主题尚未初始化行程，请先调用 travel.trip_upsert 创建行程。');
    return b;
  }

  /** Return formal travel day indexes (dayIndex >= 1) in canonical shared order. */
  private getOrderedTravelDayIndexes(tripId: string): number[] {
    return orderTravelDayIndexes(
      this.store.listDays(tripId),
      this.store
        .listStops(tripId)
        .filter((s) => s.kind !== 'prep')
        .map((s) => s.dayIndex),
    );
  }

  /**
   * Synchronize canonical origin/return anchor stops from Trip.origin & Trip.returnPoint
   * so routing, total distance, map rendering, and KML/GPX export share one source of truth.
   * Schedule-only prep days use dayIndex <= 0 and never affect travel-day anchors;
   * adding `kind: 'prep'` activities onto an existing travel day (dayIndex >= 1) preserves its travel-day status.
   */
  private syncAnchorStops(trip: Trip): void {
    const allStops = this.store.listStops(trip.id);
    const oId = originAnchorId(trip.id);
    const rId = returnAnchorId(trip.id);
    const orderedTravelDays = this.getOrderedTravelDayIndexes(trip.id);
    const firstDay = orderedTravelDays[0] ?? 1;
    const lastDay = orderedTravelDays[orderedTravelDays.length - 1] ?? firstDay;

    const sameAnchorPoi = (
      a: TripStop['poi'] | undefined,
      b: { provider: MapProviderId; poiId: string } | undefined,
    ) => (!a && !b) || (!!a && !!b && a.provider === b.provider && a.poiId === b.poiId);

    // Origin anchor: sync if trip.origin has coord and user has not added a custom origin stop
    const customOrigin = allStops.find((s) => s.kind === 'origin' && s.id !== oId);
    if (customOrigin || !trip.origin.coord) {
      if (allStops.some((s) => s.id === oId)) this.store.removeStop(trip.id, oId);
    } else {
      const prevOrigin = allStops.find((s) => s.id === oId);
      const desiredOriginPoi = trip.origin.poiId
        ? { provider: trip.origin.provider ?? trip.defaultProvider, poiId: trip.origin.poiId }
        : undefined;
      const originUnchanged =
        !!prevOrigin &&
        prevOrigin.dayIndex === firstDay &&
        prevOrigin.orderIndex === 0 &&
        prevOrigin.kind === 'origin' &&
        prevOrigin.name === trip.origin.name &&
        (prevOrigin.city ?? '') === (trip.origin.city ?? '') &&
        prevOrigin.timezone === trip.origin.timezone &&
        sameCoord(prevOrigin.coord, trip.origin.coord) &&
        sameAnchorPoi(prevOrigin.poi, desiredOriginPoi);
      if (!originUnchanged) {
        const originChanged =
          !!prevOrigin &&
          (!sameCoord(prevOrigin.coord, trip.origin.coord) || prevOrigin.timezone !== trip.origin.timezone);
        this.store.upsertStop({
          id: oId,
          tripId: trip.id,
          dayIndex: firstDay,
          orderIndex: 0,
          kind: 'origin',
          name: trip.origin.name,
          city: trip.origin.city,
          timezone: trip.origin.timezone,
          coord: trip.origin.coord,
          poi: desiredOriginPoi,
        });
        if (originChanged) {
          // Invalidate only computed metrics on legs touching the origin anchor, keeping mode/avoidHighways & other legs intact
          this.store.invalidateAutoLegsForStop(trip.id, oId);
        }
        if (prevOrigin && prevOrigin.dayIndex !== firstDay) {
          const keep = new Set(this.computeExpectedPairsForDay(trip.id, prevOrigin.dayIndex).map(([a, b]) => `${a.id}->${b.id}`));
          this.store.deleteStaleAutoLegs(trip.id, prevOrigin.dayIndex, keep);
        }
      }
    }

    // Return anchor: defaults to trip.origin (round-trip) when returnPoint is null/omitted once itinerary has >=1 destination stop
    const freshStops = this.store.listStops(trip.id);
    const customReturn = freshStops.find((s) => s.kind === 'return' && s.id !== rId);
    const hasNonAnchorStops = freshStops.some(
      (s) => s.id !== oId && s.id !== rId && s.kind !== 'origin' && s.kind !== 'return' && s.kind !== 'prep' && s.dayIndex >= 1,
    );
    const effectiveReturn = trip.returnPoint ?? (hasNonAnchorStops ? trip.origin : undefined);

    if (customReturn || !effectiveReturn?.coord) {
      if (freshStops.some((s) => s.id === rId)) this.store.removeStop(trip.id, rId);
    } else {
      const prevReturn = freshStops.find((s) => s.id === rId);
      const lastDayStops = this.store.listStops(trip.id, lastDay).filter((s) => s.id !== rId);
      const maxOtherOrder = lastDayStops.reduce((m, s) => Math.max(m, s.orderIndex), -1);
      const desiredReturnOrder = lastDayStops.length;
      const insertReturnOrder = Math.max(desiredReturnOrder, maxOtherOrder + 1);
      const desiredReturnPoi = effectiveReturn.poiId
        ? { provider: effectiveReturn.provider ?? trip.defaultProvider, poiId: effectiveReturn.poiId }
        : undefined;
      const returnUnchanged =
        !!prevReturn &&
        prevReturn.dayIndex === lastDay &&
        prevReturn.orderIndex === desiredReturnOrder &&
        prevReturn.orderIndex > maxOtherOrder &&
        prevReturn.kind === 'return' &&
        prevReturn.name === effectiveReturn.name &&
        (prevReturn.city ?? '') === (effectiveReturn.city ?? '') &&
        prevReturn.timezone === effectiveReturn.timezone &&
        sameCoord(prevReturn.coord, effectiveReturn.coord) &&
        sameAnchorPoi(prevReturn.poi, desiredReturnPoi);
      if (!returnUnchanged) {
        const returnChanged =
          !!prevReturn &&
          (!sameCoord(prevReturn.coord, effectiveReturn.coord) || prevReturn.timezone !== effectiveReturn.timezone);
        this.store.upsertStop({
          id: rId,
          tripId: trip.id,
          dayIndex: lastDay,
          orderIndex: insertReturnOrder,
          kind: 'return',
          name: effectiveReturn.name,
          city: effectiveReturn.city,
          timezone: effectiveReturn.timezone,
          coord: effectiveReturn.coord,
          poi: desiredReturnPoi,
        });
        if (returnChanged) {
          // Invalidate only computed metrics on legs touching the return anchor, keeping mode/avoidHighways & other legs intact
          this.store.invalidateAutoLegsForStop(trip.id, rId);
        }
        if (prevReturn && prevReturn.dayIndex !== lastDay) {
          const keep = new Set(this.computeExpectedPairsForDay(trip.id, prevReturn.dayIndex).map(([a, b]) => `${a.id}->${b.id}`));
          this.store.deleteStaleAutoLegs(trip.id, prevReturn.dayIndex, keep);
        }
      }
    }
  }

  /** Pick the deterministic weather query anchor stop for a day. */
  private pickWeatherAnchorStop(tripId: string, dayIndex: number): TripStop | undefined {
    const dayStops = this.store.listStops(tripId, dayIndex).filter((s) => s.status !== 'skipped');
    return dayStops.find((s) => s.coord && s.kind !== 'origin' && s.kind !== 'return') ?? dayStops.find((s) => s.coord);
  }

  /** Expand a set of mutated days to also include each chronologically following travel day (for cross-day opening legs). */
  private expandWithFollowingDays(tripId: string, days: number[]): number[] {
    const allDays = this.getOrderedTravelDayIndexes(tripId);
    const out = new Set<number>(days.filter((d) => d >= 1));
    for (const d of days) {
      const idx = allDays.indexOf(d);
      if (idx >= 0 && idx + 1 < allDays.length) {
        out.add(allDays[idx + 1]!);
      }
    }
    return allDays.filter((d) => out.has(d));
  }

  /** Compute expected (fromStopId->toStopId) adjacent pairs for a given travel day, including cross-day opening leg. */
  private computeExpectedPairsForDay(tripId: string, dayIndex: number): [TripStop, TripStop][] {
    if (dayIndex < 1) return [];
    const allDays = this.getOrderedTravelDayIndexes(tripId);
    const dayStops = this.store.listStops(tripId, dayIndex).filter((s) => s.status !== 'skipped' && s.kind !== 'prep');
    const pairs: [TripStop, TripStop][] = [];

    const prevPos = allDays.indexOf(dayIndex) - 1;
    if (prevPos >= 0 && dayStops.length > 0 && dayStops[0]!.kind !== 'origin') {
      const prevDayStops = this.store.listStops(tripId, allDays[prevPos]!).filter((s) => s.status !== 'skipped' && s.kind !== 'prep');
      const prevLast = prevDayStops[prevDayStops.length - 1];
      const todayFirst = dayStops[0]!;
      if (prevLast?.coord && todayFirst.coord && haversineMeters(prevLast.coord, todayFirst.coord) >= 50) {
        pairs.push([prevLast, todayFirst]);
      }
    }

    for (let i = 0; i < dayStops.length - 1; i++) {
      pairs.push([dayStops[i]!, dayStops[i + 1]!]);
    }
    return pairs;
  }

  private summarizeTrip(t: Trip, warnHours: number) {
    const b = this.store.getBundle(t.topicId, warnHours, t.id)!;
    return {
      id: t.id,
      topicId: t.topicId,
      topicTitle: this.getTopicTitle?.(t.topicId) ?? '',
      title: t.title,
      region: t.region,
      defaultProvider: t.defaultProvider,
      primaryMode: t.primaryMode,
      homeTimezone: t.homeTimezone,
      originName: t.origin.name,
      originCity: t.origin.city,
      startDate: t.startDate,
      endDate: t.endDate,
      isActive: t.isActive,
      totalDays: b.stats.totalDays,
      totalStops: b.stats.totalStops,
      totalDistanceMeters: b.stats.totalDistanceMeters,
      totalDurationSeconds: b.stats.totalDurationSeconds,
      hasCrossTimezone: b.stats.hasCrossTimezone,
      updatedAt: t.updatedAt,
    };
  }

  listTripsSummary() {
    const warnHours = this.getDailyMoveHoursWarn();
    return this.store
      .listTrips()
      .filter((t) => (this.isTopicOpenable ? this.isTopicOpenable(t.topicId) : this.getTopicDir(t.topicId) !== undefined))
      .map((t) => this.summarizeTrip(t, warnHours));
  }

  listTopicPlans(topicId: string) {
    const warnHours = this.getDailyMoveHoursWarn();
    return this.store.listTripsByTopic(topicId).map((t) => this.summarizeTrip(t, warnHours));
  }

  activateTrip(topicId: string, tripId: string): TripBundle {
    const activated = this.store.setActiveTrip(topicId, tripId);
    if (!activated) throw new Error(`方案不存在或不属于当前主题: ${tripId}`);
    this.onChanged?.(topicId);
    return this.requireBundle(topicId, activated.id);
  }

  upsertTrip(input: UpsertTripInput): TripBundle {
    const trip = this.store.upsertTrip(input);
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
    this.syncAnchorStops(trip);
    this.onChanged?.(trip.topicId);
    return this.requireBundle(trip.topicId, trip.id);
  }

  deleteTrip(topicId: string, tripId: string): { deleted: boolean; topicId: string; tripId: string } {
    const cleanTripId = (tripId ?? '').trim();
    if (!cleanTripId) {
      throw new Error('删除方案必须显式指定 tripId，避免重复请求误删同主题下的其他方案');
    }
    const deleted = this.store.deleteTripByTopic(topicId, cleanTripId);
    if (deleted) this.onChanged?.(topicId);
    return { deleted, topicId, tripId: cleanTripId };
  }

  upsertDay(topicId: string, input: Omit<UpsertDayInput, 'tripId'> & { tripId?: string }): TripBundle {
    const { tripId, ...dayInput } = input;
    const trip = this.store.getTripByTopic(topicId, tripId);
    if (!trip) throw new Error('当前主题尚未创建行程，请先调用 travel.trip_upsert。');
    const prevOrder = this.getOrderedTravelDayIndexes(trip.id);
    this.store.upsertDay({ ...dayInput, tripId: trip.id });
    this.syncAnchorStops(trip);
    const nextOrder = this.getOrderedTravelDayIndexes(trip.id);
    const orderChanged =
      prevOrder.length !== nextOrder.length || prevOrder.some((d, i) => d !== nextOrder[i]);
    if (orderChanged) {
      // Prune obsolete non-manual cross-day auto legs whenever rescheduling changes travel-day order,
      // preserving all manualOverride legs and still-valid same-day legs.
      for (const d of new Set<number>([...prevOrder, ...nextOrder])) {
        const keep = new Set(this.computeExpectedPairsForDay(trip.id, d).map(([a, b]) => `${a.id}->${b.id}`));
        this.store.deleteStaleAutoLegs(trip.id, d, keep);
      }
    }
    this.onChanged?.(topicId);
    return this.requireBundle(topicId, trip.id);
  }

  async upsertStop(
    topicId: string,
    input: Omit<UpsertStopInput, 'tripId'> & { tripId?: string; recomputeAdjacent?: boolean },
  ): Promise<{ stop: TripStop; bundle: TripBundle }> {
    const { tripId, recomputeAdjacent, ...stopInput } = input;
    const trip = this.store.getTripByTopic(topicId, tripId);
    if (!trip) throw new Error('当前主题尚未创建行程，请先调用 travel.trip_upsert。');
    const prev = stopInput.id ? this.store.getStop(stopInput.id) : undefined;
    const prevDayIndex = prev && prev.tripId === trip.id ? prev.dayIndex : undefined;
    const prevOrder = this.getOrderedTravelDayIndexes(trip.id);

    const stop = this.store.upsertStop({ ...stopInput, tripId: trip.id });
    this.syncAnchorStops(trip);

    const nextOrder = this.getOrderedTravelDayIndexes(trip.id);
    const orderChanged =
      prevOrder.length !== nextOrder.length || prevOrder.some((d, i) => d !== nextOrder[i]);
    const dayChanged = prevDayIndex != null && prevDayIndex !== stop.dayIndex;
    const coordOrTzChanged =
      !!prev && prev.tripId === trip.id && (!sameCoord(prev.coord, stop.coord) || prev.timezone !== stop.timezone);
    const statusBecameSkipped =
      !!prev && prev.tripId === trip.id && prev.status !== 'skipped' && stop.status === 'skipped';
    const baseDays = Array.from(new Set([prevDayIndex, stop.dayIndex].filter((d): d is number => d != null)));
    const affectedDays = this.expandWithFollowingDays(trip.id, baseDays);

    // Always invalidate stale computed route metrics on legs touching this stop FIRST
    // (preserving mode/avoidHighways and leaving unrelated legs intact, even when recomputeAdjacent=true and coord is cleared)
    if (coordOrTzChanged) {
      this.store.invalidateAutoLegsForStop(trip.id, stop.id);
    }
    if (dayChanged || statusBecameSkipped || orderChanged) {
      const pruneDays = orderChanged ? new Set<number>([...prevOrder, ...nextOrder, ...affectedDays]) : new Set<number>(affectedDays);
      for (const d of pruneDays) {
        const keep = new Set(this.computeExpectedPairsForDay(trip.id, d).map(([a, b]) => `${a.id}->${b.id}`));
        this.store.deleteStaleAutoLegs(trip.id, d, keep);
      }
    }

    if (recomputeAdjacent) {
      for (const d of affectedDays) {
        await this.recomputeRoutes(topicId, { tripId: trip.id, dayIndex: d, refreshWeather: false });
      }
    } else {
      this.onChanged?.(topicId);
    }
    return { stop: this.store.getStop(stop.id) ?? stop, bundle: this.requireBundle(topicId, trip.id) };
  }

  async removeStop(topicId: string, stopId: string, recomputeAdjacent = false, tripId?: string): Promise<TripBundle> {
    const trip = this.store.getTripByTopic(topicId, tripId);
    if (!trip) throw new Error('当前主题尚未创建行程。');
    const prev = this.store.getStop(stopId);
    if (!prev || prev.tripId !== trip.id) throw new Error(`点位不存在: ${stopId}`);
    this.store.removeStop(trip.id, stopId);
    this.syncAnchorStops(trip);
    const affectedDays = this.expandWithFollowingDays(trip.id, [prev.dayIndex]);
    if (recomputeAdjacent) {
      for (const d of affectedDays) {
        await this.recomputeRoutes(topicId, { tripId: trip.id, dayIndex: d, refreshWeather: false });
      }
    } else {
      for (const d of affectedDays) {
        const keep = new Set(this.computeExpectedPairsForDay(trip.id, d).map(([a, b]) => `${a.id}->${b.id}`));
        this.store.deleteStaleAutoLegs(trip.id, d, keep);
      }
      this.onChanged?.(topicId);
    }
    return this.requireBundle(topicId, trip.id);
  }

  async reorderStops(
    topicId: string,
    items: { stopId: string; dayIndex: number; orderIndex: number }[],
    recompute = false,
    tripId?: string,
  ): Promise<TripBundle> {
    const trip = this.store.getTripByTopic(topicId, tripId);
    if (!trip) throw new Error('当前主题尚未创建行程。');
    const { touchedDays } = this.store.reorderStops(trip.id, items);
    this.syncAnchorStops(trip);
    const affectedDays = this.expandWithFollowingDays(trip.id, touchedDays);
    if (recompute) {
      for (const d of affectedDays) {
        await this.recomputeRoutes(topicId, { tripId: trip.id, dayIndex: d, refreshWeather: false });
      }
    } else {
      for (const d of affectedDays) {
        const keep = new Set(this.computeExpectedPairsForDay(trip.id, d).map(([a, b]) => `${a.id}->${b.id}`));
        this.store.deleteStaleAutoLegs(trip.id, d, keep);
      }
      this.onChanged?.(topicId);
    }
    return this.requireBundle(topicId, trip.id);
  }

  upsertLeg(topicId: string, input: Omit<UpsertLegInput, 'tripId'> & { tripId?: string }): TripBundle {
    const { tripId, ...legInput } = input;
    const trip = this.store.getTripByTopic(topicId, tripId);
    if (!trip) throw new Error('当前主题尚未创建行程。');
    const day = this.store.listDays(trip.id).find((d) => d.dayIndex === legInput.dayIndex);
    const fromStop = this.store.getStop(legInput.fromStopId);
    const toStop = this.store.getStop(legInput.toStopId);
    const depTz = legInput.departureTimezone ?? fromStop?.timezone;
    const arrTz = legInput.arrivalTimezone ?? toStop?.timezone;

    const warnings = [...(legInput.warnings ?? [])];
    const shift = describeTimezoneShift(depTz, arrTz, {
      departureLocal: legInput.departureLocalTime ?? undefined,
      arrivalLocal: legInput.arrivalLocalTime ?? undefined,
      fallbackDate: day?.date || trip.startDate,
    });
    if (shift && !warnings.some((w) => w.includes('跨时区'))) warnings.push(shift);
    if (legInput.transferBufferMinutes != null && legInput.transferBufferMinutes < 30 && !warnings.some((w) => w.includes('换乘缓冲'))) {
      warnings.push(`换乘缓冲仅 ${legInput.transferBufferMinutes} 分钟，建议预留至少 30–45 分钟`);
    }
    this.store.upsertLeg({
      ...legInput,
      tripId: trip.id,
      warnings,
      manualOverride: legInput.manualOverride ?? true,
    });
    this.onChanged?.(topicId);
    return this.requireBundle(topicId, trip.id);
  }

  upsertPrepItem(
    topicId: string,
    input: Omit<UpsertPrepItemInput, 'tripId'> & { tripId?: string },
  ): { item: PrepItem; bundle: TripBundle } {
    const { tripId, ...prepInput } = input;
    const trip = this.store.getTripByTopic(topicId, tripId);
    if (!trip) throw new Error('当前主题尚未创建行程。');
    const item = this.store.upsertPrepItem({ ...prepInput, tripId: trip.id });
    this.onChanged?.(topicId);
    return { item, bundle: this.requireBundle(topicId, trip.id) };
  }

  deletePrepItem(topicId: string, itemId: string, tripId?: string): { deleted: boolean; bundle: TripBundle } {
    const trip = this.store.getTripByTopic(topicId, tripId);
    if (!trip) throw new Error('当前主题尚未创建行程。');
    const deleted = this.store.deletePrepItem(trip.id, itemId);
    if (deleted) this.onChanged?.(topicId);
    return { deleted, bundle: this.requireBundle(topicId, trip.id) };
  }

  upsertDraftMarker(
    topicId: string,
    input: Omit<UpsertDraftMarkerInput, 'tripId'> & { tripId?: string },
  ): { marker: DraftMarker; bundle: TripBundle } {
    const { tripId, ...markerInput } = input;
    const trip = this.store.getTripByTopic(topicId, tripId);
    if (!trip) throw new Error('当前主题尚未创建行程，请先调用 travel.trip_upsert。');
    const marker = this.store.upsertDraftMarker({ ...markerInput, tripId: trip.id });
    this.onChanged?.(topicId);
    return { marker, bundle: this.requireBundle(topicId, trip.id) };
  }

  removeDraftMarker(topicId: string, markerId: string, tripId?: string): { deleted: boolean; bundle: TripBundle } {
    const trip = this.store.getTripByTopic(topicId, tripId);
    if (!trip) throw new Error('当前主题尚未创建行程。');
    const deleted = this.store.removeDraftMarker(trip.id, markerId);
    if (deleted) this.onChanged?.(topicId);
    return { deleted, bundle: this.requireBundle(topicId, trip.id) };
  }

  private legPlanCacheKey(fromCoord: GeoPoint, toCoord: GeoPoint, mode: TransportMode, avoidHighways: boolean): string {
    return `${fromCoord.crs}:${fromCoord.lat.toFixed(6)},${fromCoord.lng.toFixed(6)}->${toCoord.crs}:${toCoord.lat.toFixed(6)},${toCoord.lng.toFixed(6)}:${mode}:${avoidHighways ? 1 : 0}`;
  }

  private async precomputeRoutePlans(
    trip: Trip,
    specs: {
      fromCoord?: GeoPoint;
      toCoord?: GeoPoint;
      fromName: string;
      toName: string;
      mode: TransportMode;
      avoidHighways: boolean;
    }[],
  ): Promise<Map<string, Awaited<ReturnType<MapRouter['planRoute']>>>> {
    const out = new Map<string, Awaited<ReturnType<MapRouter['planRoute']>>>();
    const providerPref: MapProviderId | 'auto' = trip.defaultProvider === 'baidu' ? 'auto' : trip.defaultProvider;
    for (const spec of specs) {
      if (!spec.fromCoord || !spec.toCoord) continue;
      const key = this.legPlanCacheKey(spec.fromCoord, spec.toCoord, spec.mode, spec.avoidHighways);
      if (out.has(key)) continue;
      const planned = await this.router.planRoute({
        origin: spec.fromCoord,
        destination: spec.toCoord,
        mode: spec.mode,
        avoidHighways: spec.avoidHighways,
        provider: providerPref,
        originName: spec.fromName,
        destinationName: spec.toName,
      });
      out.set(key, planned);
    }
    return out;
  }

  private applyPrecomputedLegsForDays(
    trip: Trip,
    dayIndexes: number[],
    plannedByKey: Map<string, Awaited<ReturnType<MapRouter['planRoute']>>>,
    forcedLegOptions: Map<string, { mode: TransportMode; avoidHighways: boolean }> = new Map(),
  ): void {
    for (const dayIndex of dayIndexes) {
      const currentDay = this.store.getDay(trip.id, dayIndex);
      const pairs = this.computeExpectedPairsForDay(trip.id, dayIndex);
      for (const [from, to] of pairs) {
        const pairKey = `${from.id}->${to.id}`;
        const forced = forcedLegOptions.get(pairKey);
        const existing = this.store.getLegBetween(trip.id, from.id, to.id);
        if (existing?.manualOverride && !forced) continue;
        if (!from.coord || !to.coord) {
          if (existing) this.store.invalidateAutoLegById(trip.id, existing.id, !!forced);
          continue;
        }
        const mode: TransportMode = forced?.mode ?? existing?.mode ?? trip.primaryMode;
        const avoidHighways = forced ? forced.avoidHighways : existing ? !!existing.avoidHighways : mode === 'motorcycle';
        const planned = plannedByKey.get(this.legPlanCacheKey(from.coord, to.coord, mode, avoidHighways));
        if (!planned) continue;

        const warnings = [...planned.warnings];
        const shift = describeTimezoneShift(from.timezone, to.timezone, {
          departureLocal: forced ? undefined : existing?.departureLocalTime,
          arrivalLocal: forced ? undefined : existing?.arrivalLocalTime,
          fallbackDate: currentDay?.date || trip.startDate,
        });
        if (shift) warnings.push(shift);

        this.store.upsertLeg({
          tripId: trip.id,
          dayIndex,
          fromStopId: from.id,
          toStopId: to.id,
          mode,
          provider: planned.provider,
          avoidHighways,
          ...(forced
            ? {
                departureLocalTime: null,
                arrivalLocalTime: null,
                transferBufferMinutes: null,
                transitDetails: null,
              }
            : {}),
          departureTimezone: from.timezone,
          arrivalTimezone: to.timezone,
          distanceMeters: planned.distanceMeters,
          durationSeconds: planned.durationSeconds,
          tollYuan: planned.tollYuan ?? null,
          routeSummary: planned.routeSummary,
          polyline: planned.polyline ?? null,
          polylineCrs: planned.polyline ? (planned.polylineCrs ?? null) : null,
          warnings,
          navUrl: planned.navUrl ?? null,
          manualOverride: false,
        });
      }
      const keep = new Set(pairs.map(([a, b]) => `${a.id}->${b.id}`));
      this.store.deleteStaleAutoLegs(trip.id, dayIndex, keep);
    }
  }

  async promoteDraftMarker(
    topicId: string,
    input: {
      tripId?: string;
      markerId: string;
      dayIndex?: number;
      date?: string | null;
      orderIndex?: number;
      kind?: StopKind;
      name?: string;
      startTime?: string | null;
      endTime?: string | null;
      notes?: string | null;
      recomputeAdjacent?: boolean;
    },
  ): Promise<{ stop: TripStop; bundle: TripBundle }> {
    const trip = this.store.getTripByTopic(topicId, input.tripId);
    if (!trip) throw new TravelInputError('当前主题尚未创建行程。');
    const marker = this.store.getDraftMarker(input.markerId);
    if (!marker || marker.tripId !== trip.id) {
      throw new TravelInputError(`候选预标记点位不存在: ${input.markerId}`, 404);
    }
    const targetDayIndex = input.date ? input.dayIndex : (input.dayIndex ?? marker.suggestedDay ?? 1);
    const wantRecompute = input.recomputeAdjacent ?? true;

    // Phase 1: Pre-compute adjacent route plans BEFORE opening the atomic SAVEPOINT so any DB error rolls back 100%
    const plannedSpecs: Parameters<TravelService['precomputeRoutePlans']>[1] = [];
    if (wantRecompute && marker.coord) {
      const targetDayRecord = input.date
        ? this.store.listDays(trip.id).find((d) => d.date === input.date)
        : this.store.listDays(trip.id).find((d) => d.dayIndex === targetDayIndex);
      const dayNum = targetDayRecord?.dayIndex ?? targetDayIndex ?? 1;
      const existingOnDay = targetDayRecord
        ? this.store
            .listStops(trip.id, dayNum)
            .filter((s) => s.status !== 'skipped' && s.kind !== 'prep')
            .sort((a, b) => a.orderIndex - b.orderIndex)
        : [];
      const insertPos =
        input.orderIndex !== undefined
          ? Math.max(0, Math.min(existingOnDay.length, input.orderIndex))
          : existingOnDay.length > 0 && existingOnDay[existingOnDay.length - 1]!.kind === 'return'
            ? existingOnDay.length - 1
            : existingOnDay.length;
      const virtualMarker = { name: (input.name ?? marker.name).trim(), coord: marker.coord };
      const simStops = [...existingOnDay.slice(0, insertPos), virtualMarker, ...existingOnDay.slice(insertPos)];
      const orderedDays = this.getOrderedTravelDayIndexes(trip.id);
      const posInDays = orderedDays.indexOf(dayNum);
      const prevDayStops =
        posInDays > 0
          ? this.store
              .listStops(trip.id, orderedDays[posInDays - 1]!)
              .filter((s) => s.status !== 'skipped' && s.kind !== 'prep')
              .sort((a, b) => a.orderIndex - b.orderIndex)
          : [];
      const nextDayStops =
        posInDays >= 0 && posInDays + 1 < orderedDays.length
          ? this.store
              .listStops(trip.id, orderedDays[posInDays + 1]!)
              .filter((s) => s.status !== 'skipped' && s.kind !== 'prep')
              .sort((a, b) => a.orderIndex - b.orderIndex)
          : [];
      const defaultMode = trip.primaryMode;
      const defaultAvoid = defaultMode === 'motorcycle';
      if (prevDayStops.length > 0 && simStops.length > 0) {
        const a = prevDayStops[prevDayStops.length - 1]!;
        const b = simStops[0]!;
        plannedSpecs.push({ fromCoord: a.coord, toCoord: b.coord, fromName: a.name, toName: b.name, mode: defaultMode, avoidHighways: defaultAvoid });
      }
      for (let i = 0; i < simStops.length - 1; i++) {
        const a = simStops[i]!;
        const b = simStops[i + 1]!;
        plannedSpecs.push({ fromCoord: a.coord, toCoord: b.coord, fromName: a.name, toName: b.name, mode: defaultMode, avoidHighways: defaultAvoid });
      }
      if (simStops.length > 0 && nextDayStops.length > 0) {
        const a = simStops[simStops.length - 1]!;
        const b = nextDayStops[0]!;
        plannedSpecs.push({ fromCoord: a.coord, toCoord: b.coord, fromName: a.name, toName: b.name, mode: defaultMode, avoidHighways: defaultAvoid });
      } else if (simStops.length > 0 && !existingOnDay.some((s) => s.kind === 'return')) {
        const retAnchor = trip.returnPoint ?? trip.origin;
        if (retAnchor?.coord) {
          const last = simStops[simStops.length - 1]!;
          plannedSpecs.push({ fromCoord: last.coord, toCoord: retAnchor.coord, fromName: last.name, toName: retAnchor.name, mode: defaultMode, avoidHighways: defaultAvoid });
        }
      }
    }
    const plannedByKey = wantRecompute ? await this.precomputeRoutePlans(trip, plannedSpecs) : new Map();

    // Phase 2: Commit stop insert, anchor sync, recomputed legs, and draft removal atomically inside ONE SAVEPOINT
    const { stop } = this.store.runInSavepoint(() => {
      const freshTrip = this.store.getTripById(trip.id) ?? trip;
      const prevOrder = this.getOrderedTravelDayIndexes(freshTrip.id);
      const inserted = this.store.upsertStop({
        tripId: freshTrip.id,
        ...(targetDayIndex !== undefined ? { dayIndex: targetDayIndex } : {}),
        ...(input.date ? { date: input.date } : {}),
        ...(input.orderIndex !== undefined ? { orderIndex: input.orderIndex } : {}),
        kind: input.kind ?? marker.kind ?? 'sight',
        name: (input.name ?? marker.name).trim(),
        city: marker.city ?? null,
        timezone: marker.timezone ?? freshTrip.homeTimezone,
        startTime: input.startTime ?? null,
        endTime: input.endTime ?? null,
        coord: marker.coord,
        poi: marker.poi ?? null,
        references: marker.references ?? null,
        notes: input.notes === undefined ? (marker.note ?? null) : input.notes,
      });
      this.syncAnchorStops(freshTrip);
      const nextOrder = this.getOrderedTravelDayIndexes(freshTrip.id);
      const orderChanged =
        prevOrder.length !== nextOrder.length || prevOrder.some((d, i) => d !== nextOrder[i]);
      const affected = this.expandWithFollowingDays(freshTrip.id, [inserted.dayIndex]);
      if (wantRecompute) {
        this.applyPrecomputedLegsForDays(freshTrip, affected, plannedByKey);
      } else if (orderChanged) {
        for (const d of new Set<number>([...prevOrder, ...nextOrder, ...affected])) {
          const keep = new Set(this.computeExpectedPairsForDay(freshTrip.id, d).map(([a, b]) => `${a.id}->${b.id}`));
          this.store.deleteStaleAutoLegs(freshTrip.id, d, keep);
        }
      }
      this.store.removeDraftMarker(freshTrip.id, marker.id);
      return { stop: inserted };
    });

    this.onChanged?.(topicId);
    return { stop: this.store.getStop(stop.id) ?? stop, bundle: this.requireBundle(topicId, trip.id) };
  }

  async upsertDraftRoute(
    topicId: string,
    input: Omit<UpsertDraftRouteInput, 'tripId' | 'waypoints'> & {
      tripId?: string;
      waypoints?: DraftRouteWaypoint[];
      markerIds?: string[];
      autoRoute?: boolean;
    },
  ): Promise<{ route: DraftRoute; bundle: TripBundle }> {
    const { tripId, markerIds, autoRoute, waypoints: rawWaypoints, ...rest } = input;
    const trip = this.store.getTripByTopic(topicId, tripId);
    if (!trip) throw new TravelInputError('当前主题尚未创建行程，请先调用 travel.trip_upsert。');

    let waypoints: DraftRouteWaypoint[] = [];
    if (Array.isArray(rawWaypoints) && rawWaypoints.length >= 2) {
      waypoints = rawWaypoints;
    } else if (Array.isArray(markerIds) && markerIds.length >= 2) {
      for (const mid of markerIds) {
        const m = this.store.getDraftMarker(mid);
        if (!m || m.tripId !== trip.id) {
          throw new TravelInputError(`候选预标记点位不存在或不属于当前方案: ${mid}`, 404);
        }
        waypoints.push({
          name: m.name,
          coord: m.coord,
          markerId: m.id,
          city: m.city,
          address: m.poi?.address,
          kind: m.kind,
        });
      }
    } else {
      throw new TravelInputError('候选路线至少需要 2 个 waypoints 或 2 个 markerIds');
    }

    const prev = rest.id ? this.store.getDraftRoute(rest.id) : undefined;
    if (prev && prev.tripId !== trip.id) {
      throw new TravelInputError(`候选路线不属于当前方案: ${rest.id}`, 404);
    }
    const mode = rest.mode ?? prev?.mode ?? trip.primaryMode ?? 'drive';
    const nextAvoid = Boolean(rest.avoidHighways ?? prev?.avoidHighways);
    const geometryChanged =
      !prev ||
      mode !== prev.mode ||
      nextAvoid !== Boolean(prev.avoidHighways) ||
      waypoints.length !== prev.waypoints.length ||
      waypoints.some((wp, idx) => {
        const old = prev.waypoints[idx];
        if (!old) return true;
        return (
          old.coord.crs !== wp.coord.crs ||
          Math.abs(old.coord.lat - wp.coord.lat) > 1e-6 ||
          Math.abs(old.coord.lng - wp.coord.lng) > 1e-6
        );
      });

    let distanceMeters = rest.distanceMeters;
    let durationSeconds = rest.durationSeconds;
    let routeSummary = rest.routeSummary;
    let polyline = rest.polyline;
    let polylineCrs = rest.polylineCrs;

    const computeFallbackDistance = () => {
      let totalM = 0;
      for (let i = 0; i < waypoints.length - 1; i++) {
        totalM += haversineMeters(waypoints[i]!.coord, waypoints[i + 1]!.coord);
      }
      return totalM;
    };

    if (autoRoute !== false && polyline === undefined && waypoints.length >= 2 && geometryChanged) {
      try {
        const res = await this.router.planRoute({
          origin: waypoints[0]!.coord,
          destination: waypoints[waypoints.length - 1]!.coord,
          waypoints: waypoints.length > 2 ? waypoints.slice(1, -1).map((w) => w.coord) : undefined,
          mode,
          avoidHighways: nextAvoid,
          provider: trip.defaultProvider === 'google' ? 'google' : trip.defaultProvider === 'amap' ? 'amap' : 'auto',
          originName: waypoints[0]!.name,
          destinationName: waypoints[waypoints.length - 1]!.name,
        });
        polyline = res.polyline ?? null;
        polylineCrs = res.polyline ? (res.polylineCrs ?? null) : null;
        if (distanceMeters === undefined && typeof res.distanceMeters === 'number') {
          distanceMeters = res.distanceMeters;
        }
        if (durationSeconds === undefined && typeof res.durationSeconds === 'number') {
          durationSeconds = res.durationSeconds;
        }
        if (routeSummary === undefined && res.routeSummary) {
          routeSummary = res.routeSummary;
        }
      } catch {
        // Graceful fallback to straight-line connecting waypoints when offline or API key absent
        polyline = null;
        polylineCrs = null;
        if (distanceMeters === undefined) distanceMeters = computeFallbackDistance();
        if (durationSeconds === undefined) durationSeconds = null;
        if (routeSummary === undefined) routeSummary = null;
      }
    } else if (geometryChanged) {
      // Explicit autoRoute: false (or caller changed waypoints without re-routing): clear stale metrics/polyline!
      if (polyline === undefined) polyline = null;
      if (polylineCrs === undefined) polylineCrs = null;
      if (distanceMeters === undefined) distanceMeters = computeFallbackDistance();
      if (durationSeconds === undefined) durationSeconds = null;
      if (routeSummary === undefined) routeSummary = null;
    }

    const route = this.store.upsertDraftRoute({
      ...rest,
      tripId: trip.id,
      mode,
      avoidHighways: nextAvoid,
      waypoints,
      distanceMeters,
      durationSeconds,
      routeSummary,
      polyline,
      polylineCrs,
    });
    this.onChanged?.(topicId);
    return { route, bundle: this.requireBundle(topicId, trip.id) };
  }

  removeDraftRoute(topicId: string, routeId: string, tripId?: string): { deleted: boolean; bundle: TripBundle } {
    const trip = this.store.getTripByTopic(topicId, tripId);
    if (!trip) throw new TravelInputError('当前主题尚未创建行程。');
    const deleted = this.store.removeDraftRoute(trip.id, routeId);
    if (deleted) this.onChanged?.(topicId);
    return { deleted, bundle: this.requireBundle(topicId, trip.id) };
  }

  async promoteDraftRoute(
    topicId: string,
    input: {
      tripId?: string;
      routeId: string;
      dayIndex?: number;
      date?: string | null;
      recomputeAdjacent?: boolean;
      removeLinkedMarkers?: boolean;
    },
  ): Promise<{ addedStops: TripStop[]; skippedWaypoints: string[]; bundle: TripBundle }> {
    const trip = this.store.getTripByTopic(topicId, input.tripId);
    if (!trip) throw new TravelInputError('当前主题尚未创建行程。');
    const route = this.store.getDraftRoute(input.routeId);
    if (!route || route.tripId !== trip.id) {
      throw new TravelInputError(`候选路线不存在: ${input.routeId}`, 404);
    }
    if (route.waypoints.length < 2) {
      throw new TravelInputError('候选路线至少需要 2 个点位才能纳入正式行程');
    }

    const resolveInsertionPlan = (freshTrip: Trip, freshRoute: DraftRoute) => {
      const targetDayIndex = input.date ? input.dayIndex : (input.dayIndex ?? freshRoute.suggestedDay ?? 1);
      const targetDayRecord = input.date
        ? this.store.listDays(freshTrip.id).find((d) => d.date === input.date)
        : this.store.listDays(freshTrip.id).find((d) => d.dayIndex === targetDayIndex);
      const existingOnDay = targetDayRecord
        ? this.store
            .listStops(freshTrip.id, targetDayRecord.dayIndex)
            .filter((s) => s.status !== 'skipped' && s.kind !== 'prep')
            .sort((a, b) => a.orderIndex - b.orderIndex)
        : [];

      const findMatches = (wp: DraftRouteWaypoint): number[] => {
        const wpNorm = wp.name.trim().toLowerCase();
        const out: number[] = [];
        existingOnDay.forEach((s, idx) => {
          if (s.name.trim().toLowerCase() === wpNorm || (s.coord && haversineMeters(s.coord, wp.coord) < 150)) {
            out.push(idx);
          }
        });
        return out;
      };

      const startWp = freshRoute.waypoints[0]!;
      const endWp = freshRoute.waypoints[freshRoute.waypoints.length - 1]!;
      const midWps = freshRoute.waypoints.slice(1, -1);

      for (const mwp of midWps) {
        if (findMatches(mwp).length > 0) {
          throw new TravelInputError(
            `候选路线中间点位「${mwp.name}」与当天已有正式点位重合，插入顺序存在歧义，已保留候选路线供手动调整`,
          );
        }
      }

      const startMatches = findMatches(startWp);
      const endMatches = findMatches(endWp);

      let insertAt =
        existingOnDay.length > 0 && existingOnDay[existingOnDay.length - 1]!.kind === 'return'
          ? existingOnDay.length - 1
          : existingOnDay.length;
      let toInsertWps: DraftRouteWaypoint[] = freshRoute.waypoints.slice();
      let skipped: string[] = [];
      let anchorStart: TripStop | null = null;
      let anchorEnd: TripStop | null = null;

      if (startMatches.length > 0 && endMatches.length > 0) {
        const adjacentPairs: [number, number][] = [];
        for (const a of startMatches) {
          for (const b of endMatches) {
            if (b === a + 1) adjacentPairs.push([a, b]);
          }
        }
        if (adjacentPairs.length !== 1) {
          throw new TravelInputError(
            `候选路线起终点（${startWp.name} → ${endWp.name}）在当天并非相邻正向点位，插入位置存在歧义，已保留候选路线供手动调整`,
          );
        }
        const [a, b] = adjacentPairs[0]!;
        insertAt = b;
        toInsertWps = midWps;
        skipped = [startWp.name, endWp.name];
        anchorStart = existingOnDay[a]!;
        anchorEnd = existingOnDay[b]!;
      } else if (startMatches.length > 0) {
        const validStarts = startMatches.filter(
          (a) =>
            existingOnDay[a]!.kind !== 'return' &&
            (a === existingOnDay.length - 1 ||
              (a === existingOnDay.length - 2 && existingOnDay[existingOnDay.length - 1]!.kind === 'return')),
        );
        if (validStarts.length !== 1) {
          throw new TravelInputError(
            `候选路线起点「${startWp.name}」匹配了当天中间点位且未指定回接终点，插入位置存在歧义，已保留候选路线供手动调整`,
          );
        }
        const a = validStarts[0]!;
        insertAt = a + 1;
        toInsertWps = freshRoute.waypoints.slice(1);
        skipped = [startWp.name];
        anchorStart = existingOnDay[a]!;
      } else if (endMatches.length > 0) {
        const validEnds = endMatches.filter(
          (b) =>
            existingOnDay[b]!.kind !== 'origin' &&
            (b === 0 || (b === 1 && existingOnDay[0]!.kind === 'origin')),
        );
        if (validEnds.length !== 1) {
          throw new TravelInputError(
            `候选路线终点「${endWp.name}」匹配了当天中间点位且未指定接入起点，插入位置存在歧义，已保留候选路线供手动调整`,
          );
        }
        const b = validEnds[0]!;
        insertAt = b;
        toInsertWps = freshRoute.waypoints.slice(0, -1);
        skipped = [endWp.name];
        anchorEnd = existingOnDay[b]!;
      }

      return { targetDayIndex, targetDayRecord, existingOnDay, insertAt, toInsertWps, skipped, anchorStart, anchorEnd };
    };

    const wantRecompute = input.recomputeAdjacent ?? true;

    // Phase 1: Validate insertion plan & pre-compute all needed route polylines BEFORE any DB mutation
    // so if writing ANY stop or ANY recomputed polyline fails, SQLite rolls back the entire promotion!
    const dryPlan = resolveInsertionPlan(trip, route);
    const plannedSpecs: Parameters<TravelService['precomputeRoutePlans']>[1] = [];
    if (wantRecompute) {
      const simChain: { id?: string; name: string; coord?: GeoPoint }[] = [
        ...(dryPlan.anchorStart ? [{ id: dryPlan.anchorStart.id, name: dryPlan.anchorStart.name, coord: dryPlan.anchorStart.coord }] : []),
        ...dryPlan.toInsertWps.map((wp) => ({ name: wp.name, coord: wp.coord })),
        ...(dryPlan.anchorEnd ? [{ id: dryPlan.anchorEnd.id, name: dryPlan.anchorEnd.name, coord: dryPlan.anchorEnd.coord }] : []),
      ];
      for (let i = 0; i < simChain.length - 1; i++) {
        plannedSpecs.push({
          fromCoord: simChain[i]!.coord,
          toCoord: simChain[i + 1]!.coord,
          fromName: simChain[i]!.name,
          toName: simChain[i + 1]!.name,
          mode: route.mode,
          avoidHighways: !!route.avoidHighways,
        });
      }
      const simDayStops: { id?: string; name: string; coord?: GeoPoint }[] = [
        ...dryPlan.existingOnDay.slice(0, dryPlan.insertAt).map((s) => ({ id: s.id, name: s.name, coord: s.coord })),
        ...dryPlan.toInsertWps.map((wp) => ({ name: wp.name, coord: wp.coord })),
        ...dryPlan.existingOnDay.slice(dryPlan.insertAt).map((s) => ({ id: s.id, name: s.name, coord: s.coord })),
      ];
      const dayNum = dryPlan.targetDayRecord?.dayIndex ?? dryPlan.targetDayIndex ?? 1;
      const orderedDays = this.getOrderedTravelDayIndexes(trip.id);
      const posInDays = orderedDays.indexOf(dayNum);
      const prevDayStops =
        posInDays > 0
          ? this.store
              .listStops(trip.id, orderedDays[posInDays - 1]!)
              .filter((s) => s.status !== 'skipped' && s.kind !== 'prep')
              .sort((a, b) => a.orderIndex - b.orderIndex)
          : [];
      const nextDayStops =
        posInDays >= 0 && posInDays + 1 < orderedDays.length
          ? this.store
              .listStops(trip.id, orderedDays[posInDays + 1]!)
              .filter((s) => s.status !== 'skipped' && s.kind !== 'prep')
              .sort((a, b) => a.orderIndex - b.orderIndex)
          : [];

      const pushExistingOrDefaultSpec = (
        a: { id?: string; name: string; coord?: GeoPoint },
        b: { id?: string; name: string; coord?: GeoPoint },
      ) => {
        const existingLeg = a.id && b.id ? this.store.getLegBetween(trip.id, a.id, b.id) : undefined;
        if (existingLeg?.manualOverride) return;
        const m = existingLeg?.mode ?? trip.primaryMode;
        const avoid = existingLeg ? !!existingLeg.avoidHighways : m === 'motorcycle';
        plannedSpecs.push({ fromCoord: a.coord, toCoord: b.coord, fromName: a.name, toName: b.name, mode: m, avoidHighways: avoid });
      };

      if (prevDayStops.length > 0 && simDayStops.length > 0) {
        pushExistingOrDefaultSpec(prevDayStops[prevDayStops.length - 1]!, simDayStops[0]!);
      }
      for (let i = 0; i < simDayStops.length - 1; i++) {
        pushExistingOrDefaultSpec(simDayStops[i]!, simDayStops[i + 1]!);
      }
      if (simDayStops.length > 0 && nextDayStops.length > 0) {
        pushExistingOrDefaultSpec(simDayStops[simDayStops.length - 1]!, nextDayStops[0]!);
      } else if (simDayStops.length > 0 && !dryPlan.existingOnDay.some((s) => s.kind === 'return')) {
        const retAnchor = trip.returnPoint ?? trip.origin;
        if (retAnchor?.coord) {
          pushExistingOrDefaultSpec(simDayStops[simDayStops.length - 1]!, { name: retAnchor.name, coord: retAnchor.coord });
        }
      }
    }
    const plannedByKey = wantRecompute ? await this.precomputeRoutePlans(trip, plannedSpecs) : new Map();

    // Phase 2: Execute ALL formal writes, recomputed leg writes, and draft removals inside ONE atomic SAVEPOINT!
    const { addedStops, skippedWaypoints } = this.store.runInSavepoint(() => {
      const freshTrip = this.store.getTripById(trip.id);
      if (!freshTrip) throw new TravelInputError('当前主题方案已不存在。', 404);
      const freshRoute = this.store.getDraftRoute(route.id);
      if (!freshRoute || freshRoute.tripId !== freshTrip.id) {
        throw new TravelInputError(`候选路线不存在: ${route.id}`, 404);
      }

      const { targetDayIndex, targetDayRecord, existingOnDay, insertAt, toInsertWps, skipped, anchorStart, anchorEnd } =
        resolveInsertionPlan(freshTrip, freshRoute);

      const prevOrder = this.getOrderedTravelDayIndexes(freshTrip.id);
      const linkedMarkerIds = new Set<string>();
      for (const wp of freshRoute.waypoints) {
        if (wp.markerId) linkedMarkerIds.add(wp.markerId);
      }

      const added: TripStop[] = [];
      let dayNum = targetDayRecord?.dayIndex ?? targetDayIndex ?? 1;

      for (const wp of toInsertWps) {
        const linked = wp.markerId ? this.store.getDraftMarker(wp.markerId) : undefined;
        const createdStop = this.store.upsertStop({
          tripId: freshTrip.id,
          ...(targetDayIndex !== undefined ? { dayIndex: targetDayIndex } : {}),
          ...(input.date ? { date: input.date } : {}),
          kind: wp.kind ?? linked?.kind ?? 'sight',
          name: wp.name,
          city: wp.city ?? linked?.city ?? null,
          timezone: linked?.timezone ?? targetDayRecord?.timezone ?? freshTrip.homeTimezone,
          coord: wp.coord,
          poi: linked?.poi ?? (wp.address ? { provider: 'manual', address: wp.address } : null),
          references: linked?.references ?? null,
          notes: linked?.note ?? freshRoute.note ?? null,
        });
        added.push(createdStop);
        dayNum = createdStop.dayIndex;
      }

      if (added.length > 0) {
        const allStopsOnDay = this.store.listStops(freshTrip.id, dayNum);
        const spatialIds = new Set<string>([...existingOnDay.map((s) => s.id), ...added.map((s) => s.id)]);
        const nonSpatialStops = allStopsOnDay.filter((s) => !spatialIds.has(s.id));
        const orderedSpatial = [...existingOnDay.slice(0, insertAt), ...added, ...existingOnDay.slice(insertAt)];
        const reorderPayload = [...orderedSpatial, ...nonSpatialStops].map((s, idx) => ({
          stopId: s.id,
          dayIndex: dayNum,
          orderIndex: idx,
        }));
        this.store.reorderStops(freshTrip.id, reorderPayload);
      }

      this.syncAnchorStops(freshTrip);

      // Remove obsolete direct leg when inserting intermediate detour waypoints between existing endpoints
      if (anchorStart && anchorEnd && added.length > 0) {
        this.store.deleteLegBetween(freshTrip.id, anchorStart.id, anchorEnd.id);
      }

      // Preserve candidate route's transport mode & avoidHighways along every promoted segment,
      // explicitly clearing stale tollYuan / navUrl / transitDetails / warnings from any replaced leg!
      const promotedChain: TripStop[] = [
        ...(anchorStart ? [anchorStart] : []),
        ...added,
        ...(anchorEnd ? [anchorEnd] : []),
      ];
      const forcedLegOptions = new Map<string, { mode: TransportMode; avoidHighways: boolean }>();
      const reuseSingleLegMetrics = !wantRecompute && promotedChain.length === 2 && freshRoute.waypoints.length === 2;
      for (let i = 0; i < promotedChain.length - 1; i++) {
        const fromStop = promotedChain[i]!;
        const toStop = promotedChain[i + 1]!;
        forcedLegOptions.set(`${fromStop.id}->${toStop.id}`, {
          mode: freshRoute.mode,
          avoidHighways: !!freshRoute.avoidHighways,
        });
        if (!wantRecompute) {
          this.store.upsertLeg({
            tripId: freshTrip.id,
            dayIndex: dayNum,
            fromStopId: fromStop.id,
            toStopId: toStop.id,
            mode: freshRoute.mode,
            provider: freshTrip.defaultProvider === 'google' ? 'google' : freshTrip.defaultProvider === 'amap' ? 'amap' : 'manual',
            avoidHighways: !!freshRoute.avoidHighways,
            departureLocalTime: null,
            departureTimezone: fromStop.timezone,
            arrivalLocalTime: null,
            arrivalTimezone: toStop.timezone,
            distanceMeters: reuseSingleLegMetrics ? (freshRoute.distanceMeters ?? null) : null,
            durationSeconds: reuseSingleLegMetrics ? (freshRoute.durationSeconds ?? null) : null,
            tollYuan: null,
            transferBufferMinutes: null,
            transitDetails: null,
            routeSummary: reuseSingleLegMetrics ? (freshRoute.routeSummary ?? null) : null,
            polyline: reuseSingleLegMetrics ? (freshRoute.polyline ?? null) : null,
            polylineCrs: reuseSingleLegMetrics && freshRoute.polyline ? (freshRoute.polylineCrs ?? null) : null,
            warnings: [],
            navUrl: null,
            manualOverride: false,
          });
        }
      }

      const affectedDays = this.expandWithFollowingDays(freshTrip.id, [dayNum]);
      if (wantRecompute) {
        this.applyPrecomputedLegsForDays(freshTrip, affectedDays, plannedByKey, forcedLegOptions);
      }

      const nextOrder = this.getOrderedTravelDayIndexes(freshTrip.id);
      const pruneDays = new Set<number>([...prevOrder, ...nextOrder, ...affectedDays]);
      for (const d of pruneDays) {
        const keep = new Set(this.computeExpectedPairsForDay(freshTrip.id, d).map(([a, b]) => `${a.id}->${b.id}`));
        this.store.deleteStaleAutoLegs(freshTrip.id, d, keep);
      }

      this.store.removeDraftRoute(freshTrip.id, freshRoute.id);
      if (input.removeLinkedMarkers !== false) {
        for (const mid of linkedMarkerIds) {
          this.store.removeDraftMarker(freshTrip.id, mid);
        }
      }

      return { addedStops: added, skippedWaypoints: skipped };
    });

    this.onChanged?.(topicId);
    return { addedStops, skippedWaypoints, bundle: this.requireBundle(topicId, trip.id) };
  }

  clearDrafts(
    topicId: string,
    tripId?: string,
  ): { removedMarkers: number; removedRoutes: number; bundle: TripBundle } {
    const trip = this.store.getTripByTopic(topicId, tripId);
    if (!trip) throw new Error('当前主题尚未创建行程。');
    const res = this.store.clearDrafts(trip.id);
    if (res.removedMarkers > 0 || res.removedRoutes > 0) {
      this.onChanged?.(topicId);
    }
    return { ...res, bundle: this.requireBundle(topicId, trip.id) };
  }

  async recomputeRoutes(
    topicId: string,
    opts: { tripId?: string; dayIndex?: number; refreshWeather?: boolean; forceOverwriteManual?: boolean } = {},
  ): Promise<{ recomputedLegs: number; updatedWeatherDays: number; weatherWarnings: string[]; bundle?: TripBundle; discarded?: boolean }> {
    const initial = this.requireBundle(topicId, opts.tripId);
    const { trip } = initial;
    this.syncAnchorStops(trip);

    const allDayIndexes = this.getOrderedTravelDayIndexes(trip.id);
    const targetDays = opts.dayIndex != null ? [opts.dayIndex] : allDayIndexes;

    let recomputedLegs = 0;
    let updatedWeatherDays = 0;
    const weatherWarnings: string[] = [];

    for (const dayIndex of targetDays) {
      // Snapshot existing legs BEFORE any deletion so per-leg mode & avoidHighways are preserved!
      const prevLegsByPair = new Map<string, TripLeg>();
      for (const l of this.store.listLegs(trip.id, dayIndex)) {
        prevLegsByPair.set(`${l.fromStopId}->${l.toStopId}`, l);
      }

      const pairs = this.computeExpectedPairsForDay(trip.id, dayIndex);
      for (const [origFrom, origTo] of pairs) {
        const pairKey = `${origFrom.id}->${origTo.id}`;
        const from = this.store.getStop(origFrom.id);
        const to = this.store.getStop(origTo.id);
        if (!from || !to || from.tripId !== trip.id || to.tripId !== trip.id || from.status === 'skipped' || to.status === 'skipped') {
          continue;
        }
        const existing = this.store.getLegBetween(trip.id, from.id, to.id) ?? prevLegsByPair.get(pairKey);
        if (existing?.manualOverride && !opts.forceOverwriteManual) continue;
        if (!from.coord || !to.coord) {
          // Endpoint lacks coordinates: invalidate any stale computed metrics while keeping mode/avoidHighways
          if (existing) {
            this.store.invalidateAutoLegById(trip.id, existing.id, !!opts.forceOverwriteManual);
          }
          continue;
        }

        const expectedFromCoord = { ...from.coord };
        const expectedToCoord = { ...to.coord };
        const expectedFromTz = from.timezone;
        const expectedToTz = to.timezone;
        const expectedFromName = from.name;
        const expectedToName = to.name;

        const latestTrip = this.store.getTripById(trip.id) ?? trip;
        const mode: TransportMode = existing?.mode ?? latestTrip.primaryMode;
        const avoidHighways = existing ? !!existing.avoidHighways : mode === 'motorcycle';
        const providerPref: MapProviderId | 'auto' = latestTrip.defaultProvider === 'baidu' ? 'auto' : latestTrip.defaultProvider;

        const planned = await this.router.planRoute({
          origin: expectedFromCoord,
          destination: expectedToCoord,
          mode,
          avoidHighways,
          provider: providerPref,
          originName: expectedFromName,
          destinationName: expectedToName,
        });

        // Re-verify endpoints, adjacency on this day, and leg settings before writing back
        // so in-flight route responses can never overwrite newer coordinates, reordered stops, or leg overrides.
        const currentTrip = this.store.getTripById(trip.id);
        const currentFrom = this.store.getStop(from.id);
        const currentTo = this.store.getStop(to.id);
        if (
          !currentTrip ||
          !currentFrom ||
          currentFrom.tripId !== trip.id ||
          currentFrom.status === 'skipped' ||
          !sameCoord(currentFrom.coord, expectedFromCoord) ||
          currentFrom.timezone !== expectedFromTz ||
          currentFrom.name !== expectedFromName ||
          !currentTo ||
          currentTo.tripId !== trip.id ||
          currentTo.status === 'skipped' ||
          !sameCoord(currentTo.coord, expectedToCoord) ||
          currentTo.timezone !== expectedToTz ||
          currentTo.name !== expectedToName
        ) {
          continue;
        }

        const currentPairs = this.computeExpectedPairsForDay(trip.id, dayIndex);
        if (!currentPairs.some(([a, b]) => a.id === from.id && b.id === to.id)) {
          continue;
        }

        const currentLeg = this.store.getLegBetween(trip.id, from.id, to.id);
        if (currentLeg) {
          if (currentLeg.manualOverride && !opts.forceOverwriteManual) continue;
          if (currentLeg.mode !== mode || !!currentLeg.avoidHighways !== avoidHighways) continue;
        } else {
          if (currentTrip.primaryMode !== mode || (mode === 'motorcycle') !== avoidHighways) continue;
        }

        const currentDay = this.store.getDay(trip.id, dayIndex);
        const warnings = [...planned.warnings];
        const shift = describeTimezoneShift(currentFrom.timezone, currentTo.timezone, {
          departureLocal: currentLeg?.departureLocalTime,
          arrivalLocal: currentLeg?.arrivalLocalTime,
          fallbackDate: currentDay?.date || currentTrip.startDate,
        });
        if (shift) warnings.push(shift);

        this.store.upsertLeg({
          tripId: trip.id,
          dayIndex,
          fromStopId: from.id,
          toStopId: to.id,
          mode,
          provider: planned.provider,
          avoidHighways,
          departureTimezone: currentFrom.timezone,
          arrivalTimezone: currentTo.timezone,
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

      // Delete only stale auto legs that are no longer in the FRESH current pair sequence
      const freshKeepPairs = new Set(this.computeExpectedPairsForDay(trip.id, dayIndex).map(([a, b]) => `${a.id}->${b.id}`));
      this.store.deleteStaleAutoLegs(trip.id, dayIndex, freshKeepPairs);

      if (opts.refreshWeather) {
        const weatherDay = this.store.getDay(trip.id, dayIndex);
        const anchorStop = this.pickWeatherAnchorStop(trip.id, dayIndex);
        if (weatherDay && anchorStop?.coord) {
          const expectedDate = weatherDay.date ?? null;
          const expectedTimezone = weatherDay.timezone;
          const expectedStopId = anchorStop.id;
          const expectedCoord = { ...anchorStop.coord };
          try {
            const w = await this.router.getWeather({
              coord: expectedCoord,
              timezone: expectedTimezone,
              days: 16,
            });

            // Re-verify day date, timezone, and query point before writing back so in-flight responses
            // can never overwrite a rescheduled day or revert concurrent edits (e.g. title).
            const currentDay = this.store.getDay(trip.id, dayIndex);
            const currentAnchor = this.pickWeatherAnchorStop(trip.id, dayIndex);
            const stillMatches =
              !!currentDay &&
              (currentDay.date ?? null) === expectedDate &&
              currentDay.timezone === expectedTimezone &&
              !!currentAnchor &&
              currentAnchor.id === expectedStopId &&
              sameCoord(currentAnchor.coord, expectedCoord);

            if (stillMatches) {
              const matched = expectedDate
                ? w.forecast.find((f) => f.date === expectedDate)
                : w.forecast[dayIndex - 1];

              if (matched) {
                const wrote = this.store.updateDayWeather(
                  trip.id,
                  dayIndex,
                  {
                    source: w.source,
                    summary: matched.summary,
                    tempMinC: matched.tempMinC,
                    tempMaxC: matched.tempMaxC,
                    precipProb: matched.precipProb,
                    windMaxKmh: matched.windMaxKmh,
                    unavailable: false,
                    fetchedAt: Date.now(),
                  },
                  { date: expectedDate, timezone: expectedTimezone },
                );
                if (wrote) updatedWeatherDays++;
              } else {
                const latestAvail = w.forecast[w.forecast.length - 1]?.date;
                const msg = expectedDate
                  ? `暂无 ${expectedDate} 天气预报（当前预报窗口仅覆盖至 ${latestAvail ?? '近 16 天'}）`
                  : `Day ${dayIndex} 超出当前天气预报范围，暂无预报`;
                const wrote = this.store.updateDayWeather(
                  trip.id,
                  dayIndex,
                  {
                    source: w.source,
                    summary: msg,
                    unavailable: true,
                    fetchedAt: Date.now(),
                  },
                  { date: expectedDate, timezone: expectedTimezone },
                );
                if (wrote) weatherWarnings.push(msg);
              }
            }

            if (w.elevationM != null) {
              const latestStop = this.store.getStop(expectedStopId);
              if (
                latestStop &&
                latestStop.tripId === trip.id &&
                latestStop.elevationM == null &&
                sameCoord(latestStop.coord, expectedCoord)
              ) {
                this.store.updateStopElevation(trip.id, expectedStopId, w.elevationM);
              }
            }
          } catch {
            // Keep existing weather snapshot if upstream weather temporarily unavailable
          }
        }
      }
    }

    const latestTrip = this.store.getTripByTopic(topicId);
    if (!latestTrip || latestTrip.id !== trip.id) {
      return {
        recomputedLegs,
        updatedWeatherDays,
        weatherWarnings,
        discarded: true,
        bundle: latestTrip ? this.getBundle(topicId) : undefined,
      };
    }

    this.onChanged?.(topicId);
    return { recomputedLegs, updatedWeatherDays, weatherWarnings, bundle: this.requireBundle(topicId, trip.id) };
  }

  /**
   * Generate phone sync deliverables (Amap personal map + QR SVG, Google Maps multi-mode links,
   * Amap complete chained segment links, KML/GPX, itinerary.md) and persist them into topic `artifacts/`.
   */
  async syncPhoneAndExports(
    topicId: string,
    tripId?: string,
  ): Promise<{ sync?: PhoneSyncSummary; bundle?: TripBundle; discarded?: boolean }> {
    const initial = this.requireBundle(topicId, tripId);
    this.syncAnchorStops(initial.trip);
    const bundle = this.requireBundle(topicId, initial.trip.id);
    const { trip, days, stops } = bundle;
    const expectedTripId = trip.id;
    const expectedVersion = trip.version;
    const { googleDayUrls, amapDayUrls } = buildDayNavLinks(bundle);

    let amapPersonalMapUrl: string | undefined;
    let amapQrSvg: string | undefined;
    let amapNote: string | undefined;

    const dayIndexes = orderTravelDayIndexes(
      days,
      stops.filter((s) => s.kind !== 'prep').map((s) => s.dayIndex),
    );
    const lines: AmapPersonalMapLine[] = [];
    for (const dayIndex of dayIndexes) {
      const day = days.find((d) => d.dayIndex === dayIndex);
      const pts = stops
        .filter((s) => s.dayIndex === dayIndex && s.kind !== 'prep' && s.status !== 'skipped' && s.coord && s.poi?.provider === 'amap' && s.poi.poiId)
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
        amapNote = '未配置高德 Web服务 Key，暂未生成高德个人专属地图；已生成按段高德导航链接与 KML/GPX。';
      } else if (lines.length === 0) {
        amapNote = '当前点位缺少高德 poiId（请先用 travel.search_poi 绑定真实高德 POI），已生成按段导航链接。';
      } else {
        try {
          const created = await this.router.createAmapPersonalMap(trip.title, lines);
          amapPersonalMapUrl = created.url;
          amapQrSvg = renderQrSvg(created.url, { title: `${trip.title} · 高德个人专属地图` });
        } catch (err) {
          amapNote = `高德个人专属地图生成失败（${err instanceof Error ? err.message : String(err)}），已保留按段高德导航链接。`;
        }
      }
    }

    // Re-verify the trip still exists with the same ID & version BEFORE persisting DB or writing artifacts/
    // so a delayed sync from a deleted/replaced/edited trip can NEVER overwrite a newer trip's exports or phoneSync.
    const latestTrip = this.store.getTripByTopic(topicId, expectedTripId);
    const activeTrip = this.store.getTripByTopic(topicId);
    if (!latestTrip || latestTrip.id !== expectedTripId || latestTrip.version !== expectedVersion) {
      return {
        discarded: true,
        sync: activeTrip?.phoneSync,
        bundle: activeTrip ? this.getBundle(topicId, activeTrip.id) : undefined,
      };
    }

    if (!amapQrSvg && amapDayUrls[0]?.url) {
      amapQrSvg = renderQrSvg(amapDayUrls[0].url, { title: `${trip.title} · ${amapDayUrls[0].label}` });
    }

    if (!/^[A-Za-z0-9_-]+$/.test(expectedTripId)) {
      throw new Error(`非法方案编号: ${expectedTripId}`);
    }

    const topicDir = this.getTopicDir(topicId);
    // Isolate each plan's deliverables under `artifacts/plans/<tripId>/` so syncing Plan B
    // NEVER overwrites Plan A's files or legacy 0.1.x root `artifacts/` references!
    const planRelDir = `artifacts/plans/${expectedTripId}`;
    const kmlFile = topicDir ? `${planRelDir}/route.kml` : undefined;
    const gpxFile = topicDir ? `${planRelDir}/route.gpx` : undefined;
    const itineraryFile = topicDir ? `${planRelDir}/itinerary.md` : undefined;
    const amapQrFile = topicDir && amapQrSvg ? `${planRelDir}/amap-personal-map-qr.svg` : undefined;

    const draftSync: PhoneSyncSummary = {
      amapPersonalMapUrl,
      amapPersonalMapAt: amapPersonalMapUrl ? Date.now() : undefined,
      amapQrSvg,
      amapNote,
      googleDayUrls,
      amapDayUrls,
      kmlFile,
      gpxFile,
      itineraryFile,
      amapQrFile,
      syncedAt: Date.now(),
    };

    const latestBundle = this.requireBundle(topicId, expectedTripId);
    const previewBundle: TripBundle = {
      ...latestBundle,
      trip: {
        ...latestBundle.trip,
        phoneSync: draftSync,
        version: latestTrip.version + 1,
      },
    };

    // Stage full exports into same-directory temp files, backup existing targets via renameSync,
    // and promote atomically BEFORE committing phoneSync; rollback cleanly if DB commit fails.
    let exportCommit: StagedCommitHandle | undefined;
    if (topicDir && kmlFile && gpxFile && itineraryFile) {
      const filesDir = join(topicDir, planRelDir);
      const targets: AtomicFileEntry[] = [
        { path: join(topicDir, kmlFile), content: buildKml(previewBundle) },
        { path: join(topicDir, gpxFile), content: buildGpx(previewBundle) },
        ...(amapQrSvg && amapQrFile ? [{ path: join(topicDir, amapQrFile), content: amapQrSvg }] : []),
        { path: join(topicDir, itineraryFile), content: buildItineraryMarkdown(previewBundle) },
      ];
      exportCommit = stageAndPromoteFiles(filesDir, targets, this.fsOps);
    }

    let savedTrip: Trip | undefined;
    try {
      savedTrip = this.store.savePhoneSync(expectedTripId, draftSync, expectedVersion);
    } catch (err) {
      exportCommit?.rollback();
      throw err;
    }
    if (!savedTrip) {
      exportCommit?.rollback();
      const currentAfter = this.store.getTripByTopic(topicId);
      return {
        discarded: true,
        sync: currentAfter?.phoneSync,
        bundle: currentAfter ? this.getBundle(topicId, currentAfter.id) : undefined,
      };
    }

    exportCommit?.finalize();
    const updatedBundle = this.requireBundle(topicId, expectedTripId);
    this.onChanged?.(topicId);
    return { sync: draftSync, bundle: updatedBundle };
  }

  /** Build board payload consumed by Hostlet console PDL view & map iframe island. Never exposes server secrets. */
  buildBoardPayload(topicId: string, tripId?: string) {
    const bundle = this.getBundle(topicId, tripId) ?? this.getBundle(topicId);
    const topicPlans = this.listTopicPlans(topicId);
    const rawCfg = this.getMapClientConfig();

    // Without a bound trip, return only boolean capability flags (no frontend keys either).
    if (!bundle) {
      return {
        hasTrip: false,
        topicId,
        activeTripId: '',
        topicPlans,
        mapConfig: {
          hasAmapKey: rawCfg.hasAmapKey,
          hasAmapJsKey: !!rawCfg.amapJsKey,
          hasAmapProxy: rawCfg.hasAmapProxy,
          hasGoogleKey: rawCfg.hasGoogleKey,
          hasGoogleJsKey: rawCfg.hasGoogleJsKey,
        },
        trips: this.listTripsSummary(),
      };
    }

    const wgsLegs = extractLegWgs84Points(bundle);
    const gcjLegs = extractLegGcj02Points(bundle);

    const travelOrder = orderTravelDayIndexes(
      bundle.days,
      bundle.stops.filter((s) => s.kind !== 'prep').map((s) => s.dayIndex),
    );
    const dayRank = new Map(travelOrder.map((d, idx) => [d, idx]));
    const mapStops = bundle.stops
      .filter((s) => s.status !== 'skipped' && s.coord && s.kind !== 'prep' && s.dayIndex >= 1)
      .slice()
      .sort((a, b) => (dayRank.get(a.dayIndex) ?? 9999) - (dayRank.get(b.dayIndex) ?? 9999) || a.orderIndex - b.orderIndex)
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
        notes: s.notes ?? '',
        wgs84: convertPoint(s.coord!, 'wgs84'),
        gcj02: convertPoint(s.coord!, 'gcj02'),
        amapNavUrl: s.poi?.url ?? '',
      }));

    const mapLegs = bundle.legs
      .filter((l) => l.dayIndex >= 1 && isLegActiveInOrder(l, bundle.days, bundle.stops))
      .slice()
      .sort((a, b) => (dayRank.get(a.dayIndex) ?? 9999) - (dayRank.get(b.dayIndex) ?? 9999))
      .map((l) => ({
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

    const mapDraftMarkers = (bundle.draftMarkers ?? []).map((m) => ({
      id: m.id,
      groupName: m.groupName ?? '',
      name: m.name,
      kind: m.kind,
      city: m.city ?? '',
      timezone: m.timezone ?? '',
      address: m.poi?.address ?? '',
      suggestedDay: m.suggestedDay ?? null,
      note: m.note ?? '',
      color: m.color ?? '',
      wgs84: convertPoint(m.coord, 'wgs84'),
      gcj02: convertPoint(m.coord, 'gcj02'),
    }));

    const mapDraftRoutes = (bundle.draftRoutes ?? []).map((r) => {
      let wgs84: [number, number][] = [];
      let gcj02: [number, number][] = [];
      if (r.polyline) {
        const crs = r.polylineCrs ?? 'wgs84';
        const decoded = decodePolyline(r.polyline);
        wgs84 = decoded.map(([lat, lng]) => {
          const p = convertPoint({ lat, lng, crs }, 'wgs84');
          return [p.lat, p.lng];
        });
        gcj02 = decoded.map(([lat, lng]) => {
          const p = convertPoint({ lat, lng, crs }, 'gcj02');
          return [p.lat, p.lng];
        });
      }
      if (wgs84.length < 2) {
        wgs84 = r.waypoints.map((w) => {
          const p = convertPoint(w.coord, 'wgs84');
          return [p.lat, p.lng];
        });
        gcj02 = r.waypoints.map((w) => {
          const p = convertPoint(w.coord, 'gcj02');
          return [p.lat, p.lng];
        });
      }
      return {
        id: r.id,
        name: r.name,
        mode: r.mode,
        avoidHighways: !!r.avoidHighways,
        distanceMeters: r.distanceMeters ?? 0,
        durationSeconds: r.durationSeconds ?? 0,
        routeSummary: r.routeSummary ?? '',
        suggestedDay: r.suggestedDay ?? null,
        color: r.color ?? '',
        note: r.note ?? '',
        waypointNames: r.waypoints.map((w) => w.name),
        wgs84,
        gcj02,
      };
    });

    return {
      hasTrip: true,
      topicId,
      activeTripId: bundle.trip.id,
      topicPlans,
      mapConfig: {
        amapJsKey: rawCfg.amapJsKey,
        hasAmapJsKey: !!rawCfg.amapJsKey,
        hasAmapProxy: rawCfg.hasAmapProxy,
        googleMapsJsKey: rawCfg.googleMapsJsKey,
        hasAmapKey: rawCfg.hasAmapKey,
        hasGoogleKey: rawCfg.hasGoogleKey,
        hasGoogleJsKey: rawCfg.hasGoogleJsKey,
      },
      bundle,
      mapData: {
        tripId: bundle.trip.id,
        tripTitle: bundle.trip.title,
        region: bundle.trip.region,
        defaultProvider: bundle.trip.defaultProvider,
        origin: bundle.trip.origin.coord
          ? {
              name: bundle.trip.origin.name,
              city: bundle.trip.origin.city,
              timezone: bundle.trip.origin.timezone,
              wgs84: convertPoint(bundle.trip.origin.coord, 'wgs84'),
              gcj02: convertPoint(bundle.trip.origin.coord, 'gcj02'),
            }
          : null,
        returnPoint: (bundle.trip.returnPoint ?? bundle.trip.origin).coord
          ? (() => {
              const rp = bundle.trip.returnPoint ?? bundle.trip.origin;
              return {
                name: rp.name,
                city: rp.city,
                timezone: rp.timezone,
                wgs84: convertPoint(rp.coord!, 'wgs84'),
                gcj02: convertPoint(rp.coord!, 'gcj02'),
              };
            })()
          : null,
        stops: mapStops,
        legs: mapLegs,
        draftMarkers: mapDraftMarkers,
        draftRoutes: mapDraftRoutes,
      },
      trips: this.listTripsSummary(),
    };
  }
}
