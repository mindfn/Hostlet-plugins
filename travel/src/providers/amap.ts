import { createHash } from 'node:crypto';
import {
  convertPoint,
  encodePolyline,
  haversineMeters,
  parseAmapPolyline,
  simplifyPoints,
  type GeoPoint,
} from '../geo.ts';
import {
  inferStopKindFromCategory,
  type InspectPointResult,
  type PoiCandidate,
  type RoutePlanResult,
  type TransportMode,
  type WeatherForecastDay,
  type WeatherQueryResult,
} from '../model.ts';

export type FetchLike = typeof fetch;

export interface AmapClientOptions {
  getKey: () => string | undefined;
  getSecuritySecret?: () => string | undefined;
  fetchImpl?: FetchLike;
  baseUrl?: string;
  mcpUrl?: string;
  minIntervalMs?: number;
}

export interface AmapPersonalMapLine {
  title: string;
  pointInfoList: { name: string; lon: number; lat: number; poiId: string }[];
}

export function buildAmapNavUrl(params: {
  from?: { coord: GeoPoint; name?: string };
  to: { coord: GeoPoint; name?: string };
  via?: { coord: GeoPoint; name?: string };
  mode?: TransportMode;
  avoidHighways?: boolean;
}): string {
  const q = new URLSearchParams();
  if (params.from) {
    const p = convertPoint(params.from.coord, 'gcj02');
    q.set('from', `${p.lng},${p.lat},${params.from.name ?? '起点'}`);
  }
  const to = convertPoint(params.to.coord, 'gcj02');
  q.set('to', `${to.lng},${to.lat},${params.to.name ?? '终点'}`);
  if (params.via) {
    const v = convertPoint(params.via.coord, 'gcj02');
    q.set('via', `${v.lng},${v.lat},${params.via.name ?? '途经点'}`);
  }
  const modeMap: Record<TransportMode, string> = {
    motorcycle: 'car',
    drive: 'car',
    transit: 'bus',
    walk: 'walk',
    bike: 'ride',
    flight: 'bus',
    ferry: 'bus',
    cablecar: 'walk',
    other: 'car',
  };
  const m = modeMap[params.mode ?? 'drive'];
  q.set('mode', m);
  if (m === 'car') q.set('policy', params.avoidHighways ? '3' : '0');
  q.set('src', 'hostlet-travel');
  q.set('coordinate', 'gaode');
  q.set('callnative', '1');
  return `https://uri.amap.com/navigation?${q.toString()}`;
}

export class AmapClient {
  private readonly getKey: () => string | undefined;
  private readonly getSecret?: () => string | undefined;
  private readonly fetchImpl: FetchLike;
  private readonly baseUrl: string;
  private readonly mcpUrl: string;
  private readonly minIntervalMs: number;
  private lastRequestAt = 0;

  constructor(opts: AmapClientOptions) {
    this.getKey = opts.getKey;
    this.getSecret = opts.getSecuritySecret;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.baseUrl = (opts.baseUrl ?? 'https://restapi.amap.com').replace(/\/$/, '');
    this.mcpUrl = (opts.mcpUrl ?? 'https://mcp.amap.com/mcp').replace(/\/$/, '');
    this.minIntervalMs = opts.minIntervalMs ?? 360;
  }

  hasKey(): boolean {
    return !!this.getKey()?.trim();
  }

  private async throttle(): Promise<void> {
    if (this.minIntervalMs <= 0) return;
    const wait = this.lastRequestAt + this.minIntervalMs - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.lastRequestAt = Date.now();
  }

  private signParams(params: Record<string, string>): URLSearchParams {
    const secret = this.getSecret?.()?.trim();
    const sortedKeys = Object.keys(params).sort();
    const q = new URLSearchParams();
    for (const k of sortedKeys) q.set(k, params[k]!);
    if (secret) {
      const raw = sortedKeys.map((k) => `${k}=${params[k]}`).join('&') + secret;
      q.set('sig', createHash('md5').update(raw).digest('hex'));
    }
    return q;
  }

  private async requestJson<T>(path: string, rawParams: Record<string, string | undefined>): Promise<T> {
    const key = this.getKey()?.trim();
    if (!key) throw new Error('未配置高德 Web服务 Key（amapKey）');
    await this.throttle();
    const params: Record<string, string> = { key };
    for (const [k, v] of Object.entries(rawParams)) {
      if (v !== undefined && v !== '') params[k] = v;
    }
    const qs = this.signParams(params);
    const res = await this.fetchImpl(`${this.baseUrl}${path}?${qs.toString()}`, {
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`高德 API HTTP ${res.status}`);
    const data = (await res.json()) as { status?: string; info?: string; infocode?: string } & T;
    if (data.status !== undefined && data.status !== '1') {
      throw new Error(`高德 API 错误 (${data.infocode ?? 'unknown'}): ${data.info ?? '请求失败'}`);
    }
    return data;
  }

  async searchPoi(input: {
    query: string;
    city?: string;
    cityLimit?: boolean;
    near?: GeoPoint;
    radiusMeters?: number;
    limit?: number;
  }): Promise<PoiCandidate[]> {
    const pageSize = String(Math.min(20, Math.max(1, input.limit ?? 8)));
    interface AmapPoi {
      id?: string;
      name?: string;
      cityname?: string;
      adname?: string;
      adcode?: string;
      address?: string;
      location?: string;
      distance?: string;
      type?: string;
      business?: { opentime_today?: string; opentime_week?: string; rating?: string; tel?: string };
    }
    let pois: AmapPoi[] = [];
    if (input.near) {
      const g = convertPoint(input.near, 'gcj02');
      const data = await this.requestJson<{ pois?: AmapPoi[] }>('/v5/place/around', {
        keywords: input.query,
        location: `${g.lng},${g.lat}`,
        radius: String(Math.min(50000, Math.max(200, Math.round(input.radiusMeters ?? 5000)))),
        show_fields: 'business',
        page_size: pageSize,
      });
      pois = data.pois ?? [];
    } else {
      const data = await this.requestJson<{ pois?: AmapPoi[] }>('/v5/place/text', {
        keywords: input.query,
        region: input.city,
        city_limit: input.city && input.cityLimit ? 'true' : undefined,
        show_fields: 'business',
        page_size: pageSize,
      });
      pois = data.pois ?? [];
    }

    const out: PoiCandidate[] = [];
    for (const p of pois) {
      const [lngStr, latStr] = (p.location ?? '').split(',');
      const lng = Number(lngStr);
      const lat = Number(latStr);
      if (!p.id || !p.name || !Number.isFinite(lat) || !Number.isFinite(lng)) continue;
      const ratingNum = p.business?.rating ? Number(p.business.rating) : undefined;
      const coord: GeoPoint = { lat, lng, crs: 'gcj02' };
      const parsedDist = p.distance !== undefined && p.distance !== '' ? Number(p.distance) : NaN;
      const distanceMeters = Number.isFinite(parsedDist)
        ? Math.round(parsedDist)
        : input.near
          ? Math.round(haversineMeters(input.near, coord))
          : undefined;
      out.push({
        provider: 'amap',
        poiId: p.id,
        name: p.name,
        city: p.cityname || input.city,
        address: [p.cityname, p.adname, p.address].filter(Boolean).join(' '),
        coord,
        category: p.type,
        suggestedKind: inferStopKindFromCategory(p.type, p.name),
        distanceMeters,
        openingHours: p.business?.opentime_week || p.business?.opentime_today || undefined,
        rating: ratingNum && Number.isFinite(ratingNum) ? ratingNum : undefined,
        phone: p.business?.tel || undefined,
        adcode: p.adcode || undefined,
        url: `https://uri.amap.com/marker?position=${lng},${lat}&name=${encodeURIComponent(p.name)}&coordinate=gaode&callnative=1`,
      });
    }
    return out;
  }

  async inspectPoint(
    coord: GeoPoint,
    opts?: { radiusMeters?: number; limit?: number },
  ): Promise<InspectPointResult> {
    const g = convertPoint(coord, 'gcj02');
    const w = convertPoint(coord, 'wgs84');
    const radius = Math.min(3000, Math.max(100, Math.round(opts?.radiusMeters ?? 500)));
    const limit = Math.min(12, Math.max(1, opts?.limit ?? 6));
    const data = await this.requestJson<{
      regeocode?: {
        formatted_address?: string;
        addressComponent?: {
          province?: string;
          city?: string | string[];
          district?: string | string[];
          township?: string | string[];
          adcode?: string;
          streetNumber?: { street?: string | string[]; number?: string | string[] };
        };
        aois?: { id?: string; name?: string; adcode?: string; location?: string; distance?: string }[];
        pois?: {
          id?: string;
          name?: string;
          type?: string;
          address?: string | string[];
          location?: string;
          distance?: string;
          tel?: string | string[];
        }[];
      };
    }>('/v3/geocode/regeo', {
      location: `${g.lng},${g.lat}`,
      extensions: 'all',
      radius: String(radius),
      roadlevel: '0',
    });

    const regeo = data.regeocode;
    const comp = regeo?.addressComponent;
    const strOrUndef = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
    const province = strOrUndef(comp?.province);
    const city = strOrUndef(comp?.city) ?? province;
    const district = strOrUndef(comp?.district);
    const township = strOrUndef(comp?.township);
    const adcode = strOrUndef(comp?.adcode);
    const street = strOrUndef(comp?.streetNumber?.street);
    const streetNum = strOrUndef(comp?.streetNumber?.number);
    const formattedAddress = strOrUndef(regeo?.formatted_address);

    const nearbyPois: PoiCandidate[] = [];
    for (const p of regeo?.pois ?? []) {
      const [lngStr, latStr] = (p.location ?? '').split(',');
      const lng = Number(lngStr);
      const lat = Number(latStr);
      if (!p.id || !p.name || !Number.isFinite(lat) || !Number.isFinite(lng)) continue;
      const pCoord: GeoPoint = { lat, lng, crs: 'gcj02' };
      const parsedDist = p.distance !== undefined && p.distance !== '' ? Number(p.distance) : NaN;
      const distanceMeters = Number.isFinite(parsedDist)
        ? Math.round(parsedDist)
        : Math.round(haversineMeters(g, pCoord));
      const rawAddr = strOrUndef(p.address);
      nearbyPois.push({
        provider: 'amap',
        poiId: p.id,
        name: p.name.trim(),
        city,
        address: [city, district, rawAddr].filter(Boolean).join(' ') || formattedAddress,
        coord: pCoord,
        category: p.type,
        suggestedKind: inferStopKindFromCategory(p.type, p.name),
        distanceMeters,
        phone: strOrUndef(p.tel),
        adcode,
        url: `https://uri.amap.com/marker?position=${lng},${lat}&name=${encodeURIComponent(p.name.trim())}&coordinate=gaode&callnative=1`,
      });
    }
    nearbyPois.sort((a, b) => (a.distanceMeters ?? 999999) - (b.distanceMeters ?? 999999));
    const sliced = nearbyPois.slice(0, limit);

    const aoiName = strOrUndef(regeo?.aois?.[0]?.name);
    const streetLabel = street ? `${street}${streetNum || ''}` : undefined;
    const nearest = sliced[0];
    const bestName =
      (nearest && (nearest.distanceMeters ?? 999) <= 60 ? nearest.name : undefined) ||
      aoiName ||
      streetLabel ||
      township ||
      district ||
      formattedAddress ||
      `${g.lat.toFixed(4)}, ${g.lng.toFixed(4)}`;

    return {
      provider: 'amap',
      coord: g,
      wgs84: { lat: w.lat, lng: w.lng },
      gcj02: { lat: g.lat, lng: g.lng },
      name: bestName,
      city,
      district,
      address: formattedAddress || [city, district, streetLabel].filter(Boolean).join(' ') || undefined,
      adcode,
      suggestedKind:
        nearest && (nearest.distanceMeters ?? 999) <= 60
          ? nearest.suggestedKind ?? 'sight'
          : inferStopKindFromCategory(undefined, bestName),
      nearbyPois: sliced,
    };
  }

  async reverseGeocodeAdcode(coord: GeoPoint): Promise<{ adcode?: string; city?: string }> {
    const g = convertPoint(coord, 'gcj02');
    const data = await this.requestJson<{
      regeocode?: { addressComponent?: { adcode?: string; city?: string | string[]; province?: string } };
    }>('/v3/geocode/regeo', {
      location: `${g.lng},${g.lat}`,
      extensions: 'base',
    });
    const comp = data.regeocode?.addressComponent;
    const city = typeof comp?.city === 'string' && comp.city ? comp.city : comp?.province;
    return { adcode: comp?.adcode, city };
  }

  async planRoute(input: {
    origin: GeoPoint;
    destination: GeoPoint;
    waypoints?: GeoPoint[];
    mode: TransportMode;
    avoidHighways?: boolean;
    city1?: string;
    city2?: string;
    originName?: string;
    destinationName?: string;
  }): Promise<RoutePlanResult> {
    const o = convertPoint(input.origin, 'gcj02');
    const d = convertPoint(input.destination, 'gcj02');
    const navUrl = buildAmapNavUrl({
      from: { coord: o, name: input.originName },
      to: { coord: d, name: input.destinationName },
      via: input.waypoints?.[0] ? { coord: convertPoint(input.waypoints[0], 'gcj02') } : undefined,
      mode: input.mode,
      avoidHighways: input.avoidHighways,
    });
    const warnings: string[] = [];

    if (input.mode === 'transit') {
      const c1 = input.city1 || (await this.reverseGeocodeAdcode(o)).adcode || '';
      const c2 = input.city2 || (await this.reverseGeocodeAdcode(d)).adcode || c1;
      const data = await this.requestJson<{
        route?: {
          distance?: string;
          transits?: {
            distance?: string;
            cost?: { duration?: string; transit_fee?: string };
            segments?: {
              walking?: { steps?: { polyline?: string }[] };
              bus?: { buslines?: { name?: string; polyline?: string }[] };
              railway?: { name?: string };
            }[];
          }[];
        };
      }>('/v5/direction/transit/integrated', {
        origin: `${o.lng},${o.lat}`,
        destination: `${d.lng},${d.lat}`,
        city1: c1,
        city2: c2,
        show_fields: 'cost,polyline',
      });
      const first = data.route?.transits?.[0];
      if (!first) throw new Error('高德公交/跨城路径未返回可用方案');
      const pts: [number, number][] = [];
      const lineNames: string[] = [];
      for (const seg of first.segments ?? []) {
        for (const s of seg.walking?.steps ?? []) {
          if (s.polyline) pts.push(...parseAmapPolyline(s.polyline));
        }
        for (const b of seg.bus?.buslines ?? []) {
          if (b.name) lineNames.push(b.name);
          if (b.polyline) pts.push(...parseAmapPolyline(b.polyline));
        }
        if (seg.railway?.name) lineNames.push(seg.railway.name);
      }
      const dist = Number(first.distance ?? data.route?.distance ?? 0);
      const dur = Number(first.cost?.duration ?? 0);
      const fee = first.cost?.transit_fee ? Number(first.cost.transit_fee) : undefined;
      return {
        provider: 'amap',
        mode: 'transit',
        distanceMeters: Number.isFinite(dist) ? dist : 0,
        durationSeconds: Number.isFinite(dur) ? dur : 0,
        tollYuan: fee && Number.isFinite(fee) ? fee : undefined,
        routeSummary: lineNames.slice(0, 3).join(' → ') || '公共交通换乘方案',
        polyline: pts.length >= 2 ? encodePolyline(simplifyPoints(pts)) : undefined,
        polylineCrs: 'gcj02',
        navUrl,
        warnings,
      };
    }

    if (input.mode === 'walk' || input.mode === 'bike') {
      const endpoint = input.mode === 'walk' ? '/v5/direction/walking' : '/v5/direction/bicycling';
      const data = await this.requestJson<{
        route?: { paths?: { distance?: string; cost?: { duration?: string }; duration?: string; steps?: { polyline?: string }[] }[] };
      }>(endpoint, {
        origin: `${o.lng},${o.lat}`,
        destination: `${d.lng},${d.lat}`,
        show_fields: 'cost,polyline',
      });
      const path = data.route?.paths?.[0];
      if (!path) throw new Error(`高德 ${input.mode} 路径规划无结果`);
      const pts: [number, number][] = [];
      for (const s of path.steps ?? []) if (s.polyline) pts.push(...parseAmapPolyline(s.polyline));
      const dist = Number(path.distance ?? 0);
      const dur = Number(path.cost?.duration ?? path.duration ?? 0);
      return {
        provider: 'amap',
        mode: input.mode,
        distanceMeters: Number.isFinite(dist) ? dist : 0,
        durationSeconds: Number.isFinite(dur) ? dur : 0,
        routeSummary: input.mode === 'walk' ? '高德步行推荐路线' : '高德骑行推荐路线',
        polyline: pts.length >= 2 ? encodePolyline(simplifyPoints(pts)) : undefined,
        polylineCrs: 'gcj02',
        navUrl,
        warnings,
      };
    }

    // Driving or Motorcycle (Amap Web API lacks a standalone motorcycle endpoint; use driving + avoid-highway strategy)
    const avoidHw = input.avoidHighways ?? input.mode === 'motorcycle';
    if (input.mode === 'motorcycle') {
      warnings.push(
        avoidHw
          ? '高德 Web API 无独立摩托车接口，已按「驾车·不走高速」估算；请在手机高德 App 内切至摩托车模式并核对沿途禁限摩政策。'
          : '高德 Web API 无独立摩托车接口，已按驾车路线估算；请核对沿途高速与城区禁限摩政策。',
      );
    }
    const waypointsParam = (input.waypoints ?? [])
      .slice(0, 16)
      .map((wp) => {
        const g = convertPoint(wp, 'gcj02');
        return `${g.lng},${g.lat}`;
      })
      .join(';');
    const data = await this.requestJson<{
      route?: {
        paths?: {
          distance?: string;
          cost?: { duration?: string; tolls?: string };
          steps?: { road_name?: string; polyline?: string }[];
        }[];
      };
    }>('/v5/direction/driving', {
      origin: `${o.lng},${o.lat}`,
      destination: `${d.lng},${d.lat}`,
      waypoints: waypointsParam || undefined,
      // Amap Routing 2.0 (v5): 32 = default recommended, 35 = avoid highways (不走高速)
      strategy: avoidHw ? '35' : '32',
      show_fields: 'cost,polyline',
    });
    const path = data.route?.paths?.[0];
    if (!path) throw new Error('高德驾车路径规划无结果');
    const pts: [number, number][] = [];
    const roads = new Set<string>();
    for (const s of path.steps ?? []) {
      if (s.road_name && roads.size < 4) roads.add(s.road_name);
      if (s.polyline) pts.push(...parseAmapPolyline(s.polyline));
    }
    const dist = Number(path.distance ?? 0);
    const dur = Number(path.cost?.duration ?? 0);
    const tolls = path.cost?.tolls ? Number(path.cost.tolls) : undefined;
    return {
      provider: 'amap',
      mode: input.mode,
      distanceMeters: Number.isFinite(dist) ? dist : 0,
      durationSeconds: Number.isFinite(dur) ? dur : 0,
      tollYuan: tolls && Number.isFinite(tolls) ? tolls : undefined,
      routeSummary:
        roads.size > 0
          ? `经 ${[...roads].join(' / ')}${avoidHw ? '（避高速）' : ''}`
          : avoidHw
            ? '高德避高速路线'
            : '高德推荐路线',
      polyline: pts.length >= 2 ? encodePolyline(simplifyPoints(pts)) : undefined,
      polylineCrs: 'gcj02',
      navUrl,
      warnings,
    };
  }

  async getWeather(adcode: string): Promise<WeatherQueryResult> {
    const data = await this.requestJson<{
      forecasts?: {
        casts?: {
          date?: string;
          dayweather?: string;
          nightweather?: string;
          daytemp?: string;
          nighttemp?: string;
          daywind?: string;
          daypower?: string;
        }[];
      }[];
    }>('/v3/weather/weatherInfo', {
      city: adcode,
      extensions: 'all',
    });
    const casts = data.forecasts?.[0]?.casts ?? [];
    const forecast: WeatherForecastDay[] = casts
      .filter((c) => !!c.date)
      .map((c) => {
        const min = c.nighttemp != null ? Number(c.nighttemp) : undefined;
        const max = c.daytemp != null ? Number(c.daytemp) : undefined;
        const weather = c.dayweather === c.nightweather ? c.dayweather : `${c.dayweather}转${c.nightweather}`;
        const wind = c.daywind ? `${c.daywind}风${c.daypower ?? ''}级` : '';
        return {
          date: c.date!,
          summary: [weather, min != null && max != null ? `${min}~${max}°C` : '', wind].filter(Boolean).join(' · '),
          tempMinC: Number.isFinite(min) ? min : undefined,
          tempMaxC: Number.isFinite(max) ? max : undefined,
        };
      });
    return {
      source: 'amap',
      timezone: 'Asia/Shanghai',
      forecast,
    };
  }

  /**
   * Call Amap official Streamable HTTP MCP (`maps_schema_personal_map`) to generate an official
   * personal itinerary deep link (`amapuri://...`) viewable in Amap mobile app.
   */
  async createPersonalMap(orgName: string, lineList: AmapPersonalMapLine[]): Promise<{ url: string; rawText?: string }> {
    const key = this.getKey()?.trim();
    if (!key) throw new Error('未配置高德 Web服务 Key（amapKey）');
    const validLines = lineList.filter((l) => l.pointInfoList.length > 0);
    if (validLines.length === 0) throw new Error('没有带有效 poiId 的点位，无法生成高德个人专属地图');

    const endpoint = `${this.mcpUrl}?key=${encodeURIComponent(key)}`;
    const payload = {
      jsonrpc: '2.0',
      id: Date.now(),
      method: 'tools/call',
      params: {
        name: 'maps_schema_personal_map',
        arguments: {
          orgName: orgName.slice(0, 40),
          lineList: validLines,
        },
      },
    };
    const res = await this.fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error(`高德 MCP HTTP ${res.status}`);
    const text = await res.text();
    const extracted = extractAmapUriFromMcpPayload(text);
    if (!extracted) {
      throw new Error(`高德 MCP 未返回有效专属地图链接：${text.slice(0, 200)}`);
    }
    return { url: extracted, rawText: text.slice(0, 400) };
  }
}

export function extractAmapUriFromMcpPayload(raw: string): string | undefined {
  // Handle SSE streams or plain JSON-RPC envelopes
  const candidates: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('data:')) candidates.push(trimmed.slice(5).trim());
  }
  candidates.push(raw.trim());

  for (const cand of candidates) {
    if (!cand || cand === '[DONE]') continue;
    try {
      const parsed = JSON.parse(cand) as {
        result?: { content?: { type?: string; text?: string }[]; uri?: string; url?: string };
        error?: { message?: string };
      };
      if (parsed.error?.message) throw new Error(parsed.error.message);
      if (typeof parsed.result?.uri === 'string') return parsed.result.uri;
      if (typeof parsed.result?.url === 'string') return parsed.result.url;
      for (const block of parsed.result?.content ?? []) {
        if (typeof block.text === 'string') {
          const inner = findUriInText(block.text);
          if (inner) return inner;
        }
      }
    } catch (err) {
      if (err instanceof Error && !err.message.includes('JSON')) throw err;
    }
  }
  return findUriInText(raw);
}

function findUriInText(text: string): string | undefined {
  // Try nested JSON first (Amap MCP often wraps `{ "uri": "amapuri://..." }` inside content[0].text)
  try {
    const obj = JSON.parse(text) as { uri?: string; url?: string; schema?: string };
    const u = obj.uri || obj.url || obj.schema;
    if (typeof u === 'string' && (u.startsWith('amapuri://') || u.startsWith('https://'))) return u;
  } catch {
    // fallback regex
  }
  const match = text.match(/(?:amapuri:\/\/|https:\/\/(?:uri|surl)\.amap\.com\/)[^\s"'<>\\]+/);
  return match?.[0];
}
