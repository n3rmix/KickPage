/** Sorts events into days, in the time zone of the browser. */
export interface AgendaEvent {
  title: string;
  /** ISO instants, or dates like 2026-01-31 for all-day events, where `end` is the day after the last one. */
  start: string;
  end: string;
  all_day: boolean;
  location: string;
  meeting: string;
  calendar: string;
  color: string;
  /** Set for events that go on after the day they are listed under. */
  last_day?: Date;
}

const midnight = (date: Date, add = 0) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + add);

/** A date without a time belongs to that day wherever you are, so it must not pass through UTC. */
function localDay(date: string): Date {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(year, month - 1, day);
}

/** The next `days` days with events, today included, and how many events did not fit into `max`. */
export function agenda(events: AgendaEvent[], days: number, max: number, now = new Date()): { groups: { day: Date; events: AgendaEvent[] }[]; more: number } {
  const today = midnight(now);
  const horizon = midnight(now, days);
  const groups = new Map<number, { day: Date; events: AgendaEvent[] }>();
  const upcoming = events
    .map((event) => ({
      event,
      start: event.all_day ? localDay(event.start) : new Date(event.start),
      end: event.all_day ? localDay(event.end) : new Date(event.end),
    }))
    // An event without a length stays for the minute in which it starts.
    .filter(({ start, end }) => Math.max(end.getTime(), start.getTime() + 60_000) > now.getTime() && start < horizon)
    .map((entry) => ({ ...entry, day: entry.start < today ? today : midnight(entry.start) }))
    .sort((a, b) => a.day.getTime() - b.day.getTime() || Number(b.event.all_day) - Number(a.event.all_day) || a.start.getTime() - b.start.getTime());
  for (const { event, start, end, day } of upcoming.slice(0, max)) {
    // Ending at midnight means ending with the day before.
    const last = midnight(new Date(Math.max(end.getTime() - 1, start.getTime())));
    if (!groups.has(day.getTime())) groups.set(day.getTime(), { day, events: [] });
    groups.get(day.getTime())!.events.push(last > day ? { ...event, last_day: last } : event);
  }
  return { groups: [...groups.values()], more: Math.max(0, upcoming.length - max) };
}

const named = new Intl.DateTimeFormat('en', { weekday: 'short', month: 'short', day: 'numeric' });
export function dayLabel(day: Date, now = new Date()): string {
  if (day.getTime() === midnight(now).getTime()) return 'Today';
  if (day.getTime() === midnight(now, 1).getTime()) return 'Tomorrow';
  return named.format(day);
}
