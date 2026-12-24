/** Sorting and wording of tasks. Dates are plain dates (2026-01-31) in the time zone of the browser. */
import type { Task } from '../../../server/tasks.ts';

export function localDate(date = new Date()): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

/** Open tasks in the wanted order, and finished ones, newest first. */
export function splitTasks(tasks: Task[], sort: 'manual' | 'due'): { open: Task[]; done: Task[] } {
  const open = tasks.filter((t) => !t.done_at);
  if (sort === 'due') open.sort((a, b) => (a.due || '9999').localeCompare(b.due || '9999')); // stable, so equal dates keep their order
  return { open, done: tasks.filter((t) => t.done_at).sort((a, b) => b.done_at!.localeCompare(a.done_at!)) };
}

const parts = (date: string) => date.split('-').map(Number) as [number, number, number];

export function dueLabel(due: string, today = localDate()): { text: string; state: 'late' | 'today' | 'later' } {
  const [year, month, day] = parts(due);
  const [thisYear, thisMonth, thisDay] = parts(today);
  const days = Math.round((Date.UTC(year, month - 1, day) - Date.UTC(thisYear, thisMonth - 1, thisDay)) / 86_400_000);
  if (days === 0) return { text: 'Today', state: 'today' };
  if (days === 1) return { text: 'Tomorrow', state: 'later' };
  if (days === -1) return { text: 'Yesterday', state: 'late' };
  const text = new Intl.DateTimeFormat('en', { timeZone: 'UTC', month: 'short', day: 'numeric', ...(Math.abs(days) < 7 ? { weekday: 'short' } : {}), ...(year === thisYear ? {} : { year: 'numeric' }) }).format(Date.UTC(year, month - 1, day));
  return { text, state: days < 0 ? 'late' : 'later' };
}
