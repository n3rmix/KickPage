/** Create, edit, reorder and delete widgets. */
import { z } from 'zod';
import { HttpError } from '../errors.ts';
import { byOrder, findWidget, idList, nextOrder, parseBody, revisionOf, widgetId } from '../helpers.ts';
import { WIDGET_TYPES } from '../schema.ts';
import type { Feed, Widget } from '../schema.ts';
import type { RouteContext } from './context.ts';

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

export function registerWidgetRoutes({ app, store, state, feeds, calendars, news }: RouteContext): void {
  /** New feed URLs must resolve to a parseable feed before they are saved. */
  async function checkNewFeeds(settings: unknown, known: Feed[]): Promise<void> {
    const incoming = (settings as { feeds?: { feed_url?: unknown }[] } | undefined)?.feeds;
    if (!Array.isArray(incoming)) return;
    const existing = new Set(known.map((f) => f.feed_url));
    const urls = new Set(incoming.map((feed) => (typeof feed?.feed_url === 'string' ? feed.feed_url.trim() : '')));
    await Promise.all(
      [...urls]
        .filter((url) => url && !existing.has(url))
        .map((url) =>
          feeds.validate(url).catch((error: Error) => {
            throw new HttpError(422, `${url}: ${error.message}`);
          }),
        ),
    );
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
    if (current.type === 'calendar') await calendars.prune(store.data.widgets);
    return state();
  });

  app.delete<{ Params: { id: string } }>('/api/widgets/:id', async (request) => {
    await store.mutate((draft) => {
      findWidget(draft, request.params.id);
      draft.widgets = draft.widgets.filter((w) => w.id !== request.params.id);
    }, revisionOf(request));
    await calendars.prune(store.data.widgets);
    await news.prune(store.data.widgets);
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
}
