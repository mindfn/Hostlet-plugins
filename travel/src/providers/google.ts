import { convertPoint, haversineMeters, type GeoPoint } from '../geo.ts';
import {
  inferStopKindFromCategory,
  type InspectPointResult,
  type PoiCandidate,
  type RoutePlanResult,
  type TransportMode,
} from '../model.ts';
import type { FetchLike } from './amap.ts';

export interface GoogleMapsClientOptions {
  getKey: () => string | undefined;
  fetchImpl?: FetchLike;
  placesBaseUrl?: string;
  routesBaseUrl?: string;
}

/** Official Google Maps URLs mobile browser waypoint limit is 3 (9 on desktop). */
export const MAX_GOOGLE_MOBILE_WAYPOINTS = 3;

export function buildGoogleMapsNavUrl(params: {
  origin?: GeoPoint;
  destination: GeoPoint;
  waypoints?: GeoPoint[];
  mode?: TransportMode;
  avoidHighways?: boolean;
}): string {
  const q = new URLSearchParams({ api: '1' });
  if (params.origin) {
    const o = convertPoint(params.origin, 'wgs84');
    q.set('origin', `${o.lat},${o.lng}`);
  }
  const d = convertPoint(params.destination, 'wgs84');
  q.set('destination', `${d.lat},${d.lng}`);
  const wps = (params.waypoints ?? []).slice(0, MAX_GOOGLE_MOBILE_WAYPOINTS).map((w) => {
    const p = convertPoint(w, 'wgs84');
    return `${p.lat},${p.lng}`;
  });
  if (wps.length > 0) q.set('waypoints', wps.join('|'));
  const modeMap: Record<TransportMode, string> = {
    motorcycle: 'two-wheeler',
    drive: 'driving',
    transit: 'transit',
    walk: 'walking',
    bike: 'bicycling',
    flight: 'transit',
    ferry: 'transit',
    cablecar: 'walking',
    other: 'driving',
  };
  const travelmode = modeMap[params.mode ?? 'drive'];
  q.set('travelmode', travelmode);
  if (params.avoidHighways && (travelmode === 'driving' || travelmode === 'two-wheeler')) {
    q.set('avoid', 'highways');
  }
  return `https://www.google.com/maps/dir/?${q.toString()}`;
}

export class GoogleMapsClient {
  private readonly getKey: () => string | undefined;
  private readonly fetchImpl: FetchLike;
  private readonly placesBaseUrl: string;
  private readonly routesBaseUrl: string;

  constructor(opts: GoogleMapsClientOptions) {
    this.getKey = opts.getKey;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.placesBaseUrl = (opts.placesBaseUrl ?? 'https://places.googleapis.com/v1').replace(/\/$/, '');
    this.routesBaseUrl = (opts.routesBaseUrl ?? 'https://routes.googleapis.com').replace(/\/$/, '');
  }

  hasKey(): boolean {
    return !!this.getKey()?.trim();
  }

  async searchPoi(input: {
    query: string;
    city?: string;
    near?: GeoPoint;
    radiusMeters?: number;
    limit?: number;
  }): Promise<PoiCandidate[]> {
    const key = this.getKey()?.trim();
    if (!key) throw new Error('未配置 Google Maps API Key（googleMapsKey）');

    const textQuery = input.city && !input.query.includes(input.city) ? `${input.query} ${input.city}` : input.query;
    const body: Record<string, unknown> = {
      textQuery,
      maxResultCount: Math.min(20, Math.max(1, input.limit ?? 8)),
      languageCode: 'zh-CN',
    };
    if (input.near) {
      const w = convertPoint(input.near, 'wgs84');
      body.locationBias = {
        circle: {
          center: { latitude: w.lat, longitude: w.lng },
          radius: Math.min(50000, Math.max(200, input.radiusMeters ?? 5000)),
        },
      };
    }

    const fieldMask = [
      'places.id',
      'places.displayName',
      'places.formattedAddress',
      'places.location',
      'places.rating',
      'places.googleMapsUri',
      'places.primaryTypeDisplayName',
      'places.regularOpeningHours.weekdayDescriptions',
    ].join(',');

    const res = await this.fetchImpl(`${this.placesBaseUrl}/places:searchText`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': key,
        'X-Goog-FieldMask': fieldMask,
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Google Places API HTTP ${res.status}: ${errText.slice(0, 160)}`);
    }
    const data = (await res.json()) as {
      places?: {
        id?: string;
        displayName?: { text?: string };
        formattedAddress?: string;
        location?: { latitude?: number; longitude?: number };
        rating?: number;
        googleMapsUri?: string;
        primaryTypeDisplayName?: { text?: string };
        regularOpeningHours?: { weekdayDescriptions?: string[] };
      }[];
    };

    const out: PoiCandidate[] = [];
    for (const p of data.places ?? []) {
      const lat = p.location?.latitude;
      const lng = p.location?.longitude;
      const name = p.displayName?.text;
      if (!p.id || !name || typeof lat !== 'number' || typeof lng !== 'number') continue;
      const coord: GeoPoint = { lat, lng, crs: 'wgs84' };
      const category = p.primaryTypeDisplayName?.text;
      out.push({
        provider: 'google',
        poiId: p.id,
        name,
        city: input.city,
        address: p.formattedAddress,
        coord,
        category,
        suggestedKind: inferStopKindFromCategory(category, name),
        distanceMeters: input.near ? Math.round(haversineMeters(input.near, coord)) : undefined,
        openingHours: p.regularOpeningHours?.weekdayDescriptions?.slice(0, 2).join('; '),
        rating: typeof p.rating === 'number' ? p.rating : undefined,
        url: p.googleMapsUri,
      });
    }
    return out;
  }

  async inspectPoint(
    coord: GeoPoint,
    opts?: { radiusMeters?: number; limit?: number },
  ): Promise<InspectPointResult> {
    const key = this.getKey()?.trim();
    if (!key) throw new Error('未配置 Google Maps API Key（googleMapsKey）');
    const w = convertPoint(coord, 'wgs84');
    const g = convertPoint(coord, 'gcj02');
    const radius = Math.min(3000, Math.max(100, Math.round(opts?.radiusMeters ?? 500)));
    const maxResultCount = Math.min(10, Math.max(1, opts?.limit ?? 6));
    const fieldMask = [
      'places.id',
      'places.displayName',
      'places.formattedAddress',
      'places.location',
      'places.rating',
      'places.googleMapsUri',
      'places.primaryType',
      'places.primaryTypeDisplayName',
    ].join(',');
    const res = await this.fetchImpl(`${this.placesBaseUrl}/places:searchNearby`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': key,
        'X-Goog-FieldMask': fieldMask,
      },
      body: JSON.stringify({
        maxResultCount,
        languageCode: 'zh-CN',
        rankPreference: 'DISTANCE',
        locationRestriction: {
          circle: {
            center: { latitude: w.lat, longitude: w.lng },
            radius,
          },
        },
      }),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Google Places Nearby HTTP ${res.status}: ${errText.slice(0, 160)}`);
    }
    const data = (await res.json()) as {
      places?: {
        id?: string;
        displayName?: { text?: string };
        formattedAddress?: string;
        location?: { latitude?: number; longitude?: number };
        rating?: number;
        googleMapsUri?: string;
        primaryType?: string;
        primaryTypeDisplayName?: { text?: string };
      }[];
    };
    const nearbyPois: PoiCandidate[] = [];
    for (const p of data.places ?? []) {
      const lat = p.location?.latitude;
      const lng = p.location?.longitude;
      const name = p.displayName?.text;
      if (!p.id || !name || typeof lat !== 'number' || typeof lng !== 'number') continue;
      const pCoord: GeoPoint = { lat, lng, crs: 'wgs84' };
      const category = p.primaryTypeDisplayName?.text || p.primaryType;
      nearbyPois.push({
        provider: 'google',
        poiId: p.id,
        name,
        address: p.formattedAddress,
        coord: pCoord,
        category,
        suggestedKind: inferStopKindFromCategory(`${p.primaryType ?? ''} ${category ?? ''}`, name),
        distanceMeters: Math.round(haversineMeters(w, pCoord)),
        rating: typeof p.rating === 'number' ? p.rating : undefined,
        url: p.googleMapsUri,
      });
    }
    nearbyPois.sort((a, b) => (a.distanceMeters ?? 999999) - (b.distanceMeters ?? 999999));
    const nearest = nearbyPois[0];
    return {
      provider: 'google',
      coord: w,
      wgs84: { lat: w.lat, lng: w.lng },
      gcj02: { lat: g.lat, lng: g.lng },
      name: nearest?.name || `${w.lat.toFixed(4)}, ${w.lng.toFixed(4)}`,
      address: nearest?.address,
      suggestedKind: nearest?.suggestedKind ?? 'sight',
      nearbyPois,
    };
  }

  async planRoute(input: {
    origin: GeoPoint;
    destination: GeoPoint;
    waypoints?: GeoPoint[];
    mode: TransportMode;
    avoidHighways?: boolean;
  }): Promise<RoutePlanResult> {
    const key = this.getKey()?.trim();
    if (!key) throw new Error('未配置 Google Maps API Key（googleMapsKey）');

    const o = convertPoint(input.origin, 'wgs84');
    const d = convertPoint(input.destination, 'wgs84');
    const travelModeMap: Record<TransportMode, string> = {
      motorcycle: 'TWO_WHEELER',
      drive: 'DRIVE',
      transit: 'TRANSIT',
      walk: 'WALK',
      bike: 'BICYCLE',
      flight: 'TRANSIT',
      ferry: 'TRANSIT',
      cablecar: 'WALK',
      other: 'DRIVE',
    };
    const travelMode = travelModeMap[input.mode];
    const body: Record<string, unknown> = {
      origin: { location: { latLng: { latitude: o.lat, longitude: o.lng } } },
      destination: { location: { latLng: { latitude: d.lat, longitude: d.lng } } },
      travelMode,
      languageCode: 'zh-CN',
      units: 'METRIC',
    };
    if (input.waypoints?.length && travelMode !== 'TRANSIT') {
      body.intermediates = input.waypoints.slice(0, 20).map((wp) => {
        const w = convertPoint(wp, 'wgs84');
        return { location: { latLng: { latitude: w.lat, longitude: w.lng } } };
      });
    }
    if ((travelMode === 'DRIVE' || travelMode === 'TWO_WHEELER') && input.avoidHighways) {
      body.routeModifiers = { avoidHighways: true };
    }

    const res = await this.fetchImpl(`${this.routesBaseUrl}/directions/v2:computeRoutes`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': key,
        'X-Goog-FieldMask': 'routes.distanceMeters,routes.duration,routes.description,routes.polyline.encodedPolyline,routes.warnings',
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Google Routes API HTTP ${res.status}: ${errText.slice(0, 160)}`);
    }
    const data = (await res.json()) as {
      routes?: {
        distanceMeters?: number;
        duration?: string;
        description?: string;
        polyline?: { encodedPolyline?: string };
        warnings?: string[];
      }[];
    };
    const route = data.routes?.[0];
    if (!route) throw new Error('Google Routes API 未返回可用路线');
    const durationSec = parseGoogleDuration(route.duration);
    return {
      provider: 'google',
      mode: input.mode,
      distanceMeters: route.distanceMeters ?? 0,
      durationSeconds: durationSec,
      routeSummary: route.description || `Google ${travelMode} 路线`,
      polyline: route.polyline?.encodedPolyline,
      polylineCrs: 'wgs84',
      navUrl: buildGoogleMapsNavUrl({
        origin: o,
        destination: d,
        waypoints: input.waypoints,
        mode: input.mode,
        avoidHighways: input.avoidHighways,
      }),
      warnings: route.warnings ?? [],
    };
  }
}

function parseGoogleDuration(raw?: string): number {
  if (!raw) return 0;
  const m = raw.match(/^(\d+(?:\.\d+)?)s$/);
  return m ? Math.round(Number(m[1])) : 0;
}
