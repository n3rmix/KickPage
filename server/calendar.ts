/**
 * Upcoming events for the calendar widget, read from the "secret address in iCal format" of Google calendars.
 * Whoever has such an address can read the calendar. So the addresses stay in state/calendars.json on the server:
 * they are not in widgets.yaml, not in backups, not in error messages, and never go to the browser.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from './atomic.ts';
import { HttpError } from './errors.ts';
import { calendarName, eventsBetween, parseCalendar } from './ical.ts';
import type { CalendarEvent } from './ical.ts';
import { MAX_CALENDAR_DAYS } from './schema.ts';
import type { Widget } from './schema.ts';
import { safeFetch } from './ssrf.ts';

export type CalendarWidget = Extract<Widget, { type: 'calendar' }>;

export interface CalendarReport {
  /** The oldest answer among the calendars. Null when none has answered yet. */
  checked_at: string | null;
  events: (CalendarEvent & { calendar: string; color: string })[];
  problems: { calendar: string; message: string }[];
}

export interface CalendarOptions {
  /** Where the addresses must point. Tests use a local server. */
  origin?: string;
  isAllowed?: (ip: string) => boolean;
}

const FRESH_MS = 10 * 60_000;
const RETRY_MS = 60_000;
const MIN_GAP_MS = 5000; // a forced refresh cannot hammer Google
const MAX_BYTES = 10 * 1024 * 1024;
const DAY_MS = 86_400_000;

interface Entry {
  url: string;
  events: CalendarEvent[];
  /** When the events were read; 0 before the first answer. */
  readAt: number;
  triedAt: number;
  problem: string;
  busy?: Promise<void>;
}

export class CalendarService {
  #path: string;
  #timeoutMs: () => number;
  #options: CalendarOptions;
  #urls: Promise<Map<string, string>> | null = null;
  #queue: Promise<unknown> = Promise.resolve();
  #cache = new Map<string, Entry>();

  constructor(stateDir: string, timeoutMs: () => number, options: CalendarOptions = {}) {
    this.#path = join(stateDir, 'calendars.json');
    this.#timeoutMs = timeoutMs;
    this.#options = options;
  }

  #load(): Promise<Map<string, string>> {
    this.#urls ??= readFile(this.#path, 'utf8').then(
      (raw) => {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        return new Map(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
      },
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return new Map();
        throw error;
      },
    );
    // A file that cannot be read is tried again, and never overwritten with an empty one.
    this.#urls.catch(() => (this.#urls = null));
    return this.#urls;
  }

  #change(edit: (urls: Map<string, string>) => boolean): Promise<void> {
    const run = this.#queue.then(async () => {
      const next = new Map(await this.#load());
      if (!edit(next)) return;
      await writeFileAtomic(this.#path, JSON.stringify(Object.fromEntries(next)), 0o600);
      this.#urls = Promise.resolve(next);
    });
    this.#queue = run.catch(() => {});
    return run;
  }

  /** Checks that an address is a Google calendar that answers. Returns the calendar's own name. */
  async check(address: string): Promise<{ url: string; name: string }> {
    const origin = this.#options.origin ?? 'https://calendar.google.com';
    let url: URL | null = null;
    try {
      url = new URL(address.trim().replace(/^webcal:/i, 'https:'));
    } catch {
      // Reported below.
    }
    if (url?.origin !== origin || !/^\/calendar\/ical\/.+\.ics$/.test(url.pathname)) {
      throw new HttpError(422, 'That is not an iCal address of Google Calendar. It starts with https://calendar.google.com/calendar/ical/ and ends with .ics.');
    }
    try {
      return { url: url.href, name: calendarName(await this.#read(url.href)) };
    } catch (error) {
      throw new HttpError(422, (error as Error).message);
    }
  }

  save(calendarId: string, url: string): Promise<void> {
    return this.#change((urls) => urls.get(calendarId) !== url && Boolean(urls.set(calendarId, url)));
  }

  /** Forgets the addresses of calendars that are in no widget any more. */
  prune(widgets: Widget[]): Promise<void> {
    const used = new Set(widgets.flatMap((widget) => (widget.type === 'calendar' ? widget.settings.calendars.map((calendar) => calendar.id) : [])));
    for (const id of this.#cache.keys()) if (!used.has(id)) this.#cache.delete(id);
    return this.#change((urls) => [...urls.keys()].filter((id) => !used.has(id) && urls.delete(id)).length > 0);
  }

  async #read(url: string) {
    // Google answers directly. Not following redirects keeps the address from going anywhere else.
    const { status, body } = await safeFetch(url, {
      timeoutMs: this.#timeoutMs(),
      maxBytes: MAX_BYTES,
      maxRedirects: 0,
      headers: { accept: 'text/calendar', 'user-agent': 'KickPage/1.0' },
      ...(this.#options.isAllowed ? { isAllowed: this.#options.isAllowed } : {}),
    });
    if (status === 404 || status === 403) throw new Error('Google does not know this address (any more). Copy the secret address in iCal format again.');
    if (status !== 200) throw new Error(`Google Calendar answered with HTTP ${status}`);
    return parseCalendar(body.toString('utf8'));
  }

  async #refresh(id: string, url: string, force: boolean): Promise<Entry> {
    let entry = this.#cache.get(id);
    if (entry?.url !== url) this.#cache.set(id, (entry = { url, events: [], readAt: 0, triedAt: 0, problem: '' }));
    const current = entry;
    const wait = force ? MIN_GAP_MS : current.problem ? RETRY_MS : FRESH_MS;
    if (!current.busy && Date.now() - current.triedAt >= wait) {
      current.triedAt = Date.now();
      current.busy = this.#read(url)
        .then((root) => {
          const now = Date.now();
          // A day more on both sides: "today" depends on where the reader is.
          current.events = eventsBetween(root, now - DAY_MS, now + (MAX_CALENDAR_DAYS + 1) * DAY_MS);
          current.readAt = now;
          current.problem = '';
        })
        .catch((error: Error) => void (current.problem = error.message)) // the events read before stay
        .finally(() => (current.busy = undefined));
    }
    await current.busy;
    return current;
  }

  async report(widget: CalendarWidget, force = false): Promise<CalendarReport> {
    const urls = await this.#load();
    const report: CalendarReport = { checked_at: null, events: [], problems: [] };
    const read: number[] = [];
    const seen = new Set<string>();
    const horizon = Date.now() + (widget.settings.days + 1) * DAY_MS;
    const entries = await Promise.all(
      widget.settings.calendars.map(async (calendar) => {
        const url = urls.get(calendar.id);
        return { calendar, entry: url ? await this.#refresh(calendar.id, url, force) : null };
      }),
    );
    for (const { calendar, entry } of entries) {
      const problem = entry ? entry.problem : 'The address of this calendar is not saved here. Backups leave it out; add it again in edit mode.';
      if (problem) report.problems.push({ calendar: calendar.name, message: problem });
      if (entry?.readAt) read.push(entry.readAt);
      for (const event of entry?.events ?? []) {
        // An event you share with yourself is in both calendars; the first one shows it.
        if (Date.parse(event.start) >= horizon || seen.has(event.key)) continue;
        seen.add(event.key);
        report.events.push({ ...event, calendar: calendar.name, color: calendar.color });
      }
    }
    if (read.length) report.checked_at = new Date(Math.min(...read)).toISOString();
    report.events.sort((a, b) => Date.parse(a.start) - Date.parse(b.start) || Number(b.all_day) - Number(a.all_day));
    return report;
  }
}
