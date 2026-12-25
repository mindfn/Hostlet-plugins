import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import travelPlugin from '../index.ts';
import { buildDayNavLinks } from '../src/exporters.ts';
import type { AtomicFsOps } from '../src/service.ts';
import { TravelStore } from '../src/store.ts';

function createHarness(opts: {
  config?: Record<string, unknown>;
  secrets?: Record<string, string>;
  fetchImpl?: typeof fetch;
  proxyMaxBytes?: number;
  proxyTimeoutMs?: number;
  fsOps?: AtomicFsOps;
}) {
  const dir = mkdtempSync(join(tmpdir(), 'hostlet-travel-plugin-'));
  const topic = { id: 'top_huashan', title: '元旦三天 · 华山', dir: join(dir, 'topics/top_huashan'), deletedAt: null } as any;
  const emptyTopic = { id: 'top_empty', title: '空主题', dir: join(dir, 'topics/top_empty'), deletedAt: null } as any;
  mkdirSync(topic.dir, { recursive: true });
  mkdirSync(emptyTopic.dir, { recursive: true });

  const ops = new Map<string, any>();
  const routes = new Map<string, (req: any) => unknown>();
  const skillDirs: string[] = [];
  const listeners = new Map<string, ((payload: any) => void)[]>();
  const pushed: { event: string; payload: unknown }[] = [];
  const boardSyncs: string[] = [];
  const boardScopes: string[] = [];
  let registeredPdl: any = null;
  const staticMounts: { prefix: string; dir: string }[] = [];

  const config: Record<string, unknown> = { defaultProvider: 'amap', defaultDailyMoveHoursWarn: 6, ...(opts.config ?? {}) };
  const secrets = opts.secrets ?? {};

  const home = { path: (...p: string[]) => join(dir, ...p) } as any;
  const ext = {
    id: 'travel',
    dir: process.cwd(),
    config: { get: (k: string) => config[k], all: () => config },
    secrets: { get: (k: string) => secrets[k] },
  } as any;

  const services: Record<string, any> = {
    entry: {
      group: () => () => {},
      op: (d: any) => { ops.set(d.name, d); return () => {}; },
      route: (m: string, p: string, h: any) => { routes.set(`${m} ${p}`, h); return () => {}; },
      files: (prefix: string, dirPath: string) => { staticMounts.push({ prefix, dir: dirPath }); return () => {}; },
    },
    topics: {
      get: (id: string) => (id === topic.id ? topic : id === emptyTopic.id ? emptyTopic : undefined),
    },
    push: {
      send: (event: string, payload: unknown) => { pushed.push({ event, payload }); },
      // A pushed view as the host keeps it: read through its list, and every sync noted.
      scoped: (name: string, spec: { list: (scope: string) => unknown[] | Promise<unknown[]> }) => ({
        name, list: spec.list, read: async (scope: string) => { boardScopes.push(scope); return spec.list(scope); }, sync: () => { boardSyncs.push(name); },
        replace: async () => {}, upsert: () => {}, remove: () => {},
      }),
    },
    console: { register: (_name: string, fragment: any) => { registeredPdl = fragment; return () => {}; } },
    skills: { registerDir: (dir: string) => { skillDirs.push(dir); return () => {}; } },
  };

  const ctx = {
    name: 'travel',
    get: (n: string) => services[n],
    when: (n: string, use: (service: unknown) => unknown) => use(services[n]),
    effect: () => {},
    on: (name: string, fn: (payload: any) => void) => {
      const list = listeners.get(name) ?? [];
      list.push(fn);
      listeners.set(name, list);
      return () => {
        const cur = listeners.get(name);
        if (cur) listeners.set(name, cur.filter((f) => f !== fn));
      };
    },
    runtime: { has: (n: string) => n in services },
  } as any;

  const plugin = travelPlugin(home, ext, {
    fetchImpl: opts.fetchImpl,
    amapMinIntervalMs: 0,
    proxyMaxBytes: opts.proxyMaxBytes,
    proxyTimeoutMs: opts.proxyTimeoutMs,
    fsOps: opts.fsOps,
  });
  (plugin.start as any)(ctx);

  return {
    dir,
    topic,
    emptyTopic,
    ops,
    routes,
    skillDirs,
    pushed,
    boardSyncs,
    boardScopes,
    emitEvent: (name: string, payload: any) => {
      for (const fn of listeners.get(name) ?? []) fn(payload);
    },
    registeredPdl,
    mountedStatic: staticMounts[0] ?? null,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test('end-to-end trip lifecycle: Huashan New Year itinerary, phone sync files, Google key isolation & hardened amap proxy', async () => {
  const proxyUrls: string[] = [];
  const fakeFetch = (async (input: string | URL | Request, _init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('/v4/map/styles')) {
      proxyUrls.push(url);
      return new Response(JSON.stringify({ status: '1', styles: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    }
    if (url.includes('/v3/config/district')) {
      if (url.includes('trigger=redirect')) {
        return new Response('', { status: 302, headers: { location: 'https://evil.example/' } });
      }
      if (url.includes('trigger=html')) {
        return new Response('<script>alert(1)</script>', { status: 200, headers: { 'content-type': 'text/html' } });
      }
      if (url.includes('trigger=huge')) {
        return new Response('x'.repeat(2048), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      proxyUrls.push(url);
      return new Response(JSON.stringify({ status: '1', districts: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    }
    if (url.includes('/v5/direction/driving')) {
      return Response.json({
        status: '1',
        route: {
          paths: [
            {
              distance: '9200',
              cost: { duration: '960', tolls: '0' },
              steps: [{ road_name: '华岳大道', polyline: '110.056,34.568;110.0725,34.5132' }],
            },
          ],
        },
      });
    }
    if (url.includes('mcp.amap.com/mcp')) {
      return Response.json({
        jsonrpc: '2.0',
        id: 1,
        result: {
          content: [{ type: 'text', text: '{"uri":"amapuri://workInAmap/createWithToken?token=huashan2027"}' }],
        },
      });
    }
    if (url.includes('api.open-meteo.com')) {
      return Response.json({
        timezone: 'Asia/Shanghai',
        elevation: 540,
        daily: {
          time: ['2027-01-01'],
          weather_code: [1],
          temperature_2m_min: [-4],
          temperature_2m_max: [6],
          precipitation_probability_max: [15],
          wind_speed_10m_max: [18],
        },
      });
    }
    return new Response('unexpected ' + url, { status: 404 });
  }) as typeof fetch;

  const h = createHarness({
    config: { amapJsKey: 'js-pub-key', googleMapsJsKey: 'google-browser-key' },
    secrets: { amapKey: 'web-key', amapJsSecret: 'top-secret-jscode', googleMapsKey: 'google-server-secret' },
    fetchImpl: fakeFetch,
    proxyMaxBytes: 512,
  });

  try {
    // 1. Verify bundled skill and PDL registration
    const [skillDir] = h.skillDirs;
    assert.ok(skillDir && existsSync(join(skillDir, 'travel', 'SKILL.md')));
    assert.equal(h.registeredPdl?.topicViews?.[0]?.id, 'travel.plan');
    assert.equal(h.mountedStatic?.prefix, '/travel-ui/');
    assert.ok(existsSync(join(h.mountedStatic!.dir, 'map.html')));

    // 2. Empty topic board MUST NOT leak any API keys (neither server secret nor browser keys)
    const emptyBoard = await h.routes.get('GET /api/plugins/travel/board')!({
      query: new URLSearchParams({ topicId: h.emptyTopic.id }),
    }) as any;
    assert.equal(emptyBoard.hasTrip, false);
    assert.equal(emptyBoard.mapConfig.googleMapsKey, undefined);
    assert.equal(emptyBoard.mapConfig.googleMapsJsKey, undefined);
    assert.equal(emptyBoard.mapConfig.amapJsKey, undefined);
    assert.equal(emptyBoard.mapConfig.hasGoogleKey, true);
    assert.equal(emptyBoard.mapConfig.hasGoogleJsKey, true);

    const caller = { topicId: h.topic.id, member: { id: 'mem_pollux' } };

    // 3. Upsert trip with explicit origin & timezone
    const created = await h.ops.get('travel.trip_upsert').run(
      {
        title: '元旦三天 · 华山',
        region: 'cn',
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
        gearAndSafetyNotes: '冬季冰爪、防风手套、充电宝',
      },
      caller,
    );
    assert.equal(created.trip.title, '元旦三天 · 华山');
    assert.equal(created.stops.length, 1, 'canonical origin anchor stop should be materialized');

    await h.ops.get('travel.day_upsert').run(
      {
        dayIndex: 1,
        date: '2027-01-01',
        timezone: 'Asia/Shanghai',
        title: '上海高铁赴华山北，进山热身',
        cities: ['上海', '渭南·华阴'],
        physicalLoad: 'moderate',
        environmentNotes: '华山北站距游客中心约 9km',
        safetyNotes: '傍晚前完成索道上山或入住山脚，避免夜间盲走',
      },
      caller,
    );

    const sOrigin = created.stops[0]!;
    const sStation = (
      await h.ops.get('travel.stop_upsert').run(
        {
          dayIndex: 1,
          kind: 'transit_hub',
          name: '华山北站',
          city: '渭南',
          startTime: '13:55',
          coord: { lat: 34.568, lng: 110.056, crs: 'gcj02' },
          poi: { provider: 'amap', poiId: 'B023A_STATION' },
        },
        caller,
      )
    ).stop;

    const sCenter = (
      await h.ops.get('travel.stop_upsert').run(
        {
          dayIndex: 1,
          kind: 'sight',
          name: '华山游客中心',
          city: '渭南',
          startTime: '14:25',
          coord: { lat: 34.5132, lng: 110.0725, crs: 'gcj02' },
          poi: { provider: 'amap', poiId: 'B023A_CENTER' },
          bookingNote: '提前 3 天小程序约门票',
        },
        caller,
      )
    ).stop;

    await h.ops.get('travel.leg_upsert').run(
      {
        dayIndex: 1,
        fromStopId: sOrigin.id,
        toStopId: sStation.id,
        mode: 'transit',
        departureLocalTime: '2027-01-01T07:20',
        departureTimezone: 'Asia/Shanghai',
        arrivalLocalTime: '2027-01-01T13:55',
        arrivalTimezone: 'Asia/Shanghai',
        distanceMeters: 1_260_000,
        durationSeconds: 23_700,
        transferBufferMinutes: 25,
        transitDetails: { lineOrNumber: 'G1916 高铁' },
        manualOverride: true,
      },
      caller,
    );

    const rec = await h.ops.get('travel.recompute_routes').run({ dayIndex: 1, refreshWeather: true }, caller);
    assert.equal(rec.recomputedLegs, 2, 'station->center + center->round-trip return leg should be computed');
    assert.equal(rec.updatedWeatherDays, 1);
    assert.equal(rec.bundle.legs.length, 3);

    const synced = await h.ops.get('travel.sync_phone').run({}, caller);
    assert.equal(synced.sync.amapPersonalMapUrl, 'amapuri://workInAmap/createWithToken?token=huashan2027');
    assert.equal(synced.sync.kmlFile, `artifacts/plans/${synced.bundle.trip.id}/route.kml`);
    assert.ok(existsSync(join(h.topic.dir, synced.sync.itineraryFile)));
    assert.ok(existsSync(join(h.topic.dir, synced.sync.kmlFile)));
    assert.ok(existsSync(join(h.topic.dir, synced.sync.gpxFile)));
    assert.ok(existsSync(join(h.topic.dir, synced.sync.amapQrFile)));

    const md = readFileSync(join(h.topic.dir, synced.sync.itineraryFile), 'utf8');
    assert.match(md, /amapuri:\/\/workInAmap\/createWithToken\?token=huashan2027/);

    // 4. Board endpoint exposes ONLY browser JS keys, NEVER server secret googleMapsKey or amapJsSecret
    const board = await h.routes.get('GET /api/plugins/travel/board')!({
      query: new URLSearchParams({ topicId: h.topic.id }),
    }) as any;
    assert.equal(board.hasTrip, true);
    assert.equal(board.mapConfig.amapJsKey, 'js-pub-key');
    assert.equal(board.mapConfig.googleMapsJsKey, 'google-browser-key');
    assert.equal('googleMapsKey' in board.mapConfig, false);
    assert.equal('amapJsSecret' in board.mapConfig, false);

    // 5. Hardened Amap security proxy checks
    const proxy3 = h.routes.get('GET /api/plugins/travel/amap-proxy/_AMapService/:p1/:p2/:p3')!;
    const sameOriginReq = { headers: { host: '127.0.0.1:4170', 'sec-fetch-site': 'same-origin' } };

    // 5a. Reject cross-origin / missing origin context
    await assert.rejects(
      async () =>
        proxy3({
          params: { p1: 'v3', p2: 'config', p3: 'district' },
          query: new URLSearchParams({ key: 'js-pub-key' }),
          raw: { headers: { host: '127.0.0.1:4170', 'sec-fetch-site': 'cross-site' } },
          res: { writeHead: () => {}, end: () => {} },
        }),
      /同源/,
    );

    // 5b. Reject non-allowlisted Amap endpoint
    await assert.rejects(
      async () =>
        proxy3({
          params: { p1: 'v3', p2: 'assistant', p3: 'coordinate' },
          query: new URLSearchParams({ key: 'js-pub-key' }),
          raw: sameOriginReq,
          res: { writeHead: () => {}, end: () => {} },
        }),
      /白名单/,
    );

    // 5c. Reject mismatched caller key
    await assert.rejects(
      async () =>
        proxy3({
          params: { p1: 'v3', p2: 'config', p3: 'district' },
          query: new URLSearchParams({ key: 'attacker-key' }),
          raw: sameOriginReq,
          res: { writeHead: () => {}, end: () => {} },
        }),
      /key 与当前配置/,
    );

    // 5d. Reject XSS callback parameter
    await assert.rejects(
      async () =>
        proxy3({
          params: { p1: 'v3', p2: 'config', p3: 'district' },
          query: new URLSearchParams({ key: 'js-pub-key', callback: 'alert(1);//' }),
          raw: sameOriginReq,
          res: { writeHead: () => {}, end: () => {} },
        }),
      /callback/,
    );

    // 5e. Reject 302 redirect and text/html upstream response
    await assert.rejects(
      async () =>
        proxy3({
          params: { p1: 'v3', p2: 'config', p3: 'district' },
          query: new URLSearchParams({ key: 'js-pub-key', trigger: 'redirect' }),
          raw: sameOriginReq,
          res: { writeHead: () => {}, end: () => {} },
        }),
      /重定向/,
    );
    await assert.rejects(
      async () =>
        proxy3({
          params: { p1: 'v3', p2: 'config', p3: 'district' },
          query: new URLSearchParams({ key: 'js-pub-key', trigger: 'html' }),
          raw: sameOriginReq,
          res: { writeHead: () => {}, end: () => {} },
        }),
      /不安全的上游响应类型/,
    );

    // 5f. Valid same-origin allowlisted call succeeds with hardened headers & server-side jscode
    let proxiedStatus = 0;
    let proxiedHeaders: Record<string, string> = {};
    let proxiedBody = '';
    await proxy3({
      params: { p1: 'v3', p2: 'config', p3: 'district' },
      query: new URLSearchParams({ key: 'js-pub-key', keywords: '渭南', jscode: 'spoofed' }),
      raw: sameOriginReq,
      res: {
        writeHead: (status: number, hdrs: Record<string, string>) => {
          proxiedStatus = status;
          proxiedHeaders = hdrs;
        },
        end: (buf: Buffer) => { proxiedBody = buf.toString('utf8'); },
      },
    });
    assert.equal(proxiedStatus, 200);
    assert.equal(proxiedHeaders['x-content-type-options'], 'nosniff');
    assert.match(proxiedHeaders['content-security-policy'] ?? '', /default-src 'none'/);
    assert.match(proxiedBody, /"status":"1"/);
    assert.match(proxyUrls[0] ?? '', /jscode=top-secret-jscode/);
    assert.ok(!(proxyUrls[0] ?? '').includes('spoofed'));

    // 5g. v4/map/styles routes to webapi.amap.com (NOT restapi.amap.com)
    await proxy3({
      params: { p1: 'v4', p2: 'map', p3: 'styles' },
      query: new URLSearchParams({ key: 'js-pub-key' }),
      raw: sameOriginReq,
      res: { writeHead: () => {}, end: () => {} },
    });
    assert.ok(proxyUrls[1]?.startsWith('https://webapi.amap.com/v4/map/styles?'), `expected webapi.amap.com, got ${proxyUrls[1]}`);

    // 5h. Oversized response rejected with 502
    await assert.rejects(
      async () =>
        proxy3({
          params: { p1: 'v3', p2: 'config', p3: 'district' },
          query: new URLSearchParams({ key: 'js-pub-key', trigger: 'huge' }),
          raw: sameOriginReq,
          res: { writeHead: () => {}, end: () => {} },
        }),
      /超过上限/,
    );
  } finally {
    h.cleanup();
  }

  // 5i. Incomplete credentials (secret set without amapJsKey) disables proxy completely
  const hIncomplete = createHarness({
    config: {},
    secrets: { amapJsSecret: 'orphan-secret' },
    fetchImpl: fakeFetch,
  });
  try {
    const emptyB = await hIncomplete.routes.get('GET /api/plugins/travel/board')!({
      query: new URLSearchParams({ topicId: hIncomplete.emptyTopic.id }),
    }) as any;
    assert.equal(emptyB.mapConfig.hasAmapProxy, false);
    await assert.rejects(
      async () =>
        hIncomplete.routes.get('GET /api/plugins/travel/amap-proxy/_AMapService/:p1/:p2/:p3')!({
          params: { p1: 'v3', p2: 'config', p3: 'district' },
          query: new URLSearchParams({ key: 'any' }),
          raw: { headers: { host: '127.0.0.1:4170', 'sec-fetch-site': 'same-origin' } },
          res: { writeHead: () => {}, end: () => {} },
        }),
      /同时配置/,
    );
  } finally {
    hIncomplete.cleanup();
  }
});

test('origin & returnPoint anchor routing, FK integrity, cross-day move/reorder, mode preservation, exact weather date, DST & multi-mode nav links', async () => {
  const fakeFetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('api.open-meteo.com')) {
      // Only returns 2026-12-02 (far away from 2027-04-01!)
      return Response.json({
        timezone: 'Asia/Shanghai',
        elevation: 400,
        daily: {
          time: ['2026-12-02'],
          weather_code: [0],
          temperature_2m_min: [5],
          temperature_2m_max: [14],
          precipitation_probability_max: [5],
          wind_speed_10m_max: [10],
        },
      });
    }
    return new Response('unexpected ' + url, { status: 404 });
  }) as typeof fetch;

  const h = createHarness({ fetchImpl: fakeFetch });
  const caller = { topicId: h.topic.id, member: { id: 'mem_pollux' } };

  try {
    // 1. Create trip with BOTH origin & separate returnPoint (both with coords), no manual anchor stops
    await h.ops.get('travel.trip_upsert').run(
      {
        title: '双端点与一致性回归测试',
        region: 'cn',
        primaryMode: 'drive',
        homeTimezone: 'Asia/Shanghai',
        origin: {
          name: '西安北站',
          city: '西安',
          timezone: 'Asia/Shanghai',
          coord: { lat: 34.3767, lng: 108.9389, crs: 'gcj02' },
        },
        returnPoint: {
          name: '西安咸阳机场',
          city: '咸阳',
          timezone: 'Asia/Shanghai',
          coord: { lat: 34.4471, lng: 108.7516, crs: 'gcj02' },
        },
        startDate: '2027-04-01',
        endDate: '2027-04-02',
      },
      caller,
    );

    await h.ops.get('travel.day_upsert').run({ dayIndex: 1, date: '2027-04-01', title: 'Day 1', timezone: 'Asia/Shanghai' }, caller);
    await h.ops.get('travel.day_upsert').run({ dayIndex: 2, date: '2027-04-02', title: 'Day 2', timezone: 'Asia/Shanghai' }, caller);

    const sightA = (
      await h.ops.get('travel.stop_upsert').run(
        { dayIndex: 1, kind: 'sight', name: '华山游客中心', startTime: '10:00', coord: { lat: 34.5132, lng: 110.0725, crs: 'gcj02' } },
        caller,
      )
    ).stop;
    const sightB = (
      await h.ops.get('travel.stop_upsert').run(
        { dayIndex: 2, kind: 'sight', name: '兵马俑', startTime: '09:30', coord: { lat: 34.3841, lng: 109.2785, crs: 'gcj02' } },
        caller,
      )
    ).stop;

    // 2. Recompute routes + weather: must compute origin->sightA, sightA->sightB (inter-day), sightB->returnPoint!
    // AND must NOT write 2026-12-02 weather into 2027-04-01!
    const rec = await h.ops.get('travel.recompute_routes').run({ refreshWeather: true }, caller);
    assert.equal(rec.bundle.legs.length, 3, 'origin->A, A->B, B->returnPoint must all be computed');
    assert.ok(rec.bundle.stats.totalDistanceMeters > 150_000);
    assert.equal(rec.updatedWeatherDays, 0, 'out-of-range forecast date must NOT be written as valid weather');
    assert.ok(rec.weatherWarnings.length >= 1);
    assert.equal(rec.bundle.days[0]!.weather?.unavailable, true);
    assert.equal(rec.bundle.checklist.find((c: any) => c.id === 'weather')?.status, 'warn');

    // Verify mapData includes both origin and returnPoint
    const board = await h.routes.get('GET /api/plugins/travel/board')!({ query: new URLSearchParams({ topicId: h.topic.id }) }) as any;
    assert.equal(board.mapData.origin.name, '西安北站');
    assert.equal(board.mapData.returnPoint.name, '西安咸阳机场');
    assert.ok(board.mapData.stops.some((s: any) => s.kind === 'return' && s.name === '西安咸阳机场'));

    // 3. Reject invalid/deleted stop IDs & dangerous URL protocol on leg_upsert
    await assert.rejects(
      async () =>
        h.ops.get('travel.leg_upsert').run(
          { dayIndex: 1, fromStopId: 'stop_nonexistent', toStopId: sightA.id, mode: 'drive' },
          caller,
        ),
      /起点不存在/,
    );
    await assert.rejects(
      async () =>
        h.ops.get('travel.leg_upsert').run(
          { dayIndex: 1, fromStopId: sightA.id, toStopId: sightB.id, mode: 'drive', navUrl: 'javascript:alert(1)' },
          caller,
        ),
      /不允许的链接协议/,
    );

    // 4. Preserve non-manual leg mode & avoidHighways across recompute_routes
    const originStop = rec.bundle.stops.find((s: any) => s.kind === 'origin');
    await h.ops.get('travel.leg_upsert').run(
      {
        dayIndex: 1,
        fromStopId: originStop.id,
        toStopId: sightA.id,
        mode: 'motorcycle',
        avoidHighways: true,
        manualOverride: false,
      },
      caller,
    );
    const rec2 = await h.ops.get('travel.recompute_routes').run({ dayIndex: 1, refreshWeather: false }, caller);
    const preservedLeg = rec2.bundle.legs.find((l: any) => l.fromStopId === originStop.id && l.toStopId === sightA.id);
    assert.equal(preservedLeg?.mode, 'motorcycle', 'auto-recompute must preserve leg mode');
    assert.equal(preservedLeg?.avoidHighways, true, 'auto-recompute must preserve avoidHighways');

    // 5. Moving stop from Day 1 -> Day 2 cleans up old Day 1 leg!
    const sightA2 = (
      await h.ops.get('travel.stop_upsert').run(
        {
          id: sightA.id,
          dayIndex: 2,
          kind: 'sight',
          name: '华山游客中心',
          startTime: '11:00',
          recomputeAdjacent: true,
        },
        caller,
      )
    ).bundle;
    assert.equal(
      sightA2.legs.some((l: any) => l.dayIndex === 1 && l.toStopId === sightA.id),
      false,
      'stale Day 1 leg targeting stop moved to Day 2 must be removed',
    );

    // 6. Transactional stop_reorder: invalid second item rolls back first item too
    const beforeDay = sightA2.stops.find((s: any) => s.id === sightB.id).dayIndex;
    await assert.rejects(
      async () =>
        h.ops.get('travel.stop_reorder').run(
          {
            items: [
              { stopId: sightB.id, dayIndex: 1, orderIndex: 1 },
              { stopId: 'stop_does_not_exist', dayIndex: 2, orderIndex: 0 },
            ],
          },
          caller,
        ),
      /不存在/,
    );
    const afterFailedReorder = await h.ops.get('travel.trip_get').run({}, caller);
    assert.equal(
      afterFailedReorder.stops.find((s: any) => s.id === sightB.id).dayIndex,
      beforeDay,
      'failed reorder transaction must roll back earlier updates',
    );

    // 7. DST-aware cross-timezone shift on actual leg date (winter PST -16h vs summer PDT -15h)
    const usStop = (
      await h.ops.get('travel.stop_upsert').run(
        { dayIndex: 2, kind: 'transit_hub', name: 'LAX', timezone: 'America/Los_Angeles', startTime: '08:00' },
        caller,
      )
    ).stop;
    const winterBundle = await h.ops.get('travel.leg_upsert').run(
      {
        dayIndex: 2,
        fromStopId: originStop.id,
        toStopId: usStop.id,
        mode: 'flight',
        departureLocalTime: '2027-01-15T10:00',
        arrivalLocalTime: '2027-01-15T06:00',
      },
      caller,
    );
    const winterLeg = winterBundle.legs.find((l: any) => l.fromStopId === originStop.id && l.toStopId === usStop.id);
    assert.equal(winterLeg.departureTimezone, 'Asia/Shanghai', 'must inherit endpoint timezone when omitted');
    assert.equal(winterLeg.arrivalTimezone, 'America/Los_Angeles');
    assert.ok(winterLeg.warnings.some((w: string) => w.includes('-16h')), `expected winter PST -16h, got ${winterLeg.warnings}`);

    const summerBundle = await h.ops.get('travel.leg_upsert').run(
      {
        id: winterLeg.id,
        dayIndex: 2,
        fromStopId: originStop.id,
        toStopId: usStop.id,
        mode: 'flight',
        departureLocalTime: '2027-07-15T10:00',
        arrivalLocalTime: '2027-07-15T07:00',
        warnings: [],
      },
      caller,
    );
    const summerLeg = summerBundle.legs.find((l: any) => l.id === winterLeg.id);
    assert.ok(summerLeg.warnings.some((w: string) => w.includes('-15h')), `expected summer PDT -15h, got ${summerLeg.warnings}`);
  } finally {
    h.cleanup();
  }
});

test('multi-mode & multi-stop chained navigation links cover every stop, respect two-wheeler/avoid=highways & mobile 3-waypoint cap', async () => {
  const h = createHarness({});
  const caller = { topicId: h.topic.id, member: { id: 'mem_pollux' } };
  try {
    await h.ops.get('travel.trip_upsert').run(
      {
        title: '混合交通多站链路测试',
        region: 'cn',
        primaryMode: 'transit',
        homeTimezone: 'Asia/Shanghai',
        origin: { name: '起点站', city: '渭南', timezone: 'Asia/Shanghai', coord: { lat: 34.50, lng: 110.00, crs: 'gcj02' } },
      },
      caller,
    );
    const tripBundle = await h.ops.get('travel.trip_get').run({}, caller);
    const s1 = tripBundle.stops[0];
    const s2 = (await h.ops.get('travel.stop_upsert').run({ dayIndex: 1, kind: 'waypoint', name: '途经A', coord: { lat: 34.51, lng: 110.02, crs: 'gcj02' } }, caller)).stop;
    const s3 = (await h.ops.get('travel.stop_upsert').run({ dayIndex: 1, kind: 'sight', name: '景点B', coord: { lat: 34.52, lng: 110.04, crs: 'gcj02' } }, caller)).stop;
    const s4 = (await h.ops.get('travel.stop_upsert').run({ dayIndex: 1, kind: 'waypoint', name: '途经C', coord: { lat: 34.525, lng: 110.05, crs: 'gcj02' } }, caller)).stop;
    const s5 = (await h.ops.get('travel.stop_upsert').run({ dayIndex: 1, kind: 'food', name: '饭店D', coord: { lat: 34.53, lng: 110.06, crs: 'gcj02' } }, caller)).stop;
    const s6 = (await h.ops.get('travel.stop_upsert').run({ dayIndex: 1, kind: 'lodging', name: '客栈E', coord: { lat: 34.535, lng: 110.065, crs: 'gcj02' } }, caller)).stop;
    const s7 = (await h.ops.get('travel.stop_upsert').run({ dayIndex: 1, kind: 'return', name: '返程终点', coord: { lat: 34.54, lng: 110.07, crs: 'gcj02' } }, caller)).stop;

    // 5 consecutive motorcycle (avoidHighways=true) legs -> 6 stops (exceeds mobile 3-waypoint cap, so Google must split into 2 links!)
    await h.ops.get('travel.leg_upsert').run({ dayIndex: 1, fromStopId: s1.id, toStopId: s2.id, mode: 'motorcycle', avoidHighways: true }, caller);
    await h.ops.get('travel.leg_upsert').run({ dayIndex: 1, fromStopId: s2.id, toStopId: s3.id, mode: 'motorcycle', avoidHighways: true }, caller);
    await h.ops.get('travel.leg_upsert').run({ dayIndex: 1, fromStopId: s3.id, toStopId: s4.id, mode: 'motorcycle', avoidHighways: true }, caller);
    await h.ops.get('travel.leg_upsert').run({ dayIndex: 1, fromStopId: s4.id, toStopId: s5.id, mode: 'motorcycle', avoidHighways: true }, caller);
    await h.ops.get('travel.leg_upsert').run({ dayIndex: 1, fromStopId: s5.id, toStopId: s6.id, mode: 'motorcycle', avoidHighways: false }, caller);
    await h.ops.get('travel.leg_upsert').run({ dayIndex: 1, fromStopId: s6.id, toStopId: s7.id, mode: 'walk' }, caller);

    const finalBundle = await h.ops.get('travel.trip_get').run({}, caller);
    const { googleDayUrls, amapDayUrls } = buildDayNavLinks(finalBundle);

    // Google:
    // Link 1: s1->s2->s3->s4->s5 (two-wheeler, avoid=highways, 3 waypoints = mobile max!)
    // Link 2: s5->s6 (two-wheeler, NO avoid=highways because avoidHighways changed!)
    // Link 3: s6->s7 (walking)
    assert.equal(googleDayUrls.length, 3);
    assert.match(googleDayUrls[0]!.url, /travelmode=two-wheeler/);
    assert.match(googleDayUrls[0]!.url, /avoid=highways/);
    const wpCount0 = new URL(googleDayUrls[0]!.url).searchParams.get('waypoints')?.split('|').length ?? 0;
    assert.equal(wpCount0, 3, 'Google mobile link must cap at 3 waypoints');
    assert.match(googleDayUrls[1]!.url, /travelmode=two-wheeler/);
    assert.ok(!googleDayUrls[1]!.url.includes('avoid=highways'), 'avoidHighways=false run must be split cleanly');
    assert.match(googleDayUrls[2]!.url, /travelmode=walking/);

    // Also verify 7-stop single-mode run splits into 2 mobile-safe links (max 3 waypoints each)
    await h.ops.get('travel.leg_upsert').run({ dayIndex: 1, fromStopId: s5.id, toStopId: s6.id, mode: 'motorcycle', avoidHighways: true }, caller);
    const bundle6 = await h.ops.get('travel.trip_get').run({}, caller);
    const { googleDayUrls: gSplit } = buildDayNavLinks(bundle6);
    assert.equal(gSplit.length, 3, '6-stop moto run splits into 5-stop (3 wp) + 2-stop (0 wp), plus 1 walk link');
    for (const g of gSplit) {
      const wps = new URL(g.url).searchParams.get('waypoints');
      const count = wps ? wps.split('|').length : 0;
      assert.ok(count <= 3, `waypoint count ${count} exceeds mobile limit 3`);
    }

    // Amap: s1->via s2->s3 (car, policy=3) + s3->via s4->s5 (car, policy=3) + s5->s6 (car, policy=0) + s6->s7 (walk)
    assert.equal(amapDayUrls.length, 4);
    assert.match(amapDayUrls[0]!.url, /mode=car/);
    assert.match(amapDayUrls[0]!.url, /policy=3/);
    assert.match(amapDayUrls[0]!.url, /via=/);
    assert.match(amapDayUrls[2]!.url, /policy=0/);
    assert.match(amapDayUrls[3]!.url, /mode=walk/);
    assert.ok(!amapDayUrls[3]!.url.includes('via='));
  } finally {
    h.cleanup();
  }
});

test('round-trip returnPoint:null, cross-day reorder refreshes Day 2 opening leg, day reschedule invalidates weather, NY->London DST exact +4h', async () => {
  const h = createHarness({});
  const caller = { topicId: h.topic.id, member: { id: 'mem_pollux' } };
  try {
    // 1. Create 2-day trip with separate returnPoint first, then clear returnPoint: null to restore round-trip to origin
    await h.ops.get('travel.trip_upsert').run(
      {
        title: '同点返程与跨日重排测试',
        region: 'cn',
        primaryMode: 'drive',
        homeTimezone: 'Asia/Shanghai',
        origin: { name: '西安北站', city: '西安', timezone: 'Asia/Shanghai', coord: { lat: 34.3767, lng: 108.9389, crs: 'gcj02' } },
        returnPoint: { name: '咸阳机场', city: '咸阳', timezone: 'Asia/Shanghai', coord: { lat: 34.4471, lng: 108.7516, crs: 'gcj02' } },
        startDate: '2026-12-02',
        endDate: '2026-12-03',
      },
      caller,
    );
    await h.ops.get('travel.day_upsert').run(
      {
        dayIndex: 1,
        date: '2026-12-02',
        title: 'Day 1',
        timezone: 'Asia/Shanghai',
        weather: { source: 'open-meteo', summary: '晴 8°C', tempMinC: 2, tempMaxC: 10, fetchedAt: Date.now() },
      },
      caller,
    );
    await h.ops.get('travel.day_upsert').run({ dayIndex: 2, date: '2026-12-03', title: 'Day 2', timezone: 'Asia/Shanghai' }, caller);

    const d1A = (await h.ops.get('travel.stop_upsert').run({ dayIndex: 1, kind: 'sight', name: '华山', coord: { lat: 34.5132, lng: 110.0725, crs: 'gcj02' } }, caller)).stop;
    const d1B = (await h.ops.get('travel.stop_upsert').run({ dayIndex: 1, kind: 'lodging', name: '渭南民宿', coord: { lat: 34.50, lng: 109.50, crs: 'gcj02' } }, caller)).stop;
    const d2A = (await h.ops.get('travel.stop_upsert').run({ dayIndex: 2, kind: 'sight', name: '兵马俑', coord: { lat: 34.3841, lng: 109.2785, crs: 'gcj02' } }, caller)).stop;

    await h.ops.get('travel.recompute_routes').run({ refreshWeather: false }, caller);

    // 2. Swap Day 1's last two stops (d1A <-> d1B) and recompute: Day 2's opening leg MUST update from d1B->d2A to d1A->d2A!
    const afterSwap = await h.ops.get('travel.stop_reorder').run(
      {
        items: [
          { stopId: d1B.id, dayIndex: 1, orderIndex: 1 },
          { stopId: d1A.id, dayIndex: 1, orderIndex: 2 },
        ],
        recompute: true,
      },
      caller,
    );
    const day2Opening = afterSwap.legs.find((l: any) => l.dayIndex === 2 && l.toStopId === d2A.id);
    assert.equal(day2Opening?.fromStopId, d1A.id, 'Day 2 opening leg must update to Day 1 new last stop after reorder');

    // 3. Clear returnPoint: null -> round-trip back to origin (西安北站) enters routing, stats & mapData!
    await h.ops.get('travel.trip_upsert').run(
      {
        title: '同点返程与跨日重排测试',
        origin: { name: '西安北站', city: '西安', timezone: 'Asia/Shanghai', coord: { lat: 34.3767, lng: 108.9389, crs: 'gcj02' } },
        returnPoint: null,
      },
      caller,
    );
    const afterRoundTrip = (await h.ops.get('travel.recompute_routes').run({ refreshWeather: false }, caller)).bundle;
    const returnStop = afterRoundTrip.stops.find((s: any) => s.kind === 'return');
    assert.equal(returnStop?.name, '西安北站', 'returnPoint: null must materialize round-trip return anchor at origin');
    const returnLeg = afterRoundTrip.legs.find((l: any) => l.fromStopId === d2A.id && l.toStopId === returnStop.id);
    assert.ok(returnLeg && returnLeg.distanceMeters > 20_000, 'round-trip return leg must be computed');
    const board = await h.routes.get('GET /api/plugins/travel/board')!({ query: new URLSearchParams({ topicId: h.topic.id }) }) as any;
    assert.equal(board.mapData.returnPoint.name, '西安北站');

    // 4. Rescheduling Day 1 from 2026-12-02 to 2027-04-01 invalidates stale weather snapshot!
    const rescheduled = await h.ops.get('travel.day_upsert').run(
      { dayIndex: 1, date: '2027-04-01', title: 'Day 1 (改期)' },
      caller,
    );
    assert.equal(rescheduled.days[0].weather, undefined, 'rescheduled day must invalidate old weather snapshot');

    // 5. NY (2026-03-08 04:30 local EDT = UTC-4) -> London (UTC+0) leg reports +4h (NOT +5h)!
    const ny = (await h.ops.get('travel.stop_upsert').run({ dayIndex: 2, kind: 'transit_hub', name: 'JFK', timezone: 'America/New_York' }, caller)).stop;
    const lhr = (await h.ops.get('travel.stop_upsert').run({ dayIndex: 2, kind: 'transit_hub', name: 'LHR', timezone: 'Europe/London' }, caller)).stop;
    const nyLonBundle = await h.ops.get('travel.leg_upsert').run(
      {
        dayIndex: 2,
        fromStopId: ny.id,
        toStopId: lhr.id,
        mode: 'flight',
        departureLocalTime: '2026-03-08T04:30',
        departureTimezone: 'America/New_York',
        arrivalLocalTime: '2026-03-08T15:30',
        arrivalTimezone: 'Europe/London',
      },
      caller,
    );
    const nyLonLeg = nyLonBundle.legs.find((l: any) => l.fromStopId === ny.id && l.toStopId === lhr.id);
    assert.ok(nyLonLeg.warnings.some((w: string) => w.includes('+4h')), `expected +4h EDT->GMT shift, got ${nyLonLeg.warnings}`);
    const d2Stat = nyLonBundle.stats.dayStats.find((s: any) => s.dayIndex === 2);
    assert.ok(d2Stat.timezoneChanges.some((s: string) => s.includes('+4h')), `expected +4h in dayStats, got ${d2Stat.timezoneChanges}`);
  } finally {
    h.cleanup();
  }
});

test('changing returnPoint or origin only invalidates affected leg metrics and preserves unrelated same-day legs and mode/avoidHighways', async () => {
  const h = createHarness({});
  const caller = { topicId: h.topic.id, member: { id: 'mem_pollux' } };
  try {
    const narita = {
      name: '成田机场',
      city: '千叶',
      timezone: 'Asia/Tokyo',
      coord: { lat: 35.772, lng: 140.3929, crs: 'wgs84' as const },
    };
    const haneda = {
      name: '羽田机场',
      city: '东京',
      timezone: 'Asia/Tokyo',
      coord: { lat: 35.5494, lng: 139.7798, crs: 'wgs84' as const },
    };

    await h.ops.get('travel.trip_upsert').run(
      {
        title: '东京返程锚点一致性回归测试',
        region: 'intl',
        primaryMode: 'drive',
        homeTimezone: 'Asia/Tokyo',
        origin: narita,
        returnPoint: haneda,
        startDate: '2026-12-02',
        endDate: '2026-12-02',
      },
      caller,
    );
    await h.ops.get('travel.day_upsert').run(
      { dayIndex: 1, date: '2026-12-02', timezone: 'Asia/Tokyo', title: 'Day 1 · 东京市区' },
      caller,
    );

    const ueno = (
      await h.ops.get('travel.stop_upsert').run(
        { dayIndex: 1, kind: 'sight', name: '上野公园', startTime: '10:00', coord: { lat: 35.7148, lng: 139.7731, crs: 'wgs84' } },
        caller,
      )
    ).stop;
    const sensoji = (
      await h.ops.get('travel.stop_upsert').run(
        { dayIndex: 1, kind: 'sight', name: '浅草寺', startTime: '13:00', coord: { lat: 35.7148, lng: 139.7967, crs: 'wgs84' } },
        caller,
      )
    ).stop;

    const initialRec = await h.ops.get('travel.recompute_routes').run({ dayIndex: 1, refreshWeather: false }, caller);
    const originAnchor = initialRec.bundle.stops.find((s: any) => s.kind === 'origin');
    const returnAnchor = initialRec.bundle.stops.find((s: any) => s.kind === 'return');
    assert.ok(originAnchor && returnAnchor);

    // Customize non-manual auto legs:
    // 1) Ueno -> Senso-ji as walk
    // 2) Senso-ji -> Return as motorcycle + avoidHighways
    // 3) Origin -> Ueno as transit
    await h.ops.get('travel.leg_upsert').run(
      { dayIndex: 1, fromStopId: ueno.id, toStopId: sensoji.id, mode: 'walk', avoidHighways: false, manualOverride: false },
      caller,
    );
    await h.ops.get('travel.leg_upsert').run(
      { dayIndex: 1, fromStopId: sensoji.id, toStopId: returnAnchor.id, mode: 'motorcycle', avoidHighways: true, manualOverride: false },
      caller,
    );
    await h.ops.get('travel.leg_upsert').run(
      { dayIndex: 1, fromStopId: originAnchor.id, toStopId: ueno.id, mode: 'transit', avoidHighways: false, manualOverride: false },
      caller,
    );
    const beforeChange = (await h.ops.get('travel.recompute_routes').run({ dayIndex: 1, refreshWeather: false }, caller)).bundle;
    const walkBefore = beforeChange.legs.find((l: any) => l.fromStopId === ueno.id && l.toStopId === sensoji.id);
    assert.equal(walkBefore?.mode, 'walk');
    assert.ok((walkBefore?.distanceMeters ?? 0) > 1000);

    // Change returnPoint from Haneda to Narita (same as origin)
    const afterReturnChange = await h.ops.get('travel.trip_upsert').run(
      {
        title: '东京返程锚点一致性回归测试',
        origin: narita,
        returnPoint: narita,
      },
      caller,
    );

    // Immediately after editing returnPoint (before recompute):
    // - Unrelated Ueno -> Senso-ji walk leg MUST remain completely intact
    const walkImmediate = afterReturnChange.legs.find((l: any) => l.fromStopId === ueno.id && l.toStopId === sensoji.id);
    assert.equal(walkImmediate?.mode, 'walk', 'unrelated walk leg must not be deleted on returnPoint change');
    assert.equal(walkImmediate?.distanceMeters, walkBefore.distanceMeters, 'unrelated walk leg metrics must remain intact');

    // - Affected Senso-ji -> Return leg MUST keep mode/avoidHighways while invalidating stale Haneda metrics
    const returnImmediate = afterReturnChange.legs.find((l: any) => l.fromStopId === sensoji.id && l.toStopId === returnAnchor.id);
    assert.equal(returnImmediate?.mode, 'motorcycle', 'affected return leg must preserve user mode');
    assert.equal(returnImmediate?.avoidHighways, true, 'affected return leg must preserve avoidHighways');
    assert.equal(returnImmediate?.distanceMeters, undefined, 'affected return leg stale distance must be invalidated');
    assert.equal(returnImmediate?.durationSeconds, undefined, 'affected return leg stale duration must be invalidated');

    // After recompute: Ueno -> Senso-ji MUST still be walk (NOT reset to drive), and return leg still motorcycle+avoidHighways
    const afterRecompute = (await h.ops.get('travel.recompute_routes').run({ dayIndex: 1, refreshWeather: false }, caller)).bundle;
    const walkAfter = afterRecompute.legs.find((l: any) => l.fromStopId === ueno.id && l.toStopId === sensoji.id);
    assert.equal(walkAfter?.mode, 'walk', 'unrelated leg must remain walk after recompute');
    const returnAfter = afterRecompute.legs.find((l: any) => l.fromStopId === sensoji.id && l.toStopId === returnAnchor.id);
    assert.equal(returnAfter?.mode, 'motorcycle', 'return leg must remain motorcycle after recompute');
    assert.equal(returnAfter?.avoidHighways, true, 'return leg must keep avoidHighways after recompute');
    assert.ok((returnAfter?.distanceMeters ?? 0) > 45_000, 'recomputed return leg should reflect Senso-ji -> Narita distance');

    // Also verify changing origin preserves Ueno -> Senso-ji walk and Origin -> Ueno transit mode
    const afterOriginChange = await h.ops.get('travel.trip_upsert').run(
      {
        title: '东京返程锚点一致性回归测试',
        origin: haneda,
        returnPoint: narita,
      },
      caller,
    );
    const originImmediate = afterOriginChange.legs.find((l: any) => l.fromStopId === originAnchor.id && l.toStopId === ueno.id);
    assert.equal(originImmediate?.mode, 'transit', 'affected origin leg must preserve mode');
    assert.equal(originImmediate?.distanceMeters, undefined, 'affected origin leg stale metrics must be invalidated');
    const walkAfterOrigin = afterOriginChange.legs.find((l: any) => l.fromStopId === ueno.id && l.toStopId === sensoji.id);
    assert.equal(walkAfterOrigin?.mode, 'walk');
    assert.ok((walkAfterOrigin?.distanceMeters ?? 0) > 1000);
  } finally {
    h.cleanup();
  }
});

test('in-flight weather response cannot overwrite rescheduled day, changed query point, or revert concurrent title edits', async () => {
  const makeGate = () => {
    let markStarted!: () => void;
    let release!: () => void;
    const started = new Promise<void>((r) => { markStarted = r; });
    const released = new Promise<void>((r) => { release = r; });
    return { started, markStarted, release, released };
  };

  const gate1 = makeGate(); // Day 1: Ueno
  const gate2 = makeGate(); // Day 2: Senso-ji
  const gate3 = makeGate(); // Day 3: Tokyo Tower

  const fakeFetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('api.open-meteo.com')) {
      if (url.includes('latitude=35.7148')) {
        gate1.markStarted();
        await gate1.released;
        return Response.json({
          timezone: 'Asia/Tokyo',
          elevation: 25,
          daily: {
            time: ['2026-12-02'],
            weather_code: [0],
            temperature_2m_min: [4],
            temperature_2m_max: [13],
            precipitation_probability_max: [10],
            wind_speed_10m_max: [12],
          },
        });
      }
      if (url.includes('latitude=35.71')) {
        gate2.markStarted();
        await gate2.released;
        return Response.json({
          timezone: 'Asia/Tokyo',
          elevation: 10,
          daily: {
            time: ['2026-12-03'],
            weather_code: [1],
            temperature_2m_min: [5],
            temperature_2m_max: [14],
            precipitation_probability_max: [20],
            wind_speed_10m_max: [15],
          },
        });
      }
      if (url.includes('latitude=35.6586')) {
        gate3.markStarted();
        await gate3.released;
        return Response.json({
          timezone: 'Asia/Tokyo',
          elevation: 33,
          daily: {
            time: ['2026-12-04'],
            weather_code: [2],
            temperature_2m_min: [6],
            temperature_2m_max: [15],
            precipitation_probability_max: [15],
            wind_speed_10m_max: [14],
          },
        });
      }
    }
    return new Response('unexpected ' + url, { status: 404 });
  }) as typeof fetch;

  const h = createHarness({ fetchImpl: fakeFetch });
  const caller = { topicId: h.topic.id, member: { id: 'mem_pollux' } };
  try {
    await h.ops.get('travel.trip_upsert').run(
      {
        title: '在途天气竞态回归测试',
        region: 'intl',
        primaryMode: 'transit',
        homeTimezone: 'Asia/Tokyo',
        origin: { name: '东京站', city: '东京', timezone: 'Asia/Tokyo', coord: { lat: 35.6812, lng: 139.7671, crs: 'wgs84' } },
        startDate: '2026-12-02',
        endDate: '2026-12-04',
      },
      caller,
    );
    await h.ops.get('travel.day_upsert').run({ dayIndex: 1, date: '2026-12-02', timezone: 'Asia/Tokyo', title: 'Day 1 旧标题' }, caller);
    await h.ops.get('travel.day_upsert').run({ dayIndex: 2, date: '2026-12-03', timezone: 'Asia/Tokyo', title: 'Day 2 旧标题' }, caller);
    await h.ops.get('travel.day_upsert').run({ dayIndex: 3, date: '2026-12-04', timezone: 'Asia/Tokyo', title: 'Day 3 旧标题' }, caller);

    await h.ops.get('travel.stop_upsert').run(
      { dayIndex: 1, kind: 'sight', name: '上野公园', coord: { lat: 35.7148, lng: 139.7731, crs: 'wgs84' } },
      caller,
    );
    await h.ops.get('travel.stop_upsert').run(
      { dayIndex: 2, kind: 'sight', name: '浅草寺', coord: { lat: 35.71, lng: 139.7967, crs: 'wgs84' } },
      caller,
    );
    const d3Stop = (
      await h.ops.get('travel.stop_upsert').run(
        { dayIndex: 3, kind: 'sight', name: '东京塔', coord: { lat: 35.6586, lng: 139.7454, crs: 'wgs84' } },
        caller,
      )
    ).stop;

    // Case A: While Day 1 (2026-12-02) weather is in flight, reschedule to 2027-04-01 AND change title
    const pending1 = h.ops.get('travel.recompute_routes').run({ dayIndex: 1, refreshWeather: true }, caller);
    await gate1.started;
    const mid1 = await h.ops.get('travel.day_upsert').run(
      { dayIndex: 1, date: '2027-04-01', title: 'Day 1 改期后新标题' },
      caller,
    );
    assert.equal(mid1.days.find((d: any) => d.dayIndex === 1)?.weather, undefined);
    gate1.release();
    const res1 = await pending1;
    assert.equal(res1.updatedWeatherDays, 0, 'stale in-flight weather for 2026-12-02 must be discarded');
    const day1After = res1.bundle.days.find((d: any) => d.dayIndex === 1);
    assert.equal(day1After?.date, '2027-04-01');
    assert.equal(day1After?.title, 'Day 1 改期后新标题', 'in-flight weather must NEVER revert concurrent title edit');
    assert.equal(day1After?.weather, undefined, 'rescheduled day must NOT be overwritten with stale Dec 2 weather');

    // Case B: While Day 2 weather is in flight, change ONLY title (date/tz/query point unchanged)
    const pending2 = h.ops.get('travel.recompute_routes').run({ dayIndex: 2, refreshWeather: true }, caller);
    await gate2.started;
    await h.ops.get('travel.day_upsert').run(
      { dayIndex: 2, title: 'Day 2 并发新标题' },
      caller,
    );
    gate2.release();
    const res2 = await pending2;
    assert.equal(res2.updatedWeatherDays, 1, 'matching date/tz/coord weather should still write back');
    const day2After = res2.bundle.days.find((d: any) => d.dayIndex === 2);
    assert.equal(day2After?.title, 'Day 2 并发新标题', 'weather writeback must update weather_json only and preserve title');
    assert.equal(day2After?.weather?.unavailable, false);

    // Case C: While Day 3 weather is in flight, move query stop to Osaka (coord changed!)
    const pending3 = h.ops.get('travel.recompute_routes').run({ dayIndex: 3, refreshWeather: true }, caller);
    await gate3.started;
    await h.ops.get('travel.stop_upsert').run(
      {
        id: d3Stop.id,
        dayIndex: 3,
        kind: 'sight',
        name: '大阪城',
        coord: { lat: 34.6873, lng: 135.5262, crs: 'wgs84' },
      },
      caller,
    );
    gate3.release();
    const res3 = await pending3;
    assert.equal(res3.updatedWeatherDays, 0, 'stale weather for moved query point must be discarded');
    const day3After = res3.bundle.days.find((d: any) => d.dayIndex === 3);
    assert.equal(day3After?.weather, undefined, 'changed query point must not receive old Tokyo weather');
    const stop3After = res3.bundle.stops.find((s: any) => s.id === d3Stop.id);
    assert.equal(stop3After?.name, '大阪城', 'elevation writeback must not revert renamed stop');
    assert.equal(stop3After?.elevationM, undefined, 'stale Tokyo elevation must not be written to Osaka coord');
  } finally {
    h.cleanup();
  }
});

test('clearing stop coord with recomputeAdjacent=true invalidates stale polyline/distance while keeping leg mode, avoidHighways and unrelated legs', async () => {
  const fakeFetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('/v5/direction/')) {
      return Response.json({
        status: '1',
        route: {
          paths: [
            {
              distance: '2661',
              cost: { duration: '1800', tolls: '0' },
              steps: [{ road_name: '浅草通', polyline: '110.056,34.568;110.0725,34.5132' }],
            },
          ],
        },
      });
    }
    return new Response('unexpected ' + url, { status: 404 });
  }) as typeof fetch;

  const h = createHarness({ secrets: { amapKey: 'test-amap-key' }, fetchImpl: fakeFetch });
  const caller = { topicId: h.topic.id, member: { id: 'mem_pollux' } };
  try {
    await h.ops.get('travel.trip_upsert').run(
      {
        title: '清空坐标联动失效回归测试',
        region: 'cn',
        primaryMode: 'drive',
        homeTimezone: 'Asia/Shanghai',
        origin: { name: '起点站', city: '西安', timezone: 'Asia/Shanghai', coord: { lat: 34.3767, lng: 108.9389, crs: 'gcj02' } },
        returnPoint: { name: '返程机场', city: '咸阳', timezone: 'Asia/Shanghai', coord: { lat: 34.4471, lng: 108.7516, crs: 'gcj02' } },
        startDate: '2026-12-02',
      },
      caller,
    );
    await h.ops.get('travel.day_upsert').run({ dayIndex: 1, date: '2026-12-02', timezone: 'Asia/Shanghai', title: 'Day 1' }, caller);

    const stopA = (
      await h.ops.get('travel.stop_upsert').run(
        { dayIndex: 1, kind: 'sight', name: '上野公园', coord: { lat: 34.50, lng: 110.05, crs: 'gcj02' } },
        caller,
      )
    ).stop;
    const stopB = (
      await h.ops.get('travel.stop_upsert').run(
        { dayIndex: 1, kind: 'sight', name: '浅草寺', coord: { lat: 34.5132, lng: 110.0725, crs: 'gcj02' } },
        caller,
      )
    ).stop;

    const r0 = (await h.ops.get('travel.recompute_routes').run({ dayIndex: 1, refreshWeather: false }, caller)).bundle;
    const originAnchor = r0.stops.find((s: any) => s.kind === 'origin');
    const returnAnchor = r0.stops.find((s: any) => s.kind === 'return');
    assert.ok(originAnchor && returnAnchor);

    // Customize non-manual legs: A->B walk, B->return motorcycle+avoidHighways
    await h.ops.get('travel.leg_upsert').run(
      { dayIndex: 1, fromStopId: stopA.id, toStopId: stopB.id, mode: 'walk', avoidHighways: false, manualOverride: false },
      caller,
    );
    await h.ops.get('travel.leg_upsert').run(
      { dayIndex: 1, fromStopId: stopB.id, toStopId: returnAnchor.id, mode: 'motorcycle', avoidHighways: true, manualOverride: false },
      caller,
    );
    const beforeClear = (await h.ops.get('travel.recompute_routes').run({ dayIndex: 1, refreshWeather: false }, caller)).bundle;
    const abBefore = beforeClear.legs.find((l: any) => l.fromStopId === stopA.id && l.toStopId === stopB.id);
    assert.equal(abBefore?.distanceMeters, 2661);
    assert.ok(abBefore?.polyline);

    // Clear stopB's coord WITH recomputeAdjacent: true -> stale 2661m & polyline MUST be cleared!
    const afterClear = (
      await h.ops.get('travel.stop_upsert').run(
        {
          id: stopB.id,
          dayIndex: 1,
          kind: 'sight',
          name: '浅草寺',
          coord: null,
          recomputeAdjacent: true,
        },
        caller,
      )
    ).bundle;

    const clearedStop = afterClear.stops.find((s: any) => s.id === stopB.id);
    assert.equal(clearedStop?.coord, undefined);

    const abAfter = afterClear.legs.find((l: any) => l.fromStopId === stopA.id && l.toStopId === stopB.id);
    assert.equal(abAfter?.mode, 'walk', 'A->B mode must be preserved when B coord is cleared');
    assert.equal(abAfter?.distanceMeters, undefined, 'stale distance 2661m must be cleared');
    assert.equal(abAfter?.durationSeconds, undefined, 'stale duration must be cleared');
    assert.equal(abAfter?.polyline, undefined, 'stale polyline must be cleared');
    assert.equal(abAfter?.navUrl, undefined, 'stale navUrl must be cleared');

    const bRetAfter = afterClear.legs.find((l: any) => l.fromStopId === stopB.id && l.toStopId === returnAnchor.id);
    assert.equal(bRetAfter?.mode, 'motorcycle', 'B->return mode must be preserved');
    assert.equal(bRetAfter?.avoidHighways, true, 'B->return avoidHighways must be preserved');
    assert.equal(bRetAfter?.distanceMeters, undefined, 'B->return stale distance must be cleared');
    assert.equal(bRetAfter?.polyline, undefined, 'B->return stale polyline must be cleared');

    // Unrelated origin->A leg must remain computed
    const origAAfter = afterClear.legs.find((l: any) => l.fromStopId === originAnchor.id && l.toStopId === stopA.id);
    assert.equal(origAAfter?.distanceMeters, 2661, 'unrelated origin->A leg must stay computed');
  } finally {
    h.cleanup();
  }
});

test('in-flight route response is discarded when returnPoint/endpoint, leg settings, or stop adjacency change concurrently', async () => {
  const makeGate = () => {
    let markStarted!: () => void;
    let release!: () => void;
    const started = new Promise<void>((r) => { markStarted = r; });
    const released = new Promise<void>((r) => { release = r; });
    return { started, markStarted, release, released };
  };

  let activeGate: ReturnType<typeof makeGate> | null = null;
  let matchDestination = '';
  let mockedDistance = '48800';

  const fakeFetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('/v5/direction/')) {
      if (activeGate && matchDestination && url.includes(matchDestination)) {
        const g = activeGate;
        activeGate = null;
        g.markStarted();
        await g.released;
        return Response.json({
          status: '1',
          route: {
            paths: [
              {
                distance: mockedDistance,
                cost: { duration: '3600', tolls: '25' },
                steps: [{ road_name: '机场高速', polyline: '109.2785,34.3841;108.7516,34.4471' }],
              },
            ],
          },
        });
      }
      return Response.json({
        status: '1',
        route: {
          paths: [
            {
              distance: '12000',
              cost: { duration: '1200', tolls: '0' },
              steps: [{ road_name: '默认道路', polyline: '108.9389,34.3767;109.2785,34.3841' }],
            },
          ],
        },
      });
    }
    return new Response('unexpected ' + url, { status: 404 });
  }) as typeof fetch;

  const h = createHarness({ secrets: { amapKey: 'test-amap-key' }, fetchImpl: fakeFetch });
  const caller = { topicId: h.topic.id, member: { id: 'mem_pollux' } };
  try {
    const origin = { name: '西安北站', city: '西安', timezone: 'Asia/Shanghai', coord: { lat: 34.3767, lng: 108.9389, crs: 'gcj02' as const } };
    const oldReturn = { name: '咸阳机场', city: '咸阳', timezone: 'Asia/Shanghai', coord: { lat: 34.4471, lng: 108.7516, crs: 'gcj02' as const } };
    const newReturn = { name: '西安南站', city: '西安', timezone: 'Asia/Shanghai', coord: { lat: 34.115, lng: 108.95, crs: 'gcj02' as const } };

    await h.ops.get('travel.trip_upsert').run(
      {
        title: '在途算路竞态回归测试',
        region: 'cn',
        primaryMode: 'drive',
        homeTimezone: 'Asia/Shanghai',
        origin,
        returnPoint: oldReturn,
        startDate: '2026-12-02',
      },
      caller,
    );
    await h.ops.get('travel.day_upsert').run({ dayIndex: 1, date: '2026-12-02', timezone: 'Asia/Shanghai', title: 'Day 1' }, caller);

    const stopA = (
      await h.ops.get('travel.stop_upsert').run(
        { dayIndex: 1, kind: 'sight', name: '兵马俑', coord: { lat: 34.3841, lng: 109.2785, crs: 'gcj02' } },
        caller,
      )
    ).stop;
    const initBundle = await h.ops.get('travel.trip_get').run({}, caller);
    const originAnchor = initBundle.stops.find((s: any) => s.kind === 'origin');
    const returnAnchor = initBundle.stops.find((s: any) => s.kind === 'return');
    assert.ok(originAnchor && returnAnchor);

    // Case A: While return leg (兵马俑 -> 咸阳机场) route is in flight, change returnPoint to 西安南站
    const gateA = makeGate();
    activeGate = gateA;
    matchDestination = '108.7516';
    mockedDistance = '48800';
    const pendingA = h.ops.get('travel.recompute_routes').run({ dayIndex: 1, refreshWeather: false }, caller);
    await gateA.started;

    await h.ops.get('travel.trip_upsert').run(
      { title: '在途算路竞态回归测试', origin, returnPoint: newReturn },
      caller,
    );

    gateA.release();
    const resA = await pendingA;
    const retStopAfterA = resA.bundle.stops.find((s: any) => s.id === returnAnchor.id);
    assert.equal(retStopAfterA?.name, '西安南站');
    const retLegAfterA = resA.bundle.legs.find((l: any) => l.fromStopId === stopA.id && l.toStopId === returnAnchor.id);
    assert.equal(retLegAfterA?.distanceMeters, undefined, 'stale 48800m route to 咸阳机场 must be discarded');
    assert.equal(retLegAfterA?.navUrl, undefined, 'stale navUrl pointing to 咸阳机场 must not be written');

    // Case B: While origin->stopA (drive) route is in flight, user changes leg mode to walk (or manual override)
    const gateB = makeGate();
    activeGate = gateB;
    matchDestination = '109.2785';
    mockedDistance = '99999';
    const pendingB = h.ops.get('travel.recompute_routes').run({ dayIndex: 1, refreshWeather: false }, caller);
    await gateB.started;

    await h.ops.get('travel.leg_upsert').run(
      { dayIndex: 1, fromStopId: originAnchor.id, toStopId: stopA.id, mode: 'walk', avoidHighways: false, manualOverride: false },
      caller,
    );

    gateB.release();
    const resB = await pendingB;
    const origLegAfterB = resB.bundle.legs.find((l: any) => l.fromStopId === originAnchor.id && l.toStopId === stopA.id);
    assert.equal(origLegAfterB?.mode, 'walk', 'stale drive response must not overwrite concurrent mode change to walk');
    assert.notEqual(origLegAfterB?.distanceMeters, 99999, 'stale 99999m drive distance must be discarded');

    // Case C: While stopA->stopB route is in flight, reorder stops to break A->B adjacency
    const stopB = (
      await h.ops.get('travel.stop_upsert').run(
        { dayIndex: 1, kind: 'food', name: '回民街', coord: { lat: 34.265, lng: 108.943, crs: 'gcj02' } },
        caller,
      )
    ).stop;
    const gateC = makeGate();
    activeGate = gateC;
    matchDestination = '108.943';
    mockedDistance = '77777';
    const pendingC = h.ops.get('travel.recompute_routes').run({ dayIndex: 1, refreshWeather: false }, caller);
    await gateC.started;

    // Swap stopB before stopA so A->B is no longer adjacent
    await h.ops.get('travel.stop_reorder').run(
      {
        items: [
          { stopId: stopB.id, dayIndex: 1, orderIndex: 1 },
          { stopId: stopA.id, dayIndex: 1, orderIndex: 2 },
        ],
        recompute: false,
      },
      caller,
    );

    gateC.release();
    const resC = await pendingC;
    const staleAB = resC.bundle.legs.find((l: any) => l.fromStopId === stopA.id && l.toStopId === stopB.id);
    assert.equal(staleAB, undefined, 'stale A->B leg must be discarded once reorder broke A->B adjacency');
  } finally {
    h.cleanup();
  }
});

test('trip_list includes owning topicTitle and trip_delete cascades days/stops/legs cleanly', async () => {
  const h = createHarness({});
  const caller = { topicId: h.topic.id, member: { id: 'mem_pollux' } };
  try {
    const created = await h.ops.get('travel.trip_upsert').run(
      {
        title: '临时测试行程',
        region: 'cn',
        primaryMode: 'drive',
        homeTimezone: 'Asia/Shanghai',
        origin: { name: '华山北站', city: '渭南', timezone: 'Asia/Shanghai', coord: { lat: 34.5817, lng: 110.0986, crs: 'gcj02' } },
      },
      caller,
    );
    await h.ops.get('travel.stop_upsert').run(
      { dayIndex: 1, kind: 'sight', name: '华山游客中心', coord: { lat: 34.5382, lng: 110.0981, crs: 'gcj02' } },
      caller,
    );
    await h.ops.get('travel.recompute_routes').run({ dayIndex: 1, refreshWeather: false }, caller);

    const listed = await h.ops.get('travel.trip_list').run({}, caller);
    assert.equal(listed.trips.length, 1);
    assert.equal(listed.trips[0].topicId, h.topic.id);
    assert.equal(listed.trips[0].topicTitle, '元旦三天 · 华山');

    // Deleting without explicit tripId must be rejected
    assert.throws(() => h.ops.get('travel.trip_delete').run({}, caller), /tripId/);

    const del1 = await h.ops.get('travel.trip_delete').run({ tripId: created.trip.id }, caller);
    assert.equal(del1.deleted, true);

    const del2 = await h.ops.get('travel.trip_delete').run({ tripId: created.trip.id }, caller);
    assert.equal(del2.deleted, false);

    const afterGet = await h.ops.get('travel.trip_get').run({}, caller);
    assert.equal(afterGet.exists, false);

    const afterBoard = await h.routes.get('GET /api/plugins/travel/board')!({
      query: new URLSearchParams({ topicId: h.topic.id }),
    }) as any;
    assert.equal(afterBoard.hasTrip, false);
    assert.equal(afterBoard.trips.length, 0);
  } finally {
    h.cleanup();
  }
});

test('delayed sync_phone for a deleted trip is discarded and cannot overwrite a newly created trip exports or phoneSync', async () => {
  let markOldStarted!: () => void;
  let releaseOld!: () => void;
  const oldStarted = new Promise<void>((r) => { markOldStarted = r; });
  const oldReleased = new Promise<void>((r) => { releaseOld = r; });

  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('mcp.amap.com/mcp')) {
      const bodyStr = typeof init?.body === 'string' ? init.body : '';
      if (bodyStr.includes('旧行程')) {
        markOldStarted();
        await oldReleased;
        return Response.json({
          jsonrpc: '2.0',
          id: 1,
          result: {
            content: [{ type: 'text', text: '{"uri":"amapuri://workInAmap/createWithToken?token=OLD_STALE_TOKEN"}' }],
          },
        });
      }
      return Response.json({
        jsonrpc: '2.0',
        id: 1,
        result: {
          content: [{ type: 'text', text: '{"uri":"amapuri://workInAmap/createWithToken?token=NEW_FRESH_TOKEN"}' }],
        },
      });
    }
    return new Response('unexpected ' + url, { status: 404 });
  }) as typeof fetch;

  const h = createHarness({ secrets: { amapKey: 'test-amap-key' }, fetchImpl: fakeFetch });
  const caller = { topicId: h.topic.id, member: { id: 'mem_pollux' } };
  try {
    // 1. Create old trip with Amap POI & kick off delayed sync_phone
    const oldCreated = await h.ops.get('travel.trip_upsert').run(
      {
        title: '旧行程',
        region: 'cn',
        primaryMode: 'drive',
        homeTimezone: 'Asia/Shanghai',
        origin: {
          name: '旧出发站',
          city: '西安',
          timezone: 'Asia/Shanghai',
          coord: { lat: 34.3767, lng: 108.9389, crs: 'gcj02' },
          poiId: 'B0OLD_ORIGIN',
          provider: 'amap',
        },
      },
      caller,
    );
    await h.ops.get('travel.stop_upsert').run(
      {
        dayIndex: 1,
        kind: 'sight',
        name: '旧景点',
        coord: { lat: 34.5132, lng: 110.0725, crs: 'gcj02' },
        poi: { provider: 'amap', poiId: 'B0OLD_SIGHT' },
      },
      caller,
    );

    const oldSyncPending = h.ops.get('travel.sync_phone').run({}, caller);
    await oldStarted;

    // 2. While old sync is in flight: delete old trip, create new trip, and sync new trip!
    const del = await h.ops.get('travel.trip_delete').run({ tripId: oldCreated.trip.id }, caller);
    assert.equal(del.deleted, true);

    await h.ops.get('travel.trip_upsert').run(
      {
        title: '新行程',
        region: 'cn',
        primaryMode: 'drive',
        homeTimezone: 'Asia/Shanghai',
        origin: {
          name: '新出发站',
          city: '成都',
          timezone: 'Asia/Shanghai',
          coord: { lat: 30.6586, lng: 104.0648, crs: 'gcj02' },
          poiId: 'B0NEW_ORIGIN',
          provider: 'amap',
        },
      },
      caller,
    );
    await h.ops.get('travel.stop_upsert').run(
      {
        dayIndex: 1,
        kind: 'sight',
        name: '新景点',
        coord: { lat: 30.90, lng: 103.62, crs: 'gcj02' },
        poi: { provider: 'amap', poiId: 'B0NEW_SIGHT' },
      },
      caller,
    );
    const newSync = await h.ops.get('travel.sync_phone').run({}, caller);
    assert.equal(newSync.sync.amapPersonalMapUrl, 'amapuri://workInAmap/createWithToken?token=NEW_FRESH_TOKEN');

    // 3. Release old delayed Amap response -> MUST be discarded without touching new files or returning old URL!
    releaseOld();
    const oldRes = await oldSyncPending;
    assert.equal(oldRes.discarded, true, 'delayed sync for deleted trip must be marked discarded');
    assert.equal(oldRes.sync?.amapPersonalMapUrl, 'amapuri://workInAmap/createWithToken?token=NEW_FRESH_TOKEN');
    assert.equal(oldRes.bundle?.trip?.title, '新行程');

    const kml = readFileSync(join(h.topic.dir, newSync.sync.kmlFile), 'utf8');
    const gpx = readFileSync(join(h.topic.dir, newSync.sync.gpxFile), 'utf8');
    const qr = readFileSync(join(h.topic.dir, newSync.sync.amapQrFile), 'utf8');
    const md = readFileSync(join(h.topic.dir, newSync.sync.itineraryFile), 'utf8');
    assert.match(kml, /新行程/);
    assert.ok(!kml.includes('旧行程'), 'stale sync must not overwrite new KML');
    assert.match(gpx, /新行程/);
    assert.ok(!gpx.includes('旧行程'), 'stale sync must not overwrite new GPX');
    assert.match(qr, /新行程/);
    assert.ok(!qr.includes('旧行程'), 'stale sync must not overwrite new QR SVG');
    assert.match(md, /NEW_FRESH_TOKEN/);
    assert.ok(!md.includes('OLD_STALE_TOKEN'), 'stale sync must not overwrite new itinerary.md');
  } finally {
    h.cleanup();
  }
});

test('trip_list and board trips exclude topics moved to trash (deletedAt !== null)', async () => {
  const h = createHarness({});
  const caller = { topicId: h.topic.id, member: { id: 'mem_pollux' } };
  try {
    await h.ops.get('travel.trip_upsert').run(
      {
        title: '待移入垃圾桶的行程',
        region: 'cn',
        primaryMode: 'drive',
        homeTimezone: 'Asia/Shanghai',
        origin: { name: '华山北站', city: '渭南', timezone: 'Asia/Shanghai', coord: { lat: 34.5817, lng: 110.0986, crs: 'gcj02' } },
      },
      caller,
    );
    const beforeList = await h.ops.get('travel.trip_list').run({}, caller);
    assert.equal(beforeList.trips.length, 1);

    // Simulate moving topic to trash
    h.topic.deletedAt = Date.now();

    const afterList = await h.ops.get('travel.trip_list').run({}, { topicId: h.emptyTopic.id, member: { id: 'mem_pollux' } });
    assert.equal(afterList.trips.length, 0, 'trashed topic must be excluded from trip_list');

    const emptyBoard = await h.routes.get('GET /api/plugins/travel/board')!({
      query: new URLSearchParams({ topicId: h.emptyTopic.id }),
    }) as any;
    assert.equal(emptyBoard.trips.length, 0, 'trashed topic must be excluded from board All Trips list');
  } finally {
    h.cleanup();
  }
});

test('sync_phone export write failure preserves previous valid phoneSync, version, and rolls back partial files', async () => {
  const h = createHarness({});
  const caller = { topicId: h.topic.id, member: { id: 'mem_pollux' } };
  try {
    await h.ops.get('travel.trip_upsert').run(
      {
        title: '导出失败原子性回归',
        region: 'cn',
        primaryMode: 'drive',
        homeTimezone: 'Asia/Shanghai',
        origin: { name: '华山北站', city: '渭南', timezone: 'Asia/Shanghai', coord: { lat: 34.5817, lng: 110.0986, crs: 'gcj02' } },
      },
      caller,
    );
    await h.ops.get('travel.stop_upsert').run(
      {
        dayIndex: 1,
        kind: 'sight',
        name: '华山游客中心',
        coord: { lat: 34.5132, lng: 110.0725, crs: 'gcj02' },
      },
      caller,
    );

    const beforeFail = await h.ops.get('travel.trip_get').run({}, caller);
    assert.equal(beforeFail.trip.phoneSync, undefined);
    const vBefore = beforeFail.trip.version;
    const planDir = join(h.topic.dir, `artifacts/plans/${beforeFail.trip.id}`);

    // Case A: First file (route.kml) is a directory -> EISDIR before any prior sync
    mkdirSync(join(planDir, 'route.kml'), { recursive: true });
    await assert.rejects(() => h.ops.get('travel.sync_phone').run({}, caller), /EISDIR/);

    const afterFailA = await h.ops.get('travel.trip_get').run({}, caller);
    assert.equal(afterFailA.trip.phoneSync, undefined, 'failed export must NOT publish phoneSync');
    assert.equal(afterFailA.trip.version, vBefore, 'failed export must NOT advance trip version');
    assert.equal(existsSync(join(planDir, 'route.gpx')), false);
    assert.equal(existsSync(join(planDir, 'itinerary.md')), false);

    // Case B: Remove broken dir -> run a valid sync -> then break the 2nd file (route.gpx) to verify rollback
    rmSync(join(planDir, 'route.kml'), { recursive: true, force: true });
    const firstValid = await h.ops.get('travel.sync_phone').run({}, caller);
    assert.ok(firstValid.sync.syncedAt > 0);
    const validVersion = firstValid.bundle.trip.version;
    const validKmlBefore = readFileSync(join(planDir, 'route.kml'), 'utf8');

    // Edit title so KML content would differ on the 2nd sync, then turn route.gpx into a directory
    const edited = await h.ops.get('travel.trip_upsert').run(
      {
        title: '导出失败原子性回归-新标题',
        origin: { name: '华山北站', city: '渭南', timezone: 'Asia/Shanghai', coord: { lat: 34.5817, lng: 110.0986, crs: 'gcj02' } },
      },
      caller,
    );
    const vBeforeFailB = edited.trip.version;
    assert.ok(vBeforeFailB > validVersion);
    rmSync(join(planDir, 'route.gpx'), { force: true });
    mkdirSync(join(planDir, 'route.gpx'), { recursive: true });

    await assert.rejects(() => h.ops.get('travel.sync_phone').run({}, caller), /EISDIR/);

    const afterFailB = await h.ops.get('travel.trip_get').run({}, caller);
    assert.deepEqual(afterFailB.trip.phoneSync, firstValid.bundle.trip.phoneSync, 'failed 2nd export must preserve previous valid phoneSync');
    assert.equal(afterFailB.trip.version, vBeforeFailB, 'failed 2nd export must not bump version');
    assert.equal(
      readFileSync(join(planDir, 'route.kml'), 'utf8'),
      validKmlBefore,
      'already-overwritten route.kml must be rolled back when route.gpx fails',
    );
    const leftoverAfterB = readdirSync(planDir).filter((f) => f.includes('.tmp.') || f.includes('.bak.'));
    assert.deepEqual(leftoverAfterB, [], 'no temp/backup artifacts may remain after failure');

    // Case C: Existing route.kml is write-only/unreadable (chmod 0200) while route.gpx is a directory (EISDIR)
    const kmlPath = join(planDir, 'route.kml');
    chmodSync(kmlPath, 0o200);
    try {
      await assert.rejects(() => h.ops.get('travel.sync_phone').run({}, caller), /EISDIR/);
      const afterFailC = await h.ops.get('travel.trip_get').run({}, caller);
      assert.deepEqual(afterFailC.trip.phoneSync, firstValid.bundle.trip.phoneSync, '0200 kml failure must retain previous phoneSync');
      assert.equal(afterFailC.trip.version, vBeforeFailB, '0200 kml failure must not bump version');
      assert.equal(existsSync(kmlPath), true, 'unreadable 0200 route.kml must NOT be deleted on failure');
      chmodSync(kmlPath, 0o644);
      assert.equal(readFileSync(kmlPath, 'utf8'), validKmlBefore, 'unreadable 0200 route.kml original bytes must stay intact');
      const leftoverAfterC = readdirSync(planDir).filter((f) => f.includes('.tmp.') || f.includes('.bak.'));
      assert.deepEqual(leftoverAfterC, [], 'no temp/backup artifacts may remain after 0200 failure');
    } finally {
      try { chmodSync(kmlPath, 0o644); } catch {}
    }
  } finally {
    h.cleanup();
  }
});

test('sync_phone partial write (ENOSPC) and mid-promote rename failure preserve original KML/GPX (including 0200 unreadable KML) with zero temp leftovers', async () => {
  let injectEnospc = false;
  let injectPromoteFail = false;

  const customFs: AtomicFsOps = {
    lstatSync,
    mkdirSync,
    rmSync,
    writeFileSync: ((path: any, data: any, options?: any) => {
      const p = String(path);
      if (injectEnospc && p.includes('route.gpx.tmp.')) {
        writeFileSync(p, '<gpx>partial', 'utf8');
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      }
      return writeFileSync(path, data, options);
    }) as typeof writeFileSync,
    renameSync: ((oldPath: any, newPath: any) => {
      const src = String(oldPath);
      const dst = String(newPath);
      if (injectPromoteFail && src.includes('route.gpx.tmp.') && dst.endsWith('route.gpx')) {
        throw Object.assign(new Error('EIO: injected rename failure during promote'), { code: 'EIO' });
      }
      return renameSync(oldPath, newPath);
    }) as typeof renameSync,
  };

  const h = createHarness({ fsOps: customFs });
  const caller = { topicId: h.topic.id, member: { id: 'mem_pollux' } };
  try {
    await h.ops.get('travel.trip_upsert').run(
      {
        title: '分段写盘原子性实测',
        region: 'cn',
        primaryMode: 'drive',
        homeTimezone: 'Asia/Shanghai',
        origin: { name: '华山北站', city: '渭南', timezone: 'Asia/Shanghai', coord: { lat: 34.5817, lng: 110.0986, crs: 'gcj02' } },
      },
      caller,
    );
    await h.ops.get('travel.stop_upsert').run(
      {
        dayIndex: 1,
        kind: 'sight',
        name: '华山游客中心',
        coord: { lat: 34.5132, lng: 110.0725, crs: 'gcj02' },
      },
      caller,
    );

    const firstValid = await h.ops.get('travel.sync_phone').run({}, caller);
    const planDir = join(h.topic.dir, `artifacts/plans/${firstValid.bundle.trip.id}`);
    const kmlPath = join(planDir, 'route.kml');
    const gpxPath = join(planDir, 'route.gpx');
    const validKml = readFileSync(kmlPath, 'utf8');
    const validGpx = readFileSync(gpxPath, 'utf8');

    const edited = await h.ops.get('travel.trip_upsert').run(
      {
        title: '分段写盘原子性实测-改名后',
        origin: { name: '华山北站', city: '渭南', timezone: 'Asia/Shanghai', coord: { lat: 34.5817, lng: 110.0986, crs: 'gcj02' } },
      },
      caller,
    );
    const vBefore = edited.trip.version;

    // 1. Simulate ENOSPC partial write halfway through staging GPX
    injectEnospc = true;
    await assert.rejects(() => h.ops.get('travel.sync_phone').run({}, caller), /ENOSPC/);
    injectEnospc = false;

    const afterEnospc = await h.ops.get('travel.trip_get').run({}, caller);
    assert.deepEqual(afterEnospc.trip.phoneSync, firstValid.bundle.trip.phoneSync);
    assert.equal(afterEnospc.trip.version, vBefore);
    assert.equal(readFileSync(kmlPath, 'utf8'), validKml, 'original KML must remain untouched on ENOSPC');
    assert.equal(readFileSync(gpxPath, 'utf8'), validGpx, 'original GPX must remain untouched on ENOSPC (no partial bytes)');
    assert.deepEqual(
      readdirSync(planDir).filter((f) => f.includes('.tmp.') || f.includes('.bak.')),
      [],
      'staged temp files must be cleaned up after ENOSPC',
    );

    // 2. Make existing KML unreadable (0200) + fail mid-promote rename on GPX AFTER KML was backed up & promoted
    chmodSync(kmlPath, 0o200);
    injectPromoteFail = true;
    try {
      await assert.rejects(() => h.ops.get('travel.sync_phone').run({}, caller), /EIO/);
      injectPromoteFail = false;

      const afterPromoteFail = await h.ops.get('travel.trip_get').run({}, caller);
      assert.deepEqual(afterPromoteFail.trip.phoneSync, firstValid.bundle.trip.phoneSync);
      assert.equal(afterPromoteFail.trip.version, vBefore);
      assert.equal(existsSync(kmlPath), true, '0200 KML must be restored after mid-promote failure');
      chmodSync(kmlPath, 0o644);
      assert.equal(readFileSync(kmlPath, 'utf8'), validKml, '0200 KML original bytes must be restored intact');
      assert.equal(readFileSync(gpxPath, 'utf8'), validGpx, 'GPX original bytes must be restored intact');
      assert.deepEqual(
        readdirSync(planDir).filter((f) => f.includes('.tmp.') || f.includes('.bak.')),
        [],
        'all temp and backup files must be cleaned up after rollback',
      );
    } finally {
      injectPromoteFail = false;
      try { chmodSync(kmlPath, 0o644); } catch {}
    }
  } finally {
    h.cleanup();
  }
});

test('cross-topic trash/restore/purge syncs every pushed board, and the PDL board is pushed per query', async () => {
  const h = createHarness({});
  const caller = { topicId: h.topic.id, member: { id: 'mem_pollux' } };
  try {
    await h.ops.get('travel.trip_upsert').run(
      {
        title: '跨主题刷新测试',
        region: 'cn',
        primaryMode: 'drive',
        homeTimezone: 'Asia/Shanghai',
        origin: { name: '华山北站', city: '渭南', timezone: 'Asia/Shanghai' },
      },
      caller,
    );
    assert.ok(h.boardSyncs.includes('travel.board'), 'a write syncs the boards (they are not read again on events)');
    h.boardSyncs.length = 0;
    // The map keys are part of the board: a saved travel setting syncs it; another plugin's does not.
    h.emitEvent('config.changed', { scope: 'plugin:other', key: 'x' });
    assert.equal(h.boardSyncs.length, 0);
    h.emitEvent('config.changed', { scope: 'plugin:travel', key: 'amapJsKey' });
    assert.equal(h.boardSyncs.join(), 'travel.board');
    h.boardSyncs.length = 0;

    // 1. Trashing a topic with a trip syncs every board a console holds (other topics' All Trips boards too)
    h.topic.deletedAt = Date.now();
    h.emitEvent('topic.updated', { topic: h.topic, trashChanged: [h.topic.id] });
    assert.ok(
      h.boardSyncs.includes('travel.board'),
      'trashing a topic with a trip must sync the boards',
    );

    // 2. Parent topic trash with subtree trashChanged also triggers global refresh
    h.boardSyncs.length = 0;
    h.emitEvent('topic.updated', {
      topic: { id: 'top_parent_folder', title: '父目录', deletedAt: Date.now() },
      trashChanged: ['top_parent_folder', h.topic.id],
    });
    assert.ok(
      h.boardSyncs.includes('travel.board'),
      'subtree trashChanged must sync the boards',
    );

    // 3. Permanent purge triggers global refresh
    h.boardSyncs.length = 0;
    h.emitEvent('topic.purged', { topicIds: [h.topic.id] });
    assert.ok(
      h.boardSyncs.includes('travel.board'),
      'topic.purged must sync the boards',
    );

    // 4. The PDL board is pushed per query (no re-read on events). Its query is only what the board is built from:
    //    the current / all plans toggle is the page's own (the board carries both), so one topic is one pushed board.
    const boardReq = h.registeredPdl?.requests?.board;
    assert.equal(boardReq?.pushed, 'travel.board');
    assert.equal(boardReq?.invalidateOn, undefined);
    assert.deepEqual(boardReq?.query, { topicId: 'host:currentTopic.id' });
    h.boardScopes.length = 0;
    await h.routes.get('GET /api/plugins/travel/board')!({ query: new URLSearchParams({ topicId: h.topic.id, scope: 'all', rev: '3' }) });
    assert.deepEqual(h.boardScopes, [`topicId=${h.topic.id}`], 'other query parameters do not make another scope');
  } finally {
    h.cleanup();
  }
});

test('a stop written with recomputeAdjacent syncs the board even when no formal day is recomputed', async () => {
  const h = createHarness({});
  const caller = { topicId: h.topic.id, member: { id: 'mem_pollux' } };
  try {
    const tripId = (await h.ops.get('travel.trip_upsert').run({
      title: '筹备日同步', region: 'cn', primaryMode: 'transit', homeTimezone: 'Asia/Shanghai',
      origin: { name: '深圳北站', city: '深圳', timezone: 'Asia/Shanghai' }, startDate: '2026-12-31', endDate: '2027-01-01',
    }, caller)).trip.id;
    h.boardSyncs.length = 0;
    // A prep stop before the start date lands on dayIndex <= 0: there is no formal day to recompute.
    const prep = (await h.ops.get('travel.stop_upsert').run({
      tripId, date: '2026-12-20', kind: 'prep', name: '抢去程高铁票', startTime: '08:00', endTime: '08:30', recomputeAdjacent: true,
    }, caller)).stop;
    assert.ok(prep.dayIndex <= 0);
    assert.ok(h.boardSyncs.includes('travel.board'), 'writing the stop syncs the board');
    h.boardSyncs.length = 0;
    await h.ops.get('travel.stop_remove').run({ tripId, stopId: prep.id, recomputeAdjacent: true }, caller);
    assert.ok(h.boardSyncs.includes('travel.board'), 'removing the stop syncs the board');
  } finally {
    h.cleanup();
  }
});

test('console view.mjs syncPhone shows discarded warning toast when response is discarded', async () => {
  const viewPath = new URL('../console/view.mjs', import.meta.url).href;
  const viewMod = (await import(viewPath)).default;
  const g = globalThis as any;
  const prevS = g.S;
  const prevHL = g.HL;
  const prevRender = g.render;
  const prevToast = g.toast;

  const toasts: { msg: string; act: unknown; tone: unknown }[] = [];
  g.S = {
    plug: {
      travel: {
        top_ui_test: {
          _board: { hasTrip: true, activeTripId: 'trip_ui_1', bundle: { trip: { id: 'trip_ui_1' } } },
        },
      },
    },
  };
  g.HL = { topic: { id: 'top_ui_test', title: 'UI 测试' } };
  g.render = () => {};
  g.toast = (msg: string, act?: unknown, tone?: unknown) => {
    toasts.push({ msg, act, tone });
  };

  try {
    let mockResponse: any = { discarded: true };
    const steps: string[] = [];
    const bindings = viewMod({
      render: () => { steps.push('render'); },
      request: async () => { steps.push('request'); return mockResponse; },
      dialog: () => {},
    });

    await bindings.actions.syncPhone();
    assert.deepEqual(steps, ['render', 'request', 'render'], 'a write redraws this plugin when it starts and when it ends');
    assert.equal(toasts.length, 1);
    assert.match(toasts[0]!.msg, /已丢弃/);
    assert.equal(toasts[0]!.tone, 'warn');

    toasts.length = 0;
    mockResponse = { sync: { syncedAt: Date.now() } };
    await bindings.actions.syncPhone();
    assert.equal(toasts.length, 1);
    assert.match(toasts[0]!.msg, /已刷新手机地图链接/);
    assert.equal(toasts[0]!.tone, undefined);
  } finally {
    g.S = prevS;
    g.HL = prevHL;
    g.render = prevRender;
    g.toast = prevToast;
  }
});

test('offline 0.1.x -> 0.2.0 SQLite migration script fails fast on startup, converts losslessly, and supports rollback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hostlet-travel-mig-'));
  const dbPath = join(dir, 'travel.db');
  try {
    // 1. Seed legacy 0.1.2 schema (topic_id UNIQUE, no is_active, no trip_prep_items)
    const legacy = new DatabaseSync(dbPath);
    const now = Date.now();
    legacy.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE trips (
        id TEXT PRIMARY KEY,
        topic_id TEXT NOT NULL UNIQUE,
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
        version INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE trip_days (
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
      CREATE TABLE trip_stops (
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
      CREATE TABLE trip_legs (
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
    `);
    legacy
      .prepare(
        `INSERT INTO trips (id, topic_id, title, origin_json, version, created_at, updated_at)
         VALUES ('trip_legacy_1', 'top_legacy', '老版本华山行程', '{"name":"华山北站","city":"渭南","timezone":"Asia/Shanghai"}', 3, ?, ?)`,
      )
      .run(now, now);
    legacy
      .prepare(`INSERT INTO trip_days (id, trip_id, day_index, timezone, title, updated_at) VALUES ('d1', 'trip_legacy_1', 1, 'Asia/Shanghai', 'Day 1', ?)`)
      .run(now);
    legacy
      .prepare(`INSERT INTO trip_stops (id, trip_id, day_index, order_index, kind, name, timezone, updated_at) VALUES ('s1', 'trip_legacy_1', 1, 0, 'sight', '西峰', 'Asia/Shanghai', ?)`)
      .run(now);
    legacy.close();

    // 2. Opening unmigrated 0.1.x DB directly at startup MUST fail fast (no silent runtime table rebuild)
    assert.throws(() => new TravelStore(dbPath), /migrate-0\.1-to-0\.2\.mjs/);

    // 3. Offline migration script: --check, --apply (with verified backup), idempotent re-run, and --rollback
    const migPath = new URL('../scripts/migrate-0.1-to-0.2.mjs', import.meta.url).href;
    const { checkTravelDb, migrateTravelDbToV2, rollbackTravelDb } = await import(migPath);

    const beforeCheck = checkTravelDb(dbPath);
    assert.equal(beforeCheck.schema, 'legacy-0.1');
    assert.equal(beforeCheck.counts.trips, 1);
    assert.equal(beforeCheck.integrityOk, true);

    const migRes = migrateTravelDbToV2(dbPath);
    assert.equal(migRes.migrated, true);
    assert.equal(migRes.schema, 'v0.2');
    assert.equal(migRes.fkViolations, 0);
    assert.equal(migRes.integrityOk, true);
    assert.ok(existsSync(migRes.backupPath));

    // Re-running migration on already-v0.2 DB is a safe no-op
    const rerun = migrateTravelDbToV2(dbPath);
    assert.equal(rerun.migrated, false);
    assert.equal(rerun.alreadyV2, true);

    // 4. Open migrated DB with 0.2.0 TravelStore -> lossless data & multi-plan unlocked
    const store = new TravelStore(dbPath);
    try {
      const legacyBundle = store.getBundle('top_legacy');
      assert.equal(legacyBundle?.trip.id, 'trip_legacy_1');
      assert.equal(legacyBundle?.trip.title, '老版本华山行程');
      assert.equal(legacyBundle?.trip.isActive, true);
      assert.equal(legacyBundle?.stops.length, 1);
      assert.equal(legacyBundle?.stops[0]?.name, '西峰');

      // Now creating a 2nd plan in the SAME topic succeeds!
      const planB = store.upsertTrip({
        topicId: 'top_legacy',
        createNew: true,
        title: '同主题备选方案 B',
        origin: { name: '深圳北站', city: '深圳', timezone: 'Asia/Shanghai' },
      });
      assert.notEqual(planB.id, 'trip_legacy_1');
      assert.equal(store.listTripsByTopic('top_legacy').length, 2);

      // Prep items work on migrated trip
      const prep = store.upsertPrepItem({ tripId: 'trip_legacy_1', category: 'docs', text: '身份证', done: true });
      assert.equal(prep.done, true);
      assert.equal(store.listPrepItems('trip_legacy_1').length, 1);
    } finally {
      store.close();
    }

    // 5. Corrupt backup passed to rollback MUST be rejected BEFORE touching working v0.2 DB!
    const corruptBak = join(dir, 'corrupt.bak');
    writeFileSync(corruptBak, 'NOT A SQLITE DATABASE AT ALL', 'utf8');
    assert.throws(() => rollbackTravelDb(dbPath, corruptBak), /not a database|failed|invalid/i);
    // Working v0.2 DB and both plans + prep item MUST still be 100% intact!
    const verifyIntact = new TravelStore(dbPath);
    try {
      assert.equal(verifyIntact.listTripsByTopic('top_legacy').length, 2);
      assert.equal(verifyIntact.listPrepItems('trip_legacy_1').length, 1);
    } finally {
      verifyIntact.close();
    }

    // 6. Valid rollback cleanly restores original 0.1.x backup
    const rb = rollbackTravelDb(dbPath, migRes.backupPath);
    assert.equal(rb.restored, true);
    assert.equal(rb.schema, 'legacy-0.1');
    assert.equal(rb.counts.trips, 1);

    // 7. Existing backup protection: refusing to overwrite an existing backup file
    const protectedBak = join(dir, 'existing-protected.bak');
    writeFileSync(protectedBak, 'KEEP_EXISTING_BACKUP', 'utf8');
    assert.throws(
      () => migrateTravelDbToV2(dbPath, { backupPath: protectedBak }),
      /already exists/i,
    );
    assert.equal(readFileSync(protectedBak, 'utf8'), 'KEEP_EXISTING_BACKUP');

    // 8. Incomplete WAL checkpoint while another reader/writer holds WAL lock MUST fail before backup/mutation
    const holder = new DatabaseSync(dbPath);
    try {
      // Write a WAL frame in an open transaction or hold a read snapshot while WAL has uncheckpointed frames
      const writer = new DatabaseSync(dbPath);
      try {
        holder.exec('BEGIN IMMEDIATE;');
        holder.exec("UPDATE trips SET title = '锁中标题' WHERE id = 'trip_legacy_1';");
        // With an active write transaction, wal_checkpoint(TRUNCATE) reports busy=1 -> must reject!
        const blockedBak = join(dir, 'blocked.bak');
        assert.throws(
          () => migrateTravelDbToV2(dbPath, { backupPath: blockedBak }),
          /WAL checkpoint incomplete|database is locked/i,
        );
        assert.equal(existsSync(blockedBak), false, 'blocked migration must not create a backup file');
      } finally {
        try { holder.exec('ROLLBACK;'); } catch {}
        writer.close();
      }
    } finally {
      holder.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('multi-plan per topic: isolated per-plan exports (no A/B overwrite), idempotent trip_delete retry, and interactive prep checklist', async () => {
  const h = createHarness({});
  const caller = { topicId: h.topic.id, member: { id: 'mem_pollux' } };
  try {
    // Seed a legacy 0.1.x root artifact to verify 0.2.0 per-plan exports NEVER overwrite legacy root files
    mkdirSync(join(h.topic.dir, 'artifacts'), { recursive: true });
    writeFileSync(join(h.topic.dir, 'artifacts/itinerary.md'), '# LEGACY_0_1_ITINERARY', 'utf8');

    // 1. Create Plan A + stop + prep items
    const planA = await h.ops.get('travel.trip_upsert').run(
      {
        title: '方案 A · 西上北下',
        region: 'cn',
        defaultProvider: 'amap',
        primaryMode: 'transit',
        homeTimezone: 'Asia/Shanghai',
        origin: { name: '深圳宝安机场', city: '深圳', timezone: 'Asia/Shanghai', coord: { lat: 22.6393, lng: 113.8107, crs: 'gcj02' } },
        startDate: '2026-12-31',
        endDate: '2027-01-03',
      },
      caller,
    );
    await h.ops.get('travel.stop_upsert').run(
      { dayIndex: 1, kind: 'sight', name: '华山西峰', coord: { lat: 34.4801, lng: 110.0752, crs: 'gcj02' } },
      caller,
    );
    const p1 = await h.ops.get('travel.prep_upsert').run({ category: 'docs', text: '身份证', done: true, note: '随身携带' }, caller);
    const p2 = await h.ops.get('travel.prep_upsert').run({ category: 'electronics', text: '充电宝', done: false }, caller);
    assert.equal(p2.bundle.prepItems.length, 2);

    // Sync Plan A -> per-plan artifacts/plans/<planA>/...
    const syncA = await h.ops.get('travel.sync_phone').run({}, caller);
    assert.equal(syncA.sync.itineraryFile, `artifacts/plans/${planA.trip.id}/itinerary.md`);
    assert.equal(syncA.sync.kmlFile, `artifacts/plans/${planA.trip.id}/route.kml`);

    // 2. Create Plan B inside the SAME topic & sync Plan B
    const planB = await h.ops.get('travel.trip_upsert').run(
      {
        createNew: true,
        title: '方案 B · 古道登北峰',
        region: 'cn',
        defaultProvider: 'amap',
        primaryMode: 'walk',
        homeTimezone: 'Asia/Shanghai',
        origin: { name: '深圳北站', city: '深圳', timezone: 'Asia/Shanghai', coord: { lat: 22.6097, lng: 114.0295, crs: 'gcj02' } },
        startDate: '2027-01-01',
        endDate: '2027-01-03',
      },
      caller,
    );
    await h.ops.get('travel.stop_upsert').run(
      { dayIndex: 1, kind: 'sight', name: '玉泉院古道', coord: { lat: 34.525, lng: 110.086, crs: 'gcj02' } },
      caller,
    );
    const syncB = await h.ops.get('travel.sync_phone').run({}, caller);
    assert.equal(syncB.sync.itineraryFile, `artifacts/plans/${planB.trip.id}/itinerary.md`);
    assert.notEqual(syncA.sync.itineraryFile, syncB.sync.itineraryFile);

    // Verify Plan A's files AND legacy root file were NOT overwritten by Plan B!
    const mdA = readFileSync(join(h.topic.dir, syncA.sync.itineraryFile), 'utf8');
    const kmlA = readFileSync(join(h.topic.dir, syncA.sync.kmlFile), 'utf8');
    const mdB = readFileSync(join(h.topic.dir, syncB.sync.itineraryFile), 'utf8');
    assert.match(mdA, /方案 A · 西上北下/);
    assert.match(mdA, /## 行前准备清单/);
    assert.match(mdA, /- \[x\] 身份证（随身携带）/);
    assert.match(mdA, /- \[ \] 充电宝/);
    assert.ok(!mdA.includes('方案 B'), 'Plan B sync must NEVER overwrite Plan A itinerary.md');
    assert.match(kmlA, /方案 A · 西上北下/);
    assert.ok(!kmlA.includes('方案 B'), 'Plan B sync must NEVER overwrite Plan A route.kml');
    assert.match(mdB, /方案 B · 古道登北峰/);
    assert.equal(readFileSync(join(h.topic.dir, 'artifacts/itinerary.md'), 'utf8'), '# LEGACY_0_1_ITINERARY');

    // Board returns BOTH plans in topicPlans and Plan B as active
    const boardB = await h.routes.get('GET /api/plugins/travel/board')!({
      query: new URLSearchParams({ topicId: h.topic.id }),
    }) as any;
    assert.equal(boardB.topicPlans.length, 2);
    assert.equal(boardB.activeTripId, planB.trip.id);
    assert.equal(boardB.bundle.stops.some((s: any) => s.name === '华山西峰'), false, 'Plan B stops must stay isolated from Plan A');

    // Switch active plan back to Plan A -> Plan A's phoneSync still resolves cleanly to Plan A's files!
    const activatedA = await h.ops.get('travel.trip_activate').run({ tripId: planA.trip.id }, caller);
    assert.equal(activatedA.trip.id, planA.trip.id);
    assert.equal(activatedA.trip.phoneSync?.itineraryFile, syncA.sync.itineraryFile);
    assert.equal(activatedA.stops.some((s: any) => s.name === '华山西峰'), true);
    assert.equal(activatedA.prepItems.length, 2);

    // Delete prep item p2
    const afterDelPrep = await h.ops.get('travel.prep_delete').run({ id: p2.item.id }, caller);
    assert.equal(afterDelPrep.deleted, true);
    assert.equal(afterDelPrep.bundle.prepItems.length, 1);
    assert.equal(afterDelPrep.bundle.prepItems[0].id, p1.item.id);

    // Idempotent retry of trip_delete: identical delete for Plan B submitted TWICE deletes ONLY Plan B, NEVER Plan A!
    const delB1 = await h.ops.get('travel.trip_delete').run({ tripId: planB.trip.id }, caller);
    assert.equal(delB1.deleted, true);
    const delB2 = await h.ops.get('travel.trip_delete').run({ tripId: planB.trip.id }, caller);
    assert.equal(delB2.deleted, false, 'retrying identical trip_delete must be a safe no-op');
    const afterDelBoard = await h.routes.get('GET /api/plugins/travel/board')!({
      query: new URLSearchParams({ topicId: h.topic.id }),
    }) as any;
    assert.equal(afterDelBoard.topicPlans.length, 1, 'Plan A MUST remain intact after retried Plan B delete');
    assert.equal(afterDelBoard.activeTripId, planA.trip.id);
  } finally {
    h.cleanup();
  }
});

test('console view.mjs 0.2.0 bridges travel-map/v1 messages, requires explicit origin/tz on empty topic, and toggles prep', async () => {
  const viewPath = new URL('../console/view.mjs', import.meta.url).href;
  const viewMod = (await import(viewPath)).default;
  const g = globalThis as any;
  const prevS = g.S;
  const prevHL = g.HL;
  const prevRender = g.render;
  const prevToast = g.toast;
  const prevWin = g.window;
  const prevDoc = g.document;

  const calls: { method: string; path: string; body: any }[] = [];
  const postedToFrame: any[] = [];
  const openedDialogs: any[] = [];
  const winListeners = new Map<string, ((e: any) => void)[]>();
  const fakeWin = {
    location: { origin: 'http://127.0.0.1:4170' },
    addEventListener: (type: string, fn: (e: any) => void) => {
      const list = winListeners.get(type) ?? [];
      list.push(fn);
      winListeners.set(type, list);
    },
  };
  const fakeFrameWin = {
    postMessage: (msg: any) => postedToFrame.push(msg),
  };
  const fakeFrameEl = {
    contentWindow: fakeFrameWin,
    closest: () => null,
  };
  const fakeDoc = {
    addEventListener: () => {},
    querySelectorAll: () => [fakeFrameEl],
  };

  g.S = { plug: {} };
  g.HL = { topic: { id: 'top_v2_ui', title: '东京首建测试' } };
  g.render = () => {};
  g.toast = () => {};
  g.window = fakeWin;
  g.document = fakeDoc;

  const ac = new AbortController();
  try {
    const bindings = viewMod({
      signal: ac.signal,
      render: () => g.render(true),
      request: async (method: string, path: string, body: any) => {
        calls.push({ method, path, body });
        if (path.endsWith('/search-poi')) {
          return {
            candidates: [
              { provider: 'amap', poiId: 'B01', name: '华山北站', city: '渭南', coord: { lat: 34.5817, lng: 110.0986, crs: 'gcj02' } },
            ],
          };
        }
        return { ok: true };
      },
      dialog: (spec: any) => {
        openedDialogs.push(spec);
      },
    });

    // 1. Live window 'message' event (travel-map/v1) triggers POI search & relays results back to iframe
    const onMessage = winListeners.get('message')?.[0];
    assert.ok(onMessage, 'view.mjs must register window message bridge for travel-map/v1');
    onMessage!({
      origin: 'http://127.0.0.1:4170',
      source: fakeFrameWin,
      data: { channel: 'travel-map/v1', type: 'searchPoi', query: '华山北站' },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(postedToFrame.length, 1);
    assert.equal(postedToFrame[0].type, 'travel-search-results');
    assert.equal(postedToFrame[0].results[0].name, '华山北站');

    // 2. Picking a Tokyo coordinate on an EMPTY topic MUST prompt for explicit origin & timezone (never auto-assign origin!)
    onMessage!({
      origin: 'http://127.0.0.1:4170',
      source: fakeFrameWin,
      data: {
        channel: 'travel-map/v1',
        type: 'addSearchPoi',
        poi: { provider: 'google', poiId: 'G_TOKYO', name: '浅草寺', city: '东京', coord: { lat: 35.7148, lng: 139.7967, crs: 'wgs84' } },
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(openedDialogs.length, 1);
    const dlg = openedDialogs[0]!;
    const originField = dlg.fields.find((f: any) => f.id === 'tr-init-origin-name');
    const originTzField = dlg.fields.find((f: any) => f.id === 'tr-init-origin-tz');
    const stopTzField = dlg.fields.find((f: any) => f.id === 'tr-st-tz');
    assert.ok(originField && originField.req === true && originField.value === '', 'empty topic must ask user for explicit origin, not copy sight');
    assert.ok(originTzField && originTzField.req === true && originTzField.options.length > 400);
    assert.equal(stopTzField?.value, 'Asia/Tokyo', 'Tokyo sight should default stop tz to Asia/Tokyo, not Asia/Shanghai');

    // 3. Plan dropdown change triggers trip-activate with Event.target.value
    await bindings.changes.selectPlan({ target: { value: 'trip_plan_b' } });
    const actCall = calls.find((c) => c.path === '/api/plugins/travel/trip-activate');
    assert.deepEqual(actCall?.body, { topicId: 'top_v2_ui', tripId: 'trip_plan_b' });

    // 4. Prep item toggle hits /prep with boolean done
    await bindings.actions.togglePrepItem({ itemId: 'prep_1', done: 'true' });
    const prepCall = calls.find((c) => c.path === '/api/plugins/travel/prep');
    assert.deepEqual(prepCall?.body, { topicId: 'top_v2_ui', tripId: 'trip_plan_b', id: 'prep_1', done: true });
  } finally {
    ac.abort();
    g.S = prevS;
    g.HL = prevHL;
    g.render = prevRender;
    g.toast = prevToast;
    g.window = prevWin;
    g.document = prevDoc;
  }
});

test('console view.mjs binds writes to visible fallback plan, pins open dialogs, and binds empty-state creation with createNew', async () => {
  const viewPath = new URL('../console/view.mjs', import.meta.url).href;
  const viewMod = (await import(viewPath)).default;
  const g = globalThis as any;
  const prevS = g.S;
  const prevHL = g.HL;
  const prevVM = g.VM;
  const prevVal = g.val;
  const prevRender = g.render;
  const prevToast = g.toast;
  const prevWin = g.window;
  const prevDoc = g.document;

  const calls: { method: string; path: string; body: any }[] = [];
  const openedDialogs: any[] = [];
  let currentBoard: any = null;
  let formValues: Record<string, string> = {};

  g.S = { plug: { travel: { top_shared: { tripId: 'plan-a' } } } };
  g.HL = { topic: { id: 'top_shared', title: '共享编辑测试' } };
  g.VM = { plugin: () => ({ board: currentBoard, load: false, pending: false }) };
  g.val = (id: string) => formValues[id] ?? '';
  g.render = () => {};
  g.toast = () => {};
  g.window = { location: { origin: 'http://127.0.0.1:4170' }, addEventListener: () => {} };
  g.document = { addEventListener: () => {}, querySelectorAll: () => [] };

  const ac = new AbortController();
  try {
    let createSeq = 0;
    const bindings = viewMod({
      signal: ac.signal,
      render: () => g.render(true),
      request: async (method: string, path: string, body: any) => {
        calls.push({ method, path, body });
        if (path.endsWith('/trip')) {
          createSeq++;
          return { trip: { id: body.tripId || `plan_new_${createSeq}` } };
        }
        return { ok: true, stop: { id: 'stop_new_1' } };
      },
      dialog: (spec: any) => openedDialogs.push(spec),
    });

    // 1. Plan A was deleted elsewhere; board falls back to showing Plan B while st.tripId was stale 'plan-a'
    currentBoard = {
      hasTrip: true,
      activeTripId: 'plan-b',
      topicPlans: [{ id: 'plan-b', title: '方案 B' }],
      trips: [],
      mapConfig: {},
      mapData: { tripId: 'plan-b', stops: [], legs: [] },
      bundle: {
        trip: { id: 'plan-b', title: '方案 B', region: 'cn', defaultProvider: 'amap', primaryMode: 'drive', homeTimezone: 'Asia/Shanghai', origin: { name: '深圳北站', city: '深圳', timezone: 'Asia/Shanghai' } },
        days: [],
        stops: [],
        legs: [],
        prepItems: [{ id: 'prep_b_1', tripId: 'plan-b', category: 'docs', text: '身份证', done: false }],
        stats: {},
      },
    };
    const model = bindings.models.workbench();
    assert.equal(model.activeTripId, 'plan-b');

    // Toggling prep item on visible Plan B MUST submit tripId: 'plan-b', NEVER stale 'plan-a'!
    await bindings.actions.togglePrepItem({ itemId: 'prep_b_1', done: 'true' });
    const prepWrite = calls.at(-1);
    assert.equal(prepWrite?.body.tripId, 'plan-b');

    // 2. Dialog opened while viewing Plan B MUST stay pinned to Plan B even if board switches to Plan C before save!
    bindings.actions.openAddStopDialog({ dayIndex: 1 });
    const addStopDlg = openedDialogs.at(-1);
    assert.ok(addStopDlg);
    // Simulate concurrent board switch to Plan C while dialog is open
    currentBoard = {
      ...currentBoard,
      activeTripId: 'plan-c',
      bundle: { ...currentBoard.bundle, trip: { ...currentBoard.bundle.trip, id: 'plan-c', title: '方案 C' } },
    };
    bindings.models.workbench();
    formValues = {
      'tr-st-name': '西峰索道',
      'tr-st-day': '1',
      'tr-st-kind': 'sight',
      'tr-st-tz': 'Asia/Shanghai',
    };
    await addStopDlg.on();
    const stopWrite = calls.at(-1);
    assert.equal(stopWrite?.path, '/api/plugins/travel/stop');
    assert.equal(stopWrite?.body.tripId, 'plan-b', 'open dialog must stay pinned to plan-b, not drift to plan-c');

    // 3. Empty-state plan creation + stop creation MUST pass createNew: true and bind the created trip ID!
    currentBoard = { hasTrip: false, topicPlans: [], trips: [], mapConfig: {} };
    bindings.models.workbench();

    // Open empty-state add-stop dialog
    bindings.actions.openAddStopDialog({ dayIndex: 1 });
    const emptyStopDlg = openedDialogs.at(-1);
    // Simulate another client creating 'plan-concurrent' BEFORE we submit!
    currentBoard = {
      ...currentBoard,
      hasTrip: true,
      activeTripId: 'plan-concurrent',
      bundle: {
        trip: { id: 'plan-concurrent', title: '别人新建的方案', region: 'cn', defaultProvider: 'amap', primaryMode: 'drive', homeTimezone: 'Asia/Shanghai', origin: { name: '上海', city: '上海', timezone: 'Asia/Shanghai' } },
        days: [], stops: [], legs: [], prepItems: [], stats: {},
      },
    };
    bindings.models.workbench();
    formValues = {
      'tr-init-title': '我的新方案',
      'tr-init-region': 'cn',
      'tr-init-provider': 'amap',
      'tr-init-origin-name': '深圳北站',
      'tr-init-origin-city': '深圳',
      'tr-init-origin-tz': 'Asia/Shanghai',
      'tr-st-name': '华山北峰',
      'tr-st-day': '1',
      'tr-st-kind': 'sight',
      'tr-st-tz': 'Asia/Shanghai',
    };
    await emptyStopDlg.on();
    const tripCreateCall = calls.at(-2);
    const stopBindCall = calls.at(-1);
    assert.equal(tripCreateCall?.path, '/api/plugins/travel/trip');
    assert.equal(tripCreateCall?.body.createNew, true, 'empty-state creation must set createNew: true to avoid overwriting concurrent plan');
    assert.equal(stopBindCall?.path, '/api/plugins/travel/stop');
    assert.equal(stopBindCall?.body.tripId, 'plan_new_1', 'stop must bind explicitly to newly created trip ID');

    // Also test empty-state openTripDialog -> must pass createNew: true even if another client created a plan!
    currentBoard = { hasTrip: false, topicPlans: [], trips: [], mapConfig: {} };
    bindings.models.workbench();
    bindings.actions.openTripDialog();
    const emptyTripDlg = openedDialogs.at(-1);
    formValues = {
      'tr-title': '空态新建方案',
      'tr-region': 'cn',
      'tr-provider': 'amap',
      'tr-mode': 'drive',
      'tr-origin-name': '广州南站',
      'tr-origin-city': '广州',
      'tr-origin-tz': 'Asia/Shanghai',
    };
    await emptyTripDlg.on();
    const emptyTripCreateCall = calls.at(-1);
    assert.equal(emptyTripCreateCall?.body.createNew, true);
    assert.equal(g.S.plug.travel.top_shared.tripId, 'plan_new_2');

    // 4. PDL board query must follow server active plan (never pass client state.tripId that could bounce A -> B back to A)
    const pdlRaw = JSON.parse(readFileSync(new URL('../console/pdl.json', import.meta.url), 'utf8'));
    assert.equal(pdlRaw.requests.board.query.tripId, undefined, 'board query must not pass stale client state.tripId');

    // Simulate A -> B switch where render(true) runs synchronously mid-flight with old board A
    currentBoard = {
      hasTrip: true,
      activeTripId: 'plan-a',
      topicPlans: [{ id: 'plan-a', title: '方案 A' }, { id: 'plan-b', title: '方案 B' }],
      trips: [],
      mapConfig: {},
      mapData: { tripId: 'plan-a', stops: [], legs: [] },
      bundle: {
        trip: { id: 'plan-a', title: '方案 A', region: 'cn', defaultProvider: 'amap', primaryMode: 'drive', homeTimezone: 'Asia/Shanghai', origin: { name: '深圳', city: '深圳', timezone: 'Asia/Shanghai' } },
        days: [], stops: [], legs: [], prepItems: [], stats: {},
      },
    };
    bindings.models.workbench();
    g.render = () => {
      // Simulate Hostlet re-running workbench() synchronously with old board A before trip-activate completes
      bindings.models.workbench();
    };
    await bindings.changes.selectPlan({ target: { value: 'plan-b' } });
    assert.equal(calls.at(-1)?.path, '/api/plugins/travel/trip-activate');
    assert.equal(calls.at(-1)?.body.tripId, 'plan-b');
  } finally {
    ac.abort();
    g.S = prevS;
    g.HL = prevHL;
    g.VM = prevVM;
    g.val = prevVal;
    g.render = prevRender;
    g.toast = prevToast;
    g.window = prevWin;
    g.document = prevDoc;
  }
});

test('travel 0.3.0: non-consecutive pre-trip prep date, safe external references, calendar range filter, and sync modal', async () => {
  const h = createHarness({});
  const caller = { topicId: h.topic.id, member: { id: 'mem_pollux' } };
  try {
    // 1. Create main trip starting 2026-12-31 with Day 1 & Day 2
    const tripRes = await h.ops.get('travel.trip_upsert').run(
      {
        title: '华山 0.3.0 实测',
        region: 'cn',
        defaultProvider: 'amap',
        primaryMode: 'transit',
        homeTimezone: 'Asia/Shanghai',
        origin: { name: '深圳北站', city: '深圳', timezone: 'Asia/Shanghai', coord: { lat: 22.6097, lng: 114.0295, crs: 'gcj02' } },
        startDate: '2026-12-31',
        endDate: '2027-01-01',
      },
      caller,
    );
    const tripId = tripRes.trip.id;
    await h.ops.get('travel.day_upsert').run({ tripId, dayIndex: 1, date: '2026-12-31', title: '前夜出发' }, caller);
    await h.ops.get('travel.day_upsert').run({ tripId, dayIndex: 2, date: '2027-01-01', title: '华山登山' }, caller);
    const sightRes = await h.ops.get('travel.stop_upsert').run(
      {
        tripId,
        dayIndex: 2,
        kind: 'sight',
        name: '西峰索道',
        startTime: '09:00',
        endTime: '11:30',
        coord: { lat: 34.477, lng: 110.077, crs: 'gcj02' },
        references: [{ title: '华山官网预约', url: 'https://www.huashan16.com/' }],
      },
      caller,
    );
    assert.equal(sightRes.stop.references?.length, 1);
    assert.equal(sightRes.stop.references?.[0]?.title, '华山官网预约');

    // 2. Add a pre-trip non-consecutive prep activity on 2026-12-20 via `date`
    const prepStopRes = await h.ops.get('travel.stop_upsert').run(
      {
        tripId,
        date: '2026-12-20',
        kind: 'prep',
        name: '抢去程高铁票',
        startTime: '08:00',
        endTime: '08:30',
        notes: 'A 提前 15 天 08:00 开售\nB 准备候补车次',
        references: [{ title: '12306', url: 'https://www.12306.cn/' }],
      },
      caller,
    );
    assert.ok(prepStopRes.stop.dayIndex <= 0, 'pre-trip date before startDate must allocate dayIndex <= 0');
    assert.equal(prepStopRes.stop.kind, 'prep');
    assert.equal(prepStopRes.stop.references?.[0]?.url, 'https://www.12306.cn/');

    // Verify Day 1 origin anchor & road routing were NOT disrupted by the Dec 20 pre-trip prep day
    const bundle = await h.ops.get('travel.trip_get').run({ tripId }, caller);
    const originAnchor = bundle.stops.find((s: any) => s.kind === 'origin');
    assert.equal(originAnchor?.dayIndex, 1, 'origin anchor must stay on Day 1, not pre-trip dayIndex <= 0');
    assert.ok(bundle.days.some((d: any) => d.date === '2026-12-20' && d.dayIndex <= 0));

    // 3. Reject unsafe reference link protocol (javascript:)
    await assert.rejects(
      () =>
        h.ops.get('travel.stop_upsert').run(
          {
            tripId,
            dayIndex: 2,
            kind: 'sight',
            name: '恶意链接测试',
            references: [{ title: 'bad', url: 'javascript:alert(1)' }],
          },
          caller,
        ),
      /仅支持 http\/https/,
    );

    // 4. Verify view.mjs 0.3.0 calendar range picker filters visibleDays & mapData + syncModal toggles
    const viewPath = new URL('../console/view.mjs', import.meta.url).href;
    const viewMod = (await import(viewPath)).default;
    const g = globalThis as any;
    const prevS = g.S;
    const prevHL = g.HL;
    const prevVM = g.VM;
    const prevRender = g.render;
    const prevToast = g.toast;
    const prevWin = g.window;
    const prevDoc = g.document;
    const calls: any[] = [];
    const boardRoute = h.routes.get('GET /api/plugins/travel/board')!;
    const boardData = await boardRoute({
      query: new URLSearchParams({ topicId: h.topic.id, tripId }),
      url: new URL(`http://127.0.0.1:4170/api/plugins/travel/board?topicId=${h.topic.id}&tripId=${tripId}`),
    });

    g.S = { plug: {} };
    g.HL = { topic: { id: h.topic.id, title: '0.3.0 UI 测试' } };
    g.VM = { plugin: () => ({ board: boardData, load: false, pending: false }) };
    g.render = () => {};
    g.toast = () => {};
    g.window = { location: { origin: 'http://127.0.0.1:4170' }, addEventListener: () => {} };
    g.document = { addEventListener: () => {}, querySelectorAll: () => [] };

    const ac = new AbortController();
    try {
      const bindings = viewMod({
        signal: ac.signal,
        render: () => g.render(true),
        request: async (method: string, path: string, body: any) => {
          calls.push({ method, path, body });
          return { ok: true };
        },
        dialog: () => {},
      });

      let m = bindings.models.workbench();
      assert.equal(m.showSyncModal, false);
      assert.equal(m.routePanelProps.rangePicker.hasDates, true);
      // Pre-trip prep stop should NOT leak into map stops!
      assert.equal(m.mapPayload.mapData.stops.some((s: any) => s.kind === 'prep'), false);

      // Pick date range: 2027-01-01 ~ 2027-01-01
      const jan1 = new Date(2027, 0, 1, 12, 0, 0).getTime();
      bindings.actions.pickRangeDate({ v: jan1 });
      bindings.actions.pickRangeDate({ v: jan1 });
      m = bindings.models.workbench();
      assert.equal(m.routePanelProps.rangePicker.rangeStart, '2027-01-01');
      assert.equal(m.routePanelProps.rangePicker.rangeEnd, '2027-01-01');
      assert.equal(m.routePanelProps.visibleDays.length, 1);
      assert.equal(m.routePanelProps.visibleDays[0].date, '2027-01-01');
      assert.ok(m.mapPayload.mapData.stops.every((s: any) => s.dayIndex === 2));

      // Clear date range restores all days
      bindings.actions.clearDateRange();
      m = bindings.models.workbench();
      assert.equal(m.routePanelProps.rangePicker.rangeStart, '');
      assert.equal(m.routePanelProps.visibleDays.length, 3);

      // Sync modal opens & closes cleanly
      bindings.actions.openSyncModal();
      assert.equal(bindings.models.workbench().showSyncModal, true);
      bindings.actions.closeSyncModal();
      assert.equal(bindings.models.workbench().showSyncModal, false);
    } finally {
      ac.abort();
      g.S = prevS;
      g.HL = prevHL;
      g.VM = prevVM;
      g.render = prevRender;
      g.toast = prevToast;
      g.window = prevWin;
      g.document = prevDoc;
    }
  } finally {
    h.cleanup();
  }
});

test('travel 0.3.0 review regressions: prep keeps return anchor, atomic stop validation (no ghost day), true-scale timeline, pinned undated day add, and confirmed plan delete', async () => {
  const h = createHarness({});
  const caller = { topicId: h.topic.id, member: { id: 'mem_pollux' } };
  try {
    // 1a. Trip with 2026-12-31 (Day 1) and 2027-01-02 (Day 3): inserting prep on 2027-01-01 gap MUST NOT move return anchor!
    const t1 = await h.ops.get('travel.trip_upsert').run(
      {
        title: '间隙筹备不移返程',
        origin: { name: '华山北站', city: '华阴', timezone: 'Asia/Shanghai', coord: { lat: 34.5817, lng: 110.0986, crs: 'gcj02' } },
        startDate: '2026-12-31',
        endDate: '2027-01-02',
      },
      caller,
    );
    const trip1Id = t1.trip.id;
    await h.ops.get('travel.day_upsert').run({ tripId: trip1Id, dayIndex: 1, date: '2026-12-31', title: 'D1' }, caller);
    await h.ops.get('travel.day_upsert').run({ tripId: trip1Id, dayIndex: 3, date: '2027-01-02', title: 'D3' }, caller);
    await h.ops.get('travel.stop_upsert').run(
      { tripId: trip1Id, dayIndex: 3, kind: 'sight', name: '西峰', coord: { lat: 34.477, lng: 110.077, crs: 'gcj02' } },
      caller,
    );
    const before1 = await h.ops.get('travel.trip_get').run({ tripId: trip1Id }, caller);
    assert.equal(before1.stops.find((s: any) => s.kind === 'return')?.dayIndex, 3);

    const gapPrep = await h.ops.get('travel.stop_upsert').run(
      { tripId: trip1Id, date: '2027-01-01', kind: 'prep', name: '确认次日索道风力', startTime: '08:00', endTime: '08:00' },
      caller,
    );
    assert.ok(gapPrep.stop.dayIndex <= 0, 'gap prep must allocate non-positive schedule-only dayIndex');
    const after1 = await h.ops.get('travel.trip_get').run({ tripId: trip1Id }, caller);
    assert.equal(after1.stops.find((s: any) => s.kind === 'return')?.dayIndex, 3, 'return anchor must remain on Day 3');

    // 2. Rejected dated stop (invalid ref URL) MUST NOT create a ghost empty day!
    const dayCountBeforeFail = after1.days.length;
    await assert.rejects(
      () =>
        h.ops.get('travel.stop_upsert').run(
          {
            tripId: trip1Id,
            date: '2027-01-09',
            kind: 'sight',
            name: '坏链接活动',
            references: [{ title: 'broken', url: 'not-a-valid-url' }],
          },
          caller,
        ),
      /参考链接格式无效/,
    );
    const afterFail = await h.ops.get('travel.trip_get').run({ tripId: trip1Id }, caller);
    assert.equal(afterFail.days.length, dayCountBeforeFail, 'failed stop_upsert must roll back / leave zero ghost days');

    // 1b. Undated legacy plan (Day 1 & Day 2): adding dated prep MUST NOT move return anchor!
    const t2 = await h.ops.get('travel.trip_upsert').run(
      {
        createNew: true,
        title: '无日期旧方案',
        origin: { name: '深圳北站', city: '深圳', timezone: 'Asia/Shanghai', coord: { lat: 22.6097, lng: 114.0295, crs: 'gcj02' } },
      },
      caller,
    );
    const trip2Id = t2.trip.id;
    await h.ops.get('travel.day_upsert').run({ tripId: trip2Id, dayIndex: 1, title: 'Day 1' }, caller);
    await h.ops.get('travel.day_upsert').run({ tripId: trip2Id, dayIndex: 2, title: 'Day 2' }, caller);
    await h.ops.get('travel.stop_upsert').run(
      { tripId: trip2Id, dayIndex: 2, kind: 'sight', name: '景点 B', coord: { lat: 23.1, lng: 113.2, crs: 'gcj02' } },
      caller,
    );
    const undatedPrep = await h.ops.get('travel.stop_upsert').run(
      { tripId: trip2Id, date: '2026-12-20', kind: 'prep', name: '提前买装备', startTime: '08:00', endTime: '08:00' },
      caller,
    );
    assert.ok(undatedPrep.stop.dayIndex <= 0);
    const after2 = await h.ops.get('travel.trip_get').run({ tripId: trip2Id }, caller);
    assert.equal(after2.stops.find((s: any) => s.kind === 'return')?.dayIndex, 2, 'undated plan return anchor must stay on Day 2');

    // 3, 4, 5. Test view.mjs: time input types, undated Day 3 pinned add, and confirmed plan deletion (zero request on single click!)
    const viewPath = new URL('../console/view.mjs', import.meta.url).href;
    const viewMod = (await import(viewPath)).default;
    const g = globalThis as any;
    const prevS = g.S;
    const prevHL = g.HL;
    const prevVM = g.VM;
    const prevVal = g.val;
    const prevRender = g.render;
    const prevToast = g.toast;
    const prevWin = g.window;
    const prevDoc = g.document;
    const calls: { method: string; path: string; body: any }[] = [];
    const dialogs: any[] = [];
    let formValues: Record<string, string> = {};

    const boardMock = {
      hasTrip: true,
      activeTripId: trip2Id,
      topicPlans: [{ id: trip2Id, title: '无日期旧方案' }],
      trips: [],
      mapConfig: {},
      mapData: { tripId: trip2Id, stops: [], legs: [] },
      bundle: {
        trip: { id: trip2Id, title: '无日期旧方案', region: 'cn', defaultProvider: 'amap', primaryMode: 'drive', homeTimezone: 'Asia/Shanghai', origin: { name: '深圳北站', city: '深圳', timezone: 'Asia/Shanghai' } },
        days: [
          { dayIndex: 0, date: '2026-12-20', title: '筹备 · 2026-12-20' },
          { dayIndex: 1, title: 'Day 1' },
          { dayIndex: 3, title: 'Day 3' },
        ],
        stops: [],
        legs: [],
        prepItems: [],
        stats: {},
      },
    };
    g.S = { plug: {} };
    g.HL = { topic: { id: h.topic.id, title: '回归测试' } };
    g.VM = { plugin: () => ({ board: boardMock, load: false, pending: false }) };
    g.val = (id: string) => formValues[id] ?? '';
    g.render = () => {};
    g.toast = () => {};
    g.window = { location: { origin: 'http://127.0.0.1:4170' }, addEventListener: () => {} };
    g.document = { addEventListener: () => {}, querySelectorAll: () => [] };

    const ac = new AbortController();
    try {
      const bindings = viewMod({
        signal: ac.signal,
        render: () => g.render(true),
        request: async (method: string, path: string, body: any) => {
          calls.push({ method, path, body });
          return { ok: true, deleted: true, stop: { id: 'stop_d3' } };
        },
        dialog: (spec: any) => dialogs.push(spec),
      });
      bindings.models.workbench();

      // Clicking '+' on undated Day 3 opens dialog with empty date (NOT 2026-12-20!), type='time' controls, and saves into dayIndex=3!
      bindings.actions.openAddActivityDialog({ dayIndex: '3', date: '' });
      const actDlg = dialogs.at(-1);
      assert.ok(actDlg);
      assert.equal(actDlg.fields.find((f: any) => f.id === 'tr-act-date')?.value, '', 'undated Day 3 must NOT borrow dated prep day');
      assert.equal(actDlg.fields.find((f: any) => f.id === 'tr-act-start')?.type, 'time');
      assert.equal(actDlg.fields.find((f: any) => f.id === 'tr-act-end')?.type, 'time');
      formValues = {
        'tr-act-name': '无日期 Day 3 活动',
        'tr-act-date': '',
        'tr-act-start': '09:20',
        'tr-act-end': '09:50',
        'tr-act-kind': 'sight',
      };
      await actDlg.on();
      const saveCall = calls.at(-1);
      assert.equal(saveCall?.path, '/api/plugins/travel/stop');
      assert.equal(saveCall?.body.dayIndex, 3, 'undated Day 3 activity must save into Day 3');
      assert.equal(saveCall?.body.date, undefined);

      // Clicking delete plan MUST NOT immediately call /trip-delete; it opens a confirmation dialog first!
      const callsBeforeDeleteClick = calls.length;
      bindings.actions.confirmDeleteCurrentPlan();
      assert.equal(calls.length, callsBeforeDeleteClick, 'single click must NOT delete plan without confirmation');
      const delDlg = dialogs.at(-1);
      assert.ok(delDlg && delDlg.title.includes('无日期旧方案'));
      await delDlg.on();
      assert.equal(calls.at(-1)?.path, '/api/plugins/travel/trip-delete');
      assert.deepEqual(calls.at(-1)?.body, { topicId: h.topic.id, tripId: trip2Id });
    } finally {
      ac.abort();
      g.S = prevS;
      g.HL = prevHL;
      g.VM = prevVM;
      g.val = prevVal;
      g.render = prevRender;
      g.toast = prevToast;
      g.window = prevWin;
      g.document = prevDoc;
    }

    // 3b. Verify components.js timeline rendering for instant 08:00 node + short non-overlapping 09:20-09:50 & 10:00-10:15 + syncModal has NO delete button
    const prevPDL = (globalThis as any).PDL_COMPONENTS;
    const prevH = (globalThis as any).h;
    (globalThis as any).PDL_COMPONENTS = {};
    (globalThis as any).h = undefined;
    try {
      const compCode = readFileSync(new URL('../console/components.js', import.meta.url), 'utf8');
      new Function(compCode)();
      const tlHtml = (globalThis as any).PDL_COMPONENTS['plugin:travel/scheduleTimeline']({
        bundle: {
          trip: { id: trip1Id, title: '时间轴测试' },
          days: [{ dayIndex: 0, date: '2026-12-20', title: '筹备' }],
          stops: [
            { id: 's_node', dayIndex: 0, kind: 'prep', name: '08:00 抢票节点', startTime: '08:00', endTime: '08:00', status: 'planned' },
            { id: 's_a', dayIndex: 0, kind: 'sight', name: '短任务A', startTime: '09:20', endTime: '09:50', status: 'planned' },
            { id: 's_b', dayIndex: 0, kind: 'sight', name: '短任务B', startTime: '10:00', endTime: '10:15', status: 'planned' },
          ],
          legs: [],
          prepItems: [],
        },
        visibleDays: [{ dayIndex: 0, date: '2026-12-20', title: '筹备' }],
        selectedStopId: 's_node',
        detailStop: { id: 's_node', dayIndex: 0, kind: 'prep', name: '08:00 抢票节点', startTime: '08:00', endTime: '08:00', status: 'planned' },
        collapseEmptyHours: false,
      });
      assert.match(tlHtml, /class="tr-tl-bar instant[\s\S]*?data-instant="true"/);
      assert.doesNotMatch(tlHtml, /width:66\.67%/, '08:00 instant point must NOT draw to midnight');
      assert.match(tlHtml, /left:38\.89%;width:2\.08%/, '09:20-09:50 must preserve exact 2.08% time width');
      assert.match(tlHtml, /left:41\.67%;width:1\.04%/, '10:00-10:15 must preserve exact 1.04% time width');
      assert.match(tlHtml, /id="tr-sd-start"[^>]*type="time"/, 'detail start input must use type="time"');
      assert.match(tlHtml, /id="tr-sd-end"[^>]*type="time"/, 'detail end input must use type="time"');

      const syncHtml = (globalThis as any).PDL_COMPONENTS['plugin:travel/syncModal']({
        topicId: h.topic.id,
        bundle: { trip: { id: trip1Id, title: '测试', defaultProvider: 'amap' } },
        activeMapProvider: 'amap',
      });
      assert.doesNotMatch(syncHtml, /deleteCurrentPlan|删除当前方案/, 'sync modal must NOT contain one-click plan delete');
    } finally {
      (globalThis as any).PDL_COMPONENTS = prevPDL;
      (globalThis as any).h = prevH;
    }
  } finally {
    h.cleanup();
  }
});

test('travel 0.3.0 r3 regressions: prep on departure/return keeps anchors, real stops promote prep-only date to travel day with legs, and 1-minute spans share lane without inflation', async () => {
  const h = createHarness({});
  try {
    const caller = { topicId: h.topic.id };

    // 1. Day 1 (12-31, origin only), Day 2 (01-01, sight), Day 3 (01-02, return only):
    // adding prep on 12-31 and 01-02 MUST NOT pull origin/return anchors onto Day 2!
    const t1 = await h.ops.get('travel.trip_upsert').run(
      {
        title: '锚点保稳回归',
        region: 'cn',
        defaultProvider: 'amap',
        primaryMode: 'driving',
        startDate: '2026-12-31',
        endDate: '2027-01-02',
        origin: { name: '西安北站', city: '西安', timezone: 'Asia/Shanghai', coord: { lat: 34.376, lng: 108.939, crs: 'gcj02' } },
      },
      caller,
    );
    const trip1Id = t1.trip.id;
    await h.ops.get('travel.day_upsert').run({ tripId: trip1Id, dayIndex: 1, date: '2026-12-31', title: '出发日' }, caller);
    await h.ops.get('travel.day_upsert').run({ tripId: trip1Id, dayIndex: 2, date: '2027-01-01', title: '游玩日' }, caller);
    await h.ops.get('travel.day_upsert').run({ tripId: trip1Id, dayIndex: 3, date: '2027-01-02', title: '返程日' }, caller);
    await h.ops.get('travel.stop_upsert').run(
      { tripId: trip1Id, dayIndex: 2, kind: 'sight', name: '华山景区', coord: { lat: 34.477, lng: 110.077, crs: 'gcj02' } },
      caller,
    );
    await h.ops.get('travel.stop_upsert').run(
      { tripId: trip1Id, date: '2026-12-31', kind: 'prep', name: '出发前查证件', startTime: '07:30', endTime: '07:30' },
      caller,
    );
    await h.ops.get('travel.stop_upsert').run(
      { tripId: trip1Id, date: '2027-01-02', kind: 'prep', name: '返程前打包退房', startTime: '09:00', endTime: '09:30' },
      caller,
    );
    const b1 = await h.ops.get('travel.trip_get').run({ tripId: trip1Id }, caller);
    assert.equal(b1.stops.find((s: any) => s.kind === 'origin')?.dayIndex, 1, 'origin anchor must stay on Day 1 (12-31)');
    assert.equal(b1.stops.find((s: any) => s.kind === 'return')?.dayIndex, 3, 'return anchor must stay on Day 3 (01-02)');

    // 2a. Date 2027-01-01 starts with a prep activity (dayIndex <= 0), then gets 2 real sightseeing stops with coords:
    // day MUST promote to dayIndex >= 1 (picking free gap dayIndex=2), carrying the prep stop, appearing in route & generating legs!
    const t2 = await h.ops.get('travel.trip_upsert').run(
      {
        createNew: true,
        title: '筹备日升级为行程日（有空隙编号）',
        region: 'cn',
        defaultProvider: 'amap',
        primaryMode: 'driving',
        startDate: '2026-12-31',
        endDate: '2027-01-02',
        origin: { name: '西安北站', city: '西安', timezone: 'Asia/Shanghai', coord: { lat: 34.376, lng: 108.939, crs: 'gcj02' } },
      },
      caller,
    );
    const trip2Id = t2.trip.id;
    await h.ops.get('travel.day_upsert').run({ tripId: trip2Id, dayIndex: 1, date: '2026-12-31', title: 'D1' }, caller);
    await h.ops.get('travel.day_upsert').run({ tripId: trip2Id, dayIndex: 3, date: '2027-01-02', title: 'D3' }, caller);
    const p2 = await h.ops.get('travel.stop_upsert').run(
      { tripId: trip2Id, date: '2027-01-01', kind: 'prep', name: '确认次日门票', startTime: '07:00', endTime: '07:00' },
      caller,
    );
    assert.ok(p2.stop.dayIndex <= 0, 'prep-only date initially allocates dayIndex <= 0');

    const s2a = await h.ops.get('travel.stop_upsert').run(
      { tripId: trip2Id, date: '2027-01-01', kind: 'sight', name: '兵马俑', coord: { lat: 34.3841, lng: 109.2785, crs: 'gcj02' } },
      caller,
    );
    const s2b = await h.ops.get('travel.stop_upsert').run(
      { tripId: trip2Id, date: '2027-01-01', kind: 'sight', name: '华清宫', coord: { lat: 34.3646, lng: 109.2116, crs: 'gcj02' } },
      caller,
    );
    assert.equal(s2a.stop.dayIndex, 2, 'real stop on prep-only gap date must promote day to Day 2');
    assert.equal(s2b.stop.dayIndex, 2);
    const b2BeforeRecompute = await h.ops.get('travel.trip_get').run({ tripId: trip2Id }, caller);
    assert.equal(
      b2BeforeRecompute.stops.find((s: any) => s.id === p2.stop.id)?.dayIndex,
      2,
      'earlier prep stop must migrate with promoted day to Day 2',
    );
    assert.equal(
      b2BeforeRecompute.days.filter((d: any) => d.date === '2027-01-01').length,
      1,
      'must not duplicate 2027-01-01 day row',
    );
    const rec2 = await h.ops.get('travel.recompute_routes').run({ tripId: trip2Id, refreshWeather: false }, caller);
    assert.ok(rec2.recomputedLegs >= 3, `expected >= 3 connected legs after promotion, got ${rec2.recomputedLegs}`);
    assert.equal(rec2.bundle.stops.find((s: any) => s.kind === 'origin')?.dayIndex, 1);
    assert.equal(rec2.bundle.stops.find((s: any) => s.kind === 'return')?.dayIndex, 3);

    // 2b. No dayIndex gap (Day 1 = 12-31, Day 2 = 01-02): prep on 01-01 then sight on 01-01 promotes to Day 3,
    // and chronological travel-day order STILL keeps origin on Day 1 (12-31), return on Day 2 (01-02), and connects D1 -> D3 -> D2!
    const t3 = await h.ops.get('travel.trip_upsert').run(
      {
        createNew: true,
        title: '筹备日升级（无空隙编号按日期排序）',
        region: 'cn',
        defaultProvider: 'amap',
        primaryMode: 'driving',
        startDate: '2026-12-31',
        endDate: '2027-01-02',
        origin: { name: '西安北站', city: '西安', timezone: 'Asia/Shanghai', coord: { lat: 34.376, lng: 108.939, crs: 'gcj02' } },
      },
      caller,
    );
    const trip3Id = t3.trip.id;
    await h.ops.get('travel.day_upsert').run({ tripId: trip3Id, dayIndex: 1, date: '2026-12-31', title: 'D1' }, caller);
    await h.ops.get('travel.day_upsert').run({ tripId: trip3Id, dayIndex: 2, date: '2027-01-02', title: 'D2' }, caller);
    await h.ops.get('travel.stop_upsert').run(
      { tripId: trip3Id, date: '2027-01-01', kind: 'prep', name: '提前订票', startTime: '08:00', endTime: '08:00' },
      caller,
    );
    const s3 = await h.ops.get('travel.stop_upsert').run(
      { tripId: trip3Id, date: '2027-01-01', kind: 'sight', name: '大雁塔', coord: { lat: 34.2196, lng: 108.9647, crs: 'gcj02' } },
      caller,
    );
    assert.equal(s3.stop.dayIndex, 3);
    const rec3 = await h.ops.get('travel.recompute_routes').run({ tripId: trip3Id, refreshWeather: false }, caller);
    assert.equal(rec3.bundle.stops.find((s: any) => s.kind === 'origin')?.dayIndex, 1, 'origin stays on 12-31 (Day 1)');
    assert.equal(rec3.bundle.stops.find((s: any) => s.kind === 'return')?.dayIndex, 2, 'return stays on 01-02 (Day 2)');
    assert.ok(rec3.recomputedLegs >= 2, `expected >= 2 legs connecting 12-31 -> 01-01 -> 01-02, got ${rec3.recomputedLegs}`);

    // 3. Adjacent 1-minute spans (10:30-10:31 & 10:31-10:32) MUST render at exact 0.07% width on the SAME lane (top:6px)
    // and routePanel MUST render promoted dates in chronological order (12-31 -> 01-01 -> 01-02)
    const prevPDL = (globalThis as any).PDL_COMPONENTS;
    const prevH = (globalThis as any).h;
    (globalThis as any).PDL_COMPONENTS = {};
    (globalThis as any).h = undefined;
    try {
      const compCode = readFileSync(new URL('../console/components.js', import.meta.url), 'utf8');
      const cssCode = readFileSync(new URL('../console/components.css', import.meta.url), 'utf8');
      new Function(compCode)();

      const tlHtml = (globalThis as any).PDL_COMPONENTS['plugin:travel/scheduleTimeline']({
        bundle: {
          trip: { id: trip1Id, title: '1分钟区间回归' },
          days: [{ dayIndex: 1, date: '2026-12-31', title: 'D1' }],
          stops: [
            { id: 'm1', dayIndex: 1, kind: 'sight', name: '1分钟甲', startTime: '10:30', endTime: '10:31', status: 'planned' },
            { id: 'm2', dayIndex: 1, kind: 'sight', name: '1分钟乙', startTime: '10:31', endTime: '10:32', status: 'planned' },
          ],
          legs: [],
          prepItems: [],
        },
        visibleDays: [{ dayIndex: 1, date: '2026-12-31', title: 'D1' }],
        collapseEmptyHours: false,
      });
      assert.match(tlHtml, /left:43\.75%;width:0\.07%;top:10px;/, '10:30-10:31 must render at exact 0.07% width on lane 0');
      assert.match(tlHtml, /left:43\.82%;width:0\.07%;top:10px;/, 'adjacent non-overlapping 10:31-10:32 keeps exact 0.07% bar width and shares lane 0');
      assert.doesNotMatch(tlHtml, /width:0\.35%/, '1-minute span must NOT be inflated to 5 minutes (0.35%)');
      assert.doesNotMatch(tlHtml, /tr-tl-side-label/, 'duration bars must never render outside side labels');
      assert.match(tlHtml, /data-stop-id="m1"\s+data-label-mode="hidden"\s+title="1分钟甲 \(10:30~10:31\)"/, 'ultra-narrow 1-minute span hides inner text while keeping full tooltip');
      assert.match(cssCode, /\.tr-tl-bar\s*\{[^}]*min-width:\s*0;[^}]*padding:\s*0;[^}]*border:\s*0;/s, 'CSS .tr-tl-bar must not enforce padding/border min-width floor');

      const routeHtml = (globalThis as any).PDL_COMPONENTS['plugin:travel/routePanel']({
        bundle: rec3.bundle,
        visibleDays: rec3.bundle.days,
      });
      const idx1231 = routeHtml.indexOf('12-31');
      const idx0101 = routeHtml.indexOf('01-01');
      const idx0102 = routeHtml.indexOf('01-02');
      assert.ok(idx1231 >= 0 && idx0101 > idx1231 && idx0102 > idx0101, 'routePanel must order promoted travel days chronologically (12-31 -> 01-01 -> 01-02)');
      assert.match(routeHtml, /大雁塔/, 'promoted travel stop must appear in routePanel');
    } finally {
      (globalThis as any).PDL_COMPONENTS = prevPDL;
      (globalThis as any).h = prevH;
    }
  } finally {
    h.cleanup();
  }
});

test('travel 0.3.0 r4 unified day rules: partially-dated plan keeps anchors/legs, phone exports & nav follow chronological order, and day_upsert merges same-date prep into single row', async () => {
  const h = createHarness({});
  try {
    const caller = { topicId: h.topic.id };

    // 1. Partially-dated plan: Day 1 (12-31), Day 2 (undated, mid-stop), Day 3 (01-02).
    // Adding prep on 01-02 MUST keep return anchor on Day 3 and preserve BOTH legs (1->2 and 2->3)!
    const t1 = await h.ops.get('travel.trip_upsert').run(
      {
        title: '部分日期留空保稳',
        region: 'cn',
        defaultProvider: 'amap',
        primaryMode: 'drive',
        startDate: '2026-12-31',
        endDate: '2027-01-02',
        origin: { name: '华山北站', city: '渭南', timezone: 'Asia/Shanghai', coord: { lat: 34.517, lng: 110.089, crs: 'gcj02' } },
      },
      caller,
    );
    const trip1Id = t1.trip.id;
    await h.ops.get('travel.day_upsert').run({ tripId: trip1Id, dayIndex: 1, date: '2026-12-31', title: '出发' }, caller);
    await h.ops.get('travel.day_upsert').run({ tripId: trip1Id, dayIndex: 2, title: '第二天无日期' }, caller);
    await h.ops.get('travel.day_upsert').run({ tripId: trip1Id, dayIndex: 3, date: '2027-01-02', title: '返程' }, caller);
    await h.ops.get('travel.stop_upsert').run(
      { tripId: trip1Id, dayIndex: 2, kind: 'sight', name: '第二天中途站', coord: { lat: 34.477, lng: 110.077, crs: 'gcj02' } },
      caller,
    );
    const rec1Before = await h.ops.get('travel.recompute_routes').run({ tripId: trip1Id, refreshWeather: false }, caller);
    assert.equal(rec1Before.bundle.stops.find((s: any) => s.kind === 'return')?.dayIndex, 3);
    assert.equal(rec1Before.bundle.legs.length, 2, 'must have origin->mid and mid->return');

    await h.ops.get('travel.stop_upsert').run(
      { tripId: trip1Id, date: '2027-01-02', kind: 'prep', name: '返程前打包', startTime: '08:00', endTime: '08:00' },
      caller,
    );
    const rec1After = await h.ops.get('travel.recompute_routes').run({ tripId: trip1Id, refreshWeather: false }, caller);
    assert.equal(rec1After.bundle.stops.find((s: any) => s.kind === 'origin')?.dayIndex, 1, 'origin must stay on Day 1');
    assert.equal(rec1After.bundle.stops.find((s: any) => s.kind === 'return')?.dayIndex, 3, 'return must stay on Day 3 (not shift to undated Day 2)');
    assert.equal(rec1After.bundle.legs.length, 2, 'must keep BOTH legs (1->2 and 2->3) after adding prep');
    const stopById1 = new Map<string, any>(rec1After.bundle.stops.map((s: any) => [s.id, s]));
    const legPairs1 = rec1After.bundle.legs.map((l: any) => [stopById1.get(l.fromStopId)?.dayIndex, stopById1.get(l.toStopId)?.dayIndex]);
    assert.deepEqual(legPairs1, [[1, 2], [2, 3]]);

    // 2. Inserted middle date with no dayIndex gap: Day 1 (12-31), Day 2 (01-02), inserted 01-01 -> Day 3.
    // ALL phone nav links & exports (Amap, Google, KML, GPX, Markdown) MUST follow [1, 3, 2] (12-31 -> 01-01 -> 01-02)!
    const t2 = await h.ops.get('travel.trip_upsert').run(
      {
        createNew: true,
        title: '插入中间日导出顺序统一',
        region: 'cn',
        defaultProvider: 'amap',
        primaryMode: 'drive',
        startDate: '2026-12-31',
        endDate: '2027-01-02',
        origin: { name: '华山北站', city: '渭南', timezone: 'Asia/Shanghai', coord: { lat: 34.517, lng: 110.089, crs: 'gcj02' } },
      },
      caller,
    );
    const trip2Id = t2.trip.id;
    await h.ops.get('travel.day_upsert').run({ tripId: trip2Id, dayIndex: 1, date: '2026-12-31', title: '出发' }, caller);
    await h.ops.get('travel.day_upsert').run({ tripId: trip2Id, dayIndex: 2, date: '2027-01-02', title: '返程' }, caller);
    await h.ops.get('travel.stop_upsert').run(
      { tripId: trip2Id, dayIndex: 1, kind: 'sight', name: '首日集合点', coord: { lat: 34.505, lng: 110.085, crs: 'gcj02' } },
      caller,
    );
    await h.ops.get('travel.stop_upsert').run(
      { tripId: trip2Id, dayIndex: 2, kind: 'food', name: '末日返程前午餐', coord: { lat: 34.492, lng: 110.081, crs: 'gcj02' } },
      caller,
    );
    const insertedMid = await h.ops.get('travel.stop_upsert').run(
      { tripId: trip2Id, date: '2027-01-01', kind: 'sight', name: '插入日期游客中心', coord: { lat: 34.477, lng: 110.077, crs: 'gcj02' } },
      caller,
    );
    assert.equal(insertedMid.stop.dayIndex, 3);
    await h.ops.get('travel.recompute_routes').run({ tripId: trip2Id, refreshWeather: false }, caller);
    const synced2 = await h.ops.get('travel.sync_phone').run({ tripId: trip2Id }, caller);
    const amapDayOrder = synced2.sync.amapDayUrls.map((u: any) => u.dayIndex);
    const googleDayOrder = synced2.sync.googleDayUrls.map((u: any) => u.dayIndex);
    assert.deepEqual(amapDayOrder, [1, 3, 2], 'Amap day nav links must follow date order [1, 3, 2]');
    assert.deepEqual(googleDayOrder, [1, 3, 2], 'Google day nav links must follow date order [1, 3, 2]');

    const kmlText = readFileSync(join(h.topic.dir, synced2.sync.kmlFile), 'utf8');
    const kmlDays = [...kmlText.matchAll(/<Folder>\s*<name>Day (\d+)/g)].map((m) => Number(m[1]));
    assert.deepEqual(kmlDays, [1, 3, 2], 'KML folders must follow date order [1, 3, 2]');

    const gpxText = readFileSync(join(h.topic.dir, synced2.sync.gpxFile), 'utf8');
    const gpxTrkDays = [...gpxText.matchAll(/<trk>\s*<name>Day (\d+)/g)].map((m) => Number(m[1]));
    assert.deepEqual(gpxTrkDays, [1, 3, 2], 'GPX tracks must follow date order [1, 3, 2]');
    const gpxWptDays = [...gpxText.matchAll(/<wpt[\s\S]*?<name>D(\d+) /g)].map((m) => Number(m[1]));
    assert.deepEqual(Array.from(new Set(gpxWptDays)), [1, 3, 2], 'GPX waypoints must follow date order [1, 3, 2]');

    const mdText = readFileSync(join(h.topic.dir, synced2.sync.itineraryFile), 'utf8');
    const mdDates = [...mdText.matchAll(/^### Day \d+ \((\d{4}-\d{2}-\d{2})\)/gm)].map((m) => m[1]);
    assert.deepEqual(mdDates, ['2026-12-31', '2027-01-01', '2027-01-02'], 'Markdown itinerary must follow chronological date order');

    // 3. Prep first on 2027-01-01 -> day_upsert(Day 2, date=2027-01-01) -> stop_upsert(date=2027-01-01, kind=sight):
    // MUST merge Day 0 prep into Day 2 and keep ONLY ONE 2027-01-01 row ([2]) across DB & schedule!
    const t3 = await h.ops.get('travel.trip_upsert').run(
      {
        createNew: true,
        title: '同日筹备与补录合并',
        region: 'cn',
        defaultProvider: 'amap',
        primaryMode: 'drive',
        startDate: '2026-12-31',
        endDate: '2027-01-02',
        origin: { name: '华山北站', city: '渭南', timezone: 'Asia/Shanghai', coord: { lat: 34.517, lng: 110.089, crs: 'gcj02' } },
      },
      caller,
    );
    const trip3Id = t3.trip.id;
    await h.ops.get('travel.day_upsert').run({ tripId: trip3Id, dayIndex: 1, date: '2026-12-31', title: 'D1' }, caller);
    await h.ops.get('travel.day_upsert').run({ tripId: trip3Id, dayIndex: 3, date: '2027-01-02', title: 'D3' }, caller);
    const p3 = await h.ops.get('travel.stop_upsert').run(
      { tripId: trip3Id, date: '2027-01-01', kind: 'prep', name: '抢元旦索道票', startTime: '07:00', endTime: '07:00' },
      caller,
    );
    assert.equal(p3.stop.dayIndex, 0);

    await h.ops.get('travel.day_upsert').run({ tripId: trip3Id, dayIndex: 2, date: '2027-01-01', title: '华山登山' }, caller);
    const s3 = await h.ops.get('travel.stop_upsert').run(
      { tripId: trip3Id, date: '2027-01-01', kind: 'sight', name: '华山西峰', startTime: '09:30', endTime: '14:00', coord: { lat: 34.477, lng: 110.077, crs: 'gcj02' } },
      caller,
    );
    assert.equal(s3.stop.dayIndex, 2, 'dated sight after day_upsert(Day 2) must save into Day 2 (never create Day 3/4)');
    const b3 = await h.ops.get('travel.trip_get').run({ tripId: trip3Id }, caller);
    assert.deepEqual(
      b3.days.filter((d: any) => d.date === '2027-01-01').map((d: any) => d.dayIndex),
      [2],
      'must keep exactly ONE row ([2]) for 2027-01-01',
    );
    assert.equal(
      b3.stops.find((s: any) => s.id === p3.stop.id)?.dayIndex,
      2,
      'earlier prep stop must be merged into Day 2',
    );

    // Verify components.js renders partially-dated plan without spurious gap & renders 01-01 as a SINGLE row
    const prevPDL = (globalThis as any).PDL_COMPONENTS;
    const prevH = (globalThis as any).h;
    (globalThis as any).PDL_COMPONENTS = {};
    (globalThis as any).h = undefined;
    try {
      const compCode = readFileSync(new URL('../console/components.js', import.meta.url), 'utf8');
      new Function(compCode)();
      const route1Html = (globalThis as any).PDL_COMPONENTS['plugin:travel/routePanel']({
        bundle: rec1After.bundle,
        visibleDays: rec1After.bundle.days,
      });
      const i1 = route1Html.indexOf('D1 · 12-31');
      const i2 = route1Html.indexOf('Day 2');
      const i3 = route1Html.indexOf('D3 · 01-02');
      assert.ok(i1 >= 0 && i2 > i1 && i3 > i2, 'routePanel must preserve [D1, Day 2, D3] on partially-dated plan');

      const tl1Html = (globalThis as any).PDL_COMPONENTS['plugin:travel/scheduleTimeline']({
        bundle: rec1After.bundle,
        visibleDays: rec1After.bundle.days,
      });
      assert.doesNotMatch(tl1Html, /tr-tl-gap/, 'undated Day 2 between 12-31 and 01-02 must NOT render a bogus gap collapse row');

      const tl3Html = (globalThis as any).PDL_COMPONENTS['plugin:travel/scheduleTimeline']({
        bundle: b3,
        visibleDays: b3.days,
      });
      const jan1Matches = tl3Html.match(/<span class="tr-tl-day-date">01-01<\/span>/g) || [];
      assert.equal(jan1Matches.length, 1, 'scheduleTimeline must render strictly 1 row for 01-01');
      assert.match(tl3Html, /抢元旦索道票/);
      assert.match(tl3Html, /华山西峰/);
    } finally {
      (globalThis as any).PDL_COMPONENTS = prevPDL;
      (globalThis as any).h = prevH;
    }
  } finally {
    h.cleanup();
  }
});

test('travel 0.3.0 r5 regressions: reschedule prunes obsolete auto legs before direct sync_phone (preserving manual legs), mapData pin order matches route order, and formal-day date conflict rejects cleanly', async () => {
  const h = createHarness({});
  try {
    const caller = { topicId: h.topic.id };

    // 1. Existing legs -> reschedule Day 2 after Day 3 ([1,2,3,4] -> [1,3,2,4]) -> direct sync_phone WITHOUT recompute:
    // MUST prune obsolete cross-day auto legs, preserve manual legs, and export chronological [1->3, 3->2, 2->4] links!
    const t1 = await h.ops.get('travel.trip_upsert').run(
      {
        title: '改期直同步回归',
        region: 'cn',
        defaultProvider: 'amap',
        primaryMode: 'drive',
        startDate: '2026-12-31',
        endDate: '2027-01-04',
        origin: { name: '出发车站', city: '西安', timezone: 'Asia/Shanghai', coord: { lat: 34.376, lng: 108.939, crs: 'gcj02' } },
        returnPoint: { name: '返程车站', city: '西安', timezone: 'Asia/Shanghai', coord: { lat: 34.277, lng: 108.962, crs: 'gcj02' } },
      },
      caller,
    );
    const trip1Id = t1.trip.id;
    await h.ops.get('travel.day_upsert').run({ tripId: trip1Id, dayIndex: 1, date: '2026-12-31', title: 'D1' }, caller);
    await h.ops.get('travel.day_upsert').run({ tripId: trip1Id, dayIndex: 2, date: '2027-01-01', title: 'D2' }, caller);
    await h.ops.get('travel.day_upsert').run({ tripId: trip1Id, dayIndex: 3, date: '2027-01-02', title: 'D3' }, caller);
    await h.ops.get('travel.day_upsert').run({ tripId: trip1Id, dayIndex: 4, date: '2027-01-04', title: 'D4' }, caller);
    const sA = await h.ops.get('travel.stop_upsert').run(
      { tripId: trip1Id, dayIndex: 2, kind: 'sight', name: '甲游客中心', coord: { lat: 34.477, lng: 110.077, crs: 'gcj02' } },
      caller,
    );
    const sA2 = await h.ops.get('travel.stop_upsert').run(
      { tripId: trip1Id, dayIndex: 2, kind: 'food', name: '甲午餐点', coord: { lat: 34.481, lng: 110.082, crs: 'gcj02' } },
      caller,
    );
    await h.ops.get('travel.stop_upsert').run(
      { tripId: trip1Id, dayIndex: 3, kind: 'sight', name: '乙观景台', coord: { lat: 34.517, lng: 110.089, crs: 'gcj02' } },
      caller,
    );
    // Add an intra-day manual leg on Day 2 to confirm rescheduling preserves manual legs!
    await h.ops.get('travel.leg_upsert').run(
      {
        tripId: trip1Id,
        dayIndex: 2,
        fromStopId: sA.stop.id,
        toStopId: sA2.stop.id,
        mode: 'walk',
        distanceMeters: 600,
        durationSeconds: 480,
        manualOverride: true,
      },
      caller,
    );
    const recBefore = await h.ops.get('travel.recompute_routes').run({ tripId: trip1Id, refreshWeather: false }, caller);
    assert.ok(recBefore.bundle.legs.length >= 4, 'expected 3 cross-day auto legs + 1 manual intra-day leg');

    // Move Day 2 to 2027-01-03 (after Day 3 = 2027-01-02)
    const afterReschedule = await h.ops.get('travel.day_upsert').run(
      { tripId: trip1Id, dayIndex: 2, date: '2027-01-03', title: 'D2-延期' },
      caller,
    );
    assert.deepEqual(
      afterReschedule.days.map((d: any) => d.dayIndex),
      [1, 3, 2, 4],
      'bundle.days must follow canonical rescheduled order [1, 3, 2, 4]',
    );
    assert.equal(
      afterReschedule.legs.filter((l: any) => !l.manualOverride).length,
      0,
      'all obsolete cross-day auto legs must be pruned immediately upon rescheduling',
    );
    assert.equal(
      afterReschedule.legs.filter((l: any) => l.manualOverride).length,
      1,
      'existing manual leg must be preserved across rescheduling',
    );

    // Direct sync_phone WITHOUT recompute_routes MUST export fresh chronological links starting from 出发车站 -> 乙观景台!
    const directSync = await h.ops.get('travel.sync_phone').run({ tripId: trip1Id }, caller);
    assert.match(directSync.sync.amapDayUrls[0].label, /出发车站 → 乙观景台/, 'first Amap link must start from origin -> Day 3');
    assert.match(directSync.sync.googleDayUrls[0].label, /出发车站 → 乙观景台/, 'first Google link must start from origin -> Day 3');
    assert.equal(directSync.sync.amapDayUrls[0].dayIndex, 3);
    assert.equal(directSync.sync.amapDayUrls[1].dayIndex, 2);
    assert.match(directSync.sync.amapDayUrls[1].label, /乙观景台 → 甲游客中心/, 'second link must connect Day 3 -> rescheduled Day 2');
    assert.equal(directSync.sync.amapDayUrls[directSync.sync.amapDayUrls.length - 1].dayIndex, 4);
    assert.match(directSync.sync.amapDayUrls[directSync.sync.amapDayUrls.length - 1].label, /甲午餐点 → 返程车站/);

    // 2. Map pin order in /api/plugins/travel/board MUST match canonical route order ([D1, D3(01-01), D2(01-02)])!
    const t2 = await h.ops.get('travel.trip_upsert').run(
      {
        createNew: true,
        title: '地图标号与路线一致',
        region: 'cn',
        defaultProvider: 'amap',
        primaryMode: 'drive',
        startDate: '2026-12-31',
        endDate: '2027-01-02',
        origin: { name: '华山北站', city: '渭南', timezone: 'Asia/Shanghai', coord: { lat: 34.517, lng: 110.089, crs: 'gcj02' } },
      },
      caller,
    );
    const trip2Id = t2.trip.id;
    await h.ops.get('travel.day_upsert').run({ tripId: trip2Id, dayIndex: 1, date: '2026-12-31', title: 'D1' }, caller);
    await h.ops.get('travel.day_upsert').run({ tripId: trip2Id, dayIndex: 2, date: '2027-01-02', title: 'D2' }, caller);
    await h.ops.get('travel.stop_upsert').run(
      { tripId: trip2Id, dayIndex: 1, kind: 'sight', name: '首日集合点', coord: { lat: 34.505, lng: 110.085, crs: 'gcj02' } },
      caller,
    );
    await h.ops.get('travel.stop_upsert').run(
      { tripId: trip2Id, dayIndex: 2, kind: 'food', name: '末日返程前午餐', coord: { lat: 34.492, lng: 110.081, crs: 'gcj02' } },
      caller,
    );
    await h.ops.get('travel.stop_upsert').run(
      { tripId: trip2Id, date: '2027-01-01', kind: 'sight', name: '插入日期游客中心', coord: { lat: 34.477, lng: 110.077, crs: 'gcj02' } },
      caller,
    );
    await h.ops.get('travel.recompute_routes').run({ tripId: trip2Id, refreshWeather: false }, caller);
    const board = await h.routes.get('GET /api/plugins/travel/board')!({
      query: new URLSearchParams({ topicId: h.topic.id, tripId: trip2Id }),
    }) as any;
    assert.equal(board.hasTrip, true);
    const pinNames = (board.mapData.stops as any[]).map((s) => `D${s.dayIndex}:${s.name}`);
    const idxInserted = pinNames.indexOf('D3:插入日期游客中心');
    const idxLastFood = pinNames.indexOf('D2:末日返程前午餐');
    assert.ok(idxInserted >= 0 && idxLastFood > idxInserted, `mapData.stops must order inserted 01-01 before 01-02, got ${JSON.stringify(pinNames)}`);

    // 3. Reassigning Day 3 to a date already occupied by formal Day 2 MUST fail and keep both days' stops & manual legs intact!
    assert.throws(
      () => h.ops.get('travel.day_upsert').run({ tripId: trip1Id, dayIndex: 3, date: '2027-01-03', title: '强行冲突' }, caller),
      /已被 Day 2 占用/,
    );
    const afterConflict = await h.ops.get('travel.trip_get').run({ tripId: trip1Id }, caller);
    assert.deepEqual(
      afterConflict.days.filter((d: any) => d.date === '2027-01-03').map((d: any) => d.dayIndex),
      [2],
      'occupied date must still belong solely to Day 2',
    );
    assert.equal(afterConflict.days.find((d: any) => d.dayIndex === 3)?.date, '2027-01-02', 'Day 3 date must remain unchanged');
    assert.equal(afterConflict.legs.filter((l: any) => l.manualOverride).length, 1, 'manual leg must remain intact after conflict');

    // 4. Retained cross-day manual leg -> swap/reorder days -> direct sync AND recompute-then-sync:
    // Manual leg record MUST stay intact for editing, while nav links (Amap/Google), KML, GPX, Markdown, and mapData.legs
    // MUST exclude the now-backward manual leg and connect 出发车站 -> 乙观景台 -> 甲游客中心 -> 返程车站!
    const t3 = await h.ops.get('travel.trip_upsert').run(
      {
        createNew: true,
        title: '保留手工跨日段的改期回归',
        region: 'cn',
        defaultProvider: 'amap',
        primaryMode: 'drive',
        startDate: '2026-12-30',
        endDate: '2027-01-03',
        origin: { name: '出发车站', city: '华阴', timezone: 'Asia/Shanghai', coord: { lat: 34.5817, lng: 110.0986, crs: 'gcj02' } },
        returnPoint: { name: '返程车站', city: '华阴', timezone: 'Asia/Shanghai', coord: { lat: 34.4817, lng: 110.0986, crs: 'gcj02' } },
      },
      caller,
    );
    const trip3Id = t3.trip.id;
    await h.ops.get('travel.day_upsert').run({ tripId: trip3Id, dayIndex: 1, date: '2026-12-30', title: 'D1' }, caller);
    await h.ops.get('travel.day_upsert').run({ tripId: trip3Id, dayIndex: 2, date: '2026-12-31', title: 'D2' }, caller);
    await h.ops.get('travel.day_upsert').run({ tripId: trip3Id, dayIndex: 3, date: '2027-01-01', title: 'D3' }, caller);
    await h.ops.get('travel.day_upsert').run({ tripId: trip3Id, dayIndex: 4, date: '2027-01-03', title: 'D4' }, caller);
    const firstStop = await h.ops.get('travel.stop_upsert').run(
      { tripId: trip3Id, dayIndex: 2, kind: 'sight', name: '甲游客中心', coord: { lat: 34.55, lng: 110.0986, crs: 'gcj02' } },
      caller,
    );
    const secondStop = await h.ops.get('travel.stop_upsert').run(
      { tripId: trip3Id, dayIndex: 3, kind: 'sight', name: '乙观景台', coord: { lat: 34.51, lng: 110.0986, crs: 'gcj02' } },
      caller,
    );
    const withManual = await h.ops.get('travel.leg_upsert').run(
      {
        tripId: trip3Id,
        dayIndex: 3,
        fromStopId: firstStop.stop.id,
        toStopId: secondStop.stop.id,
        mode: 'walk',
        distanceMeters: 5400,
        manualOverride: true,
      },
      caller,
    );
    const manualRecord = withManual.legs.find((l: any) => l.manualOverride);
    assert.ok(manualRecord);
    await h.ops.get('travel.recompute_routes').run({ tripId: trip3Id, refreshWeather: false }, caller);
    const beforeSwapSync = await h.ops.get('travel.sync_phone').run({ tripId: trip3Id }, caller);
    assert.match(beforeSwapSync.sync.amapDayUrls.find((u: any) => u.dayIndex === 3).label, /甲游客中心 → 乙观景台/);

    // Move Day 2 to 2027-01-02 (after Day 3 = 2027-01-01) so manual leg now runs backward!
    await h.ops.get('travel.day_upsert').run({ tripId: trip3Id, dayIndex: 2, date: '2027-01-02', title: 'D2-改期' }, caller);

    // 4a. Direct sync WITHOUT recompute
    const directAfterSwap = await h.ops.get('travel.sync_phone').run({ tripId: trip3Id }, caller);
    const savedDirect = await h.ops.get('travel.trip_get').run({ tripId: trip3Id }, caller);
    assert.deepEqual(savedDirect.legs.find((l: any) => l.id === manualRecord.id), manualRecord, 'manual leg must remain stored intact');
    for (const nav of [directAfterSwap.sync.amapDayUrls, directAfterSwap.sync.googleDayUrls]) {
      assert.match(nav[0].label, /出发车站 → 乙观景台/, 'direct sync must route origin -> Day 3 first');
      assert.ok(!nav.some((u: any) => u.label.includes('甲游客中心 → 乙观景台')), 'direct sync must never emit backward manual leg');
    }
    const directKml = readFileSync(join(h.topic.dir, directAfterSwap.sync.kmlFile), 'utf8');
    assert.ok(!/<name>甲游客中心 → 乙观景台 \(/.test(directKml), 'KML must not include obsolete backward manual leg');
    const directBoard = await h.routes.get('GET /api/plugins/travel/board')!({
      query: new URLSearchParams({ topicId: h.topic.id, tripId: trip3Id }),
    }) as any;
    assert.ok(!directBoard.mapData.legs.some((l: any) => l.id === manualRecord.id), 'mapData.legs must exclude backward manual leg');

    // 4b. Recompute AND THEN sync
    await h.ops.get('travel.recompute_routes').run({ tripId: trip3Id, refreshWeather: false }, caller);
    const recomputedSync = await h.ops.get('travel.sync_phone').run({ tripId: trip3Id }, caller);
    const savedRecomputed = await h.ops.get('travel.trip_get').run({ tripId: trip3Id }, caller);
    assert.deepEqual(savedRecomputed.legs.find((l: any) => l.id === manualRecord.id), manualRecord, 'manual leg must still stay stored after recompute');
    for (const nav of [recomputedSync.sync.amapDayUrls, recomputedSync.sync.googleDayUrls]) {
      assert.match(nav[0].label, /出发车站 → 乙观景台/, 'post-recompute sync must route origin -> Day 3 first');
      assert.match(nav[1].label, /乙观景台 → 甲游客中心/);
      assert.match(nav[2].label, /甲游客中心 → 返程车站/);
      assert.ok(!nav.some((u: any) => u.label.includes('甲游客中心 → 乙观景台')), 'post-recompute sync must never emit backward manual leg');
    }
    const recomputedKml = readFileSync(join(h.topic.dir, recomputedSync.sync.kmlFile), 'utf8');
    assert.ok(!/<name>甲游客中心 → 乙观景台 \(/.test(recomputedKml), 'post-recompute KML must not include obsolete backward manual leg');
  } finally {
    h.cleanup();
  }
});

test('travel 0.3.1 UX: wide zoomable 24h timeline with staggered readable short bars + map viewportKey & intra-range leg filtering for date-range auto-fit', async () => {
  const prevPDL = (globalThis as any).PDL_COMPONENTS;
  const prevH = (globalThis as any).h;
  (globalThis as any).PDL_COMPONENTS = {};
  (globalThis as any).h = undefined;
  try {
    const compCode = readFileSync(new URL('../console/components.js', import.meta.url), 'utf8');
    const mapHtml = readFileSync(new URL('../web/map.html', import.meta.url), 'utf8');
    new Function(compCode)();

    // 1. Dense Huashan-like day: 100px/h default (2488px canvas), roomy track (>=76px), exact proportional bar widths,
    // outside labels for short spans, staggered multi-row layout instead of crushing all into 1 row, and zoom buttons!
    const denseHtml = (globalThis as any).PDL_COMPONENTS['plugin:travel/scheduleTimeline']({
      bundle: {
        trip: { id: 'trip_huashan', title: '华山方案 B' },
        days: [{ dayIndex: 2, date: '2027-01-02', title: '登山日' }],
        stops: [
          { id: 's1', dayIndex: 2, kind: 'food', name: '华山玉泉宾馆 · 早餐', startTime: '07:20', endTime: '08:00', status: 'planned' },
          { id: 's2', dayIndex: 2, kind: 'sight', name: '玉泉院 · 古道起点', startTime: '08:10', endTime: '08:15', status: 'planned' },
          { id: 's3', dayIndex: 2, kind: 'transit_hub', name: '华山门 · 徒步检票', startTime: '08:30', endTime: '08:40', status: 'planned' },
          { id: 's4', dayIndex: 2, kind: 'sight', name: '北峰（云台峰）深度游览', startTime: '13:00', endTime: '16:00', status: 'planned' },
        ],
        legs: [],
        prepItems: [],
      },
      visibleDays: [{ dayIndex: 2, date: '2027-01-02', title: '登山日' }],
      hourPx: 100,
      collapseEmptyHours: false,
    });
    assert.match(denseHtml, /width:2488px;min-width:2488px/, 'default 100px/h canvas must be 2488px wide');
    assert.match(denseHtml, /data-initial-scroll-px="\d+"/, 'timeline main must expose initial horizontal scroll target');
    assert.match(denseHtml, /data-act="plugin:travel\/zoomTimelineIn"/);
    assert.match(denseHtml, /data-act="plugin:travel\/zoomTimelineOut"/);
    assert.doesNotMatch(denseHtml, /tr-tl-side-label/, 'all activity text stays inside colored bars (zero side labels)');
    assert.match(denseHtml, /left:34\.03%;width:0\.35%;top:10px;/, 'non-overlapping 5-min stop keeps exact 0.35% width on lane 0');
    assert.match(denseHtml, /left:35\.42%;width:0\.69%;top:10px;/, 'non-overlapping 10-min stop keeps exact 0.69% width on lane 0');
    assert.match(denseHtml, /data-stop-id="s2"\s+data-label-mode="hidden"/, '5-min stop hides text inside compact bar');
    assert.match(denseHtml, /left:54\.17%;width:12\.50%;top:10px;[\s\S]*?北峰（云台峰）深度游览/, 'wide 3h stop renders title inside exact 12.50% bar on lane 0');
    assert.match(denseHtml, /class="tr-tl-track" style="height:76px"/, 'non-overlapping day stays compact at 76px track height');

    // 1b. Truly overlapping evening activities (18:30-21:00 and 20:00-21:30) MUST stack onto lane 0 and lane 1,
    // while non-overlapping late-evening short bar (21:08-21:12) shares lane 0 cleanly with exact 0.28% width!
    const lateHtml = (globalThis as any).PDL_COMPONENTS['plugin:travel/scheduleTimeline']({
      bundle: {
        trip: { id: 'trip_late', title: '晚间重叠分轨' },
        days: [{ dayIndex: 1, date: '2027-01-01', title: 'D1' }],
        stops: [
          { id: 'l1', dayIndex: 1, kind: 'food', name: '晚间长活动测试', startTime: '18:30', endTime: '21:00', status: 'planned' },
          { id: 'l2', dayIndex: 1, kind: 'sight', name: '晚间重叠活动', shortLabel: '参观', startTime: '20:00', endTime: '20:30', status: 'planned' },
          { id: 'l3', dayIndex: 1, kind: 'sight', name: '晚间短活动', startTime: '21:08', endTime: '21:12', status: 'planned' },
        ],
        legs: [],
        prepItems: [],
      },
      visibleDays: [{ dayIndex: 1, date: '2027-01-01', title: 'D1' }],
      hourPx: 100,
      collapseEmptyHours: false,
    });
    assert.match(lateHtml, /data-stop-id="l1"[\s\S]*?left:77\.08%;width:10\.42%;top:10px;/, '18:30-21:00 stays on lane 0');
    assert.match(lateHtml, /data-stop-id="l2"\s+data-label-mode="short"[\s\S]*?left:83\.33%;width:2\.08%;top:46px;[\s\S]*?<span class="tr-tl-bar-label">参观<\/span>/, 'overlapping 20:00-20:30 moves to lane 1 and displays custom shortLabel inside bar');
    assert.match(lateHtml, /data-stop-id="l3"\s+data-label-mode="hidden"[\s\S]*?left:88\.06%;width:0\.28%;top:10px;/, 'non-overlapping 21:08-21:12 keeps exact 4-min width on lane 0 with hidden text');
    assert.match(lateHtml, /class="tr-tl-track" style="height:92px"/, '2 overlapping lanes expand track height to 92px');

    // 2. Verify map.html auto-fit rules: only falls back to origin/return when filtered stops/legs are empty, and tracks viewportKey + stop signature
    assert.match(mapHtml, /if \(!pts\.length\) \{\s*if \(state\.mapData\?\.origin\?\.wgs84\)/s, 'fitSlippyBounds must NOT pull distant origin/return when filtered stops exist');
    assert.match(mapHtml, /lastViewportKey/, 'map.html must track viewportKey changes to re-fit');
    assert.match(mapHtml, /lastStopSig/, 'map.html must track visible stop signature changes to re-fit');
  } finally {
    (globalThis as any).PDL_COMPONENTS = prevPDL;
    (globalThis as any).h = prevH;
  }

  // 3. Verify view.mjs mapPayload viewportKey, intra-range leg filtering, and timeline zoom actions!
  const viewPath = new URL('../console/view.mjs', import.meta.url).href;
  const viewMod = (await import(viewPath)).default;
  const g = globalThis as any;
  const prevS = g.S;
  const prevHL = g.HL;
  const prevVM = g.VM;
  const prevRender = g.render;
  const prevWin = g.window;
  const prevDoc = g.document;
  try {
    g.S = { plug: {} };
    g.HL = { topic: { id: 'top_031_ui', title: '华山测试' } };
    g.VM = {};
    g.render = () => {};
    g.window = undefined;
    g.document = undefined;

    const bindings = viewMod({
      signal: new AbortController().signal,
      render: () => g.render(true),
      request: async () => ({}),
      dialog: () => {},
    });
    const board = {
      hasTrip: true,
      activeTripId: 'trip_hs',
      topicPlans: [{ id: 'trip_hs', title: '华山', isActive: true }],
      trips: [],
      mapConfig: {},
      bundle: {
        trip: { id: 'trip_hs', title: '华山', region: 'cn', defaultProvider: 'amap' },
        days: [
          { dayIndex: 1, date: '2027-01-01', title: '出发' },
          { dayIndex: 2, date: '2027-01-02', title: '登华山' },
        ],
        stops: [
          { id: 'st_sz', dayIndex: 1, kind: 'origin', name: '深圳北站', status: 'planned' },
          { id: 'st_hs1', dayIndex: 2, kind: 'sight', name: '玉泉院', status: 'planned' },
          { id: 'st_hs2', dayIndex: 2, kind: 'sight', name: '北峰', status: 'planned' },
        ],
        legs: [],
        prepItems: [],
      },
      mapData: {
        tripId: 'trip_hs',
        region: 'cn',
        origin: { name: '深圳北站', wgs84: { lat: 22.61, lng: 114.03 } },
        stops: [
          { id: 'st_sz', dayIndex: 1, kind: 'origin', name: '深圳北站', wgs84: { lat: 22.61, lng: 114.03 } },
          { id: 'st_hs1', dayIndex: 2, kind: 'sight', name: '玉泉院', wgs84: { lat: 34.525, lng: 110.083 } },
          { id: 'st_hs2', dayIndex: 2, kind: 'sight', name: '北峰', wgs84: { lat: 34.492, lng: 110.087 } },
        ],
        legs: [
          { id: 'leg_cross', dayIndex: 2, fromStopId: 'st_sz', toStopId: 'st_hs1', wgs84: [[22.61, 114.03], [34.525, 110.083]] },
          { id: 'leg_local', dayIndex: 2, fromStopId: 'st_hs1', toStopId: 'st_hs2', wgs84: [[34.525, 110.083], [34.492, 110.087]] },
        ],
      },
    };
    g.VM = {
      plugin: () => ({ board, load: false, pending: false }),
    };
    const mAuto = bindings.models.workbench();
    assert.equal(mAuto.mapPayload.viewportKey, 'main', 'long-haul trip auto-focuses destination main loop');
    assert.equal(mAuto.mapPayload.mapData.legs.length, 1, 'main loop view excludes distant origin flight/cross-province leg');
    assert.equal(mAuto.scheduleProps.hourPx, 100);

    // Explicitly switch to full scope: viewportKey becomes 'all' and keeps cross-day leg
    bindings.actions.setMapScope({ scope: 'full' });
    const mAll = bindings.models.workbench();
    assert.equal(mAll.mapPayload.viewportKey, 'all');
    assert.equal(mAll.mapPayload.mapData.legs.length, 2, 'full scope keeps cross-day leg');

    // Filter to 2027-01-02 only: viewportKey updates & cross-city leg from unselected Day 1 is excluded!
    g.S.plug.travel.top_031_ui.rangeStart = '2027-01-02';
    g.S.plug.travel.top_031_ui.rangeEnd = '2027-01-02';
    const mDay2 = bindings.models.workbench();
    assert.equal(mDay2.mapPayload.viewportKey, '2027-01-02~2027-01-02');
    assert.deepEqual(
      mDay2.mapPayload.mapData.stops.map((s: any) => s.id),
      ['st_hs1', 'st_hs2'],
    );
    assert.deepEqual(
      mDay2.mapPayload.mapData.legs.map((l: any) => l.id),
      ['leg_local'],
      'filtered single-day map MUST drop cross-city leg starting from unselected Day 1',
    );

    // Timeline zoom actions step across [60, 100, 150, 240]
    bindings.actions.zoomTimelineIn();
    assert.equal(bindings.models.workbench().scheduleProps.hourPx, 150);
    bindings.actions.zoomTimelineIn();
    assert.equal(bindings.models.workbench().scheduleProps.hourPx, 240);
    bindings.actions.resetTimelineZoom();
    assert.equal(bindings.models.workbench().scheduleProps.hourPx, 100);
    bindings.actions.zoomTimelineOut();
    assert.equal(bindings.models.workbench().scheduleProps.hourPx, 60);

    // Tab switch remounting `.tr-tl-main` MUST restore previous browse scrollLeft instead of resetting to 0!
    bindings.actions.resetTimelineZoom();
    g.S.plug.travel.top_031_ui.rangeStart = '';
    g.S.plug.travel.top_031_ui.rangeEnd = '';
    g.S.plug.travel.top_031_ui.tab = 'schedule';
    const makeMockTlEl = (initialPx: number) => {
      const attrs = new Map<string, string>([['data-initial-scroll-px', String(initialPx)]]);
      const listeners: Record<string, (() => void)[]> = {};
      return {
        scrollLeft: 0,
        getAttribute: (k: string) => attrs.get(k) ?? null,
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        addEventListener: (ev: string, fn: () => void) => { (listeners[ev] ||= []).push(fn); },
        triggerScroll(left: number) { this.scrollLeft = left; (listeners.scroll || []).forEach((fn) => fn()); },
      };
    };
    const prevRaf = g.requestAnimationFrame;
    let activeEl = makeMockTlEl(658);
    g.document = { querySelector: (sel: string) => (sel === '.tr-tl-main' ? activeEl : null) };
    g.requestAnimationFrame = (fn: () => void) => { fn(); return 1; };
    try {
      bindings.models.workbench();
      assert.equal(activeEl.scrollLeft, 658, 'initial schedule open scrolls to active morning hours');
      activeEl.triggerScroll(1240);

      // Leave schedule -> map, then return to schedule with a brand-new DOM node at scrollLeft=0!
      g.S.plug.travel.top_031_ui.tab = 'map';
      bindings.models.workbench();
      activeEl = makeMockTlEl(658);
      g.S.plug.travel.top_031_ui.tab = 'schedule';
      bindings.models.workbench();
      assert.equal(activeEl.scrollLeft, 1240, 'returning to schedule MUST restore previous browse scrollLeft (never reset to 00:00)');
    } finally {
      g.requestAnimationFrame = prevRaf;
    }
  } finally {
    g.S = prevS;
    g.HL = prevHL;
    g.VM = prevVM;
    g.render = prevRender;
    g.window = prevWin;
    g.document = prevDoc;
  }
});

test('travel 0.4.0: map candidate pre-markers, temporary routes, route visibility toggle, promote & isolation', async () => {
  const h = createHarness({});
  const topicId = h.topic.id;
  const caller = { topicId };
  const callOp = (name: string, args: any) => h.ops.get(name)!.run(args, caller);
  try {
    // 1. Create a formal trip with 2 days & 1 formal stop
    const created = await callOp('travel.trip_upsert', {
      topicId,
      title: '华山预标记测试',
      region: 'cn',
      defaultProvider: 'amap',
      primaryMode: 'drive',
      homeTimezone: 'Asia/Shanghai',
      origin: { name: '深圳北站', city: '深圳', timezone: 'Asia/Shanghai', coord: { lat: 22.6097, lng: 114.0295, crs: 'gcj02' } },
      startDate: '2027-01-01',
      endDate: '2027-01-02',
    });
    const tripId = created.trip.id;
    await callOp('travel.day_upsert', { topicId, tripId, dayIndex: 2, date: '2027-01-02', title: 'Day 2', timezone: 'Asia/Shanghai' });
    await callOp('travel.stop_upsert', {
      topicId,
      tripId,
      dayIndex: 2,
      kind: 'sight',
      name: '玉泉院',
      city: '渭南',
      timezone: 'Asia/Shanghai',
      coord: { lat: 34.525, lng: 110.083, crs: 'gcj02' },
    });

    const beforeBundle = await callOp('travel.trip_get', { topicId, tripId });
    const beforeStopCount = beforeBundle.stats.totalStops;
    const beforeDist = beforeBundle.stats.totalDistanceMeters;

    // 2. Add 2 candidate pre-markers & 1 candidate temporary route (using markerIds, offline fallback -> straight-line)
    assert.throws(
      () =>
        callOp('travel.draft_marker_upsert', {
          topicId,
          tripId,
          name: '非法颜色测试',
          coord: { lat: 34.53, lng: 110.09, crs: 'gcj02' },
          color: 'red',
        }),
      /颜色格式无效/,
    );

    const m1Res = await callOp('travel.draft_marker_upsert', {
      topicId,
      tripId,
      groupName: '西线备选',
      name: '西岳庙（候选）',
      kind: 'sight',
      city: '渭南',
      coord: { lat: 34.573, lng: 110.098, crs: 'gcj02' },
      suggestedDay: 2,
      note: '如果下午时间充裕可顺路参观',
      color: '#8b5cf6',
    });
    const m2Res = await callOp('travel.draft_marker_upsert', {
      topicId,
      tripId,
      groupName: '西线备选',
      name: '仙峪景区（候选）',
      kind: 'sight',
      city: '渭南',
      coord: { lat: 34.516, lng: 110.055, crs: 'gcj02' },
      suggestedDay: 2,
      note: '小众峡谷备选',
    });
    const routeRes = await callOp('travel.draft_route_upsert', {
      topicId,
      tripId,
      name: '备选：绕行西岳庙 + 仙峪',
      mode: 'drive',
      markerIds: [m1Res.marker.id, m2Res.marker.id],
      suggestedDay: 2,
      note: '讨论是否下午加绕行',
    });
    assert.equal(routeRes.route.waypoints.length, 2);
    assert.ok((routeRes.route.distanceMeters ?? 0) > 1000, 'offline draft route computes haversine fallback distance');

    // 3. Strict isolation: formal stats, KML export, and board formal stops MUST NOT be polluted by draft markers/routes!
    const afterDraftBundle = await callOp('travel.trip_get', { topicId, tripId });
    assert.equal(afterDraftBundle.stats.totalStops, beforeStopCount, 'draft markers must not inflate formal totalStops');
    assert.equal(afterDraftBundle.stats.totalDistanceMeters, beforeDist, 'draft routes must not inflate formal distance');
    assert.equal(afterDraftBundle.draftMarkers.length, 2);
    assert.equal(afterDraftBundle.draftRoutes.length, 1);

    let kmlBody = '';
    h.routes.get('GET /api/plugins/travel/export.kml')!({
      query: new URLSearchParams({ topicId, tripId }),
      res: { writeHead: () => {}, end: (chunk: string) => { kmlBody = chunk; } },
    });
    assert.ok(!kmlBody.includes('西岳庙（候选）'), 'KML export must exclude candidate pre-markers');
    assert.ok(!kmlBody.includes('备选：绕行西岳庙'), 'KML export must exclude candidate routes');

    // Board payload exposes draftMarkers & draftRoutes with converted wgs84 + gcj02 paths
    const boardRes = await h.routes.get('GET /api/plugins/travel/board')!({
      query: new URLSearchParams({ topicId, tripId }),
    }) as any;
    assert.equal(boardRes.mapData.draftMarkers.length, 2);
    assert.equal(boardRes.mapData.draftRoutes.length, 1);
    assert.equal(boardRes.mapData.draftRoutes[0].wgs84.length, 2);
    assert.equal(boardRes.mapData.draftRoutes[0].gcj02.length, 2);

    // 4. Promote single draft marker -> turns into formal stop and removes original draft marker
    const promotedMarker = await callOp('travel.draft_marker_promote', {
      topicId,
      tripId,
      markerId: m1Res.marker.id,
      dayIndex: 2,
      startTime: '14:00',
      endTime: '15:30',
      recomputeAdjacent: false,
    });
    assert.equal(promotedMarker.stop.name, '西岳庙（候选）');
    assert.equal(promotedMarker.stop.dayIndex, 2);
    assert.equal(promotedMarker.bundle.draftMarkers.length, 1, 'promoted draft marker is removed');
    assert.equal(promotedMarker.bundle.draftRoutes[0].waypoints[0].markerId, undefined, 'linked markerId unlinked on remaining draft route');

    // 5. Promote draft route -> skips already-promoted duplicate '西岳庙（候选）', adds '仙峪景区（候选）', removes route + linked marker!
    const promotedRoute = await callOp('travel.draft_route_promote', {
      topicId,
      tripId,
      routeId: routeRes.route.id,
      dayIndex: 2,
      recomputeAdjacent: false,
    });
    assert.deepEqual(promotedRoute.skippedWaypoints, ['西岳庙（候选）']);
    assert.deepEqual(promotedRoute.addedStops.map((s: any) => s.name), ['仙峪景区（候选）']);
    assert.equal(promotedRoute.bundle.draftRoutes.length, 0);
    assert.equal(promotedRoute.bundle.draftMarkers.length, 0);

    // 6. Add another draft marker & test draft_clear
    await callOp('travel.draft_marker_upsert', {
      topicId,
      tripId,
      name: '临时备选晚餐',
      coord: { lat: 34.53, lng: 110.09, crs: 'gcj02' },
    });
    const cleared = await callOp('travel.draft_clear', { topicId, tripId });
    assert.equal(cleared.removedMarkers, 1);
    assert.equal(cleared.bundle.draftMarkers.length, 0);

    // 7. Console view.mjs + components.js: route/draft visibility toggle persists across tab switches & routePanel renders drafts cleanly
    const viewPath = new URL('../console/view.mjs', import.meta.url).href;
    const viewMod = (await import(viewPath)).default;
    const compSrc = readFileSync(new URL('../console/components.js', import.meta.url), 'utf8');
    const PDL_COMPONENTS: Record<string, (props: any) => string> = {};
    new Function('PDL_COMPONENTS', 'globalThis', compSrc)(PDL_COMPONENTS, { h: (s: unknown) => String(s ?? '') });

    const g = globalThis as any;
    const prev = { S: g.S, HL: g.HL, VM: g.VM, render: g.render, window: g.window, document: g.document, toast: g.toast };
    const openedDlgs: any[] = [];
    try {
      g.S = { plug: {} };
      g.HL = { topic: { id: 'top_040_ui', title: 'UI 测试' } };
      g.render = () => {};
      g.toast = () => {};
      g.window = undefined;
      g.document = undefined;

      const uiBoard = {
        hasTrip: true,
        activeTripId: 'trip_ui',
        topicPlans: [{ id: 'trip_ui', title: '华山', isActive: true }],
        trips: [],
        mapConfig: {},
        bundle: {
          trip: { id: 'trip_ui', title: '华山', region: 'cn', defaultProvider: 'amap', homeTimezone: 'Asia/Shanghai' },
          days: [
            { dayIndex: 1, date: '2027-01-01', title: 'D1' },
            { dayIndex: 2, date: '2027-01-02', title: 'D2' },
          ],
          stops: [{ id: 's1', dayIndex: 1, kind: 'sight', name: '站1', status: 'planned' }],
          legs: [],
          prepItems: [],
          draftMarkers: [
            { id: 'dm1', tripId: 'trip_ui', name: '候选点A', kind: 'sight', coord: { lat: 34.5, lng: 110.1, crs: 'gcj02' }, suggestedDay: 2, note: '备选' },
            { id: 'dm_any', tripId: 'trip_ui', name: '全局候选点', kind: 'sight', coord: { lat: 34.52, lng: 110.12, crs: 'gcj02' }, note: '任意天' },
          ],
          draftRoutes: [
            { id: 'dr1', tripId: 'trip_ui', name: '候选绕行线', mode: 'drive', waypoints: [{ name: 'A', coord: { lat: 34.5, lng: 110.1, crs: 'gcj02' } }, { name: 'B', coord: { lat: 34.6, lng: 110.2, crs: 'gcj02' } }], distanceMeters: 8500, durationSeconds: 900, suggestedDay: 2 },
          ],
        },
        mapData: {
          tripId: 'trip_ui',
          region: 'cn',
          stops: [{ id: 's1', dayIndex: 1, kind: 'sight', name: '站1', wgs84: { lat: 34.5, lng: 110.0 } }],
          legs: [],
          draftMarkers: [
            { id: 'dm1', name: '候选点A', suggestedDay: 2, wgs84: { lat: 34.5, lng: 110.1 } },
            { id: 'dm_any', name: '全局候选点', suggestedDay: null, wgs84: { lat: 34.52, lng: 110.12 } },
          ],
          draftRoutes: [
            { id: 'dr1', name: '候选绕行线', suggestedDay: 2, wgs84: [[34.5, 110.1], [34.6, 110.2]] },
          ],
        },
      };
      g.VM = { plugin: () => ({ board: uiBoard, load: false, pending: false }) };

      const bindings = viewMod({
        signal: new AbortController().signal,
        render: () => g.render(true),
        request: async () => ({ ok: true }),
        dialog: (d: any) => openedDlgs.push(d),
      });

      // Default visibility flags are true
      assert.equal(bindings.models.workbench().mapPayload.showRoutes, true);
      assert.equal(bindings.models.workbench().mapPayload.showDrafts, true);

      // Toggle routes OFF from map iframe -> persists across Schedule -> Map tab switch!
      await bindings.actions.mapMessage({ type: 'toggleMapLayer', key: 'routes', value: false });
      g.S.plug.travel.top_040_ui.tab = 'schedule';
      bindings.models.workbench();
      g.S.plug.travel.top_040_ui.tab = 'map';
      assert.equal(bindings.models.workbench().mapPayload.showRoutes, false, 'showRoutes=false must persist across tab switches');

      // Filtering to Day 1 excludes suggestedDay=2 drafts on BOTH map AND right panel while keeping unassigned (suggestedDay=null) drafts!
      const mAll = bindings.models.workbench();
      const renderRoutePanel = PDL_COMPONENTS['plugin:travel/routePanel']!;
      const rpHtmlAll = renderRoutePanel(mAll.routePanelProps);
      assert.ok(rpHtmlAll.includes('tr-draft-box') && rpHtmlAll.includes('候选绕行线') && rpHtmlAll.includes('候选点A') && rpHtmlAll.includes('全局候选点'));

      g.S.plug.travel.top_040_ui.rangeStart = '2027-01-01';
      g.S.plug.travel.top_040_ui.rangeEnd = '2027-01-01';
      const mD1 = bindings.models.workbench();
      assert.deepEqual(mD1.mapPayload.mapData.draftMarkers.map((m: any) => m.id), ['dm_any']);
      assert.equal(mD1.mapPayload.mapData.draftRoutes.length, 0);
      assert.deepEqual(mD1.routePanelProps.visibleDraftMarkers.map((m: any) => m.id), ['dm_any']);
      assert.equal(mD1.routePanelProps.visibleDraftRoutes.length, 0);

      // addDraftSearchPoi opens dialog defaulting to draft target
      await bindings.actions.mapMessage({
        type: 'addDraftSearchPoi',
        poi: { name: '候选寺庙', city: '渭南', coord: { lat: 34.55, lng: 110.09, crs: 'gcj02' } },
      });
      const draftDlg = openedDlgs.at(-1);
      assert.ok(draftDlg?.title.includes('候选预标记'));
      const targetField = draftDlg.fields.find((f: any) => f.id === 'tr-st-target');
      assert.equal(targetField?.value, 'draft');

      // routePanel renders ONLY range-matching candidates on Day 1, omits box cleanly when none exist
      const rpHtmlD1 = renderRoutePanel(mD1.routePanelProps);
      assert.ok(rpHtmlD1.includes('tr-draft-box') && rpHtmlD1.includes('全局候选点'));
      assert.ok(!rpHtmlD1.includes('候选点A') && !rpHtmlD1.includes('候选绕行线'), 'Day 1 filtered routePanel MUST hide Day 2 candidates to stay synced with map');

      const rpHtmlEmpty = renderRoutePanel({
        ...mD1.routePanelProps,
        visibleDraftMarkers: [],
        visibleDraftRoutes: [],
        bundle: { ...uiBoard.bundle, draftMarkers: [], draftRoutes: [] },
      });
      assert.ok(!rpHtmlEmpty.includes('tr-draft-box'), 'routePanel omits candidate box when no drafts exist');
    } finally {
      g.S = prev.S;
      g.HL = prev.HL;
      g.VM = prev.VM;
      g.render = prev.render;
      g.window = prev.window;
      g.document = prev.document;
      g.toast = prev.toast;
    }
  } finally {
    h.cleanup();
  }
});

test('travel 0.4.0 r2 regressions: detour order & mode promotion, ambiguity guard, stale route clear, and atomic rollback', async () => {
  const h = createHarness({});
  const topicId = h.topic.id;
  const caller = { topicId };
  const callOp = (name: string, args: any) => h.ops.get(name)!.run(args, caller);
  try {
    const west = { lat: 34.503, lng: 110.08, crs: 'wgs84' as const };
    const river = { lat: 34.493, lng: 110.105, crs: 'wgs84' as const };
    const east = { lat: 34.519, lng: 110.111, crs: 'wgs84' as const };
    const north = { lat: 34.54, lng: 110.07, crs: 'wgs84' as const };
    const south = { lat: 34.47, lng: 110.09, crs: 'wgs84' as const };

    const created = await callOp('travel.trip_upsert', {
      topicId,
      title: '转正回归测试',
      region: 'cn',
      defaultProvider: 'amap',
      primaryMode: 'drive',
      homeTimezone: 'Asia/Shanghai',
      origin: { name: '西门', city: '渭南', timezone: 'Asia/Shanghai', coord: west },
      returnPoint: { name: '东门', city: '渭南', timezone: 'Asia/Shanghai', coord: east },
      startDate: '2027-01-01',
      endDate: '2027-01-02',
    });
    const tripId = created.trip.id;

    // 1. Formal Day 1 has [西门(origin), 东门(return)] connected by drive leg; promote detour 西门 -> 河畔绕行点 -> 东门 (walk)!
    const b0 = await callOp('travel.trip_get', { topicId, tripId });
    const sWest = b0.stops.find((s: any) => s.name === '西门');
    const sEast = b0.stops.find((s: any) => s.name === '东门');
    await callOp('travel.leg_upsert', {
      topicId,
      tripId,
      dayIndex: 1,
      fromStopId: sWest.id,
      toStopId: sEast.id,
      mode: 'drive',
      distanceMeters: 3800,
      durationSeconds: 480,
      manualOverride: true,
    });

    const detourRoute = await callOp('travel.draft_route_upsert', {
      topicId,
      tripId,
      name: '沿河步行绕行',
      mode: 'walk',
      waypoints: [
        { name: '西门', coord: west },
        { name: '河畔绕行点', coord: river },
        { name: '东门', coord: east },
      ],
      suggestedDay: 1,
      autoRoute: false,
    });
    const promotedDetour = await callOp('travel.draft_route_promote', {
      topicId,
      tripId,
      routeId: detourRoute.route.id,
      dayIndex: 1,
      recomputeAdjacent: true,
    });
    const d1Names = promotedDetour.bundle.stops
      .filter((s: any) => s.dayIndex === 1 && s.kind !== 'prep' && s.status !== 'skipped')
      .map((s: any) => s.name);
    assert.deepEqual(d1Names, ['西门', '河畔绕行点', '东门'], 'detour waypoint MUST be inserted strictly between matched endpoints');
    const stopNameById = new Map(promotedDetour.bundle.stops.map((s: any) => [s.id, s.name]));
    const d1Edges = promotedDetour.bundle.legs
      .filter((l: any) => l.dayIndex === 1)
      .map((l: any) => [stopNameById.get(l.fromStopId), stopNameById.get(l.toStopId), l.mode]);
    assert.deepEqual(
      d1Edges,
      [
        ['西门', '河畔绕行点', 'walk'],
        ['河畔绕行点', '东门', 'walk'],
      ],
      'both detour legs MUST preserve candidate route walk mode and drop obsolete direct drive leg',
    );
    assert.equal(promotedDetour.bundle.draftRoutes.length, 0);

    // 2. Ambiguous non-adjacent detour (西门 -> 新点 -> 东门 when 河畔绕行点 already sits between them) MUST reject 400 and KEEP draft!
    const ambigRoute = await callOp('travel.draft_route_upsert', {
      topicId,
      tripId,
      name: '跨中段歧义绕行',
      mode: 'bike',
      waypoints: [
        { name: '西门', coord: west },
        { name: '歧义点', coord: { lat: 34.51, lng: 110.095, crs: 'wgs84' } },
        { name: '东门', coord: east },
      ],
      suggestedDay: 1,
      autoRoute: false,
    });
    await assert.rejects(
      () => callOp('travel.draft_route_promote', { topicId, tripId, routeId: ambigRoute.route.id, dayIndex: 1 }),
      (err: any) => err?.status === 400 && /歧义/.test(String(err?.message)),
    );
    const afterAmbig = await callOp('travel.trip_get', { topicId, tripId });
    assert.equal(afterAmbig.draftRoutes.length, 1, 'ambiguous promotion MUST retain draft route for user decision');
    await callOp('travel.draft_route_remove', { topicId, tripId, routeId: ambigRoute.route.id });

    // 3. Mode-only replacement between existing adjacent formal stops (北门 -> 南门 drive => walk)
    //    with recomputeAdjacent: false MUST clear old tollYuan & car navUrl (and exclude them from synced itinerary.md)!
    await callOp('travel.day_upsert', { topicId, tripId, dayIndex: 2, date: '2027-01-02', title: 'Day 2', timezone: 'Asia/Shanghai' });
    const sNorth = await callOp('travel.stop_upsert', { topicId, tripId, dayIndex: 2, kind: 'sight', name: '北门', timezone: 'Asia/Shanghai', coord: north });
    const sSouth = await callOp('travel.stop_upsert', { topicId, tripId, dayIndex: 2, kind: 'sight', name: '南门', timezone: 'Asia/Shanghai', coord: south });
    const oldCarNav = 'https://uri.amap.com/navigation?mode=car&from=110.07,34.54&to=110.09,34.47';
    await callOp('travel.leg_upsert', {
      topicId,
      tripId,
      dayIndex: 2,
      fromStopId: sNorth.stop.id,
      toStopId: sSouth.stop.id,
      mode: 'drive',
      tollYuan: 24,
      navUrl: oldCarNav,
      routeSummary: '旧高速驾车段',
      manualOverride: true,
    });
    const modeOnlyDraft = await callOp('travel.draft_route_upsert', {
      topicId,
      tripId,
      name: '北门到南门步行替代',
      mode: 'walk',
      waypoints: [
        { name: '北门', coord: north },
        { name: '南门', coord: south },
      ],
      suggestedDay: 2,
      autoRoute: false,
    });
    const promotedModeOnly = await callOp('travel.draft_route_promote', {
      topicId,
      tripId,
      routeId: modeOnlyDraft.route.id,
      dayIndex: 2,
      recomputeAdjacent: false,
    });
    assert.equal(promotedModeOnly.addedStops.length, 0);
    const modeLeg = promotedModeOnly.bundle.legs.find((l: any) => l.fromStopId === sNorth.stop.id && l.toStopId === sSouth.stop.id);
    assert.equal(modeLeg?.mode, 'walk', 'endpoint-only draft route promotion MUST switch formal leg mode to walk');
    assert.equal(modeLeg?.tollYuan, undefined, 'switching mode to walk MUST clear stale car tollYuan');
    assert.equal(modeLeg?.navUrl, undefined, 'switching mode to walk MUST clear stale car navUrl');
    const syncedAfterWalk = await callOp('travel.sync_phone', { topicId, tripId });
    const itineraryPath = join(h.topic.dir, syncedAfterWalk.sync.itineraryFile);
    const itineraryMd = readFileSync(itineraryPath, 'utf8');
    assert.ok(!itineraryMd.includes(oldCarNav), 'synced itinerary.md MUST NOT contain stale car navUrl after switching leg to walk');

    // 4. Updating draft route endpoint with autoRoute: false MUST clear stale polyline, duration, summary & refresh map path!
    const editableDraft = await callOp('travel.draft_route_upsert', {
      topicId,
      tripId,
      name: '可改终点候选',
      mode: 'drive',
      waypoints: [
        { name: '西门', coord: west },
        { name: '东门', coord: east },
      ],
      polyline: '_p~iF~ps|U_ulLnnqC',
      polylineCrs: 'wgs84',
      distanceMeters: 3800,
      durationSeconds: 480,
      routeSummary: '旧高速路线',
      autoRoute: false,
    });
    const updatedDraft = await callOp('travel.draft_route_upsert', {
      topicId,
      tripId,
      id: editableDraft.route.id,
      name: '可改终点候选',
      mode: 'drive',
      waypoints: [
        { name: '西门', coord: west },
        { name: '河畔绕行点', coord: river },
      ],
      autoRoute: false,
    });
    assert.equal(updatedDraft.route.polyline, undefined, 'stale polyline MUST be cleared when endpoint changes with autoRoute: false');
    assert.equal(updatedDraft.route.durationSeconds, undefined, 'stale durationSeconds MUST be cleared');
    assert.equal(updatedDraft.route.routeSummary, undefined, 'stale routeSummary MUST be cleared');
    assert.notEqual(updatedDraft.route.distanceMeters, 3800, 'distanceMeters MUST be refreshed for new endpoints');
    const boardAfterEdit = await h.routes.get('GET /api/plugins/travel/board')!({
      query: new URLSearchParams({ topicId, tripId }),
    }) as any;
    const editedMapRoute = boardAfterEdit.mapData.draftRoutes.find((r: any) => r.id === editableDraft.route.id);
    assert.deepEqual(editedMapRoute.wgs84[editedMapRoute.wgs84.length - 1], [river.lat, river.lng], 'mapData MUST draw new endpoint, not stale polyline');
    await callOp('travel.draft_route_remove', { topicId, tripId, routeId: editableDraft.route.id });

    // 5. Atomic rollback: failure on second stop insert MUST roll back first stop AND preserve draft route!
    await callOp('travel.day_upsert', { topicId, tripId, dayIndex: 3, date: '2027-01-03', title: 'Day 3', timezone: 'Asia/Shanghai' });
    const atomicDraft = await callOp('travel.draft_route_upsert', {
      topicId,
      tripId,
      name: '原子回滚验证路线',
      mode: 'walk',
      waypoints: [
        { name: '第一站不应残留', coord: { lat: 34.61, lng: 110.21, crs: 'wgs84' } },
        { name: '触发失败第二站', coord: { lat: 34.62, lng: 110.22, crs: 'wgs84' } },
      ],
      suggestedDay: 3,
      autoRoute: false,
    });
    const db = new DatabaseSync(join(h.dir, 'data/travel/travel.db'));
    try {
      db.exec(`
        CREATE TRIGGER fail_second_stop BEFORE INSERT ON trip_stops
        WHEN NEW.name = '触发失败第二站'
        BEGIN
          SELECT RAISE(ABORT, 'review failure on second stop');
        END;
      `);
    } finally {
      db.close();
    }
    await assert.rejects(
      () => callOp('travel.draft_route_promote', { topicId, tripId, routeId: atomicDraft.route.id, dayIndex: 3, recomputeAdjacent: false }),
      /review failure on second stop/,
    );
    const afterFail = await callOp('travel.trip_get', { topicId, tripId });
    assert.equal(
      afterFail.stops.some((s: any) => s.name === '第一站不应残留'),
      false,
      'failed batch promotion MUST roll back first stop cleanly',
    );
    assert.equal(afterFail.draftRoutes.length, 1, 'failed batch promotion MUST retain original draft route');
    await callOp('travel.draft_route_remove', { topicId, tripId, routeId: atomicDraft.route.id });

    // 6. Default promotion (recomputeAdjacent omitted -> true): failure while writing recomputed leg polyline
    //    MUST roll back ALL formal stops AND retain the original candidate route!
    const created2 = await callOp('travel.trip_upsert', {
      topicId,
      createNew: true,
      title: '默认转注重算失败回滚验证',
      region: 'cn',
      defaultProvider: 'amap',
      primaryMode: 'drive',
      homeTimezone: 'Asia/Shanghai',
      origin: { name: '华阴', city: '渭南', timezone: 'Asia/Shanghai' },
      startDate: '2027-01-01',
      endDate: '2027-01-02',
    });
    const tripId2 = created2.trip.id;
    const bikeDraft = await callOp('travel.draft_route_upsert', {
      topicId,
      tripId: tripId2,
      name: '骑行备选',
      mode: 'bike',
      waypoints: [
        { name: '西门', coord: west },
        { name: '东门', coord: east },
      ],
      suggestedDay: 1,
    });
    const db2 = new DatabaseSync(join(h.dir, 'data/travel/travel.db'));
    try {
      db2.exec(`
        CREATE TRIGGER fail_recompute_polyline_ins BEFORE INSERT ON trip_legs
        WHEN NEW.trip_id = '${tripId2}' AND NEW.polyline IS NOT NULL
        BEGIN
          SELECT RAISE(ABORT, 'review failure writing recomputed polyline');
        END;
        CREATE TRIGGER fail_recompute_polyline_upd BEFORE UPDATE ON trip_legs
        WHEN NEW.trip_id = '${tripId2}' AND NEW.polyline IS NOT NULL
        BEGIN
          SELECT RAISE(ABORT, 'review failure writing recomputed polyline');
        END;
      `);
    } finally {
      db2.close();
    }
    await assert.rejects(
      () => callOp('travel.draft_route_promote', { topicId, tripId: tripId2, routeId: bikeDraft.route.id, dayIndex: 1 }),
      /review failure writing recomputed polyline/,
    );
    const afterRecomputeFail = await callOp('travel.trip_get', { topicId, tripId: tripId2 });
    assert.equal(afterRecomputeFail.stops.length, 0, 'failed default recompute write MUST NOT leave newly promoted formal stops');
    assert.equal(afterRecomputeFail.legs.length, 0, 'failed default recompute write MUST NOT leave partial formal legs');
    assert.equal(afterRecomputeFail.draftRoutes.length, 1, 'failed default recompute write MUST preserve original draft route');
    assert.equal(afterRecomputeFail.draftRoutes[0].id, bikeDraft.route.id);

    // 7. Promoting to a brand-new Day 2 MUST compute and write the cross-day opening leg (Day 1 last -> Day 2 first)!
    const created3 = await callOp('travel.trip_upsert', {
      topicId,
      createNew: true,
      title: '跨日新建衔接验证',
      region: 'cn',
      defaultProvider: 'amap',
      primaryMode: 'drive',
      homeTimezone: 'Asia/Shanghai',
      origin: { name: '华阴', city: '渭南', timezone: 'Asia/Shanghai' },
      startDate: '2027-01-01',
    });
    const tripId3 = created3.trip.id;
    await callOp('travel.stop_upsert', {
      topicId,
      tripId: tripId3,
      dayIndex: 1,
      kind: 'sight',
      name: '西门',
      timezone: 'Asia/Shanghai',
      coord: west,
    });
    const d2Draft = await callOp('travel.draft_route_upsert', {
      topicId,
      tripId: tripId3,
      name: '次日河畔步行',
      mode: 'walk',
      waypoints: [
        { name: '河畔绕行点', coord: river },
        { name: '东门', coord: east },
      ],
      suggestedDay: 2,
      autoRoute: false,
    });
    const promotedNewDay = await callOp('travel.draft_route_promote', {
      topicId,
      tripId: tripId3,
      routeId: d2Draft.route.id,
      dayIndex: 2,
    });
    const nameById3 = new Map(promotedNewDay.bundle.stops.map((s: any) => [s.id, s.name]));
    const d2Edges = promotedNewDay.bundle.legs
      .filter((l: any) => l.dayIndex === 2)
      .map((l: any) => [nameById3.get(l.fromStopId), nameById3.get(l.toStopId), l.mode]);
    assert.deepEqual(
      d2Edges,
      [
        ['西门', '河畔绕行点', 'drive'],
        ['河畔绕行点', '东门', 'walk'],
      ],
      'promoting into a brand-new Day 2 MUST include the cross-day opening leg (Day 1 last -> Day 2 first) immediately',
    );
  } finally {
    h.cleanup();
  }
});

test('travel 0.4.0 r4 concurrency: mid-flight candidate deletion or edit rejects stale promotion with 409 and preserves latest state', async () => {
  let releaseRoute: (() => void) | null = null;
  let routeStarted: (() => void) | null = null;
  const resetBarrier = () => {
    let resolveStart!: () => void;
    const started = new Promise<void>((r) => { resolveStart = r; });
    routeStarted = resolveStart;
    const gate = new Promise<void>((r) => { releaseRoute = r; });
    return { started, gate };
  };
  let currentGate: Promise<void> = Promise.resolve();

  const fakeFetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('/v5/direction/')) {
      routeStarted?.();
      routeStarted = null;
      await currentGate;
      return new Response(
        JSON.stringify({
          status: '1',
          route: {
            paths: [
              {
                distance: '2100',
                cost: { duration: '600', tolls: '0' },
                steps: [{ polyline: '110.08,34.503;110.105,34.493' }],
              },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ status: '1' }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;

  const h = createHarness({ secrets: { amapKey: 'test-amap-key' }, fetchImpl: fakeFetch });
  const topicId = h.topic.id;
  const caller = { topicId };
  const callOp = (name: string, args: any) => h.ops.get(name)!.run(args, caller);
  try {
    const west = { lat: 34.503, lng: 110.08, crs: 'wgs84' as const };
    const river = { lat: 34.493, lng: 110.105, crs: 'wgs84' as const };
    const east = { lat: 34.519, lng: 110.111, crs: 'wgs84' as const };

    // Case 1: Draft marker deleted while promoteDraftMarker is paused in routing -> MUST reject 409 and NOT add stop!
    const t1 = await callOp('travel.trip_upsert', {
      topicId,
      title: '并发删点验证',
      region: 'cn',
      defaultProvider: 'amap',
      primaryMode: 'drive',
      homeTimezone: 'Asia/Shanghai',
      origin: { name: '华阴', city: '渭南', timezone: 'Asia/Shanghai' },
    });
    const trip1 = t1.trip.id;
    await callOp('travel.stop_upsert', {
      topicId,
      tripId: trip1,
      dayIndex: 1,
      kind: 'sight',
      name: '西门',
      timezone: 'Asia/Shanghai',
      coord: west,
    });
    const dm = await callOp('travel.draft_marker_upsert', {
      topicId,
      tripId: trip1,
      name: '河畔预标记',
      coord: river,
      suggestedDay: 1,
    });

    const b1 = resetBarrier();
    currentGate = b1.gate;
    const promoteMarkerPromise = callOp('travel.draft_marker_promote', {
      topicId,
      tripId: trip1,
      markerId: dm.marker.id,
      dayIndex: 1,
    });
    await b1.started;
    await callOp('travel.draft_marker_remove', { topicId, tripId: trip1, markerId: dm.marker.id });
    releaseRoute!();

    await assert.rejects(
      () => promoteMarkerPromise,
      (err: any) => err?.status === 409,
      'stale marker promotion MUST reject 409 when marker was removed mid-flight',
    );
    const after1 = await callOp('travel.trip_get', { topicId, tripId: trip1 });
    assert.deepEqual(
      after1.stops.map((s: any) => s.name),
      ['西门'],
      'removed draft marker MUST NOT enter formal stops',
    );
    assert.equal(after1.draftMarkers.length, 0);

    // Case 2: Draft route mode updated (walk -> bike) while promoteDraftRoute is paused in routing
    // -> MUST reject 409, preserve latest bike candidate, and leave formal drive leg untouched!
    const t2 = await callOp('travel.trip_upsert', {
      topicId,
      createNew: true,
      title: '并发改线验证',
      region: 'cn',
      defaultProvider: 'amap',
      primaryMode: 'drive',
      homeTimezone: 'Asia/Shanghai',
      origin: { name: '华阴', city: '渭南', timezone: 'Asia/Shanghai' },
    });
    const trip2 = t2.trip.id;
    const sW = await callOp('travel.stop_upsert', { topicId, tripId: trip2, dayIndex: 1, kind: 'sight', name: '西门', timezone: 'Asia/Shanghai', coord: west });
    const sE = await callOp('travel.stop_upsert', { topicId, tripId: trip2, dayIndex: 1, kind: 'sight', name: '东门', timezone: 'Asia/Shanghai', coord: east });
    await callOp('travel.leg_upsert', {
      topicId,
      tripId: trip2,
      dayIndex: 1,
      fromStopId: sW.stop.id,
      toStopId: sE.stop.id,
      mode: 'drive',
      manualOverride: true,
    });
    const dr = await callOp('travel.draft_route_upsert', {
      topicId,
      tripId: trip2,
      name: '西门到东门备选',
      mode: 'walk',
      waypoints: [
        { name: '西门', coord: west },
        { name: '东门', coord: east },
      ],
      suggestedDay: 1,
      autoRoute: false,
    });

    const b2 = resetBarrier();
    currentGate = b2.gate;
    const promoteRoutePromise = callOp('travel.draft_route_promote', {
      topicId,
      tripId: trip2,
      routeId: dr.route.id,
      dayIndex: 1,
    });
    await b2.started;
    await callOp('travel.draft_route_upsert', {
      topicId,
      tripId: trip2,
      id: dr.route.id,
      name: '西门到东门备选',
      mode: 'bike',
      waypoints: [
        { name: '西门', coord: west },
        { name: '东门', coord: east },
      ],
      suggestedDay: 1,
      autoRoute: false,
    });
    releaseRoute!();

    await assert.rejects(
      () => promoteRoutePromise,
      (err: any) => err?.status === 409,
      'stale route promotion MUST reject 409 when candidate route was updated mid-flight',
    );
    const after2 = await callOp('travel.trip_get', { topicId, tripId: trip2 });
    assert.equal(after2.draftRoutes.length, 1, 'updated bike candidate MUST be preserved');
    assert.equal(after2.draftRoutes[0].mode, 'bike', 'updated bike mode MUST remain intact');
    assert.equal(after2.legs[0].mode, 'drive', 'formal drive leg MUST remain untouched on 409 conflict');
  } finally {
    h.cleanup();
  }
});

test('travel 0.4.1: inline schedule bar labels, dynamic shortLabel persistence/validation, zoom transitions, and historical compatibility', async () => {
  const h = createHarness({});
  const topicId = h.topic.id;
  const caller = { topicId };
  const callOp = (name: string, args: any) => h.ops.get(name)!.run(args, caller);
  try {
    const created = await callOp('travel.trip_upsert', {
      topicId,
      title: '日程内联短标签测试',
      region: 'cn',
      defaultProvider: 'amap',
      primaryMode: 'drive',
      homeTimezone: 'Asia/Shanghai',
      origin: { name: '西安北站', city: '西安', timezone: 'Asia/Shanghai', coord: { lat: 34.376, lng: 108.938, crs: 'gcj02' } },
      startDate: '2027-01-01',
      endDate: '2027-01-02',
    });
    const tripId = created.trip.id;

    // 1. Persist custom shortLabel on stop_upsert, verify poi isolation, preserve on partial update, and clear on null/empty
    const s1Res = await callOp('travel.stop_upsert', {
      topicId,
      tripId,
      date: '2027-01-01',
      kind: 'sight',
      name: '华山北峰（云台峰）徒步攀登体验',
      shortLabel: '  爬山\n ',
      startTime: '08:00',
      endTime: '08:40',
      notes: '注意防风',
    });
    assert.equal(s1Res.stop.shortLabel, '爬山', 'shortLabel must be trimmed and normalized');
    assert.equal(s1Res.stop.poi, undefined, 'shortLabel-only stop must not synthesize fake poi metadata');

    // Partial update omitting shortLabel must preserve existing shortLabel
    const s1Updated = await callOp('travel.stop_upsert', {
      topicId,
      tripId,
      id: s1Res.stop.id,
      dayIndex: s1Res.stop.dayIndex,
      kind: 'sight',
      name: s1Res.stop.name,
      notes: '更新备注后保留短标签',
    });
    assert.equal(s1Updated.stop.shortLabel, '爬山', 'omitting shortLabel on update must preserve existing shortLabel');
    assert.equal(s1Updated.stop.notes, '更新备注后保留短标签');

    // Invalid >24-char shortLabel on a brand-new date must reject cleanly without leaving a ghost day
    await assert.rejects(
      () =>
        callOp('travel.stop_upsert', {
          topicId,
          tripId,
          date: '2027-01-09',
          kind: 'prep',
          name: '超长标签测试',
          shortLabel: '一二三四五六七八九十一二三四五六七八九十一二三四五',
        }),
      /最多 24 个字符/,
      'shortLabel over 24 chars must be rejected',
    );
    const afterInvalid = await callOp('travel.trip_get', { topicId, tripId });
    assert.ok(
      !afterInvalid.days.some((d: any) => d.date === '2027-01-09'),
      'invalid shortLabel must not leave a ghost day behind',
    );

    // Explicitly clearing shortLabel with null removes it cleanly
    const s1Cleared = await callOp('travel.stop_upsert', {
      topicId,
      tripId,
      id: s1Res.stop.id,
      dayIndex: s1Res.stop.dayIndex,
      kind: 'sight',
      name: s1Res.stop.name,
      shortLabel: null,
    });
    assert.equal(s1Cleared.stop.shortLabel, undefined, 'null shortLabel must clear stored shortLabel');

    // Restore shortLabel along with real POI + references to verify all three coexist in poi_json
    const s1Restored = await callOp('travel.stop_upsert', {
      topicId,
      tripId,
      id: s1Res.stop.id,
      dayIndex: s1Res.stop.dayIndex,
      kind: 'sight',
      name: s1Res.stop.name,
      shortLabel: '爬山',
      poi: { provider: 'amap', poiId: 'B0FFTEST01', address: '华阴市玉泉路' },
      references: [{ title: '华山官网', url: 'https://example.com/huashan' }],
    });
    assert.equal(s1Restored.stop.shortLabel, '爬山');
    assert.equal(s1Restored.stop.poi?.poiId, 'B0FFTEST01');
    assert.equal((s1Restored.stop.poi as any)?.shortLabel, undefined, 'shortLabel must not leak into stop.poi');
    assert.equal(s1Restored.stop.references?.length, 1);

    // 2. Render scheduleTimeline across 4 zoom levels (60 / 100 / 150 / 240 px/h) and verify inline-only behavior
    const prevPDL = (globalThis as any).PDL_COMPONENTS;
    const prevH = (globalThis as any).h;
    (globalThis as any).PDL_COMPONENTS = {};
    (globalThis as any).h = undefined;
    try {
      const compCode = readFileSync(new URL('../console/components.js', import.meta.url), 'utf8');
      const cssCode = readFileSync(new URL('../console/components.css', import.meta.url), 'utf8');
      new Function(compCode)();
      assert.doesNotMatch(cssCode, /\.tr-tl-side-label/, 'CSS must not retain .tr-tl-side-label');

      const sampleBundle = {
        trip: { id: tripId, title: '内联短标签样板' },
        days: [{ dayIndex: 1, date: '2027-01-01', title: 'D1' }],
        stops: [
          // 15-min stop with custom shortLabel: hidden at 60/100px/h, shows "检票" at 150/240px/h
          { id: 'c_tiny', dayIndex: 1, kind: 'transit_hub', name: '华山景区游客中心检票入园', shortLabel: '检票', startTime: '08:00', endTime: '08:15', status: 'planned' },
          // 45-min stop with custom shortLabel: shows "爬山" at 60/100/150px/h, expands to full title at 240px/h (180px >= 137px)
          { id: 'c_climb', dayIndex: 1, kind: 'sight', name: '北峰（云台峰）徒步', shortLabel: '爬山', startTime: '09:00', endTime: '09:45', status: 'planned' },
          // Historical stop (NO shortLabel), 25-min: falls back to kind label "饮食" at 100px/h (41.7px)
          { id: 'h_food', dayIndex: 1, kind: 'food', name: '华山玉泉宾馆特色老碗面午餐', startTime: '12:00', endTime: '12:25', status: 'planned' },
          // Historical stop (NO shortLabel), 60-min: clipped full title inside bar at 100px/h (100px >= 60px)
          { id: 'h_clip', dayIndex: 1, kind: 'sight', name: '陕西历史博物馆珍宝馆深度讲解参观', startTime: '13:00', endTime: '14:00', status: 'planned' },
          // Historical stop (NO shortLabel) with short title "退房", 20-min (33.3px at 100px/h): keeps exact title "退房" instead of generic "住宿"
          { id: 'h_short_name', dayIndex: 1, kind: 'lodging', name: '退房', startTime: '14:30', endTime: '14:50', status: 'planned' },
          // Wide 3-hour lodging stop: full title inside bar
          { id: 'c_hotel', dayIndex: 1, kind: 'lodging', name: '华山脚下温泉民宿入住休整', shortLabel: '住宿', startTime: '18:00', endTime: '21:00', status: 'planned' },
        ],
        legs: [],
        prepItems: [],
      };

      const html100 = (globalThis as any).PDL_COMPONENTS['plugin:travel/scheduleTimeline']({
        bundle: sampleBundle,
        visibleDays: sampleBundle.days,
        selectedStopId: 'c_climb',
        detailStop: sampleBundle.stops[1],
        hourPx: 100,
      });
      assert.doesNotMatch(html100, /tr-tl-side-label/, 'no outside side labels at 100px/h');
      assert.match(html100, /data-stop-id="c_tiny"\s+data-label-mode="hidden"\s+title="华山景区游客中心检票入园 · 检票 \(08:00~08:15\)"/, '15-min bar hides text at 100px/h and preserves tooltip');
      assert.match(html100, /data-stop-id="c_climb"\s+data-label-mode="short"[\s\S]*?<span class="tr-tl-bar-label">爬山<\/span>/, '45-min bar with custom shortLabel renders 爬山 inside bar at 100px/h');
      assert.match(html100, /data-stop-id="h_food"\s+data-label-mode="kind"[\s\S]*?<span class="tr-tl-bar-label">饮食<\/span>/, 'historical 25-min food stop falls back to 饮食 inside bar');
      assert.match(html100, /data-stop-id="h_clip"\s+data-label-mode="clipped"[\s\S]*?<span class="tr-tl-bar-t">陕西历史博物馆珍宝馆深度讲解参观<\/span>/, 'historical 60-min stop clips full title inside bar');
      assert.match(html100, /data-stop-id="h_short_name"\s+data-label-mode="short"[\s\S]*?<span class="tr-tl-bar-label">退房<\/span>/, '2-char stop name without shortLabel preserves its own name 退房');
      assert.match(html100, /data-stop-id="c_hotel"\s+data-label-mode="full"[\s\S]*?<span class="tr-tl-bar-t">华山脚下温泉民宿入住休整<\/span>/, 'wide 3h bar displays full title inside bar');
      assert.match(html100, /id="tr-sd-short-label"[^>]*value="爬山"/, 'detail panel renders editable shortLabel input with current value');

      // Zoom in to 240px/h: c_tiny (60px) reveals "检票", c_climb (180px) expands to full title!
      const html240 = (globalThis as any).PDL_COMPONENTS['plugin:travel/scheduleTimeline']({
        bundle: sampleBundle,
        visibleDays: sampleBundle.days,
        hourPx: 240,
      });
      assert.match(html240, /data-stop-id="c_tiny"\s+data-label-mode="short"[\s\S]*?<span class="tr-tl-bar-label">检票<\/span>/, '15-min bar reveals shortLabel 检票 at 240px/h');
      assert.match(html240, /data-stop-id="c_climb"\s+data-label-mode="full"[\s\S]*?<span class="tr-tl-bar-t">北峰（云台峰）徒步<\/span>/, '45-min bar expands to full title at 240px/h');

      // Zoom out to 60px/h: h_food (25px) hides text, c_climb (45px) still shows "爬山", c_hotel (180px) shows full title
      const html60 = (globalThis as any).PDL_COMPONENTS['plugin:travel/scheduleTimeline']({
        bundle: sampleBundle,
        visibleDays: sampleBundle.days,
        hourPx: 60,
      });
      assert.match(html60, /data-stop-id="h_food"\s+data-label-mode="hidden"/, '25-min historical bar hides text cleanly at 60px/h');
      assert.match(html60, /data-stop-id="c_climb"\s+data-label-mode="short"[\s\S]*?<span class="tr-tl-bar-label">爬山<\/span>/, '45-min bar keeps shortLabel 爬山 at 60px/h');
      assert.match(html60, /data-stop-id="c_hotel"\s+data-label-mode="full"/, '3h bar keeps full title at 60px/h');
    } finally {
      (globalThis as any).PDL_COMPONENTS = prevPDL;
      (globalThis as any).h = prevH;
    }

    // 3. Verify console view.mjs saveScheduleDetail & buildActivityDialog send shortLabel (and null when cleared)
    const viewPath = new URL('../console/view.mjs', import.meta.url).href;
    const viewMod = (await import(viewPath)).default;
    const g = globalThis as any;
    const prevS = g.S;
    const prevHL = g.HL;
    const prevVM = g.VM;
    const prevRender = g.render;
    const prevDoc = g.document;
    const prevVal = g.val;
    const posted: { path: string; body: any }[] = [];
    let openedDialog: any = null;
    try {
      g.S = { plug: { travel: {} } };
      g.HL = { topic: { id: topicId, title: '日程测试' } };
      g.render = () => {};
      const boardData = {
        hasTrip: true,
        activeTripId: tripId,
        topicPlans: [{ id: tripId, title: '日程测试' }],
        trips: [],
        bundle: {
          trip: { id: tripId, title: '日程测试', homeTimezone: 'Asia/Shanghai', startDate: '2027-01-01' },
          days: [{ dayIndex: 1, date: '2027-01-01', title: 'D1' }],
          stops: [
            { id: 'st_edit', tripId, dayIndex: 1, kind: 'sight', name: '华山登山', shortLabel: '爬山', startTime: '09:00', endTime: '10:00' },
          ],
          legs: [],
          prepItems: [],
        },
      };
      g.VM = { plugin: () => ({ board: boardData, load: false, pending: false }) };
      const fields: Record<string, { value: string }> = {
        'tr-sd-name': { value: '华山北峰攀登' },
        'tr-sd-short-label': { value: '登山' },
        'tr-sd-date': { value: '2027-01-01' },
        'tr-sd-start': { value: '09:00' },
        'tr-sd-end': { value: '09:40' },
        'tr-sd-notes': { value: '带手套' },
      };
      g.document = {
        addEventListener: () => {},
        getElementById: (id: string) => fields[id] || null,
        querySelector: () => null,
        querySelectorAll: () => [],
      };
      const ui = {
        signal: new AbortController().signal,
        render: () => g.render(true),
        request: async (_method: string, path: string, body: any) => {
          posted.push({ path, body });
          return { stop: { id: 'st_new' } };
        },
        dialog: (dlg: any) => {
          openedDialog = dlg;
        },
      };
      const ctrl = viewMod(ui);
      ctrl.models.workbench();

      // Save with updated shortLabel
      await ctrl.actions.saveScheduleDetail({ stopId: 'st_edit' });
      assert.equal(posted[0]!.body.shortLabel, '登山', 'saveScheduleDetail must send updated shortLabel');

      // Clear shortLabel to empty -> sends null
      fields['tr-sd-short-label']!.value = '   ';
      await ctrl.actions.saveScheduleDetail({ stopId: 'st_edit' });
      assert.equal(posted[1]!.body.shortLabel, null, 'clearing shortLabel in detail card must send null');

      // Add activity dialog includes tr-act-short-label and posts it
      ctrl.actions.openAddActivityDialog({ date: '2027-01-01' });
      assert.ok(openedDialog?.fields?.some((f: any) => f.id === 'tr-act-short-label'), 'add activity dialog must expose tr-act-short-label');
      const dlgVals: Record<string, string> = {
        'tr-act-name': '西安城墙骑行游览',
        'tr-act-short-label': '骑行',
        'tr-act-date': '2027-01-01',
        'tr-act-start': '15:00',
        'tr-act-end': '15:30',
        'tr-act-kind': 'sight',
        'tr-act-notes': '',
        'tr-act-ref-title': '',
        'tr-act-ref-url': '',
      };
      g.val = (id: string) => dlgVals[id] ?? '';
      await openedDialog.on();
      assert.equal(posted[2]!.body.shortLabel, '骑行', 'add activity dialog must submit shortLabel');
    } finally {
      g.S = prevS;
      g.HL = prevHL;
      g.VM = prevVM;
      g.render = prevRender;
      g.document = prevDoc;
      g.val = prevVal;
    }
  } finally {
    h.cleanup();
  }
});

test('travel 0.1.0-alpha.2: viewport-first POI search with progressive expansion, inspect_point reverse geocode/nearby POIs, and 1-click map pinning', async () => {
  const fetchedUrls: string[] = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    fetchedUrls.push(url);
    const u = new URL(url);

    // Amap around search
    if (u.pathname.endsWith('/v5/place/around')) {
      const kw = u.searchParams.get('keywords') || '';
      const r = Number(u.searchParams.get('radius') || '0');
      if (kw === '加油站' && r >= 5000) {
        return new Response(
          JSON.stringify({
            status: '1',
            pois: [
              {
                id: 'B0URUMQI01',
                name: '中国石油加油站(乌鲁木齐天山站)',
                cityname: '乌鲁木齐市',
                adname: '天山区',
                adcode: '650102',
                address: '解放南路88号',
                location: '87.6190,43.8260',
                distance: '420',
                type: '汽车服务;加油站;中国石油',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (kw === '荒漠驿站' && r >= 15000) {
        return new Response(
          JSON.stringify({
            status: '1',
            pois: [
              {
                id: 'B0EXP01',
                name: '吐乌大高速服务区',
                cityname: '乌鲁木齐市',
                adname: '达坂城区',
                address: 'G30连霍高速',
                location: '87.7500,43.8200',
                distance: '11200',
                type: '交通设施服务;高速服务区;服务区',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ status: '1', pois: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    // Amap text search
    if (u.pathname.endsWith('/v5/place/text')) {
      const kw = u.searchParams.get('keywords') || '';
      const cityLimit = u.searchParams.get('city_limit');
      if (kw === '华山北站' && !cityLimit) {
        return new Response(
          JSON.stringify({
            status: '1',
            pois: [
              {
                id: 'B0HUASHAN01',
                name: '华山北站',
                cityname: '渭南市',
                adname: '华阴市',
                address: '华岳大道北段',
                location: '110.0986,34.5817',
                type: '交通设施服务;火车站;高铁站',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ status: '1', pois: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    // Amap reverse geocode (both base for city fallback & extensions=all for inspect_point)
    if (u.pathname.endsWith('/v3/geocode/regeo')) {
      return new Response(
        JSON.stringify({
          status: '1',
          regeocode: {
            formatted_address: '新疆维吾尔自治区乌鲁木齐市天山区解放南路510号',
            addressComponent: {
              province: '新疆维吾尔自治区',
              city: '乌鲁木齐市',
              district: '天山区',
              township: '二道桥街道',
              adcode: '650102',
              streetNumber: { street: '解放南路', number: '510号' },
            },
            aois: [{ id: 'AOI_BAZAAR', name: '新疆国际大巴扎', adcode: '650102', location: '87.614,43.776', distance: '0' }],
            pois: [
              {
                id: 'B0POI_NEAR1',
                name: '新疆国际大巴扎美食广场',
                type: '餐饮服务;中餐厅;新疆菜',
                address: '解放南路510号',
                location: '87.6142,43.7762',
                distance: '32',
              },
              {
                id: 'B0POI_NEAR2',
                name: '中国石油加油站(二道桥站)',
                type: '汽车服务;加油站;中国石油',
                address: '团结路12号',
                location: '87.6160,43.7775',
                distance: '185',
              },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    // Google Places Nearby for overseas inspect_point
    if (u.pathname.endsWith('/places:searchNearby')) {
      const parsedBody = JSON.parse(String(init?.body || '{}'));
      assert.equal(parsedBody.rankPreference, 'DISTANCE');
      return new Response(
        JSON.stringify({
          places: [
            {
              id: 'G_SHINJUKU_FUEL',
              displayName: { text: 'ENEOS 新宿加油站' },
              formattedAddress: 'Shinjuku, Tokyo, Japan',
              location: { latitude: 35.6901, longitude: 139.7005 },
              primaryType: 'gas_station',
              primaryTypeDisplayName: { text: '加油站' },
              googleMapsUri: 'https://maps.google.com/?cid=123',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    return new Response(JSON.stringify({ status: '1' }), { status: 200 });
  }) as typeof fetch;

  const h = createHarness({
    secrets: { amapKey: 'test-amap-key', googleMapsKey: 'test-google-key' },
    fetchImpl: fakeFetch,
  });
  const topicId = h.topic.id;
  const caller = { topicId };
  const callOp = (name: string, args: any) => h.ops.get(name)!.run(args, caller);

  try {
    const urumqi = { lat: 43.8256, lng: 87.6168, crs: 'wgs84' as const };

    // 1. Viewport-first search in Urumqi for "加油站" stays in Urumqi via /v5/place/around (never nationwide Beijing!)
    const gasRes = await callOp('travel.search_poi', {
      query: '加油站',
      near: urumqi,
      radiusMeters: 8000,
      autoExpand: true,
    });
    assert.equal(gasRes.scope, 'viewport', 'hits inside viewport must report scope=viewport');
    assert.equal(gasRes.candidates.length, 1);
    assert.equal(gasRes.candidates[0].city, '乌鲁木齐市');
    assert.equal(gasRes.candidates[0].suggestedKind, 'supply', 'gas station must auto-infer supply kind');
    assert.equal(gasRes.candidates[0].distanceMeters, 420);
    assert.ok(fetchedUrls.every((u) => !u.includes('/v5/place/text')), 'viewport hit must not trigger nationwide text search');

    // 2. Tight 2km viewport with 0 local hits auto-expands radius to 15km and finds nearby highway service area
    const expRes = await callOp('travel.search_poi', {
      query: '荒漠驿站',
      near: urumqi,
      radiusMeters: 2000,
      autoExpand: true,
    });
    assert.equal(expRes.scope, 'expanded', 'empty tight viewport must auto-expand radius');
    assert.equal(expRes.radiusMeters, 15000);
    assert.equal(expRes.candidates[0].name, '吐乌大高速服务区');
    assert.equal(expRes.candidates[0].suggestedKind, 'supply');

    // 3. Searching a distant named landmark ("华山北站") while focused on Urumqi progressively expands to nationwide text search
    const farRes = await callOp('travel.search_poi', {
      query: '华山北站',
      near: urumqi,
      radiusMeters: 8000,
      autoExpand: true,
    });
    assert.equal(farRes.scope, 'global', 'distant landmark must fall back to nationwide text search');
    assert.equal(farRes.candidates[0].name, '华山北站');
    assert.equal(farRes.candidates[0].suggestedKind, 'transit_hub');
    assert.ok(fetchedUrls.some((u) => u.includes('/v5/place/text') && u.includes('city_limit=true')), 'must try city-level fallback before global');

    // 4. forceGlobal skips near restriction directly
    const beforeGlobal = fetchedUrls.length;
    const forceRes = await callOp('travel.search_poi', {
      query: '华山北站',
      near: urumqi,
      forceGlobal: true,
    });
    assert.equal(forceRes.scope, 'global');
    assert.equal(forceRes.candidates[0].name, '华山北站');
    assert.ok(
      fetchedUrls.slice(beforeGlobal).every((u) => !u.includes('/v5/place/around')),
      'forceGlobal must skip /v5/place/around',
    );

    // 5. inspect_point in China uses Amap /v3/geocode/regeo?extensions=all and returns resolved name + nearby POIs with inferred kinds
    const inspectedCn = await callOp('travel.inspect_point', {
      coord: { lat: 43.776, lng: 87.614, crs: 'gcj02' },
    });
    assert.equal(inspectedCn.provider, 'amap');
    assert.equal(inspectedCn.city, '乌鲁木齐市');
    assert.equal(inspectedCn.name, '新疆国际大巴扎美食广场', 'nearest POI within 60m becomes default name');
    assert.equal(inspectedCn.suggestedKind, 'food');
    assert.equal(inspectedCn.nearbyPois.length, 2);
    assert.equal(inspectedCn.nearbyPois[1].suggestedKind, 'supply');

    // 6. inspect_point overseas uses Google Places searchNearby
    const inspectedJp = await callOp('travel.inspect_point', {
      coord: { lat: 35.69, lng: 139.70, crs: 'wgs84' },
    });
    assert.equal(inspectedJp.provider, 'google');
    assert.equal(inspectedJp.name, 'ENEOS 新宿加油站');
    assert.equal(inspectedJp.suggestedKind, 'supply');

    // 7. Verify view.mjs bridges viewport search, inspectPoint, and 1-click quickAddPoint/quickDraftPoint (no modal when trip exists; modal on empty topic!)
    const viewPath = new URL('../console/view.mjs', import.meta.url).href;
    const viewMod = (await import(viewPath)).default;
    const g = globalThis as any;
    const prev = { S: g.S, HL: g.HL, VM: g.VM, render: g.render, toast: g.toast, window: g.window, document: g.document };
    const reqs: { method: string; path: string; body: any }[] = [];
    const frameMsgs: any[] = [];
    const openedDlgs: any[] = [];
    const fakeFrame = { contentWindow: { postMessage: (m: any) => frameMsgs.push(m) } };
    try {
      g.S = { plug: { travel: {} } };
      g.HL = { topic: { id: topicId, title: '新疆自驾' } };
      g.render = () => {};
      g.toast = () => {};
      g.window = { location: { origin: 'http://127.0.0.1:4170' }, addEventListener: () => {} };
      g.document = { addEventListener: () => {}, querySelectorAll: () => [], querySelector: () => null };
      let boardState: any = {
        hasTrip: true,
        activeTripId: 'trip_xj',
        topicPlans: [{ id: 'trip_xj', title: '乌鲁木齐自驾' }],
        trips: [],
        bundle: {
          trip: { id: 'trip_xj', title: '乌鲁木齐自驾', region: 'cn', homeTimezone: 'Asia/Shanghai' },
          days: [{ dayIndex: 1, date: '2027-05-01', title: 'D1' }, { dayIndex: 2, date: '2027-05-02', title: 'D2' }],
          stops: [],
          legs: [],
          prepItems: [],
          draftMarkers: [],
          draftRoutes: [],
        },
      };
      g.VM = { plugin: () => ({ board: boardState, load: false, pending: false }) };

      const ctrl = viewMod({
        signal: new AbortController().signal,
        render: () => g.render(true),
        request: async (method: string, path: string, body: any) => {
          reqs.push({ method, path, body });
          if (path.endsWith('/search-poi')) {
            return {
              candidates: [{ provider: 'amap', poiId: 'B0URUMQI01', name: '中石油乌鲁木齐站', city: '乌鲁木齐市', coord: urumqi, suggestedKind: 'supply' }],
              scope: body.forceGlobal ? 'global' : 'viewport',
              radiusMeters: body.radiusMeters || 0,
            };
          }
          if (path.endsWith('/inspect-point')) {
            return { provider: 'amap', coord: urumqi, wgs84: urumqi, gcj02: urumqi, name: '国际大巴扎', city: '乌鲁木齐市', suggestedKind: 'sight', nearbyPois: [] };
          }
          if (path.endsWith('/draft-marker')) return { marker: { id: 'dm_quick1' } };
          if (path.endsWith('/stop')) return { stop: { id: 'stop_quick1' } };
          return { ok: true };
        },
        dialog: (d: any) => openedDlgs.push(d),
      });
      ctrl.models.workbench();

      // Viewport search forwards near, radiusMeters, autoExpand
      await ctrl.actions.mapMessage(
        { type: 'searchPoi', query: '加油站', viewport: { center: urumqi, radiusMeters: 6500, zoom: 12 }, expandLevel: 0 },
        fakeFrame,
      );
      assert.equal(reqs[0]!.body.autoExpand, true);
      assert.equal(reqs[0]!.body.radiusMeters, 6500);
      assert.equal(reqs[0]!.body.near.lat, urumqi.lat);
      assert.equal(frameMsgs[0].scope, 'viewport');

      // Expand level 1 expands radius; expand level 2 forces global
      await ctrl.actions.mapMessage(
        { type: 'searchPoi', query: '加油站', viewport: { center: urumqi, radiusMeters: 6500 }, expandLevel: 1, prevRadiusMeters: 6500 },
        fakeFrame,
      );
      assert.equal(reqs[1]!.body.radiusMeters, 26000);
      await ctrl.actions.mapMessage(
        { type: 'searchPoi', query: '加油站', viewport: { center: urumqi, radiusMeters: 6500 }, expandLevel: 2, prevRadiusMeters: 50000 },
        fakeFrame,
      );
      assert.equal(reqs[2]!.body.forceGlobal, true);

      // inspectPoint relays travel-inspect-result with matching reqId
      await ctrl.actions.mapMessage({ type: 'inspectPoint', reqId: 7, coord: urumqi }, fakeFrame);
      assert.equal(frameMsgs[3].type, 'travel-inspect-result');
      assert.equal(frameMsgs[3].reqId, 7);
      assert.equal(frameMsgs[3].result.name, '国际大巴扎');

      // 1-click quickDraftPoint & quickAddPoint on existing trip MUST NOT open any modal dialog!
      await ctrl.actions.mapMessage(
        {
          type: 'quickDraftPoint',
          coord: urumqi,
          name: '中石油乌鲁木齐站',
          kind: 'supply',
          city: '乌鲁木齐市',
          dayIndex: 2,
          fromSearch: true,
        },
        fakeFrame,
      );
      assert.equal(openedDlgs.length, 0, '1-click quickDraftPoint on existing trip must not open modal dialog');
      assert.equal(reqs[4]!.path, '/api/plugins/travel/draft-marker');
      assert.equal(reqs[4]!.body.kind, 'supply');
      assert.equal(reqs[4]!.body.suggestedDay, 2);
      assert.equal(frameMsgs[4].keepSearch, true, 'pinning from search keeps search results open');

      await ctrl.actions.mapMessage(
        {
          type: 'quickAddPoint',
          coord: urumqi,
          name: '新疆国际大巴扎',
          kind: 'sight',
          city: '乌鲁木齐市',
          dayIndex: 2,
        },
        fakeFrame,
      );
      assert.equal(openedDlgs.length, 0, '1-click quickAddPoint on existing trip must not open modal dialog');
      assert.equal(reqs[5]!.path, '/api/plugins/travel/stop');
      assert.equal(reqs[5]!.body.dayIndex, 2);
      assert.equal(reqs[5]!.body.recomputeAdjacent, true);

      // On empty topic (no trip yet), quickAddPoint still opens first-trip setup dialog to require explicit origin & IANA timezone
      boardState = { hasTrip: false, activeTripId: '', topicPlans: [], trips: [], mapConfig: {} };
      ctrl.models.workbench();
      await ctrl.actions.mapMessage(
        { type: 'quickAddPoint', coord: urumqi, name: '新疆国际大巴扎', kind: 'sight', city: '乌鲁木齐市' },
        fakeFrame,
      );
      assert.equal(openedDlgs.length, 1, 'empty topic must still prompt for explicit origin and timezone');
      assert.ok(openedDlgs[0].fields.some((f: any) => f.id === 'tr-init-origin-name' && f.req === true));
    } finally {
      g.S = prev.S;
      g.HL = prev.HL;
      g.VM = prev.VM;
      g.render = prev.render;
      g.toast = prev.toast;
      g.window = prev.window;
      g.document = prev.document;
    }
  } finally {
    h.cleanup();
  }
});

test('travel 0.1.0-alpha.2 route dedupe, preserve-zoom focus, safe image upload/serving, and inline Markdown/image notes', async () => {
  const h = createHarness({});
  const topicId = h.topic.id;
  try {
    // 1. Safe image upload & media serving route
    const uploadHandler = h.routes.get('POST /api/plugins/travel/upload-image');
    const mediaHandler = h.routes.get('GET /api/plugins/travel/media/:topicId/:file');
    assert.ok(uploadHandler && mediaHandler, 'upload-image and media serving routes must be registered');

    // Valid 1x1 PNG
    const pngB64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b8AAAAASUVORK5CYII=';
    const uploaded = (await uploadHandler!({
      body: { topicId, mimeType: 'image/png', dataBase64: `data:image/png;base64,${pngB64}`, filename: '布尔津夜市.png' },
    })) as any;
    assert.match(uploaded.url, new RegExp(`^/api/plugins/travel/media/${topicId}/img_[a-z0-9]+_[a-f0-9]+\\.png$`));
    assert.equal(uploaded.markdown, `![布尔津夜市](${uploaded.url})`);

    // Serve back uploaded PNG with safe headers
    let servedStatus = 0;
    let servedHeaders: Record<string, string> = {};
    let servedBuf: Buffer | null = null;
    await mediaHandler!({
      params: { topicId, file: uploaded.filename },
      res: {
        writeHead: (code: number, headers: Record<string, string>) => {
          servedStatus = code;
          servedHeaders = headers;
        },
        end: (buf: Buffer) => {
          servedBuf = buf;
        },
      },
    });
    assert.equal(servedStatus, 200);
    assert.equal(servedHeaders['content-type'], 'image/png');
    assert.equal(servedHeaders['x-content-type-options'], 'nosniff');
    assert.equal(servedBuf!.toString('base64'), pngB64);

    // Reject SVG (XSS vector), mismatched magic bytes, and path traversal
    assert.throws(
      () => uploadHandler!({ body: { topicId, mimeType: 'image/svg+xml', dataBase64: Buffer.from('<svg/>').toString('base64') } }),
      /仅支持 PNG/,
    );
    assert.throws(
      () => uploadHandler!({ body: { topicId, mimeType: 'image/png', dataBase64: Buffer.from('not-a-png-file').toString('base64') } }),
      /文件头/,
    );
    assert.throws(
      () => mediaHandler!({ params: { topicId, file: '../topic.json' }, res: {} }),
      /无效的图片路径/,
    );

    // 2. routePanel dedupe & scheduleTimeline unified Markdown/image preview (no .tr-route-expand or .tr-ref-add!)
    const prevPDL = (globalThis as any).PDL_COMPONENTS;
    const prevH = (globalThis as any).h;
    (globalThis as any).PDL_COMPONENTS = {};
    (globalThis as any).h = undefined;
    try {
      const compCode = readFileSync(new URL('../console/components.js', import.meta.url), 'utf8');
      const mapHtml = readFileSync(new URL('../web/map.html', import.meta.url), 'utf8');
      new Function(compCode)();

      const rpHtml = (globalThis as any).PDL_COMPONENTS['plugin:travel/routePanel']({
        bundle: {
          trip: { id: 't1', title: '新疆' },
          days: [{ dayIndex: 3, date: '2026-09-30', title: 'D3' }],
          stops: [{ id: 'st_night', dayIndex: 3, kind: 'food', name: '布尔津河堤夜市', notes: '烤狗鱼与格瓦斯', status: 'planned' }],
          legs: [],
          draftMarkers: [],
          draftRoutes: [],
        },
        visibleDays: [{ dayIndex: 3, date: '2026-09-30', title: 'D3' }],
        selectedStopId: 'st_night',
      });
      assert.match(rpHtml, /class="tr-route-item selected"/, 'clicked stop highlights cleanly in right route list');
      assert.doesNotMatch(rpHtml, /tr-route-expand|<textarea/, 'right route list must not duplicate map popup notes editor');

      const detailStop = {
        id: 'st_night',
        dayIndex: 3,
        kind: 'food',
        name: '布尔津河堤夜市',
        startTime: '20:00',
        endTime: '21:30',
        notes: `## 必吃\n- **烤狗鱼** & 格瓦斯\n![夜市实拍](${uploaded.url})\n攻略 https://example.com/burqin\n[华山](https://en.wikipedia.org/wiki/Mount_Hua_(China))\n[badlink](javascript:alert(1))\n<script>alert(1)</script>\n![bad](javascript:alert(1))`,
        references: [{ title: '旧参考链接', url: 'https://example.com/legacy' }],
        status: 'planned',
      };
      const tlHtml = (globalThis as any).PDL_COMPONENTS['plugin:travel/scheduleTimeline']({
        bundle: {
          trip: { id: 't1', title: '新疆' },
          days: [{ dayIndex: 3, date: '2026-09-30', title: 'D3' }],
          stops: [detailStop],
          legs: [],
          prepItems: [],
        },
        visibleDays: [{ dayIndex: 3, date: '2026-09-30', title: 'D3' }],
        selectedStopId: 'st_night',
        detailStop,
      });
      assert.doesNotMatch(tlHtml, /tr-ref-add|tr-ref-list/, 'schedule detail card must not show standalone reference form');
      assert.match(tlHtml, /data-act="plugin:travel\/pickScheduleImage"/, 'schedule detail card exposes image picker button');
      assert.match(tlHtml, new RegExp(`<img class="tr-md-img" src="${uploaded.url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`), 'pasted image renders in preview');
      assert.match(tlHtml, /<strong>烤狗鱼<\/strong>/, 'bold Markdown renders cleanly');
      assert.match(tlHtml, /href="https:\/\/example\.com\/burqin"/, 'bare URL auto-links safely');
      assert.match(tlHtml, /href="https:\/\/en\.wikipedia\.org\/wiki\/Mount_Hua_\(China\)"/, 'URL with balanced parentheses renders cleanly');
      assert.doesNotMatch(tlHtml, /badlink\)/, 'rejected javascript: link with parens must not leave stray closing parenthesis');
      assert.match(tlHtml, /href="https:\/\/example\.com\/legacy"/, 'legacy references remain clickable in preview');
      assert.doesNotMatch(tlHtml, /<script>alert\(1\)<\/script>/, 'raw HTML must be escaped');
      assert.doesNotMatch(tlHtml, /src="javascript:/, 'javascript: image URL must be rejected');

      // 3. Verify map.html preserves zoom on stop/draft focus, supports double-click zoom without blank-click pin hijack, and renders draggable coordinate pushpin
      assert.doesNotMatch(mapHtml, /if \(state\.zoom < 12\.5\) state\.zoom = 13\.5/, 'focusing stop must not forcibly change zoom level');
      assert.doesNotMatch(mapHtml, /if \(state\.zoom < 12\.0\) state\.zoom = 12\.5/, 'focusing draft must not forcibly change zoom level');
      assert.match(mapHtml, /data-popup-act', 'edit'/, 'map popup supports direct inline editing');
      assert.match(mapHtml, /id = 'draft-pin-marker'/, 'coordinate pushpin renders draggable marker element');
      assert.match(mapHtml, /draggable: true/, 'native Amap/Google coordinate pushpins must be draggable');
      assert.match(mapHtml, /if \(!state\.pickMode\) \{[\s\S]*?return;/, 'normal browsing mode must not drop a pin on blank map click');
      assert.match(mapHtml, /if \(state\.pinDragging\) return;/, 'active pushpin drag must never be interrupted by re-render');
      assert.match(mapHtml, /if \(!state\.pickInspect\.fromPinMode\)/, 'coordinate pushpin mode must not auto-snap to nearby POIs');
      assert.match(mapHtml, /cancelOrRollbackPinModeClick/, 'double-click in pin mode must cancel or roll back single-click move');
    } finally {
      (globalThis as any).PDL_COMPONENTS = prevPDL;
      (globalThis as any).h = prevH;
    }

    // 4. Verify view.mjs bridges uploadNoteImage & saveStopInline directly
    const viewPath = new URL('../console/view.mjs', import.meta.url).href;
    const viewMod = (await import(viewPath)).default;
    const g = globalThis as any;
    const prev = { S: g.S, HL: g.HL, VM: g.VM, render: g.render, toast: g.toast, window: g.window, document: g.document };
    const reqs: { method: string; path: string; body: any }[] = [];
    const frameMsgs: any[] = [];
    const fakeFrame = { contentWindow: { postMessage: (m: any) => frameMsgs.push(m) } };
    try {
      g.S = { plug: { travel: {} } };
      g.HL = { topic: { id: topicId, title: '新疆' } };
      g.render = () => {};
      g.toast = () => {};
      g.window = { location: { origin: 'http://127.0.0.1:4170' }, addEventListener: () => {} };
      g.document = { addEventListener: () => {}, querySelectorAll: () => [], querySelector: () => null };
      g.VM = {
        plugin: () => ({
          board: {
            hasTrip: true,
            activeTripId: 'trip_xj',
            topicPlans: [{ id: 'trip_xj', title: '新疆' }],
            trips: [],
            bundle: {
              trip: { id: 'trip_xj', title: '新疆', region: 'cn', homeTimezone: 'Asia/Shanghai' },
              days: [{ dayIndex: 3, date: '2026-09-30', title: 'D3' }],
              stops: [{ id: 'st_night', tripId: 'trip_xj', dayIndex: 3, kind: 'food', name: '布尔津河堤夜市', notes: '旧说明' }],
              legs: [],
              prepItems: [],
              draftMarkers: [],
              draftRoutes: [],
            },
          },
          load: false,
          pending: false,
        }),
      };
      const ctrl = viewMod({
        signal: new AbortController().signal,
        render: () => g.render(true),
        request: async (method: string, path: string, body: any) => {
          reqs.push({ method, path, body });
          if (path.endsWith('/upload-image')) return { url: uploaded.url, markdown: uploaded.markdown };
          return { ok: true };
        },
        dialog: () => {
          throw new Error('inline map edit must never open a modal dialog');
        },
      });
      ctrl.models.workbench();

      await ctrl.actions.mapMessage(
        { type: 'uploadNoteImage', reqId: 3, mimeType: 'image/png', dataBase64: pngB64, filename: 'night.png' },
        fakeFrame,
      );
      assert.equal(frameMsgs[0].type, 'travel-upload-result');
      assert.equal(frameMsgs[0].reqId, 3);
      assert.equal(frameMsgs[0].url, uploaded.url);

      await ctrl.actions.mapMessage(
        {
          type: 'saveStopInline',
          stopId: 'st_night',
          name: '布尔津河堤夜市（已改）',
          notes: `新说明\n${uploaded.markdown}`,
          preservedView: { center: { lat: 47.7051, lng: 86.8622 }, zoom: 13.4 },
        },
        fakeFrame,
      );
      assert.equal(reqs[1]!.path, '/api/plugins/travel/stop');
      assert.equal(reqs[1]!.body.name, '布尔津河堤夜市（已改）');
      assert.ok(reqs[1]!.body.notes.includes(uploaded.markdown));
      assert.equal(frameMsgs[1].type, 'travel-inline-saved');

      // Preserved viewport survives map writes (and clears on date filter / plan switch)
      const wbAfterSave = ctrl.models.workbench();
      assert.deepEqual(wbAfterSave.mapPayload.preservedView, { center: { lat: 47.7051, lng: 86.8622 }, zoom: 13.4 });

      await ctrl.actions.mapMessage(
        { type: 'viewportChange', tripId: 'trip_xj', viewportKey: 'all', view: { center: { lat: 43.802, lng: 87.618 }, zoom: 14.2 } },
        fakeFrame,
      );
      assert.deepEqual(ctrl.models.workbench().mapPayload.preservedView, { center: { lat: 43.802, lng: 87.618 }, zoom: 14.2 });

      await ctrl.actions.mapMessage(
        { type: 'removeStopFromMap', stopId: 'st_night', preservedView: { center: { lat: 43.81, lng: 87.62 }, zoom: 13.8 } },
        fakeFrame,
      );
      assert.equal(reqs[2]!.path, '/api/plugins/travel/stop-remove');
      assert.deepEqual(ctrl.models.workbench().mapPayload.preservedView, { center: { lat: 43.81, lng: 87.62 }, zoom: 13.8 });

      ctrl.actions.clearDateRange();
      assert.equal(ctrl.models.workbench().mapPayload.preservedView, null, 'date filter reset clears preservedView for clean re-fit');
    } finally {
      g.S = prev.S;
      g.HL = prev.HL;
      g.VM = prev.VM;
      g.render = prev.render;
      g.toast = prev.toast;
      g.window = prev.window;
      g.document = prev.document;
    }
  } finally {
    h.cleanup();
  }
});

test('the bundled skills directory exposes both travel and travel-research skills with valid Hostlet frontmatter and guardrails', () => {
  const h = createHarness({});
  try {
    const [skillDir] = h.skillDirs;
    assert.ok(skillDir && existsSync(skillDir), 'the registered skills directory should exist');

    // Mirror Hostlet skills plugin frontmatter extraction (single-line name/description fields)
    const parseFrontmatter = (text: string) => {
      const head = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '';
      const field = (key: string) =>
        new RegExp(`^${key}:[ \\t]*(.+)$`, 'm').exec(head)?.[1]?.trim().replace(/^["']|["']$/g, '');
      return { name: field('name'), description: field('description') ?? '' };
    };

    const folders = readdirSync(skillDir, { withFileTypes: true })
      .filter((entry) => !entry.name.startsWith('.') && (entry.isDirectory() || entry.isSymbolicLink()))
      .map((entry) => entry.name)
      .sort();
    assert.deepEqual(folders, ['travel', 'travel-research']);

    const travelText = readFileSync(join(skillDir, 'travel', 'SKILL.md'), 'utf8');
    const travelMeta = parseFrontmatter(travelText);
    assert.equal(travelMeta.name, 'travel');
    assert.ok(travelMeta.description.length > 10);
    assert.match(travelText, /skill_read\(\{\s*name:\s*"travel-research"\s*\}\)/);
    assert.match(travelText, /travel\.inspect_point/);
    assert.match(travelText, /travel\.draft_marker_upsert/);
    assert.match(travelText, /shortLabel/);

    const researchText = readFileSync(join(skillDir, 'travel-research', 'SKILL.md'), 'utf8');
    const researchMeta = parseFrontmatter(researchText);
    assert.equal(researchMeta.name, 'travel-research');
    assert.ok(researchMeta.description.length > 10);

    // Safety & freshness veto guardrails (official advisories judged by active validity, not a 3-month cutoff)
    assert.match(researchText, /中国领事服务网/);
    assert.match(researchText, /US Department of State/);
    assert.match(researchText, /UK FCDO/);
    assert.match(researchText, /乌克兰/);
    assert.match(researchText, /加沙/);
    assert.match(researchText, /非洲/);
    assert.match(researchText, /核验日期/);
    assert.match(researchText, /绝不因发布或修订日期早于 3 个月而过滤仍有效的官方限制/);
    assert.match(researchText, /单一有效官方警示即可独立触发前置否决并劝阻/);
    assert.match(researchText, /独立第二来源用于补充核验/);

    // Blocklist & authoritative source matrix
    assert.match(researchText, /严禁使用百度百科/);
    assert.match(researchText, /Wikipedia/);
    assert.match(researchText, /Wikivoyage/);
    assert.match(researchText, /文化和旅游局/);
    assert.match(researchText, /国家公园/);

    // Multi-source cross-verification & tool grounding
    assert.match(researchText, /至少通过 2 个独立/);
    assert.match(researchText, /travel\.search_poi/);
    assert.match(researchText, /travel\.plan_route/);
    assert.match(researchText, /travel\.weather/);
    assert.match(researchText, /references/);
  } finally {
    h.cleanup();
  }
});

test('travel 0.1.0-alpha.5: schedule timeline collapses contiguous empty hour columns across visible days with per-band & global toggles', async () => {
  const prevPDL = (globalThis as any).PDL_COMPONENTS;
  const prevH = (globalThis as any).h;
  (globalThis as any).PDL_COMPONENTS = {};
  (globalThis as any).h = undefined;
  try {
    const compCode = readFileSync(new URL('../console/components.js', import.meta.url), 'utf8');
    const cssCode = readFileSync(new URL('../console/components.css', import.meta.url), 'utf8');
    new Function(compCode)();
    const renderTl = (globalThis as any).PDL_COMPONENTS['plugin:travel/scheduleTimeline'];

    // 1. Multi-day Northern Xinjiang-style schedule: 09-20 untimed prep + D1 07:00-21:30 + D2 08:00-11:50 & 13:00-20:00 + empty D3
    // 00:00-07:00 (7h) and 22:00-24:00 (2h) are empty across ALL visible rows -> collapse to 56px each.
    // 12:00-13:00 is empty on D2 but occupied on D1 (and even if 1h empty, <2h does not collapse).
    const days = [
      { dayIndex: 0, date: '2027-09-20', title: '行前筹备' },
      { dayIndex: 1, date: '2027-09-28', title: '出发' },
      { dayIndex: 2, date: '2027-09-29', title: '骑行' },
      { dayIndex: 3, date: '2027-09-30', title: '休整' },
    ];
    const stops = [
      { id: 'p0', dayIndex: 0, kind: 'prep', name: '托运摩托车', status: 'planned' },
      { id: 'd1_am', dayIndex: 1, kind: 'transit_hub', name: '深圳飞乌鲁木齐', startTime: '07:00', endTime: '12:30', status: 'planned' },
      { id: 'd1_pm', dayIndex: 1, kind: 'hotel', name: '乌鲁木齐酒店入住', startTime: '14:00', endTime: '21:30', status: 'planned' },
      { id: 'd2_am', dayIndex: 2, kind: 'sight', name: '天山天池', startTime: '08:00', endTime: '11:50', status: 'planned' },
      { id: 'd2_pm', dayIndex: 2, kind: 'sight', name: '独山子大峡谷', startTime: '13:10', endTime: '20:00', status: 'planned' },
    ];
    const foldedHtml = renderTl({
      bundle: { trip: { id: 'trip_xj_fold', title: '北疆摩旅' }, days, stops, legs: [], prepItems: [] },
      visibleDays: days,
      hourPx: 100,
    });
    // Active hours = 07..22 (15h * 100 = 1500px) + 2 collapsed bands (2 * 56 = 112px) + 88px day col = 1700px
    assert.match(foldedHtml, /width:1700px;min-width:1700px/, 'folded canvas should shrink from 2488px to 1700px');
    assert.match(foldedHtml, /data-initial-scroll-px="0"/, 'leading folded band brings 07:00 immediately to initial viewport left');
    assert.match(foldedHtml, /class="tr-tl-fold-head"[^>]*data-band="0-7"[^>]*><span>00–07<\/span>/, '00:00-07:00 folds into 00–07 header');
    assert.match(foldedHtml, /class="tr-tl-fold-head"[^>]*data-band="22-24"[^>]*><span>22–24<\/span>/, '22:00-24:00 folds into 22–24 header');
    assert.match(foldedHtml, /class="tr-tl-fold-band"[^>]*data-band="0-7"/, 'rows render clickable vertical fold strips');
    assert.match(foldedHtml, /data-act="plugin:travel\/toggleTimelineCollapseAll" data-mode="expand"[^>]*>展开 24h<\/button>/);
    assert.match(foldedHtml, /class="tr-tl-gap-inner"/, 'horizontal gap label wraps inside sticky inner container');
    assert.match(cssCode, /\.tr-tl-canvas\s*\{\s*min-width:\s*0;/, 'CSS .tr-tl-canvas must not force 2488px min-width floor');

    // 2. Single-hour empty gap (<2h) must NOT collapse; cross-midnight stay (22:00-06:30) keeps 22:00-24:00 expanded!
    const nightHtml = renderTl({
      bundle: {
        trip: { id: 'trip_night', title: '夜宿测试' },
        days: [{ dayIndex: 1, date: '2027-10-01', title: 'D1' }],
        stops: [
          { id: 'n_am', dayIndex: 1, kind: 'sight', name: '上午参观', startTime: '08:00', endTime: '11:00', status: 'planned' },
          { id: 'n_pm', dayIndex: 1, kind: 'food', name: '午后餐叙', startTime: '12:00', endTime: '22:00', status: 'planned' },
          { id: 'n_stay', dayIndex: 1, kind: 'hotel', name: '夜宿营地', startTime: '22:00', endTime: '06:30', status: 'planned' },
        ],
        legs: [],
        prepItems: [],
      },
      visibleDays: [{ dayIndex: 1, date: '2027-10-01', title: 'D1' }],
      hourPx: 100,
    });
    assert.match(nightHtml, /data-band="0-8"/, '00:00-08:00 collapses cleanly');
    assert.doesNotMatch(nightHtml, /data-band="11-12"/, 'single 1-hour gap (11:00-12:00) must NOT collapse');
    assert.doesNotMatch(nightHtml, /data-band="22-24"/, 'cross-midnight 22:00-06:30 stay keeps 22:00-24:00 expanded');

    // 3. Instant point-in-time pill protects its visual footprint hours from collapsing!
    const instantHtml = renderTl({
      bundle: {
        trip: { id: 'trip_inst', title: '节点保护' },
        days: [{ dayIndex: 0, date: '2027-09-20', title: '筹备' }],
        stops: [
          { id: 'i1', dayIndex: 0, kind: 'prep', name: '上午九点半全员核对装备并办理托运手续', startTime: '09:30', endTime: '09:30', status: 'planned' },
        ],
        legs: [],
        prepItems: [],
      },
      visibleDays: [{ dayIndex: 0, date: '2027-09-20', title: '筹备' }],
      hourPx: 100,
    });
    assert.match(instantHtml, /data-band="0-9"/, 'hours before 09:30 collapse cleanly');
    assert.doesNotMatch(instantHtml, /data-band="10-24"/, 'hours overlapped by instant pill visual width must stay expanded');
    assert.match(instantHtml, /data-band="12-24"/, 'empty hours after instant pill footprint collapse cleanly');

    // 4. All-empty / untimed-only schedule must NOT collapse the 24h axis
    const emptyHtml = renderTl({
      bundle: {
        trip: { id: 'trip_empty_sched', title: '全空日程' },
        days: [{ dayIndex: 1, date: '2027-10-01', title: 'D1' }],
        stops: [{ id: 'u1', dayIndex: 1, kind: 'prep', name: '待定事项', status: 'planned' }],
        legs: [],
        prepItems: [],
      },
      visibleDays: [{ dayIndex: 1, date: '2027-10-01', title: 'D1' }],
      hourPx: 100,
    });
    assert.match(emptyHtml, /width:2488px;min-width:2488px/, 'schedule with zero timed activities keeps full 24h canvas');
    assert.doesNotMatch(emptyHtml, /tr-tl-fold-head/, 'zero timed activities renders no collapsed hour bands');
    assert.doesNotMatch(emptyHtml, /tr-tl-fold-toggle/, 'toolbar hides fold toggle when no collapsible bands exist');

    // 5. Expanding a single band keeps other bands folded; expanding all shows 折叠空时段 button
    const partialHtml = renderTl({
      bundle: { trip: { id: 'trip_xj_fold', title: '北疆摩旅' }, days, stops, legs: [], prepItems: [] },
      visibleDays: days,
      hourPx: 100,
      expandedHourBands: ['0-7'],
    });
    assert.doesNotMatch(partialHtml, /data-band="0-7"/, 'manually expanded 0-7 band renders full hours');
    assert.match(partialHtml, /data-band="22-24"/, 'other empty band 22-24 remains collapsed');
    assert.match(partialHtml, /data-act="plugin:travel\/toggleTimelineCollapseAll" data-mode="collapse"[^>]*>折叠空时段<\/button>/, 'partial expand switches toolbar toggle to 1-click 折叠空时段');
    assert.match(partialHtml, /width:2344px;min-width:2344px/, '0-7 expanded + 22-24 collapsed = 22*100 + 56 + 88 = 2344px');

    const fullHtml = renderTl({
      bundle: { trip: { id: 'trip_xj_fold', title: '北疆摩旅' }, days, stops, legs: [], prepItems: [] },
      visibleDays: days,
      hourPx: 100,
      collapseEmptyHours: false,
    });
    assert.match(fullHtml, /width:2488px;min-width:2488px/);
    assert.doesNotMatch(fullHtml, /tr-tl-fold-head/);
    assert.match(fullHtml, /data-act="plugin:travel\/toggleTimelineCollapseAll" data-mode="collapse"[^>]*>折叠空时段<\/button>/);

    // 6. Filtering visibleDays recomputes empty bands for the filtered day subset only
    const filteredD2Html = renderTl({
      bundle: { trip: { id: 'trip_xj_fold', title: '北疆摩旅' }, days, stops, legs: [], prepItems: [] },
      visibleDays: [days[2]],
      hourPx: 100,
    });
    assert.match(filteredD2Html, /data-band="0-8"/, 'filtering to D2 (starts 08:00) collapses 00:00-08:00');
    assert.match(filteredD2Html, /data-band="20-24"/, 'filtering to D2 (ends 20:00) collapses 20:00-24:00');
  } finally {
    (globalThis as any).PDL_COMPONENTS = prevPDL;
    (globalThis as any).h = prevH;
  }

  // 7. Verify view.mjs actions toggleTimelineHourBand & toggleTimelineCollapseAll + trip-scoped isolation
  const viewPath = new URL('../console/view.mjs', import.meta.url).href;
  const viewMod = (await import(viewPath)).default;
  const g = globalThis as any;
  const prev = { S: g.S, HL: g.HL, VM: g.VM, render: g.render, window: g.window, document: g.document };
  try {
    g.S = { plug: {} };
    g.HL = { topic: { id: 'top_fold_ui', title: '折叠交互测试' } };
    g.render = () => {};
    g.window = undefined;
    g.document = undefined;

    let activeTrip = { id: 'trip_A', title: 'A', region: 'cn', defaultProvider: 'amap' };
    g.VM = {
      plugin: () => ({
        board: {
          hasTrip: true,
          activeTripId: activeTrip.id,
          topicPlans: [{ id: activeTrip.id, title: activeTrip.title, isActive: true }],
          trips: [],
          mapConfig: {},
          bundle: { trip: activeTrip, days: [{ dayIndex: 1, date: '2027-10-01', title: 'D1' }], stops: [], legs: [], prepItems: [] },
          mapData: { tripId: activeTrip.id, stops: [], legs: [], draftMarkers: [], draftRoutes: [] },
        },
        load: false,
        pending: false,
      }),
    };
    const ctrl = viewMod({ signal: new AbortController().signal, render: () => g.render(true), request: async () => ({}), dialog: () => {} });
    assert.equal(ctrl.models.workbench().scheduleProps.collapseEmptyHours, true);
    assert.deepEqual(ctrl.models.workbench().scheduleProps.expandedHourBands, []);

    ctrl.actions.toggleTimelineHourBand({ band: '0-7' });
    assert.equal(ctrl.models.workbench().scheduleProps.collapseEmptyHours, true);
    assert.deepEqual(ctrl.models.workbench().scheduleProps.expandedHourBands, ['0-7']);

    ctrl.actions.toggleTimelineCollapseAll({ mode: 'expand' });
    assert.equal(ctrl.models.workbench().scheduleProps.collapseEmptyHours, false);
    assert.deepEqual(ctrl.models.workbench().scheduleProps.expandedHourBands, []);

    ctrl.actions.toggleTimelineCollapseAll({ mode: 'collapse' });
    assert.equal(ctrl.models.workbench().scheduleProps.collapseEmptyHours, true);
    assert.deepEqual(ctrl.models.workbench().scheduleProps.expandedHourBands, []);

    // Trip switch isolates manually expanded bands
    ctrl.actions.toggleTimelineHourBand({ band: '22-24' });
    assert.deepEqual(ctrl.models.workbench().scheduleProps.expandedHourBands, ['22-24']);
    activeTrip = { id: 'trip_B', title: 'B', region: 'cn', defaultProvider: 'amap' };
    assert.deepEqual(ctrl.models.workbench().scheduleProps.expandedHourBands, [], 'switching to another plan resets per-band expansions');

    // 8. Regression for Dex's 4-fold zoom drift test (00-07, 11-13, 16-19, 22-24):
    // Aligning 14:00 at 100px/h (scrollLeft=607) must keep 14:00 anchored at 150px/h (857), 240px/h (1307),
    // and zooming back down 240 -> 150 -> 100 -> 60 (857 -> 607 -> 407) with ZERO drift, even if browser
    // fires a clamping scroll event while shrinking the canvas!
    const prevPDL2 = g.PDL_COMPONENTS;
    const prevH2 = g.h;
    const prevRaf2 = g.requestAnimationFrame;
    g.PDL_COMPONENTS = {};
    g.h = undefined;
    try {
      const compCode = readFileSync(new URL('../console/components.js', import.meta.url), 'utf8');
      new Function(compCode)();
      const renderTl2 = g.PDL_COMPONENTS['plugin:travel/scheduleTimeline'];

      const fourFoldDays = [
        { dayIndex: 1, date: '2027-10-01', title: 'D1' },
        { dayIndex: 2, date: '2027-10-02', title: 'D2' },
      ];
      const fourFoldStops = [
        { id: 'f1', dayIndex: 1, kind: 'sight', name: '早段', startTime: '07:00', endTime: '09:00', status: 'planned' },
        { id: 'f2', dayIndex: 1, kind: 'sight', name: '午段', startTime: '13:00', endTime: '16:00', status: 'planned' },
        { id: 'f3', dayIndex: 1, kind: 'food', name: '晚段', startTime: '19:00', endTime: '21:00', status: 'planned' },
        { id: 'f4', dayIndex: 2, kind: 'sight', name: '次日早', startTime: '08:00', endTime: '11:00', status: 'planned' },
        { id: 'f5', dayIndex: 2, kind: 'sight', name: '次日午', startTime: '14:00', endTime: '16:00', status: 'planned' },
        { id: 'f6', dayIndex: 2, kind: 'lodging', name: '次日晚', startTime: '19:00', endTime: '22:00', status: 'planned' },
      ];
      activeTrip = { id: 'trip_4fold', title: '四段折叠缩放回归', region: 'cn', defaultProvider: 'amap' };
      g.VM = {
        plugin: () => ({
          board: {
            hasTrip: true,
            activeTripId: activeTrip.id,
            topicPlans: [{ id: activeTrip.id, title: activeTrip.title, isActive: true }],
            trips: [],
            mapConfig: {},
            bundle: { trip: activeTrip, days: fourFoldDays, stops: fourFoldStops, legs: [], prepItems: [] },
            mapData: { tripId: activeTrip.id, stops: [], legs: [], draftMarkers: [], draftRoutes: [] },
          },
          load: false,
          pending: false,
        }),
      };

      const extractAxisMap = (hourPx: number, expandedHourBands: string[] = []) => {
        const html = renderTl2({
          bundle: { trip: activeTrip, days: fourFoldDays, stops: fourFoldStops, legs: [], prepItems: [] },
          visibleDays: fourFoldDays,
          hourPx,
          expandedHourBands,
        });
        const m = /data-axis-map="([^"]+)"/.exec(html);
        assert.ok(m, `scheduleTimeline must emit data-axis-map at ${hourPx}px/h`);
        return m[1]!.replace(/&quot;/g, '"').replace(/&amp;/g, '&');
      };

      const attrs = new Map<string, string>([
        ['data-initial-scroll-px', '0'],
        ['data-axis-map', extractAxisMap(100)],
      ]);
      const listeners: Record<string, (() => void)[]> = {};
      let rulerClientWidth = 1214; // 10*100 + 4*56 - 10
      const mockEl: any = {
        scrollLeft: 0,
        getAttribute: (k: string) => attrs.get(k) ?? null,
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        querySelector: (sel: string) => (sel === '.tr-tl-ruler' ? { clientWidth: rulerClientWidth } : null),
        addEventListener: (ev: string, fn: () => void) => { (listeners[ev] ||= []).push(fn); },
        triggerScroll(left: number) { this.scrollLeft = left; (listeners.scroll || []).forEach((fn) => fn()); },
      };

      g.S.plug.travel.top_fold_ui.tab = 'schedule';
      g.S.plug.travel.top_fold_ui.tlHourPx = 100;
      g.S.plug.travel.top_fold_ui.tlCollapseEmpty = true;
      g.document = { querySelector: (sel: string) => (sel === '.tr-tl-main' ? mockEl : null) };
      g.requestAnimationFrame = (fn: () => void) => { fn(); return 1; };

      // Mount at 100px/h and align 14:00 (scrollLeft = 607)
      ctrl.models.workbench();
      mockEl.triggerScroll(607);

      // Zoom 100 -> 150: 14:00 is at 50% of 1714 = 857 (NOT 911!)
      g.render = () => {
        attrs.set('data-axis-map', extractAxisMap(150));
        rulerClientWidth = 1714;
        ctrl.models.workbench();
      };
      ctrl.actions.zoomTimelineIn();
      assert.equal(mockEl.scrollLeft, 857, '100 -> 150px/h across 2 leading folded bands keeps 14:00 at exact 857px (0px drift)');

      // Zoom 150 -> 240: 14:00 is at 50% of 2614 = 1307 (NOT 1458!)
      g.render = () => {
        attrs.set('data-axis-map', extractAxisMap(240));
        rulerClientWidth = 2614;
        ctrl.models.workbench();
      };
      ctrl.actions.zoomTimelineIn();
      assert.equal(mockEl.scrollLeft, 1307, '150 -> 240px/h keeps 14:00 at exact 1307px (0px drift)');

      // Zoom 240 -> 150 while simulating a browser shrink-clamp scroll event before rAF!
      g.render = () => {
        attrs.set('data-axis-map', extractAxisMap(150));
        rulerClientWidth = 1714;
        mockEl.triggerScroll(900); // synthetic browser clamp during shrink must be ignored!
        ctrl.models.workbench();
      };
      ctrl.actions.zoomTimelineOut();
      assert.equal(mockEl.scrollLeft, 857, '240 -> 150px/h ignores synthetic shrink clamp and anchors 14:00 at exact 857px');

      // Zoom 150 -> 100 -> 60: 607 -> 407
      g.render = () => {
        attrs.set('data-axis-map', extractAxisMap(100));
        rulerClientWidth = 1214;
        ctrl.models.workbench();
      };
      ctrl.actions.zoomTimelineOut();
      assert.equal(mockEl.scrollLeft, 607, '150 -> 100px/h returns 14:00 to exact 607px');

      g.render = () => {
        attrs.set('data-axis-map', extractAxisMap(60));
        rulerClientWidth = 814;
        ctrl.models.workbench();
      };
      ctrl.actions.zoomTimelineOut();
      assert.equal(mockEl.scrollLeft, 407, '100 -> 60px/h anchors 14:00 at exact 407px (0px drift)');

      // 9. Regression for Dex's r2 finding (single-band expand at scrollLeft=35 -> zoom in/out):
      // Scroll to 35px while 00-07 is folded (~04:25), click to expand 00-07 (scrollLeft stays 35px -> ~00:21),
      // then zoom in (100 -> 150 -> 240) and out (240 -> 150 -> 100 -> 60): must stay anchored at ~00:21,
      // NEVER jump to 04:25 (~659px)!
      g.render = () => {
        attrs.set('data-axis-map', extractAxisMap(100));
        rulerClientWidth = 1214;
        ctrl.models.workbench();
      };
      ctrl.actions.resetTimelineZoom();
      mockEl.triggerScroll(35);

      // Expand 00-07: active hours become 17h (0..11, 13..16, 19..22) + 3 folds (168px) -> trackPx = 17*hourPx + 168
      const rulerWPartial = (hrPx: number) => 17 * hrPx + 3 * 56 - 10;
      g.render = () => {
        attrs.set('data-axis-map', extractAxisMap(100, ['0-7']));
        rulerClientWidth = rulerWPartial(100);
        ctrl.models.workbench();
      };
      ctrl.actions.toggleTimelineHourBand({ band: '0-7' });
      assert.equal(mockEl.scrollLeft, 35, 'single-band expand keeps scrollLeft at 35px (~00:21)');

      // Zoom 100 -> 150 directly after single-band expand: 35px at 100px/h (~21.1 min) -> ~53px at 150px/h (NOT 659px!)
      g.render = () => {
        attrs.set('data-axis-map', extractAxisMap(150, ['0-7']));
        rulerClientWidth = rulerWPartial(150);
        ctrl.models.workbench();
      };
      ctrl.actions.zoomTimelineIn();
      assert.ok(mockEl.scrollLeft >= 52 && mockEl.scrollLeft <= 54, `expected ~53px (~00:21) at 150px/h, got ${mockEl.scrollLeft}`);

      // Zoom 150 -> 240: ~21.1 min -> ~84px at 240px/h
      g.render = () => {
        attrs.set('data-axis-map', extractAxisMap(240, ['0-7']));
        rulerClientWidth = rulerWPartial(240);
        ctrl.models.workbench();
      };
      ctrl.actions.zoomTimelineIn();
      assert.ok(mockEl.scrollLeft >= 83 && mockEl.scrollLeft <= 86, `expected ~84px (~00:21) at 240px/h, got ${mockEl.scrollLeft}`);

      // Zoom back down 240 -> 150 -> 100 -> 60: returns cleanly to 53 -> 35 -> 21
      g.render = () => {
        attrs.set('data-axis-map', extractAxisMap(150, ['0-7']));
        rulerClientWidth = rulerWPartial(150);
        ctrl.models.workbench();
      };
      ctrl.actions.zoomTimelineOut();
      assert.ok(mockEl.scrollLeft >= 52 && mockEl.scrollLeft <= 54, `expected ~53px returning to 150px/h, got ${mockEl.scrollLeft}`);

      g.render = () => {
        attrs.set('data-axis-map', extractAxisMap(100, ['0-7']));
        rulerClientWidth = rulerWPartial(100);
        ctrl.models.workbench();
      };
      ctrl.actions.zoomTimelineOut();
      assert.equal(mockEl.scrollLeft, 35, 'returning to 100px/h restores exact 35px (~00:21)');

      g.render = () => {
        attrs.set('data-axis-map', extractAxisMap(60, ['0-7']));
        rulerClientWidth = rulerWPartial(60);
        ctrl.models.workbench();
      };
      ctrl.actions.zoomTimelineOut();
      assert.ok(mockEl.scrollLeft >= 20 && mockEl.scrollLeft <= 22, `expected ~21px (~00:21) at 60px/h, got ${mockEl.scrollLeft}`);
    } finally {
      g.PDL_COMPONENTS = prevPDL2;
      g.h = prevH2;
      g.requestAnimationFrame = prevRaf2;
    }
  } finally {
    g.S = prev.S;
    g.HL = prev.HL;
    g.VM = prev.VM;
    g.render = prev.render;
    g.window = prev.window;
    g.document = prev.document;
  }
});

test('travel 0.1.0-alpha.8: full-bleed map HUD, main-loop auto-focus, non-destructive temp stop skip A->C, dark layer & cruise', async () => {
  const pdlRaw = readFileSync(new URL('../console/pdl.json', import.meta.url), 'utf8');
  const pdl = JSON.parse(pdlRaw);
  assert.equal(pdl.views['travel.plan'].page, 'full', 'travel.plan declares PDL page: full for full-bleed map stage');
  assert.equal(pdl.requests.board.query.tripId, undefined, 'board request does not carry stale tripId');
  const mapStageBoxes = pdl.views['travel.plan'].blocks.filter((b: any) => b.key === 'tr-map-stage');
  assert.equal(mapStageBoxes.length, 2);
  for (const box of mapStageBoxes) {
    const frameBlock = box.blocks.find((b: any) => b.type === 'frame');
    assert.equal(frameBlock.message, undefined, 'frame block must not bind dynamic data-frame-message so PDL data-island never replaces the live map iframe');
  }

  const mapHtml = readFileSync(new URL('../web/map.html', import.meta.url), 'utf8');
  assert.match(mapHtml, /id="btn-dark"/, 'map.html exposes dark basemap toggle');
  assert.match(mapHtml, /id="btn-focus"/, 'map.html exposes focus mode toggle');
  assert.match(mapHtml, /amap:\/\/styles\/darkblue/, 'Amap engine supports darkblue style');
  assert.match(mapHtml, /GOOGLE_DARK_STYLES/, 'Google Maps engine supports dark style');
  assert.match(mapHtml, /data-bypass-leg-id/, 'OSM engine renders explicit dashed temp-bypass legs');
  assert.match(mapHtml, /待算路/, 'map.html labels temp bypasses as 待算路');
  assert.match(mapHtml, /travel-cruise-start/, 'map.html supports 沿线预演 cruise trigger');
  assert.match(mapHtml, /travel-cruise-stop/, 'map.html handles parent travel-cruise-stop');
  assert.match(mapHtml, /updateNativeCruiseBeacon/, 'map.html draws cruise beacon for Amap & Google native engines');
  assert.match(mapHtml, /gm-bypass-badge/, 'Google Maps engine renders 待算路 midpoint badge on temp bypass');
  assert.match(mapHtml, /window\.addEventListener\('pagehide'/, 'map.html notifies parent if unloaded during cruise');
  assert.match(mapHtml, /data-popup-act', 'skip'/, 'stop popup offers 跳过 action');

  const { default: registerTravelView } = await import(
    new URL('../console/view.mjs', import.meta.url).href + '?v=alpha8-test'
  );
  const g = globalThis as any;
  const prev = {
    S: g.S,
    HL: g.HL,
    VM: g.VM,
    render: g.render,
    window: g.window,
    document: g.document,
    PDL_COMPONENTS: g.PDL_COMPONENTS,
    h: g.h,
    requestAnimationFrame: g.requestAnimationFrame,
  };
  let postedToIframe: any[] = [];
  let renderCount = 0;
  const docListeners: Record<string, ((e: any) => void)[]> = {};
  const winListeners: Record<string, ((e: any) => void)[]> = {};
  g.S = { cur: 'top_alpha8', plug: { travel: {} } };
  g.HL = { topic: { id: 'top_alpha8', title: '北疆摩旅' }, currentTopic: { id: 'top_alpha8', title: '北疆摩旅' } };
  g.render = () => { renderCount += 1; };
  g.requestAnimationFrame = (fn: () => void) => { fn(); return 1; };
  g.window = {
    location: { origin: 'http://127.0.0.1:4170' },
    addEventListener: (ev: string, fn: (e: any) => void) => { (winListeners[ev] ||= []).push(fn); },
  };
  let activeMockIframe: any = {
    closest: () => null,
    contentWindow: { closed: false, postMessage: (msg: any) => postedToIframe.push(msg) },
  };
  g.document = {
    addEventListener: (ev: string, fn: (e: any) => void) => { (docListeners[ev] ||= []).push(fn); },
    querySelector: (sel: string) => (sel.includes('iframe') ? activeMockIframe : null),
    querySelectorAll: (sel: string) => (sel.includes('iframe') && activeMockIframe ? [activeMockIframe] : []),
  };

  try {
    const bindings = registerTravelView({
      toast() {},
      confirm: async () => true,
      render: () => g.render(true),
      request: async () => ({}),
    });
    assert.ok(bindings, 'view.mjs registered');

    g.PDL_COMPONENTS = {};
    g.h = (v: any) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const compCode = readFileSync(new URL('../console/components.js', import.meta.url), 'utf8');
    new Function(compCode)();

    const makeBoard = (longHaul: boolean) => ({
      topicId: 'top_alpha8',
      hasTrip: true,
      activeTripId: longHaul ? 'trip_xj' : 'trip_local',
      topicPlans: [
        { id: longHaul ? 'trip_xj' : 'trip_local', title: longHaul ? '北疆环线' : '周边短途', isActive: true },
        { id: 'trip_alt', title: '318 备选', isActive: false },
      ],
      trips: [],
      mapConfig: {},
      bundle: {
        trip: { id: longHaul ? 'trip_xj' : 'trip_local', title: longHaul ? '北疆环线' : '周边短途', region: 'cn', defaultProvider: 'amap' },
        days: longHaul
          ? [
              { dayIndex: 1, date: '2026-09-29', title: '飞乌鲁木齐' },
              { dayIndex: 2, date: '2026-09-30', title: '进北疆' },
              { dayIndex: 3, date: '2026-10-01', title: '喀纳斯环线' },
            ]
          : [
              { dayIndex: 1, date: '2026-10-01', title: '市区漫游' },
            ],
        stops: longHaul
          ? [
              { id: 'st_sz', dayIndex: 1, orderIndex: 0, kind: 'origin', name: '深圳宝安机场', status: 'planned' },
              { id: 'st_urq', dayIndex: 2, orderIndex: 0, kind: 'transit_hub', name: '乌鲁木齐', status: 'planned' },
              { id: 'st_brq', dayIndex: 2, orderIndex: 1, kind: 'sight', name: '布尔津', status: 'planned' },
              { id: 'st_kns', dayIndex: 3, orderIndex: 0, kind: 'sight', name: '喀纳斯', status: 'planned' },
              { id: 'st_ret', dayIndex: 3, orderIndex: 1, kind: 'return', name: '深圳返程', status: 'planned' },
            ]
          : [
              { id: 'st_a', dayIndex: 1, orderIndex: 0, kind: 'sight', name: '夫子庙', status: 'planned' },
              { id: 'st_b', dayIndex: 1, orderIndex: 1, kind: 'sight', name: '新街口', status: 'planned' },
              { id: 'st_c', dayIndex: 1, orderIndex: 2, kind: 'sight', name: '玄武湖', status: 'planned' },
            ],
        legs: longHaul
          ? [
              { id: 'leg_fly_in', dayIndex: 2, fromStopId: 'st_sz', toStopId: 'st_urq', mode: 'flight', distanceMeters: 3400000, durationSeconds: 18000 },
              { id: 'leg_ab', dayIndex: 2, fromStopId: 'st_urq', toStopId: 'st_brq', mode: 'motorcycle', distanceMeters: 620000, durationSeconds: 27000 },
              { id: 'leg_bc', dayIndex: 3, fromStopId: 'st_brq', toStopId: 'st_kns', mode: 'motorcycle', distanceMeters: 150000, durationSeconds: 10800 },
              { id: 'leg_fly_out', dayIndex: 3, fromStopId: 'st_kns', toStopId: 'st_ret', mode: 'flight', distanceMeters: 3800000, durationSeconds: 19800 },
            ]
          : [
              { id: 'leg_1', dayIndex: 1, fromStopId: 'st_a', toStopId: 'st_b', mode: 'walk', distanceMeters: 3200, durationSeconds: 2400 },
              { id: 'leg_2', dayIndex: 1, fromStopId: 'st_b', toStopId: 'st_c', mode: 'walk', distanceMeters: 4100, durationSeconds: 3000 },
            ],
        prepItems: [],
      },
      mapData: {
        tripId: longHaul ? 'trip_xj' : 'trip_local',
        region: 'cn',
        stops: longHaul
          ? [
              { id: 'st_sz', dayIndex: 1, kind: 'origin', name: '深圳宝安机场', wgs84: { lat: 22.639, lng: 113.811 }, gcj02: { lat: 22.636, lng: 113.816 } },
              { id: 'st_urq', dayIndex: 2, kind: 'transit_hub', name: '乌鲁木齐', wgs84: { lat: 43.825, lng: 87.617 }, gcj02: { lat: 43.822, lng: 87.621 } },
              { id: 'st_brq', dayIndex: 2, kind: 'sight', name: '布尔津', wgs84: { lat: 47.705, lng: 86.861 }, gcj02: { lat: 47.702, lng: 86.866 } },
              { id: 'st_kns', dayIndex: 3, kind: 'sight', name: '喀纳斯', wgs84: { lat: 48.709, lng: 87.015 }, gcj02: { lat: 48.706, lng: 87.02 } },
              { id: 'st_ret', dayIndex: 3, kind: 'return', name: '深圳返程', wgs84: { lat: 22.639, lng: 113.811 }, gcj02: { lat: 22.636, lng: 113.816 } },
            ]
          : [
              { id: 'st_a', dayIndex: 1, kind: 'sight', name: '夫子庙', wgs84: { lat: 32.021, lng: 118.789 }, gcj02: { lat: 32.019, lng: 118.794 } },
              { id: 'st_b', dayIndex: 1, kind: 'sight', name: '新街口', wgs84: { lat: 32.041, lng: 118.784 }, gcj02: { lat: 32.039, lng: 118.789 } },
              { id: 'st_c', dayIndex: 1, kind: 'sight', name: '玄武湖', wgs84: { lat: 32.071, lng: 118.796 }, gcj02: { lat: 32.069, lng: 118.801 } },
            ],
        legs: longHaul
          ? [
              { id: 'leg_fly_in', dayIndex: 2, fromStopId: 'st_sz', toStopId: 'st_urq', mode: 'flight', wgs84: [[22.639, 113.811], [43.825, 87.617]], gcj02: [[22.636, 113.816], [43.822, 87.621]] },
              { id: 'leg_ab', dayIndex: 2, fromStopId: 'st_urq', toStopId: 'st_brq', mode: 'motorcycle', wgs84: [[43.825, 87.617], [47.705, 86.861]], gcj02: [[43.822, 87.621], [47.702, 86.866]] },
              { id: 'leg_bc', dayIndex: 3, fromStopId: 'st_brq', toStopId: 'st_kns', mode: 'motorcycle', wgs84: [[47.705, 86.861], [48.709, 87.015]], gcj02: [[47.702, 86.866], [48.706, 87.02]] },
              { id: 'leg_fly_out', dayIndex: 3, fromStopId: 'st_kns', toStopId: 'st_ret', mode: 'flight', wgs84: [[48.709, 87.015], [22.639, 113.811]], gcj02: [[48.706, 87.02], [22.636, 113.816]] },
            ]
          : [
              { id: 'leg_1', dayIndex: 1, fromStopId: 'st_a', toStopId: 'st_b', mode: 'walk', wgs84: [[32.021, 118.789], [32.041, 118.784]], gcj02: [[32.019, 118.794], [32.039, 118.789]] },
              { id: 'leg_2', dayIndex: 1, fromStopId: 'st_b', toStopId: 'st_c', mode: 'walk', wgs84: [[32.041, 118.784], [32.071, 118.796]], gcj02: [[32.039, 118.789], [32.069, 118.801]] },
            ],
      },
    });

    // 1. Long-haul Northern Xinjiang trip defaults to main-loop focus & hides top chrome on map tab
    let currentBoard = makeBoard(true);
    g.VM = { plugin: () => ({ board: currentBoard, load: false, pending: false }) };
    const vmMain = bindings.models.workbench();
    assert.equal(vmMain.showTopChrome, false, 'map tab hides traditional top chrome for full-bleed HUD');
    assert.equal(vmMain.mapHudLeftProps.hasLongHaul, true);
    assert.equal(vmMain.mapHudLeftProps.mapScope, 'main');
    assert.deepEqual(
      vmMain.mapPayload.mapData.stops.map((s: any) => s.id),
      ['st_urq', 'st_brq', 'st_kns'],
      'main scope excludes Shenzhen flight origin & return so destination loop opens full-scale',
    );
    assert.deepEqual(
      vmMain.mapPayload.mapData.legs.map((l: any) => l.id),
      ['leg_ab', 'leg_bc'],
      'main scope hides flight legs',
    );
    const hudHtml = g.PDL_COMPONENTS['plugin:travel/mapHudLeft'](vmMain.mapHudLeftProps);
    assert.match(hudHtml, /仅当地/, 'scope pill renders 仅当地 for long-haul trip');
    assert.match(hudHtml, /含往返/, 'scope pill renders 含往返 for long-haul trip');
    assert.match(hudHtml, /按天/, 'scope pill renders 按天');
    assert.doesNotMatch(hudHtml, /主段/, 'ambiguous 主段 label removed in favor of 仅当地');
    assert.match(hudHtml, /tr-hud-rail/, 'vertical floating tab rail renders when leftHudOpen');

    // 2. Temporary skip middle stop 布尔津 (st_brq): drops BOTH stale old legs & draws explicit bypass 乌鲁木齐 -> 喀纳斯
    bindings.actions.toggleSkipStop({ stopId: 'st_brq' });
    const vmSkip = bindings.models.workbench();
    assert.deepEqual(
      vmSkip.mapPayload.mapData.stops.map((s: any) => s.id),
      ['st_urq', 'st_kns'],
      'skipped stop is hidden from map markers',
    );
    assert.equal(vmSkip.mapPayload.mapData.legs.length, 1, 'old A->B and B->C legs are both dropped');
    assert.equal(vmSkip.mapPayload.mapData.legs[0].isTempBypass, true, 'synthesized A->C leg marked isTempBypass');
    assert.equal(vmSkip.mapPayload.mapData.legs[0].fromStopId, 'st_urq');
    assert.equal(vmSkip.mapPayload.mapData.legs[0].toStopId, 'st_kns');
    assert.equal(currentBoard.bundle.stops.length, 5, 'backend bundle stops remain completely untouched');
    assert.equal(currentBoard.bundle.legs.length, 4, 'backend bundle legs remain completely untouched');

    const drawerSkipHtml = g.PDL_COMPONENTS['plugin:travel/routePanel'](vmSkip.routePanelProps);
    assert.match(drawerSkipHtml, /temp-skipped/, 'skipped stop stays visible as dimmed row with eye-off toggle');
    assert.match(drawerSkipHtml, /tr-route-vis-btn hidden-stop/, 'hidden stop uses eye-off visibility icon button');
    assert.match(drawerSkipHtml, /title="恢复显示"/, 'hidden stop eye icon exposes concise restore title');
    assert.doesNotMatch(drawerSkipHtml, /data-tip=/, 'drawer visibility button avoids clipped right-edge data-tip');
    assert.match(drawerSkipHtml, /直连「喀纳斯」· 待算路/, 'drawer shows explicit A->C bypass cue');
    assert.doesNotMatch(drawerSkipHtml, /620\.0 km/, 'stale A->B distance MUST be removed when B is skipped');
    assert.doesNotMatch(drawerSkipHtml, /150\.0 km/, 'stale B->C distance MUST be removed when B is skipped');
    assert.match(drawerSkipHtml, /已临时隐藏 1 站/, 'drawer renders temporary hide banner with show-all button');
    assert.match(drawerSkipHtml, /全部显示/, 'drawer banner offers 全部显示 restore button');

    // Restore all skipped stops
    bindings.actions.clearTempSkipped();
    const vmRestored = bindings.models.workbench();
    assert.deepEqual(
      vmRestored.mapPayload.mapData.legs.map((l: any) => l.id),
      ['leg_ab', 'leg_bc'],
      'clearing temp skip restores both original legs cleanly',
    );

    // 3. Switch to full scope -> restores flight legs; switch to day scope -> enables day stepper
    bindings.actions.setMapScope({ scope: 'full' });
    assert.equal(bindings.models.workbench().mapPayload.mapData.stops.length, 5);
    assert.equal(bindings.models.workbench().mapPayload.mapData.legs.length, 4);

    bindings.actions.setMapScope({ scope: 'day' });
    const vmDay = bindings.models.workbench();
    assert.equal(vmDay.routePanelProps.activeDayStepper.dayIndex, 1);
    bindings.actions.stepFocusDay({ delta: 1 });
    const vmDay2 = bindings.models.workbench();
    assert.equal(vmDay2.routePanelProps.activeDayStepper.dayIndex, 2);
    assert.equal(vmDay2.mapPayload.highlightDayIndex, 2);

    // 4. Collapsible HUDs, Focus Mode, Dark Layer, and Cruise message dispatch
    bindings.actions.toggleRightHud();
    const collapsedHtml = g.PDL_COMPONENTS['plugin:travel/routePanel'](bindings.models.workbench().routePanelProps);
    assert.match(collapsedHtml, /tr-route-collapsed-pill/, 'collapsed right drawer renders compact top-right pill');
    bindings.actions.toggleRightHud();

    bindings.actions.toggleFocusMode();
    assert.equal(g.PDL_COMPONENTS['plugin:travel/mapHudLeft'](bindings.models.workbench().mapHudLeftProps), '', 'focus mode hides left HUD');
    assert.equal(g.PDL_COMPONENTS['plugin:travel/routePanel'](bindings.models.workbench().routePanelProps), '', 'focus mode hides right drawer');
    bindings.actions.toggleFocusMode();

    bindings.actions.startRouteCruise();
    assert.ok(postedToIframe.some((m) => m.type === 'travel-cruise-start'), 'startRouteCruise posts travel-cruise-start to map iframe');
    // HUD must NOT hide before iframe confirms cruiseState: { active: true }
    assert.equal(bindings.models.workbench().mapHudLeftProps.focusMode, false, 'HUD stays visible until iframe acknowledges cruise start');
    assert.equal(bindings.models.workbench().routePanelProps.focusMode, false);

    // Failed / empty start keeps HUD visible
    await bindings.actions.mapMessage({ type: 'cruiseState', active: false, reason: 'empty' }, activeMockIframe);
    assert.equal(bindings.models.workbench().mapHudLeftProps.focusMode, false, 'empty cruise start keeps HUD visible');

    // Confirmed cruise start hides both HUDs and keeps S.plug.travel strictly JSON-serializable for PDL stateSnap!
    bindings.actions.startRouteCruise();
    await bindings.actions.mapMessage({ type: 'cruiseState', active: true }, activeMockIframe);
    assert.equal(bindings.models.workbench().mapHudLeftProps.focusMode, true, 'confirmed cruise hides left HUD');
    assert.equal(bindings.models.workbench().routePanelProps.focusMode, true, 'confirmed cruise hides right HUD');
    assert.doesNotThrow(() => JSON.stringify(g.S.plug.travel), 'S.plug.travel stays strictly JSON-serializable during cruise');

    // Pressing Escape on parent document sends travel-cruise-stop to iframe & restores HUD upon ack
    postedToIframe = [];
    let escPrevented = false;
    for (const fn of docListeners.keydown || []) {
      fn({ key: 'Escape', preventDefault: () => { escPrevented = true; } });
    }
    assert.equal(escPrevented, true, 'parent Escape intercepts active cruise');
    assert.ok(postedToIframe.some((m) => m.type === 'travel-cruise-stop'), 'parent Escape posts travel-cruise-stop to map iframe');
    await bindings.actions.mapMessage({ type: 'cruiseState', active: false }, activeMockIframe);
    assert.equal(bindings.models.workbench().mapHudLeftProps.focusMode, false, 'cruise stop ack restores left HUD');
    assert.equal(bindings.models.workbench().routePanelProps.focusMode, false, 'cruise stop ack restores right HUD');

    // Topic switch while cruising (even if old iframe unmounts without sending stop) MUST restore HUD on return!
    bindings.actions.startRouteCruise();
    await bindings.actions.mapMessage({ type: 'cruiseState', active: true }, activeMockIframe);
    assert.equal(bindings.models.workbench().routePanelProps.focusMode, true);
    // Simulate leaving to another topic where travel view is unmounted, then returning with a brand-new iframe
    const oldFrame = activeMockIframe;
    activeMockIframe = null;
    g.HL.topic = { id: 'top_other', title: '其他主题' };
    bindings.models.workbench();
    g.HL.topic = { id: 'top_alpha8', title: '北疆摩旅' };
    activeMockIframe = {
      closest: () => null,
      contentWindow: { closed: false, postMessage: (msg: any) => postedToIframe.push(msg) },
    };
    const vmAfterReturn = bindings.models.workbench();
    assert.equal(vmAfterReturn.mapHudLeftProps.focusMode, false, 'returning from another topic restores left HUD');
    assert.equal(vmAfterReturn.routePanelProps.focusMode, false, 'returning from another topic restores right HUD');
    assert.notEqual(activeMockIframe, oldFrame);

    // Same-topic iframe replacement (without switching topic) also clears stale cruiseActive
    bindings.actions.startRouteCruise();
    await bindings.actions.mapMessage({ type: 'cruiseState', active: true }, activeMockIframe);
    assert.equal(bindings.models.workbench().routePanelProps.focusMode, true);
    activeMockIframe = {
      closest: () => null,
      contentWindow: { closed: false, postMessage: (msg: any) => postedToIframe.push(msg) },
    };
    assert.equal(bindings.models.workbench().routePanelProps.focusMode, false, 'remounted iframe clears stale cruiseActive');

    // 4a. Layer switch (std -> dark -> topo) syncs without echoing redundant travel-map-state on cruise/drawer toggle,
    // and pushes full payload (with updated mapLayer) when a fresh iframe boots with init
    const flushMicrotasks = () => new Promise<void>((r) => queueMicrotask(() => r()));
    await flushMicrotasks();
    postedToIframe = [];
    await bindings.actions.mapMessage({ type: 'setMapLayer', layer: 'dark' }, activeMockIframe);
    assert.equal(bindings.models.workbench().mapPayload.mapLayer, 'dark');
    await flushMicrotasks();
    assert.equal(
      postedToIframe.filter((m) => m.type === 'travel-map-state').length,
      0,
      'setMapLayer from live iframe does not echo redundant travel-map-state back to same iframe',
    );
    bindings.actions.toggleRightHud();
    bindings.models.workbench();
    await flushMicrotasks();
    assert.equal(
      postedToIframe.filter((m) => m.type === 'travel-map-state').length,
      0,
      'collapsing right drawer after layer switch keeps iframe untouched with zero redundant state push',
    );
    bindings.actions.toggleRightHud();
    bindings.actions.startRouteCruise();
    await bindings.actions.mapMessage({ type: 'cruiseState', active: true }, activeMockIframe);
    bindings.models.workbench();
    await flushMicrotasks();
    assert.equal(
      postedToIframe.filter((m) => m.type === 'travel-map-state').length,
      0,
      'starting cruise after layer switch sends only travel-cruise-start with zero state reset',
    );
    await bindings.actions.mapMessage({ type: 'cruiseState', active: false }, activeMockIframe);

    // Fresh iframe init receives full travel-map-state with mapLayer === 'dark'
    const freshPosted: any[] = [];
    const freshFrame = {
      closest: () => null,
      contentWindow: { closed: false, postMessage: (msg: any) => freshPosted.push(msg) },
    };
    activeMockIframe = freshFrame;
    await bindings.actions.mapMessage({ type: 'cruiseState', active: false, reason: 'init' }, freshFrame);
    assert.equal(freshPosted.length, 1, 'fresh iframe init immediately receives travel-map-state push');
    assert.equal(freshPosted[0].type, 'travel-map-state');
    assert.equal(freshPosted[0].mapLayer, 'dark');

    // 4b. Out-of-order legs (reverse insertion / single-leg recompute) are strictly ordered by visible stop sequence
    const shuffledBoard = makeBoard(true);
    shuffledBoard.mapData.legs = [...shuffledBoard.mapData.legs].reverse();
    currentBoard = shuffledBoard;
    bindings.actions.setMapScope({ scope: 'main' });
    assert.deepEqual(
      bindings.models.workbench().mapPayload.mapData.legs.map((l: any) => `${l.fromStopId}->${l.toStopId}`),
      ['st_urq->st_brq', 'st_brq->st_kns'],
      'view.mjs orders legs by visible stop sequence even when backend legs arrive out of order',
    );

    // 5. Local trip without long-haul flight omits 仅当地 / 含往返 and shows 全部 | 按天
    currentBoard = makeBoard(false);
    bindings.actions.clearDateRange();
    bindings.actions.setMapScope({ scope: 'full' });
    const vmLocal = bindings.models.workbench();
    assert.equal(vmLocal.mapHudLeftProps.hasLongHaul, false);
    assert.equal(vmLocal.mapHudLeftProps.mapScope, 'full');
    const localHudHtml = g.PDL_COMPONENTS['plugin:travel/mapHudLeft'](vmLocal.mapHudLeftProps);
    assert.doesNotMatch(localHudHtml, /仅当地/, 'local trip omits 仅当地 button');
    assert.doesNotMatch(localHudHtml, /含往返/, 'local trip omits 含往返 button');
    assert.match(localHudHtml, />全部</, 'local trip shows 全部 button');
    assert.match(localHudHtml, />按天</, 'local trip shows 按天 button');

    // 6. Switching to schedule tab shows unified single-row topHeader & hides duplicate timeline panel bar
    bindings.actions.switchViewTab({ tab: 'schedule' });
    const vmSched = bindings.models.workbench();
    assert.equal(vmSched.showTopChrome, true, 'non-map tab shows unified top header');
    assert.equal(vmSched.scheduleProps.hideTopBar, true, 'schedule tab suppresses redundant second top bar');
    const topHeaderHtml = g.PDL_COMPONENTS['plugin:travel/topHeader'](vmSched.topHeaderProps);
    assert.match(topHeaderHtml, /路线与地图/, 'unified header left renders 路线与地图');
    assert.match(topHeaderHtml, /日程安排/, 'unified header left renders 日程安排');
    assert.match(topHeaderHtml, /准备清单/, 'unified header left renders 准备清单');
    assert.match(topHeaderHtml, /全部日期/, 'unified header right renders 全部日期');
    assert.match(topHeaderHtml, /添加活动/, 'unified header right renders 添加活动');
    const schedHtml = g.PDL_COMPONENTS['plugin:travel/scheduleTimeline'](vmSched.scheduleProps);
    assert.doesNotMatch(schedHtml, /class="tr-panel-bar"/, 'scheduleTimeline omits second top bar when hideTopBar=true');
    assert.match(schedHtml, /class="tr-tl-float-ctrl"/, 'scheduleTimeline renders bottom-right floating zoom & fold pill');
    assert.ok(renderCount > 0);
  } finally {
    g.S = prev.S;
    g.HL = prev.HL;
    g.VM = prev.VM;
    g.render = prev.render;
    g.window = prev.window;
    g.document = prev.document;
    g.PDL_COMPONENTS = prev.PDL_COMPONENTS;
    g.h = prev.h;
    g.requestAnimationFrame = prev.requestAnimationFrame;
  }

  // 7. Regression for segmented cruise ordering in map.html (reverse insertion, single-leg recompute, cross-day, gap, skip & restore)
  const haversineMatch = mapHtml.match(/const haversineMeters = \([\s\S]*?\n      \};/);
  const buildSegMatch = mapHtml.match(/function buildCruiseSegments\(\) \{[\s\S]*?\n      \}/);
  const sampleMatch = mapHtml.match(/function sampleCruiseAt\(segments, progress\) \{[\s\S]*?\n      \}/);
  assert.ok(haversineMatch && buildSegMatch && sampleMatch, 'map.html defines haversineMeters, buildCruiseSegments, and sampleCruiseAt');

  const createCruiseHarness = (stops: any[], legs: any[], showRoutes = true) => {
    const state = { showRoutes, dayFilter: 'all', mapData: { stops, legs } };
    const fn = new Function(
      'state',
      'filteredStops',
      'filteredLegs',
      `${haversineMatch![0]}\n${buildSegMatch![0]}\n${sampleMatch![0]}\nreturn { buildCruiseSegments, sampleCruiseAt };`,
    );
    return fn(
      state,
      () => state.mapData.stops.filter((s: any) => state.dayFilter === 'all' || String(s.dayIndex) === String(state.dayFilter)),
      () => (state.showRoutes ? state.mapData.legs.filter((l: any) => state.dayFilter === 'all' || String(l.dayIndex) === String(state.dayFilter)) : []),
    );
  };

  const xjStops = [
    { id: 'u', dayIndex: 1, name: '乌鲁木齐', wgs84: { lat: 43.82, lng: 87.62 } },
    { id: 'f', dayIndex: 1, name: '富蕴', wgs84: { lat: 46.99, lng: 89.53 } },
    { id: 'k', dayIndex: 1, name: '可可托海', wgs84: { lat: 47.21, lng: 89.81 } },
    { id: 'b', dayIndex: 1, name: '布尔津', wgs84: { lat: 47.70, lng: 86.86 } },
    { id: 'h', dayIndex: 2, name: '禾木', wgs84: { lat: 48.57, lng: 87.44 } },
    { id: 'kl', dayIndex: 2, name: '克拉玛依', wgs84: { lat: 45.58, lng: 84.89 } },
    { id: 'ds', dayIndex: 2, name: '独山子', wgs84: { lat: 44.33, lng: 84.88 } },
    { id: 'ur', dayIndex: 2, name: '乌市返程', wgs84: { lat: 43.82, lng: 87.62 } },
  ];
  const mkLeg = (from: any, to: any, dayIndex: number) => ({
    id: `leg_${from.id}_${to.id}`,
    dayIndex,
    fromStopId: from.id,
    toStopId: to.id,
    wgs84: [
      [from.wgs84.lat, from.wgs84.lng],
      [(from.wgs84.lat + to.wgs84.lat) / 2, (from.wgs84.lng + to.wgs84.lng) / 2],
      [to.wgs84.lat, to.wgs84.lng],
    ],
  });
  // Exact Dex reproduction: legs inserted in scrambled same-day + cross-day order!
  const scrambledLegs = [
    mkLeg(xjStops[1], xjStops[2], 1), // 富蕴 -> 可可托海
    mkLeg(xjStops[2], xjStops[3], 1), // 可可托海 -> 布尔津
    mkLeg(xjStops[0], xjStops[1], 1), // 乌鲁木齐 -> 富蕴 (recomputed late!)
    mkLeg(xjStops[5], xjStops[6], 2), // 克拉玛依 -> 独山子
    mkLeg(xjStops[4], xjStops[5], 2), // 禾木 -> 克拉玛依
    mkLeg(xjStops[3], xjStops[4], 2), // 布尔津 -> 禾木 (cross-day!)
    mkLeg(xjStops[6], xjStops[7], 2), // 独山子 -> 乌市返程
  ];

  const hOrdered = createCruiseHarness(xjStops, scrambledLegs);
  const segs = hOrdered.buildCruiseSegments();
  assert.deepEqual(
    segs.map((s: any) => s.label),
    [
      'D1 · 前往 富蕴',
      'D1 · 前往 可可托海',
      'D1 · 前往 布尔津',
      'D2 · 前往 禾木',
      'D2 · 前往 克拉玛依',
      'D2 · 前往 独山子',
      'D2 · 前往 乌市返程',
    ],
    'scrambled & cross-day legs cruise strictly in visible stop order',
  );

  // Skip 可可托海 (temp bypass A->C): segment breaks cleanly without interpolating across bypass gap; restore recovers full order
  const stopsSkippedK = xjStops.filter((s) => s.id !== 'k');
  const fStop = xjStops[1]!;
  const bStop = xjStops[3]!;
  const legsSkippedK = [
    mkLeg(xjStops[0], fStop, 1),
    {
      id: 'temp-bypass:f->b',
      dayIndex: 1,
      fromStopId: 'f',
      toStopId: 'b',
      isTempBypass: true,
      wgs84: [[fStop.wgs84.lat, fStop.wgs84.lng], [bStop.wgs84.lat, bStop.wgs84.lng]],
    },
    mkLeg(bStop, xjStops[4], 2),
    mkLeg(xjStops[4], xjStops[5], 2),
  ];
  const hSkipped = createCruiseHarness(stopsSkippedK, legsSkippedK);
  const segsSkipped = hSkipped.buildCruiseSegments();
  assert.deepEqual(
    segsSkipped.map((s: any) => s.label),
    ['D1 · 前往 富蕴', 'D2 · 前往 禾木', 'D2 · 前往 克拉玛依'],
    'skipped stop bypass leaves clean segment break without fake travel across A->C dashed gap',
  );
  // Check sampling across the boundary between seg 0 (ends at 富蕴 89.53) and seg 1 (starts at 布尔津 86.86) never interpolates inside (87.0, 89.4) at lat ~47.3
  const boundaryT = segsSkipped[0].endT;
  const justBefore = hSkipped.sampleCruiseAt(segsSkipped, boundaryT - 1e-6);
  const justAfter = hSkipped.sampleCruiseAt(segsSkipped, boundaryT + 1e-6);
  assert.ok(Math.abs(justBefore.lng - fStop.wgs84.lng) < 0.05, 'just before gap stays at 富蕴');
  assert.ok(Math.abs(justAfter.lng - bStop.wgs84.lng) < 0.05, 'just after gap jumps cleanly to 布尔津 without cross-gap interpolation');
});

test('travel 0.1.0-alpha.9: full-height timeline CSS, unified topHeader, eye visibility icons & cursor-anchored pinch/Ctrl+wheel zoom', async () => {
  const css = readFileSync(new URL('../console/components.css', import.meta.url), 'utf8');
  assert.doesNotMatch(css, /max-height:\s*calc\(100vh\s*-\s*230px\)/, 'timeline removes legacy fixed 100vh-230px cap so it fills 100% height');
  assert.match(css, /\.tr-tl-float-ctrl/, 'timeline styles bottom-right floating zoom & fold pill');
  assert.match(css, /\.tr-route-vis-btn/, 'route drawer styles compact eye visibility icon button');
  assert.match(css, /\.tr-top-header/, 'non-map pages style unified single-row top header');

  const pdl = JSON.parse(readFileSync(new URL('../console/pdl.json', import.meta.url), 'utf8'));
  const headerBlock = pdl.views['travel.plan'].blocks.find((b: any) => b.use === 'plugin:travel/topHeader');
  assert.ok(headerBlock, 'pdl.json uses unified plugin:travel/topHeader component');
  assert.equal(pdl.views['travel.plan'].blocks.some((b: any) => b.type === 'toolbar'), false, 'pdl.json removes legacy bulky toolbar');

  // Cursor-anchored trackpad pinch (ctrlKey + wheel) zoom keeps time under cursor stationary across folded columns
  const { default: registerTravelView } = await import(
    new URL('../console/view.mjs', import.meta.url).href + '?v=alpha9-wheel-test'
  );
  const g = globalThis as any;
  const prev = {
    S: g.S,
    HL: g.HL,
    VM: g.VM,
    render: g.render,
    window: g.window,
    document: g.document,
    PDL_COMPONENTS: g.PDL_COMPONENTS,
    h: g.h,
    requestAnimationFrame: g.requestAnimationFrame,
  };
  try {
    g.PDL_COMPONENTS = {};
    g.h = (v: any) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    new Function(readFileSync(new URL('../console/components.js', import.meta.url), 'utf8'))();
    const renderTl = g.PDL_COMPONENTS['plugin:travel/scheduleTimeline'];

    const days = [{ dayIndex: 1, date: '2026-09-29', title: 'D1' }];
    const stops = [
      { id: 's1', dayIndex: 1, kind: 'sight', name: '早段', startTime: '08:00', endTime: '11:00', status: 'planned' },
      { id: 's2', dayIndex: 1, kind: 'sight', name: '晚段', startTime: '14:00', endTime: '18:00', status: 'planned' },
    ];
    const trip = { id: 'trip_pinch', title: '捏合缩放测试', region: 'cn', defaultProvider: 'amap' };

    g.S = { plug: { travel: { top_a9: { tab: 'schedule', tlHourPx: 100, tlCollapseEmpty: true } } } };
    g.HL = { topic: { id: 'top_a9', title: '捏合测试' } };
    g.VM = {
      plugin: () => ({
        board: {
          hasTrip: true,
          activeTripId: trip.id,
          topicPlans: [{ id: trip.id, title: trip.title, isActive: true }],
          trips: [],
          mapConfig: {},
          bundle: { trip, days, stops, legs: [], prepItems: [] },
          mapData: { tripId: trip.id, stops: [], legs: [], draftMarkers: [], draftRoutes: [] },
        },
        load: false,
        pending: false,
      }),
    };

    const extractAxisMap = (hourPx: number) => {
      const html = renderTl({
        bundle: { trip, days, stops, legs: [], prepItems: [] },
        visibleDays: days,
        hourPx,
        hideTopBar: true,
      });
      const m = /data-axis-map="([^"]+)"/.exec(html);
      assert.ok(m);
      return JSON.parse(m[1]!.replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
    };

    let curMapObj = extractAxisMap(100);
    const attrs = new Map<string, string>([
      ['data-initial-scroll-px', '0'],
      ['data-axis-map', JSON.stringify(curMapObj)],
    ]);
    const elListeners: Record<string, ((e: any) => void)[]> = {};
    const mockTlEl: any = {
      scrollLeft: 0,
      getAttribute: (k: string) => attrs.get(k) ?? null,
      setAttribute: (k: string, v: string) => attrs.set(k, v),
      getBoundingClientRect: () => ({ left: 100, top: 60 }),
      querySelector: (sel: string) =>
        sel === '.tr-tl-ruler'
          ? { clientWidth: curMapObj.trackPx - 10 }
          : sel === '.tr-tl-day-corner'
            ? { offsetWidth: 88 }
            : null,
      addEventListener: (ev: string, fn: (e: any) => void) => { (elListeners[ev] ||= []).push(fn); },
    };

    g.document = {
      addEventListener: () => {},
      querySelector: (sel: string) => (sel === '.tr-tl-main' ? mockTlEl : null),
      querySelectorAll: () => [],
    };
    g.window = { location: { origin: 'http://127.0.0.1:4170' }, addEventListener: () => {} };
    g.requestAnimationFrame = (fn: () => void) => { fn(); return 1; };

    let ctrl: any;
    g.render = () => {
      const hrPx = g.S.plug.travel.top_a9.tlHourPx;
      curMapObj = extractAxisMap(hrPx);
      attrs.set('data-axis-map', JSON.stringify(curMapObj));
      ctrl.models.workbench();
    };

    ctrl = registerTravelView({ signal: new AbortController().signal, render: () => g.render(true), request: async () => ({}), dialog: () => {} });
    ctrl.models.workbench();
    assert.ok((elListeners.wheel || []).length > 0, '.tr-tl-main registers wheel listener for trackpad pinch / Ctrl+wheel zoom');

    // Scroll to 200px, then pinch-zoom IN at clientX = 100 (left) + 88 (dayCol) + 250 (cursorViewX) = 438
    mockTlEl.scrollLeft = 200;
    (elListeners.scroll || []).forEach((fn) => fn({}));

    const cursorViewX = 250;
    const minUnderCursor = (scrollLeft: number, mapObj: any) => {
      const domW = mapObj.trackPx - 10;
      const axisPx = ((scrollLeft + cursorViewX) / domW) * mapObj.trackPx;
      for (const [sHr, eHr, x0, w] of mapObj.segments) {
        if (axisPx <= x0 + w + 1e-6) return sHr * 60 + ((axisPx - x0) / w) * (eHr - sHr) * 60;
      }
      return 1440;
    };
    const minBefore = minUnderCursor(mockTlEl.scrollLeft, curMapObj);

    let prevented = false;
    (elListeners.wheel || []).forEach((fn) =>
      fn({ ctrlKey: true, metaKey: false, deltaMode: 0, deltaY: -60, clientX: 100 + 88 + cursorViewX, preventDefault: () => { prevented = true; } }),
    );
    assert.equal(prevented, true, 'Ctrl+wheel / trackpad pinch prevents browser page zoom');
    const zoomedHourPx = g.S.plug.travel.top_a9.tlHourPx;
    assert.ok(zoomedHourPx > 100 && zoomedHourPx <= 260, `expected smooth zoom-in > 100, got ${zoomedHourPx}`);
    const minAfter = minUnderCursor(mockTlEl.scrollLeft, curMapObj);
    assert.ok(Math.abs(minAfter - minBefore) < 2, `cursor-anchored pinch keeps time under pointer steady (before=${minBefore.toFixed(1)}, after=${minAfter.toFixed(1)})`);

    // Plain wheel without ctrlKey/metaKey must NOT preventDefault (normal horizontal/vertical scroll stays intact)
    let plainPrevented = false;
    (elListeners.wheel || []).forEach((fn) =>
      fn({ ctrlKey: false, metaKey: false, deltaMode: 0, deltaY: -60, clientX: 400, preventDefault: () => { plainPrevented = true; } }),
    );
    assert.equal(plainPrevented, false, 'plain wheel scroll is untouched');
  } finally {
    g.S = prev.S;
    g.HL = prev.HL;
    g.VM = prev.VM;
    g.render = prev.render;
    g.window = prev.window;
    g.document = prev.document;
    g.PDL_COMPONENTS = prev.PDL_COMPONENTS;
    g.h = prev.h;
    g.requestAnimationFrame = prev.requestAnimationFrame;
  }
});

test('travel 0.1.0-alpha.9 regressions: 50x Ctrl+wheel zero drift with async scroll, zoom button 50-260 parity, detail/float isolation & narrow header', async () => {
  const { readFileSync } = await import('node:fs');
  const { default: registerTravelView } = await import(
    new URL('../console/view.mjs', import.meta.url).href + '?v=alpha9-r2-test'
  );
  const css = readFileSync(new URL('../console/components.css', import.meta.url), 'utf8');
  const g: any = globalThis;
  const prev = {
    S: g.S,
    HL: g.HL,
    VM: g.VM,
    render: g.render,
    window: g.window,
    document: g.document,
    PDL_COMPONENTS: g.PDL_COMPONENTS,
    h: g.h,
    requestAnimationFrame: g.requestAnimationFrame,
  };
  try {
    g.PDL_COMPONENTS = {};
    g.h = (v: any) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    new Function(readFileSync(new URL('../console/components.js', import.meta.url), 'utf8'))();
    const renderTl = g.PDL_COMPONENTS['plugin:travel/scheduleTimeline'];

    // 1. HTML + CSS isolation: floating zoom pill sits inside .tr-tl-main-wrap (never overlaps .tr-tl-detail)
    const days = [{ dayIndex: 1, date: '2027-10-01', title: 'D1' }];
    const stops = [
      { id: 's_morn', dayIndex: 1, kind: 'sight', name: '早段活动', startTime: '07:00', endTime: '11:00', status: 'planned' },
      { id: 's_aft', dayIndex: 1, kind: 'sight', name: '午后活动', startTime: '13:00', endTime: '16:00', status: 'planned' },
      { id: 's_eve', dayIndex: 1, kind: 'sight', name: '晚间活动', startTime: '19:00', endTime: '22:00', status: 'planned' },
    ];
    const trip = { id: 'trip_r2', title: '方案 A · 北疆 12 天摩旅环线', region: 'cn', defaultProvider: 'amap' };

    const detailHtml = renderTl({
      bundle: { trip, days, stops, legs: [], prepItems: [] },
      visibleDays: days,
      hourPx: 100,
      selectedStopId: 's_morn',
      detailStop: stops[0],
      hideTopBar: true,
    });
    const wrapIdx = detailHtml.indexOf('class="tr-tl-main-wrap"');
    const ctrlIdx = detailHtml.indexOf('class="tr-tl-float-ctrl"');
    const asideIdx = detailHtml.indexOf('<aside class="tr-tl-detail"');
    assert.ok(wrapIdx > 0 && ctrlIdx > wrapIdx && asideIdx > ctrlIdx, '.tr-tl-float-ctrl is wrapped inside .tr-tl-main-wrap before .tr-tl-detail');
    assert.doesNotMatch(css, /\.tr-tl-layout\.with-detail\s+\.tr-tl-float-ctrl/, 'stale right:314px hack removed in favor of .tr-tl-main-wrap positioning');
    assert.match(css, /grid-template-rows:\s*minmax\(140px,\s*1fr\)\s+minmax\(0,\s*min\(52%,\s*380px\)\)/, 'stacked narrow layout reserves timeline height and caps detail card');
    assert.match(css, /\.tr-top-left\s*\{[\s\S]*?flex:\s*1\s+1\s+320px;/, 'top-left flex-basis reserves space for tabs + plan selector without overflowing into date picker');
    assert.match(css, /@container\s*\(max-width:\s*580px\)[\s\S]*?\.tr-top-tabs\s*\{[\s\S]*?order:\s*1;/, 'narrow/medium header (<=580px, covering active date range) wraps cleanly into 2 non-overlapping rows');

    // 2. 50 consecutive small-delta Ctrl+wheel events (deltaY=-1) with programmatic scroll event after every scrollLeft write
    g.S = { plug: { travel: { top_r2: { tab: 'schedule', tlHourPx: 100, tlCollapseEmpty: true } } } };
    g.HL = { topic: { id: 'top_r2', title: '连续缩放回归' } };
    g.VM = {
      plugin: () => ({
        board: {
          hasTrip: true,
          activeTripId: trip.id,
          topicPlans: [{ id: trip.id, title: trip.title, isActive: true }],
          trips: [],
          mapConfig: {},
          bundle: { trip, days, stops, legs: [], prepItems: [] },
          mapData: { tripId: trip.id, stops: [], legs: [], draftMarkers: [], draftRoutes: [] },
        },
        load: false,
        pending: false,
      }),
    };

    const extractAxisMap = (hourPx: number) => {
      const html = renderTl({
        bundle: { trip, days, stops, legs: [], prepItems: [] },
        visibleDays: days,
        hourPx,
        hideTopBar: true,
      });
      const m = /data-axis-map="([^"]+)"/.exec(html);
      assert.ok(m);
      return JSON.parse(m[1]!.replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
    };

    let curMapObj = extractAxisMap(100);
    const attrs = new Map<string, string>([
      ['data-initial-scroll-px', '0'],
      ['data-axis-map', JSON.stringify(curMapObj)],
    ]);
    const elListeners: Record<string, ((e: any) => void)[]> = {};
    const pendingScrollCallbacks: (() => void)[] = [];
    let rawScrollLeft = 0;
    const containerLeft = 100;
    const dayColWidth = 88;
    const borderLeft = 1;
    const mockTlEl: any = {
      clientLeft: borderLeft,
      get scrollLeft() { return rawScrollLeft; },
      set scrollLeft(v: number) {
        const next = Math.max(0, Math.round(v));
        const changed = next !== rawScrollLeft;
        rawScrollLeft = next;
        if (changed) {
          // Simulate browser firing async scroll event after programmatic scrollLeft assignment
          pendingScrollCallbacks.push(() => {
            (elListeners.scroll || []).forEach((fn) => fn({}));
          });
        }
      },
      getAttribute: (k: string) => attrs.get(k) ?? null,
      setAttribute: (k: string, v: string) => attrs.set(k, v),
      getBoundingClientRect: () => ({ left: containerLeft, top: 60 }),
      querySelector: (sel: string) =>
        sel === '.tr-tl-ruler'
          ? {
              clientWidth: curMapObj.trackPx - 10,
              getBoundingClientRect: () => ({ left: containerLeft + borderLeft + dayColWidth - rawScrollLeft }),
            }
          : sel === '.tr-tl-day-corner'
            ? {
                offsetWidth: dayColWidth,
                getBoundingClientRect: () => ({ right: containerLeft + borderLeft + dayColWidth }),
              }
            : null,
      addEventListener: (ev: string, fn: (e: any) => void) => { (elListeners[ev] ||= []).push(fn); },
    };

    const flushAsyncScroll = () => {
      while (pendingScrollCallbacks.length) {
        const cb = pendingScrollCallbacks.shift()!;
        cb();
      }
    };

    g.document = {
      addEventListener: () => {},
      querySelector: (sel: string) => (sel === '.tr-tl-main' ? mockTlEl : null),
      querySelectorAll: () => [],
    };
    g.window = { location: { origin: 'http://127.0.0.1:4170' }, addEventListener: () => {} };
    g.requestAnimationFrame = (fn: () => void) => { fn(); return 1; };

    let ctrl: any;
    g.render = () => {
      const hrPx = g.S.plug.travel.top_r2.tlHourPx;
      curMapObj = extractAxisMap(hrPx);
      attrs.set('data-axis-map', JSON.stringify(curMapObj));
      ctrl.models.workbench();
    };

    ctrl = registerTravelView({ signal: new AbortController().signal, render: () => g.render(true), request: async () => ({}), dialog: () => {} });
    ctrl.models.workbench();
    flushAsyncScroll();

    // Scroll manually to 350px and anchor cursor at exact 14:30 screen X
    mockTlEl.scrollLeft = 350;
    flushAsyncScroll();

    const minuteScreenX = (minute: number, mapObj: any) => {
      const domW = mapObj.trackPx - 10;
      let axisPx = mapObj.trackPx;
      for (const [sHr, eHr, x0, w] of mapObj.segments) {
        if (minute <= eHr * 60 + 1e-6) {
          axisPx = x0 + ((minute - sHr * 60) / ((eHr - sHr) * 60)) * w;
          break;
        }
      }
      return containerLeft + borderLeft + dayColWidth - rawScrollLeft + (axisPx / mapObj.trackPx) * domW;
    };

    const targetMin = 14 * 60 + 30;
    const initialX = minuteScreenX(targetMin, curMapObj);
    const fixedClientX = Math.round(initialX);

    for (let i = 0; i < 50; i++) {
      (elListeners.wheel || []).forEach((fn) =>
        fn({ ctrlKey: true, metaKey: false, deltaMode: 0, deltaY: -1, clientX: fixedClientX, preventDefault: () => {} }),
      );
      flushAsyncScroll();
    }
    assert.equal(g.S.plug.travel.top_r2.tlHourPx, 150, '50 steps of deltaY=-1 reaches 150px/h');
    const finalX = minuteScreenX(targetMin, curMapObj);
    assert.ok(
      Math.abs(finalX - initialX) <= 1.0,
      `50 consecutive Ctrl+wheel zooms must keep 14:30 within <=1px (initial=${initialX.toFixed(2)}, final=${finalX.toFixed(2)}, drift=${(finalX - initialX).toFixed(2)}px)`,
    );

    // Manual scroll after continuous zoom MUST update anchor cleanly
    mockTlEl.scrollLeft = 120;
    flushAsyncScroll();
    assert.equal(g.S.plug.travel.top_r2._tlSavedScroll.left, 120);
    assert.equal(g.S.plug.travel.top_r2._tlSavedScroll.anchorOffsetPx, 0);

    // 3. Zoom button stepping & disabled parity across [50, 60, 100, 150, 240, 260]
    const buttonState = (hourPx: number) => {
      const html = renderTl({
        bundle: { trip, days, stops, legs: [], prepItems: [] },
        visibleDays: days,
        hourPx,
        hideTopBar: true,
      });
      return {
        outDisabled: /data-act="plugin:travel\/zoomTimelineOut"[^>]*disabled/.test(html),
        inDisabled: /data-act="plugin:travel\/zoomTimelineIn"[^>]*disabled/.test(html),
      };
    };

    ctrl.actions.resetTimelineZoom();
    assert.equal(g.S.plug.travel.top_r2.tlHourPx, 100);
    const upSeq: number[] = [];
    for (let i = 0; i < 4; i++) {
      const before = g.S.plug.travel.top_r2.tlHourPx;
      const stBtn = buttonState(before);
      if (!stBtn.inDisabled) {
        ctrl.actions.zoomTimelineIn();
        assert.ok(g.S.plug.travel.top_r2.tlHourPx > before, `enabled + button at ${before} must increase zoom`);
      }
      upSeq.push(g.S.plug.travel.top_r2.tlHourPx);
    }
    assert.deepEqual(upSeq, [150, 240, 260, 260]);
    assert.equal(buttonState(240).inDisabled, false, '+ button enabled at 240px/h');
    assert.equal(buttonState(260).inDisabled, true, '+ button disabled at 260px/h');

    ctrl.actions.resetTimelineZoom();
    const downSeq: number[] = [];
    for (let i = 0; i < 3; i++) {
      const before = g.S.plug.travel.top_r2.tlHourPx;
      const stBtn = buttonState(before);
      if (!stBtn.outDisabled) {
        ctrl.actions.zoomTimelineOut();
        assert.ok(g.S.plug.travel.top_r2.tlHourPx < before, `enabled - button at ${before} must decrease zoom`);
      }
      downSeq.push(g.S.plug.travel.top_r2.tlHourPx);
    }
    assert.deepEqual(downSeq, [60, 50, 50]);
    assert.equal(buttonState(60).outDisabled, false, '- button enabled at 60px/h');
    assert.equal(buttonState(50).outDisabled, true, '- button disabled at 50px/h');

    // Arbitrary wheel-zoomed values step cleanly to adjacent preset levels
    g.S.plug.travel.top_r2.tlHourPx = 55;
    ctrl.actions.zoomTimelineOut();
    assert.equal(g.S.plug.travel.top_r2.tlHourPx, 50);
    g.S.plug.travel.top_r2.tlHourPx = 55;
    ctrl.actions.zoomTimelineIn();
    assert.equal(g.S.plug.travel.top_r2.tlHourPx, 60);
    g.S.plug.travel.top_r2.tlHourPx = 248;
    ctrl.actions.zoomTimelineIn();
    assert.equal(g.S.plug.travel.top_r2.tlHourPx, 260);
    g.S.plug.travel.top_r2.tlHourPx = 248;
    ctrl.actions.zoomTimelineOut();
    assert.equal(g.S.plug.travel.top_r2.tlHourPx, 240);
  } finally {
    g.S = prev.S;
    g.HL = prev.HL;
    g.VM = prev.VM;
    g.render = prev.render;
    g.window = prev.window;
    g.document = prev.document;
    g.PDL_COMPONENTS = prev.PDL_COMPONENTS;
    g.h = prev.h;
    g.requestAnimationFrame = prev.requestAnimationFrame;
  }
});
