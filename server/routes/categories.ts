/** Create, edit, reorder and delete categories. */
import { z } from 'zod';
import { HttpError } from '../errors.ts';
import { byOrder, idList, nextOrder, parseBody, revisionOf, slugId } from '../helpers.ts';
import { ALL_CATEGORY, CATEGORY_COLORS, freeColor } from '../schema.ts';
import type { RouteContext } from './context.ts';

const patchCategory = z.strictObject({ name: z.string().optional(), icon: z.string().optional(), color: z.enum(CATEGORY_COLORS).optional() });
const newCategory = z.strictObject({ name: z.string().trim().min(1), icon: z.string().default(''), color: z.enum(CATEGORY_COLORS).optional() });

export function registerCategoryRoutes({ app, store, state, calendars, news }: RouteContext): void {
  app.post('/api/categories', async (request) => {
    const body = parseBody(newCategory, request.body);
    const id = await store.mutate((draft) => {
      const newId = slugId(body.name, draft.categories.map((c) => c.id));
      draft.categories.push({ id: newId, name: body.name, icon: body.icon, color: body.color ?? freeColor(draft.categories.map((c) => c.color)), order: nextOrder(draft.categories) });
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
      await calendars.prune(store.data.widgets);
      await news.prune(store.data.widgets);
      return state();
    },
  );
}
