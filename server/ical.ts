/** Turns an iCalendar file into the events of a time span: repeats are written out, moved and cancelled dates respected. */
import ICAL from 'ical.js';

export interface CalendarEvent {
  /** The same for one event that is in several calendars. */
  key: string;
  title: string;
  /** Timed events: ISO instants. All-day events: dates like 2026-01-31, and `end` is the day after the last one. */
  start: string;
  end: string;
  all_day: boolean;
  location: string;
  /** Video call, when there is one. */
  meeting: string;
}

/** Google adds the link of a Meet call in a field of its own. */
const MEETING_FIELD = 'x-google-conference';
const DAY_MS = 86_400_000;
const MAX_STEPS = 50_000; // per repeating event: a daily one since 1900 still fits
const MAX_WORK_MS = 2000; // for one calendar; a hostile file cannot keep the server busy
const MAX_EVENTS = 500;

const zoneFormats = new Map<string, Intl.DateTimeFormat | null>();
function zoneFormat(zone: string): Intl.DateTimeFormat | null {
  if (!zoneFormats.has(zone)) {
    let format: Intl.DateTimeFormat | null = null;
    try {
      format = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
    } catch {
      // Not an IANA name.
    }
    if (zoneFormats.size > 500) zoneFormats.clear();
    zoneFormats.set(zone, format);
  }
  return zoneFormats.get(zone)!;
}

/** The instant at which clocks in `zone` show this time. `wall` holds the clock time as if it were UTC. */
export function fromWallClock(wall: number, zone: string): number {
  const format = zoneFormat(zone);
  if (!format) return wall;
  const offsetAt = (instant: number) => {
    const part = Object.fromEntries(format.formatToParts(instant).map(({ type, value }) => [type, Number(value)]));
    return Date.UTC(part.year, part.month - 1, part.day, part.hour, part.minute, part.second) - instant;
  };
  // The second round settles times close to a clock change.
  const guess = wall - offsetAt(wall);
  return wall - offsetAt(guess);
}

const wallClock = (time: ICAL.Time) => Date.UTC(time.year, time.month - 1, time.day, time.hour, time.minute, time.second);
const dateOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Milliseconds since 1970. `zone` is used when the time names no zone that the file defines. */
function instant(time: ICAL.Time, zone: string): number {
  if (time.isDate) return wallClock(time);
  return time.zone && time.zone !== ICAL.Timezone.localTimezone ? time.toUnixTime() * 1000 : fromWallClock(wallClock(time), zone);
}

const text = (component: ICAL.Component, name: string) => String(component.getFirstPropertyValue(name) ?? '').trim();
const isLink = (value: string) => /^https:\/\/\S+$/.test(value);

export function parseCalendar(source: string): ICAL.Component {
  try {
    const parsed = ICAL.parse(source.replace(/^\uFEFF/, '').trim()) as unknown[];
    const root = new ICAL.Component((Array.isArray(parsed[0]) ? parsed[0] : parsed) as never);
    if (root.name === 'vcalendar') return root;
  } catch {
    // Same answer as for a file of another kind.
  }
  throw new Error('That address did not answer with a calendar');
}

export const calendarName = (root: ICAL.Component) => text(root, 'x-wr-calname').slice(0, 60);

/** Events that end after `from` and start before `to` (milliseconds), in order. All-day dates are compared as if in UTC. */
export function eventsBetween(root: ICAL.Component, from: number, to: number): CalendarEvent[] {
  const deadline = Date.now() + MAX_WORK_MS;
  const calendarZone = text(root, 'x-wr-timezone');
  const components = root.getAllSubcomponents('vevent');
  const found: CalendarEvent[] = [];

  const zoneOf = (component: ICAL.Component, name = 'dtstart') => {
    const zone = component.getFirstProperty(name)?.getParameter('tzid');
    return (typeof zone === 'string' && zoneFormat(zone) ? zone : calendarZone) || 'UTC';
  };

  // Dates of a series that were changed on their own. They are listed as events themselves, so the series leaves them out.
  const changed = new Map<string, Set<number>>();
  for (const component of components) {
    const original = component.getFirstPropertyValue('recurrence-id');
    if (!(original instanceof ICAL.Time)) continue;
    const uid = text(component, 'uid');
    if (!changed.has(uid)) changed.set(uid, new Set());
    changed.get(uid)!.add(instant(original, zoneOf(component, 'recurrence-id')));
  }

  for (const component of components) {
    if (Date.now() > deadline) break;
    if (text(component, 'status').toUpperCase() === 'CANCELLED') continue;
    try {
      const event = new ICAL.Event(component, { exceptions: [] });
      const zone = zoneOf(component);
      const start = instant(event.startDate, zone);
      const allDay = event.startDate.isDate;
      const length = Math.max(instant(event.endDate, zone) - start, allDay ? DAY_MS : 0);
      const uid = text(component, 'uid');
      const location = text(component, 'location').slice(0, 300);
      const conference = text(component, MEETING_FIELD);
      const add = (at: number) => {
        // An event without a length still counts until the minute it starts.
        if (at + Math.max(length, 60_000) <= from || at >= to) return;
        found.push({
          key: `${uid || text(component, 'summary')} ${at}`.slice(0, 400),
          title: text(component, 'summary').slice(0, 300) || '(No title)',
          start: allDay ? dateOf(at) : new Date(at).toISOString(),
          end: allDay ? dateOf(at + length) : new Date(at + length).toISOString(),
          all_day: allDay,
          location,
          meeting: isLink(conference) ? conference : '',
        });
      };

      if (component.hasProperty('recurrence-id') || !event.isRecurring()) {
        add(start);
        continue;
      }
      const skip = changed.get(uid);
      const repeats = event.iterator();
      for (let step = 0; step < MAX_STEPS; step++) {
        const next = repeats.next() as ICAL.Time | undefined;
        if (!next) break;
        const at = instant(next, zone);
        if (at >= to) break;
        if (!skip?.has(at)) add(at);
        if (step % 200 === 199 && Date.now() > deadline) break;
      }
    } catch {
      // One broken event must not hide the others.
    }
  }
  return found.sort((a, b) => Date.parse(a.start) - Date.parse(b.start) || Number(b.all_day) - Number(a.all_day)).slice(0, MAX_EVENTS);
}
