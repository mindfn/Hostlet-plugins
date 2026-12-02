import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import travelPlugin from '../index.ts';

function createHarness(opts: {
  config?: Record<string, unknown>;
  secrets?: Record<string, string>;
  fetchImpl?: typeof fetch;
}) {
  const dir = mkdtempSync(join(tmpdir(), 'hostlet-travel-plugin-'));
  const topic = { id: 'top_huashan', title: '元旦三天 · 华山', dir: join(dir, 'topics/top_huashan'), deletedAt: null } as any;
  mkdirSync(topic.dir, { recursive: true });

  const ops = new Map<string, any>();
  const routes = new Map<string, (req: any) => unknown>();
  const hooks = new Map<string, () => unknown>();
  const pushed: { event: string; payload: unknown }[] = [];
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
    topics: { get: (id: string) => (id === topic.id ? topic : undefined) },
    push: { send: (event: string, payload: unknown) => { pushed.push({ event, payload }); } },
    console: { register: (_name: string, fragment: any) => { registeredPdl = fragment; return () => {}; } },
  };

  const ctx = {
    name: 'travel',
    get: (n: string) => services[n],
    effect: () => {},
    on: () => {},
    hook: (name: string, fn: () => unknown) => { hooks.set(name, fn); },
    runtime: { has: (n: string) => n in services },
  } as any;

  const plugin = travelPlugin(home, ext, { fetchImpl: opts.fetchImpl, amapMinIntervalMs: 0 });
  (plugin.start as any)(ctx);

  return {
    dir,
    topic,
    ops,
    routes,
    hooks,
    pushed,
    registeredPdl,
    mountedStatic: staticMounts[0] ?? null,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test('end-to-end trip lifecycle: Huashan New Year itinerary, phone sync files, board payload, skill & amap proxy', async () => {
  const proxyUrls: string[] = [];
  const fakeFetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('/v3/config/district')) {
      proxyUrls.push(url);
      return new Response(JSON.stringify({ status: '1', districts: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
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
    config: { amapJsKey: 'js-pub-key' },
    secrets: { amapKey: 'web-key', amapJsSecret: 'top-secret-jscode' },
    fetchImpl: fakeFetch,
  });

  try {
    // 1. Verify bundled skill and PDL registration
    const skillDir = h.hooks.get('skills.dirs')?.() as string;
    assert.ok(skillDir && existsSync(join(skillDir, 'travel', 'SKILL.md')));
    assert.equal(h.registeredPdl?.topicViews?.[0]?.id, 'travel.plan');
    assert.equal(h.mountedStatic?.prefix, '/travel-ui/');
    assert.ok(existsSync(join(h.mountedStatic!.dir, 'map.html')));

    const caller = { topicId: h.topic.id, member: { id: 'mem_pollux' } };

    // 2. Upsert trip with explicit origin & timezone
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
    assert.equal(created.trip.origin.name, '上海虹桥站');

    // 3. Add Day 1 stops (origin -> Huashan North Station -> Huashan Visitor Center)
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

    const sOrigin = (
      await h.ops.get('travel.stop_upsert').run(
        {
          dayIndex: 1,
          kind: 'origin',
          name: '上海虹桥站',
          city: '上海',
          startTime: '07:20',
          coord: { lat: 31.1941, lng: 121.3193, crs: 'gcj02' },
        },
        caller,
      )
    ).stop;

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

    // 4. Manual high-speed rail leg (protected from overwrite during auto recompute)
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

    // 5. Recompute non-manual legs + refresh weather
    const rec = await h.ops.get('travel.recompute_routes').run({ dayIndex: 1, refreshWeather: true }, caller);
    assert.equal(rec.recomputedLegs, 1, 'only station->center leg should be auto-recomputed; rail leg preserved');
    assert.equal(rec.updatedWeatherDays, 1);
    assert.equal(rec.bundle.legs.length, 2);

    // 6. Sync phone maps & deliverable files
    const synced = await h.ops.get('travel.sync_phone').run({}, caller);
    assert.equal(synced.sync.amapPersonalMapUrl, 'amapuri://workInAmap/createWithToken?token=huashan2027');
    assert.ok(existsSync(join(h.topic.dir, 'files/itinerary.md')));
    assert.ok(existsSync(join(h.topic.dir, 'files/route.kml')));
    assert.ok(existsSync(join(h.topic.dir, 'files/route.gpx')));
    assert.ok(existsSync(join(h.topic.dir, 'files/amap-personal-map-qr.svg')));

    const md = readFileSync(join(h.topic.dir, 'files/itinerary.md'), 'utf8');
    assert.match(md, /amapuri:\/\/workInAmap\/createWithToken\?token=huashan2027/);
    assert.match(md, /G1916 高铁/);

    // 7. Board endpoint returns mapData + mapConfig without exposing amapJsSecret
    const board = h.routes.get('GET /api/plugins/travel/board')!({
      query: new URLSearchParams({ topicId: h.topic.id }),
    }) as any;
    assert.equal(board.hasTrip, true);
    assert.equal(board.mapConfig.amapJsKey, 'js-pub-key');
    assert.equal(board.mapConfig.hasAmapProxy, true);
    assert.equal('amapJsSecret' in board.mapConfig, false);
    assert.equal(board.mapData.stops.length, 3);
    assert.equal(board.mapData.legs.length, 2);

    // 8. Verify Amap security proxy injects jscode server-side and blocks unauthorized prefix
    let proxiedStatus = 0;
    let proxiedBody = '';
    await h.routes.get('GET /api/plugins/travel/amap-proxy/_AMapService/:p1/:p2/:p3')!({
      params: { p1: 'v3', p2: 'config', p3: 'district' },
      query: new URLSearchParams({ key: 'js-pub-key', keywords: '渭南' }),
      res: {
        writeHead: (status: number) => { proxiedStatus = status; },
        end: (buf: Buffer) => { proxiedBody = buf.toString('utf8'); },
      },
    });
    assert.equal(proxiedStatus, 200);
    assert.match(proxiedBody, /"status":"1"/);
    assert.match(proxyUrls[0] ?? '', /jscode=top-secret-jscode/);

    await assert.rejects(
      async () =>
        h.routes.get('GET /api/plugins/travel/amap-proxy/_AMapService/:p1/:p2')!({
          params: { p1: 'admin', p2: 'secret' },
          query: new URLSearchParams(),
          res: { writeHead: () => {}, end: () => {} },
        }),
      /仅允许转发高德/,
    );
  } finally {
    h.cleanup();
  }
});
