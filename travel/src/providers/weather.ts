import { convertPoint, type GeoPoint } from '../geo.ts';
import type { WeatherForecastDay, WeatherQueryResult } from '../model.ts';
import type { FetchLike } from './amap.ts';

const WMO_ZH: Record<number, string> = {
  0: '晴',
  1: '大部晴朗',
  2: '局部多云',
  3: '阴',
  45: '雾',
  48: '冻雾',
  51: '小毛毛雨',
  53: '毛毛雨',
  55: '大毛毛雨',
  61: '小雨',
  63: '中雨',
  65: '大雨',
  66: '小冻雨',
  67: '冻雨',
  71: '小雪',
  73: '中雪',
  75: '大雪',
  77: '霰',
  80: '阵雨',
  81: '中阵雨',
  82: '强阵雨',
  85: '阵雪',
  86: '大阵雪',
  95: '雷阵雨',
  96: '雷阵雨伴小冰雹',
  99: '雷阵雨伴冰雹',
};

export function describeWmoCode(code?: number): string {
  if (code == null) return '未知';
  return WMO_ZH[code] ?? `天气码(${code})`;
}

export class OpenMeteoClient {
  private readonly fetchImpl: FetchLike;
  private readonly baseUrl: string;

  constructor(opts: { fetchImpl?: FetchLike; baseUrl?: string } = {}) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.baseUrl = (opts.baseUrl ?? 'https://api.open-meteo.com/v1').replace(/\/$/, '');
  }

  async getWeatherAndElevation(coord: GeoPoint, timezone = 'auto', forecastDays = 10): Promise<WeatherQueryResult> {
    const w = convertPoint(coord, 'wgs84');
    const q = new URLSearchParams({
      latitude: String(w.lat),
      longitude: String(w.lng),
      timezone,
      forecast_days: String(Math.min(16, Math.max(1, forecastDays))),
      current: 'temperature_2m,weather_code,wind_speed_10m',
      daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,wind_speed_10m_max',
    });
    const res = await this.fetchImpl(`${this.baseUrl}/forecast?${q.toString()}`, {
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`Open-Meteo HTTP ${res.status}`);
    const data = (await res.json()) as {
      timezone?: string;
      elevation?: number;
      current?: { temperature_2m?: number; weather_code?: number; wind_speed_10m?: number };
      daily?: {
        time?: string[];
        weather_code?: number[];
        temperature_2m_min?: number[];
        temperature_2m_max?: number[];
        precipitation_probability_max?: number[];
        wind_speed_10m_max?: number[];
      };
    };

    const times = data.daily?.time ?? [];
    const forecast: WeatherForecastDay[] = times.map((date, i) => {
      const desc = describeWmoCode(data.daily?.weather_code?.[i]);
      const min = data.daily?.temperature_2m_min?.[i];
      const max = data.daily?.temperature_2m_max?.[i];
      const precip = data.daily?.precipitation_probability_max?.[i];
      const wind = data.daily?.wind_speed_10m_max?.[i];
      const parts = [
        desc,
        min != null && max != null ? `${Math.round(min)}~${Math.round(max)}°C` : '',
        precip != null ? `降水 ${precip}%` : '',
        wind != null ? `最大风 ${Math.round(wind)}km/h` : '',
      ].filter(Boolean);
      return {
        date,
        summary: parts.join(' · '),
        tempMinC: min,
        tempMaxC: max,
        precipProb: precip,
        windMaxKmh: wind,
      };
    });

    return {
      source: 'open-meteo',
      timezone: data.timezone || (timezone === 'auto' ? 'UTC' : timezone),
      elevationM: typeof data.elevation === 'number' ? Math.round(data.elevation) : undefined,
      current: data.current
        ? {
            summary: describeWmoCode(data.current.weather_code),
            tempC: data.current.temperature_2m,
            windKmh: data.current.wind_speed_10m,
          }
        : undefined,
      forecast,
    };
  }
}
