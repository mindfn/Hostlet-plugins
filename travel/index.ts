import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HANDLED,
  HttpError,
  type Caller,
  type ConsoleFragment,
  type Disposer,
  type ExternalPluginContext,
  type Home,
  type Op,
  type Plugin,
  type Schema,
  type Services,
} from 'hostlet/sdk';
import { buildGpx, buildKml } from './src/exporters.ts';
import {
  MAP_PROVIDERS,
  PHYSICAL_LOADS,
  PREP_CATEGORIES,
  REGIONS,
  STOP_KINDS,
  STOP_STATUSES,
  TIME_SLOTS,
  TRANSPORT_MODES,
  type MapProviderId,
  type PhysicalLoad,
  type PrepCategory,
  type StopKind,
  type StopStatus,
  type TimeSlot,
  type TransportMode,
  type TripRegion,
} from './src/model.ts';
import { MapRouter, type MapRouterOptions } from './src/providers/index.ts';
import { TravelInputError, TravelService, type AtomicFsOps } from './src/service.ts';
import { TravelStore } from './src/store.ts';

const API = '/api/plugins/travel';

const string = { type: 'string' } as const;
const nullableString = { type: ['string', 'null'] } as const;
const number = { type: 'number' } as const;
const nullableNumber = { type: ['number', 'null'] } as const;
const integer = { type: 'integer' } as const;
const nullableInteger = { type: ['integer', 'null'] } as const;
const boolean = { type: 'boolean' } as const;
const strings = { type: 'array', items: string } as const;
const enumeration = (values: readonly string[]): Schema => ({ type: 'string', enum: [...values] });
const describe = (schema: Schema, description: string): Schema => ({ ...schema, description });
const object = (properties: Record<string, Schema>, required: string[] = []): Schema => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

const geoPointSchema: Schema = object(
  {
    lat: describe(number, '纬度'),
    lng: describe(number, '经度'),
    crs: describe(enumeration(['gcj02', 'wgs84']), '坐标系：高德用 gcj02，Google/GPS 用 wgs84'),
  },
  ['lat', 'lng', 'crs'],
);

const anchorPlaceSchema: Schema = object(
  {
    name: describe(string, '出发点或返程点名称，如「上海虹桥站」「成都市武侯区」'),
    city: describe(string, '所在城市'),
    timezone: describe(string, '必填 IANA 时区，如 Asia/Shanghai、Asia/Tokyo'),
    coord: geoPointSchema,
    poiId: string,
    provider: enumeration(MAP_PROVIDERS),
  },
  ['name', 'city', 'timezone'],
);

const weatherSchema: Schema = object(
  {
    source: enumeration(['amap', 'open-meteo', 'manual']),
    summary: string,
    tempMinC: number,
    tempMaxC: number,
    precipProb: number,
    windMaxKmh: number,
    unavailable: boolean,
    fetchedAt: integer,
  },
  ['source', 'summary'],
);

const poiSchema: Schema = object(
  {
    provider: enumeration(MAP_PROVIDERS),
    poiId: string,
    address: string,
    openingHours: string,
    rating: number,
    phone: string,
    url: string,
  },
  ['provider'],
);

const alternativeSchema: Schema = object(
  {
    name: string,
    reason: string,
    poiId: string,
    coord: geoPointSchema,
  },
  ['name', 'reason'],
);

const transitDetailsSchema: Schema = object({
  lineOrNumber: describe(string, '高铁车次、航班号、公交线路或索道名'),
  departStation: string,
  arriveStation: string,
  lastServiceTime: describe(string, '末班车/索道停运当地时间'),
});

export interface TravelPluginTestOptions {
  dbPath?: string;
  fetchImpl?: MapRouterOptions['fetchImpl'];
  amapBaseUrl?: string;
  amapWebApiBaseUrl?: string;
  amapMcpUrl?: string;
  googlePlacesBaseUrl?: string;
  googleRoutesBaseUrl?: string;
  openMeteoBaseUrl?: string;
  amapMinIntervalMs?: number;
  proxyTimeoutMs?: number;
  proxyMaxBytes?: number;
  fsOps?: AtomicFsOps;
}

export default function travelPlugin(
  home: Home,
  ext?: ExternalPluginContext,
  testOpts: TravelPluginTestOptions = {},
): Plugin {
  return {
    name: 'travel',
    title: '旅行与地图规划',
    about: '接入高德地图、Google Maps 与 Open-Meteo，维护行程唯一真源、交互地图、行程总表、5 泳道图与手机地图同步包。',
    group: '主题页',
    needs: ['entry', 'topics', 'push'],
    start(ctx) {
      const entry = ctx.get('entry');
      const topics = ctx.get('topics');
      const push = ctx.get('push');

      const dataDir = home.path('data', ext?.id ?? 'travel');
      mkdirSync(dataDir, { recursive: true });
      const store = new TravelStore(testOpts.dbPath ?? home.path('data', ext?.id ?? 'travel', 'travel.db'));
      ctx.effect(() => store.close());

      const readConfig = <T = unknown>(key: string): T | undefined => ext?.config?.get?.(key) as T | undefined;
      const readSecret = (key: string): string | undefined => {
        const s = ext?.secrets?.get?.(key);
        return typeof s === 'string' && s.trim() ? s.trim() : undefined;
      };
      const getDailyWarnHours = () => {
        const raw = Number(readConfig('defaultDailyMoveHoursWarn'));
        return Number.isFinite(raw) && raw > 0 ? raw : 6;
      };

      const router = new MapRouter({
        store,
        getDefaultProvider: () => {
          const v = readConfig<string>('defaultProvider');
          return v === 'google' || v === 'auto' ? v : 'amap';
        },
        getAmapKey: () => readSecret('amapKey'),
        getAmapSecuritySecret: () => readSecret('amapSecuritySecret'),
        getGoogleKey: () => readSecret('googleMapsKey'),
        fetchImpl: testOpts.fetchImpl,
        amapBaseUrl: testOpts.amapBaseUrl,
        amapMcpUrl: testOpts.amapMcpUrl,
        googlePlacesBaseUrl: testOpts.googlePlacesBaseUrl,
        googleRoutesBaseUrl: testOpts.googleRoutesBaseUrl,
        openMeteoBaseUrl: testOpts.openMeteoBaseUrl,
        amapMinIntervalMs: testOpts.amapMinIntervalMs,
      });

      const publishChanged = (topicId: string) => {
        push.send('travel.changed', { topicId });
        push.send('travel.trips.changed', {});
      };

      // Cross-topic visibility refresh: moving a topic (or its ancestor) to/from trash, renaming, or purging
      // must invalidate "All Trips" boards open on OTHER topics, which topic-scoped `topic.updated` does not match.
      ctx.on('topic.updated', ({ topic, trashChanged }) => {
        const affected = new Set<string>([topic.id, ...(trashChanged ?? [])]);
        for (const id of affected) {
          if (store.listTripsByTopic(id).length > 0) {
            push.send('travel.trips.changed', {});
            return;
          }
        }
      });
      ctx.on('topic.purged', ({ topicIds }) => {
        if (topicIds.some((id) => store.listTripsByTopic(id).length > 0)) {
          push.send('travel.trips.changed', {});
        }
      });

      const service = new TravelService({
        store,
        router,
        getTopicDir: (topicId) => {
          const t = topics.get(topicId);
          return t && t.deletedAt === null ? t.dir : undefined;
        },
        getTopicTitle: (topicId) => {
          const t = topics.get(topicId);
          return t && t.deletedAt === null ? t.title : undefined;
        },
        isTopicOpenable: (topicId) => {
          const t = topics.get(topicId);
          return !!t && t.deletedAt === null;
        },
        getDailyMoveHoursWarn: getDailyWarnHours,
        getMapClientConfig: () => {
          const amapJsKey = typeof readConfig('amapJsKey') === 'string' && String(readConfig('amapJsKey')).trim()
            ? String(readConfig('amapJsKey')).trim()
            : undefined;
          const googleMapsJsKey = typeof readConfig('googleMapsJsKey') === 'string' && String(readConfig('googleMapsJsKey')).trim()
            ? String(readConfig('googleMapsJsKey')).trim()
            : undefined;
          return {
            amapJsKey,
            hasAmapProxy: Boolean(amapJsKey && readSecret('amapJsSecret')),
            googleMapsJsKey,
            hasAmapKey: !!readSecret('amapKey'),
            hasGoogleKey: !!readSecret('googleMapsKey'),
            hasGoogleJsKey: !!googleMapsJsKey,
          };
        },
        onChanged: publishChanged,
        fsOps: testOpts.fsOps,
      });

      // Expose bundled travel planning skill
      ctx.hook('skills.dirs', () => fileURLToPath(new URL('./skills', import.meta.url)));

      // Serve interactive map island page
      ctx.effect(entry.files('/travel-ui/', fileURLToPath(new URL('./web', import.meta.url))));

      // Register console PDL fragment + custom components
      const fragment = JSON.parse(
        readFileSync(new URL('./console/pdl.json', import.meta.url), 'utf8'),
      ) as ConsoleFragment;
      fragment.components = {
        module: readFileSync(new URL('./console/view.mjs', import.meta.url), 'utf8'),
        js: [readFileSync(new URL('./console/components.js', import.meta.url), 'utf8')],
        css: [readFileSync(new URL('./console/components.css', import.meta.url), 'utf8')],
      };

      let consoleSvc: Services['console'] | undefined;
      let unregisterConsole: Disposer | undefined;
      const registerConsole = () => {
        const registry = ctx.runtime.has('console') ? ctx.get('console') : undefined;
        if (registry === consoleSvc) return;
        unregisterConsole?.();
        consoleSvc = registry;
        unregisterConsole = registry?.register(ctx.name, fragment);
      };
      ctx.on('console.ready', registerConsole);
      ctx.on('plugin.changed', registerConsole);
      registerConsole();
      ctx.effect(() => unregisterConsole?.());

      // Hardened Amap JS API 2.0 security proxy:
      // - enforces same-origin browser request context
      // - restricts to explicit Amap JS SDK endpoint allowlist
      // - validates key/callback, strips caller jscode, injects server-side jscode
      // - disables upstream redirects and rejects active HTML/SVG response MIME types
      const AMAP_PROXY_ALLOWLIST = new Set([
        'v3/config/district',
        'v3/geocode/geo',
        'v3/geocode/regeo',
        'v3/place/text',
        'v3/place/around',
        'v3/place/detail',
        'v3/direction/driving',
        'v3/direction/walking',
        'v3/direction/bicycling',
        'v3/direction/transit/integrated',
        'v4/map/styles',
        'v4/direction/bicycling',
        'v5/place/text',
        'v5/place/around',
        'v5/place/detail',
        'v5/direction/driving',
        'v5/direction/walking',
        'v5/direction/bicycling',
        'v5/direction/transit/integrated',
      ]);
      const AMAP_SAFE_MIME = /^(?:application\/json|text\/plain|(?:application|text)\/(?:x-)?javascript)(?:\s*;|$)/i;
      const proxyTimeoutMs = testOpts.proxyTimeoutMs ?? 10_000;
      const proxyMaxBytes = testOpts.proxyMaxBytes ?? 2 * 1024 * 1024;

      const amapProxyHandler = async (req: {
        params: Record<string, string>;
        query: URLSearchParams;
        raw?: import('node:http').IncomingMessage;
        res: import('node:http').ServerResponse;
      }) => {
        const secret = readSecret('amapJsSecret');
        const configuredJsKey = typeof readConfig('amapJsKey') === 'string' ? String(readConfig('amapJsKey')).trim() : '';
        if (!secret || !configuredJsKey) {
          throw new HttpError(404, '高德安全代理需同时配置 amapJsKey 与 amapJsSecret');
        }

        // Enforce same-origin context for GET proxy requests carrying server-side secret
        const headers = req.raw?.headers;
        const secFetchSite = typeof headers?.['sec-fetch-site'] === 'string' ? headers['sec-fetch-site'] : '';
        const referer = typeof headers?.referer === 'string' ? headers.referer : '';
        const hostHeader = typeof headers?.host === 'string' ? headers.host : '';
        let sameOriginOk = secFetchSite === 'same-origin';
        if (!sameOriginOk && referer && hostHeader) {
          try {
            const refUrl = new URL(referer);
            sameOriginOk = refUrl.host === hostHeader && (refUrl.protocol === 'http:' || refUrl.protocol === 'https:');
          } catch {
            sameOriginOk = false;
          }
        }
        if (!sameOriginOk) {
          throw new HttpError(403, '高德安全代理仅接受来自当前 Hostlet 同源页面的请求');
        }

        const segs = [req.params.p1, req.params.p2, req.params.p3, req.params.p4].filter(Boolean) as string[];
        if (segs.some((s) => s.includes('..') || s.includes('/') || s.includes('\\'))) {
          throw new HttpError(400, '非法代理路径');
        }
        const joined = segs.join('/');
        if (!AMAP_PROXY_ALLOWLIST.has(joined)) {
          throw new HttpError(403, `路径不在高德 JS API 代理白名单内: ${joined}`);
        }

        const qs = new URLSearchParams(req.query);
        qs.delete('jscode');
        qs.delete('sig');
        const callerKey = qs.get('key')?.trim() ?? '';
        if (callerKey && callerKey !== configuredJsKey) {
          throw new HttpError(403, '代理请求的 key 与当前配置的高德 JS API Key 不一致');
        }
        qs.set('key', configuredJsKey);
        const cb = qs.get('callback');
        if (cb !== null && !/^[A-Za-z0-9_.$]{1,64}$/.test(cb)) {
          throw new HttpError(400, '非法 callback 参数');
        }
        qs.set('jscode', secret);

        // Per Amap JS API v2 proxy docs: v4/map/styles goes to webapi.amap.com; v3/v5/v4 direction go to restapi.amap.com
        const upstreamBase =
          joined === 'v4/map/styles'
            ? (testOpts.amapWebApiBaseUrl ?? 'https://webapi.amap.com').replace(/\/$/, '')
            : (testOpts.amapBaseUrl ?? 'https://restapi.amap.com').replace(/\/$/, '');
        const upstreamUrl = `${upstreamBase}/${joined}?${qs.toString()}`;
        const fetchFn = testOpts.fetchImpl ?? fetch;

        let upstreamRes: Response;
        try {
          upstreamRes = await fetchFn(upstreamUrl, {
            redirect: 'manual',
            signal: AbortSignal.timeout(proxyTimeoutMs),
          });
        } catch (err) {
          if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
            throw new HttpError(504, '高德安全代理上游响应超时');
          }
          throw err;
        }
        if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
          throw new HttpError(502, '高德安全代理拒绝上游重定向响应');
        }
        const rawCt = upstreamRes.headers.get('content-type') || 'application/json; charset=utf-8';
        if (!AMAP_SAFE_MIME.test(rawCt)) {
          throw new HttpError(502, `高德安全代理拒绝不安全的上游响应类型: ${rawCt}`);
        }
        const clHeader = Number(upstreamRes.headers.get('content-length') ?? '');
        if (Number.isFinite(clHeader) && clHeader > proxyMaxBytes) {
          throw new HttpError(502, `高德安全代理上游响应体超过上限 (${proxyMaxBytes} bytes)`);
        }

        // Stream with strict byte ceiling so chunked/unbounded responses cannot exhaust memory
        const chunks: Uint8Array[] = [];
        let totalBytes = 0;
        if (upstreamRes.body) {
          const reader = upstreamRes.body.getReader();
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value) {
                totalBytes += value.byteLength;
                if (totalBytes > proxyMaxBytes) {
                  await reader.cancel();
                  throw new HttpError(502, `高德安全代理上游响应体超过上限 (${proxyMaxBytes} bytes)`);
                }
                chunks.push(value);
              }
            }
          } finally {
            reader.releaseLock();
          }
        }
        const bodyBuf = Buffer.concat(chunks);
        req.res.writeHead(upstreamRes.status, {
          'content-type': rawCt.toLowerCase().includes('javascript') ? 'application/javascript; charset=utf-8' : 'application/json; charset=utf-8',
          'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'; sandbox",
          'cache-control': 'no-store',
        });
        req.res.end(bodyBuf);
        return HANDLED;
      };
      ctx.effect(entry.route('GET', `${API}/amap-proxy/_AMapService/:p1/:p2`, amapProxyHandler));
      ctx.effect(entry.route('GET', `${API}/amap-proxy/_AMapService/:p1/:p2/:p3`, amapProxyHandler));
      ctx.effect(entry.route('GET', `${API}/amap-proxy/_AMapService/:p1/:p2/:p3/:p4`, amapProxyHandler));

      // Console board & file downloads
      ctx.effect(
        entry.route('GET', `${API}/board`, ({ query }) => {
          const topicId = query.get('topicId')?.trim() || '';
          const tripId = query.get('tripId')?.trim() || undefined;
          return service.buildBoardPayload(topicId, tripId);
        }),
      );

      ctx.effect(
        entry.route('GET', `${API}/export.kml`, ({ query, res }) => {
          const topicId = query.get('topicId')?.trim() || '';
          const tripId = query.get('tripId')?.trim() || undefined;
          const bundle = service.requireBundle(topicId, tripId);
          const xml = buildKml(bundle);
          res.writeHead(200, {
            'content-type': 'application/vnd.google-earth.kml+xml; charset=utf-8',
            'content-disposition': `attachment; filename="route-${topicId}.kml"`,
          });
          res.end(xml);
          return HANDLED;
        }),
      );

      ctx.effect(
        entry.route('GET', `${API}/export.gpx`, ({ query, res }) => {
          const topicId = query.get('topicId')?.trim() || '';
          const tripId = query.get('tripId')?.trim() || undefined;
          const bundle = service.requireBundle(topicId, tripId);
          const xml = buildGpx(bundle);
          res.writeHead(200, {
            'content-type': 'application/gpx+xml; charset=utf-8',
            'content-disposition': `attachment; filename="route-${topicId}.gpx"`,
          });
          res.end(xml);
          return HANDLED;
        }),
      );

      // Safe topic-scoped image upload & serving for inline trip notes (PNG / JPEG / WebP / GIF only, max 8 MiB)
      const IMAGE_MIME_MAP: Record<string, { ext: string; check: (b: Buffer) => boolean }> = {
        'image/png': {
          ext: 'png',
          check: (b) => b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47,
        },
        'image/jpeg': {
          ext: 'jpg',
          check: (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
        },
        'image/webp': {
          ext: 'webp',
          check: (b) =>
            b.length >= 12 &&
            b.subarray(0, 4).toString('ascii') === 'RIFF' &&
            b.subarray(8, 12).toString('ascii') === 'WEBP',
        },
        'image/gif': {
          ext: 'gif',
          check: (b) => {
            const sig = b.subarray(0, 6).toString('ascii');
            return b.length >= 6 && (sig === 'GIF87a' || sig === 'GIF89a');
          },
        },
      };
      const EXT_MIME_MAP: Record<string, string> = {
        png: 'image/png',
        jpg: 'image/jpeg',
        webp: 'image/webp',
        gif: 'image/gif',
      };
      const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
      const SAFE_MEDIA_FILE_RE = /^img_[a-z0-9]+_[a-f0-9]+\.(png|jpg|webp|gif)$/;

      ctx.effect(
        entry.route('POST', `${API}/upload-image`, ({ body }) => {
          const payload = (body && typeof body === 'object' ? body : {}) as {
            topicId?: string;
            mimeType?: string;
            dataBase64?: string;
            filename?: string;
          };
          const topicId = (payload.topicId || '').trim();
          if (!topicId) throw new HttpError(400, '缺少 topicId');
          const topic = topics.get(topicId);
          if (!topic || topic.deletedAt !== null) throw new HttpError(404, `主题不存在: ${topicId}`);

          let mime = (payload.mimeType || '').trim().toLowerCase();
          let rawB64 = (payload.dataBase64 || '').trim();
          const dataUrlMatch = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(rawB64);
          if (dataUrlMatch) {
            if (!mime) mime = dataUrlMatch[1]!.toLowerCase();
            rawB64 = dataUrlMatch[2]!;
          }
          if (mime === 'image/jpg') mime = 'image/jpeg';
          const spec = IMAGE_MIME_MAP[mime];
          if (!spec) {
            throw new HttpError(400, '仅支持 PNG / JPEG / WebP / GIF 图片格式');
          }
          if (!rawB64) throw new HttpError(400, '图片内容为空');
          const cleanedB64 = rawB64.replace(/\s+/g, '');
          if (cleanedB64.length > Math.ceil((MAX_UPLOAD_BYTES * 4) / 3) + 16) {
            throw new HttpError(413, '图片大小不能超过 8 MB');
          }
          const buf = Buffer.from(cleanedB64, 'base64');
          if (!buf.length || buf.length > MAX_UPLOAD_BYTES) {
            throw new HttpError(413, '图片大小超出限制（最大 8 MB）');
          }
          if (!spec.check(buf)) {
            throw new HttpError(400, '图片文件头与声明类型不匹配');
          }

          const mediaDir = join(topic.dir, 'attachments', 'travel');
          mkdirSync(mediaDir, { recursive: true });
          const fileName = `img_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}.${spec.ext}`;
          writeFileSync(join(mediaDir, fileName), buf);
          const safeAlt = (payload.filename || '图片')
            .replace(/\.[^.]+$/, '')
            .replace(/[\[\]()\r\n]+/g, ' ')
            .trim()
            .slice(0, 32) || '图片';
          const url = `${API}/media/${encodeURIComponent(topicId)}/${fileName}`;
          return {
            url,
            markdown: `![${safeAlt}](${url})`,
            filename: fileName,
            mimeType: mime,
            size: buf.length,
          };
        }),
      );

      ctx.effect(
        entry.route('GET', `${API}/media/:topicId/:file`, ({ params, res }) => {
          const topicId = (params.topicId || '').trim();
          const file = (params.file || '').trim();
          if (!topicId || !SAFE_MEDIA_FILE_RE.test(file)) {
            throw new HttpError(400, '无效的图片路径');
          }
          const topic = topics.get(topicId);
          if (!topic || topic.deletedAt !== null) throw new HttpError(404, '主题不存在');
          const fullPath = join(topic.dir, 'attachments', 'travel', file);
          if (!existsSync(fullPath)) throw new HttpError(404, '图片不存在');
          const ext = file.slice(file.lastIndexOf('.') + 1);
          const contentType = EXT_MIME_MAP[ext] || 'application/octet-stream';
          const data = readFileSync(fullPath);
          res.writeHead(200, {
            'content-type': contentType,
            'x-content-type-options': 'nosniff',
            'content-security-policy': "default-src 'none'",
            'cache-control': 'private, max-age=86400',
          });
          res.end(data);
          return HANDLED;
        }),
      );

      // Register travel operation group & 13 agent-accessible operations
      ctx.effect(entry.group('travel', '旅行与地图规划：POI 检索、多模态算路、天气海拔、结构化行程真源与手机地图同步'));

      const resolveTopicId = (args: { topicId?: string }, caller: Caller): string => {
        const id = (args.topicId || caller.topicId || '').trim();
        if (!id) throw new HttpError(400, '缺少 topicId');
        const t = topics.get(id);
        if (!t || t.deletedAt !== null) throw new HttpError(404, `主题不存在: ${id}`);
        return id;
      };

      const wrapOpError = (err: unknown): never => {
        if (err instanceof TravelInputError) {
          throw new HttpError(err.status, err.message);
        }
        throw err;
      };

      const op = (decl: Omit<Op, 'name'> & { short: string }) => {
        const { short, run, ...rest } = decl;
        ctx.effect(
          entry.op({
            name: `travel.${short}`,
            ...rest,
            run: (args: any, caller: Caller) => {
              try {
                const out = run(args, caller);
                if (out && typeof (out as PromiseLike<unknown>).then === 'function') {
                  return (out as Promise<unknown>).catch(wrapOpError);
                }
                return out;
              } catch (err) {
                wrapOpError(err);
              }
            },
          }),
        );
      };

      // 1. POI search
      op({
        short: 'search_poi',
        about: '按高德或 Google Maps 检索真实 POI，返回 poiId、坐标系经纬度、地址、营业时间与评分。',
        http: ['POST', `${API}/search-poi`],
        agent: true,
        input: object(
          {
            query: describe(string, '地点关键词，如「华山北站」「故宫」「四姑娘山双桥沟」'),
            city: describe(string, '限定城市名，如「渭南」「东京」'),
            near: describe(geoPointSchema, '周边检索中心点（可选）'),
            radiusMeters: describe(integer, '周边检索半径（米），默认 5000'),
            limit: describe(integer, '返回数量上限（1-20），默认 8'),
            provider: describe(enumeration(['auto', 'amap', 'google']), '指定服务商，默认 auto'),
            autoExpand: describe(boolean, '开启视野优先检索：先在 near/radiusMeters 范围内查，无结果时自动逐步扩大半径并回退城市/全国检索'),
            forceGlobal: describe(boolean, '强制忽略 near 限制，按全国/全局范围检索'),
          },
          ['query'],
        ),
        run: (args: {
          query: string;
          city?: string;
          near?: { lat: number; lng: number; crs: 'gcj02' | 'wgs84' };
          radiusMeters?: number;
          limit?: number;
          provider?: 'auto' | 'amap' | 'google';
          autoExpand?: boolean;
          forceGlobal?: boolean;
        }) => router.searchPoi(args),
      });

      // 1b. Inspect clicked map point (reverse geocode + nearby real POIs for 1-click pinning)
      op({
        short: 'inspect_point',
        about: '根据地图点击坐标做逆地理编码并列出周边真实 POI，支持在地图上直接选点标记。',
        http: ['POST', `${API}/inspect-point`],
        agent: true,
        input: object(
          {
            coord: describe(geoPointSchema, '地图点击坐标'),
            radiusMeters: describe(integer, '周边 POI 检索半径（米，100-3000），默认 500'),
            limit: describe(integer, '周边 POI 返回数量上限（1-12），默认 6'),
            provider: describe(enumeration(['auto', 'amap', 'google']), '指定服务商，默认 auto'),
          },
          ['coord'],
        ),
        run: (args: {
          coord: { lat: number; lng: number; crs: 'gcj02' | 'wgs84' };
          radiusMeters?: number;
          limit?: number;
          provider?: 'auto' | 'amap' | 'google';
        }) => router.inspectPoint(args),
      });

      // 2. Route planning
      op({
        short: 'plan_route',
        about: '计算两地或多途经点的真实里程、耗时、过路费与折线，支持摩旅/自驾/公交高铁/步行/骑行并生成手机一键导航链接。',
        http: ['POST', `${API}/plan-route`],
        agent: true,
        input: object(
          {
            origin: describe(geoPointSchema, '起点坐标'),
            destination: describe(geoPointSchema, '终点坐标'),
            waypoints: describe({ type: 'array', items: geoPointSchema }, '可选途经点列表'),
            mode: describe(enumeration(TRANSPORT_MODES), '交通方式：motorcycle/drive/transit/walk/bike/flight/ferry/cablecar'),
            avoidHighways: describe(boolean, '是否避开高速（摩旅/国道观景常用）'),
            provider: describe(enumeration(['auto', 'amap', 'google']), '指定服务商，默认 auto'),
            originName: describe(string, '起点名称（用于生成手机导航链接）'),
            destinationName: describe(string, '终点名称（用于生成手机导航链接）'),
          },
          ['origin', 'destination', 'mode'],
        ),
        run: (args: {
          origin: { lat: number; lng: number; crs: 'gcj02' | 'wgs84' };
          destination: { lat: number; lng: number; crs: 'gcj02' | 'wgs84' };
          waypoints?: { lat: number; lng: number; crs: 'gcj02' | 'wgs84' }[];
          mode: TransportMode;
          avoidHighways?: boolean;
          provider?: 'auto' | 'amap' | 'google';
          originName?: string;
          destinationName?: string;
        }) => router.planRoute(args),
      });

      // 3. Weather & elevation
      op({
        short: 'weather',
        about: '查询坐标或城市的天气预报与海拔高度（全球 16 天预报 + 海拔走 Open-Meteo，国内可兜底高德天气）。',
        http: ['POST', `${API}/weather`],
        agent: true,
        input: object({
          coord: describe(geoPointSchema, '查询点经纬度（推荐，同时返回海拔）'),
          adcode: describe(string, '国内行政区划码 adcode（可选，用于高德天气兜底）'),
          timezone: describe(string, '显式 IANA 时区，如 Asia/Shanghai'),
          days: describe(integer, '预报天数（1-16），默认 7'),
        }),
        run: (args: {
          coord?: { lat: number; lng: number; crs: 'gcj02' | 'wgs84' };
          adcode?: string;
          timezone?: string;
          days?: number;
        }) => router.getWeather(args),
      });

      // 4. List all trips
      op({
        short: 'trip_list',
        about: '列出 Hostlet 中所有已建行程摘要与所属主题。',
        http: ['GET', `${API}/trips`],
        agent: true,
        input: object({}),
        run: () => ({ trips: service.listTripsSummary() }),
      });

      // 5. Get trip bundle
      op({
        short: 'trip_get',
        about: '读取当前（或指定）主题的完整结构化行程、候选方案列表、统计指标、显式时区汇总、8 维度核对与行前准备清单。',
        http: ['GET', `${API}/trip`],
        agent: true,
        input: object({
          topicId: describe(string, '主题编号，省略时读取当前主题'),
          tripId: describe(string, '可选：指定同一主题下的某套方案编号，省略时读取当前激活方案'),
        }),
        run: (args: { topicId?: string; tripId?: string }, caller: Caller) => {
          const topicId = resolveTopicId(args, caller);
          const plans = service.listTopicPlans(topicId);
          const bundle = service.getBundle(topicId, args.tripId);
          return bundle ? { exists: true, plans, ...bundle } : { exists: false, topicId, plans };
        },
      });

      // 6. Upsert trip metadata (requires explicit origin & timezone; supports multi-plan per topic)
      op({
        short: 'trip_upsert',
        about: '创建或更新当前主题的行程方案元信息；必须显式提供出发点（origin）与 IANA 时区；传 createNew: true 可在同一主题下新增备选方案。',
        http: ['POST', `${API}/trip`],
        topic: 'topicId',
        reach: 'own',
        agent: true,
        input: object(
          {
            topicId: describe(string, '主题编号（成员在当前主题可省略）'),
            tripId: describe(string, '可选：要更新的方案编号；省略时更新当前激活方案'),
            createNew: describe(boolean, '为 true 时在当前主题下新建一套候选方案并设为激活方案'),
            title: describe(string, '方案标题，如「方案 A · 西峰上北峰下」'),
            region: describe(enumeration(REGIONS), '区域：cn 国内 / intl 海外 / mixed 跨境混合'),
            defaultProvider: describe(enumeration(MAP_PROVIDERS), '默认地图服务商（amap / google）'),
            primaryMode: describe(enumeration(TRANSPORT_MODES), '默认出行方式（单段可单独覆盖）'),
            homeTimezone: describe(string, '主 IANA 时区，默认随 origin.timezone'),
            origin: describe(anchorPlaceSchema, '必填：显式出发点（首程大交通起算点）'),
            returnPoint: describe({ anyOf: [anchorPlaceSchema, { type: 'null' }] }, '可选：异地返程点，传 null 清除并恢复同出发点'),
            startDate: describe(nullableString, '出发日期 YYYY-MM-DD'),
            endDate: describe(nullableString, '返程日期 YYYY-MM-DD'),
            currency: describe(string, '币种，默认 CNY'),
            budgetTotal: describe(nullableNumber, '预算上限'),
            gearAndSafetyNotes: describe(nullableString, '行程级装备、法规与应急总注'),
            baseVersion: describe(integer, '乐观锁版本号（可选）'),
          },
          ['title', 'origin'],
        ),
        run: (args: any, caller: Caller) => {
          const topicId = resolveTopicId(args, caller);
          return service.upsertTrip({ ...args, topicId });
        },
      });

      // 6a. Activate a specific plan within the topic
      op({
        short: 'trip_activate',
        about: '切换当前主题的激活方案（同一主题有多套候选方案时使用）。',
        http: ['POST', `${API}/trip-activate`],
        topic: 'topicId',
        reach: 'own',
        agent: true,
        input: object(
          {
            topicId: describe(string, '主题编号（成员在当前主题可省略）'),
            tripId: describe(string, '要切换为激活状态的方案编号'),
          },
          ['tripId'],
        ),
        run: (args: { topicId?: string; tripId: string }, caller: Caller) => {
          const topicId = resolveTopicId(args, caller);
          return service.activateTrip(topicId, args.tripId);
        },
      });

      // 6b. Delete a specific trip plan bound to a topic (cascades days, stops, legs, prep items; idempotent by explicit tripId)
      op({
        short: 'trip_delete',
        about: '删除指定方案的结构化行程数据（必须显式传 tripId 以保证重试幂等、不误删同主题其他方案；级联清理日程、点位、路段与行前清单，不删除主题聊天与已导出的 artifacts/ 文件）。',
        http: ['POST', `${API}/trip-delete`],
        topic: 'topicId',
        reach: 'own',
        agent: true,
        input: object(
          {
            topicId: describe(string, '主题编号（成员在当前主题可省略）'),
            tripId: describe(string, '必填：要删除的方案编号，确保同一删除请求可安全重试'),
          },
          ['tripId'],
        ),
        run: (args: { topicId?: string; tripId: string }, caller: Caller) => {
          const topicId = resolveTopicId(args, caller);
          const tripId = typeof args.tripId === 'string' ? args.tripId.trim() : '';
          if (!tripId) throw new HttpError(400, '删除方案必须显式指定 tripId');
          return service.deleteTrip(topicId, tripId);
        },
      });

      // 7. Upsert day
      op({
        short: 'day_upsert',
        about: '新增或更新某天的基础信息（日期、显式 IANA 时区、途经多城、体能负荷、天气快照与环境安全提示）。',
        http: ['POST', `${API}/day`],
        topic: 'topicId',
        reach: 'own',
        agent: true,
        input: object(
          {
            topicId: string,
            tripId: string,
            dayIndex: describe(integer, '第几天（从 1 开始）'),
            title: describe(string, '当日标题'),
            date: nullableString,
            timezone: describe(string, '当日显式 IANA 时区'),
            cities: describe(strings, '当日途经城市列表（支持跨省多城）'),
            physicalLoad: describe({ anyOf: [enumeration(PHYSICAL_LOADS), { type: 'null' }] }, '体能负荷：light / moderate / heavy'),
            weather: { anyOf: [weatherSchema, { type: 'null' }] },
            environmentNotes: describe(nullableString, '路况、海拔、爬升、拥堵与停车环境说明'),
            safetyNotes: describe(nullableString, '禁限摩、夜路、补给间隔、失温防风与绕行预案'),
          },
          ['dayIndex', 'title'],
        ),
        run: (args: any, caller: Caller) => {
          const topicId = resolveTopicId(args, caller);
          return service.upsertDay(topicId, args);
        },
      });

      // 8. Upsert stop
      op({
        short: 'stop_upsert',
        about: '增量新增或修改行程点位（出发/返程/景点/吃/住/补给/枢纽/途经点），可选自动重算当日相邻路段。',
        http: ['POST', `${API}/stop`],
        topic: 'topicId',
        reach: 'own',
        agent: true,
        input: object(
          {
            topicId: string,
            tripId: string,
            id: describe(string, '已有 stopId；省略则新增'),
            dayIndex: describe(integer, '所属第几天（可选，正整数为行程日，0/负数为行前筹备日；若传 date 将按日期自动匹配或创建）'),
            date: describe(nullableString, '可选：归属具体日期 YYYY-MM-DD（支持行前筹备等不连续日期，自动匹配或创建对应日程行）'),
            orderIndex: describe(integer, '当日顺序（从 0 开始，省略追加到末尾）'),
            kind: describe(enumeration(STOP_KINDS), '点位或活动分类'),
            name: describe(string, '点位或活动名称'),
            shortLabel: describe(nullableString, '可选：日程窄色块短标签（如 住宿、爬山、参观、饮食、乘车，最多 24 字）'),
            city: nullableString,
            timezone: describe(string, '显式 IANA 时区，默认继承当日时区'),
            timeSlot: { anyOf: [enumeration(TIME_SLOTS), { type: 'null' }] },
            startTime: describe(nullableString, '当地时间 HH:mm'),
            endTime: describe(nullableString, '当地时间 HH:mm'),
            stayMinutes: nullableInteger,
            coord: { anyOf: [geoPointSchema, { type: 'null' }] },
            elevationM: nullableNumber,
            poi: { anyOf: [poiSchema, { type: 'null' }] },
            references: {
              anyOf: [
                {
                  type: 'array',
                  items: object({ title: string, url: string }, ['url']),
                },
                { type: 'null' },
              ],
            },
            costEstimate: nullableNumber,
            bookingNote: describe(nullableString, '预约、门票、排队或摩托车停车备注'),
            riskNote: describe(nullableString, '单点安全/天气敏感/体能风险提示'),
            notes: nullableString,
            alternatives: { type: 'array', items: alternativeSchema },
            status: enumeration(STOP_STATUSES),
            recomputeAdjacent: describe(boolean, '保存后是否自动重算当日非手工路段'),
          },
          ['kind', 'name'],
        ),
        run: (args: any, caller: Caller) => {
          const topicId = resolveTopicId(args, caller);
          return service.upsertStop(topicId, args as any);
        },
      });

      // 9. Remove stop
      op({
        short: 'stop_remove',
        about: '删除指定点位，并可选重算当日剩余点位的衔接路段。',
        http: ['POST', `${API}/stop-remove`],
        topic: 'topicId',
        reach: 'own',
        agent: true,
        input: object(
          {
            topicId: string,
            tripId: string,
            stopId: describe(string, '要删除的点位编号'),
            recomputeAdjacent: boolean,
          },
          ['stopId'],
        ),
        run: (args: { topicId?: string; tripId?: string; stopId: string; recomputeAdjacent?: boolean }, caller: Caller) => {
          const topicId = resolveTopicId(args, caller);
          return service.removeStop(topicId, args.stopId, !!args.recomputeAdjacent, args.tripId);
        },
      });

      // 10. Reorder stops
      op({
        short: 'stop_reorder',
        about: '批量调整点位所属天数与先后顺序，支持自动重算受影响天数的路段。',
        http: ['POST', `${API}/stop-reorder`],
        topic: 'topicId',
        reach: 'own',
        agent: true,
        input: object(
          {
            topicId: string,
            tripId: string,
            items: {
              type: 'array',
              items: object({ stopId: string, dayIndex: integer, orderIndex: integer }, ['stopId', 'dayIndex', 'orderIndex']),
            },
            recompute: boolean,
          },
          ['items'],
        ),
        run: (args: { topicId?: string; tripId?: string; items: { stopId: string; dayIndex: number; orderIndex: number }[]; recompute?: boolean }, caller: Caller) => {
          const topicId = resolveTopicId(args, caller);
          return service.reorderStops(topicId, args.items, !!args.recompute, args.tripId);
        },
      });

      // 11. Upsert leg (manual transit/flight/cablecar or custom leg override)
      op({
        short: 'leg_upsert',
        about: '录入或覆盖两站间的交通段（高铁/航班/索道/摆渡车或自定义策略），支持跨时区出发/到达当地时间与换乘缓冲。',
        http: ['POST', `${API}/leg`],
        topic: 'topicId',
        reach: 'own',
        agent: true,
        input: object(
          {
            topicId: string,
            tripId: string,
            id: string,
            dayIndex: integer,
            fromStopId: string,
            toStopId: string,
            mode: enumeration(TRANSPORT_MODES),
            provider: enumeration(MAP_PROVIDERS),
            avoidHighways: boolean,
            departureLocalTime: describe(nullableString, '出发当地时间，如 2027-01-01T07:20'),
            departureTimezone: describe(nullableString, '出发地 IANA 时区'),
            arrivalLocalTime: describe(nullableString, '到达当地时间，如 2027-01-01T14:05'),
            arrivalTimezone: describe(nullableString, '到达地 IANA 时区（跨时区时可与出发时区不同）'),
            distanceMeters: nullableNumber,
            durationSeconds: nullableNumber,
            tollYuan: nullableNumber,
            transferBufferMinutes: describe(nullableInteger, '换乘/检票/索道末班衔接缓冲（分钟）'),
            transitDetails: { anyOf: [transitDetailsSchema, { type: 'null' }] },
            routeSummary: nullableString,
            polyline: nullableString,
            polylineCrs: { anyOf: [enumeration(['gcj02', 'wgs84']), { type: 'null' }] },
            warnings: strings,
            navUrl: nullableString,
            manualOverride: describe(boolean, '为 true 时在自动重算中保留本段不被覆盖，默认 true'),
          },
          ['dayIndex', 'fromStopId', 'toStopId', 'mode'],
        ),
        run: (args: any, caller: Caller) => {
          const topicId = resolveTopicId(args, caller);
          return service.upsertLeg(topicId, args);
        },
      });

      // 12. Recompute routes & weather
      op({
        short: 'recompute_routes',
        about: '批量调用地图 API 重算指定天或整趟行程的非手工锁定路段，并可选同步刷新天气与海拔。',
        http: ['POST', `${API}/recompute`],
        topic: 'topicId',
        reach: 'own',
        agent: true,
        input: object({
          topicId: string,
          tripId: string,
          dayIndex: describe(integer, '仅重算指定天；省略则重算全部天'),
          refreshWeather: describe(boolean, '是否同时刷新每日天气与海拔，默认 true'),
          forceOverwriteManual: describe(boolean, '是否强制覆盖手工录入段，默认 false'),
        }),
        run: (args: { topicId?: string; tripId?: string; dayIndex?: number; refreshWeather?: boolean; forceOverwriteManual?: boolean }, caller: Caller) => {
          const topicId = resolveTopicId(args, caller);
          return service.recomputeRoutes(topicId, {
            tripId: args.tripId,
            dayIndex: args.dayIndex,
            refreshWeather: args.refreshWeather ?? true,
            forceOverwriteManual: !!args.forceOverwriteManual,
          });
        },
      });

      // 13. Sync phone maps & topic deliverable files
      op({
        short: 'sync_phone',
        about: '生成并刷新高德个人专属地图链接与 SVG 二维码、Google Maps 按天导航链接，并按方案隔离落盘至主题 artifacts/plans/<tripId>/（route.kml、route.gpx、itinerary.md 与二维码），互不覆盖同主题其他方案或历史交付件。',
        http: ['POST', `${API}/sync-phone`],
        topic: 'topicId',
        reach: 'own',
        agent: true,
        input: object({
          topicId: string,
          tripId: string,
        }),
        run: (args: { topicId?: string; tripId?: string }, caller: Caller) => {
          const topicId = resolveTopicId(args, caller);
          return service.syncPhoneAndExports(topicId, args.tripId);
        },
      });

      // 14. Upsert prep checklist todo item (human & agent shared)
      op({
        short: 'prep_upsert',
        about: '新增、编辑或勾选行前准备清单事项（如证件、手机、充电宝、装备、预订核对），人与成员共享同一真源。',
        http: ['POST', `${API}/prep`],
        topic: 'topicId',
        reach: 'own',
        agent: true,
        input: object({
          topicId: string,
          tripId: string,
          id: describe(string, '已有事项编号；省略则新增'),
          category: describe(enumeration(PREP_CATEGORIES), '分类：docs/electronics/gear/health/booking/general'),
          text: describe(string, '准备事项内容，如「身份证与高铁购票确认」「充电宝（20000mAh）」'),
          done: describe(boolean, '是否已完成/已打包'),
          note: describe(nullableString, '补充备注'),
          orderIndex: integer,
        }),
        run: (args: any, caller: Caller) => {
          const topicId = resolveTopicId(args, caller);
          return service.upsertPrepItem(topicId, args);
        },
      });

      // 15. Delete prep checklist todo item
      op({
        short: 'prep_delete',
        about: '删除一条行前准备清单事项。',
        http: ['POST', `${API}/prep-delete`],
        topic: 'topicId',
        reach: 'own',
        agent: true,
        input: object(
          {
            topicId: string,
            tripId: string,
            id: describe(string, '要删除的准备事项编号'),
          },
          ['id'],
        ),
        run: (args: { topicId?: string; tripId?: string; id: string }, caller: Caller) => {
          const topicId = resolveTopicId(args, caller);
          return service.deletePrepItem(topicId, args.id, args.tripId);
        },
      });

      const draftWaypointSchema: Schema = object(
        {
          name: describe(string, '途经点名称'),
          coord: describe(geoPointSchema, '经纬度与坐标系'),
          markerId: describe(string, '可选：关联的候选预标记编号'),
          city: string,
          address: string,
          kind: enumeration(STOP_KINDS),
        },
        ['name', 'coord'],
      );

      // 16. Upsert candidate pre-marker on map (does not pollute formal schedule or exports)
      op({
        short: 'draft_marker_upsert',
        about: '在地图上新增或更新候选预标记点位（虚线/浅色样式，不进入正式日程、里程与手机导出，供讨论拍板后再决定纳入或移除）。',
        http: ['POST', `${API}/draft-marker`],
        topic: 'topicId',
        reach: 'own',
        agent: true,
        input: object(
          {
            topicId: string,
            tripId: string,
            id: describe(string, '已有预标记编号；省略则新增'),
            groupName: describe(nullableString, '可选分组标签，如「西线备选」「午餐候选」'),
            name: describe(string, '候选点位名称'),
            kind: describe(enumeration(STOP_KINDS), '点位分类，默认 sight'),
            city: nullableString,
            timezone: describe(nullableString, '可选 IANA 时区，省略在转正时沿用行程主时区'),
            coord: describe(geoPointSchema, '必填：地图标点坐标'),
            poi: { anyOf: [poiSchema, { type: 'null' }] },
            references: {
              anyOf: [
                {
                  type: 'array',
                  items: object({ title: string, url: string }, ['url']),
                },
                { type: 'null' },
              ],
            },
            suggestedDay: describe(nullableInteger, '可选建议归属第几天（从 1 开始）'),
            note: describe(nullableString, '推荐理由、取舍说明或讨论备注'),
            color: describe(nullableString, '可选 6 位十六进制颜色，如 #8b5cf6'),
            orderIndex: integer,
          },
          ['name', 'coord'],
        ),
        run: (args: any, caller: Caller) => {
          const topicId = resolveTopicId(args, caller);
          return service.upsertDraftMarker(topicId, args);
        },
      });

      // 17. Remove candidate pre-marker
      op({
        short: 'draft_marker_remove',
        about: '删除一条地图候选预标记点位。',
        http: ['POST', `${API}/draft-marker-remove`],
        topic: 'topicId',
        reach: 'own',
        agent: true,
        input: object(
          {
            topicId: string,
            tripId: string,
            markerId: describe(string, '要删除的预标记编号'),
          },
          ['markerId'],
        ),
        run: (args: { topicId?: string; tripId?: string; markerId: string }, caller: Caller) => {
          const topicId = resolveTopicId(args, caller);
          return service.removeDraftMarker(topicId, args.markerId, args.tripId);
        },
      });

      // 18. Promote candidate pre-marker into formal stop
      op({
        short: 'draft_marker_promote',
        about: '将地图候选预标记一键纳入正式行程点位（可选指定第几天或具体日期并重算相邻路段），成功后自动移除原预标记。',
        http: ['POST', `${API}/draft-marker-promote`],
        topic: 'topicId',
        reach: 'own',
        agent: true,
        input: object(
          {
            topicId: string,
            tripId: string,
            markerId: describe(string, '要纳入正式行程的预标记编号'),
            dayIndex: describe(integer, '目标第几天（省略时采用 suggestedDay 或 Day 1）'),
            date: describe(nullableString, '可选：目标具体日期 YYYY-MM-DD'),
            orderIndex: integer,
            kind: enumeration(STOP_KINDS),
            name: string,
            startTime: nullableString,
            endTime: nullableString,
            notes: nullableString,
            recomputeAdjacent: describe(boolean, '纳入后是否自动重算当日相邻路段，默认 true'),
          },
          ['markerId'],
        ),
        run: (args: any, caller: Caller) => {
          const topicId = resolveTopicId(args, caller);
          return service.promoteDraftMarker(topicId, args);
        },
      });

      // 19. Upsert candidate temporary route on map
      op({
        short: 'draft_route_upsert',
        about: '在地图上绘制一条候选临时路线（虚线样式，支持传 waypoints 或已有 markerIds，默认自动调用地图算路，不污染正式路线与导出）。',
        http: ['POST', `${API}/draft-route`],
        topic: 'topicId',
        reach: 'own',
        agent: true,
        input: object(
          {
            topicId: string,
            tripId: string,
            id: describe(string, '已有候选路线编号；省略则新增'),
            name: describe(string, '候选路线名称，如「备选：绕行西岳庙国道线」'),
            mode: describe(enumeration(TRANSPORT_MODES), '交通方式，默认沿用行程主方式'),
            avoidHighways: boolean,
            waypoints: describe({ type: 'array', items: draftWaypointSchema }, '有序途经点列表（至少 2 点，与 markerIds 二选一）'),
            markerIds: describe(strings, '已有候选预标记编号列表（至少 2 个，自动解析坐标）'),
            autoRoute: describe(boolean, '是否自动调地图 API 算真实路网折线，默认 true（离线自动回退直线）'),
            distanceMeters: nullableNumber,
            durationSeconds: nullableNumber,
            routeSummary: nullableString,
            polyline: nullableString,
            polylineCrs: { anyOf: [enumeration(['gcj02', 'wgs84']), { type: 'null' }] },
            suggestedDay: describe(nullableInteger, '可选建议归属第几天'),
            color: describe(nullableString, '可选 6 位十六进制颜色，如 #8b5cf6'),
            note: nullableString,
          },
          ['name'],
        ),
        run: (args: any, caller: Caller) => {
          const topicId = resolveTopicId(args, caller);
          return service.upsertDraftRoute(topicId, args);
        },
      });

      // 20. Remove candidate temporary route
      op({
        short: 'draft_route_remove',
        about: '删除一条地图候选临时路线。',
        http: ['POST', `${API}/draft-route-remove`],
        topic: 'topicId',
        reach: 'own',
        agent: true,
        input: object(
          {
            topicId: string,
            tripId: string,
            routeId: describe(string, '要删除的候选路线编号'),
          },
          ['routeId'],
        ),
        run: (args: { topicId?: string; tripId?: string; routeId: string }, caller: Caller) => {
          const topicId = resolveTopicId(args, caller);
          return service.removeDraftRoute(topicId, args.routeId, args.tripId);
        },
      });

      // 21. Promote candidate route into formal itinerary stops & legs
      op({
        short: 'draft_route_promote',
        about: '将地图候选路线一键纳入正式行程（自动跳过当日已有重合点位、追加新点位并可选重算路线），随后清理该候选路线及关联预标记。',
        http: ['POST', `${API}/draft-route-promote`],
        topic: 'topicId',
        reach: 'own',
        agent: true,
        input: object(
          {
            topicId: string,
            tripId: string,
            routeId: describe(string, '要纳入正式行程的候选路线编号'),
            dayIndex: describe(integer, '目标第几天（省略采用 suggestedDay 或 Day 1）'),
            date: describe(nullableString, '可选：目标具体日期 YYYY-MM-DD'),
            recomputeAdjacent: describe(boolean, '纳入后是否自动重算受影响天数的路段，默认 true'),
            removeLinkedMarkers: describe(boolean, '纳入后是否一并清除关联的候选预标记，默认 true'),
          },
          ['routeId'],
        ),
        run: (args: any, caller: Caller) => {
          const topicId = resolveTopicId(args, caller);
          return service.promoteDraftRoute(topicId, args);
        },
      });

      // 22. Clear all candidate pre-markers & routes for a trip
      op({
        short: 'draft_clear',
        about: '一键清空当前方案下所有地图候选预标记点位与临时路线。',
        http: ['POST', `${API}/draft-clear`],
        topic: 'topicId',
        reach: 'own',
        agent: true,
        input: object({
          topicId: string,
          tripId: string,
        }),
        run: (args: { topicId?: string; tripId?: string }, caller: Caller) => {
          const topicId = resolveTopicId(args, caller);
          return service.clearDrafts(topicId, args.tripId);
        },
      });

      // Ensure unused enum imports stay type-checked
      void (null as unknown as PhysicalLoad | PrepCategory | StopKind | StopStatus | TimeSlot | TripRegion | MapProviderId);
    },
  };
}
