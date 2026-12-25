import { localDate } from './widgets/task-list.ts';

export function parseTask(text: string, now = new Date()) {
  const match = /(?:^|\s)(today|tomorrow|\d{4}-\d\d-\d\d)$/i.exec(text.trim());
  if (!match) return { title: text, due: '' };
  const day = match[1].toLowerCase();
  const due = /^\d/.test(day) ? day : localDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() + Number(day === 'tomorrow')));
  if (localDate(new Date(due + 'T12:00:00')) !== due) return { title: text, due: '' };
  return { title: text.trim().slice(0, match.index), due };
}

export function fuzzy(label: string, query: string) {
  const text = label.toLowerCase();
  const term = query.toLowerCase();
  if (text.includes(term)) return text.indexOf(term);
  let cursor = 0;
  for (const letter of term) {
    cursor = text.indexOf(letter, cursor) + 1;
    if (!cursor) return Infinity;
  }
  return 100 + cursor;
}
