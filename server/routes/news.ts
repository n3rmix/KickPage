/** Articles of news widgets, and the NewsAPI key. The key only ever comes in; no answer contains it. */
import { z } from 'zod';
import { HttpError } from '../errors.ts';
import { findWidget, parseBody } from '../helpers.ts';
import type { RouteContext } from './context.ts';

const keyBody = z.strictObject({ key: z.string().trim().regex(/^[\w-]{16,100}$/, 'This does not look like a NewsAPI key') });

export function registerNewsRoutes({ app, store, news }: RouteContext): void {
  app.get<{ Params: { id: string }; Querystring: { force?: string } }>('/api/widgets/:id/news', async (request) => {
    const widget = findWidget(store.data, request.params.id);
    if (widget.type !== 'news') throw new HttpError(400, 'Not a news widget');
    return news.report(widget, request.query.force === '1');
  });

  app.put('/api/news/key', async (request) => {
    await news.setKey(parseBody(keyBody, request.body).key);
    return { ok: true };
  });
}
