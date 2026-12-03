import type { CoordinateSystem, GeoPoint } from './geo.ts';

export const TRANSPORT_MODES = [
  'motorcycle',
  'drive',
  'transit',
  'flight',
  'walk',
  'bike',
  'ferry',
  'cablecar',
  'other',
] as const;
export type TransportMode = (typeof TRANSPORT_MODES)[number];

export const STOP_KINDS = [
  'origin',
  'return',
  'sight',
  'food',
  'lodging',
  'supply',
  'transit_hub',
  'waypoint',
  'prep',
] as const;
export type StopKind = (typeof STOP_KINDS)[number];

export const MAP_PROVIDERS = ['amap', 'google', 'baidu', 'manual'] as const;
export type MapProviderId = (typeof MAP_PROVIDERS)[number];

export const REGIONS = ['cn', 'intl', 'mixed'] as const;
export type TripRegion = (typeof REGIONS)[number];

export const PHYSICAL_LOADS = ['light', 'moderate', 'heavy'] as const;
export type PhysicalLoad = (typeof PHYSICAL_LOADS)[number];

export const TIME_SLOTS = ['morning', 'noon', 'afternoon', 'evening', 'night'] as const;
export type TimeSlot = (typeof TIME_SLOTS)[number];

export const STOP_STATUSES = ['planned', 'optional', 'done', 'skipped'] as const;
export type StopStatus = (typeof STOP_STATUSES)[number];

export const PREP_CATEGORIES = ['docs', 'electronics', 'gear', 'health', 'booking', 'general'] as const;
export type PrepCategory = (typeof PREP_CATEGORIES)[number];

export interface PrepItem {
  id: string;
  tripId: string;
  category: PrepCategory;
  text: string;
  done: boolean;
  note?: string;
  orderIndex: number;
  updatedAt: number;
}

export interface AnchorPlace {
  name: string;
  city: string;
  timezone: string;
  coord?: GeoPoint;
  poiId?: string;
  provider?: MapProviderId;
}

export interface NavLinkEntry {
  dayIndex: number;
  label: string;
  url: string;
  mode?: TransportMode;
}

export interface PhoneSyncSummary {
  amapPersonalMapUrl?: string;
  amapPersonalMapAt?: number;
  amapQrSvg?: string;
  amapQrFile?: string;
  amapNote?: string;
  googleDayUrls?: NavLinkEntry[];
  amapDayUrls?: NavLinkEntry[];
  kmlFile?: string;
  gpxFile?: string;
  itineraryFile?: string;
  syncedAt: number;
}

export interface Trip {
  id: string;
  topicId: string;
  title: string;
  region: TripRegion;
  defaultProvider: MapProviderId;
  primaryMode: TransportMode;
  homeTimezone: string;
  origin: AnchorPlace;
  returnPoint?: AnchorPlace;
  startDate?: string;
  endDate?: string;
  currency: string;
  budgetTotal?: number;
  gearAndSafetyNotes?: string;
  phoneSync?: PhoneSyncSummary;
  isActive: boolean;
  version: number;
  createdAt: number;
  updatedAt: number;
}

export interface WeatherSnapshot {
  source: 'amap' | 'open-meteo' | 'manual';
  summary: string;
  tempMinC?: number;
  tempMaxC?: number;
  precipProb?: number;
  windMaxKmh?: number;
  unavailable?: boolean;
  fetchedAt: number;
}

export interface TripDay {
  id: string;
  tripId: string;
  dayIndex: number;
  date?: string;
  timezone: string;
  title: string;
  cities: string[];
  physicalLoad?: PhysicalLoad;
  weather?: WeatherSnapshot;
  environmentNotes?: string;
  safetyNotes?: string;
  updatedAt: number;
}

export interface PoiMetadata {
  provider: MapProviderId;
  poiId?: string;
  address?: string;
  openingHours?: string;
  rating?: number;
  phone?: string;
  url?: string;
}

export interface StopReference {
  title: string;
  url: string;
}

export interface StopAlternative {
  name: string;
  reason: string;
  poiId?: string;
  coord?: GeoPoint;
}

export interface TripStop {
  id: string;
  tripId: string;
  dayIndex: number;
  orderIndex: number;
  kind: StopKind;
  name: string;
  shortLabel?: string;
  city?: string;
  timezone: string;
  timeSlot?: TimeSlot;
  startTime?: string;
  endTime?: string;
  stayMinutes?: number;
  coord?: GeoPoint;
  elevationM?: number;
  poi?: PoiMetadata;
  references?: StopReference[];
  costEstimate?: number;
  bookingNote?: string;
  riskNote?: string;
  notes?: string;
  alternatives: StopAlternative[];
  status: StopStatus;
  updatedAt: number;
}

export interface TransitDetails {
  lineOrNumber?: string;
  departStation?: string;
  arriveStation?: string;
  lastServiceTime?: string;
}

export interface TripLeg {
  id: string;
  tripId: string;
  dayIndex: number;
  fromStopId: string;
  toStopId: string;
  mode: TransportMode;
  provider: MapProviderId;
  avoidHighways?: boolean;
  departureLocalTime?: string;
  departureTimezone?: string;
  arrivalLocalTime?: string;
  arrivalTimezone?: string;
  distanceMeters?: number;
  durationSeconds?: number;
  tollYuan?: number;
  transferBufferMinutes?: number;
  transitDetails?: TransitDetails;
  routeSummary?: string;
  polyline?: string;
  polylineCrs?: CoordinateSystem;
  warnings: string[];
  navUrl?: string;
  manualOverride?: boolean;
  updatedAt: number;
}

export interface DraftMarker {
  id: string;
  tripId: string;
  groupName?: string;
  name: string;
  kind: StopKind;
  city?: string;
  timezone?: string;
  coord: GeoPoint;
  poi?: PoiMetadata;
  references?: StopReference[];
  suggestedDay?: number;
  note?: string;
  color?: string;
  orderIndex: number;
  updatedAt: number;
}

export interface DraftRouteWaypoint {
  name: string;
  coord: GeoPoint;
  markerId?: string;
  city?: string;
  address?: string;
  kind?: StopKind;
}

export interface DraftRoute {
  id: string;
  tripId: string;
  name: string;
  mode: TransportMode;
  avoidHighways?: boolean;
  waypoints: DraftRouteWaypoint[];
  distanceMeters?: number;
  durationSeconds?: number;
  routeSummary?: string;
  polyline?: string;
  polylineCrs?: CoordinateSystem;
  suggestedDay?: number;
  color?: string;
  note?: string;
  updatedAt: number;
}

export interface TripBundle {
  trip: Trip;
  days: TripDay[];
  stops: TripStop[];
  legs: TripLeg[];
  stats: TripStats;
  checklist: ChecklistItem[];
  prepItems: PrepItem[];
  draftMarkers: DraftMarker[];
  draftRoutes: DraftRoute[];
}

export interface DayStat {
  dayIndex: number;
  stopCount: number;
  distanceMeters: number;
  durationSeconds: number;
  estimatedCost: number;
  moveHoursWarn: boolean;
  timezoneChanges: string[];
}

export interface TripStats {
  totalDays: number;
  totalStops: number;
  totalLegs: number;
  totalDistanceMeters: number;
  totalDurationSeconds: number;
  estimatedCost: number;
  timezones: string[];
  hasCrossTimezone: boolean;
  dayStats: DayStat[];
}

export interface ChecklistItem {
  id: 'time' | 'location' | 'environment' | 'weather' | 'transport' | 'safety' | 'food' | 'lodging';
  label: string;
  status: 'ok' | 'warn' | 'missing';
  summary: string;
  issues: string[];
}

export type SearchPoiScope = 'viewport' | 'expanded' | 'city' | 'global';

export interface PoiCandidate {
  provider: MapProviderId;
  poiId: string;
  name: string;
  city?: string;
  address?: string;
  coord: GeoPoint;
  category?: string;
  suggestedKind?: StopKind;
  distanceMeters?: number;
  openingHours?: string;
  rating?: number;
  phone?: string;
  url?: string;
  adcode?: string;
}

export interface InspectPointResult {
  provider: MapProviderId;
  coord: GeoPoint;
  wgs84: { lat: number; lng: number };
  gcj02: { lat: number; lng: number };
  name: string;
  city?: string;
  district?: string;
  address?: string;
  adcode?: string;
  suggestedKind: StopKind;
  nearbyPois: PoiCandidate[];
  note?: string;
}

/** Infer a sensible StopKind from provider category / place name for 1-click map pinning. */
export function inferStopKindFromCategory(category?: string, name?: string): StopKind {
  const hay = `${category ?? ''} ${name ?? ''}`.toLowerCase();
  if (/(加油|加气|充电|服务区|汽修|补给|超市|便利店|药店|医院|gas_station|fuel|charging|supermarket|convenience|pharmacy|rest_stop)/.test(hay)) {
    return 'supply';
  }
  if (/(酒店|宾馆|民宿|客栈|旅馆|青旅|露营|营地|度假村|住宿|lodging|hotel|hostel|motel|campground|resort)/.test(hay)) {
    return 'lodging';
  }
  if (/(餐饮|餐厅|饭店|美食|小吃|火锅|面馆|烧烤|咖啡|茶馆|早餐|午餐|晚餐|restaurant|cafe|food|bakery|bar|meal)/.test(hay)) {
    return 'food';
  }
  if (/(火车站|高铁站|机场|航站楼|汽车站|客运站|地铁|轻轨|港口|码头|轮渡|停车场|交通枢纽|airport|train_station|transit_station|bus_station|subway|ferry|parking)/.test(hay)) {
    return 'transit_hub';
  }
  return 'sight';
}

export interface RoutePlanResult {
  provider: MapProviderId;
  mode: TransportMode;
  distanceMeters: number;
  durationSeconds: number;
  tollYuan?: number;
  routeSummary: string;
  polyline?: string;
  polylineCrs?: CoordinateSystem;
  navUrl?: string;
  warnings: string[];
  degraded?: boolean;
}

export interface WeatherForecastDay {
  date: string;
  summary: string;
  tempMinC?: number;
  tempMaxC?: number;
  precipProb?: number;
  windMaxKmh?: number;
}

export interface WeatherQueryResult {
  source: 'amap' | 'open-meteo';
  timezone: string;
  elevationM?: number;
  current?: {
    summary: string;
    tempC?: number;
    windKmh?: number;
  };
  forecast: WeatherForecastDay[];
}

const ALLOWED_NAV_PROTOCOLS = new Set(['https:', 'http:', 'amapuri:']);

/** Validate external navigation/POI URL against safe protocol allowlist (https/http/amapuri). */
export function assertSafeNavUrl(raw: string, field = 'url'): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error(`${field} 不能为空`);
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`无效的链接 (${field}): ${raw}`);
  }
  if (!ALLOWED_NAV_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(`不允许的链接协议 (${field}): ${parsed.protocol}，仅允许 https / http / amapuri`);
  }
  return trimmed;
}

export function isSafeNavUrl(raw: string | undefined): boolean {
  if (!raw || !raw.trim()) return false;
  try {
    return ALLOWED_NAV_PROTOCOLS.has(new URL(raw.trim()).protocol);
  } catch {
    return false;
  }
}

/** Validate YYYY-MM-DD calendar date. */
export function assertValidIsoDate(raw: string, field = 'date'): string {
  const trimmed = raw.trim();
  const m = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) throw new Error(`无效日期格式 (${field}): ${raw}，应为 YYYY-MM-DD`);
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    throw new Error(`无效日历日期 (${field}): ${raw}`);
  }
  return trimmed;
}

/** Validate HH:mm local clock time (00:00–23:59). */
export function assertValidLocalTime(raw: string, field = 'time'): string {
  const trimmed = raw.trim();
  const m = trimmed.match(/^(\d{2}):(\d{2})$/);
  if (!m) throw new Error(`无效时刻格式 (${field}): ${raw}，应为 HH:mm`);
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    throw new Error(`时刻超出范围 (${field}): ${raw}`);
  }
  return trimmed;
}

/** Validate YYYY-MM-DDTHH:mm (or space-separated) local datetime without implicit host offset. */
export function assertValidLocalDateTime(raw: string, field = 'localTime'): string {
  const trimmed = raw.trim();
  const m = trimmed.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2}))?$/);
  if (!m) throw new Error(`无效本地日期时间格式 (${field}): ${raw}，应为 YYYY-MM-DDTHH:mm`);
  assertValidIsoDate(m[1]!, field);
  assertValidLocalTime(m[2]!, field);
  if (m[3] != null && (Number(m[3]) < 0 || Number(m[3]) > 59)) {
    throw new Error(`秒数超出范围 (${field}): ${raw}`);
  }
  return `${m[1]}T${m[2]}${m[3] ? `:${m[3]}` : ''}`;
}

const OFFSET_TZ_PATTERN = /^(?:(?:UTC|GMT)\s*)?[+-]\d/i;

/** Validate that a string is a real IANA timezone identifier (e.g. Asia/Shanghai, UTC), rejecting raw offsets like +08:00. */
export function assertValidTimezone(tz: string, field = 'timezone'): string {
  const trimmed = tz.trim();
  if (!trimmed) throw new Error(`${field} 不能为空，请填写显式 IANA 时区（如 Asia/Shanghai）`);
  if (OFFSET_TZ_PATTERN.test(trimmed) || (trimmed !== 'UTC' && !trimmed.includes('/'))) {
    throw new Error(`无效的 IANA 时区 (${field}): ${tz}，请使用如 Asia/Shanghai、America/New_York 等 IANA 标识`);
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
    return trimmed;
  } catch {
    throw new Error(`无效的 IANA 时区 (${field}): ${tz}`);
  }
}

export function isValidTimezone(tz: string | undefined): boolean {
  if (!tz || !tz.trim()) return false;
  const trimmed = tz.trim();
  if (OFFSET_TZ_PATTERN.test(trimmed) || (trimmed !== 'UTC' && !trimmed.includes('/'))) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

/**
 * Convert a wall-clock local date/datetime string (e.g. "2026-03-08T04:30" or "2026-03-08")
 * interpreted in `timeZone` into the exact UTC Date instant (accurate across DST transitions).
 */
export function localDateTimeToUtc(localOrDate: string | undefined, timeZone: string): Date {
  if (!localOrDate) return new Date();
  const m = localOrDate.trim().match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/);
  if (!m) return new Date();
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const hh = m[4] ? Number(m[4]) : 12;
  const mm = m[5] ? Number(m[5]) : 0;
  const ss = m[6] ? Number(m[6]) : 0;
  const wallUtc = Date.UTC(y, mo - 1, d, hh, mm, ss);
  if (!isValidTimezone(timeZone)) return new Date(wallUtc);
  let guess = new Date(wallUtc);
  for (let i = 0; i < 3; i++) {
    const offMs = timezoneOffsetMinutes(timeZone, guess) * 60_000;
    guess = new Date(wallUtc - offMs);
  }
  return guess;
}

/** Build a reference UTC Date from a leg/day local datetime or YYYY-MM-DD date in an optional IANA timezone. */
export function referenceDateFromLocal(localOrDate?: string, timeZone = 'UTC'): Date {
  return localDateTimeToUtc(localOrDate, timeZone);
}

/** Compute UTC offset in minutes for an IANA timezone at a given reference instant. */
export function timezoneOffsetMinutes(tz: string, refDate = new Date()): number {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = Object.fromEntries(dtf.formatToParts(refDate).map((p) => [p.type, p.value]));
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second),
  );
  return Math.round((asUtc - refDate.getTime()) / 60000);
}

export function formatUtcOffset(tz: string, refDate = new Date()): string {
  const mins = timezoneOffsetMinutes(tz, refDate);
  const sign = mins >= 0 ? '+' : '-';
  const abs = Math.abs(mins);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return mm === '00' ? `UTC${sign}${Math.floor(abs / 60)}` : `UTC${sign}${hh}:${mm}`;
}

export interface TimezoneShiftContext {
  departureLocal?: string;
  arrivalLocal?: string;
  fallbackDate?: string;
}

export function describeTimezoneShift(
  fromTz?: string,
  toTz?: string,
  ref?: Date | TimezoneShiftContext,
): string | undefined {
  if (!fromTz || !toTz || fromTz === toTz) return undefined;
  if (!isValidTimezone(fromTz) || !isValidTimezone(toTz)) return `${fromTz} → ${toTz}`;

  let depUtc: Date;
  let arrUtc: Date;
  if (ref instanceof Date) {
    depUtc = ref;
    arrUtc = ref;
  } else if (ref) {
    depUtc = localDateTimeToUtc(ref.departureLocal || ref.fallbackDate, fromTz);
    arrUtc = ref.arrivalLocal ? localDateTimeToUtc(ref.arrivalLocal, toTz) : depUtc;
  } else {
    depUtc = new Date();
    arrUtc = depUtc;
  }

  const diffMins = timezoneOffsetMinutes(toTz, arrUtc) - timezoneOffsetMinutes(fromTz, depUtc);
  const sign = diffMins >= 0 ? '+' : '-';
  const abs = Math.abs(diffMins);
  const hours = abs / 60;
  const label = Number.isInteger(hours) ? `${sign}${hours}h` : `${sign}${hours.toFixed(1)}h`;
  return `跨时区 ${fromTz} → ${toTz}（${label}）`;
}

export function formatDurationZh(seconds?: number): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) return '—';
  const totalMins = Math.round(seconds / 60);
  const h = Math.floor(totalMins / 60);
  const m = totalMins % 60;
  if (h === 0) return `${m} 分钟`;
  if (m === 0) return `${h} 小时`;
  return `${h} 小时 ${m} 分`;
}

export function formatDistanceKm(meters?: number): string {
  if (meters == null || !Number.isFinite(meters) || meters <= 0) return '—';
  if (meters < 1000) return `${Math.round(meters)} m`;
  return `${(meters / 1000).toFixed(meters >= 100_000 ? 0 : 1)} km`;
}

export function modeLabelZh(mode: TransportMode): string {
  switch (mode) {
    case 'motorcycle': return '摩旅骑行';
    case 'drive': return '汽车自驾';
    case 'transit': return '高铁/公交';
    case 'flight': return '航班';
    case 'walk': return '步行';
    case 'bike': return '自行车';
    case 'ferry': return '轮渡';
    case 'cablecar': return '索道/接驳';
    default: return '其他交通';
  }
}

export function stopKindLabelZh(kind: StopKind): string {
  switch (kind) {
    case 'origin': return '出发点';
    case 'return': return '返程点';
    case 'sight': return '景点/玩';
    case 'food': return '餐饮/吃';
    case 'lodging': return '住宿/住';
    case 'supply': return '补给/休整';
    case 'transit_hub': return '交通枢纽';
    case 'waypoint': return '途经/观景';
    case 'prep': return '筹备';
  }
}

/**
 * Canonical day ordering shared by anchors, routing, analytics, web UI, and phone exports:
 * - Dated days are ordered chronologically by ISO date ASC (tie-broken by dayIndex ASC).
 * - Undated days are ordered by dayIndex ASC and preserve their relative dayIndex slot
 *   among dated days (so partially dated plans like Day 1=12-31, Day 2=undated, Day 3=01-02
 *   stay [1, 2, 3], while inserted out-of-order dates like Day 1=12-31, Day 2=01-02, Day 3=01-01
 *   order chronologically as [1, 3, 2]).
 */
export function sortTripDaysCanonical<T extends { dayIndex: number; date?: string }>(days: readonly T[]): T[] {
  const dated = days
    .filter((d) => typeof d.date === 'string' && d.date.length > 0)
    .sort((a, b) => a.date!.localeCompare(b.date!) || a.dayIndex - b.dayIndex);
  const undated = days
    .filter((d) => !(typeof d.date === 'string' && d.date.length > 0))
    .sort((a, b) => a.dayIndex - b.dayIndex);
  const out: T[] = [];
  let i = 0;
  let j = 0;
  while (i < dated.length && j < undated.length) {
    if (undated[j]!.dayIndex < dated[i]!.dayIndex) {
      out.push(undated[j++]!);
    } else {
      out.push(dated[i++]!);
    }
  }
  while (i < dated.length) out.push(dated[i++]!);
  while (j < undated.length) out.push(undated[j++]!);
  return out;
}

/** Canonical ordering for formal travel days (dayIndex >= 1). */
export function orderTravelDayIndexes(
  days: readonly { dayIndex: number; date?: string }[],
  extraDayIndexes: readonly number[] = [],
): number[] {
  const dayByIdx = new Map<number, { dayIndex: number; date?: string }>();
  for (const d of days) {
    if (d.dayIndex >= 1) dayByIdx.set(d.dayIndex, d);
  }
  for (const idx of extraDayIndexes) {
    if (idx >= 1 && !dayByIdx.has(idx)) dayByIdx.set(idx, { dayIndex: idx });
  }
  return sortTripDaysCanonical(Array.from(dayByIdx.values())).map((d) => d.dayIndex);
}

/** Canonical ordering for all days including schedule-only prep days (dayIndex <= 0). */
export function orderAllDayIndexes(
  days: readonly { dayIndex: number; date?: string }[],
  extraDayIndexes: readonly number[] = [],
): number[] {
  const dayByIdx = new Map<number, { dayIndex: number; date?: string }>();
  for (const d of days) {
    dayByIdx.set(d.dayIndex, d);
  }
  for (const idx of extraDayIndexes) {
    if (!dayByIdx.has(idx)) dayByIdx.set(idx, { dayIndex: idx });
  }
  return sortTripDaysCanonical(Array.from(dayByIdx.values())).map((d) => d.dayIndex);
}

/**
 * Determine whether a stored leg is active in the current canonical itinerary order
 * for phone navigation, KML/GPX tracks, itinerary summary, and map polylines.
 * Retained manual legs stay persisted in SQLite for editing, but a cross-day leg whose
 * endpoints are no longer canonically adjacent (or now run backward after rescheduling)
 * is excluded from active routing/exports.
 */
export function isLegActiveInOrder(
  leg: TripLeg,
  days: readonly { dayIndex: number; date?: string }[],
  stops: readonly TripStop[],
): boolean {
  const stopMap = new Map(stops.map((s) => [s.id, s]));
  const from = stopMap.get(leg.fromStopId);
  const to = stopMap.get(leg.toStopId);
  if (!from || !to) return false;
  if (from.status === 'skipped' || to.status === 'skipped') return false;
  if (from.kind === 'prep' || to.kind === 'prep') return false;
  if (from.dayIndex < 1 || to.dayIndex < 1) return false;

  const travelOrder = orderTravelDayIndexes(
    days,
    stops.filter((s) => s.kind !== 'prep').map((s) => s.dayIndex),
  );
  const rank = new Map(travelOrder.map((d, i) => [d, i]));
  const fromRank = rank.get(from.dayIndex);
  const toRank = rank.get(to.dayIndex);
  if (fromRank == null || toRank == null) return false;

  if (fromRank === toRank) {
    return from.orderIndex < to.orderIndex;
  }
  if (toRank !== fromRank + 1) return false;
  const prevDayStops = stops
    .filter((s) => s.dayIndex === from.dayIndex && s.kind !== 'prep' && s.status !== 'skipped')
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const nextDayStops = stops
    .filter((s) => s.dayIndex === to.dayIndex && s.kind !== 'prep' && s.status !== 'skipped')
    .sort((a, b) => a.orderIndex - b.orderIndex);
  return prevDayStops[prevDayStops.length - 1]?.id === from.id && nextDayStops[0]?.id === to.id;
}

export function analyzeTrip(
  trip: Trip,
  days: TripDay[],
  stops: TripStop[],
  legs: TripLeg[],
  dailyMoveHoursWarn = 6,
): { stats: TripStats; checklist: ChecklistItem[] } {
  const tzSet = new Set<string>();
  if (trip.homeTimezone) tzSet.add(trip.homeTimezone);
  if (trip.origin?.timezone) tzSet.add(trip.origin.timezone);
  if (trip.returnPoint?.timezone) tzSet.add(trip.returnPoint.timezone);
  for (const d of days) if (d.timezone) tzSet.add(d.timezone);
  for (const s of stops) if (s.timezone) tzSet.add(s.timezone);
  for (const l of legs) {
    if (l.departureTimezone) tzSet.add(l.departureTimezone);
    if (l.arrivalTimezone) tzSet.add(l.arrivalTimezone);
  }

  const dayIndexes = orderAllDayIndexes(days, [
    ...stops.map((s) => s.dayIndex),
    ...legs.map((l) => l.dayIndex),
  ]);

  let totalDistanceMeters = 0;
  let totalDurationSeconds = 0;
  let estimatedCost = 0;
  const dayStats: DayStat[] = [];

  for (const dayIndex of dayIndexes) {
    const day = days.find((d) => d.dayIndex === dayIndex);
    const dayStops = stops.filter((s) => s.dayIndex === dayIndex && s.status !== 'skipped');
    const dayLegs = legs.filter((l) => l.dayIndex === dayIndex);
    const dist = dayLegs.reduce((sum, l) => sum + (l.distanceMeters ?? 0), 0);
    const dur = dayLegs.reduce((sum, l) => sum + (l.durationSeconds ?? 0), 0);
    const cost =
      dayStops.reduce((sum, s) => sum + (s.costEstimate ?? 0), 0) +
      dayLegs.reduce((sum, l) => sum + (l.tollYuan ?? 0), 0);
    const shifts: string[] = [];
    for (const l of dayLegs) {
      const shift = describeTimezoneShift(l.departureTimezone, l.arrivalTimezone, {
        departureLocal: l.departureLocalTime,
        arrivalLocal: l.arrivalLocalTime,
        fallbackDate: day?.date || trip.startDate,
      });
      if (shift) shifts.push(shift);
    }
    totalDistanceMeters += dist;
    totalDurationSeconds += dur;
    estimatedCost += cost;
    dayStats.push({
      dayIndex,
      stopCount: dayStops.length,
      distanceMeters: dist,
      durationSeconds: dur,
      estimatedCost: cost,
      moveHoursWarn: dur > dailyMoveHoursWarn * 3600,
      timezoneChanges: shifts,
    });
  }

  const stats: TripStats = {
    totalDays: Math.max(days.length, dayIndexes.length),
    totalStops: stops.filter((s) => s.status !== 'skipped').length,
    totalLegs: legs.length,
    totalDistanceMeters,
    totalDurationSeconds,
    estimatedCost,
    timezones: [...tzSet],
    hasCrossTimezone: tzSet.size > 1,
    dayStats,
  };

  // Build 8-dimension checklist
  const activeStops = stops.filter((s) => s.status !== 'skipped');
  const timeIssues: string[] = [];
  if (!trip.origin?.name) timeIssues.push('未设置显式出发点（origin）');
  if (!isValidTimezone(trip.homeTimezone)) timeIssues.push('行程主时区无效或缺失');
  if (!trip.startDate) timeIssues.push('尚未确定出发日期（当前按 Day 1..N 排布）');
  const unscheduled = activeStops.filter((s) => s.kind !== 'origin' && s.kind !== 'return' && !s.startTime && !s.timeSlot);
  if (unscheduled.length > 0) timeIssues.push(`${unscheduled.length} 个点位未标明当地时段或起止时刻`);

  const locIssues: string[] = [];
  if (!trip.origin?.coord) locIssues.push('出发点尚无精确经纬度坐标');
  const missingCoord = activeStops.filter((s) => !s.coord);
  if (missingCoord.length > 0) locIssues.push(`${missingCoord.length} 个点位未绑定真实坐标（影响地图渲染与算路）`);
  const missingPoi = activeStops.filter((s) => s.kind !== 'origin' && s.kind !== 'return' && !s.poi?.poiId);
  if (missingPoi.length > 0 && trip.region === 'cn') {
    locIssues.push(`${missingPoi.length} 个国内点位缺少高德 poiId（影响高德个人专属地图完整打包）`);
  }

  const envIssues: string[] = [];
  const daysWithoutEnv = days.filter((d) => !d.environmentNotes?.trim());
  if (days.length === 0) envIssues.push('尚未创建日程安排');
  else if (daysWithoutEnv.length > 0) {
    envIssues.push(`Day ${daysWithoutEnv.map((d) => d.dayIndex).join(', ')} 缺少路况/海拔/地形/停车环境说明`);
  }

  const weatherIssues: string[] = [];
  const daysWithoutWeather = days.filter((d) => !d.weather);
  const daysUnavailableWeather = days.filter((d) => d.weather?.unavailable);
  if (days.length === 0) weatherIssues.push('尚未查询天气');
  else {
    if (daysWithoutWeather.length > 0) {
      weatherIssues.push(`Day ${daysWithoutWeather.map((d) => d.dayIndex).join(', ')} 尚未刷新天气快照`);
    }
    if (daysUnavailableWeather.length > 0) {
      weatherIssues.push(`Day ${daysUnavailableWeather.map((d) => d.dayIndex).join(', ')} 超出短期天气预报范围，暂无实况预报（临近出行前请重刷）`);
    }
  }
  const rainyNoAlt = days.filter((d) => !d.weather?.unavailable && (d.weather?.precipProb ?? 0) >= 60).filter((d) => {
    const ds = activeStops.filter((s) => s.dayIndex === d.dayIndex && s.kind === 'sight');
    return ds.length > 0 && ds.every((s) => s.alternatives.length === 0);
  });
  if (rainyNoAlt.length > 0) {
    weatherIssues.push(`Day ${rainyNoAlt.map((d) => d.dayIndex).join(', ')} 降水概率 ≥60% 且景点未设备选方案`);
  }

  const transportIssues: string[] = [];
  if (activeStops.length >= 2 && legs.length === 0) {
    transportIssues.push('尚未计算点间交通路段（可调用重算路线或录入大交通）');
  }
  const tightTransfers = legs.filter((l) => l.transferBufferMinutes != null && l.transferBufferMinutes < 30);
  if (tightTransfers.length > 0) {
    transportIssues.push(`${tightTransfers.length} 段换乘缓冲低于 30 分钟，存在赶不上车/船/航班风险`);
  }
  const longDays = dayStats.filter((d) => d.moveHoursWarn);
  if (longDays.length > 0) {
    transportIssues.push(`Day ${longDays.map((d) => d.dayIndex).join(', ')} 累计移动时长超过 ${dailyMoveHoursWarn} 小时预警阈值`);
  }

  const safetyIssues: string[] = [];
  if (!trip.gearAndSafetyNotes?.trim()) safetyIssues.push('行程级装备、法规与应急总注未填写');
  const heavyDaysNoSafety = days.filter((d) => d.physicalLoad === 'heavy' && !d.safetyNotes?.trim());
  if (heavyDaysNoSafety.length > 0) {
    safetyIssues.push(`Day ${heavyDaysNoSafety.map((d) => d.dayIndex).join(', ')} 标为高体能负荷但未写安全/折返预案`);
  }
  const motoLongLegs = legs.filter((l) => l.mode === 'motorcycle' && (l.distanceMeters ?? 0) > 180_000);
  if (motoLongLegs.length > 0) {
    safetyIssues.push(`${motoLongLegs.length} 段摩旅单段超 180 km，请核对沿途加油/休整补给点`);
  }

  const foodIssues: string[] = [];
  for (const d of days) {
    const hasFood = activeStops.some((s) => s.dayIndex === d.dayIndex && s.kind === 'food');
    if (!hasFood) foodIssues.push(`Day ${d.dayIndex} 尚未安排餐饮/特色饮食点`);
  }

  const lodgingIssues: string[] = [];
  const multiDay = days.length > 1;
  if (multiDay) {
    for (const d of days.slice(0, -1)) {
      const hasLodging = activeStops.some((s) => s.dayIndex === d.dayIndex && s.kind === 'lodging');
      if (!hasLodging) lodgingIssues.push(`Day ${d.dayIndex} 夜间尚未安排住宿落脚点`);
    }
  } else if (days.length === 0) {
    lodgingIssues.push('尚未安排日程与住宿');
  }

  const makeItem = (
    id: ChecklistItem['id'],
    label: string,
    issues: string[],
    okText: string,
    missingCondition = false,
  ): ChecklistItem => ({
    id,
    label,
    status: issues.length === 0 ? 'ok' : missingCondition ? 'missing' : 'warn',
    summary: issues.length === 0 ? okText : issues[0]!,
    issues,
  });

  const checklist: ChecklistItem[] = [
    makeItem(
      'time',
      '时间、出发点与时区',
      timeIssues,
      `已绑定出发点「${trip.origin.name}」与显式时区（${stats.timezones.join(' / ')}）`,
      !trip.origin?.name,
    ),
    makeItem(
      'location',
      '地点与真实 POI',
      locIssues,
      `${activeStops.length} 个点位均已绑定真实坐标`,
      activeStops.length === 0,
    ),
    makeItem(
      'environment',
      '地理与路况环境',
      envIssues,
      `全部 ${days.length} 天已记录路况、海拔与停车环境`,
      days.length === 0 || daysWithoutEnv.length === days.length,
    ),
    makeItem(
      'weather',
      '天气与备选预案',
      weatherIssues,
      `全部 ${days.length} 天已刷新天气并核对备选点`,
      days.length === 0 || daysWithoutWeather.length === days.length,
    ),
    makeItem(
      'transport',
      '交通方式与衔接',
      transportIssues,
      `${legs.length} 段交通已算路（总计 ${formatDistanceKm(totalDistanceMeters)} / ${formatDurationZh(totalDurationSeconds)}）`,
      legs.length === 0 && activeStops.length >= 2,
    ),
    makeItem(
      'safety',
      '安全、体能与应急',
      safetyIssues,
      '已登记装备法规、体能负荷与应急预案',
      !trip.gearAndSafetyNotes?.trim() && days.every((d) => !d.safetyNotes?.trim()),
    ),
    makeItem(
      'food',
      '饮食与沿途补给',
      foodIssues,
      '每日均已规划餐饮/补给点',
      activeStops.every((s) => s.kind !== 'food'),
    ),
    makeItem(
      'lodging',
      '住宿与落脚点',
      lodgingIssues,
      multiDay ? '各过夜日均已落实住宿点' : '单日往返行程无需过夜住宿',
      multiDay && activeStops.every((s) => s.kind !== 'lodging'),
    ),
  ];

  return { stats, checklist };
}
