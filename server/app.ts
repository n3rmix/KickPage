/** HTTP API and static file serving. */
import fastifyStatic from '@fastify/static';
import Fastify from 'fastify';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { SESSION_COOKIE, createAuth, readCookie } from './auth.ts';
import type { AuthOptions } from './auth.ts';
import { ArticleService } from './articles.ts';
import { BriefingService } from './briefing.ts';
import { CalendarService } from './calendar.ts';
import type { CalendarOptions } from './calendar.ts';
import { CveService } from './cve.ts';
import type { CveOptions } from './cve.ts';
import { HttpError } from './errors.ts';
import { registerDataRoutes } from './data-routes.ts';
import { registerPulse } from './pulse.ts';
import { DataGate } from './data-gate.ts';
import { recoverRestore } from './restore-transaction.ts';
import { FeedService } from './feeds.ts';
import { NewsApiService } from './news-api.ts';
import type { NewsApiOptions } from './news-api.ts';
import { OPENROUTER_REFRESH_MS, OpenRouterService } from './openrouter.ts';
import { ReadState, SavedState } from './read-state.ts';
import { StatusService, addressPolicy } from './status.ts';
import { byOrder, parseBody, revisionOf } from './helpers.ts';
import { ConfigError, settingsSchema } from './schema.ts';
import { ConfigStore } from './store.ts';
import { TaskStore } from './tasks.ts';
import { WeatherService } from './weather.ts';
import type { WeatherOptions } from './weather.ts';
import { registerBackgroundRoutes } from './routes/background.ts';
import { registerCalendarRoutes } from './routes/calendars.ts';
import { registerCategoryRoutes } from './routes/categories.ts';
import { registerCheckRoutes } from './routes/checks.ts';
import type { RouteContext } from './routes/context.ts';
import { registerFeedRoutes } from './routes/feeds.ts';
import { registerInsightRoutes } from './routes/insights.ts';
import { registerNewsRoutes } from './routes/news.ts';
import { registerNoteRoutes } from './routes/notes.ts';
import { registerTaskRoutes } from './routes/tasks.ts';
import { registerWeatherRoutes } from './routes/weather.ts';
import { registerWidgetRoutes } from './routes/widgets.ts';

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
  /** Overrides where CVE details come from. Tests point this at a local server. */
  cveSources?: CveOptions;
  /** Overrides where calendars come from. Tests point this at a local server. */
  calendarSource?: CalendarOptions;
  /** Overrides where the weather comes from, likewise. */
  weatherSource?: WeatherOptions;
  /** Overrides where NewsAPI is, likewise. */
  newsSource?: NewsApiOptions;
}

const PUBLIC_API = new Set(['/api/health', '/api/auth/status', '/api/login', '/api/logout']);
const CSP = [
  "default-src 'self'",
  "img-src 'self' data: http: https:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const escapeAttribute = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export async function buildApp(options: AppOptions): Promise<FastifyInstance> {
  await recoverRestore(options.configDir);
  const gate = new DataGate();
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
  const cves = new CveService(store.cacheDir, () => store.data.settings.http_timeout_seconds * 1000, options.cveSources);
  const articles = new ArticleService(store, feeds, readState, savedState);
  const briefings = new BriefingService(store, articles, cves, openRouter);
  const calendars = new CalendarService(store.stateDir, () => store.data.settings.http_timeout_seconds * 1000, options.calendarSource);
  const tasks = new TaskStore(store.dir);
  const weather = new WeatherService(() => store.data.settings.http_timeout_seconds * 1000, options.weatherSource);
  const news = new NewsApiService(store.stateDir, store.cacheDir, () => store.data.settings.http_timeout_seconds * 1000, options.newsSource);
  const app = Fastify({ bodyLimit: 6 * 1024 * 1024, trustProxy: options.trustProxy ?? false });
  const authed = (request: FastifyRequest) => !auth || auth.valid(readCookie(request.headers.cookie, SESSION_COOKIE));

  app.addHook('onRoute', (route) => {
    if (!route.url.startsWith('/api/') || route.url === '/api/health' || route.method === 'HEAD') return;
    const exclusive = route.url === '/api/backup' || route.url === '/api/restore' || route.url === '/api/settings/appearance';
    const handler = route.handler;
    route.handler = function (request, reply) {
      return gate.run(exclusive, () => handler.call(this, request, reply));
    };
  });

  app.addHook('onRequest', async (request) => {
    // Decide by the route the router matched, never by the raw URL: "/%61pi/state" and "http://x/api/state"
    // reach the same handlers as "/api/state". Unknown URLs have no route and only ever answer 404.
    const route = request.routeOptions.url ?? '';
    // The health probe is exempt: container healthchecks call it on 127.0.0.1.
    if (route !== '/api/health' && options.allowedHosts?.length && !options.allowedHosts.includes((request.headers.host ?? '').toLowerCase())) {
      throw new HttpError(421, 'Host not allowed (see ALLOWED_HOSTS)');
    }
    // A custom header forces a CORS preflight, which we never approve: blocks cross-site writes.
    if (!['GET', 'HEAD'].includes(request.method) && request.headers['x-kickpage'] !== '1') {
      throw new HttpError(403, 'Missing X-KickPage header');
    }
    if (auth && route.startsWith('/api/') && !PUBLIC_API.has(route) && !authed(request)) {
      throw new HttpError(401, 'Login required');
    }
  });

  app.addHook('onSend', async (request, reply, payload) => {
    reply.header('content-security-policy', CSP);
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
    if (request.routeOptions.url?.startsWith('/api/') && !reply.hasHeader('cache-control')) reply.header('cache-control', 'no-store');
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
    // Counted before the slow check, so parallel guesses cannot all slip through. A right password clears it.
    auth.limiter.fail(request.ip);
    if (!(await auth.checkPassword(password))) {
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
    }, revisionOf(request));
    return state();
  });

  const context: RouteContext = {
    app,
    options,
    store,
    state,
    feeds,
    articles,
    cves,
    briefings,
    calendars,
    tasks,
    weather,
    news,
    readState,
    savedState,
    statusService,
    openRouter,
    liveWidgets: () => store.data.widgets.map((w) => w.id),
  };
  registerBackgroundRoutes(context);
  registerPulse(context);
  registerCategoryRoutes(context);
  registerWidgetRoutes(context);
  registerFeedRoutes(context);
  registerCheckRoutes(context);
  registerNoteRoutes(context);
  registerInsightRoutes(context);
  registerCalendarRoutes(context);
  registerTaskRoutes(context);
  registerWeatherRoutes(context);
  registerNewsRoutes(context);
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
      app.get(url, async (request, reply) => reply.type('text/html; charset=utf-8').header('cache-control', 'private, no-cache').send(index(authed(request))));
    }
    await app.register(fastifyStatic, {
      root: options.staticDir,
      index: false,
      wildcard: false,
      globIgnore: ['index.html', '**/*.br', '**/*.gz'],
      preCompressed: true, // the build writes .br and .gz files next to the originals
      setHeaders: (reply, path) => {
        // Files in assets/ have a content hash in their name, so they never change.
        if (/[\\/]assets[\\/]/.test(path)) reply.header('cache-control', 'public, max-age=31536000, immutable');
      },
    });
  }

  let creditsTimer: NodeJS.Timeout | undefined;
  let briefingTimer: NodeJS.Timeout | undefined;
  if (options.scheduler ?? true) {
    feeds.startScheduler(() => gate.run(false, async () => {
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
    }));
    // Refresh OpenRouter credits on the server every 60 seconds. The widget polls the cache and shows new numbers.
    creditsTimer = setInterval(() => {
      if (!store.data.widgets.some((widget) => widget.type === 'openrouter')) return;
      // Errors are kept for the next browser request, which shows them on the widget.
      void openRouter.refresh().catch(() => {});
    }, options.openrouterRefreshMs ?? OPENROUTER_REFRESH_MS);
    creditsTimer.unref();
    briefingTimer = setInterval(() => void briefings.tick().catch((error: Error) => console.error('Briefing failed:', error.message)), 60_000);
    briefingTimer.unref();
  }
  app.addHook('onClose', async () => {
    feeds.stop();
    clearInterval(creditsTimer);
    clearInterval(briefingTimer);
  });

  return app;
}
