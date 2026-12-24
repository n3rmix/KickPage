/** Events of the calendar widget, and its calendars. Addresses only ever come in; no answer contains one. */
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { CalendarWidget } from '../calendar.ts';
import { HttpError } from '../errors.ts';
import { findWidget, parseBody, revisionOf } from '../helpers.ts';
import { CATEGORY_COLORS, MAX_CALENDARS, freeColor } from '../schema.ts';
import type { ConfigBundle } from '../schema.ts';
import type { RouteContext } from './context.ts';

const address = z.string().trim().min(1).max(2048);
const name = z.string().trim().max(60);
const newCalendar = z.strictObject({ address, name: name.default(''), color: z.enum(CATEGORY_COLORS).optional() });
const patchCalendar = z.strictObject({ address: address.optional(), name: name.min(1).optional(), color: z.enum(CATEGORY_COLORS).optional() });

function calendarWidget(data: ConfigBundle, id: string): CalendarWidget {
  const widget = findWidget(data, id);
  if (widget.type !== 'calendar') throw new HttpError(400, 'Not a calendar widget');
  return widget;
}

export function registerCalendarRoutes({ app, store, state, calendars }: RouteContext): void {
  app.get<{ Params: { id: string }; Querystring: { force?: string } }>('/api/widgets/:id/events', async (request) =>
    calendars.report(calendarWidget(store.data, request.params.id), request.query.force === '1'),
  );

  app.post<{ Params: { id: string } }>('/api/widgets/:id/calendars', async (request) => {
    const body = parseBody(newCalendar, request.body);
    await store.refresh();
    if (calendarWidget(store.data, request.params.id).settings.calendars.length >= MAX_CALENDARS) {
      throw new HttpError(400, `A widget holds at most ${MAX_CALENDARS} calendars`);
    }
    const checked = await calendars.check(body.address);
    const id = `cal-${randomBytes(6).toString('hex')}`;
    await calendars.save(id, checked.url); // first, so the calendar never shows up without its address
    try {
      await store.mutate((draft) => {
        const list = calendarWidget(draft, request.params.id).settings.calendars;
        list.push({ id, name: body.name || checked.name || 'Calendar', color: body.color ?? freeColor(['orange', ...list.map((c) => c.color)]) });
      }, revisionOf(request));
    } catch (error) {
      await calendars.prune(store.data.widgets);
      throw error;
    }
    await calendars.save(id, checked.url); // in case another change tidied up in between
    return state();
  });

  app.patch<{ Params: { id: string; calendar: string } }>('/api/widgets/:id/calendars/:calendar', async (request) => {
    const { address: next, ...rest } = parseBody(patchCalendar, request.body);
    const find = (data: ConfigBundle) => {
      const found = calendarWidget(data, request.params.id).settings.calendars.find((c) => c.id === request.params.calendar);
      if (!found) throw new HttpError(404, 'Calendar not found');
      return found;
    };
    await store.refresh();
    find(store.data);
    const checked = next ? await calendars.check(next) : null;
    await store.mutate((draft) => void Object.assign(find(draft), rest), revisionOf(request));
    if (checked) await calendars.save(request.params.calendar, checked.url);
    return state();
  });
}
