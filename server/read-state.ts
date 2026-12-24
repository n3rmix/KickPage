/** Which feed articles you have read, kept in state/read.json inside the data directory. */
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from './atomic.ts';

export type ReadData = Record<string, Record<string, number>>;

/** A saved (starred) article: enough to show it after it leaves the feed. */
export interface SavedEntry {
  key: string;
  title: string;
  link: string;
  source: string;
  saved_at: number;
}

export type SavedData = Record<string, Record<string, SavedEntry>>;

const MAX_PER_WIDGET = 3000;
const KEEP_PER_WIDGET = 2000;
const MAX_AGE_MS = 120 * 86_400_000;

/** A JSON file with one record per widget. Changes are queued, so two at once cannot lose each other. */
class WidgetStateFile<T> {
  #path: string;
  #data: Record<string, Record<string, T>> | null = null;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(path: string) {
    this.#path = path;
  }

  /** Called while restore has exclusive access to the data directory. */
  invalidate(): void {
    this.#data = null;
  }

  async #load(): Promise<Record<string, Record<string, T>>> {
    if (!this.#data) {
      try {
        const parsed: unknown = JSON.parse(await readFile(this.#path, 'utf8'));
        this.#data = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, Record<string, T>>) : {};
      } catch {
        this.#data = {}; // missing or damaged: start empty rather than refuse to run
      }
    }
    return this.#data;
  }

  #enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.#queue.then(task);
    this.#queue = run.catch(() => {});
    return run;
  }

  /** Replaces everything, as when restoring a backup. `null` forgets it all. */
  replace(data: Record<string, Record<string, T>> | null): Promise<void> {
    return this.#enqueue(async () => {
      this.#data = data ?? {};
      if (data) await writeFileAtomic(this.#path, JSON.stringify(data));
      else await rm(this.#path, { force: true });
    });
  }

  protected async entriesOf(widgetId: string): Promise<Record<string, T>> {
    await this.#queue;
    return (await this.#load())[widgetId] ?? {};
  }

  /**
   * Changes the entries of one widget, trims every widget and saves.
   * `liveWidgets` lets us drop state of widgets that no longer exist.
   */
  protected update(
    widgetId: string,
    liveWidgets: string[],
    change: (entries: Record<string, T>) => void,
    trim: (entries: Record<string, T>) => Record<string, T>,
  ): Promise<void> {
    return this.#enqueue(async () => {
      const data = await this.#load();
      change((data[widgetId] ??= {}));
      for (const id of Object.keys(data)) {
        const kept = liveWidgets.includes(id) ? trim(data[id]) : {};
        if (Object.keys(kept).length) data[id] = kept;
        else delete data[id];
      }
      await writeFileAtomic(this.#path, JSON.stringify(data));
    });
  }
}

export class ReadState extends WidgetStateFile<number> {
  constructor(stateDir: string) {
    super(join(stateDir, 'read.json'));
  }

  async readKeys(widgetId: string): Promise<Set<string>> {
    return new Set(Object.keys(await this.entriesOf(widgetId)));
  }

  /** Marks keys read or unread. */
  mark(widgetId: string, keys: string[], read: boolean, liveWidgets: string[]): Promise<void> {
    const now = Date.now();
    return this.update(
      widgetId,
      liveWidgets,
      (entries) => {
        for (const key of keys) {
          if (read) entries[key] = now;
          else delete entries[key];
        }
      },
      (entries) => {
        const recent = Object.entries(entries).filter(([, at]) => now - at <= MAX_AGE_MS);
        if (recent.length > MAX_PER_WIDGET) recent.sort((a, b) => b[1] - a[1]).splice(KEEP_PER_WIDGET);
        return Object.fromEntries(recent);
      },
    );
  }
}

const MAX_SAVED_PER_WIDGET = 1000;

/** Saved articles, kept in state/saved.json inside the data directory. They do not expire by age. */
export class SavedState extends WidgetStateFile<SavedEntry> {
  constructor(stateDir: string) {
    super(join(stateDir, 'saved.json'));
  }

  async list(widgetId: string): Promise<SavedEntry[]> {
    return Object.values(await this.entriesOf(widgetId)).sort((a, b) => b.saved_at - a.saved_at);
  }

  save(widgetId: string, added: Omit<SavedEntry, 'saved_at'>[], liveWidgets: string[]): Promise<void> {
    const now = Date.now();
    return this.#change(widgetId, liveWidgets, (entries) => {
      for (const entry of added) entries[entry.key] = { ...entry, saved_at: now };
    });
  }

  remove(widgetId: string, keys: string[], liveWidgets: string[]): Promise<void> {
    return this.#change(widgetId, liveWidgets, (entries) => {
      for (const key of keys) delete entries[key];
    });
  }

  #change(widgetId: string, liveWidgets: string[], change: (entries: Record<string, SavedEntry>) => void): Promise<void> {
    return this.update(widgetId, liveWidgets, change, (entries) => {
      const list = Object.entries(entries);
      if (list.length <= MAX_SAVED_PER_WIDGET) return entries;
      return Object.fromEntries(list.sort((a, b) => b[1].saved_at - a[1].saved_at).slice(0, MAX_SAVED_PER_WIDGET));
    });
  }
}
