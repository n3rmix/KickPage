/** Fetches feeds, caches them in the data directory's cache folder and refreshes them in the background. */
import { createHash } from 'node:crypto';
import { readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from './atomic.ts';
import { decodeBody, parseFeed } from './feed.ts';
import type { FeedItem } from './feed.ts';
import { FetchError, safeFetch } from './ssrf.ts';

export interface CacheEntry {
  url: string;
  title: string;
  items: FeedItem[];
  fetchedAt: string | null;
  attemptedAt: string;
  error: string | null;
  etag?: string;
  lastModified?: string;
}

interface FeedOptions {
  timeoutMs: number;
  allowPrivate: boolean;
}

const MAX_PARALLEL = 4;
const ACCEPT = 'application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.9, */*;q=0.5';
/** How often the scheduler deletes cache files of feeds that no widget uses any more. */
const PRUNE_EVERY_MS = 60 * 60_000;

export class FeedService {
  #dir: string;
  #options: () => FeedOptions;
  #memory = new Map<string, CacheEntry>();
  #inflight = new Map<string, Promise<CacheEntry>>();
  #running = 0;
  #waiting: (() => void)[] = [];
  #timer: NodeJS.Timeout | undefined;

  constructor(cacheDir: string, options: () => FeedOptions) {
    this.#dir = cacheDir;
    this.#options = options;
  }

  #filename(url: string): string {
    return `${createHash('sha256').update(url).digest('hex').slice(0, 32)}.json`;
  }

  #path(url: string): string {
    return join(this.#dir, this.#filename(url));
  }

  /** Removes cache files of feeds that no widget uses any more. The cache is disposable, so a removed feed refetches later. */
  async prune(activeUrls: Iterable<string>): Promise<number> {
    const keep = new Set<string>();
    for (const url of activeUrls) keep.add(this.#filename(url));
    let names: string[];
    try {
      names = await readdir(this.#dir);
    } catch {
      return 0; // no cache folder yet
    }
    let removed = 0;
    for (const name of names) {
      if (!name.endsWith('.json') || name.startsWith('.') || keep.has(name)) continue;
      try {
        await rm(join(this.#dir, name), { force: true });
        removed++;
      } catch {
        // Cache is disposable: leave the file and try again next time.
      }
    }
    for (const url of [...this.#memory.keys()]) if (!keep.has(this.#filename(url))) this.#memory.delete(url);
    return removed;
  }

  async read(url: string): Promise<CacheEntry | null> {
    const cached = this.#memory.get(url);
    if (cached) return cached;
    try {
      const entry = JSON.parse(await readFile(this.#path(url), 'utf8')) as CacheEntry;
      if (entry.url !== url || !Array.isArray(entry.items)) return null;
      this.#memory.set(url, entry);
      return entry;
    } catch {
      return null; // missing or unreadable cache is simply refetched
    }
  }

  /** Fetches one feed. Failures are recorded on the entry and older items are kept. */
  refresh(url: string): Promise<CacheEntry> {
    let pending = this.#inflight.get(url);
    if (!pending) {
      pending = this.#limit(() => this.#update(url)).finally(() => this.#inflight.delete(url));
      this.#inflight.set(url, pending);
    }
    return pending;
  }

  /** Like refresh, but throws instead of recording a failure. Used before adding a feed. */
  validate(url: string): Promise<CacheEntry> {
    return this.#limit(async () => {
      const entry = await this.#download(url, null);
      await this.#save(entry);
      return entry;
    });
  }

  async isDue(url: string, intervalMinutes: number): Promise<boolean> {
    const entry = await this.read(url);
    return !entry || Date.now() - Date.parse(entry.attemptedAt) >= intervalMinutes * 60_000;
  }

  startScheduler(sources: () => Promise<{ url: string; intervalMinutes: number }[]>, everyMs = 30_000): void {
    let busy = false;
    let lastPrune = 0; // so the first tick also removes stale cache files left from an earlier run
    const tick = async () => {
      if (busy) return;
      busy = true;
      try {
        const list = await sources();
        if (Date.now() - lastPrune >= PRUNE_EVERY_MS) {
          lastPrune = Date.now();
          await this.prune(list.map((source) => source.url));
        }
        const due: string[] = [];
        for (const source of list) {
          if (await this.isDue(source.url, source.intervalMinutes)) due.push(source.url);
        }
        await Promise.all(due.map((url) => this.refresh(url)));
      } catch (error) {
        console.error('Feed refresh failed:', (error as Error).message);
      } finally {
        busy = false;
      }
    };
    this.#timer = setInterval(tick, everyMs);
    this.#timer.unref();
    void tick();
  }

  stop(): void {
    clearInterval(this.#timer);
  }

  async #update(url: string): Promise<CacheEntry> {
    const previous = await this.read(url);
    let entry: CacheEntry;
    try {
      entry = await this.#download(url, previous);
    } catch (error) {
      entry = {
        url,
        title: previous?.title ?? '',
        items: previous?.items ?? [],
        fetchedAt: previous?.fetchedAt ?? null,
        attemptedAt: new Date().toISOString(),
        error: (error as Error).message,
        // Still valid for the items kept above, so the next try can be answered with a short 304.
        etag: previous?.etag,
        lastModified: previous?.lastModified,
      };
    }
    await this.#save(entry);
    return entry;
  }

  async #download(url: string, previous: CacheEntry | null): Promise<CacheEntry> {
    const headers: Record<string, string> = { accept: ACCEPT };
    if (previous?.etag) headers['if-none-match'] = previous.etag;
    if (previous?.lastModified) headers['if-modified-since'] = previous.lastModified;

    const response = await safeFetch(url, { ...this.#options(), headers });
    const now = new Date().toISOString();
    if (response.status === 304 && previous) {
      return { ...previous, fetchedAt: now, attemptedAt: now, error: null };
    }
    if (response.status < 200 || response.status >= 300) {
      throw new FetchError(`Server answered HTTP ${response.status}`);
    }
    const feed = parseFeed(decodeBody(response.body, response.headers['content-type']), response.url);
    return {
      url,
      title: feed.title,
      items: feed.items,
      fetchedAt: now,
      attemptedAt: now,
      error: null,
      etag: response.headers.etag,
      lastModified: response.headers['last-modified'],
    };
  }

  async #save(entry: CacheEntry): Promise<void> {
    this.#memory.set(entry.url, entry);
    // The cache is disposable: a full or read-only disk must not break the page.
    await writeFileAtomic(this.#path(entry.url), JSON.stringify(entry)).catch((error: Error) =>
      console.error('Could not write feed cache:', error.message),
    );
  }

  async #limit<T>(task: () => Promise<T>): Promise<T> {
    while (this.#running >= MAX_PARALLEL) await new Promise<void>((resolve) => this.#waiting.push(resolve));
    this.#running++;
    try {
      return await task();
    } finally {
      this.#running--;
      this.#waiting.shift()?.();
    }
  }
}
