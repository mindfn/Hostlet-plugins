import assert from 'node:assert/strict';
import test from 'node:test';
import {
  convertPoint,
  convertPolyline,
  decodePolyline,
  encodePolyline,
  gcj02ToWgs84,
  haversineMeters,
  parseAmapPolyline,
  wgs84ToGcj02,
} from '../src/geo.ts';
import { buildGpx, buildItineraryMarkdown, buildKml } from '../src/exporters.ts';
import {
  analyzeTrip,
  assertValidTimezone,
  describeTimezoneShift,
  type Trip,
  type TripBundle,
  type TripDay,
  type TripLeg,
  type TripStop,
} from '../src/model.ts';
import { encodeQrMatrix, renderQrSvg } from '../src/qr.ts';

test('GCJ-02 <-> WGS-84 round-trip precision in China and passthrough overseas', () => {
  // Huashan area (Shaanxi, China)
  const wgs = { lat: 34.4882, lng: 110.0885, crs: 'wgs84' as const };
  const gcj = wgs84ToGcj02(wgs.lat, wgs.lng);
  assert.notEqual(gcj.lat, wgs.lat);
  assert.notEqual(gcj.lng, wgs.lng);
  const back = gcj02ToWgs84(gcj.lat, gcj.lng);
  assert.ok(Math.abs(back.lat - wgs.lat) < 0.00001, `lat drift too big: ${back.lat} vs ${wgs.lat}`);
  assert.ok(Math.abs(back.lng - wgs.lng) < 0.00001, `lng drift too big: ${back.lng} vs ${wgs.lng}`);

  // Tokyo (outside China): untouched
  const tokyo = convertPoint({ lat: 35.6812, lng: 139.7671, crs: 'wgs84' }, 'gcj02');
  assert.equal(tokyo.lat, 35.6812);
  assert.equal(tokyo.lng, 139.7671);

  // Haversine sanity: Shanghai -> Xi'an ~1200km
  const dist = haversineMeters(
    { lat: 31.1941, lng: 121.3193, crs: 'wgs84' },
    { lat: 34.3767, lng: 108.9389, crs: 'wgs84' },
  );
  assert.ok(dist > 1_100_000 && dist < 1_350_000, `unexpected distance ${dist}`);
});

test('polyline encode/decode, Amap polyline parse, and CRS conversion', () => {
  const pts = parseAmapPolyline('110.0885,34.4882;110.0951,34.4923;110.102,34.501');
  assert.equal(pts.length, 3);
  const enc = encodePolyline(pts);
  const dec = decodePolyline(enc);
  assert.equal(dec.length, 3);
  assert.ok(Math.abs(dec[0]![0] - 34.4882) < 0.00002);
  assert.ok(Math.abs(dec[0]![1] - 110.0885) < 0.00002);

  const wgsPts = convertPolyline(enc, 'gcj02', 'wgs84');
  assert.equal(wgsPts.length, 3);
  assert.notEqual(wgsPts[0]![0], dec[0]![0]);
});

test('pure TS QR code encoder produces valid matrix and SVG for Amap deep links', () => {
  const shortMat = encodeQrMatrix('https://uri.amap.com/navigation?to=110.08,34.48');
  assert.ok(shortMat.size >= 21);
  // Top-left finder pattern outer corner and center must be dark
  assert.equal(shortMat.modules[0]![0], true);
  assert.equal(shortMat.modules[3]![3], true);
  assert.equal(shortMat.modules[1]![1], false);

  const longUrl = 'amapuri://workInAmap/createWithToken?bizType=personalMap&token=' + 'a'.repeat(180);
  const svg = renderQrSvg(longUrl, { title: '高德个人专属地图' });
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(svg, /<title>高德个人专属地图<\/title>/);
  assert.match(svg, /<path d="M/);
});

test('IANA timezone validation, cross-timezone delta, and 8-dimension checklist + exporters', () => {
  assert.equal(assertValidTimezone('Asia/Shanghai'), 'Asia/Shanghai');
  assert.equal(assertValidTimezone('UTC'), 'UTC');
  assert.throws(() => assertValidTimezone('Invalid/Zone'), /无效的 IANA 时区/);
  assert.throws(() => assertValidTimezone('+08:00'), /无效的 IANA 时区/);
  assert.throws(() => assertValidTimezone('UTC+8'), /无效的 IANA 时区/);
  assert.throws(() => assertValidTimezone('GMT-4'), /无效的 IANA 时区/);

  const shift = describeTimezoneShift('Asia/Shanghai', 'Asia/Tokyo', new Date('2027-01-01T00:00:00Z'));
  assert.equal(shift, '跨时区 Asia/Shanghai → Asia/Tokyo（+1h）');

  // Exact DST spring-forward boundary: New York 2026-03-08 04:30 local is ALREADY EDT (UTC-4), London is UTC+0 -> +4h!
  const nyDstShift = describeTimezoneShift('America/New_York', 'Europe/London', {
    departureLocal: '2026-03-08T04:30',
    arrivalLocal: '2026-03-08T15:30',
  });
  assert.equal(nyDstShift, '跨时区 America/New_York → Europe/London（+4h）');

  const now = Date.now();
  const trip: Trip = {
    id: 'trip_1',
    topicId: 'top_1',
    title: '元旦三天 · 华山与东京跨时区测试',
    region: 'mixed',
    defaultProvider: 'amap',
    primaryMode: 'transit',
    homeTimezone: 'Asia/Shanghai',
    origin: {
      name: '上海虹桥站',
      city: '上海',
      timezone: 'Asia/Shanghai',
      coord: { lat: 31.1941, lng: 121.3193, crs: 'gcj02' },
    },
    startDate: '2027-01-01',
    endDate: '2027-01-03',
    currency: 'CNY',
    gearAndSafetyNotes: '防风冲锋衣、冰爪、头灯',
    isActive: true,
    version: 2,
    createdAt: now,
    updatedAt: now,
  };
  const days: TripDay[] = [
    {
      id: 'day_1',
      tripId: 'trip_1',
      dayIndex: 1,
      date: '2027-01-01',
      timezone: 'Asia/Shanghai',
      title: '上海出发赴华山',
      cities: ['上海', '渭南·华阴'],
      physicalLoad: 'heavy',
      environmentNotes: '冬季山顶气温低，台阶可能结冰',
      safetyNotes: '', // intentionally empty to trigger checklist warning
      updatedAt: now,
    },
  ];
  const stops: TripStop[] = [
    {
      id: 's1',
      tripId: 'trip_1',
      dayIndex: 1,
      orderIndex: 0,
      kind: 'origin',
      name: '上海虹桥站',
      city: '上海',
      timezone: 'Asia/Shanghai',
      startTime: '07:20',
      coord: { lat: 31.1941, lng: 121.3193, crs: 'gcj02' },
      alternatives: [],
      status: 'planned',
      updatedAt: now,
    },
    {
      id: 's2',
      tripId: 'trip_1',
      dayIndex: 1,
      orderIndex: 1,
      kind: 'sight',
      name: '华山游客中心',
      city: '渭南',
      timezone: 'Asia/Shanghai',
      startTime: '14:30',
      coord: { lat: 34.5132, lng: 110.0725, crs: 'gcj02' },
      elevationM: 520,
      poi: { provider: 'amap', poiId: 'B023A001' },
      bookingNote: '提前实名预约门票',
      alternatives: [{ name: '西岳庙', reason: '大风索道停运备选' }],
      status: 'planned',
      updatedAt: now,
    },
  ];
  const legs: TripLeg[] = [
    {
      id: 'l1',
      tripId: 'trip_1',
      dayIndex: 1,
      fromStopId: 's1',
      toStopId: 's2',
      mode: 'transit',
      provider: 'manual',
      departureLocalTime: '2027-01-01T07:20',
      departureTimezone: 'Asia/Shanghai',
      arrivalLocalTime: '2027-01-01T14:10',
      arrivalTimezone: 'Asia/Shanghai',
      distanceMeters: 1_280_000,
      durationSeconds: 24_600,
      transferBufferMinutes: 20, // triggers tight transfer warning
      transitDetails: { lineOrNumber: 'G1916 高铁 + 景区接驳' },
      warnings: [],
      updatedAt: now,
    },
  ];

  const { stats, checklist } = analyzeTrip(trip, days, stops, legs, 6);
  assert.equal(stats.totalDays, 1);
  assert.equal(stats.dayStats[0]!.moveHoursWarn, true);
  assert.equal(checklist.find((c) => c.id === 'transport')?.status, 'warn');
  assert.equal(checklist.find((c) => c.id === 'safety')?.status, 'warn');

  const bundle: TripBundle = { trip, days, stops, legs, stats, checklist, prepItems: [], draftMarkers: [], draftRoutes: [] };
  const kml = buildKml(bundle);
  assert.match(kml, /<kml xmlns="http:\/\/www\.opengis\.net\/kml\/2\.2">/);
  assert.match(kml, /<Folder>/);
  assert.match(kml, /华山游客中心/);

  const gpx = buildGpx(bundle);
  assert.match(gpx, /<gpx version="1\.1"/);
  assert.match(gpx, /<ele>520<\/ele>/);

  const md = buildItineraryMarkdown(bundle);
  assert.match(md, /上海虹桥站/);
  assert.match(md, /Asia\/Shanghai/);
  assert.match(md, /G1916 高铁/);
});
