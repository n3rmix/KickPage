/** Words and units for the weather. Codes are those of the WMO, as Open-Meteo uses them. */
import type { Weather } from '../../../server/weather.ts';

export type WeatherIcon = 'sun' | 'moon' | 'sun-cloud' | 'moon-cloud' | 'cloud' | 'fog' | 'drizzle' | 'rain' | 'snow' | 'storm';
type Wet = 'Rain' | 'Freezing rain' | 'Snow' | 'Thunderstorm';

const CODES: [codes: number[], text: string, icon: WeatherIcon, wet?: Wet][] = [
  [[0], 'Clear', 'sun'],
  [[1], 'Mostly clear', 'sun-cloud'],
  [[2], 'Partly cloudy', 'sun-cloud'],
  [[3], 'Overcast', 'cloud'],
  [[45, 48], 'Fog', 'fog'],
  [[51, 53, 55], 'Drizzle', 'drizzle', 'Rain'],
  [[56, 57, 66, 67], 'Freezing rain', 'rain', 'Freezing rain'],
  [[61], 'Light rain', 'drizzle', 'Rain'],
  [[63], 'Rain', 'rain', 'Rain'],
  [[65], 'Heavy rain', 'rain', 'Rain'],
  [[71, 73, 75, 77], 'Snow', 'snow', 'Snow'],
  [[80, 81], 'Showers', 'rain', 'Rain'],
  [[82], 'Heavy showers', 'rain', 'Rain'],
  [[85, 86], 'Snow showers', 'snow', 'Snow'],
  [[95, 96, 99], 'Thunderstorm', 'storm', 'Thunderstorm'],
];

export function describe(code: number, day = true): { text: string; icon: WeatherIcon; wet?: Wet } {
  const [, text, icon, wet] = CODES.find(([codes]) => codes.includes(code)) ?? [[], 'Unknown', 'cloud' as const];
  return { text: text === 'Clear' && day ? 'Sunny' : text, icon: day ? icon : (icon.replace('sun', 'moon') as WeatherIcon), wet };
}

export const degrees = (celsius: number, units: 'metric' | 'imperial') => `${Math.round(units === 'imperial' ? celsius * 1.8 + 32 : celsius) || 0}°`; // || 0: never "-0"
export const speed = (kmh: number, units: 'metric' | 'imperial') => (units === 'imperial' ? `${Math.round(kmh / 1.609344)} mph` : `${Math.round(kmh)} km/h`);

const HOUR_MS = 3_600_000;
const LIKELY = 50; // percent
const LOOK_AHEAD_HOURS = 12;

/** The clock time at the place, to the full hour. */
export const hourAt = (iso: string | number, zone: string) => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', timeZone: zone });

/** Rain, snow or a thunderstorm now or in the next twelve hours, or null. */
export function wetWarning(weather: Weather, now = Date.now()): string | null {
  const hours = weather.hours.filter(({ time }) => Date.parse(time) > now).slice(0, LOOK_AHEAD_HOURS);
  const isWet = (hour: Weather['hours'][number]) => hour.chance >= LIKELY && hour.rain >= 0.1;
  const at = (iso: string) => hourAt(iso, weather.time_zone);
  // What falls now counts only while the measurement is recent.
  const falling = now - Date.parse(weather.checked_at) < HOUR_MS ? describe(weather.now.code).wet : undefined;
  if (falling) {
    const dry = hours.findIndex((hour) => !isWet(hour));
    // The value of an hour is for the time before it, so it ends one hour before the first dry one.
    return dry < 0 ? `${falling} for the next hours` : dry === 0 ? `${falling}, stopping soon` : `${falling} until about ${at(hours[dry - 1].time)}`;
  }
  const first = hours.findIndex(isWet);
  if (first < 0) return null;
  const spell = hours.slice(first, hours.findIndex((hour, i) => i > first && !isWet(hour)) + 1 || undefined).filter(isWet);
  const kinds = spell.map((hour) => describe(hour.code).wet);
  const kind = (['Thunderstorm', 'Freezing rain', 'Snow'] as const).find((name) => kinds.includes(name)) ?? 'Rain';
  const chance = Math.max(...spell.map((hour) => hour.chance));
  const when = first === 0 ? 'within the hour' : `from about ${at(hours[first - 1].time)}`;
  return `${kind} likely ${when} (${Math.round(chance)} %)`;
}

/** "Today", or the weekday. The date is one at the place. */
export function weatherDay(date: string, zone: string, now = Date.now()): string {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  return date === today ? 'Today' : new Intl.DateTimeFormat('en', { weekday: 'short', timeZone: 'UTC' }).format(Date.parse(date));
}

/** Days from today on; an old forecast still has yesterday. */
export function daysFromToday(weather: Weather, now = Date.now()): Weather['days'] {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: weather.time_zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  return weather.days.filter(({ date }) => date >= today);
}
