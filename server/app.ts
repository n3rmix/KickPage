/** HTTP API and static file serving. */
import fastifyStatic from '@fastify/static';
import Fastify from 'fastify';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { writeFileAtomic } from './atomic.ts';
import { HttpError } from './errors.ts';
import { parseOpml } from './feed.ts';
import { FeedService } from './feeds.ts';
import { ALL_CATEGORY, ConfigError, ID_PATTERN, WIDGET_TYPES, formatIssues, settingsSchema } from './schema.ts';
import type { ConfigBundle, Feed, Widget } from './schema.ts';
import { ConfigStore } from './store.ts';

export interface AppOptions {
  configDir: string;
  staticDir?: string;
  allowPrivate?: boolean;
  /** Optional Host header allow-list (guards against DNS rebinding). */
  allowedHosts?: string[];
  scheduler?: boolean;
}

const MAX_IMPORT = 100;
const CSP = [
  "default-src 'self'",
  "img-src 'self' data: http: https:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const patchCategory = z.strictObject({ name: z.string().optional(), icon: z.string().optional() });
const newCategory = z.strictObject({ name: z.string().trim().min(1), icon: z.string().default('') });
const idList = z.strictObject({ ids: z.array(z.string().regex(ID_PATTERN)).max(1000) });
const newWidget = z.strictObject({
  type: z.enum(WIDGET_TYPES),
  title: z.string().trim().min(1),
  category_id: z.string(),
  span: z.number().optional(),
  settings: z.record(z.string(), z.unknown()).optional(),
});
const patchWidget = z.strictObject({
  title: z.string().optional(),
  category_id: z.string().optional(),
  span: z.number().optional(),
  settings: z.record(z.string(), z.unknown()).optional(),
});
const importBody = z.strictObject({
  urls: z.string().max(100_000).default(''),
  opml: z.string().max(2_000_000).default(''),
  name: z.string().trim().max(120).default(''),
  widget_id: z.string().default(''),
  widget_title: z.string().trim().max(120).default(''),
  category_id: z.string().default(''),
  max_items: z.number().int().min(1).max(50).default(8),
});

function parseBody<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const result = schema.safeParse(value);
  if (!result.success) throw new ConfigError(formatIssues('request', result.error));
  return result.data;
}

function slugId(name: string, taken: string[]): string {
  const base =
    name
      .normalize('NFKD')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'item';
  let candidate = base;
  for (let n = 2; candidate === ALL_CATEGORY || taken.includes(candidate); n++) candidate = `${base}-${n}`;
  return candidate;
}

const widgetId = (type: string) => `${type}-${randomBytes(4).toString('hex')}`;
const nextOrder = (items: { order: number }[]) => Math.max(-1, ...items.map((i) => i.order)) + 1;
const byOrder = <T extends { order: number }>(items: T[]) => [...items].sort((a, b) => a.order - b.order);
const revisionOf = (request: FastifyRequest) => (request.headers['x-revision'] as string | undefined) || undefined;

function findWidget(data: ConfigBundle, id: string): Widget {
  const widget = data.widgets.find((w) => w.id === id);
  if (!widget) throw new HttpError(404, 'Widget not found');
  return widget;
}

const escapeAttribute = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export async function buildApp(options: AppOptions): Promise<FastifyInstance> {
  const store = new ConfigStore(options.configDir);
  await store.init();

  const feeds = new FeedService(store.cacheDir, () => ({
    timeoutMs: store.data.settings.http_timeout_seconds * 1000,
    allowPrivate: options.allowPrivate ?? false,
  }));

  const app = Fastify({ bodyLimit: 2 * 1024 * 1024 });

  app.addHook('onRequest', async (request) => {
    // The health probe is exempt: container healthchecks call it on 127.0.0.1.
    if (request.url !== '/api/health' && options.allowedHosts?.length && !options.allowedHosts.includes((request.headers.host ?? '').toLowerCase())) {
      throw new HttpError(421, 'Host not allowed (see ALLOWED_HOSTS)');
    }
    // A custom header forces a CORS preflight, which we never approve: blocks cross-site writes.
    if (!['GET', 'HEAD'].includes(request.method) && request.headers['x-kickpage'] !== '1') {
      throw new HttpError(403, 'Missing X-KickPage header');
    }
  });

  app.addHook('onSend', async (request, reply, payload) => {
    reply.header('content-security-policy', CSP);
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
    if (request.url.startsWith('/api/')) reply.header('cache-control', 'no-store');
    return payload;
  });

  app.setErrorHandler((error: Error & { statusCode?: number }, _request, reply) => {
    if (error instanceof ConfigError) return reply.code(400).send({ error: error.message });
    const status = error.statusCode ?? 500;
    if (status >= 500) console.error(error);
    return reply.code(status).send({ error: status >= 500 ? 'Internal error, see server log' : error.message });
  });

  const state = () => ({
    settings: store.data.settings,
    categories: byOrder(store.data.categories),
    widgets: byOrder(store.data.widgets),
    revision: store.revision,
    config_error: store.error,
  });

  app.get('/api/health', async () => ({ ok: true }));

  app.get('/api/state', async () => {
    await store.refresh();
    return state();
  });

  app.get('/api/revision', async () => {
    await store.refresh();
    return { revision: store.revision, config_error: store.error };
  });

  app.post('/api/reload', async () => {
    await store.refresh();
    return state();
  });

  // ---- settings -----------------------------------------------------------
  app.patch('/api/settings', async (request) => {
    const patch = parseBody(z.record(z.string(), z.unknown()), request.body);
    await store.mutate((draft) => {
      draft.settings = parseBody(settingsSchema, { ...draft.settings, ...patch });
    });
    return state();
  });

  // ---- categories ---------------------------------------------------------
  app.post('/api/categories', async (request) => {
    const body = parseBody(newCategory, request.body);
    const id = await store.mutate((draft) => {
      const newId = slugId(body.name, draft.categories.map((c) => c.id));
      draft.categories.push({ id: newId, name: body.name, icon: body.icon, order: nextOrder(draft.categories) });
      return newId;
    });
    return { ...state(), created: id };
  });

  app.patch<{ Params: { id: string } }>('/api/categories/:id', async (request) => {
    const body = parseBody(patchCategory, request.body);
    await store.mutate((draft) => {
      const category = draft.categories.find((c) => c.id === request.params.id);
      if (!category) throw new HttpError(404, 'Category not found');
      Object.assign(category, body);
    }, revisionOf(request));
    return state();
  });

  app.put('/api/categories/order', async (request) => {
    const { ids } = parseBody(idList, request.body);
    await store.mutate((draft) => {
      if (ids.length !== draft.categories.length || !draft.categories.every((c) => ids.includes(c.id))) {
        throw new HttpError(409, 'Category list changed, please reload');
      }
      for (const category of draft.categories) category.order = ids.indexOf(category.id);
    });
    return state();
  });

  app.delete<{ Params: { id: string }; Querystring: { move_to?: string; delete_widgets?: string } }>(
    '/api/categories/:id',
    async (request) => {
      const { id } = request.params;
      const { move_to: moveTo, delete_widgets: deleteWidgets } = request.query;
      await store.mutate((draft) => {
        if (!draft.categories.some((c) => c.id === id)) throw new HttpError(404, 'Category not found');
        if (draft.categories.length === 1) throw new HttpError(400, 'The last category cannot be deleted');
        const inside = byOrder(draft.widgets.filter((w) => w.category_id === id));
        if (deleteWidgets === 'true') {
          draft.widgets = draft.widgets.filter((w) => w.category_id !== id);
        } else if (inside.length) {
          if (!moveTo || moveTo === id || !draft.categories.some((c) => c.id === moveTo)) {
            throw new HttpError(400, 'Choose a category to move the widgets to');
          }
          let order = nextOrder(draft.widgets);
          for (const widget of inside) Object.assign(widget, { category_id: moveTo, order: order++ });
        }
        draft.categories = draft.categories.filter((c) => c.id !== id);
        if (draft.settings.default_category === id) draft.settings.default_category = ALL_CATEGORY;
      }, revisionOf(request));
      return state();
    },
  );

  // ---- widgets ------------------------------------------------------------
  /** New feed URLs must resolve to a parseable feed before they are saved. */
  async function checkNewFeeds(settings: unknown, known: Feed[]): Promise<void> {
    const incoming = (settings as { feeds?: { feed_url?: unknown }[] } | undefined)?.feeds;
    if (!Array.isArray(incoming)) return;
    const existing = new Set(known.map((f) => f.feed_url));
    for (const feed of incoming) {
      const url = typeof feed?.feed_url === 'string' ? feed.feed_url.trim() : '';
      if (!url || existing.has(url)) continue;
      await feeds.validate(url).catch((error: Error) => {
        throw new HttpError(422, `${url}: ${error.message}`);
      });
    }
  }

  app.post('/api/widgets', async (request) => {
    const body = parseBody(newWidget, request.body);
    if (body.type === 'rss') await checkNewFeeds(body.settings, []);
    const id = widgetId(body.type);
    await store.mutate((draft) => {
      draft.widgets.push({
        id,
        type: body.type,
        title: body.title,
        category_id: body.category_id,
        span: body.span ?? 1,
        order: nextOrder(draft.widgets),
        settings: body.settings ?? {},
      } as Widget); // validated by the store before saving
    });
    return { ...state(), created: id };
  });

  app.patch<{ Params: { id: string } }>('/api/widgets/:id', async (request) => {
    const patch = parseBody(patchWidget, request.body);
    await store.refresh();
    const current = findWidget(store.data, request.params.id);
    if (current.type === 'rss') await checkNewFeeds(patch.settings, current.settings.feeds);
    await store.mutate((draft) => {
      const widget = findWidget(draft, request.params.id);
      if (patch.category_id !== undefined && patch.category_id !== widget.category_id) {
        widget.order = nextOrder(draft.widgets); // moved widgets go to the end
      }
      Object.assign(widget, patch);
    }, revisionOf(request));
    return state();
  });

  app.delete<{ Params: { id: string } }>('/api/widgets/:id', async (request) => {
    await store.mutate((draft) => {
      findWidget(draft, request.params.id);
      draft.widgets = draft.widgets.filter((w) => w.id !== request.params.id);
    }, revisionOf(request));
    // Any notes file is left in config/notes on purpose.
    return state();
  });

  /** Reorders the listed widgets among the slots they already occupy, so hidden ones stay put. */
  app.put('/api/layout', async (request) => {
    const { ids } = parseBody(idList, request.body);
    await store.mutate((draft) => {
      const sorted = byOrder(draft.widgets);
      const moving = new Set(ids);
      if (moving.size !== ids.length || sorted.filter((w) => moving.has(w.id)).length !== ids.length) {
        throw new HttpError(409, 'Widget list changed, please reload');
      }
      let next = 0;
      sorted
        .map((widget) => (moving.has(widget.id) ? findWidget(draft, ids[next++]) : widget))
        .forEach((widget, position) => (widget.order = position));
    });
    return state();
  });

  // ---- feeds --------------------------------------------------------------
  const rssWidget = (id: string) => {
    const widget = findWidget(store.data, id);
    if (widget.type !== 'rss') throw new HttpError(400, 'Not an RSS widget');
    return widget;
  };

  async function widgetItems(id: string, force: boolean) {
    const widget = rssWidget(id);
    const results = await Promise.all(
      widget.settings.feeds.map(async (feed) => {
        const cached = force ? null : await feeds.read(feed.feed_url);
        return { feed, entry: cached ?? (await feeds.refresh(feed.feed_url)) };
      }),
    );
    const items = results
      .flatMap(({ feed, entry }) => entry.items.slice(0, feed.max_items).map((item) => ({ ...item, source: feed.name })))
      .sort((a, b) => (b.published ?? '').localeCompare(a.published ?? ''));
    return {
      feeds: results.map(({ feed, entry }) => ({
        name: feed.name,
        feed_url: feed.feed_url,
        error: entry.error,
        fetched_at: entry.fetchedAt,
      })),
      items,
    };
  }

  app.get<{ Params: { id: string } }>('/api/widgets/:id/items', async (request) => widgetItems(request.params.id, false));
  app.post<{ Params: { id: string } }>('/api/widgets/:id/refresh', async (request) => widgetItems(request.params.id, true));

  app.post('/api/feeds/import', async (request) => {
    const body = parseBody(importBody, request.body);
    await store.refresh();

    const wanted = body.urls
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((url) => ({ url, name: '' }));
    if (body.opml) {
      try {
        wanted.push(...parseOpml(body.opml));
      } catch (error) {
        throw new HttpError(400, (error as Error).message);
      }
    }
    if (!wanted.length) throw new HttpError(400, 'No feed URLs found');
    if (wanted.length > MAX_IMPORT) throw new HttpError(400, `Import at most ${MAX_IMPORT} feeds at a time`);
    if (wanted.length === 1 && body.name) wanted[0].name = body.name;

    const target = body.widget_id ? rssWidget(body.widget_id) : null;
    const seen = new Set(target?.settings.feeds.map((f) => f.feed_url));
    const failed: { url: string; error: string }[] = [];
    const candidates = wanted.filter(({ url }) => {
      if (!seen.has(url)) return seen.add(url);
      failed.push({ url, error: 'Already added' });
      return false;
    });

    const checked = await Promise.all(
      candidates.map(async ({ url, name }) => {
        try {
          const entry = await feeds.validate(url);
          const fallback = entry.title || new URL(url).hostname;
          return { name: (name || fallback).slice(0, 120), feed_url: url, max_items: body.max_items };
        } catch (error) {
          failed.push({ url, error: (error as Error).message });
          return null;
        }
      }),
    );
    const added = checked.filter((f) => f !== null);

    let target_id = target?.id ?? '';
    if (added.length) {
      await store.mutate((draft) => {
        if (target) {
          const widget = findWidget(draft, target.id);
          if (widget.type === 'rss') widget.settings.feeds.push(...added);
          return;
        }
        target_id = widgetId('rss');
        draft.widgets.push({
          id: target_id,
          type: 'rss',
          title: body.widget_title || (added.length === 1 ? added[0].name : 'Feeds'),
          category_id: body.category_id || byOrder(draft.categories)[0].id,
          span: 1,
          order: nextOrder(draft.widgets),
          settings: { feeds: added },
        });
      });
    }
    return { ...state(), added: added.map((f) => ({ name: f.name, url: f.feed_url })), failed, widget_id: target_id };
  });

  // ---- notes --------------------------------------------------------------
  const notePath = (id: string) => {
    const widget = findWidget(store.data, id);
    if (widget.type !== 'notes') throw new HttpError(400, 'Not a notes widget');
    return join(store.notesDir, `${widget.id}.md`); // id is schema-checked, so no path traversal
  };

  app.get<{ Params: { id: string } }>('/api/notes/:id', async (request) => {
    const path = notePath(request.params.id);
    const content = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    return { content };
  });

  app.put<{ Params: { id: string } }>('/api/notes/:id', async (request) => {
    const { content } = parseBody(z.strictObject({ content: z.string().max(200_000) }), request.body);
    await writeFileAtomic(notePath(request.params.id), content);
    return { ok: true };
  });

  // ---- frontend -----------------------------------------------------------
  if (options.staticDir && existsSync(join(options.staticDir, 'index.html'))) {
    const template = await readFile(join(options.staticDir, 'index.html'), 'utf8');
    // Theme attributes are set server-side so the page never flashes the wrong theme.
    const index = () => {
      const { theme, terminal_accent, scanlines, title } = store.data.settings;
      return template
        .replace('data-theme="dark"', `data-theme="${theme}" data-accent="${terminal_accent}" data-scanlines="${scanlines}"`)
        .replace(/<title>[^<]*<\/title>/, () => `<title>${escapeAttribute(title)}</title>`);
    };
    for (const url of ['/', '/index.html']) {
      app.get(url, async (_request, reply) => reply.type('text/html; charset=utf-8').send(index()));
    }
    await app.register(fastifyStatic, { root: options.staticDir, index: false, wildcard: false, globIgnore: ['index.html'] });
  }

  if (options.scheduler ?? true) {
    feeds.startScheduler(async () => {
      await store.refresh();
      const { widgets, settings } = store.data;
      return widgets.flatMap((w) =>
        w.type === 'rss'
          ? w.settings.feeds.map((f) => ({
              url: f.feed_url,
              intervalMinutes: f.refresh_interval_override ?? settings.rss_refresh_minutes,
            }))
          : [],
      );
    });
  }
  app.addHook('onClose', async () => feeds.stop());

  return app;
}
