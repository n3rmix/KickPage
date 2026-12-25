import type { Workspace } from '../../server/schema.ts';
import type { AgendaEvent } from './widgets/calendar-days.ts';
import { localDate } from './widgets/task-list.ts';

export function matchesWorkspace(w: Workspace, now: Date, events: AgendaEvent[]): boolean {
  if (!w.automatic) return false;
  const clock = [now.getHours(), now.getMinutes()].map((n) => String(n).padStart(2, '0')).join(':');
  const overnight = w.start > w.end;
  if (overnight ? clock < w.start && clock >= w.end : w.start !== w.end && (clock < w.start || clock >= w.end)) return false;
  // The part after midnight belongs to the day the interval began.
  const day = (now.getDay() + (overnight && clock < w.end ? 6 : 0)) % 7;
  if (!w.days.includes(day)) return false;
  return !w.event || events.some((event) => {
    const active = event.all_day ? event.start <= localDate(now) && localDate(now) < event.end
      : Date.parse(event.start) <= now.getTime() && now.getTime() < Date.parse(event.end);
    return active && event.title.toLowerCase().includes(w.event.toLowerCase());
  });
}
