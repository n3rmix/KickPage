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

export class ReadState {
  #path: string;
  #data: ReadData | null = null;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(stateDir: string) {
    this.#path = join(stateDir, 'read.json');
  }

  async #load(): Promise<ReadData> {
    if (!this.#data) {
      try {
        const parsed: unknown = JSON.parse(await readFile(this.#path, 'utf8'));
        this.#data = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as ReadData) : {};
      } catch {
        this.#data = {}; // missing or damaged: start empty rather than refuse to run
      }
    }
    return this.#data;
  }

  /** Replaces everything, as when restoring a backup. `null` forgets all read markers. */
  replace(data: ReadData | null): Promise<void> {
    const run = this.#queue.then(async () => {
      this.#data = data ?? {};
      if (data) await writeFileAtomic(this.#path, JSON.stringify(data));
      else await rm(this.#path, { force: true });
    });
    this.#queue = run.catch(() => {});
    return run;
  }

  async readKeys(widgetId: string): Promise<Set<string>> {
    await this.#queue;
    return new Set(Object.keys((await this.#load())[widgetId] ?? {}));
  }

  /** Marks keys read or unread. `liveWidgets` lets us drop state of widgets that no longer exist. */
  mark(widgetId: string, keys: string[], read: boolean, liveWidgets: string[]): Promise<void> {
    const run = this.#queue.then(async () => {
      const data = await this.#load();
      const now = Date.now();
      const entries = (data[widgetId] ??= {});
      for (const key of keys) {
        if (read) entries[key] = now;
        else delete entries[key];
      }
      for (const id of Object.keys(data)) if (!liveWidgets.includes(id)) delete data[id];
      for (const [id, map] of Object.entries(data)) {
        for (const [key, at] of Object.entries(map)) if (now - at > MAX_AGE_MS) delete map[key];
        const keysByAge = Object.entries(map).sort((a, b) => b[1] - a[1]);
        if (keysByAge.length > MAX_PER_WIDGET) data[id] = Object.fromEntries(keysByAge.slice(0, KEEP_PER_WIDGET));
        if (!Object.keys(data[id]).length) delete data[id];
      }
      await writeFileAtomic(this.#path, JSON.stringify(data));
    });
    this.#queue = run.catch(() => {});
    return run;
  }
}

const MAX_SAVED_PER_WIDGET = 1000;

/** Saved articles, kept in state/saved.json inside the data directory. They do not expire by age. */
export class SavedState {
  #path: string;
  #data: SavedData | null = null;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(stateDir: string) {
    this.#path = join(stateDir, 'saved.json');
  }

  async #load(): Promise<SavedData> {
    if (!this.#data) {
      try {
        const parsed: unknown = JSON.parse(await readFile(this.#path, 'utf8'));
        this.#data = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as SavedData) : {};
      } catch {
        this.#data = {}; // missing or damaged: start empty rather than refuse to run
      }
    }
    return this.#data;
  }

  /** Replaces everything, as when restoring a backup. `null` forgets all saved articles. */
  replace(data: SavedData | null): Promise<void> {
    const run = this.#queue.then(async () => {
      this.#data = data ?? {};
      if (data) await writeFileAtomic(this.#path, JSON.stringify(data));
      else await rm(this.#path, { force: true });
    });
    this.#queue = run.catch(() => {});
    return run;
  }

  async list(widgetId: string): Promise<SavedEntry[]> {
    await this.#queue;
    return Object.values((await this.#load())[widgetId] ?? {}).sort((a, b) => b.saved_at - a.saved_at);
  }

  /** Adds entries to the saved list. `liveWidgets` lets us drop state of widgets that no longer exist. */
  save(widgetId: string, entries: Omit<SavedEntry, 'saved_at'>[], liveWidgets: string[]): Promise<void> {
    const run = this.#queue.then(async () => {
      const data = await this.#load();
      const now = Date.now();
      const map = (data[widgetId] ??= {});
      for (const entry of entries) map[entry.key] = { ...entry, saved_at: now };
      await this.#write(data, liveWidgets);
    });
    this.#queue = run.catch(() => {});
    return run;
  }

  remove(widgetId: string, keys: string[], liveWidgets: string[]): Promise<void> {
    const run = this.#queue.then(async () => {
      const data = await this.#load();
      const map = data[widgetId];
      if (map) for (const key of keys) delete map[key];
      await this.#write(data, liveWidgets);
    });
    this.#queue = run.catch(() => {});
    return run;
  }

  async #write(data: SavedData, liveWidgets: string[]): Promise<void> {
    for (const id of Object.keys(data)) if (!liveWidgets.includes(id)) delete data[id];
    for (const [id, map] of Object.entries(data)) {
      const newest = Object.entries(map).sort((a, b) => b[1].saved_at - a[1].saved_at);
      if (newest.length > MAX_SAVED_PER_WIDGET) data[id] = Object.fromEntries(newest.slice(0, MAX_SAVED_PER_WIDGET));
      if (!Object.keys(data[id]).length) delete data[id];
    }
    await writeFileAtomic(this.#path, JSON.stringify(data));
  }
}
