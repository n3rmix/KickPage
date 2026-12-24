/** Live checks: status widgets, OpenRouter credits and dead bookmark links. */
import { z } from 'zod';
import { HttpError } from '../errors.ts';
import { findWidget, parseBody } from '../helpers.ts';
import { checkLinks } from '../link-check.ts';
import { ID_PATTERN } from '../schema.ts';
import type { RouteContext } from './context.ts';

export function registerCheckRoutes({ app, store, options, statusService, openRouter, liveWidgets }: RouteContext): void {
  app.get<{ Params: { id: string }; Querystring: { force?: string } }>('/api/widgets/:id/status', async (request) => {
    const widget = findWidget(store.data, request.params.id);
    if (widget.type !== 'status') throw new HttpError(400, 'Not a status widget');
    statusService.prune(liveWidgets());
    return statusService.get(widget.id, widget.settings, request.query.force === '1');
  });

  app.get<{ Params: { id: string }; Querystring: { force?: string } }>('/api/widgets/:id/credits', async (request) => {
    const widget = findWidget(store.data, request.params.id);
    if (widget.type !== 'openrouter') throw new HttpError(400, 'Not an OpenRouter widget');
    return openRouter.get(request.query.force === '1');
  });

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
}
