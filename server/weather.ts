/** Weather from Open-Meteo, which needs no account or key. Always metric; the browser converts. */
import { z } from 'zod';
import { HttpError } from './errors.ts';
import { FetchError, safeFetch } from './ssrf.ts';

export interface Weather {
  checked_at: string;
  /** Set when the newest request failed and the data is older. */
  problem: string;
  /** Of the place, not of the reader. */
  time_zone: string;
  now: { temperature: number; feels_like: number; humidity: number; wind: number; code: number; day: boolean };
  /** `rain` (mm) and `chance` (percent) are for the hour before `time`. */
  hours: { time: string; temperature: number; rain: number; chance: number; code: number; day: boolean }[];
  days: { date: string; low: number; high: number; rain: number; chance: number; code: number }[];
}

export interface Place {
  name: string;
  region: string;
  latitude: number;
  longitude: number;
}

export interface WeatherOptions {
  /** Tests point these at a local server. */
  forecastBase?: string;
  placesBase?: string;
  isAllowed?: (ip: string) => boolean;
}

const FRESH_MS = 15 * 60_000;
const RETRY_MS = 60_000;
const MIN_GAP_MS = 5000; // a forced refresh cannot hammer the service
const MAX_BYTES = 1024 * 1024;
const MAX_PLACES = 100;

const number = z.number().nullable().transform((v) => v ?? 0);
const numbers = z.array(number);
const forecastSchema = z.object({
  utc_offset_seconds: z.number(),
  timezone: z.string(),
  current: z.object({ temperature_2m: z.number(), apparent_temperature: z.number(), relative_humidity_2m: number, is_day: number, weather_code: number, wind_speed_10m: number }),
  hourly: z.object({ time: z.array(z.string()), temperature_2m: numbers, precipitation_probability: numbers, precipitation: numbers, weather_code: numbers, is_day: numbers }),
  daily: z.object({ time: z.array(z.string()), weather_code: numbers, temperature_2m_max: numbers, temperature_2m_min: numbers, precipitation_sum: numbers, precipitation_probability_max: numbers }),
});
const placesSchema = z.object({
  results: z
    .array(z.object({ name: z.string(), latitude: z.number(), longitude: z.number(), country: z.string().default(''), admin1: z.string().default('') }))
    .default([]),
});

const FIELDS = {
  current: 'temperature_2m,apparent_temperature,relative_humidity_2m,is_day,weather_code,wind_speed_10m',
  hourly: 'temperature_2m,precipitation_probability,precipitation,weather_code,is_day',
  daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max',
  timezone: 'auto',
  forecast_days: '7',
};

export function parseForecast(raw: unknown, checkedAt: Date): Weather {
  const { current, hourly, daily, timezone, utc_offset_seconds: offset } = forecastSchema.parse(raw);
  const at = <T>(list: T[], index: number, name: string): T => {
    if (index >= list.length) throw new Error(`${name} is incomplete`);
    return list[index];
  };
  return {
    checked_at: checkedAt.toISOString(),
    problem: '',
    time_zone: timezone,
    now: {
      temperature: current.temperature_2m,
      feels_like: current.apparent_temperature,
      humidity: current.relative_humidity_2m,
      wind: current.wind_speed_10m,
      code: current.weather_code,
      day: current.is_day === 1,
    },
    hours: hourly.time.map((time, i) => ({
      // Times come without a zone, all with the same offset, also when the clocks change in between.
      time: new Date(Date.parse(`${time}Z`) - offset * 1000).toISOString(),
      temperature: at(hourly.temperature_2m, i, 'temperature'),
      rain: at(hourly.precipitation, i, 'precipitation'),
      chance: at(hourly.precipitation_probability, i, 'probability'),
      code: at(hourly.weather_code, i, 'weather code'),
      day: at(hourly.is_day, i, 'daylight') === 1,
    })),
    days: daily.time.map((date, i) => ({
      date,
      low: at(daily.temperature_2m_min, i, 'minimum'),
      high: at(daily.temperature_2m_max, i, 'maximum'),
      rain: at(daily.precipitation_sum, i, 'precipitation'),
      chance: at(daily.precipitation_probability_max, i, 'probability'),
      code: at(daily.weather_code, i, 'weather code'),
    })),
  };
}

interface Entry {
  data?: Weather;
  problem: string;
  triedAt: number;
  busy?: Promise<void>;
}

export class WeatherService {
  #timeoutMs: () => number;
  #options: WeatherOptions;
  #cache = new Map<string, Entry>();

  constructor(timeoutMs: () => number, options: WeatherOptions = {}) {
    this.#timeoutMs = timeoutMs;
    this.#options = options;
  }

  async #json(url: URL): Promise<unknown> {
    const { status, body } = await safeFetch(url.href, {
      timeoutMs: this.#timeoutMs(),
      maxBytes: MAX_BYTES,
      headers: { accept: 'application/json', 'user-agent': 'KickPage/1.0' },
      ...(this.#options.isAllowed ? { isAllowed: this.#options.isAllowed } : {}),
    });
    if (status === 429) throw new FetchError('Open-Meteo has had too many requests from here today');
    if (status !== 200) throw new FetchError(`Open-Meteo answered with HTTP ${status}`);
    try {
      return JSON.parse(body.toString('utf8'));
    } catch {
      throw new FetchError('Open-Meteo sent an answer that is not JSON');
    }
  }

  /** Places with this name, most important first. */
  async places(name: string): Promise<Place[]> {
    const url = new URL('/v1/search', this.#options.placesBase ?? 'https://geocoding-api.open-meteo.com');
    url.search = new URLSearchParams({ name, count: '10', language: 'en', format: 'json' }).toString();
    let raw: unknown;
    try {
      raw = await this.#json(url);
    } catch (error) {
      throw new HttpError(422, (error as Error).message);
    }
    const parsed = placesSchema.safeParse(raw);
    if (!parsed.success) throw new HttpError(422, 'Open-Meteo sent an answer that KickPage does not understand');
    return parsed.data.results.map(({ name: found, latitude, longitude, country, admin1 }) => ({
      name: found.slice(0, 100),
      region: [admin1 === found ? '' : admin1, country].filter(Boolean).join(', ').slice(0, 200),
      // About a kilometer: enough for the weather.
      latitude: Math.round(latitude * 100) / 100,
      longitude: Math.round(longitude * 100) / 100,
    }));
  }

  async get(place: Place, force = false): Promise<Weather> {
    const key = `${place.latitude},${place.longitude}`;
    let entry = this.#cache.get(key);
    if (!entry) {
      if (this.#cache.size >= MAX_PLACES) this.#cache.delete(this.#cache.keys().next().value!);
      this.#cache.set(key, (entry = { problem: '', triedAt: 0 }));
    }
    const current = entry;
    const wait = force ? MIN_GAP_MS : current.problem ? RETRY_MS : FRESH_MS;
    if (!current.busy && Date.now() - current.triedAt >= wait) {
      current.triedAt = Date.now();
      const url = new URL('/v1/forecast', this.#options.forecastBase ?? 'https://api.open-meteo.com');
      url.search = new URLSearchParams({ latitude: String(place.latitude), longitude: String(place.longitude), ...FIELDS }).toString();
      current.busy = this.#json(url)
        .then((raw) => {
          current.data = parseForecast(raw, new Date());
          current.problem = '';
        })
        // The forecast from before stays: it reaches days ahead.
        .catch((error: Error) => void (current.problem = error instanceof FetchError ? error.message : 'Open-Meteo sent an answer that KickPage does not understand'))
        .finally(() => (current.busy = undefined));
    }
    await current.busy;
    if (!current.data) throw new HttpError(422, current.problem);
    return { ...current.data, problem: current.problem };
  }
}
