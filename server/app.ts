/** HTTP API and static file serving. */
import fastifyStatic from '@fastify/static';
import Fastify from 'fastify';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { writeFileAtomic } from './atomic.ts';
import { MAX_BACKGROUND_BYTES, backgroundName, detectImage, mimeOfBackground, readBackground, removeBackgroundFiles, writeBackground } from './background.ts';
import { SESSION_COOKIE, createAuth, readCookie } from './auth.ts';
import type { AuthOptions } from './auth.ts';
import { HttpError } from './errors.ts';
import { parseOpml } from './feed.ts';
import { registerDataRoutes } from './data-routes.ts';
import { FeedService } from './feeds.ts';
import { checkLinks } from './link-check.ts';
import { findNotes } from './note-search.ts';
import { OPENROUTER_REFRESH_MS, OpenRouterService } from './openrouter.ts';
import { ReadState, SavedState } from './read-state.ts';
import { StatusService, addressPolicy } from './status.ts';
import { applyRules } from './watch.ts';
import { byOrder, findWidget, nextOrder, parseBody, revisionOf, slugId, widgetId } from './helpers.ts';
import { ALL_CATEGORY, CATEGORY_COLORS, ConfigError, ID_PATTERN, WIDGET_TYPES, settingsSchema } from './schema.ts';
import type { Feed, Widget } from './schema.ts';
import { ConfigStore } from './store.ts';

export interface AppOptions {
  configDir: string;
  staticDir?: string;
  allowPrivate?: boolean;
  /** Optional Host header allow-list (guards against DNS rebinding). */
  allowedHosts?: string[];
  scheduler?: boolean;
  /** Enables the login when a password or hash is given. */
  auth?: AuthOptions;
  /** Extra networks the status widget may check, e.g. ["192.168.0.0/16"]. Public addresses are always allowed. */
  statusAllow?: string[];
  /** Believe X-Forwarded-For/-Proto from a reverse proxy (login rate limit, Secure cookie). */
  trustProxy?: boolean;
  /** OpenRouter API key for the openrouter widget (OPENROUTER_API_KEY). */
  openRouterKey?: string;
  /** Overrides the OpenRouter API root. Tests point this at a local server. */
  openrouterBase?: string;
  /** Overrides the 60 second OpenRouter credits refresh. Tests use a short delay. */
  openrouterRefreshMs?: number;
}

const MAX_IMPORT = 100;
const PUBLIC_API = new Set(['/api/health', '/api/auth/status', '/api/login', '/api/logout']);
const CSP = [
  "default-src 'self'",
  "img-src 'self' data: http: https:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const patchCategory = z.strictObject({ name: z.string().optional(), icon: z.string().optional(), color: z.enum(CATEGORY_COLORS).optional() });
const newCategory = z.strictObject({ name: z.string().trim().min(1), icon: z.string().default(''), color: z.enum(CATEGORY_COLORS).default('orange') });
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

const escapeAttribute = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export async function buildApp(options: AppOptions): Promise<FastifyInstance> {
  const store = new ConfigStore(options.configDir);
  await store.init();

  const feeds = new FeedService(store.cacheDir, () => ({
    timeoutMs: store.data.settings.http_timeout_seconds * 1000,
    allowPrivate: options.allowPrivate ?? false,
  }));

  const auth = createAuth(options.auth);
  const readState = new ReadState(store.stateDir);
  const savedState = new SavedState(store.stateDir);
  const statusService = new StatusService(addressPolicy(options.statusAllow ?? []));
  const openRouter = new OpenRouterService({
    apiKey: options.openRouterKey,
    ...(options.openrouterBase ? { baseUrl: options.openrouterBase, isAllowed: () => true } : {}),
    ...(options.openrouterRefreshMs === undefined ? {} : { refreshMs: options.openrouterRefreshMs }),
  });
  const app = Fastify({ bodyLimit: 6 * 1024 * 1024, trustProxy: options.trustProxy ?? false });
  const authed = (request: FastifyRequest) => !auth || auth.valid(readCookie(request.headers.cookie, SESSION_COOKIE));

  app.addHook('onRequest', async (request) => {
    // The health probe is exempt: container healthchecks call it on 127.0.0.1.
    if (request.url !== '/api/health' && options.allowedHosts?.length && !options.allowedHosts.includes((request.headers.host ?? '').toLowerCase())) {
      throw new HttpError(421, 'Host not allowed (see ALLOWED_HOSTS)');
    }
    // A custom header forces a CORS preflight, which we never approve: blocks cross-site writes.
    if (!['GET', 'HEAD'].includes(request.method) && request.headers['x-kickpage'] !== '1') {
      throw new HttpError(403, 'Missing X-KickPage header');
    }
    if (auth && request.url.startsWith('/api/') && !PUBLIC_API.has(request.url.split('?')[0]) && !authed(request)) {
      throw new HttpError(401, 'Login required');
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

  // ---- login --------------------------------------------------------------
  app.get('/api/auth/status', async (request) => ({ required: auth !== null, authenticated: authed(request) }));

  app.post('/api/login', async (request, reply) => {
    if (!auth) return { ok: true };
    const { password } = parseBody(z.strictObject({ password: z.string().max(1000) }), request.body);
    const wait = auth.limiter.retryAfter(request.ip);
    if (wait) {
      reply.header('retry-after', wait);
      throw new HttpError(429, `Too many wrong passwords. Try again in ${Math.ceil(wait / 60)} minute(s).`);
    }
    if (!(await auth.checkPassword(password))) {
      auth.limiter.fail(request.ip);
      throw new HttpError(401, 'Wrong password');
    }
    auth.limiter.succeed(request.ip);
    reply.header('set-cookie', auth.cookie(auth.issue(), request.protocol === 'https'));
    return { ok: true };
  });

  app.post('/api/logout', async (request, reply) => {
    if (auth) reply.header('set-cookie', auth.clearCookie(request.protocol === 'https'));
    return { ok: true };
  });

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

  // ---- background image ---------------------------------------------------
  // Image uploads are sent as the raw request body (not JSON), so they get their own size limit.
  app.addContentTypeParser(/^image\//, { parseAs: 'buffer', bodyLimit: MAX_BACKGROUND_BYTES }, (_request, body, done) => done(null, body));

  // Two slots share the same folder: the main image (dark themes) and an optional image for light themes.
  const backgroundSlots = [
    ['/api/background', 'background_image'],
    ['/api/background/light', 'background_image_light'],
  ] as const;

  for (const [url, key] of backgroundSlots) {
    const referenced = () => [store.data.settings.background_image, store.data.settings.background_image_light].filter(Boolean);

    app.get(url, async (_request, reply) => {
      await store.refresh();
      const name = store.data.settings[key];
      if (!name) throw new HttpError(404, 'No background image is set');
      const image = await readBackground(store, name);
      if (!image) throw new HttpError(404, 'The background image file is missing. Upload it again in Settings.');
      return reply.header('content-type', mimeOfBackground(name)).send(image);
    });

    app.post(url, { bodyLimit: MAX_BACKGROUND_BYTES }, async (request) => {
      if (!Buffer.isBuffer(request.body) || !request.body.length) {
        throw new HttpError(400, 'Send the image as the request body with an image content type.');
      }
      const kind = detectImage(request.body);
      if (!kind) throw new HttpError(400, 'That file is not a PNG, JPG, WebP or GIF image.');
      const name = backgroundName(request.body, kind.ext);
      await writeBackground(store, name, request.body);
      try {
        await store.mutate((draft) => {
          draft.settings[key] = name;
        });
      } catch (error) {
        await removeBackgroundFiles(store, referenced()).catch(() => {});
        throw error;
      }
      await removeBackgroundFiles(store, referenced());
      return state();
    });

    app.delete(url, async () => {
      await store.mutate((draft) => {
        draft.settings[key] = '';
      });
      await removeBackgroundFiles(store, referenced());
      return state();
    });
  }

  // ---- categories ---------------------------------------------------------
  app.post('/api/categories', async (request) => {
    const body = parseBody(newCategory, request.body);
    const id = await store.mutate((draft) => {
      const newId = slugId(body.name, draft.categories.map((c) => c.id));
      draft.categories.push({ id: newId, name: body.name, icon: body.icon, color: body.color, order: nextOrder(draft.categories) });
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
      const { settings, ...rest } = patch;
      Object.assign(widget, rest);
      if (settings) widget.settings = { ...widget.settings, ...settings } as typeof widget.settings;
    }, revisionOf(request));
    return state();
  });

  app.delete<{ Params: { id: string } }>('/api/widgets/:id', async (request) => {
    await store.mutate((draft) => {
      findWidget(draft, request.params.id);
      draft.widgets = draft.widgets.filter((w) => w.id !== request.params.id);
    }, revisionOf(request));
    // Any notes file is left in the notes folder on purpose.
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

  const itemKey = (feedUrl: string, itemId: string) => createHash('sha1').update(`${feedUrl}\0${itemId}`).digest('hex').slice(0, 16);

  async function loadFeedItems(id: string, force: boolean) {
    const widget = rssWidget(id);
    const results = await Promise.all(
      widget.settings.feeds.map(async (feed) => {
        const cached = force ? null : await feeds.read(feed.feed_url);
        return { feed, entry: cached ?? (await feeds.refresh(feed.feed_url)) };
      }),
    );

    const read = await readState.readKeys(widget.id);
    const perFeed = results.map(({ feed, entry }) =>
      entry.items.map((item) => {
        const key = itemKey(feed.feed_url, item.id);
        return { ...item, source: feed.name, key, read: read.has(key) };
      }),
    );
    return { widget, results, perFeed };
  }

  async function widgetItems(id: string, force: boolean) {
    const { widget, results, perFeed } = await loadFeedItems(id, force);
    const { hide_read: hideRead } = widget.settings;
    const rules = [...store.data.settings.watchlist_rules, ...widget.settings.rules];
    const verdict = applyRules(perFeed.flat(), rules);
    const savedItems = await savedState.list(widget.id);
    const savedKeys = new Set(savedItems.map((entry) => entry.key));

    // Rules and "hide read" run before the per-feed limit, so hidden articles do not leave gaps.
    let offset = 0;
    let hiddenByRules = 0;
    const items = perFeed
      .flatMap((list, f) => {
        const shown: ((typeof list)[number] & { matches: string[]; saved: boolean })[] = [];
        list.forEach((item, i) => {
          if (shown.length >= results[f].feed.max_items) return;
          if (verdict.hidden[offset + i]) return void hiddenByRules++;
          if (hideRead && item.read) return;
          shown.push({ ...item, matches: verdict.hits[offset + i], saved: savedKeys.has(item.key) });
        });
        offset += list.length;
        return shown;
      })
      .sort((a, b) => (b.published ?? '').localeCompare(a.published ?? ''));

    return {
      feeds: results.map(({ feed, entry }) => ({
        name: feed.name,
        feed_url: feed.feed_url,
        error: entry.error,
        fetched_at: entry.fetchedAt,
      })),
      items,
      unread: items.filter((item) => !item.read).length,
      hidden: hiddenByRules,
      broken_rules: verdict.broken,
      saved_items: savedItems,
    };
  }

  app.get<{ Params: { id: string } }>('/api/widgets/:id/items', async (request) => widgetItems(request.params.id, false));
  app.post<{ Params: { id: string } }>('/api/widgets/:id/refresh', async (request) => widgetItems(request.params.id, true));

  app.get<{ Params: { id: string }; Querystring: { force?: string } }>('/api/widgets/:id/status', async (request) => {
    const widget = findWidget(store.data, request.params.id);
    if (widget.type !== 'status') throw new HttpError(400, 'Not a status widget');
    return statusService.get(widget.id, widget.settings, request.query.force === '1');
  });

  app.get<{ Params: { id: string }; Querystring: { force?: string } }>('/api/widgets/:id/credits', async (request) => {
    const widget = findWidget(store.data, request.params.id);
    if (widget.type !== 'openrouter') throw new HttpError(400, 'Not an OpenRouter widget');
    return openRouter.get(widget.id, request.query.force === '1');
  });

  const readBody = z.strictObject({ keys: z.array(z.string().regex(/^[a-f0-9]{16}$/)).max(500), read: z.boolean() });
  const liveWidgets = () => store.data.widgets.map((w) => w.id);

  app.post<{ Params: { id: string } }>('/api/widgets/:id/read', async (request) => {
    const { keys, read } = parseBody(readBody, request.body);
    await readState.mark(rssWidget(request.params.id).id, keys, read, liveWidgets());
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/widgets/:id/read-all', async (request) => {
    const { items } = await widgetItems(request.params.id, false);
    await readState.mark(request.params.id, items.map((item) => item.key), true, liveWidgets());
    return widgetItems(request.params.id, false);
  });

  const saveBody = z.strictObject({ keys: z.array(z.string().regex(/^[a-f0-9]{16}$/)).max(500), saved: z.boolean() });

  /** Saves or unsaves articles. The server keeps the title and link, so a saved article shows without its feed. */
  app.post<{ Params: { id: string } }>('/api/widgets/:id/save', async (request) => {
    const { keys, saved } = parseBody(saveBody, request.body);
    const id = rssWidget(request.params.id).id;
    if (saved) {
      const { perFeed } = await loadFeedItems(id, false);
      const wanted = new Set(keys);
      const entries = perFeed
        .flat()
        .filter((item) => wanted.has(item.key))
        .map((item) => ({ key: item.key, title: item.title, link: item.link, source: item.source }));
      await savedState.save(id, entries, liveWidgets());
    } else {
      await savedState.remove(id, keys, liveWidgets());
    }
    return widgetItems(id, false);
  });

  // ---- bookmarks ----------------------------------------------------------
  /** Checks the links of one bookmarks widget for dead targets. */
  app.post('/api/bookmarks/check', async (request) => {
    const { widget_id: widgetIdValue } = parseBody(z.strictObject({ widget_id: z.string().regex(ID_PATTERN) }), request.body);
    await store.refresh();
    const widget = findWidget(store.data, widgetIdValue);
    if (widget.type !== 'bookmarks') throw new HttpError(400, 'Not a bookmarks widget');
    const results = await checkLinks(widget.settings.links.map((link) => link.url), {
      timeoutMs: store.data.settings.http_timeout_seconds * 1000,
      allowPrivate: options.allowPrivate ?? false,
    });
    return { results };
  });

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
          settings: { feeds: added, rules: [], hide_read: false },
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

  app.get('/api/notes/search', async (request) => {
    const raw = (request.query as { q?: unknown }).q;
    const query = typeof raw === 'string' ? raw.trim().slice(0, 200) : '';
    if (!query) return { results: [] };
    await store.refresh();
    const notes = store.data.widgets.filter((widget) => widget.type === 'notes');
    const docs = await Promise.all(
      notes.map(async (widget) => {
        const content = await readFile(join(store.notesDir, `${widget.id}.md`), 'utf8').catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return '';
          throw error;
        });
        return { id: widget.id, title: widget.title, content };
      }),
    );
    return { results: findNotes(docs, query) };
  });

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

  registerDataRoutes(app, store, state, readState, savedState);

  // ---- frontend -----------------------------------------------------------
  if (options.staticDir && existsSync(join(options.staticDir, 'index.html'))) {
    const template = await readFile(join(options.staticDir, 'index.html'), 'utf8');
    // Theme attributes are set server-side so the page never flashes the wrong theme.
    const index = (signedIn: boolean) => {
      // Visitors who are not signed in get neutral defaults instead of your settings.
      const { theme, terminal_accent, scanlines, title } = signedIn
        ? store.data.settings
        : { theme: 'dark', terminal_accent: 'green', scanlines: false, title: 'KickPage' };
      return template
        .replace('data-theme="dark"', `data-theme="${theme}" data-accent="${terminal_accent}" data-scanlines="${scanlines}"`)
        .replace(/<title>[^<]*<\/title>/, () => `<title>${escapeAttribute(title)}</title>`);
    };
    for (const url of ['/', '/index.html']) {
      app.get(url, async (request, reply) => reply.type('text/html; charset=utf-8').send(index(authed(request))));
    }
    await app.register(fastifyStatic, { root: options.staticDir, index: false, wildcard: false, globIgnore: ['index.html'] });
  }

  let creditsTimer: NodeJS.Timeout | undefined;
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
    // Refresh OpenRouter credits on the server every 60 seconds. The widget polls the cache and shows new numbers.
    creditsTimer = setInterval(() => {
      for (const widget of store.data.widgets) {
        if (widget.type !== 'openrouter') continue;
        // Errors are kept for the next browser request, which shows them on the widget.
        void openRouter.get(widget.id).catch(() => {});
      }
    }, options.openrouterRefreshMs ?? OPENROUTER_REFRESH_MS);
    creditsTimer.unref();
  }
  app.addHook('onClose', async () => {
    feeds.stop();
    if (creditsTimer) clearInterval(creditsTimer);
  });

  return app;
}
