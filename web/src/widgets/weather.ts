import type { Widget } from '../../../server/schema.ts';
import type { Place, Weather } from '../../../server/weather.ts';
import { api } from '../api.ts';
import { setState, ui } from '../context.ts';
import { openForm } from '../dialogs.ts';
import { button, emptyState, h, relativeTime } from '../dom.ts';
import { loadCached } from './loader.ts';
import type { Cached } from './loader.ts';
import { daysFromToday, degrees, describe, hourAt, speed, weatherDay, wetWarning } from './weather-text.ts';
import type { WeatherIcon } from './weather-text.ts';

type WeatherWidget = Extract<Widget, { type: 'weather' }>;

const cache = new Map<string, Cached<Weather>>();
/** Clears the cached answers, so the next render asks the server again. */
export const clearWeather = () => cache.clear();

const CLOUD = 'M7 19a4 4 0 0 1-.5-8A6 6 0 0 1 18 12a3.500 3.500 0 0 1 0 7z';
const HIGH_CLOUD = 'M7 15a4 4 0 0 1-.5-8A6 6 0 0 1 18 8a3.500 3.500 0 0 1 0 7z';
const DRAWINGS: Record<WeatherIcon, [part: 'sun' | 'moon' | 'cloud' | 'water' | 'bolt', path: string][]> = {
  sun: [['sun', 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.400 1.400M17.600 17.600L19 19M5 19l1.400-1.400M17.600 6.400L19 5']],
  moon: [['moon', 'M20 14.500A8.500 8.500 0 1 1 9.500 4a7 7 0 0 0 10.500 10.500z']],
  'sun-cloud': [['sun', 'M9.200 8.200a3.500 3.500 0 1 0-5 4M7 1.500V3M1 8.500h1.500M2.600 4.100l1.100 1.100M11.400 4.100l-1.100 1.100'], ['cloud', 'M9 20a3.500 3.500 0 0 1-.4-7A5.200 5.200 0 0 1 18.600 14 3 3 0 0 1 18.500 20z']],
  'moon-cloud': [['moon', 'M10.500 8.500A5 5 0 0 1 7.500 2 6 6 0 0 0 4.500 12'], ['cloud', 'M9 20a3.500 3.500 0 0 1-.4-7A5.200 5.200 0 0 1 18.600 14 3 3 0 0 1 18.500 20z']],
  cloud: [['cloud', CLOUD]],
  fog: [['cloud', HIGH_CLOUD], ['cloud', 'M5 18.500h14M8 22h8']],
  drizzle: [['cloud', HIGH_CLOUD], ['water', 'M9 18.500v1.500M15 18.500v1.500']],
  rain: [['cloud', HIGH_CLOUD], ['water', 'M8.500 18l-1 4M12.500 18l-1 4M16.500 18l-1 4']],
  snow: [['cloud', HIGH_CLOUD], ['water', 'M8 18.500h.01M12 20h.01M16 18.500h.01M9.500 22h.01M14.500 22h.01']],
  storm: [['cloud', HIGH_CLOUD], ['bolt', 'M12.500 16l-2.500 3.500h3.500L11 23']],
};

function weatherIcon(name: WeatherIcon, label: string, className = ''): SVGSVGElement {
  const create = (tag: string) => document.createElementNS('http://www.w3.org/2000/svg', tag);
  const svg = create('svg') as SVGSVGElement;
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', `weather-icon ${className}`);
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', label);
  const title = create('title');
  title.textContent = label;
  svg.append(title);
  for (const [part, d] of DRAWINGS[name]) {
    const path = create('path');
    path.setAttribute('class', `weather-${part}`);
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

const coordinates = ({ latitude, longitude }: Place) => `${latitude}, ${longitude}`;

/** Two steps: type a name, then choose among the places that have it. */
export function placeForm(widget: WeatherWidget): void {
  openForm({
    title: 'Weather for which place?',
    submitLabel: 'Search',
    fields: [{ name: 'q', label: 'Town or postal code', required: true, placeholder: 'Berlin', hint: 'The search and the forecast come from Open-Meteo, which receives this text and the position of the place, but nothing else about you.' }],
    onSubmit: async ({ q }) => {
      const { places } = await api<{ places: Place[] }>('GET', `/api/weather/places?q=${encodeURIComponent(q)}`);
      if (!places.length) throw new Error(`No place found for “${q}”. Check the spelling, or try the nearest larger town.`);
      openForm({
        title: 'Choose the place',
        fields: [{ name: 'index', label: 'Place', type: 'select', value: '0', options: places.map((place, i) => [String(i), [place.name, place.region, `(${coordinates(place)})`].filter(Boolean).join(' · ')]) }],
        onSubmit: async ({ index }) => setState(await api('PATCH', `/api/widgets/${widget.id}`, { settings: { place: places[Number(index)] } })),
      });
    },
  });
}

function dayRows(weather: Weather, { days, units }: WeatherWidget['settings']): HTMLElement {
  const list = daysFromToday(weather).slice(0, days);
  const lowest = Math.min(...list.map((day) => day.low));
  const range = Math.max(...list.map((day) => day.high)) - lowest || 1;
  return h(
    'ul',
    { class: 'weather-days' },
    ...list.map((day) => {
      const { text, icon } = describe(day.code);
      const bar = h('span', { class: 'weather-bar' }, h('span', {}));
      const fill = bar.firstElementChild as HTMLElement;
      fill.style.setProperty('margin-left', `${((day.low - lowest) / range) * 100}%`); // the CSP allows this, but no style attributes
      fill.style.setProperty('width', `${Math.max(4, ((day.high - day.low) / range) * 100)}%`);
      bar.setAttribute('aria-hidden', 'true');
      return h(
        'li',
        {},
        h('span', { class: 'weather-day' }, weatherDay(day.date, weather.time_zone)),
        weatherIcon(icon, text),
        h('span', { class: 'weather-chance' }, day.chance >= 10 && `${Math.round(day.chance)} %`),
        h('span', { class: 'weather-low muted', title: 'Lowest' }, degrees(day.low, units)),
        bar,
        h('span', { class: 'weather-high', title: 'Highest' }, degrees(day.high, units)),
      );
    }),
  );
}

function rows(entry: Cached<Weather> | undefined, widget: WeatherWidget): HTMLElement[] {
  const { place, units } = widget.settings;
  if (!place) return [emptyState('No place yet.', 'Choose place', () => placeForm(widget))];
  const weather = entry?.data;
  if (!weather) return [h('p', { class: `text-sm ${entry?.failure ? 'badge-error weather-problem' : 'muted'}` }, entry?.failure ?? 'Loading…')];
  const { now } = weather;
  const { text, icon } = describe(now.code, now.day);
  const warning = wetWarning(weather);
  const problem = entry.failure || weather.problem;
  const hours = weather.hours.filter(({ time }) => Date.parse(time) > Date.now()).slice(0, 8);
  return [
    ...(problem ? [h('p', { class: 'badge-error weather-problem' }, problem)] : []),
    h(
      'div',
      { class: 'weather-now' },
      weatherIcon(icon, text, 'weather-big'),
      h('span', { class: 'weather-temperature' }, degrees(now.temperature, units)),
      h(
        'span',
        { class: 'weather-summary' },
        h('b', {}, place.name),
        h('span', {}, text),
        h('span', { class: 'muted' }, `Feels like ${degrees(now.feels_like, units)} · Wind ${speed(now.wind, units)} · Humidity ${Math.round(now.humidity)} %`),
      ),
    ),
    ...(warning ? [h('p', { class: 'weather-warning' }, warning)] : []),
    ...(hours.length
      ? [
          h(
            'ol',
            { class: 'weather-hours' },
            ...hours.map((hour) => {
              const { text: label, icon: name } = describe(hour.code, hour.day);
              return h(
                'li',
                {},
                h('span', { class: 'muted' }, hourAt(hour.time, weather.time_zone).replace(/:00/, '')),
                weatherIcon(name, label),
                h('b', {}, degrees(hour.temperature, units)),
                h('span', { class: 'weather-chance' }, hour.chance >= 10 ? `${Math.round(hour.chance)} %` : ''),
              );
            }),
          ),
        ]
      : []),
    dayRows(weather, widget.settings),
    h(
      'p',
      { class: 'muted text-xs weather-source' },
      'Checked ',
      h('time', { datetime: weather.checked_at, 'data-time': weather.checked_at }, relativeTime(weather.checked_at)),
      ' · ',
      h('a', { href: 'https://open-meteo.com/', target: '_blank', rel: 'noopener noreferrer' }, 'Weather data by Open-Meteo.com'),
    ),
  ];
}

function paint(id: string): void {
  const widget = ui.data?.widgets.find((w) => w.id === id);
  const target = document.querySelector<HTMLElement>(`[data-id="${id}"] .weather-content`);
  if (widget?.type === 'weather' && target && !target.querySelector(':focus-visible')) target.replaceChildren(...rows(cache.get(id), widget));
}

export function loadWeather(widget: WeatherWidget, force = false): Promise<void> {
  const { place } = widget.settings;
  if (!place) return Promise.resolve();
  const key = coordinates(place);
  if (cache.get(widget.id)?.key !== key) cache.delete(widget.id); // never one town's weather under another's name
  return loadCached(cache, widget.id, {
    key,
    maxAgeMs: 5 * 60_000, // the server asks every 15 minutes and answers from memory in between
    force,
    request: () => api<Weather>('GET', `/api/widgets/${widget.id}/weather${force ? '?force=1' : ''}`),
    paint: () => paint(widget.id),
  });
}

// Hours that passed disappear also between two answers.
setInterval(() => {
  if (document.hidden) return;
  document.querySelectorAll<HTMLElement>('.weather-content').forEach((node) => {
    const widget = ui.data?.widgets.find((w) => w.id === node.closest<HTMLElement>('[data-id]')?.dataset.id);
    if (widget?.type !== 'weather' || !widget.settings.place) return;
    paint(widget.id);
    void loadWeather(widget);
  });
}, 60_000);

export function weatherBody(widget: WeatherWidget): HTMLElement {
  void loadWeather(widget);
  return h(
    'div',
    {},
    ui.editing && widget.settings.place && h('div', { class: 'sources' }, button('Change place', () => placeForm(widget))),
    h('div', { class: 'weather-content' }, ...rows(cache.get(widget.id), widget)),
  );
}
