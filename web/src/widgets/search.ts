import type { Route, Widget } from '../../../server/schema.ts';
import { api } from '../api.ts';
import { setState, ui, undoable } from '../context.ts';
import { openForm } from '../dialogs.ts';
import { button, h } from '../dom.ts';
import { icon } from '../icons.ts';
import { resolveSearch } from './search-routes.ts';

type SearchWidget = Extract<Widget, { type: 'search' }>;

function routeForm(widget: SearchWidget, index: number | null): void {
  const revision = ui.data.revision;
  const current = index === null ? null : widget.settings.routes[index];
  openForm({
    title: current ? 'Edit shortcut' : 'Add search shortcut',
    fields: [
      { name: 'name', label: 'Name', value: current?.name, placeholder: 'GitHub', hint: 'Shown while you type.' },
      {
        name: 'kind',
        label: 'Use it when the query',
        type: 'select',
        value: current?.pattern !== undefined ? 'pattern' : 'prefix',
        options: [['prefix', 'starts with a keyword (gh fastify)'], ['pattern', 'matches a pattern (a CVE id)']],
      },
      { name: 'match', label: 'Keyword or pattern', value: current?.prefix ?? current?.pattern, required: true, placeholder: 'gh, or ^CVE-\\d{4}-\\d+$', hint: 'A keyword is one short word. A pattern is a regular expression, ignoring case.' },
      { name: 'url_template', label: 'Search URL (%s is the query)', type: 'url', value: current?.url_template, required: true, placeholder: 'https://github.com/search?q=%s' },
      {
        name: 'transform',
        label: 'Change the text to',
        type: 'select',
        value: current?.transform ?? 'none',
        options: [['none', 'Leave as typed'], ['upper', 'UPPER CASE (ids)'], ['lower', 'lower case']],
      },
    ],
    onSubmit: async (values) => {
      const route: Record<string, string> = { name: values.name, transform: values.transform, url_template: values.url_template };
      route[values.kind] = values.match;
      const routes = [...widget.settings.routes];
      routes[index ?? routes.length] = route as unknown as Route;
      setState(await api('PATCH', `/api/widgets/${widget.id}`, { settings: { routes } }, revision));
    },
  });
}

function routeEditor(widget: SearchWidget): HTMLElement {
  const { routes } = widget.settings;
  return h(
    'div',
    { class: 'sources' },
    h('h3', { class: 'muted text-xs font-semibold uppercase' }, 'Shortcuts'),
    h(
      'ul',
      { class: 'rows' },
      ...routes.map((route, index) =>
        h(
          'li',
          { class: 'row' },
          h('span', { class: 'truncate text-sm', title: route.url_template }, `${route.name || 'Shortcut'}: ${route.prefix !== undefined ? `“${route.prefix} …”` : `/${route.pattern}/`}`),
          h(
            'span',
            { class: 'row-tools' },
            button('Edit', () => routeForm(widget, index)),
            button('Del', () =>
              openForm({
                title: `Remove shortcut “${route.name || route.prefix || route.pattern}”?`,
                submitLabel: 'Remove',
                onSubmit: async () => {
                  await undoable(
                    `Removed shortcut “${route.name || route.prefix || route.pattern}”`,
                    () => api('PATCH', `/api/widgets/${widget.id}`, { settings: { routes: routes.filter((_, i) => i !== index) } }, ui.data.revision),
                    () => api('PATCH', `/api/widgets/${widget.id}`, { settings: { routes } }, ui.data.revision),
                  );
                },
              }),
            ),
          ),
        ),
      ),
    ),
    button('+ Add shortcut', () => routeForm(widget, null), { class: 'mt-2' }),
  );
}

export function searchBody(widget: SearchWidget): HTMLElement {
  const { url_template, placeholder, routes } = widget.settings;
  const hint = h('small', { class: 'route-hint muted', 'aria-live': 'polite' });
  const input = h('input', {
    class: 'input search-input',
    type: 'search',
    placeholder,
    'aria-label': widget.title,
    oninput: () => {
      const { name } = resolveSearch(input.value, url_template, routes);
      hint.textContent = name ? `→ ${name}` : '';
    },
  });
  const form = h(
    'form',
    {
      class: 'search',
      onsubmit: (event: Event) => {
        event.preventDefault();
        // Open the search in a new tab, so KickPage stays open behind it.
        if (input.value.trim()) window.open(resolveSearch(input.value, url_template, routes).url, '_blank', 'noopener,noreferrer');
      },
    },
    h('span', { class: 'prompt', 'aria-hidden': 'true' }, '>', h('span', { class: 'cursor' }, '_')),
    h('span', { class: 'search-icon' }, icon('search')),
    input,
    hint,
    h('button', { type: 'submit', class: 'btn' }, 'Search'),
  );
  return h('div', {}, ui.editing && routeEditor(widget), form);
}
