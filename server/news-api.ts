/**
 * Articles from NewsAPI (newsapi.org). There is one key for all news widgets. It is entered in the widget dialog and
 * stays in state/newsapi.json on the server: not in widgets.yaml, not in backups, and never sent to the browser.
 * Free keys allow 100 requests a day, so answers are shared between widgets and survive a restart.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { writeFileAtomic } from './atomic.ts';
import { HttpError } from './errors.ts';
import { htmlToText } from './feed.ts';
import type { Widget } from './schema.ts';
import { FetchError, safeFetch } from './ssrf.ts';

export type NewsWidget = Extract<Widget, { type: 'news' }>;

export interface NewsArticle {
  title: string;
  link: string;
  source: string;
  published: string | null;
  snippet: string;
}

export interface NewsReport {
  /** No key is saved yet, or NewsAPI refused it. */
  needs_key: boolean;
  checked_at: string | null;
  problem: string;
  articles: NewsArticle[];
}

export interface NewsApiOptions {
  /** Tests point this at a local server. */
  base?: string;
  isAllowed?: (ip: string) => boolean;
}

const MIN_GAP_MS = 60_000; // also for a forced refresh: every request counts against the daily limit
const RETRY_MS = 10 * 60_000;
const LIMIT_PAUSE_MS = 60 * 60_000;
const KEEP_MS = 7 * 86_400_000;
const MAX_CACHED = 50;
const MAX_BYTES = 5 * 1024 * 1024;

const answerSchema = z.object({
  articles: z.array(
    z.object({
      source: z.object({ name: z.string().nullish() }).nullish(),
      title: z.string().nullish(),
      description: z.string().nullish(),
      url: z.string().nullish(),
      publishedAt: z.string().nullish(),
    }),
  ),
});
const articleSchema = z.object({ title: z.string(), link: z.string(), source: z.string(), published: z.string().nullable(), snippet: z.string() });
const cacheSchema = z.record(z.string(), z.object({ at: z.number(), articles: z.array(articleSchema) }));

interface Entry {
  articles: NewsArticle[];
  /** When the articles were read; 0 before the first answer. */
  at: number;
  triedAt: number;
  problem: string;
  busy?: Promise<void>;
}

class KeyError extends Error {}
class LimitError extends Error {}

export function toArticles(raw: unknown): NewsArticle[] {
  const seen = new Set<string>();
  return answerSchema.parse(raw).articles.flatMap(({ source, title, description, url, publishedAt }) => {
    const name = htmlToText(title ?? '').slice(0, 300);
    // Withdrawn articles stay in the answer as "[Removed]".
    if (!name || name === '[Removed]' || !url || !/^https?:\/\//i.test(url) || !URL.canParse(url) || seen.has(url)) return [];
    seen.add(url);
    const time = Date.parse(publishedAt ?? '');
    return [{ title: name, link: new URL(url).href, source: (source?.name ?? '').slice(0, 120), published: Number.isNaN(time) ? null : new Date(time).toISOString(), snippet: htmlToText(description ?? '').slice(0, 500) }];
  });
}

/** Path and parameters of the request a widget needs. */
export function newsQuery({ settings: s }: NewsWidget): string {
  const parameters =
    s.mode === 'headlines'
      ? { country: 'us', category: s.category, ...(s.query ? { q: s.query } : {}) }
      : { q: s.query, searchIn: 'title,description', sortBy: s.sort, ...(s.language ? { language: s.language } : {}) };
  return `/v2/${s.mode === 'headlines' ? 'top-headlines' : 'everything'}?${new URLSearchParams({ ...parameters, pageSize: '50' })}`;
}

export class NewsApiService {
  #keyPath: string;
  #cacheDir: string;
  #timeoutMs: () => number;
  #options: NewsApiOptions;
  #key: Promise<string> | null = null;
  #cache: Promise<Map<string, Entry>> | null = null;
  #writes: Promise<unknown> = Promise.resolve();
  #refused = false;
  #pausedUntil = 0;

  constructor(stateDir: string, cacheDir: string, timeoutMs: () => number, options: NewsApiOptions = {}) {
    this.#keyPath = join(stateDir, 'newsapi.json');
    this.#cacheDir = join(cacheDir, 'newsapi'); // a folder of its own: the feed cache deletes files it does not know
    this.#timeoutMs = timeoutMs;
    this.#options = options;
  }

  #loadKey(): Promise<string> {
    this.#key ??= readFile(this.#keyPath, 'utf8').then(
      (raw) => {
        const key = (JSON.parse(raw) as { key?: unknown }).key;
        return typeof key === 'string' ? key : '';
      },
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return '';
        throw error;
      },
    );
    this.#key.catch(() => (this.#key = null));
    return this.#key;
  }

  #loadCache(): Promise<Map<string, Entry>> {
    this.#cache ??= readFile(join(this.#cacheDir, 'articles.json'), 'utf8').then(
      (raw) => new Map(Object.entries(cacheSchema.parse(JSON.parse(raw))).map(([id, { at, articles }]) => [id, { at, articles, triedAt: at, problem: '' }])),
    ).catch(() => new Map<string, Entry>()); // missing or damaged: it is only a cache
    return this.#cache;
  }

  #saveCache(cache: Map<string, Entry>): Promise<void> {
    const run = this.#writes.then(async () => {
      const recent = [...cache].filter(([, entry]) => entry.busy || Date.now() - Math.max(entry.at, entry.triedAt) < KEEP_MS).sort((a, b) => b[1].at - a[1].at).slice(0, MAX_CACHED);
      const keep = new Set(recent.map(([id]) => id));
      for (const [id, entry] of cache) if (!keep.has(id) && !entry.busy) cache.delete(id);
      await mkdir(this.#cacheDir, { recursive: true });
      await writeFileAtomic(join(this.#cacheDir, 'articles.json'), JSON.stringify(Object.fromEntries(recent.filter(([, entry]) => entry.at).map(([id, { at, articles }]) => [id, { at, articles }]))));
    });
    this.#writes = run.catch((error: Error) => console.error(`NewsAPI cache: ${error.message}`));
    return this.#writes as Promise<void>;
  }

  async #request(path: string, key: string): Promise<unknown> {
    // The key goes into a header, so it is in no address, and no redirect is followed with it.
    const { status, body } = await safeFetch(`${this.#options.base ?? 'https://newsapi.org'}${path}`, {
      timeoutMs: this.#timeoutMs(),
      maxBytes: MAX_BYTES,
      maxRedirects: 0,
      headers: { accept: 'application/json', 'user-agent': 'KickPage/1.0', 'x-api-key': key },
      ...(this.#options.isAllowed ? { isAllowed: this.#options.isAllowed } : {}),
    });
    if (status === 401) throw new KeyError('NewsAPI does not accept this key');
    if (status === 429) throw new LimitError('The request limit of your NewsAPI key is used up. KickPage tries again in an hour.');
    if (status === 426) throw new Error('Your NewsAPI plan does not include this request');
    if (status !== 200) throw new Error(`NewsAPI answered with HTTP ${status}`);
    return JSON.parse(body.toString('utf8'));
  }

  /** Tries a key and saves it. This costs one request. */
  async setKey(key: string): Promise<void> {
    try {
      await this.#request('/v2/top-headlines/sources?country=us', key);
    } catch (error) {
      // A used-up limit still proves that the key is right.
      if (!(error instanceof LimitError)) throw new HttpError(422, error instanceof KeyError || error instanceof FetchError || /^NewsAPI|^Your/.test((error as Error).message) ? (error as Error).message : 'NewsAPI sent an unreadable answer');
    }
    await writeFileAtomic(this.#keyPath, JSON.stringify({ key }), 0o600);
    this.#key = Promise.resolve(key);
    this.#refused = false;
    this.#pausedUntil = 0;
    for (const entry of (await this.#loadCache()).values()) if (entry.problem) Object.assign(entry, { triedAt: 0, problem: '' });
  }

  /** Forgets the key once no news widget is left. */
  async prune(widgets: Widget[]): Promise<void> {
    if (widgets.some((widget) => widget.type === 'news') || !(await this.#loadKey())) return;
    await rm(this.#keyPath, { force: true });
    this.#key = Promise.resolve('');
  }

  async report(widget: NewsWidget, force = false): Promise<NewsReport> {
    const key = await this.#loadKey();
    const cache = await this.#loadCache();
    const path = newsQuery(widget);
    const id = createHash('sha256').update(path).digest('hex').slice(0, 32);
    let entry = cache.get(id);
    if (!entry) cache.set(id, (entry = { articles: [], at: 0, triedAt: 0, problem: '' }));
    const current = entry;
    const wait = force ? MIN_GAP_MS : current.problem ? RETRY_MS : widget.settings.refresh_minutes * 60_000;
    const paused = Date.now() < this.#pausedUntil;
    if (key && !this.#refused && !paused && !current.busy && Date.now() - current.triedAt >= wait) {
      current.triedAt = Date.now();
      current.busy = this.#request(path, key)
        .then(async (raw) => {
          current.articles = toArticles(raw);
          current.at = Date.now();
          current.problem = '';
        })
        .catch((error: Error) => {
          if (error instanceof KeyError) this.#refused = true;
          if (error instanceof LimitError) this.#pausedUntil = Date.now() + LIMIT_PAUSE_MS;
          // Articles from before stay on screen.
          current.problem = error instanceof SyntaxError || error instanceof z.ZodError ? 'NewsAPI sent an unreadable answer' : error.message;
        })
        .finally(() => {
          current.busy = undefined;
          return this.#saveCache(cache);
        });
    }
    await current.busy;
    const limit = Date.now() < this.#pausedUntil ? 'The request limit of your NewsAPI key is used up. KickPage tries again within an hour.' : '';
    return {
      needs_key: !key || this.#refused,
      checked_at: current.at ? new Date(current.at).toISOString() : null,
      problem: this.#refused ? 'NewsAPI does not accept the saved key any more.' : limit || current.problem,
      articles: current.articles.slice(0, widget.settings.max_articles),
    };
  }
}
