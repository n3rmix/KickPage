/** Weather of a widget's place, and the search for places. */
import { HttpError } from '../errors.ts';
import { findWidget } from '../helpers.ts';
import type { RouteContext } from './context.ts';

export function registerWeatherRoutes({ app, store, weather }: RouteContext): void {
  app.get<{ Params: { id: string }; Querystring: { force?: string } }>('/api/widgets/:id/weather', async (request) => {
    const widget = findWidget(store.data, request.params.id);
    if (widget.type !== 'weather') throw new HttpError(400, 'Not a weather widget');
    if (!widget.settings.place) throw new HttpError(400, 'Choose a place first');
    return weather.get(widget.settings.place, request.query.force === '1');
  });

  app.get('/api/weather/places', async (request) => {
    const raw = (request.query as { q?: unknown }).q;
    const query = typeof raw === 'string' ? raw.trim().slice(0, 100) : '';
    if (query.length < 2) throw new HttpError(400, 'Type at least two letters');
    return { places: await weather.places(query) };
  });
}
