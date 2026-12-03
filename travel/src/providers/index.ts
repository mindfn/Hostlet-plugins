import { createHash } from 'node:crypto';
import { convertPoint, encodePolyline, haversineMeters, outOfChina, type GeoPoint } from '../geo.ts';
import type {
  InspectPointResult,
  MapProviderId,
  PoiCandidate,
  RoutePlanResult,
  SearchPoiScope,
  TransportMode,
  WeatherQueryResult,
} from '../model.ts';
import type { TravelStore } from '../store.ts';
import { AmapClient, buildAmapNavUrl, type AmapPersonalMapLine, type FetchLike } from './amap.ts';
import { buildGoogleMapsNavUrl, GoogleMapsClient } from './google.ts';
import { OpenMeteoClient } from './weather.ts';

const POI_TTL_MS = 7 * 24 * 3600 * 1000;
const ROUTE_TTL_MS = 24 * 3600 * 1000;
const WEATHER_TTL_MS = 3 * 3600 * 1000;

export interface MapRouterOptions {
  store: TravelStore;
  getDefaultProvider: () => 'amap' | 'google' | 'auto';
  getAmapKey: () => string | undefined;
  getAmapSecuritySecret?: () => string | undefined;
  getGoogleKey: () => string | undefined;
  fetchImpl?: FetchLike;
  amapBaseUrl?: string;
  amapMcpUrl?: string;
  googlePlacesBaseUrl?: string;
  googleRoutesBaseUrl?: string;
  openMeteoBaseUrl?: string;
  amapMinIntervalMs?: number;
}

function hashKey(prefix: string, payload: unknown): string {
  return `${prefix}:${createHash('sha1').update(JSON.stringify(payload)).digest('hex')}`;
}

export class MapRouter {
  readonly amap: AmapClient;
  readonly google: GoogleMapsClient;
  readonly weatherClient: OpenMeteoClient;
  private readonly store: TravelStore;
  private readonly getDefaultProvider: () => 'amap' | 'google' | 'auto';

  constructor(opts: MapRouterOptions) {
    this.store = opts.store;
    this.getDefaultProvider = opts.getDefaultProvider;
    this.amap = new AmapClient({
      getKey: opts.getAmapKey,
      getSecuritySecret: opts.getAmapSecuritySecret,
      fetchImpl: opts.fetchImpl,
      baseUrl: opts.amapBaseUrl,
      mcpUrl: opts.amapMcpUrl,
      minIntervalMs: opts.amapMinIntervalMs,
    });
    this.google = new GoogleMapsClient({
      getKey: opts.getGoogleKey,
      fetchImpl: opts.fetchImpl,
      placesBaseUrl: opts.googlePlacesBaseUrl,
      routesBaseUrl: opts.googleRoutesBaseUrl,
    });
    this.weatherClient = new OpenMeteoClient({
      fetchImpl: opts.fetchImpl,
      baseUrl: opts.openMeteoBaseUrl,
    });
  }

  resolveProvider(requested?: MapProviderId | 'auto', hintCoord?: GeoPoint): 'amap' | 'google' | 'manual' {
    if (requested === 'amap') return this.amap.hasKey() ? 'amap' : 'manual';
    if (requested === 'google') return this.google.hasKey() ? 'google' : 'manual';
    if (requested === 'manual') return 'manual';
    if (requested === 'baidu') throw new Error('百度地图计划在二期接入，当前一期请使用 amap 或 google');

    const pref = this.getDefaultProvider();
    if (hintCoord) {
      const w = convertPoint(hintCoord, 'wgs84');
      const isChina = !outOfChina(w.lat, w.lng);
      if (isChina && this.amap.hasKey()) return 'amap';
      if (!isChina && this.google.hasKey()) return 'google';
    }
    if (pref === 'amap' && this.amap.hasKey()) return 'amap';
    if (pref === 'google' && this.google.hasKey()) return 'google';
    if (this.amap.hasKey()) return 'amap';
    if (this.google.hasKey()) return 'google';
    return 'manual';
  }

  async searchPoi(input: {
    query: string;
    city?: string;
    near?: GeoPoint;
    radiusMeters?: number;
    limit?: number;
    provider?: MapProviderId | 'auto';
    autoExpand?: boolean;
    forceGlobal?: boolean;
  }): Promise<{
    provider: MapProviderId;
    candidates: PoiCandidate[];
    note?: string;
    scope?: SearchPoiScope;
    radiusMeters?: number;
    regionLabel?: string;
  }> {
    const effectiveNear = input.forceGlobal ? undefined : input.near;
    const provider = this.resolveProvider(input.provider, input.near);
    if (provider === 'manual') {
      return {
        provider: 'manual',
        candidates: [],
        note: '当前未配置高德或 Google API Key，无法联网检索 POI；请先在插件设置中填入高德 Web服务 Key 或 Google Maps Key，或手工传入经纬度坐标。',
      };
    }

    const runSingle = async (opts: {
      city?: string;
      cityLimit?: boolean;
      near?: GeoPoint;
      radiusMeters?: number;
    }): Promise<PoiCandidate[]> => {
      const ck = hashKey(`poi:${provider}`, {
        q: input.query.trim(),
        city: opts.city?.trim() ?? '',
        cl: opts.cityLimit ? 1 : 0,
        near: opts.near ? `${opts.near.lat.toFixed(4)},${opts.near.lng.toFixed(4)}` : '',
        r: opts.near ? Math.min(50000, Math.max(200, Math.round(opts.radiusMeters ?? 5000))) : 0,
        l: input.limit ?? 8,
      });
      const cached = this.store.getCache<PoiCandidate[]>(ck);
      if (cached) return cached;
      const res =
        provider === 'amap'
          ? await this.amap.searchPoi({
              query: input.query,
              city: opts.city,
              cityLimit: opts.cityLimit,
              near: opts.near,
              radiusMeters: opts.radiusMeters,
              limit: input.limit,
            })
          : await this.google.searchPoi({
              query: input.query,
              city: opts.city,
              near: opts.near,
              radiusMeters: opts.radiusMeters,
              limit: input.limit,
            });
      this.store.setCache(ck, res, POI_TTL_MS);
      return res;
    };

    // Viewport-first progressive expansion when searching from interactive map
    if (input.autoExpand && effectiveNear && !input.city?.trim()) {
      const r1 = Math.min(50000, Math.max(1500, Math.round(input.radiusMeters ?? 5000)));
      const first = await runSingle({ near: effectiveNear, radiusMeters: r1 });
      if (first.length > 0) {
        if (provider === 'google') {
          const minDist = Math.min(...first.map((c) => c.distanceMeters ?? haversineMeters(effectiveNear, c.coord)));
          const inViewport = minDist <= r1 * 1.35;
          return {
            provider,
            candidates: first,
            scope: inViewport ? 'viewport' : 'expanded',
            radiusMeters: r1,
          };
        }
        return { provider, candidates: first, scope: 'viewport', radiusMeters: r1 };
      }

      // Step 2: Progressively expand search radius up to 50 km
      const expandRadii: number[] = [];
      if (r1 < 15000) expandRadii.push(Math.min(50000, Math.max(r1 * 4, 15000)));
      const lastR = expandRadii[expandRadii.length - 1] ?? r1;
      if (lastR < 50000) expandRadii.push(50000);
      for (const r of expandRadii) {
        const expanded = await runSingle({ near: effectiveNear, radiusMeters: r });
        if (expanded.length > 0) {
          return { provider, candidates: expanded, scope: 'expanded', radiusMeters: r };
        }
      }

      // Step 3 (Amap): City-level text search anchored to viewport center's administrative region
      if (provider === 'amap') {
        try {
          const geo = await this.amap.reverseGeocodeAdcode(effectiveNear);
          const regionKey = geo.adcode || geo.city;
          if (regionKey) {
            const inCity = await runSingle({ city: regionKey, cityLimit: true });
            if (inCity.length > 0) {
              return { provider, candidates: inCity, scope: 'city', regionLabel: geo.city || regionKey };
            }
          }
        } catch {
          // Best-effort city fallback; continue to nationwide search
        }
      }

      // Step 4: Global / nationwide text fallback so distant named landmarks still resolve
      const globalHits = await runSingle({});
      return { provider, candidates: globalHits, scope: 'global' };
    }

    const candidates = await runSingle({
      city: input.city,
      near: effectiveNear,
      radiusMeters: input.radiusMeters,
    });
    return {
      provider,
      candidates,
      scope: input.forceGlobal ? 'global' : effectiveNear ? 'viewport' : input.city ? 'city' : 'global',
      radiusMeters: effectiveNear ? Math.min(50000, Math.max(200, Math.round(input.radiusMeters ?? 5000))) : undefined,
    };
  }

  async inspectPoint(input: {
    coord: GeoPoint;
    radiusMeters?: number;
    limit?: number;
    provider?: MapProviderId | 'auto';
  }): Promise<InspectPointResult> {
    const provider = this.resolveProvider(input.provider, input.coord);
    const w = convertPoint(input.coord, 'wgs84');
    const g = convertPoint(input.coord, 'gcj02');
    if (provider === 'manual') {
      return {
        provider: 'manual',
        coord: input.coord,
        wgs84: { lat: w.lat, lng: w.lng },
        gcj02: { lat: g.lat, lng: g.lng },
        name: `地图选点 (${w.lat.toFixed(4)}, ${w.lng.toFixed(4)})`,
        address: `坐标 ${w.lat.toFixed(5)}, ${w.lng.toFixed(5)}`,
        suggestedKind: 'sight',
        nearbyPois: [],
        note: '未配置地图 API Key，已使用坐标选点（可直接修改名称后标点）。',
      };
    }

    const radius = Math.min(3000, Math.max(100, Math.round(input.radiusMeters ?? 500)));
    const limit = Math.min(12, Math.max(1, input.limit ?? 6));
    const ck = hashKey(`inspect:${provider}`, {
      lat: w.lat.toFixed(4),
      lng: w.lng.toFixed(4),
      r: radius,
      l: limit,
    });
    const cached = this.store.getCache<InspectPointResult>(ck);
    if (cached) return cached;

    const result =
      provider === 'amap'
        ? await this.amap.inspectPoint(input.coord, { radiusMeters: radius, limit })
        : await this.google.inspectPoint(input.coord, { radiusMeters: radius, limit });
    this.store.setCache(ck, result, ROUTE_TTL_MS);
    return result;
  }

  async planRoute(input: {
    origin: GeoPoint;
    destination: GeoPoint;
    waypoints?: GeoPoint[];
    mode: TransportMode;
    avoidHighways?: boolean;
    provider?: MapProviderId | 'auto';
    originName?: string;
    destinationName?: string;
  }): Promise<RoutePlanResult> {
    const provider = this.resolveProvider(input.provider, input.origin);

    // Flights, ferries, cablecars or unconfigured keys gracefully degrade to straight-line estimate + nav URL
    if (provider === 'manual' || input.mode === 'flight' || input.mode === 'ferry' || input.mode === 'cablecar') {
      return this.degradedRoute(input, provider === 'manual' ? '未配置对应地图 API Key，已按直线估算并生成导航链接' : `${input.mode} 段不经道路算路，已按空间距离估算`);
    }

    const ck = hashKey(`route:${provider}`, {
      o: convertPoint(input.origin, 'wgs84'),
      d: convertPoint(input.destination, 'wgs84'),
      w: (input.waypoints ?? []).map((p) => convertPoint(p, 'wgs84')),
      mode: input.mode,
      ah: !!input.avoidHighways,
    });
    const cached = this.store.getCache<RoutePlanResult>(ck);
    if (cached) return cached;

    try {
      const res =
        provider === 'amap'
          ? await this.amap.planRoute(input)
          : await this.google.planRoute(input);
      this.store.setCache(ck, res, ROUTE_TTL_MS);
      return res;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return this.degradedRoute(input, `${provider} 算路失败（${msg}），已退回直线估算与导航链接`);
    }
  }

  private degradedRoute(
    input: {
      origin: GeoPoint;
      destination: GeoPoint;
      waypoints?: GeoPoint[];
      mode: TransportMode;
      avoidHighways?: boolean;
      originName?: string;
      destinationName?: string;
    },
    reason: string,
  ): RoutePlanResult {
    const pts: GeoPoint[] = [input.origin, ...(input.waypoints ?? []), input.destination];
    let dist = 0;
    for (let i = 1; i < pts.length; i++) dist += haversineMeters(pts[i - 1]!, pts[i]!);
    const speedKmh: Record<TransportMode, number> = {
      flight: 680,
      transit: 70,
      drive: 60,
      motorcycle: 50,
      bike: 16,
      walk: 4.5,
      ferry: 28,
      cablecar: 18,
      other: 45,
    };
    const roadFactor = input.mode === 'flight' ? 1.05 : 1.28;
    const estMeters = Math.round(dist * roadFactor);
    const estSeconds = Math.max(60, Math.round((estMeters / 1000 / speedKmh[input.mode]) * 3600));
    const wgs = pts.map((p) => {
      const w = convertPoint(p, 'wgs84');
      return [w.lat, w.lng] as [number, number];
    });
    const isChina = !outOfChina(wgs[0]![0], wgs[0]![1]);
    const navUrl = isChina
      ? buildAmapNavUrl({
          from: { coord: input.origin, name: input.originName },
          to: { coord: input.destination, name: input.destinationName },
          via: input.waypoints?.[0] ? { coord: input.waypoints[0] } : undefined,
          mode: input.mode,
          avoidHighways: input.avoidHighways,
        })
      : buildGoogleMapsNavUrl({
          origin: input.origin,
          destination: input.destination,
          waypoints: input.waypoints,
          mode: input.mode,
          avoidHighways: input.avoidHighways,
        });
    return {
      provider: 'manual',
      mode: input.mode,
      distanceMeters: estMeters,
      durationSeconds: estSeconds,
      routeSummary: '估算路线（待精算或手工补充）',
      polyline: encodePolyline(wgs),
      polylineCrs: 'wgs84',
      navUrl,
      warnings: [reason],
      degraded: true,
    };
  }

  async getWeather(input: {
    coord?: GeoPoint;
    adcode?: string;
    timezone?: string;
    days?: number;
  }): Promise<WeatherQueryResult> {
    const days = Math.min(16, Math.max(1, input.days ?? 7));
    const ck = hashKey('weather', {
      c: input.coord ? `${input.coord.lat.toFixed(2)},${input.coord.lng.toFixed(2)}` : '',
      adcode: input.adcode ?? '',
      tz: input.timezone ?? 'auto',
      days,
    });
    const cached = this.store.getCache<WeatherQueryResult>(ck);
    if (cached) return cached;

    let result: WeatherQueryResult | undefined;
    if (input.coord) {
      // Open-Meteo covers 16 days + DEM elevation globally without any API key
      try {
        result = await this.weatherClient.getWeatherAndElevation(input.coord, input.timezone ?? 'auto', days);
      } catch {
        // Fallback to Amap weather if inside China & key available
      }
    }
    if (!result && this.amap.hasKey()) {
      const adcode = input.adcode || (input.coord ? (await this.amap.reverseGeocodeAdcode(input.coord)).adcode : undefined);
      if (adcode) result = await this.amap.getWeather(adcode);
    }
    if (!result) throw new Error('天气查询失败：请提供经纬度坐标（Open-Meteo）或国内 adcode（需高德 Key）');
    this.store.setCache(ck, result, WEATHER_TTL_MS);
    return result;
  }

  async createAmapPersonalMap(orgName: string, lines: AmapPersonalMapLine[]): Promise<{ url: string; rawText?: string }> {
    return this.amap.createPersonalMap(orgName, lines);
  }
}
