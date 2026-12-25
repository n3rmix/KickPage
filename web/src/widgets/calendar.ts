import type { Widget } from '../../../server/schema.ts';
import { api } from '../api.ts';
import { setState, ui } from '../context.ts';
import { openForm } from '../dialogs.ts';
import { button, emptyState, h, relativeTime } from '../dom.ts';
import { CATEGORY_COLOR_NAMES } from '../labels.ts';
import { loadCached } from './loader.ts';
import type { Cached } from './loader.ts';
import { agenda, dayLabel } from './calendar-days.ts';
import type { AgendaEvent } from './calendar-days.ts';

type CalendarWidget = Extract<Widget, { type: 'calendar' }>;
type Calendar = CalendarWidget['settings']['calendars'][number];

interface Report {
  checked_at: string | null;
  events: AgendaEvent[];
  problems: { calendar: string; message: string }[];
}
const cache = new Map<string, Cached<Report>>();

/** Clears the cached answers, so the next render asks the server again. */
export const clearCalendars = () => cache.clear();
export function workspaceEvents() {
  return ui.data.widgets.flatMap((w) => {
    if (w.type !== 'calendar') return [];
    const entry = cache.get(w.id);
    return entry?.key === JSON.stringify(w.settings) && !entry.failure ? entry.data?.events ?? [] : [];
  });
}

function calendarForm(widget: CalendarWidget, current?: Calendar): void {
  const revision = ui.data.revision;
  openForm({
    title: current ? 'Edit calendar' : 'Add Google calendar',
    submitLabel: current ? undefined : 'Add',
    fields: [
      {
        name: 'address',
        label: current ? 'New secret address (empty keeps the saved one)' : 'Secret address in iCal format',
        type: 'url',
        autocomplete: 'off', // the browser must not remember it
        required: !current,
        placeholder: 'https://calendar.google.com/calendar/ical/…/basic.ics',
        hint: 'In Google Calendar on a computer: Settings → your calendar under “Settings for my calendars” → Integrate calendar → Secret address in iCal format. Whoever has it can read the calendar, so KickPage keeps it on the server and does not show it again.',
      },
      { name: 'name', label: 'Name', value: current?.name, required: Boolean(current), hint: current ? undefined : 'Empty uses the name from Google.' },
      { name: 'color', label: 'Color', type: 'select', value: current?.color ?? '', options: [...(current ? [] : [['', 'Automatic'] as [string, string]]), ...Object.entries(CATEGORY_COLOR_NAMES)] },
    ],
    onSubmit: async (v) => {
      const body = { name: v.name, color: v.color || undefined, address: v.address || undefined };
      const path = `/api/widgets/${widget.id}/calendars${current ? `/${current.id}` : ''}`;
      const next = await api(current ? 'PATCH' : 'POST', path, body, revision);
      cache.delete(widget.id);
      setState(next);
      const saved = next.widgets.find((w) => w.id === widget.id);
      if (saved?.type === 'calendar') void loadCalendar(saved); // a new address alone changes nothing that a redraw would notice
    },
  });
}

function removeForm(widget: CalendarWidget, calendar: Calendar): void {
  const revision = ui.data.revision;
  openForm({
    title: `Remove “${calendar.name}”?`,
    message: 'KickPage forgets its address. Nothing changes in Google Calendar.',
    submitLabel: 'Remove',
    onSubmit: async () => {
      const calendars = widget.settings.calendars.filter((c) => c.id !== calendar.id);
      setState(await api('PATCH', `/api/widgets/${widget.id}`, { settings: { calendars } }, revision));
    },
  });
}

function eventRow(event: AgendaEvent, day: Date): HTMLElement {
  const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const now = Date.now();
  const running = !event.all_day && Date.parse(event.start) <= now && Date.parse(event.end) > now;
  const startsToday = event.all_day || Date.parse(event.start) >= day.getTime();
  const time = event.all_day ? 'All day' : startsToday ? clock(event.start) : 'Since earlier';
  const end = event.last_day ? `until ${dayLabel(event.last_day)}` : !event.all_day && event.end !== event.start ? `to ${clock(event.end)}` : '';
  const place = /^https?:\/\/\S+$/.test(event.location) ? h('a', { href: event.location, target: '_blank', rel: 'noopener noreferrer' }, new URL(event.location).hostname) : event.location;
  return h(
    'li',
    { class: `event category-line color-${event.color}${running ? ' running' : ''}` },
    h('span', { class: 'event-time' }, h('b', {}, time), end && h('span', { class: 'muted' }, end)),
    h(
      'span',
      { class: 'event-text' },
      h(
        'a',
        {
          class: 'event-title',
          href: `https://calendar.google.com/calendar/r/day/${day.getFullYear()}/${day.getMonth() + 1}/${day.getDate()}`,
          target: '_blank',
          rel: 'noopener noreferrer',
          title: `${event.calendar}: open this day in Google Calendar`,
        },
        event.title,
      ),
      running && h('span', { class: 'chip event-now' }, 'Now'),
      event.location && h('span', { class: 'event-place muted' }, place),
    ),
    event.meeting && h('a', { class: 'btn event-join', href: event.meeting, target: '_blank', rel: 'noopener noreferrer', 'aria-label': `Join the video call of ${event.title}` }, 'Join'),
  );
}

function rows(entry: Cached<Report> | undefined, widget: CalendarWidget): HTMLElement[] {
  const { calendars, days, max_events: max } = widget.settings;
  if (!calendars.length) return [emptyState('No calendar yet.', 'Add calendar', () => calendarForm(widget))];
  if (!entry?.data) return [h('p', { class: 'muted text-sm' }, entry?.failure ?? 'Loading…')];
  const { events, problems, checked_at: checkedAt } = entry.data;
  const { groups, more } = agenda(events, days, max);
  const faults = entry.failure ? [{ calendar: '', message: entry.failure }] : problems;
  return [
    ...faults.map(({ calendar, message }) => h('p', { class: 'badge-error event-problem' }, calendar ? `${calendar}: ${message}` : message)),
    ...groups.map(({ day, events: list }) =>
      h('section', { class: 'event-day' }, h('h3', { class: 'event-date' }, dayLabel(day)), h('ul', {}, ...list.map((event) => eventRow(event, day)))),
    ),
    ...(!groups.length && checkedAt ? [h('p', { class: 'muted text-sm' }, days === 1 ? 'Nothing planned today.' : `Nothing planned in the next ${days} days.`)] : []),
    ...(more ? [h('p', { class: 'muted text-xs event-more' }, `${more} more in the next ${days} days`)] : []),
    ...(checkedAt ? [h('p', { class: 'muted text-xs event-more' }, 'Checked ', h('time', { datetime: checkedAt, 'data-time': checkedAt }, relativeTime(checkedAt)))] : []),
  ];
}

function paint(id: string): void {
  const widget = ui.data?.widgets.find((w) => w.id === id);
  const target = document.querySelector<HTMLElement>(`[data-id="${id}"] .calendar-content`);
  // A redraw would take the keyboard focus from a link in the list; a later one catches up.
  if (widget?.type === 'calendar' && target && !target.querySelector(':focus-visible')) target.replaceChildren(...rows(cache.get(id), widget));
}

export function loadCalendar(widget: CalendarWidget, force = false): Promise<void> {
  if (!widget.settings.calendars.length) return Promise.resolve();
  return loadCached(cache, widget.id, {
    key: JSON.stringify(widget.settings),
    maxAgeMs: 60_000, // the server asks Google every 10 minutes and answers from memory in between
    force,
    request: () => api<Report>('GET', `/api/widgets/${widget.id}/events${force ? '?force=1' : ''}`),
    paint: () => paint(widget.id),
  });
}

// Events that ended disappear, and the running one is marked, also between two answers.
setInterval(() => {
  if (document.hidden) return;
  document.querySelectorAll<HTMLElement>('.calendar-content').forEach((node) => {
    const widget = ui.data?.widgets.find((w) => w.id === node.closest<HTMLElement>('[data-id]')?.dataset.id);
    if (widget?.type !== 'calendar') return;
    paint(widget.id);
    void loadCalendar(widget);
  });
}, 30_000);

function editor(widget: CalendarWidget): HTMLElement {
  return h(
    'div',
    { class: 'sources' },
    h(
      'ul',
      { class: 'rows' },
      ...widget.settings.calendars.map((calendar) =>
        h(
          'li',
          { class: 'row' },
          h('span', { class: 'truncate text-sm' }, h('span', { class: `tab-dot calendar-dot color-${calendar.color}`, 'aria-hidden': 'true' }), calendar.name),
          h(
            'span',
            { class: 'row-tools' },
            button('Edit', () => calendarForm(widget, calendar), { 'aria-label': `Edit ${calendar.name}` }),
            button('Del', () => removeForm(widget, calendar), { 'aria-label': `Remove ${calendar.name}` }),
          ),
        ),
      ),
    ),
    button('+ Add calendar', () => calendarForm(widget), { class: 'mt-2' }),
  );
}

export function calendarBody(widget: CalendarWidget): HTMLElement {
  void loadCalendar(widget);
  const empty = !widget.settings.calendars.length;
  return h('div', {}, ui.editing && editor(widget), !(ui.editing && empty) && h('div', { class: 'calendar-content' }, ...rows(cache.get(widget.id), widget)));
}
