/** Due dates of tasks. They are plain dates like 2026-01-31, so no time zone can shift them. */
export const REPEATS = ['', 'daily', 'weekdays', 'weekly', 'monthly', 'yearly'] as const;
export type Repeat = (typeof REPEATS)[number];

const DAY_MS = 86_400_000;
const text = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Months later, on the same day of the month or on its last day when it is shorter. */
function addMonths(date: string, months: number): string {
  const [year, month, day] = date.split('-').map(Number);
  const last = new Date(Date.UTC(year, month + months, 0)).getUTCDate();
  return text(Date.UTC(year, month - 1 + months, Math.min(day, last)));
}

/**
 * The next due date of a repeating task: after `due`, and after `today`, so nothing missed piles up.
 * `anchor` is the date the user chose. Counting from there brings a task of the 31st back to the 31st after February.
 */
export function nextDue(repeat: Exclude<Repeat, ''>, anchor: string, due: string, today: string): string {
  const after = due > today ? due : today;
  if (repeat === 'monthly' || repeat === 'yearly') {
    const step = repeat === 'monthly' ? 1 : 12;
    const [fromYear, fromMonth] = anchor.split('-').map(Number);
    const [toYear, toMonth] = after.split('-').map(Number);
    let count = Math.max(0, Math.floor(((toYear - fromYear) * 12 + toMonth - fromMonth) / step));
    while (addMonths(anchor, count * step) <= after) count++;
    return addMonths(anchor, count * step);
  }
  const start = Date.parse(anchor);
  const step = repeat === 'weekly' ? 7 : 1;
  let next = start + Math.max(0, Math.floor((Date.parse(after) - start) / DAY_MS / step) + 1) * step * DAY_MS;
  while (repeat === 'weekdays' && [0, 6].includes(new Date(next).getUTCDay())) next += DAY_MS;
  return text(next);
}
