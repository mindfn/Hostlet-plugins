import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { extractAmapUriFromMcpPayload } from '../src/providers/amap.ts';
import { MapRouter } from '../src/providers/index.ts';
import { TravelStore } from '../src/store.ts';

test('Amap Web API + MCP personal map + SQLite cache + Google Places/Routes + Open-Meteo mocks', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hostlet-travel-prov-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new TravelStore(join(dir, 'travel.db'));
  t.after(() => store.close());

  const calls: { url: string; method: string; headers?: Record<string, string>; body?: string }[] = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? 'GET';
    const headers = init?.headers as Record<string, string> | undefined;
    const body = typeof init?.body === 'string' ? init.body : undefined;
    calls.push({ url, method, headers, body });

    if (url.includes('/v5/place/text')) {
      return Response.json({
        status: '1',
        pois: [
          {
            id: 'B023A0001',
            name: '华山风景名胜区',
            cityname: '渭南市',
            adname: '华阴市',
            adcode: '610582',
            address: '玉泉路南段',
            location: '110.0885,34.4882',
            type: '风景名胜',
            business: { opentime_today: '07:00-19:00', rating: '4.8' },
          },
        ],
      });
    }
    if (url.includes('/v5/direction/driving')) {
      return Response.json({
        status: '1',
        route: {
          paths: [
            {
              distance: '125000',
              cost: { duration: '6400', tolls: '45' },
              steps: [
                { road_name: '连霍高速', polyline: '108.94,34.37;109.5,34.42;110.08,34.48' },
              ],
            },
          ],
        },
      });
    }
    if (url.includes('mcp.amap.com/mcp')) {
      return new Response(
        'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"{\\"uri\\":\\"amapuri://workInAmap/createWithToken?bizType=personalMap&token=abc123\\"}"}]}}\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }
    if (url.includes('places:searchText')) {
      return Response.json({
        places: [
          {
            id: 'ChIJ51cu8IcbXWARiRtXIothAS4',
            displayName: { text: '浅草寺' },
            formattedAddress: '2-3-1 Asakusa, Taito City, Tokyo',
            location: { latitude: 35.7148, longitude: 139.7967 },
            rating: 4.6,
            googleMapsUri: 'https://maps.google.com/?cid=123',
          },
        ],
      });
    }
    if (url.includes('directions/v2:computeRoutes')) {
      return Response.json({
        routes: [
          {
            distanceMeters: 18500,
            duration: '2100s',
            description: '首都高速都心環状線',
            polyline: { encodedPolyline: '_p~iF~ps|U_ulLnnqC_mqNvxq`@' },
            warnings: [],
          },
        ],
      });
    }
    if (url.includes('api.open-meteo.com')) {
      return Response.json({
        timezone: 'Asia/Shanghai',
        elevation: 1985,
        current: { temperature_2m: -2.5, weather_code: 2, wind_speed_10m: 22 },
        daily: {
          time: ['2027-01-01', '2027-01-02'],
          weather_code: [0, 71],
          temperature_2m_min: [-8, -11],
          temperature_2m_max: [2, -1],
          precipitation_probability_max: [10, 75],
          wind_speed_10m_max: [24, 38],
        },
      });
    }
    return new Response('not mocked: ' + url, { status: 404 });
  }) as typeof fetch;

  const router = new MapRouter({
    store,
    getDefaultProvider: () => 'auto',
    getAmapKey: () => 'amap-test-key',
    getAmapSecuritySecret: () => 'amap-sec',
    getGoogleKey: () => 'google-test-key',
    fetchImpl: fakeFetch,
    amapMinIntervalMs: 0,
  });

  // 1. Amap POI search + MD5 sig + cache hit on repeat
  const poi1 = await router.searchPoi({ query: '华山', city: '渭南', provider: 'amap' });
  assert.equal(poi1.provider, 'amap');
  assert.equal(poi1.candidates.length, 1);
  assert.equal(poi1.candidates[0]!.poiId, 'B023A0001');
  assert.match(calls[0]!.url, /sig=[0-9a-f]{32}/);

  const countBeforeCache = calls.length;
  const poi2 = await router.searchPoi({ query: '华山', city: '渭南', provider: 'amap' });
  assert.equal(poi2.candidates[0]!.poiId, 'B023A0001');
  assert.equal(calls.length, countBeforeCache, 'second identical POI search should hit SQLite cache');

  // 2. Amap motorcycle route adds non-dedicated-motorcycle warning & uses v5 strategy=35 (avoid highways)
  const moto = await router.planRoute({
    origin: { lat: 34.37, lng: 108.94, crs: 'gcj02' },
    destination: { lat: 34.48, lng: 110.08, crs: 'gcj02' },
    mode: 'motorcycle',
    provider: 'amap',
  });
  assert.equal(moto.distanceMeters, 125000);
  assert.ok(moto.warnings.some((w) => w.includes('摩托车')));
  assert.ok(moto.navUrl?.startsWith('https://uri.amap.com/navigation?'));
  const amapMotoCall = calls.find((c) => c.url.includes('/v5/direction/driving'));
  assert.ok(amapMotoCall?.url.includes('strategy=35'), `expected strategy=35 in ${amapMotoCall?.url}`);

  // Driving without avoidHighways should send strategy=32
  await router.planRoute({
    origin: { lat: 34.37, lng: 108.94, crs: 'gcj02' },
    destination: { lat: 34.49, lng: 110.09, crs: 'gcj02' },
    mode: 'drive',
    avoidHighways: false,
    provider: 'amap',
  });
  const amapDriveCall = calls.filter((c) => c.url.includes('/v5/direction/driving')).at(-1);
  assert.ok(amapDriveCall?.url.includes('strategy=32'), `expected strategy=32 in ${amapDriveCall?.url}`);

  // 3. Amap MCP personal map SSE parsing
  const pm = await router.createAmapPersonalMap('元旦华山', [
    { title: 'Day 1', pointInfoList: [{ name: '华山', lon: 110.0885, lat: 34.4882, poiId: 'B023A0001' }] },
  ]);
  assert.equal(pm.url, 'amapuri://workInAmap/createWithToken?bizType=personalMap&token=abc123');

  // 4. Google Places API (New) & Routes API v2 TWO_WHEELER
  const gPoi = await router.searchPoi({ query: '浅草寺', city: 'Tokyo', provider: 'google' });
  assert.equal(gPoi.candidates[0]!.name, '浅草寺');
  assert.equal(gPoi.candidates[0]!.coord.crs, 'wgs84');

  const gRoute = await router.planRoute({
    origin: { lat: 35.68, lng: 139.76, crs: 'wgs84' },
    destination: { lat: 35.71, lng: 139.79, crs: 'wgs84' },
    mode: 'motorcycle',
    avoidHighways: true,
    provider: 'google',
  });
  assert.equal(gRoute.provider, 'google');
  assert.equal(gRoute.distanceMeters, 18500);
  assert.equal(gRoute.durationSeconds, 2100);
  const gRouteCall = calls.find((c) => c.url.includes('computeRoutes'));
  assert.match(gRouteCall?.body ?? '', /"travelMode":"TWO_WHEELER"/);
  assert.match(gRouteCall?.body ?? '', /"avoidHighways":true/);

  // 5. Open-Meteo weather & elevation
  const weather = await router.getWeather({
    coord: { lat: 34.4882, lng: 110.0885, crs: 'gcj02' },
    timezone: 'Asia/Shanghai',
  });
  assert.equal(weather.source, 'open-meteo');
  assert.equal(weather.elevationM, 1985);
  assert.equal(weather.forecast[1]!.precipProb, 75);
  assert.match(weather.forecast[1]!.summary, /小雪/);
});

test('graceful degradation without any API keys', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hostlet-travel-nokey-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new TravelStore(join(dir, 'travel.db'));
  t.after(() => store.close());

  const router = new MapRouter({
    store,
    getDefaultProvider: () => 'amap',
    getAmapKey: () => undefined,
    getGoogleKey: () => undefined,
  });

  const poi = await router.searchPoi({ query: '华山' });
  assert.equal(poi.provider, 'manual');
  assert.equal(poi.candidates.length, 0);
  assert.match(poi.note ?? '', /未配置/);

  const route = await router.planRoute({
    origin: { lat: 34.37, lng: 108.94, crs: 'gcj02' },
    destination: { lat: 34.48, lng: 110.08, crs: 'gcj02' },
    mode: 'drive',
  });
  assert.equal(route.degraded, true);
  assert.ok(route.distanceMeters > 80_000);
  assert.ok(route.navUrl?.startsWith('https://uri.amap.com/navigation?'));

  assert.equal(
    extractAmapUriFromMcpPayload('{"result":{"uri":"amapuri://test/1"}}'),
    'amapuri://test/1',
  );
});
