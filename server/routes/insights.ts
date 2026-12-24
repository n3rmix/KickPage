/** What KickPage works out from your articles: details on CVE ids, and the AI briefing. */
import { z } from 'zod';
import type { BriefingWidget } from '../briefing.ts';
import { MAX_CVES } from '../cve.ts';
import { HttpError } from '../errors.ts';
import { findWidget, parseBody } from '../helpers.ts';
import type { RouteContext } from './context.ts';

const cveBody = z.strictObject({ ids: z.array(z.string().regex(/^CVE-\d{4}-\d{4,7}$/)).max(MAX_CVES) });

export function registerInsightRoutes({ app, store, cves, briefings }: RouteContext): void {
  app.post('/api/cves', async (request) => {
    const { ids } = parseBody(cveBody, request.body);
    if (!store.data.settings.cve_details) return { cves: [] };
    return { cves: await cves.get(ids) };
  });

  const briefingWidget = (id: string): BriefingWidget => {
    const widget = findWidget(store.data, id);
    if (widget.type !== 'briefing') throw new HttpError(400, 'Not a briefing widget');
    return widget;
  };

  app.get<{ Params: { id: string } }>('/api/widgets/:id/briefing', async (request) => briefings.report(briefingWidget(request.params.id)));

  /** Answers at once. Writing takes up to a minute or two, so the widget asks again until it is done. */
  app.post<{ Params: { id: string } }>('/api/widgets/:id/briefing', async (request) => {
    const widget = briefingWidget(request.params.id);
    void briefings.run(widget);
    return briefings.report(widget);
  });
}
