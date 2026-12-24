/** Articles of RSS widgets: reading, rules, read and saved markers, and importing feeds. */
import { z } from 'zod';
import { HttpError } from '../errors.ts';
import { parseOpml } from '../feed.ts';
import { byOrder, findWidget, nextOrder, parseBody, widgetId } from '../helpers.ts';
import type { RouteContext } from './context.ts';

const MAX_IMPORT = 100;

const importBody = z.strictObject({
  urls: z.string().max(100_000).default(''),
  opml: z.string().max(2_000_000).default(''),
  name: z.string().trim().max(120).default(''),
  widget_id: z.string().default(''),
  widget_title: z.string().trim().max(120).default(''),
  category_id: z.string().default(''),
  max_items: z.number().int().min(1).max(50).default(8),
});

export function registerFeedRoutes({ app, store, state, feeds, articles, readState, savedState, liveWidgets }: RouteContext): void {
  const rssWidget = (id: string) => articles.rssWidget(id);
  const widgetItems = (id: string, force: boolean) => articles.view(id, force);

  app.get<{ Params: { id: string } }>('/api/widgets/:id/items', async (request) => widgetItems(request.params.id, false));
  app.post<{ Params: { id: string } }>('/api/widgets/:id/refresh', async (request) => widgetItems(request.params.id, true));

  const readBody = z.strictObject({ keys: z.array(z.string().regex(/^[a-f0-9]{16}$/)).max(500), read: z.boolean() });

  app.post<{ Params: { id: string } }>('/api/widgets/:id/read', async (request) => {
    const { keys, read } = parseBody(readBody, request.body);
    await readState.mark(rssWidget(request.params.id).id, keys, read, liveWidgets());
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/widgets/:id/read-all', async (request) => {
    const { items } = await widgetItems(request.params.id, false);
    await readState.mark(request.params.id, items.flatMap((item) => [item.key, ...item.related.map((other) => other.key)]), true, liveWidgets());
    return widgetItems(request.params.id, false);
  });

  const saveBody = z.strictObject({ keys: z.array(z.string().regex(/^[a-f0-9]{16}$/)).max(500), saved: z.boolean() });

  /** Saves or unsaves articles. The server keeps the title and link, so a saved article shows without its feed. */
  app.post<{ Params: { id: string } }>('/api/widgets/:id/save', async (request) => {
    const { keys, saved } = parseBody(saveBody, request.body);
    const id = rssWidget(request.params.id).id;
    if (saved) {
      const { perFeed } = await articles.load(id, false);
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
          settings: { feeds: added, rules: [], hide_read: false, group_stories: true },
        });
      });
    }
    return { ...state(), added: added.map((f) => ({ name: f.name, url: f.feed_url })), failed, widget_id: target_id };
  });
}
