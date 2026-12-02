/**
 * Geographic helpers:
 * - Pure TypeScript GCJ-02 <-> WGS-84 coordinate transformation (zero external dependencies)
 * - Haversine distance
 * - Google Encoded Polyline encode / decode
 * - Amap polyline string ("lng,lat;lng,lat") parsing
 */

export type CoordinateSystem = 'gcj02' | 'wgs84';

export interface GeoPoint {
  lat: number;
  lng: number;
  crs: CoordinateSystem;
}

const PI = Math.PI;
const A = 6378245.0;
const EE = 0.00669342162296594323;

export function outOfChina(lat: number, lng: number): boolean {
  return lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271;
}

function transformLat(x: number, y: number): number {
  let ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  ret += ((20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0) / 3.0;
  ret += ((20.0 * Math.sin(y * PI) + 40.0 * Math.sin((y / 3.0) * PI)) * 2.0) / 3.0;
  ret += ((160.0 * Math.sin((y / 12.0) * PI) + 320.0 * Math.sin((y * PI) / 30.0)) * 2.0) / 3.0;
  return ret;
}

function transformLng(x: number, y: number): number {
  let ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  ret += ((20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0) / 3.0;
  ret += ((20.0 * Math.sin(x * PI) + 40.0 * Math.sin((x / 3.0) * PI)) * 2.0) / 3.0;
  ret += ((150.0 * Math.sin((x / 12.0) * PI) + 300.0 * Math.sin((x / 30.0) * PI)) * 2.0) / 3.0;
  return ret;
}

function delta(lat: number, lng: number): { dLat: number; dLng: number } {
  let dLat = transformLat(lng - 105.0, lat - 35.0);
  let dLng = transformLng(lng - 105.0, lat - 35.0);
  const radLat = (lat / 180.0) * PI;
  let magic = Math.sin(radLat);
  magic = 1 - EE * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180.0) / (((A * (1 - EE)) / (magic * sqrtMagic)) * PI);
  dLng = (dLng * 180.0) / ((A / sqrtMagic) * Math.cos(radLat) * PI);
  return { dLat, dLng };
}

export function wgs84ToGcj02(lat: number, lng: number): GeoPoint {
  if (outOfChina(lat, lng)) return { lat, lng, crs: 'gcj02' };
  const { dLat, dLng } = delta(lat, lng);
  return { lat: roundCoord(lat + dLat), lng: roundCoord(lng + dLng), crs: 'gcj02' };
}

export function gcj02ToWgs84(lat: number, lng: number): GeoPoint {
  if (outOfChina(lat, lng)) return { lat, lng, crs: 'wgs84' };
  // Iterative inverse for sub-meter accuracy
  let wLat = lat;
  let wLng = lng;
  for (let i = 0; i < 4; i++) {
    const g = wgs84ToGcj02(wLat, wLng);
    wLat += lat - g.lat;
    wLng += lng - g.lng;
  }
  return { lat: roundCoord(wLat), lng: roundCoord(wLng), crs: 'wgs84' };
}

export function convertPoint(point: GeoPoint, target: CoordinateSystem): GeoPoint {
  if (point.crs === target) return { lat: roundCoord(point.lat), lng: roundCoord(point.lng), crs: target };
  return target === 'gcj02' ? wgs84ToGcj02(point.lat, point.lng) : gcj02ToWgs84(point.lat, point.lng);
}

export function roundCoord(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

export function haversineMeters(a: GeoPoint, b: GeoPoint): number {
  const pa = convertPoint(a, 'wgs84');
  const pb = convertPoint(b, 'wgs84');
  const R = 6371000;
  const toRad = (deg: number) => (deg * PI) / 180;
  const dLat = toRad(pb.lat - pa.lat);
  const dLng = toRad(pb.lng - pa.lng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(pa.lat)) * Math.cos(toRad(pb.lat)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s)));
}

/** Encode list of [lat, lng] pairs into Google Encoded Polyline string (precision 1e5). */
export function encodePolyline(points: readonly [number, number][]): string {
  let prevLat = 0;
  let prevLng = 0;
  let out = '';
  for (const [lat, lng] of points) {
    const iLat = Math.round(lat * 1e5);
    const iLng = Math.round(lng * 1e5);
    out += encodeSigned(iLat - prevLat) + encodeSigned(iLng - prevLng);
    prevLat = iLat;
    prevLng = iLng;
  }
  return out;
}

function encodeSigned(value: number): string {
  let v = value < 0 ? ~(value << 1) : value << 1;
  let out = '';
  while (v >= 0x20) {
    out += String.fromCharCode((0x20 | (v & 0x1f)) + 63);
    v >>= 5;
  }
  out += String.fromCharCode(v + 63);
  return out;
}

/** Decode Google Encoded Polyline string into [lat, lng] pairs. */
export function decodePolyline(encoded: string): [number, number][] {
  if (!encoded) return [];
  const points: [number, number][] = [];
  let index = 0;
  let lat = 0;
  let lng = 0;
  while (index < encoded.length) {
    let shift = 0;
    let result = 0;
    let b: number;
    do {
      if (index >= encoded.length) return points;
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    lat += (result & 1) !== 0 ? ~(result >> 1) : result >> 1;

    shift = 0;
    result = 0;
    do {
      if (index >= encoded.length) return points;
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    lng += (result & 1) !== 0 ? ~(result >> 1) : result >> 1;

    points.push([lat / 1e5, lng / 1e5]);
  }
  return points;
}

/** Parse Amap "lng,lat;lng,lat" polyline strings into [lat, lng] pairs (GCJ-02). */
export function parseAmapPolyline(raw: string): [number, number][] {
  if (!raw) return [];
  const out: [number, number][] = [];
  for (const token of raw.split(';')) {
    const [lngStr, latStr] = token.split(',');
    if (!lngStr || !latStr) continue;
    const lng = Number(lngStr);
    const lat = Number(latStr);
    if (Number.isFinite(lat) && Number.isFinite(lng)) out.push([lat, lng]);
  }
  return out;
}

/** Downsample long polylines for compact storage & smooth map rendering. */
export function simplifyPoints(points: readonly [number, number][], maxPoints = 180): [number, number][] {
  if (points.length <= maxPoints) return points.map(([a, b]) => [a, b]);
  const step = (points.length - 1) / (maxPoints - 1);
  const out: [number, number][] = [];
  for (let i = 0; i < maxPoints - 1; i++) {
    const pt = points[Math.round(i * step)];
    if (pt) out.push([pt[0], pt[1]]);
  }
  const last = points[points.length - 1];
  if (last) out.push([last[0], last[1]]);
  return out;
}

/** Convert an encoded polyline from source CRS to target CRS. */
export function convertPolyline(encoded: string, from: CoordinateSystem, to: CoordinateSystem): [number, number][] {
  const pts = decodePolyline(encoded);
  if (from === to) return pts;
  return pts.map(([lat, lng]) => {
    const c = convertPoint({ lat, lng, crs: from }, to);
    return [c.lat, c.lng];
  });
}
