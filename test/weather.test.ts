/** The Weather widget: reading Open-Meteo's answers, the rain warning, and failures. */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { buildApp } from '../server/app.ts';
import { parseForecast } from '../server/weather.ts';
import type { Weather } from '../server/weather.ts';
import { daysFromToday, degrees, describe as describeCode, speed, weatherDay, wetWarning } from '../web/src/widgets/weather-text.ts';

const cleanup: (() => unknown)[] = [];
after(async () => {
  for (const task of cleanup.reverse()) await task();
});

const forecast = {
  utc_offset_seconds: 19800, // India: half an hour off
  timezone: 'Asia/Kolkata',
  current: { time: '2026-03-10T09:00', temperature_2m: 21.4, apparent_temperature: 22, relative_humidity_2m: 60, is_day: 1, weather_code: 2, wind_speed_10m: 12.2 },
  hourly: { time: ['2026-03-10T00:00', '2026-03-10T01:00'], temperature_2m: [18, 17.5], precipitation_probability: [10, null], precipitation: [0, 0.4], weather_code: [0, 61], is_day: [0, 0] },
  daily: { time: ['2026-03-10'], weather_code: [61], temperature_2m_max: [28.1], temperature_2m_min: [16.9], precipitation_sum: [1.2], precipitation_probability_max: [55] },
};

describe('forecast', () => {
  it('turns local times into instants and keeps dates', () => {
    const weather = parseForecast(forecast, new Date('2026-03-10T04:00:00Z'));
    assert.deepEqual(weather.hours.map((h) => [h.time, h.chance, h.day]), [['2026-03-09T18:30:00.000Z', 10, false], ['2026-03-09T19:30:00.000Z', 0, false]]);
    assert.deepEqual(weather.days, [{ date: '2026-03-10', low: 16.9, high: 28.1, rain: 1.2, chance: 55, code: 61 }]);
    assert.equal(weather.now.wind, 12.2);
    assert.throws(() => parseForecast({ ...forecast, hourly: { ...forecast.hourly, is_day: [0] } }, new Date()), /incomplete/);
    assert.throws(() => parseForecast({ error: true }, new Date()));
  });

  const start = Date.parse('2026-03-10T10:00:00Z');
  /** One entry per hour from 11:00 on: chance, millimeters, code. */
  const weather = (hours: [number, number, number][], code = 3, checked = start): Weather => ({
    checked_at: new Date(checked).toISOString(), problem: '', time_zone: 'UTC',
    now: { temperature: 5, feels_like: 3, humidity: 80, wind: 10, code, day: true },
    hours: hours.map(([chance, rain, c], i) => ({ time: new Date(start + (i + 1) * 3_600_000).toISOString(), temperature: 5, rain, chance, code: c, day: true })),
    days: [{ date: '2026-03-09', low: 1, high: 2, rain: 0, chance: 0, code: 0 }, { date: '2026-03-10', low: 1, high: 2, rain: 0, chance: 0, code: 0 }],
  });
  const dry: [number, number, number] = [10, 0, 3];
  const wet: [number, number, number] = [80, 1, 63];

  it('warns of rain with the hour in which it starts', () => {
    const now = start + 60_000;
    const warn = (...args: Parameters<typeof weather>) => wetWarning(weather(...args), now)?.replace(/\s/g, ' ');
    assert.equal(warn([dry, dry]), undefined);
    assert.equal(warn([dry, dry, wet, dry]), `Rain likely from about ${new Date(start + 2 * 3_600_000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' }).replace(/\s/g, ' ')} (80 %)`);
    assert.equal(warn([wet, dry]), 'Rain likely within the hour (80 %)');
    assert.match(warn([dry, wet, [90, 3, 95], dry])!, /^Thunderstorm likely .*\(90 %\)$/);
    assert.match(warn([[70, 1, 73]])!, /^Snow likely/);
    assert.equal(warn([...Array(12).fill(dry), wet]), undefined, 'more than twelve hours away');
    assert.equal(warn([dry, dry], 61), 'Rain, stopping soon');
    assert.match(warn([wet, wet, dry], 61)!, /^Rain until about (12|noon)/);
    assert.equal(warn([dry, dry], 61, start - 7_200_000), undefined, 'an old measurement says nothing about now');
  });

  it('knows days, units and codes', () => {
    assert.equal(weatherDay('2026-03-10', 'UTC', start), 'Today');
    assert.equal(weatherDay('2026-03-11', 'Pacific/Auckland', Date.parse('2026-03-10T12:00:00Z')), 'Today');
    assert.equal(weatherDay('2026-03-11', 'UTC', start), 'Wed');
    assert.deepEqual(daysFromToday(weather([]), start).map((d) => d.date), ['2026-03-10']);
    assert.deepEqual([degrees(-0.3, 'metric'), degrees(0, 'imperial'), speed(16.09, 'imperial')], ['0°', '32°', '10 mph']);
    assert.deepEqual([describeCode(0).text, describeCode(0, false).text, describeCode(1, false).icon, describeCode(42).text], ['Sunny', 'Clear', 'moon-cloud', 'Unknown']);
  });
});

describe('weather widget', () => {
  it('finds places, answers from memory and keeps the last forecast when the service fails', async () => {
    const asked: URL[] = [];
    let failing = false;
    const server = createServer((req, res) => {
      const url = new URL(req.url!, 'http://x');
      asked.push(url);
      if (failing) return res.writeHead(503).end();
      const places = url.searchParams.get('name') === 'Nowhere' ? {} : { results: [{ name: 'Berlin', latitude: 52.52437, longitude: 13.41053, country: 'Germany', admin1: 'Berlin', population: 1 }, { name: 'Berlin', latitude: 44.46867, longitude: -71.18508, country: 'United States', admin1: 'New Hampshire' }] };
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(url.pathname === '/v1/search' ? places : forecast));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    cleanup.push(() => (server.closeAllConnections(), server.close()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const dir = await mkdtemp(join(tmpdir(), 'kickpage-weather-'));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const app = await buildApp({ configDir: dir, scheduler: false, weatherSource: { forecastBase: base, placesBase: base, isAllowed: () => true } });
    cleanup.push(() => app.close());
    const call = async (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) => {
      const response = await app.inject({ method, url, payload, headers: { 'x-kickpage': '1' } });
      return { status: response.statusCode, body: response.json() };
    };

    const { places } = (await call('GET', '/api/weather/places?q=Berlin')).body;
    assert.deepEqual(places, [{ name: 'Berlin', region: 'Germany', latitude: 52.52, longitude: 13.41 }, { name: 'Berlin', region: 'New Hampshire, United States', latitude: 44.47, longitude: -71.19 }]);
    assert.deepEqual((await call('GET', '/api/weather/places?q=Nowhere')).body, { places: [] });
    assert.equal((await call('GET', '/api/weather/places?q=B')).status, 400);

    const id = (await call('POST', '/api/widgets', { type: 'weather', title: 'Weather', category_id: 'home' })).body.created;
    assert.equal((await call('GET', `/api/widgets/${id}/weather`)).status, 400);
    assert.equal((await call('PATCH', `/api/widgets/${id}`, { settings: { place: { ...places[0], latitude: 91 } } })).status, 400);
    assert.equal((await call('PATCH', `/api/widgets/${id}`, { settings: { place: places[0] } })).status, 200);
    asked.length = 0;
    const first = (await call('GET', `/api/widgets/${id}/weather`)).body;
    assert.equal(first.now.temperature, 21.4);
    await call('GET', `/api/widgets/${id}/weather?force=1`);
    assert.equal(asked.length, 1, 'even a forced refresh waits some seconds');
    assert.equal(asked[0].searchParams.get('latitude'), '52.52');

    failing = true;
    const realNow = Date.now;
    Date.now = () => realNow() + 20 * 60_000;
    try {
      const later = (await call('GET', `/api/widgets/${id}/weather`)).body;
      assert.match(later.problem, /HTTP 503/);
      assert.equal(later.checked_at, first.checked_at);
    } finally {
      Date.now = realNow;
    }
    await call('PATCH', `/api/widgets/${id}`, { settings: { place: places[1] } });
    const other = await call('GET', `/api/widgets/${id}/weather`);
    assert.deepEqual([other.status, other.body.error], [422, 'Open-Meteo answered with HTTP 503']);
  });
});
