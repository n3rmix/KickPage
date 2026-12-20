/** Dialogs for creating and editing feeds, widgets, categories and settings. */
import { ACCENT_NAMES, THEME_NAMES, TYPE_NAMES } from './labels.ts';
import { api } from './api.ts';
import type { AppState } from './api.ts';
import { change, setState, ui } from './context.ts';
import { openForm } from './dialogs.ts';
import type { Category, Widget } from '../../server/schema.ts';

const categoryOptions = (): [string, string][] => ui.data.categories.map((c) => [c.id, `${c.icon} ${c.name}`.trim()]);
const currentCategory = () => (ui.category === 'all' ? ui.data.categories[0].id : ui.category);
const widthOptions: [string, string][] = [['1', '1 column'], ['2', '2 columns'], ['3', '3 columns']];

interface ImportResult extends AppState {
  added: { name: string; url: string }[];
  failed: { url: string; error: string }[];
}

export function addFeedDialog(widgetId = ''): void {
  const targets = ui.data.widgets.filter((w) => w.type === 'rss').map((w): [string, string] => [w.id, w.title]);
  openForm({
    title: 'Add RSS feed',
    submitLabel: 'Add',
    fields: [
      { name: 'urls', label: 'Feed URL(s)', type: 'textarea', placeholder: 'https://example.com/feed.xml', hint: 'One per line.' },
      { name: 'opml', label: 'Or import an OPML file', type: 'file', accept: '.opml,.xml,text/xml' },
      { name: 'name', label: 'Custom title (single feed)', hint: 'Empty uses the title from the feed.' },
      { name: 'widget_id', label: 'Add to widget', type: 'select', value: widgetId, options: [['', 'New widget…'], ...targets] },
      { name: 'category_id', label: 'Category', type: 'select', value: currentCategory(), options: categoryOptions(), showIf: (v) => !v.widget_id },
      { name: 'widget_title', label: 'Widget title', showIf: (v) => !v.widget_id },
      { name: 'max_items', label: 'Articles per feed', type: 'number', value: 8, min: 1, max: 50, required: true },
    ],
    onSubmit: async (values) => {
      const result = await api<ImportResult>('POST', '/api/feeds/import', { ...values, max_items: Number(values.max_items) });
      const failures = result.failed.map((f) => `${f.url}\n  ${f.error}`).join('\n');
      if (!result.added.length) throw new Error(failures || 'Nothing was added');
      setState(result);
      if (failures) {
        openForm({
          title: `Added ${result.added.length}, skipped ${result.failed.length}`,
          message: failures,
          submitLabel: 'OK',
          onSubmit: () => {},
        });
      }
    },
  });
}

export function addWidgetDialog(): void {
  openForm({
    title: 'Add widget',
    submitLabel: 'Add',
    fields: [
      { name: 'type', label: 'Type', type: 'select', options: Object.entries(TYPE_NAMES) },
      { name: 'title', label: 'Title', required: true },
      { name: 'category_id', label: 'Category', type: 'select', value: currentCategory(), options: categoryOptions() },
      { name: 'span', label: 'Width', type: 'select', value: '1', options: widthOptions },
      {
        name: 'url_template',
        label: 'Search URL (%s is the query)',
        value: 'https://duckduckgo.com/?q=%s',
        required: true,
        showIf: (v) => v.type === 'search',
      },
    ],
    onSubmit: async (v) => {
      setState(
        await api('POST', '/api/widgets', {
          type: v.type,
          title: v.title,
          category_id: v.category_id,
          span: Number(v.span),
          settings: v.type === 'search' ? { url_template: v.url_template } : {},
        }),
      );
    },
  });
}

export function editWidgetDialog(widget: Widget): void {
  const revision = ui.data.revision;
  const search = widget.type === 'search' ? widget.settings : null;
  openForm({
    title: 'Edit widget',
    fields: [
      { name: 'title', label: 'Title', value: widget.title, required: true },
      { name: 'category_id', label: 'Category', type: 'select', value: widget.category_id, options: categoryOptions() },
      { name: 'span', label: 'Width', type: 'select', value: widget.span, options: widthOptions },
      ...(search
        ? [
            { name: 'url_template', label: 'Search URL (%s is the query)', value: search.url_template, required: true },
            { name: 'placeholder', label: 'Placeholder', value: search.placeholder },
          ]
        : []),
    ],
    onSubmit: async (v) => {
      setState(
        await api(
          'PATCH',
          `/api/widgets/${widget.id}`,
          {
            title: v.title,
            category_id: v.category_id,
            span: Number(v.span),
            ...(search ? { settings: { url_template: v.url_template, placeholder: v.placeholder } } : {}),
          },
          revision,
        ),
      );
    },
  });
}

export function deleteWidgetDialog(widget: Widget): void {
  openForm({
    title: `Delete “${widget.title}”?`,
    message: widget.type === 'notes' ? 'The note file stays in config/notes.' : 'This removes the widget and its entries.',
    submitLabel: 'Delete',
    onSubmit: () => change('DELETE', `/api/widgets/${widget.id}`, undefined, ui.data.revision),
  });
}

export function categoryDialog(category?: Category): void {
  const revision = ui.data.revision;
  openForm({
    title: category ? 'Edit category' : 'Add category',
    fields: [
      { name: 'name', label: 'Name', value: category?.name, required: true },
      { name: 'icon', label: 'Icon (emoji)', value: category?.icon },
    ],
    onSubmit: async (values) => {
      if (category) {
        setState(await api('PATCH', `/api/categories/${category.id}`, values, revision));
      } else {
        const result = await api<AppState & { created: string }>('POST', '/api/categories', values);
        ui.category = result.created;
        setState(result);
      }
    },
  });
}

export function deleteCategoryDialog(category: Category): void {
  const revision = ui.data.revision;
  const hasWidgets = ui.data.widgets.some((w) => w.category_id === category.id);
  const others = categoryOptions().filter(([id]) => id !== category.id);
  openForm({
    title: `Delete category “${category.name}”?`,
    submitLabel: 'Delete',
    fields: hasWidgets
      ? [{ name: 'move_to', label: 'Its widgets', type: 'select', options: [...others.map(([id, label]): [string, string] => [id, `Move to ${label}`]), ['', 'Delete them too']] }]
      : [],
    onSubmit: async (values) => {
      const query = values.move_to ? `move_to=${values.move_to}` : 'delete_widgets=true';
      setState(await api('DELETE', `/api/categories/${category.id}?${query}`, undefined, revision));
    },
  });
}

export function settingsDialog(): void {
  const s = ui.data.settings;
  openForm({
    title: 'Settings',
    fields: [
      { name: 'title', label: 'App title', value: s.title, required: true },
      { name: 'theme', label: 'Theme', type: 'select', value: s.theme, options: Object.entries(THEME_NAMES) },
      { name: 'terminal_accent', label: 'Terminal accent', type: 'select', value: s.terminal_accent, options: Object.entries(ACCENT_NAMES) },
      { name: 'scanlines', label: 'CRT scanlines (terminal theme)', type: 'checkbox', value: s.scanlines },
      { name: 'show_favicons', label: 'Show site favicons', type: 'checkbox', value: s.show_favicons },
      { name: 'default_category', label: 'Landing view', type: 'select', value: s.default_category, options: [['all', 'All'], ...categoryOptions()] },
      { name: 'rss_refresh_minutes', label: 'RSS refresh (minutes)', type: 'number', value: s.rss_refresh_minutes, min: 1, max: 10080, required: true },
      { name: 'http_timeout_seconds', label: 'Feed timeout (seconds)', type: 'number', value: s.http_timeout_seconds, min: 1, max: 120, required: true },
    ],
    onSubmit: async (v) => {
      setState(
        await api('PATCH', '/api/settings', {
          ...v,
          scanlines: v.scanlines === 'true',
          show_favicons: v.show_favicons === 'true',
          rss_refresh_minutes: Number(v.rss_refresh_minutes),
          http_timeout_seconds: Number(v.http_timeout_seconds),
        }),
      );
    },
  });
}
