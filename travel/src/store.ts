import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { GeoPoint } from './geo.ts';
import {
  analyzeTrip,
  assertSafeNavUrl,
  assertValidIsoDate,
  assertValidLocalDateTime,
  assertValidLocalTime,
  assertValidTimezone,
  sortTripDaysCanonical,
  type AnchorPlace,
  type DraftMarker,
  type DraftRoute,
  type DraftRouteWaypoint,
  type MapProviderId,
  type PhoneSyncSummary,
  type PhysicalLoad,
  type PoiMetadata,
  type PrepCategory,
  type PrepItem,
  type StopAlternative,
  type StopKind,
  type StopReference,
  type StopStatus,
  type TimeSlot,
  type TransitDetails,
  type TransportMode,
  type Trip,
  type TripBundle,
  type TripDay,
  type TripLeg,
  type TripRegion,
  type TripStop,
  type WeatherSnapshot,
} from './model.ts';

function genId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export interface UpsertTripInput {
  topicId: string;
  tripId?: string;
  createNew?: boolean;
  title: string;
  region?: TripRegion;
  defaultProvider?: MapProviderId;
  primaryMode?: TransportMode;
  homeTimezone?: string;
  origin: AnchorPlace;
  returnPoint?: AnchorPlace | null;
  startDate?: string | null;
  endDate?: string | null;
  currency?: string;
  budgetTotal?: number | null;
  gearAndSafetyNotes?: string | null;
  baseVersion?: number;
}

export interface UpsertPrepItemInput {
  id?: string;
  tripId: string;
  category?: PrepCategory;
  text?: string;
  done?: boolean;
  note?: string | null;
  orderIndex?: number;
}

export interface UpsertDayInput {
  tripId: string;
  dayIndex: number;
  date?: string | null;
  timezone?: string;
  title: string;
  cities?: string[];
  physicalLoad?: PhysicalLoad | null;
  weather?: WeatherSnapshot | null;
  environmentNotes?: string | null;
  safetyNotes?: string | null;
}

function sanitizeReferences(refs?: StopReference[] | null): StopReference[] {
  if (!Array.isArray(refs)) return [];
  const out: StopReference[] = [];
  for (const r of refs) {
    if (!r || typeof r.url !== 'string') continue;
    const url = r.url.trim();
    if (!url) continue;
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`参考链接格式无效: ${url}`);
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error(`参考链接仅支持 http/https 协议: ${url}`);
    }
    const title = typeof r.title === 'string' && r.title.trim() ? r.title.trim() : parsed.hostname;
    out.push({ title, url: parsed.toString() });
    if (out.length >= 20) break;
  }
  return out;
}

function sanitizeShortLabel(raw: unknown, strict = true): string | undefined {
  if (raw == null) return undefined;
  if (typeof raw !== 'string') {
    if (strict) throw new Error('shortLabel 必须为字符串');
    return undefined;
  }
  const clean = raw.replace(/[\r\n]+/g, ' ').trim();
  if (!clean) return undefined;
  if (clean.length > 24) {
    if (strict) throw new Error('短标签最多 24 个字符');
    return clean.slice(0, 24);
  }
  return clean;
}

function decodeStopPoiAndRefs(raw: unknown): { poi?: PoiMetadata; references?: StopReference[]; shortLabel?: string } {
  if (typeof raw !== 'string' || !raw) return {};
  const parsed = parseJson<Record<string, unknown> | undefined>(raw, undefined);
  if (!parsed || typeof parsed !== 'object') return {};
  const rawRefs = Array.isArray(parsed.references) ? (parsed.references as StopReference[]) : [];
  const safeRefs: StopReference[] = [];
  for (const r of rawRefs) {
    if (!r || typeof r.url !== 'string') continue;
    try {
      const u = new URL(r.url.trim());
      if (u.protocol === 'https:' || u.protocol === 'http:') {
        safeRefs.push({ title: (typeof r.title === 'string' && r.title.trim()) || u.hostname, url: u.toString() });
      }
    } catch {
      // ignore invalid stored ref
    }
  }
  const shortLabel = sanitizeShortLabel(parsed.shortLabel, false);
  const rest: Record<string, unknown> = { ...parsed };
  delete rest.references;
  delete rest.shortLabel;
  const hasPoiDetails =
    Boolean(rest.poiId || rest.address || rest.openingHours || rest.rating != null || rest.phone || rest.url) ||
    (typeof rest.provider === 'string' && rest.provider !== 'manual');
  return {
    poi: hasPoiDetails ? (rest as unknown as PoiMetadata) : undefined,
    references: safeRefs.length ? safeRefs : undefined,
    shortLabel,
  };
}

function encodeStopPoiAndRefs(
  poi?: PoiMetadata | null,
  references?: StopReference[] | null,
  shortLabel?: string | null,
): string | null {
  const cleanRefs = sanitizeReferences(references);
  const cleanShortLabel = sanitizeShortLabel(shortLabel, true);
  if (!poi && cleanRefs.length === 0 && !cleanShortLabel) return null;
  const obj: Record<string, unknown> = poi ? { ...poi } : { provider: 'manual' };
  if (cleanRefs.length > 0) obj.references = cleanRefs;
  if (cleanShortLabel) obj.shortLabel = cleanShortLabel;
  return JSON.stringify(obj);
}

export interface UpsertStopInput {
  id?: string;
  tripId: string;
  dayIndex?: number;
  date?: string | null;
  orderIndex?: number;
  kind: StopKind;
  name: string;
  shortLabel?: string | null;
  city?: string | null;
  timezone?: string;
  timeSlot?: TimeSlot | null;
  startTime?: string | null;
  endTime?: string | null;
  stayMinutes?: number | null;
  coord?: GeoPoint | null;
  elevationM?: number | null;
  poi?: PoiMetadata | null;
  references?: StopReference[] | null;
  costEstimate?: number | null;
  bookingNote?: string | null;
  riskNote?: string | null;
  notes?: string | null;
  alternatives?: StopAlternative[];
  status?: StopStatus;
}

export interface UpsertLegInput {
  id?: string;
  tripId: string;
  dayIndex: number;
  fromStopId: string;
  toStopId: string;
  mode: TransportMode;
  provider?: MapProviderId;
  avoidHighways?: boolean;
  departureLocalTime?: string | null;
  departureTimezone?: string | null;
  arrivalLocalTime?: string | null;
  arrivalTimezone?: string | null;
  distanceMeters?: number | null;
  durationSeconds?: number | null;
  tollYuan?: number | null;
  transferBufferMinutes?: number | null;
  transitDetails?: TransitDetails | null;
  routeSummary?: string | null;
  polyline?: string | null;
  polylineCrs?: 'gcj02' | 'wgs84' | null;
  warnings?: string[];
  navUrl?: string | null;
  manualOverride?: boolean;
}

export interface UpsertDraftMarkerInput {
  id?: string;
  tripId: string;
  groupName?: string | null;
  name: string;
  kind?: StopKind;
  city?: string | null;
  timezone?: string | null;
  coord: GeoPoint;
  poi?: PoiMetadata | null;
  references?: StopReference[] | null;
  suggestedDay?: number | null;
  note?: string | null;
  color?: string | null;
  orderIndex?: number;
}

export interface UpsertDraftRouteInput {
  id?: string;
  tripId: string;
  name: string;
  mode?: TransportMode;
  avoidHighways?: boolean;
  waypoints: DraftRouteWaypoint[];
  distanceMeters?: number | null;
  durationSeconds?: number | null;
  routeSummary?: string | null;
  polyline?: string | null;
  polylineCrs?: 'gcj02' | 'wgs84' | null;
  suggestedDay?: number | null;
  color?: string | null;
  note?: string | null;
}

export class TravelStore {
  private readonly db: DatabaseSync;
  private savepointSeq = 0;

  constructor(dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    try {
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
      this.migrate();
    } catch (err) {
      try {
        this.db.close();
      } catch {
        // ignore close error on failed init
      }
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }

  /** Execute a synchronous batch of store mutations atomically inside a nested-safe SQLite SAVEPOINT. */
  runInSavepoint<T>(fn: () => T): T {
    const sp = `sp_batch_${++this.savepointSeq}_${Date.now().toString(36)}`;
    this.db.exec(`SAVEPOINT ${sp}`);
    try {
      const result = fn();
      this.db.exec(`RELEASE SAVEPOINT ${sp}`);
      return result;
    } catch (err) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp};`);
      } catch {
        // ignore rollback error if connection closed
      }
      throw err;
    }
  }

  /** Execute a synchronous dry-run plan inside a SQLite SAVEPOINT that ALWAYS rolls back before returning. */
  runDrySavepoint<T>(fn: () => T): T {
    const sp = `sp_dry_${++this.savepointSeq}_${Date.now().toString(36)}`;
    this.db.exec(`SAVEPOINT ${sp}`);
    try {
      return fn();
    } finally {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp};`);
      } catch {
        // ignore rollback error if connection closed
      }
    }
  }

  private migrate(): void {
    // Fail fast BEFORE touching any table if opened against an unmigrated 0.1.x DB —
    // never disable foreign keys or rebuild tables on plugin startup.
    const existingTrips = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'trips'")
      .get() as { sql?: string } | undefined;
    const existingSql = String(existingTrips?.sql ?? '');
    if (existingSql) {
      const isLegacyV1Schema =
        /topic_id\s+TEXT\s+NOT\s+NULL\s+UNIQUE/i.test(existingSql) || !/\bis_active\b/i.test(existingSql);
      if (isLegacyV1Schema) {
        throw new Error(
          '检测到旧版 travel 0.1.x 数据库 schema（trips.topic_id 带 UNIQUE 约束或缺少 is_active）。' +
            '请先使用一次性离线脚本完成备份与转换：node travel/scripts/migrate-0.1-to-0.2.mjs --apply <travel.db>',
        );
      }
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS trips (
        id TEXT PRIMARY KEY,
        topic_id TEXT NOT NULL,
        title TEXT NOT NULL,
        region TEXT NOT NULL DEFAULT 'cn',
        default_provider TEXT NOT NULL DEFAULT 'amap',
        primary_mode TEXT NOT NULL DEFAULT 'drive',
        home_timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
        origin_json TEXT NOT NULL,
        return_point_json TEXT,
        start_date TEXT,
        end_date TEXT,
        currency TEXT NOT NULL DEFAULT 'CNY',
        budget_total REAL,
        gear_and_safety_notes TEXT,
        phone_sync_json TEXT,
        is_active INTEGER NOT NULL DEFAULT 1,
        version INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS trip_days (
        id TEXT PRIMARY KEY,
        trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
        day_index INTEGER NOT NULL,
        date TEXT,
        timezone TEXT NOT NULL,
        title TEXT NOT NULL,
        cities_json TEXT NOT NULL DEFAULT '[]',
        physical_load TEXT,
        weather_json TEXT,
        environment_notes TEXT,
        safety_notes TEXT,
        updated_at INTEGER NOT NULL,
        UNIQUE(trip_id, day_index)
      );

      CREATE TABLE IF NOT EXISTS trip_stops (
        id TEXT PRIMARY KEY,
        trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
        day_index INTEGER NOT NULL,
        order_index INTEGER NOT NULL,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        city TEXT,
        timezone TEXT NOT NULL,
        time_slot TEXT,
        start_time TEXT,
        end_time TEXT,
        stay_minutes INTEGER,
        coord_json TEXT,
        elevation_m REAL,
        poi_json TEXT,
        cost_estimate REAL,
        booking_note TEXT,
        risk_note TEXT,
        notes TEXT,
        alternatives_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'planned',
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_trip_stops_order ON trip_stops(trip_id, day_index, order_index);

      CREATE TABLE IF NOT EXISTS trip_legs (
        id TEXT PRIMARY KEY,
        trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
        day_index INTEGER NOT NULL,
        from_stop_id TEXT NOT NULL REFERENCES trip_stops(id) ON DELETE CASCADE,
        to_stop_id TEXT NOT NULL REFERENCES trip_stops(id) ON DELETE CASCADE,
        mode TEXT NOT NULL,
        provider TEXT NOT NULL DEFAULT 'manual',
        avoid_highways INTEGER NOT NULL DEFAULT 0,
        departure_local_time TEXT,
        departure_timezone TEXT,
        arrival_local_time TEXT,
        arrival_timezone TEXT,
        distance_meters REAL,
        duration_seconds REAL,
        toll_yuan REAL,
        transfer_buffer_minutes INTEGER,
        transit_details_json TEXT,
        route_summary TEXT,
        polyline TEXT,
        polyline_crs TEXT,
        warnings_json TEXT NOT NULL DEFAULT '[]',
        nav_url TEXT,
        manual_override INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        CHECK(from_stop_id != to_stop_id),
        UNIQUE(trip_id, from_stop_id, to_stop_id)
      );
      CREATE INDEX IF NOT EXISTS idx_trip_legs_day ON trip_legs(trip_id, day_index);

      CREATE TABLE IF NOT EXISTS trip_prep_items (
        id TEXT PRIMARY KEY,
        trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
        category TEXT NOT NULL DEFAULT 'general',
        text TEXT NOT NULL,
        done INTEGER NOT NULL DEFAULT 0,
        note TEXT,
        order_index INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_trip_prep_order ON trip_prep_items(trip_id, order_index);

      CREATE TABLE IF NOT EXISTS trip_draft_markers (
        id TEXT PRIMARY KEY,
        trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
        group_name TEXT,
        name TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'sight',
        city TEXT,
        timezone TEXT,
        coord_json TEXT NOT NULL,
        poi_json TEXT,
        suggested_day INTEGER,
        note TEXT,
        color TEXT,
        order_index INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_trip_draft_markers_order ON trip_draft_markers(trip_id, order_index);

      CREATE TABLE IF NOT EXISTS trip_draft_routes (
        id TEXT PRIMARY KEY,
        trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'drive',
        avoid_highways INTEGER NOT NULL DEFAULT 0,
        waypoints_json TEXT NOT NULL,
        distance_meters REAL,
        duration_seconds REAL,
        route_summary TEXT,
        polyline TEXT,
        polyline_crs TEXT,
        suggested_day INTEGER,
        color TEXT,
        note TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_trip_draft_routes_trip ON trip_draft_routes(trip_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS api_cache (
        cache_key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
    `);

    this.db.exec('CREATE INDEX IF NOT EXISTS idx_trips_topic_active ON trips(topic_id, is_active DESC, updated_at DESC);');
  }

  private bumpVersion(tripId: string, now = Date.now()): void {
    this.db.prepare('UPDATE trips SET version = version + 1, updated_at = ? WHERE id = ?').run(now, tripId);
  }

  private rowToTrip(row: Record<string, unknown>): Trip {
    return {
      id: String(row.id),
      topicId: String(row.topic_id),
      title: String(row.title),
      region: row.region as TripRegion,
      defaultProvider: row.default_provider as MapProviderId,
      primaryMode: row.primary_mode as TransportMode,
      homeTimezone: String(row.home_timezone),
      origin: parseJson<AnchorPlace>(row.origin_json, { name: '', city: '', timezone: 'Asia/Shanghai' }),
      returnPoint: row.return_point_json ? parseJson<AnchorPlace | undefined>(row.return_point_json, undefined) : undefined,
      startDate: typeof row.start_date === 'string' ? row.start_date : undefined,
      endDate: typeof row.end_date === 'string' ? row.end_date : undefined,
      currency: String(row.currency || 'CNY'),
      budgetTotal: typeof row.budget_total === 'number' ? row.budget_total : undefined,
      gearAndSafetyNotes: typeof row.gear_and_safety_notes === 'string' ? row.gear_and_safety_notes : undefined,
      phoneSync: row.phone_sync_json ? parseJson<PhoneSyncSummary | undefined>(row.phone_sync_json, undefined) : undefined,
      isActive: Number(row.is_active ?? 1) === 1,
      version: Number(row.version ?? 1),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  private rowToPrepItem(row: Record<string, unknown>): PrepItem {
    return {
      id: String(row.id),
      tripId: String(row.trip_id),
      category: (typeof row.category === 'string' ? row.category : 'general') as PrepCategory,
      text: String(row.text),
      done: Number(row.done ?? 0) === 1,
      note: typeof row.note === 'string' ? row.note : undefined,
      orderIndex: Number(row.order_index ?? 0),
      updatedAt: Number(row.updated_at),
    };
  }

  private rowToDay(row: Record<string, unknown>): TripDay {
    return {
      id: String(row.id),
      tripId: String(row.trip_id),
      dayIndex: Number(row.day_index),
      date: typeof row.date === 'string' ? row.date : undefined,
      timezone: String(row.timezone),
      title: String(row.title),
      cities: parseJson<string[]>(row.cities_json, []),
      physicalLoad: typeof row.physical_load === 'string' ? (row.physical_load as PhysicalLoad) : undefined,
      weather: row.weather_json ? parseJson<WeatherSnapshot | undefined>(row.weather_json, undefined) : undefined,
      environmentNotes: typeof row.environment_notes === 'string' ? row.environment_notes : undefined,
      safetyNotes: typeof row.safety_notes === 'string' ? row.safety_notes : undefined,
      updatedAt: Number(row.updated_at),
    };
  }

  private rowToStop(row: Record<string, unknown>): TripStop {
    const { poi, references, shortLabel } = decodeStopPoiAndRefs(row.poi_json);
    return {
      id: String(row.id),
      tripId: String(row.trip_id),
      dayIndex: Number(row.day_index),
      orderIndex: Number(row.order_index),
      kind: row.kind as StopKind,
      name: String(row.name),
      shortLabel,
      city: typeof row.city === 'string' ? row.city : undefined,
      timezone: String(row.timezone),
      timeSlot: typeof row.time_slot === 'string' ? (row.time_slot as TimeSlot) : undefined,
      startTime: typeof row.start_time === 'string' ? row.start_time : undefined,
      endTime: typeof row.end_time === 'string' ? row.end_time : undefined,
      stayMinutes: typeof row.stay_minutes === 'number' ? row.stay_minutes : undefined,
      coord: row.coord_json ? parseJson<GeoPoint | undefined>(row.coord_json, undefined) : undefined,
      elevationM: typeof row.elevation_m === 'number' ? row.elevation_m : undefined,
      poi,
      references,
      costEstimate: typeof row.cost_estimate === 'number' ? row.cost_estimate : undefined,
      bookingNote: typeof row.booking_note === 'string' ? row.booking_note : undefined,
      riskNote: typeof row.risk_note === 'string' ? row.risk_note : undefined,
      notes: typeof row.notes === 'string' ? row.notes : undefined,
      alternatives: parseJson<StopAlternative[]>(row.alternatives_json, []),
      status: (row.status as StopStatus) || 'planned',
      updatedAt: Number(row.updated_at),
    };
  }

  private rowToLeg(row: Record<string, unknown>): TripLeg {
    return {
      id: String(row.id),
      tripId: String(row.trip_id),
      dayIndex: Number(row.day_index),
      fromStopId: String(row.from_stop_id),
      toStopId: String(row.to_stop_id),
      mode: row.mode as TransportMode,
      provider: row.provider as MapProviderId,
      avoidHighways: Number(row.avoid_highways) === 1,
      departureLocalTime: typeof row.departure_local_time === 'string' ? row.departure_local_time : undefined,
      departureTimezone: typeof row.departure_timezone === 'string' ? row.departure_timezone : undefined,
      arrivalLocalTime: typeof row.arrival_local_time === 'string' ? row.arrival_local_time : undefined,
      arrivalTimezone: typeof row.arrival_timezone === 'string' ? row.arrival_timezone : undefined,
      distanceMeters: typeof row.distance_meters === 'number' ? row.distance_meters : undefined,
      durationSeconds: typeof row.duration_seconds === 'number' ? row.duration_seconds : undefined,
      tollYuan: typeof row.toll_yuan === 'number' ? row.toll_yuan : undefined,
      transferBufferMinutes: typeof row.transfer_buffer_minutes === 'number' ? row.transfer_buffer_minutes : undefined,
      transitDetails: row.transit_details_json ? parseJson<TransitDetails | undefined>(row.transit_details_json, undefined) : undefined,
      routeSummary: typeof row.route_summary === 'string' ? row.route_summary : undefined,
      polyline: typeof row.polyline === 'string' ? row.polyline : undefined,
      polylineCrs: typeof row.polyline_crs === 'string' ? (row.polyline_crs as 'gcj02' | 'wgs84') : undefined,
      warnings: parseJson<string[]>(row.warnings_json, []),
      navUrl: typeof row.nav_url === 'string' ? row.nav_url : undefined,
      manualOverride: Number(row.manual_override) === 1,
      updatedAt: Number(row.updated_at),
    };
  }

  listTrips(): Trip[] {
    const rows = this.db.prepare('SELECT * FROM trips ORDER BY updated_at DESC').all() as Record<string, unknown>[];
    return rows.map((r) => this.rowToTrip(r));
  }

  listTripsByTopic(topicId: string): Trip[] {
    const rows = this.db
      .prepare('SELECT * FROM trips WHERE topic_id = ? ORDER BY created_at ASC, id ASC')
      .all(topicId) as Record<string, unknown>[];
    return rows.map((r) => this.rowToTrip(r));
  }

  getTripByTopic(topicId: string, tripId?: string): Trip | undefined {
    if (tripId) {
      const row = this.db
        .prepare('SELECT * FROM trips WHERE topic_id = ? AND id = ?')
        .get(topicId, tripId) as Record<string, unknown> | undefined;
      return row ? this.rowToTrip(row) : undefined;
    }
    const row = this.db
      .prepare('SELECT * FROM trips WHERE topic_id = ? ORDER BY is_active DESC, updated_at DESC, created_at ASC LIMIT 1')
      .get(topicId) as Record<string, unknown> | undefined;
    return row ? this.rowToTrip(row) : undefined;
  }

  setActiveTrip(topicId: string, tripId: string): Trip | undefined {
    const target = this.getTripByTopic(topicId, tripId);
    if (!target) return undefined;
    this.db.prepare('UPDATE trips SET is_active = CASE WHEN id = ? THEN 1 ELSE 0 END WHERE topic_id = ?').run(tripId, topicId);
    return this.getTripById(tripId);
  }

  getTripById(tripId: string): Trip | undefined {
    const row = this.db.prepare('SELECT * FROM trips WHERE id = ?').get(tripId) as Record<string, unknown> | undefined;
    return row ? this.rowToTrip(row) : undefined;
  }

  upsertTrip(input: UpsertTripInput): Trip {
    const originTz = assertValidTimezone(input.origin.timezone, 'origin.timezone');
    const homeTz = assertValidTimezone(input.homeTimezone ?? originTz, 'homeTimezone');
    const startDate = input.startDate ? assertValidIsoDate(input.startDate, 'startDate') : input.startDate;
    const endDate = input.endDate ? assertValidIsoDate(input.endDate, 'endDate') : input.endDate;
    const origin: AnchorPlace = { ...input.origin, timezone: originTz };
    let returnPoint: AnchorPlace | undefined;
    if (input.returnPoint) {
      returnPoint = { ...input.returnPoint, timezone: assertValidTimezone(input.returnPoint.timezone, 'returnPoint.timezone') };
    }

    let existing: Trip | undefined;
    if (!input.createNew) {
      if (input.tripId) {
        existing = this.getTripByTopic(input.topicId, input.tripId);
        if (!existing) throw new Error(`方案不存在或不属于当前主题: ${input.tripId}`);
      } else {
        existing = this.getTripByTopic(input.topicId);
      }
    }
    const now = Date.now();
    if (existing) {
      if (input.baseVersion != null && input.baseVersion !== existing.version) {
        throw new Error(`行程版本冲突：期望 v${input.baseVersion}，当前为 v${existing.version}，请先刷新再修改`);
      }
      const nextReturn = input.returnPoint === null ? null : (returnPoint ?? existing.returnPoint);
      this.db
        .prepare(
          `UPDATE trips SET
            title = ?, region = ?, default_provider = ?, primary_mode = ?,
            home_timezone = ?, origin_json = ?, return_point_json = ?,
            start_date = ?, end_date = ?, currency = ?, budget_total = ?,
            gear_and_safety_notes = ?, version = version + 1, updated_at = ?
          WHERE id = ?`,
        )
        .run(
          input.title.trim(),
          input.region ?? existing.region,
          input.defaultProvider ?? existing.defaultProvider,
          input.primaryMode ?? existing.primaryMode,
          homeTz,
          JSON.stringify(origin),
          nextReturn ? JSON.stringify(nextReturn) : null,
          startDate === undefined ? existing.startDate ?? null : startDate,
          endDate === undefined ? existing.endDate ?? null : endDate,
          input.currency ?? existing.currency,
          input.budgetTotal === undefined ? existing.budgetTotal ?? null : input.budgetTotal,
          input.gearAndSafetyNotes === undefined ? existing.gearAndSafetyNotes ?? null : input.gearAndSafetyNotes,
          now,
          existing.id,
        );
      return this.getTripById(existing.id)!;
    }

    const id = genId('trip');
    this.db.prepare('UPDATE trips SET is_active = 0 WHERE topic_id = ?').run(input.topicId);
    this.db
      .prepare(
        `INSERT INTO trips (
          id, topic_id, title, region, default_provider, primary_mode, home_timezone,
          origin_json, return_point_json, start_date, end_date, currency, budget_total,
          gear_and_safety_notes, is_active, version, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?)`,
      )
      .run(
        id,
        input.topicId,
        input.title.trim(),
        input.region ?? 'cn',
        input.defaultProvider ?? (input.region === 'intl' ? 'google' : 'amap'),
        input.primaryMode ?? 'drive',
        homeTz,
        JSON.stringify(origin),
        returnPoint ? JSON.stringify(returnPoint) : null,
        startDate ?? null,
        endDate ?? null,
        input.currency ?? 'CNY',
        input.budgetTotal ?? null,
        input.gearAndSafetyNotes ?? null,
        now,
        now,
      );
    return this.getTripById(id)!;
  }

  savePhoneSync(tripId: string, summary: PhoneSyncSummary, expectedVersion?: number): Trip | undefined {
    const now = Date.now();
    const res =
      expectedVersion != null
        ? this.db
            .prepare('UPDATE trips SET phone_sync_json = ?, version = version + 1, updated_at = ? WHERE id = ? AND version = ?')
            .run(JSON.stringify(summary), now, tripId, expectedVersion)
        : this.db
            .prepare('UPDATE trips SET phone_sync_json = ?, version = version + 1, updated_at = ? WHERE id = ?')
            .run(JSON.stringify(summary), now, tripId);
    if (Number(res.changes) === 0) return undefined;
    return this.getTripById(tripId);
  }

  deleteTripByTopic(topicId: string, tripId: string): boolean {
    if (!tripId || !tripId.trim()) {
      throw new Error('删除方案必须显式指定 tripId，避免重复请求误删同主题下的其他方案');
    }
    const target = this.getTripByTopic(topicId, tripId.trim());
    if (!target) return false;
    const res = this.db.prepare('DELETE FROM trips WHERE id = ? AND topic_id = ?').run(target.id, topicId);
    const deleted = Number(res.changes) > 0;
    if (deleted && target.isActive) {
      const next = this.db
        .prepare('SELECT id FROM trips WHERE topic_id = ? ORDER BY updated_at DESC, created_at ASC LIMIT 1')
        .get(topicId) as { id?: string } | undefined;
      if (next?.id) {
        this.db.prepare('UPDATE trips SET is_active = 1 WHERE id = ?').run(next.id);
      }
    }
    return deleted;
  }

  listPrepItems(tripId: string): PrepItem[] {
    const rows = this.db
      .prepare('SELECT * FROM trip_prep_items WHERE trip_id = ? ORDER BY order_index ASC, updated_at ASC, id ASC')
      .all(tripId) as Record<string, unknown>[];
    return rows.map((r) => this.rowToPrepItem(r));
  }

  upsertPrepItem(input: UpsertPrepItemInput): PrepItem {
    const now = Date.now();
    if (input.id) {
      const existingRow = this.db
        .prepare('SELECT * FROM trip_prep_items WHERE id = ? AND trip_id = ?')
        .get(input.id, input.tripId) as Record<string, unknown> | undefined;
      if (existingRow) {
        const prev = this.rowToPrepItem(existingRow);
        const nextText = input.text !== undefined ? input.text.trim() : prev.text;
        if (!nextText) throw new Error('准备事项内容不能为空');
        this.db
          .prepare(
            `UPDATE trip_prep_items SET
              category = ?, text = ?, done = ?, note = ?, order_index = ?, updated_at = ?
            WHERE id = ? AND trip_id = ?`,
          )
          .run(
            input.category ?? prev.category,
            nextText,
            input.done !== undefined ? (input.done ? 1 : 0) : (prev.done ? 1 : 0),
            input.note === undefined ? prev.note ?? null : input.note,
            input.orderIndex ?? prev.orderIndex,
            now,
            prev.id,
            input.tripId,
          );
        this.bumpVersion(input.tripId, now);
        const updated = this.db.prepare('SELECT * FROM trip_prep_items WHERE id = ?').get(prev.id) as Record<string, unknown>;
        return this.rowToPrepItem(updated);
      }
    }

    const text = (input.text ?? '').trim();
    if (!text) throw new Error('准备事项内容不能为空');
    const maxRow = this.db
      .prepare('SELECT COALESCE(MAX(order_index), -1) AS m FROM trip_prep_items WHERE trip_id = ?')
      .get(input.tripId) as { m?: number } | undefined;
    const orderIndex = input.orderIndex ?? (Number(maxRow?.m ?? -1) + 1);
    const id = input.id || genId('prep');
    this.db
      .prepare(
        `INSERT INTO trip_prep_items (id, trip_id, category, text, done, note, order_index, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.tripId,
        input.category ?? 'general',
        text,
        input.done ? 1 : 0,
        input.note ?? null,
        orderIndex,
        now,
      );
    this.bumpVersion(input.tripId, now);
    const inserted = this.db.prepare('SELECT * FROM trip_prep_items WHERE id = ?').get(id) as Record<string, unknown>;
    return this.rowToPrepItem(inserted);
  }

  deletePrepItem(tripId: string, itemId: string): boolean {
    const res = this.db.prepare('DELETE FROM trip_prep_items WHERE trip_id = ? AND id = ?').run(tripId, itemId);
    const deleted = Number(res.changes) > 0;
    if (deleted) this.bumpVersion(tripId);
    return deleted;
  }

  listDays(tripId: string): TripDay[] {
    const rows = this.db
      .prepare('SELECT * FROM trip_days WHERE trip_id = ? ORDER BY day_index ASC')
      .all(tripId) as Record<string, unknown>[];
    return rows.map((r) => this.rowToDay(r));
  }

  getDay(tripId: string, dayIndex: number): TripDay | undefined {
    const row = this.db
      .prepare('SELECT * FROM trip_days WHERE trip_id = ? AND day_index = ?')
      .get(tripId, dayIndex) as Record<string, unknown> | undefined;
    return row ? this.rowToDay(row) : undefined;
  }

  /**
   * Atomically update ONLY weather_json for a day, guarded by expected date & timezone
   * so an in-flight weather response can never clobber a rescheduled day or revert title/notes.
   */
  updateDayWeather(
    tripId: string,
    dayIndex: number,
    weather: WeatherSnapshot | null,
    expected: { date: string | null; timezone: string },
  ): boolean {
    const now = Date.now();
    const res = this.db
      .prepare(
        `UPDATE trip_days SET weather_json = ?, updated_at = ?
         WHERE trip_id = ? AND day_index = ? AND COALESCE(date, '') = ? AND timezone = ?`,
      )
      .run(weather ? JSON.stringify(weather) : null, now, tripId, dayIndex, expected.date ?? '', expected.timezone);
    const updated = Number(res.changes) > 0;
    if (updated) this.bumpVersion(tripId, now);
    return updated;
  }

  /** Update ONLY elevation_m on an existing stop if still unset, without touching any other fields. */
  updateStopElevation(tripId: string, stopId: string, elevationM: number): boolean {
    const now = Date.now();
    const res = this.db
      .prepare('UPDATE trip_stops SET elevation_m = ?, updated_at = ? WHERE id = ? AND trip_id = ? AND elevation_m IS NULL')
      .run(elevationM, now, stopId, tripId);
    const updated = Number(res.changes) > 0;
    if (updated) this.bumpVersion(tripId, now);
    return updated;
  }

  private mergePrepDayInto(tripId: string, sourcePrepDay: TripDay, targetDayIndex: number, now: number): void {
    if (sourcePrepDay.dayIndex === targetDayIndex) return;
    const existingTargetStops = this.listStops(tripId, targetDayIndex);
    let nextOrder = existingTargetStops.length
      ? Math.max(...existingTargetStops.map((s) => s.orderIndex)) + 1
      : 0;
    const sourceStops = this.listStops(tripId, sourcePrepDay.dayIndex);
    const moveStopStmt = this.db.prepare(
      'UPDATE trip_stops SET day_index = ?, order_index = ?, updated_at = ? WHERE id = ? AND trip_id = ?',
    );
    for (const s of sourceStops) {
      moveStopStmt.run(targetDayIndex, nextOrder++, now, s.id, tripId);
    }
    this.db
      .prepare('UPDATE trip_legs SET day_index = ?, updated_at = ? WHERE trip_id = ? AND day_index = ?')
      .run(targetDayIndex, now, tripId, sourcePrepDay.dayIndex);
    this.db.prepare('DELETE FROM trip_days WHERE id = ? AND trip_id = ?').run(sourcePrepDay.id, tripId);
    this.normalizeDayOrder(tripId, targetDayIndex);
    this.bumpVersion(tripId, now);
  }

  upsertDay(input: UpsertDayInput): TripDay {
    const trip = this.getTripById(input.tripId);
    if (!trip) throw new Error(`行程不存在: ${input.tripId}`);
    if (!Number.isInteger(input.dayIndex)) {
      throw new Error('dayIndex 必须为整数（正整数为行程日，0 或负整数为行前筹备日）');
    }
    const date = input.date ? assertValidIsoDate(input.date, 'day.date') : input.date;
    const existing = this.db
      .prepare('SELECT * FROM trip_days WHERE trip_id = ? AND day_index = ?')
      .get(input.tripId, input.dayIndex) as Record<string, unknown> | undefined;
    const prev = existing ? this.rowToDay(existing) : undefined;
    const tz = assertValidTimezone(input.timezone ?? prev?.timezone ?? trip.homeTimezone, 'day.timezone');
    const now = Date.now();

    const sp = `sp_day_${Date.now().toString(36)}_${randomBytes(2).toString('hex')}`;
    this.db.exec(`SAVEPOINT ${sp}`);
    try {
      let targetId: string;
      const resolvedDate: string | null = prev ? (date === undefined ? prev.date ?? null : date) : (date ?? null);

      // Single formal day per ISO date within a trip: reject reassigning a date already occupied by another formal travel day (dayIndex >= 1)
      // so neither day's stops nor manual legs are silently overwritten or duplicated.
      if (resolvedDate) {
        const formalConflict = this.listDays(input.tripId).find(
          (d) => d.dayIndex >= 1 && d.dayIndex !== input.dayIndex && d.date === resolvedDate,
        );
        if (formalConflict) {
          throw new Error(
            `日期 ${resolvedDate} 已被 Day ${formalConflict.dayIndex} 占用，不能重复分配给 ${input.dayIndex >= 1 ? `Day ${input.dayIndex}` : '筹备日'}；请先清空或调整 Day ${formalConflict.dayIndex} 的日期`,
          );
        }
      }

      if (prev) {
        const dateOrTzChanged = resolvedDate !== (prev.date ?? null) || tz !== prev.timezone;
        const nextWeatherJson =
          input.weather !== undefined
            ? (input.weather ? JSON.stringify(input.weather) : null)
            : dateOrTzChanged
              ? null
              : (prev.weather ? JSON.stringify(prev.weather) : null);

        this.db
          .prepare(
            `UPDATE trip_days SET
              date = ?, timezone = ?, title = ?, cities_json = ?,
              physical_load = ?, weather_json = ?, environment_notes = ?,
              safety_notes = ?, updated_at = ?
            WHERE id = ?`,
          )
          .run(
            resolvedDate,
            tz,
            input.title.trim(),
            JSON.stringify(input.cities ?? prev.cities),
            input.physicalLoad === undefined ? prev.physicalLoad ?? null : input.physicalLoad,
            nextWeatherJson,
            input.environmentNotes === undefined ? prev.environmentNotes ?? null : input.environmentNotes,
            input.safetyNotes === undefined ? prev.safetyNotes ?? null : input.safetyNotes,
            now,
            prev.id,
          );
        targetId = prev.id;
      } else {
        targetId = genId('day');
        this.db
          .prepare(
            `INSERT INTO trip_days (
              id, trip_id, day_index, date, timezone, title, cities_json,
              physical_load, weather_json, environment_notes, safety_notes, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            targetId,
            input.tripId,
            input.dayIndex,
            resolvedDate,
            tz,
            input.title.trim(),
            JSON.stringify(input.cities ?? []),
            input.physicalLoad ?? null,
            input.weather ? JSON.stringify(input.weather) : null,
            input.environmentNotes ?? null,
            input.safetyNotes ?? null,
            now,
          );
      }

      // If a formal travel day (dayIndex >= 1) is assigned an ISO date that already has schedule-only
      // prep day row(s) (dayIndex <= 0), atomically merge those prep activities into this travel day
      // so the trip never keeps duplicate rows for the same calendar date.
      if (input.dayIndex >= 1 && resolvedDate) {
        const dupPrepDays = this.listDays(input.tripId).filter(
          (d) => d.dayIndex <= 0 && d.date === resolvedDate && d.id !== targetId,
        );
        for (const prepDay of dupPrepDays) {
          this.mergePrepDayInto(input.tripId, prepDay, input.dayIndex, now);
        }
      }

      this.bumpVersion(input.tripId, now);
      const saved = this.db.prepare('SELECT * FROM trip_days WHERE id = ?').get(targetId) as Record<string, unknown>;
      this.db.exec(`RELEASE SAVEPOINT ${sp}`);
      return this.rowToDay(saved);
    } catch (err) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp};`);
      } catch {}
      throw err;
    }
  }

  ensureDay(tripId: string, dayIndex: number): TripDay {
    const existing = this.db
      .prepare('SELECT * FROM trip_days WHERE trip_id = ? AND day_index = ?')
      .get(tripId, dayIndex) as Record<string, unknown> | undefined;
    if (existing) return this.rowToDay(existing);
    const trip = this.getTripById(tripId);
    if (!trip) throw new Error(`行程不存在: ${tripId}`);
    return this.upsertDay({
      tripId,
      dayIndex,
      timezone: trip.homeTimezone,
      title: dayIndex >= 1 ? `Day ${dayIndex}` : `行前筹备`,
      cities: [],
    });
  }

  private pickPositiveDayIndex(days: TripDay[], date?: string): number {
    const positiveDays = days.filter((d) => d.dayIndex >= 1);
    const used = new Set(positiveDays.map((d) => d.dayIndex));
    if (date) {
      const datedPos = positiveDays
        .filter((d) => typeof d.date === 'string' && d.date.length > 0)
        .sort((a, b) => a.date!.localeCompare(b.date!) || a.dayIndex - b.dayIndex);
      let prev: TripDay | undefined;
      let next: TripDay | undefined;
      for (const d of datedPos) {
        if (d.date! < date) prev = d;
        else if (d.date! > date && !next) next = d;
      }
      if (prev && next && next.dayIndex > prev.dayIndex + 1) {
        for (let c = prev.dayIndex + 1; c < next.dayIndex; c++) {
          if (!used.has(c)) return c;
        }
      }
      if (!prev && next && next.dayIndex > 1) {
        for (let c = 1; c < next.dayIndex; c++) {
          if (!used.has(c)) return c;
        }
      }
    }
    return used.size ? Math.max(...used) + 1 : 1;
  }

  private promoteDayToTravel(tripId: string, day: TripDay): TripDay {
    if (day.dayIndex >= 1) return day;
    const days = this.listDays(tripId);
    const nextIdx = this.pickPositiveDayIndex(days, day.date);
    const now = Date.now();
    const isDefaultPrepTitle =
      day.title === '行前筹备' || (Boolean(day.date) && day.title === `筹备 · ${day.date}`);
    const nextTitle = isDefaultPrepTitle ? `Day ${nextIdx}` : day.title;

    this.db
      .prepare('UPDATE trip_days SET day_index = ?, title = ?, updated_at = ? WHERE id = ?')
      .run(nextIdx, nextTitle, now, day.id);
    this.db
      .prepare('UPDATE trip_stops SET day_index = ?, updated_at = ? WHERE trip_id = ? AND day_index = ?')
      .run(nextIdx, now, tripId, day.dayIndex);
    this.db
      .prepare('UPDATE trip_legs SET day_index = ?, updated_at = ? WHERE trip_id = ? AND day_index = ?')
      .run(nextIdx, now, tripId, day.dayIndex);
    this.bumpVersion(tripId, now);

    const updated = this.db.prepare('SELECT * FROM trip_days WHERE id = ?').get(day.id) as Record<string, unknown>;
    return this.rowToDay(updated);
  }

  resolveOrCreateDayByDate(tripId: string, rawDate: string, isPrep = false): TripDay {
    const date = assertValidIsoDate(rawDate, 'stop.date');
    const days = this.listDays(tripId);
    const sameDateDays = days.filter((d) => d.date === date);
    const travelMatch = sameDateDays.find((d) => d.dayIndex >= 1);
    const prepMatches = sameDateDays.filter((d) => d.dayIndex <= 0);

    if (travelMatch) {
      // Prefer the formal travel day and fold any legacy duplicate same-date prep row(s) into it.
      const now = Date.now();
      for (const prepDay of prepMatches) {
        this.mergePrepDayInto(tripId, prepDay, travelMatch.dayIndex, now);
      }
      return travelMatch;
    }

    if (prepMatches.length > 0) {
      const primaryPrep = prepMatches[0]!;
      // If a real travel stop (kind !== 'prep') lands on a date that previously only had a prep day (dayIndex <= 0),
      // atomically promote that day (and fold any duplicate prep rows) into a positive travel day (dayIndex >= 1).
      if (!isPrep) {
        const promoted = this.promoteDayToTravel(tripId, primaryPrep);
        const now = Date.now();
        for (const extra of prepMatches.slice(1)) {
          this.mergePrepDayInto(tripId, extra, promoted.dayIndex, now);
        }
        return promoted;
      }
      return primaryPrep;
    }
    const trip = this.getTripById(tripId);
    if (!trip) throw new Error(`行程不存在: ${tripId}`);
    // Only prep activities without an existing matching day allocate schedule-only non-positive dayIndex (<= 0).
    // Real travel stops (kind !== 'prep') ALWAYS allocate a positive travel dayIndex (>= 1) so they appear on routes/map.
    const useScheduleOnlyDay = isPrep;
    let nextIdx: number;
    if (useScheduleOnlyDay) {
      const existingPre = days.map((d) => d.dayIndex).filter((n) => n <= 0);
      nextIdx = existingPre.length ? Math.min(...existingPre) - 1 : 0;
    } else {
      nextIdx = this.pickPositiveDayIndex(days, date);
    }
    return this.upsertDay({
      tripId,
      dayIndex: nextIdx,
      date,
      timezone: trip.homeTimezone,
      title: useScheduleOnlyDay ? `筹备 · ${date}` : `Day ${nextIdx}`,
      cities: [],
    });
  }

  listStops(tripId: string, dayIndex?: number): TripStop[] {
    const rows = (
      dayIndex != null
        ? this.db
            .prepare('SELECT * FROM trip_stops WHERE trip_id = ? AND day_index = ? ORDER BY order_index ASC, updated_at ASC')
            .all(tripId, dayIndex)
        : this.db
            .prepare('SELECT * FROM trip_stops WHERE trip_id = ? ORDER BY day_index ASC, order_index ASC, updated_at ASC')
            .all(tripId)
    ) as Record<string, unknown>[];
    return rows.map((r) => this.rowToStop(r));
  }

  getStop(stopId: string): TripStop | undefined {
    const row = this.db.prepare('SELECT * FROM trip_stops WHERE id = ?').get(stopId) as Record<string, unknown> | undefined;
    return row ? this.rowToStop(row) : undefined;
  }

  upsertStop(input: UpsertStopInput): TripStop {
    const trip = this.getTripById(input.tripId);
    if (!trip) throw new Error(`行程不存在: ${input.tripId}`);
    const trimmedName = (input.name ?? '').trim();
    if (!trimmedName) throw new Error('点位或活动名称不能为空');
    const startTime = input.startTime ? assertValidLocalTime(input.startTime, 'stop.startTime') : input.startTime;
    const endTime = input.endTime ? assertValidLocalTime(input.endTime, 'stop.endTime') : input.endTime;
    if (input.poi?.url) assertSafeNavUrl(input.poi.url, 'stop.poi.url');

    const prev = input.id ? this.getStop(input.id) : undefined;
    if (input.id && prev && prev.tripId !== input.tripId) {
      throw new Error(`点位 ${input.id} 不属于当前行程`);
    }

    const rawDate = typeof input.date === 'string' && input.date.trim() ? assertValidIsoDate(input.date.trim(), 'stop.date') : null;
    if (!rawDate) {
      const targetDayIndex = input.dayIndex ?? prev?.dayIndex ?? 1;
      if (!Number.isInteger(targetDayIndex)) {
        throw new Error('dayIndex 必须为整数');
      }
    }

    // Validate references, shortLabel & POI encoding BEFORE touching trip_days so validation failure never leaves a ghost day!
    const nextPoi = prev ? (input.poi === undefined ? prev.poi ?? null : input.poi) : (input.poi ?? null);
    const nextRefs = prev ? (input.references === undefined ? prev.references ?? null : input.references) : (input.references ?? null);
    const nextShortLabel = prev ? (input.shortLabel === undefined ? prev.shortLabel ?? null : input.shortLabel) : (input.shortLabel ?? null);
    const encodedPoiJson = encodeStopPoiAndRefs(nextPoi, nextRefs, nextShortLabel);
    if (input.timezone) assertValidTimezone(input.timezone, 'stop.timezone');

    const sp = `sp_stop_${Date.now().toString(36)}_${randomBytes(2).toString('hex')}`;
    this.db.exec(`SAVEPOINT ${sp}`);
    try {
      let day: TripDay;
      if (rawDate) {
        day = this.resolveOrCreateDayByDate(input.tripId, rawDate, input.kind === 'prep');
      } else {
        const targetDayIndex = input.dayIndex ?? prev?.dayIndex ?? 1;
        day = this.ensureDay(input.tripId, targetDayIndex);
        if (day.dayIndex <= 0 && input.kind !== 'prep') {
          day = this.promoteDayToTravel(input.tripId, day);
        }
      }
      const resolvedDayIndex = day.dayIndex;
      const tz = assertValidTimezone(input.timezone ?? prev?.timezone ?? day.timezone ?? trip.homeTimezone, 'stop.timezone');
      const now = Date.now();

      if (prev) {
        const nextOrder = input.orderIndex ?? prev.orderIndex;
        this.db
          .prepare(
            `UPDATE trip_stops SET
              day_index = ?, order_index = ?, kind = ?, name = ?, city = ?, timezone = ?,
              time_slot = ?, start_time = ?, end_time = ?, stay_minutes = ?,
              coord_json = ?, elevation_m = ?, poi_json = ?, cost_estimate = ?,
              booking_note = ?, risk_note = ?, notes = ?, alternatives_json = ?,
              status = ?, updated_at = ?
            WHERE id = ?`,
          )
          .run(
            resolvedDayIndex,
            nextOrder,
            input.kind,
            trimmedName,
            input.city === undefined ? prev.city ?? null : input.city,
            tz,
            input.timeSlot === undefined ? prev.timeSlot ?? null : input.timeSlot,
            startTime === undefined ? prev.startTime ?? null : startTime,
            endTime === undefined ? prev.endTime ?? null : endTime,
            input.stayMinutes === undefined ? prev.stayMinutes ?? null : input.stayMinutes,
            input.coord === undefined ? (prev.coord ? JSON.stringify(prev.coord) : null) : (input.coord ? JSON.stringify(input.coord) : null),
            input.elevationM === undefined ? prev.elevationM ?? null : input.elevationM,
            encodedPoiJson,
            input.costEstimate === undefined ? prev.costEstimate ?? null : input.costEstimate,
            input.bookingNote === undefined ? prev.bookingNote ?? null : input.bookingNote,
            input.riskNote === undefined ? prev.riskNote ?? null : input.riskNote,
            input.notes === undefined ? prev.notes ?? null : input.notes,
            JSON.stringify(input.alternatives ?? prev.alternatives),
            input.status ?? prev.status,
            now,
            prev.id,
          );
        this.normalizeDayOrder(input.tripId, resolvedDayIndex);
        if (prev.dayIndex !== resolvedDayIndex) this.normalizeDayOrder(input.tripId, prev.dayIndex);
        this.bumpVersion(input.tripId, now);
        const saved = this.getStop(prev.id)!;
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
        return saved;
      }

      const dayStops = this.listStops(input.tripId, resolvedDayIndex);
      const nextOrder = input.orderIndex ?? dayStops.length;
      const id = input.id?.trim() || genId('stop');
      this.db
        .prepare(
          `INSERT INTO trip_stops (
            id, trip_id, day_index, order_index, kind, name, city, timezone,
            time_slot, start_time, end_time, stay_minutes, coord_json, elevation_m,
            poi_json, cost_estimate, booking_note, risk_note, notes, alternatives_json,
            status, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.tripId,
          resolvedDayIndex,
          nextOrder,
          input.kind,
          trimmedName,
          input.city ?? null,
          tz,
          input.timeSlot ?? null,
          startTime ?? null,
          endTime ?? null,
          input.stayMinutes ?? null,
          input.coord ? JSON.stringify(input.coord) : null,
          input.elevationM ?? null,
          encodedPoiJson,
          input.costEstimate ?? null,
          input.bookingNote ?? null,
          input.riskNote ?? null,
          input.notes ?? null,
          JSON.stringify(input.alternatives ?? []),
          input.status ?? 'planned',
          now,
        );
      this.normalizeDayOrder(input.tripId, resolvedDayIndex);
      this.bumpVersion(input.tripId, now);
      const saved = this.getStop(id)!;
      this.db.exec(`RELEASE SAVEPOINT ${sp}`);
      return saved;
    } catch (err) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp};`);
      } catch {}
      throw err;
    }
  }

  removeStop(tripId: string, stopId: string): boolean {
    const existing = this.getStop(stopId);
    if (!existing || existing.tripId !== tripId) return false;
    this.db.prepare('DELETE FROM trip_legs WHERE trip_id = ? AND (from_stop_id = ? OR to_stop_id = ?)').run(tripId, stopId, stopId);
    this.db.prepare('DELETE FROM trip_stops WHERE id = ? AND trip_id = ?').run(stopId, tripId);
    this.normalizeDayOrder(tripId, existing.dayIndex);
    this.bumpVersion(tripId);
    return true;
  }

  reorderStops(
    tripId: string,
    items: { stopId: string; dayIndex: number; orderIndex: number }[],
  ): { stops: TripStop[]; touchedDays: number[] } {
    const now = Date.now();
    const touchedDays = new Set<number>();
    this.runInSavepoint(() => {
      const update = this.db.prepare(
        'UPDATE trip_stops SET day_index = ?, order_index = ?, updated_at = ? WHERE id = ? AND trip_id = ?',
      );
      for (const item of items) {
        if (!Number.isInteger(item.dayIndex)) {
          throw new Error(`无效 dayIndex: ${item.dayIndex}`);
        }
        const prev = this.getStop(item.stopId);
        if (!prev || prev.tripId !== tripId) throw new Error(`点位不存在或不属于当前行程: ${item.stopId}`);
        this.ensureDay(tripId, item.dayIndex);
        touchedDays.add(prev.dayIndex);
        touchedDays.add(item.dayIndex);
        update.run(item.dayIndex, item.orderIndex, now, item.stopId, tripId);
      }
      for (const d of touchedDays) this.normalizeDayOrder(tripId, d);
      this.bumpVersion(tripId, now);
    });
    return { stops: this.listStops(tripId), touchedDays: [...touchedDays].sort((a, b) => a - b) };
  }

  private normalizeDayOrder(tripId: string, dayIndex: number): void {
    const stops = this.listStops(tripId, dayIndex);
    const stmt = this.db.prepare('UPDATE trip_stops SET order_index = ? WHERE id = ?');
    stops.forEach((s, idx) => {
      if (s.orderIndex !== idx) stmt.run(idx, s.id);
    });
  }

  listLegs(tripId: string, dayIndex?: number): TripLeg[] {
    const rows = (
      dayIndex != null
        ? this.db.prepare('SELECT * FROM trip_legs WHERE trip_id = ? AND day_index = ? ORDER BY updated_at ASC').all(tripId, dayIndex)
        : this.db.prepare('SELECT * FROM trip_legs WHERE trip_id = ? ORDER BY day_index ASC, updated_at ASC').all(tripId)
    ) as Record<string, unknown>[];
    return rows.map((r) => this.rowToLeg(r));
  }

  getLegBetween(tripId: string, fromStopId: string, toStopId: string): TripLeg | undefined {
    const row = this.db
      .prepare('SELECT * FROM trip_legs WHERE trip_id = ? AND from_stop_id = ? AND to_stop_id = ?')
      .get(tripId, fromStopId, toStopId) as Record<string, unknown> | undefined;
    return row ? this.rowToLeg(row) : undefined;
  }

  upsertLeg(input: UpsertLegInput): TripLeg {
    if (input.fromStopId === input.toStopId) {
      throw new Error('路段起点和终点不能相同');
    }
    const fromStop = this.getStop(input.fromStopId);
    if (!fromStop || fromStop.tripId !== input.tripId) {
      throw new Error(`路段起点不存在或不属于当前行程: ${input.fromStopId}`);
    }
    const toStop = this.getStop(input.toStopId);
    if (!toStop || toStop.tripId !== input.tripId) {
      throw new Error(`路段终点不存在或不属于当前行程: ${input.toStopId}`);
    }

    const depLocal = input.departureLocalTime ? assertValidLocalDateTime(input.departureLocalTime, 'departureLocalTime') : input.departureLocalTime;
    const arrLocal = input.arrivalLocalTime ? assertValidLocalDateTime(input.arrivalLocalTime, 'arrivalLocalTime') : input.arrivalLocalTime;

    // Local times MUST bind a valid IANA timezone (explicitly passed or inherited from endpoint stop)
    let depTz = input.departureTimezone === undefined ? undefined : input.departureTimezone;
    if (depTz) depTz = assertValidTimezone(depTz, 'departureTimezone');
    else if (depLocal) depTz = assertValidTimezone(fromStop.timezone, 'departureTimezone');

    let arrTz = input.arrivalTimezone === undefined ? undefined : input.arrivalTimezone;
    if (arrTz) arrTz = assertValidTimezone(arrTz, 'arrivalTimezone');
    else if (arrLocal) arrTz = assertValidTimezone(toStop.timezone, 'arrivalTimezone');

    const navUrl = input.navUrl ? assertSafeNavUrl(input.navUrl, 'leg.navUrl') : input.navUrl;

    const existing =
      (input.id
        ? (this.db.prepare('SELECT * FROM trip_legs WHERE id = ? AND trip_id = ?').get(input.id, input.tripId) as Record<string, unknown> | undefined)
        : undefined) ??
      (this.db
        .prepare('SELECT * FROM trip_legs WHERE trip_id = ? AND from_stop_id = ? AND to_stop_id = ?')
        .get(input.tripId, input.fromStopId, input.toStopId) as Record<string, unknown> | undefined);
    const prev = existing ? this.rowToLeg(existing) : undefined;
    const now = Date.now();

    if (prev) {
      this.db
        .prepare(
          `UPDATE trip_legs SET
            day_index = ?, from_stop_id = ?, to_stop_id = ?, mode = ?, provider = ?,
            avoid_highways = ?, departure_local_time = ?, departure_timezone = ?,
            arrival_local_time = ?, arrival_timezone = ?, distance_meters = ?,
            duration_seconds = ?, toll_yuan = ?, transfer_buffer_minutes = ?,
            transit_details_json = ?, route_summary = ?, polyline = ?, polyline_crs = ?,
            warnings_json = ?, nav_url = ?, manual_override = ?, updated_at = ?
          WHERE id = ?`,
        )
        .run(
          input.dayIndex,
          input.fromStopId,
          input.toStopId,
          input.mode,
          input.provider ?? prev.provider,
          (input.avoidHighways ?? prev.avoidHighways) ? 1 : 0,
          depLocal === undefined ? prev.departureLocalTime ?? null : depLocal,
          depTz === undefined ? prev.departureTimezone ?? null : depTz,
          arrLocal === undefined ? prev.arrivalLocalTime ?? null : arrLocal,
          arrTz === undefined ? prev.arrivalTimezone ?? null : arrTz,
          input.distanceMeters === undefined ? prev.distanceMeters ?? null : input.distanceMeters,
          input.durationSeconds === undefined ? prev.durationSeconds ?? null : input.durationSeconds,
          input.tollYuan === undefined ? prev.tollYuan ?? null : input.tollYuan,
          input.transferBufferMinutes === undefined ? prev.transferBufferMinutes ?? null : input.transferBufferMinutes,
          input.transitDetails === undefined
            ? prev.transitDetails ? JSON.stringify(prev.transitDetails) : null
            : input.transitDetails ? JSON.stringify(input.transitDetails) : null,
          input.routeSummary === undefined ? prev.routeSummary ?? null : input.routeSummary,
          input.polyline === undefined ? prev.polyline ?? null : input.polyline,
          input.polylineCrs === undefined ? prev.polylineCrs ?? null : input.polylineCrs,
          JSON.stringify(input.warnings ?? prev.warnings),
          navUrl === undefined ? prev.navUrl ?? null : navUrl,
          (input.manualOverride ?? prev.manualOverride) ? 1 : 0,
          now,
          prev.id,
        );
      this.bumpVersion(input.tripId, now);
      return this.rowToLeg(this.db.prepare('SELECT * FROM trip_legs WHERE id = ?').get(prev.id) as Record<string, unknown>);
    }

    const id = input.id?.trim() || genId('leg');
    this.db
      .prepare(
        `INSERT INTO trip_legs (
          id, trip_id, day_index, from_stop_id, to_stop_id, mode, provider,
          avoid_highways, departure_local_time, departure_timezone, arrival_local_time,
          arrival_timezone, distance_meters, duration_seconds, toll_yuan,
          transfer_buffer_minutes, transit_details_json, route_summary, polyline,
          polyline_crs, warnings_json, nav_url, manual_override, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.tripId,
        input.dayIndex,
        input.fromStopId,
        input.toStopId,
        input.mode,
        input.provider ?? 'manual',
        input.avoidHighways ? 1 : 0,
        depLocal ?? null,
        depTz ?? null,
        arrLocal ?? null,
        arrTz ?? null,
        input.distanceMeters ?? null,
        input.durationSeconds ?? null,
        input.tollYuan ?? null,
        input.transferBufferMinutes ?? null,
        input.transitDetails ? JSON.stringify(input.transitDetails) : null,
        input.routeSummary ?? null,
        input.polyline ?? null,
        input.polylineCrs ?? null,
        JSON.stringify(input.warnings ?? []),
        navUrl ?? null,
        input.manualOverride ? 1 : 0,
        now,
      );
    this.bumpVersion(input.tripId, now);
    return this.rowToLeg(this.db.prepare('SELECT * FROM trip_legs WHERE id = ?').get(id) as Record<string, unknown>);
  }

  /**
   * Invalidate only computed route fields on a single non-manual leg by id,
   * preserving user-configured mode, avoidHighways, and times.
   */
  invalidateAutoLegById(tripId: string, legId: string, includeManual = false): number {
    const now = Date.now();
    const sql = includeManual
      ? `UPDATE trip_legs SET
          distance_meters = NULL,
          duration_seconds = NULL,
          toll_yuan = NULL,
          route_summary = NULL,
          polyline = NULL,
          polyline_crs = NULL,
          warnings_json = '[]',
          nav_url = NULL,
          updated_at = ?
        WHERE trip_id = ? AND id = ?`
      : `UPDATE trip_legs SET
          distance_meters = NULL,
          duration_seconds = NULL,
          toll_yuan = NULL,
          route_summary = NULL,
          polyline = NULL,
          polyline_crs = NULL,
          warnings_json = '[]',
          nav_url = NULL,
          updated_at = ?
        WHERE trip_id = ? AND id = ? AND manual_override = 0`;
    const res = this.db.prepare(sql).run(now, tripId, legId);
    const changed = Number(res.changes);
    if (changed > 0) this.bumpVersion(tripId, now);
    return changed;
  }

  /**
   * Invalidate only computed route fields on non-manual legs touching `stopId`,
   * preserving user-configured mode, avoidHighways, times, and leaving unrelated legs intact.
   */
  invalidateAutoLegsForStop(tripId: string, stopId: string): number {
    const now = Date.now();
    const res = this.db
      .prepare(
        `UPDATE trip_legs SET
          distance_meters = NULL,
          duration_seconds = NULL,
          toll_yuan = NULL,
          route_summary = NULL,
          polyline = NULL,
          polyline_crs = NULL,
          warnings_json = '[]',
          nav_url = NULL,
          updated_at = ?
        WHERE trip_id = ? AND manual_override = 0 AND (from_stop_id = ? OR to_stop_id = ?)`,
      )
      .run(now, tripId, stopId, stopId);
    const changed = Number(res.changes);
    if (changed > 0) this.bumpVersion(tripId, now);
    return changed;
  }

  /** Delete non-manual legs on a day whose (from,to) pair is no longer in `keepPairs`. */
  deleteStaleAutoLegs(tripId: string, dayIndex: number, keepPairs: Set<string>): void {
    const existing = this.listLegs(tripId, dayIndex);
    const del = this.db.prepare('DELETE FROM trip_legs WHERE id = ?');
    let removed = 0;
    for (const l of existing) {
      if (l.manualOverride) continue;
      if (!keepPairs.has(`${l.fromStopId}->${l.toStopId}`)) {
        del.run(l.id);
        removed++;
      }
    }
    if (removed > 0) this.bumpVersion(tripId);
  }

  deleteAutoLegsForDay(tripId: string, dayIndex: number): void {
    this.db.prepare('DELETE FROM trip_legs WHERE trip_id = ? AND day_index = ? AND manual_override = 0').run(tripId, dayIndex);
  }

  deleteLegBetween(tripId: string, fromStopId: string, toStopId: string): boolean {
    const res = this.db
      .prepare('DELETE FROM trip_legs WHERE trip_id = ? AND from_stop_id = ? AND to_stop_id = ?')
      .run(tripId, fromStopId, toStopId);
    const removed = Number(res.changes) > 0;
    if (removed) this.bumpVersion(tripId);
    return removed;
  }

  private sanitizeHexColor(raw?: string | null): string | undefined {
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (!/^#[0-9a-fA-F]{6}$/.test(trimmed)) {
      throw new Error(`颜色格式无效，仅支持 6 位十六进制如 #8b5cf6: ${trimmed}`);
    }
    return trimmed.toLowerCase();
  }

  private assertValidCoord(coord: GeoPoint, label = '坐标'): GeoPoint {
    if (
      !coord ||
      typeof coord.lat !== 'number' ||
      typeof coord.lng !== 'number' ||
      !Number.isFinite(coord.lat) ||
      !Number.isFinite(coord.lng) ||
      coord.lat < -90 ||
      coord.lat > 90 ||
      coord.lng < -180 ||
      coord.lng > 180
    ) {
      throw new Error(`${label}经纬度无效`);
    }
    const crs = coord.crs === 'gcj02' ? 'gcj02' : 'wgs84';
    return { lat: coord.lat, lng: coord.lng, crs };
  }

  private rowToDraftMarker(row: Record<string, unknown>): DraftMarker {
    const decoded = decodeStopPoiAndRefs(row.poi_json);
    return {
      id: String(row.id),
      tripId: String(row.trip_id),
      groupName: typeof row.group_name === 'string' && row.group_name ? row.group_name : undefined,
      name: String(row.name),
      kind: (typeof row.kind === 'string' && row.kind ? row.kind : 'sight') as StopKind,
      city: typeof row.city === 'string' && row.city ? row.city : undefined,
      timezone: typeof row.timezone === 'string' && row.timezone ? row.timezone : undefined,
      coord: parseJson<GeoPoint>(row.coord_json, { lat: 0, lng: 0, crs: 'wgs84' }),
      poi: decoded.poi,
      references: decoded.references,
      suggestedDay: typeof row.suggested_day === 'number' ? row.suggested_day : undefined,
      note: typeof row.note === 'string' && row.note ? row.note : undefined,
      color: typeof row.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(row.color) ? row.color : undefined,
      orderIndex: Number(row.order_index ?? 0),
      updatedAt: Number(row.updated_at),
    };
  }

  private rowToDraftRoute(row: Record<string, unknown>): DraftRoute {
    return {
      id: String(row.id),
      tripId: String(row.trip_id),
      name: String(row.name),
      mode: (typeof row.mode === 'string' && row.mode ? row.mode : 'drive') as TransportMode,
      avoidHighways: Boolean(row.avoid_highways),
      waypoints: parseJson<DraftRouteWaypoint[]>(row.waypoints_json, []),
      distanceMeters: typeof row.distance_meters === 'number' ? row.distance_meters : undefined,
      durationSeconds: typeof row.duration_seconds === 'number' ? row.duration_seconds : undefined,
      routeSummary: typeof row.route_summary === 'string' && row.route_summary ? row.route_summary : undefined,
      polyline: typeof row.polyline === 'string' && row.polyline ? row.polyline : undefined,
      polylineCrs: row.polyline_crs === 'gcj02' || row.polyline_crs === 'wgs84' ? row.polyline_crs : undefined,
      suggestedDay: typeof row.suggested_day === 'number' ? row.suggested_day : undefined,
      color: typeof row.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(row.color) ? row.color : undefined,
      note: typeof row.note === 'string' && row.note ? row.note : undefined,
      updatedAt: Number(row.updated_at),
    };
  }

  listDraftMarkers(tripId: string): DraftMarker[] {
    const rows = this.db
      .prepare('SELECT * FROM trip_draft_markers WHERE trip_id = ? ORDER BY order_index ASC, updated_at ASC')
      .all(tripId) as Record<string, unknown>[];
    return rows.map((r) => this.rowToDraftMarker(r));
  }

  getDraftMarker(id: string): DraftMarker | undefined {
    const row = this.db.prepare('SELECT * FROM trip_draft_markers WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.rowToDraftMarker(row) : undefined;
  }

  upsertDraftMarker(input: UpsertDraftMarkerInput): DraftMarker {
    const trip = this.getTripById(input.tripId);
    if (!trip) throw new Error(`行程不存在: ${input.tripId}`);
    const name = (input.name ?? '').trim();
    if (!name) throw new Error('预标记点位名称不能为空');
    const coord = this.assertValidCoord(input.coord, '预标记点位');
    const tz = input.timezone ? assertValidTimezone(input.timezone) : undefined;
    const suggestedDay =
      input.suggestedDay === null
        ? null
        : input.suggestedDay !== undefined
          ? Math.max(1, Math.floor(Number(input.suggestedDay)))
          : undefined;
    const color = input.color === null ? null : input.color !== undefined ? (this.sanitizeHexColor(input.color) ?? null) : undefined;
    const now = Date.now();

    const prev = input.id ? this.getDraftMarker(input.id) : undefined;
    if (prev && prev.tripId !== input.tripId) {
      throw new Error(`预标记点位不属于当前方案: ${input.id}`);
    }

    if (prev) {
      const nextPoi = input.poi === undefined ? prev.poi : input.poi;
      const nextRefs = input.references === undefined ? prev.references : input.references;
      const encodedPoi = encodeStopPoiAndRefs(nextPoi, nextRefs);
      this.db
        .prepare(
          `UPDATE trip_draft_markers SET
            group_name = ?, name = ?, kind = ?, city = ?, timezone = ?, coord_json = ?,
            poi_json = ?, suggested_day = ?, note = ?, color = ?, order_index = ?, updated_at = ?
          WHERE id = ? AND trip_id = ?`,
        )
        .run(
          input.groupName === undefined ? prev.groupName ?? null : (input.groupName?.trim() || null),
          name,
          input.kind ?? prev.kind,
          input.city === undefined ? prev.city ?? null : (input.city?.trim() || null),
          input.timezone === undefined ? prev.timezone ?? null : tz ?? null,
          JSON.stringify(coord),
          encodedPoi,
          suggestedDay === undefined ? prev.suggestedDay ?? null : suggestedDay,
          input.note === undefined ? prev.note ?? null : (input.note?.trim() || null),
          color === undefined ? prev.color ?? null : color,
          input.orderIndex ?? prev.orderIndex,
          now,
          prev.id,
          input.tripId,
        );
      this.bumpVersion(input.tripId, now);
      return this.getDraftMarker(prev.id)!;
    }

    const existing = this.listDraftMarkers(input.tripId);
    const orderIndex = input.orderIndex ?? existing.length;
    const id = input.id?.trim() || genId('dm');
    const encodedPoi = encodeStopPoiAndRefs(input.poi, input.references);
    this.db
      .prepare(
        `INSERT INTO trip_draft_markers (
          id, trip_id, group_name, name, kind, city, timezone, coord_json,
          poi_json, suggested_day, note, color, order_index, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.tripId,
        input.groupName?.trim() || null,
        name,
        input.kind ?? 'sight',
        input.city?.trim() || null,
        tz ?? null,
        JSON.stringify(coord),
        encodedPoi,
        suggestedDay ?? null,
        input.note?.trim() || null,
        color ?? null,
        orderIndex,
        now,
      );
    this.bumpVersion(input.tripId, now);
    return this.getDraftMarker(id)!;
  }

  removeDraftMarker(tripId: string, markerId: string): boolean {
    const res = this.db.prepare('DELETE FROM trip_draft_markers WHERE id = ? AND trip_id = ?').run(markerId, tripId);
    const removed = Number(res.changes) > 0;
    if (removed) {
      // Unlink markerId inside any draft routes while preserving their waypoint coordinates
      const routes = this.listDraftRoutes(tripId);
      const upd = this.db.prepare('UPDATE trip_draft_routes SET waypoints_json = ?, updated_at = ? WHERE id = ?');
      const now = Date.now();
      for (const r of routes) {
        if (r.waypoints.some((w) => w.markerId === markerId)) {
          const cleaned = r.waypoints.map((w) => (w.markerId === markerId ? { ...w, markerId: undefined } : w));
          upd.run(JSON.stringify(cleaned), now, r.id);
        }
      }
      this.bumpVersion(tripId, now);
    }
    return removed;
  }

  listDraftRoutes(tripId: string): DraftRoute[] {
    const rows = this.db
      .prepare('SELECT * FROM trip_draft_routes WHERE trip_id = ? ORDER BY updated_at ASC')
      .all(tripId) as Record<string, unknown>[];
    return rows.map((r) => this.rowToDraftRoute(r));
  }

  getDraftRoute(id: string): DraftRoute | undefined {
    const row = this.db.prepare('SELECT * FROM trip_draft_routes WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.rowToDraftRoute(row) : undefined;
  }

  upsertDraftRoute(input: UpsertDraftRouteInput): DraftRoute {
    const trip = this.getTripById(input.tripId);
    if (!trip) throw new Error(`行程不存在: ${input.tripId}`);
    const name = (input.name ?? '').trim();
    if (!name) throw new Error('候选路线名称不能为空');
    if (!Array.isArray(input.waypoints) || input.waypoints.length < 2) {
      throw new Error('候选路线至少需要 2 个坐标点位');
    }
    const cleanWaypoints: DraftRouteWaypoint[] = input.waypoints.map((wp, idx) => {
      const wpName = (wp?.name ?? '').trim() || `途经点 ${idx + 1}`;
      const coord = this.assertValidCoord(wp.coord, `候选路线第 ${idx + 1} 点`);
      return {
        name: wpName,
        coord,
        ...(wp.markerId ? { markerId: wp.markerId } : {}),
        ...(wp.city?.trim() ? { city: wp.city.trim() } : {}),
        ...(wp.address?.trim() ? { address: wp.address.trim() } : {}),
        ...(wp.kind ? { kind: wp.kind } : {}),
      };
    });
    const suggestedDay =
      input.suggestedDay === null
        ? null
        : input.suggestedDay !== undefined
          ? Math.max(1, Math.floor(Number(input.suggestedDay)))
          : undefined;
    const color = input.color === null ? null : input.color !== undefined ? (this.sanitizeHexColor(input.color) ?? null) : undefined;
    const now = Date.now();

    const prev = input.id ? this.getDraftRoute(input.id) : undefined;
    if (prev && prev.tripId !== input.tripId) {
      throw new Error(`候选路线不属于当前方案: ${input.id}`);
    }

    if (prev) {
      const nextMode = input.mode ?? prev.mode;
      const nextAvoid = Boolean(input.avoidHighways ?? prev.avoidHighways);
      const geometryChanged =
        nextMode !== prev.mode ||
        nextAvoid !== Boolean(prev.avoidHighways) ||
        cleanWaypoints.length !== prev.waypoints.length ||
        cleanWaypoints.some((wp, idx) => {
          const old = prev.waypoints[idx];
          if (!old) return true;
          return (
            old.coord.crs !== wp.coord.crs ||
            Math.abs(old.coord.lat - wp.coord.lat) > 1e-6 ||
            Math.abs(old.coord.lng - wp.coord.lng) > 1e-6
          );
        });
      // When waypoints or routing mode/options change, NEVER carry over stale computed polyline/metrics from prev!
      const nextDistance =
        input.distanceMeters !== undefined ? input.distanceMeters : geometryChanged ? null : (prev.distanceMeters ?? null);
      const nextDuration =
        input.durationSeconds !== undefined ? input.durationSeconds : geometryChanged ? null : (prev.durationSeconds ?? null);
      const nextSummary =
        input.routeSummary !== undefined
          ? (input.routeSummary?.trim() || null)
          : geometryChanged
            ? null
            : (prev.routeSummary ?? null);
      const nextPolyline =
        input.polyline !== undefined ? input.polyline : geometryChanged ? null : (prev.polyline ?? null);
      const nextPolylineCrs =
        input.polylineCrs !== undefined ? input.polylineCrs : geometryChanged ? null : (prev.polylineCrs ?? null);

      this.db
        .prepare(
          `UPDATE trip_draft_routes SET
            name = ?, mode = ?, avoid_highways = ?, waypoints_json = ?,
            distance_meters = ?, duration_seconds = ?, route_summary = ?,
            polyline = ?, polyline_crs = ?, suggested_day = ?, color = ?, note = ?, updated_at = ?
          WHERE id = ? AND trip_id = ?`,
        )
        .run(
          name,
          nextMode,
          nextAvoid ? 1 : 0,
          JSON.stringify(cleanWaypoints),
          nextDistance,
          nextDuration,
          nextSummary,
          nextPolyline,
          nextPolylineCrs,
          suggestedDay === undefined ? prev.suggestedDay ?? null : suggestedDay,
          color === undefined ? prev.color ?? null : color,
          input.note === undefined ? prev.note ?? null : (input.note?.trim() || null),
          now,
          prev.id,
          input.tripId,
        );
      this.bumpVersion(input.tripId, now);
      return this.getDraftRoute(prev.id)!;
    }

    const id = input.id?.trim() || genId('dr');
    this.db
      .prepare(
        `INSERT INTO trip_draft_routes (
          id, trip_id, name, mode, avoid_highways, waypoints_json,
          distance_meters, duration_seconds, route_summary, polyline, polyline_crs,
          suggested_day, color, note, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.tripId,
        name,
        input.mode ?? trip.primaryMode ?? 'drive',
        input.avoidHighways ? 1 : 0,
        JSON.stringify(cleanWaypoints),
        input.distanceMeters ?? null,
        input.durationSeconds ?? null,
        input.routeSummary?.trim() || null,
        input.polyline ?? null,
        input.polylineCrs ?? null,
        suggestedDay ?? null,
        color ?? null,
        input.note?.trim() || null,
        now,
      );
    this.bumpVersion(input.tripId, now);
    return this.getDraftRoute(id)!;
  }

  removeDraftRoute(tripId: string, routeId: string): boolean {
    const res = this.db.prepare('DELETE FROM trip_draft_routes WHERE id = ? AND trip_id = ?').run(routeId, tripId);
    const removed = Number(res.changes) > 0;
    if (removed) this.bumpVersion(tripId);
    return removed;
  }

  clearDrafts(tripId: string): { removedMarkers: number; removedRoutes: number } {
    const r1 = this.db.prepare('DELETE FROM trip_draft_markers WHERE trip_id = ?').run(tripId);
    const r2 = this.db.prepare('DELETE FROM trip_draft_routes WHERE trip_id = ?').run(tripId);
    const removedMarkers = Number(r1.changes);
    const removedRoutes = Number(r2.changes);
    if (removedMarkers > 0 || removedRoutes > 0) this.bumpVersion(tripId);
    return { removedMarkers, removedRoutes };
  }

  getBundle(topicId: string, dailyMoveHoursWarn = 6, tripId?: string): TripBundle | undefined {
    const trip = this.getTripByTopic(topicId, tripId);
    if (!trip) return undefined;
    const days = sortTripDaysCanonical(this.listDays(trip.id));
    const dayRank = new Map(days.map((d, idx) => [d.dayIndex, idx]));
    const stops = this.listStops(trip.id)
      .slice()
      .sort((a, b) => (dayRank.get(a.dayIndex) ?? 9999) - (dayRank.get(b.dayIndex) ?? 9999) || a.orderIndex - b.orderIndex);
    const legs = this.listLegs(trip.id)
      .slice()
      .sort((a, b) => (dayRank.get(a.dayIndex) ?? 9999) - (dayRank.get(b.dayIndex) ?? 9999));
    const prepItems = this.listPrepItems(trip.id);
    const draftMarkers = this.listDraftMarkers(trip.id);
    const draftRoutes = this.listDraftRoutes(trip.id);
    const { stats, checklist } = analyzeTrip(trip, days, stops, legs, dailyMoveHoursWarn);
    return { trip, days, stops, legs, stats, checklist, prepItems, draftMarkers, draftRoutes };
  }

  getCache<T>(key: string): T | undefined {
    const row = this.db
      .prepare('SELECT value_json, expires_at FROM api_cache WHERE cache_key = ?')
      .get(key) as { value_json?: string; expires_at?: number } | undefined;
    if (!row || !row.value_json) return undefined;
    if (Number(row.expires_at ?? 0) < Date.now()) {
      this.db.prepare('DELETE FROM api_cache WHERE cache_key = ?').run(key);
      return undefined;
    }
    return parseJson<T | undefined>(row.value_json, undefined);
  }

  setCache(key: string, value: unknown, ttlMs: number): void {
    this.db
      .prepare('INSERT OR REPLACE INTO api_cache (cache_key, value_json, expires_at) VALUES (?, ?, ?)')
      .run(key, JSON.stringify(value), Date.now() + ttlMs);
  }
}
