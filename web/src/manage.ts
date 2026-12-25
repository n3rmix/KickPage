/** Dialogs for creating and editing feeds, widgets, categories and settings. */
import { ACCENT_NAMES, CATEGORY_COLOR_NAMES, THEME_NAMES, TYPE_NAMES } from './labels.ts';
import { api } from './api.ts';
import type { AppState } from './api.ts';
import { change, resetCaches, setState, ui } from './context.ts';
import { openForm } from './dialogs.ts';
import type { Field } from './dialogs.ts';
import type { BriefingWidget } from '../../server/briefing.ts';
import { NEWS_CATEGORIES, NEWS_LANGUAGES } from '../../server/news-options.ts';
import type { Category, Widget } from '../../server/schema.ts';
import { keyField, saveNewsKey } from './widgets/news.ts';
import { prepareSnapshot, forgetRestoredNotes } from './widgets/notes.ts';
import { prepareTaskSnapshot } from './widgets/tasks.ts';
import { MAX_BACKUP_BYTES } from '../../server/backup-limits.ts';

const BACKGROUND_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

/** Content type for an image file. Some browsers leave File.type empty, so the extension is the fallback. */
function backgroundType(file: File): string | null {
  if (Object.values(BACKGROUND_TYPES).includes(file.type)) return file.type;
  const ext = file.name.toLowerCase().split('.').pop() ?? '';
  return BACKGROUND_TYPES[ext] ?? null;
}

const MAX_BACKGROUND_BYTES = 5_000_000;
const MAX_UPLOAD_BYTES = 25_000_000;
const MAX_BACKGROUND_SIDE = 2560;

/**
 * Shrinks large photos in the browser before upload: scales the longest side down and encodes WebP.
 * Small files, GIFs (to keep them animated) and files that cannot be decoded are sent as they are.
 */
async function shrinkImage(file: File, type: string): Promise<Blob> {
  if (type === 'image/gif' || file.size <= 600_000 || typeof createImageBitmap !== 'function') return file;
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return file; // Let the server check the file and show a clear error.
  }
  try {
    const scale = Math.min(1, MAX_BACKGROUND_SIDE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d');
    if (!context) return file;
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    let best: Blob | null = null;
    for (const quality of [0.85, 0.72, 0.6]) {
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/webp', quality));
      if (blob && (!best || blob.size < best.size)) best = blob;
      if (blob && blob.size <= 1_200_000) break;
    }
    return best && best.size < file.size ? best : file;
  } finally {
    bitmap.close();
  }
}

const categoryOptions = (): [string, string][] => ui.data.categories.map((c) => [c.id, `${c.icon} ${c.name}`.trim()]);
const currentCategory = () => (ui.category === 'all' ? ui.data.categories[0].id : ui.category);
const widthOptions: [string, string][] = [['1', '1 column'], ['2', '2 columns'], ['3', '3 columns']];

interface ImportResult extends AppState {
  added: { name: string; url: string }[];
  failed: { url: string; error: string }[];
}

export function addFeedDialog(widgetId = '', url = ''): void {
  const targets = ui.data.widgets.filter((w) => w.type === 'rss').map((w): [string, string] => [w.id, w.title]);
  openForm({
    title: 'Add RSS feed',
    submitLabel: 'Add',
    fields: [
      { name: 'urls', label: 'Feed URL(s)', type: 'textarea', value: url, placeholder: 'https://example.com/feed.xml', hint: 'One per line.' },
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

interface BookmarkImport extends AppState {
  summary: { links: number; widgets: number; skipped: number; duplicates: number };
}

export function importBookmarksDialog(): void {
  const targets = ui.data.widgets.filter((w) => w.type === 'bookmarks').map((w): [string, string] => [w.id, w.title]);
  openForm({
    title: 'Import bookmarks',
    submitLabel: 'Import',
    fields: [
      {
        name: 'html',
        label: 'Browser bookmarks file (HTML)',
        type: 'file',
        accept: '.html,.htm,text/html',
        required: true,
        hint: 'Export it from Chrome, Edge, Firefox or Safari (Bookmarks manager → Export).',
      },
      { name: 'widget_id', label: 'Import into', type: 'select', value: '', options: [['', 'New widgets, one per folder'], ...targets] },
      { name: 'category_id', label: 'Category for new widgets', type: 'select', value: currentCategory(), options: categoryOptions(), showIf: (v) => !v.widget_id },
    ],
    onSubmit: async (values) => {
      const result = await api<BookmarkImport>('POST', '/api/bookmarks/import', values);
      setState(result);
      const { links, widgets, skipped, duplicates } = result.summary;
      const notes = [skipped && `${skipped} unsupported link(s) skipped (such as javascript: or browser pages)`, duplicates && `${duplicates} duplicate(s) skipped`].filter(Boolean);
      openForm({
        title: `Imported ${links} bookmark${links === 1 ? '' : 's'}`,
        message: [widgets ? `Created ${widgets} widget${widgets === 1 ? '' : 's'}.` : 'Added to the widget.', ...notes].join('\n'),
        submitLabel: 'OK',
        onSubmit: () => {},
      });
    },
  });
}

interface RestoreResult extends AppState {
  summary: { categories: number; widgets: number; feeds: number; links: number; notes: number; tasks: number; ignored: string[]; safety_copy: string };
}

export function restoreDialog(): void {
  openForm({
    title: 'Import all data',
    submitLabel: 'Replace everything',
    message:
      'Replaces ALL settings, categories, widgets, feeds, bookmarks, notes, tasks and read markers with the contents of a backup ' +
      '(the zip from Data → Export all data). What is here now is saved first, in the backups folder of your data directory.',
    fields: [{ name: 'zip', label: 'Backup file (.zip)', type: 'file', accept: '.zip,application/zip', binary: true, maxBytes: MAX_BACKUP_BYTES, required: true }],
    onSubmit: async (_values, files) => {
      const file = files.zip;
      if (!file) throw new Error('Choose a backup file');
      await Promise.all([prepareSnapshot(), prepareTaskSnapshot()]);
      const result = await api<RestoreResult>('POST', '/api/restore', file.slice(0, file.size, 'application/zip'));
      forgetRestoredNotes();
      resetCaches(); // notes and read markers changed too, not only the configuration
      setState(result);
      const { summary } = result;
      openForm({
        title: 'Backup imported',
        message: [
          `${summary.widgets} widgets in ${summary.categories} categories, ${summary.feeds} feeds, ${summary.links} bookmarks, ${summary.notes} notes, ${summary.tasks} tasks.`,
          `The previous data was saved as ${summary.safety_copy}.`,
          summary.ignored.length && `Not used: ${summary.ignored.join(', ')}`,
        ]
          .filter(Boolean)
          .join('\n'),
        submitLabel: 'OK',
        onSubmit: () => {},
      });
    },
  });
}

/** The fields of a briefing. Names start with b_, so they cannot clash with those of the widget itself. */
function briefingFields(current: BriefingWidget['settings'] | null, showIf?: Field['showIf']): Field[] {
  const daily = (v: Record<string, string>) => (!showIf || showIf(v)) && v.b_automatic === 'true';
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const fields: Field[] = [
    { name: 'b_automatic', label: 'Write one every day', type: 'checkbox', value: current?.automatic ?? false, hint: 'Sends titles and summaries of unread articles to OpenRouter, with your OPENROUTER_API_KEY. Off: only when you press “Create now”.' },
    { name: 'b_time', label: 'Time', type: 'time', value: current?.time ?? '07:00', required: true, hint: 'If this time has passed today, the first one is written within a minute.', showIf: daily },
    { name: 'b_time_zone', label: 'Time zone', value: current?.time_zone || zone, placeholder: 'Europe/Berlin', showIf: daily },
    { name: 'b_from_category', label: 'Articles from', type: 'select', value: current?.from_category ?? '', options: [['', 'All RSS widgets'], ...categoryOptions()] },
    { name: 'b_stories', label: 'Stories', type: 'number', value: current?.stories ?? 5, min: 1, max: 10, required: true },
    { name: 'b_language', label: 'Language', value: current?.language ?? 'English', required: true },
    { name: 'b_model', label: 'OpenRouter model', value: current?.model ?? 'anthropic/claude-haiku-5.5', required: true },
    { name: 'b_budget', label: 'Most to spend per day (US dollars)', type: 'number', value: current?.daily_budget_usd ?? 0.1, min: 0.01, max: 20, step: 0.01, required: true, hint: 'A briefing that could cost more than what is left is not started.' },
  ];
  return showIf ? fields.map((field) => ({ showIf, ...field })) : fields;
}

const briefingSettings = (v: Record<string, string>) => ({
  automatic: v.b_automatic === 'true',
  time: v.b_time,
  time_zone: v.b_time_zone,
  from_category: v.b_from_category,
  stories: Number(v.b_stories),
  language: v.b_language,
  model: v.b_model,
  daily_budget_usd: Number(v.b_budget),
});

const layoutField = (value: string): Field => ({ name: 'layout', label: 'Show links as', type: 'select', value, options: [['list', 'List with descriptions'], ['grid', 'Grid of icons']] });

const calendarFields = (days = 14, max = 10, showIf?: Field['showIf']): Field[] => [
  { name: 'cal_days', label: 'Days ahead', type: 'number', value: days, min: 1, max: 90, required: true, showIf },
  { name: 'cal_max', label: 'Most events to show', type: 'number', value: max, min: 1, max: 50, required: true, showIf },
];
const calendarSettings = (v: Record<string, string>) => ({ days: Number(v.cal_days), max_events: Number(v.cal_max) });

const taskFields = (sort = 'manual', showIf?: Field['showIf']): Field[] => [
  { name: 'task_sort', label: 'Order', type: 'select', value: sort, options: [['manual', 'My own order (drag)'], ['due', 'By due date']], showIf },
];

const weatherFields = (units = 'metric', days = 5, showIf?: Field['showIf']): Field[] => [
  { name: 'w_units', label: 'Units', type: 'select', value: units, options: [['metric', '°C, km/h'], ['imperial', '°F, mph']], showIf },
  { name: 'w_days', label: 'Days', type: 'number', value: days, min: 1, max: 7, required: true, showIf },
];
const weatherSettings = (v: Record<string, string>) => ({ units: v.w_units, days: Number(v.w_days) });

type NewsSettings = Extract<Widget, { type: 'news' }>['settings'];
const languageNames = new Intl.DisplayNames(['en'], { type: 'language' });

function newsFields(current: NewsSettings | null, showIf: (v: Record<string, string>) => boolean = () => true): Field[] {
  const searching = (v: Record<string, string>) => showIf(v) && v.n_mode === 'search';
  return [
    { ...keyField(current ? 'Leave empty to keep the saved key.' : 'From your account at newsapi.org. It is kept on the server and not shown again. Leave empty if you entered it for another news widget.'), showIf },
    { name: 'n_mode', label: 'Show', type: 'select', value: current?.mode ?? 'headlines', options: [['headlines', 'Top headlines (US media)'], ['search', 'Articles about a topic']], showIf },
    { name: 'n_category', label: 'Section', type: 'select', value: current?.category ?? 'general', options: NEWS_CATEGORIES.map((name) => [name, name[0].toUpperCase() + name.slice(1)]), showIf: (v) => showIf(v) && v.n_mode === 'headlines' },
    { name: 'n_query', label: 'Topic', value: current?.query, required: true, placeholder: 'ransomware', hint: 'Also possible: "exact words", AND, OR, NOT and brackets.', showIf: searching },
    { name: 'n_language', label: 'Language', type: 'select', value: current?.language ?? 'en', options: [['', 'All languages'], ...NEWS_LANGUAGES.map((code): [string, string] => [code, languageNames.of(code) ?? code])], showIf: searching },
    { name: 'n_sort', label: 'Order', type: 'select', value: current?.sort ?? 'publishedAt', options: [['publishedAt', 'Newest first'], ['relevancy', 'Best match first'], ['popularity', 'Popular sources first']], showIf: searching },
    { name: 'n_max', label: 'Articles', type: 'number', value: current?.max_articles ?? 10, min: 1, max: 50, required: true, showIf },
    { name: 'n_refresh', label: 'Refresh every (minutes)', type: 'number', value: current?.refresh_minutes ?? 60, min: 15, max: 1440, required: true, hint: 'A free key allows 100 requests a day for all news widgets together.', showIf },
  ];
}

const newsSettings = (v: Record<string, string>) => ({
  mode: v.n_mode,
  category: v.n_category,
  query: v.n_mode === 'search' ? v.n_query : '',
  language: v.n_language,
  sort: v.n_sort,
  max_articles: Number(v.n_max),
  refresh_minutes: Number(v.n_refresh),
});

/** Settings of a new widget, from the fields of its type. */
function newSettings(v: Record<string, string>): object {
  switch (v.type) {
    case 'search':
      return { url_template: v.url_template };
    case 'briefing':
      return briefingSettings(v);
    case 'bookmarks':
      return { layout: v.layout };
    case 'calendar':
      return calendarSettings(v);
    case 'tasks':
      return { sort: v.task_sort };
    case 'weather':
      return weatherSettings(v);
    case 'news':
      return newsSettings(v);
    default:
      return {};
  }
}

export function addWidgetDialog(): void {
  openForm({
    title: 'Add widget',
    submitLabel: 'Add',
    fields: [
      { name: 'type', label: 'Type', type: 'select', options: Object.entries(TYPE_NAMES) },
      { name: 'title', label: 'Title', required: true },
      { name: 'category_id', label: 'Category', type: 'select', value: currentCategory(), options: categoryOptions() },
      { name: 'span', label: 'Width', type: 'select', value: '1', options: widthOptions, showIf: (v) => v.type !== 'status' },
      {
        name: 'url_template',
        label: 'Search URL (%s is the query)',
        value: 'https://duckduckgo.com/?q=%s',
        required: true,
        showIf: (v) => v.type === 'search',
      },
      { ...layoutField('list'), showIf: (v) => v.type === 'bookmarks' },
      ...briefingFields(null, (v) => v.type === 'briefing'),
      ...calendarFields(14, 10, (v) => v.type === 'calendar'),
      ...taskFields('manual', (v) => v.type === 'tasks'),
      ...weatherFields('metric', 5, (v) => v.type === 'weather'),
      ...newsFields(null, (v) => v.type === 'news'),
    ],
    onSubmit: async (v) => {
      if (v.type === 'news') await saveNewsKey(v.news_key); // first: a wrong key keeps the dialog open
      setState(
        await api('POST', '/api/widgets', {
          type: v.type,
          title: v.title,
          category_id: v.category_id,
          span: Number(v.span || 1),
          settings: newSettings(v),
        }),
      );
    },
  });
}

export function editWidgetDialog(widget: Widget): void {
  const revision = ui.data.revision;
  const bookmarks = widget.type === 'bookmarks' ? widget.settings : null;
  const search = widget.type === 'search' ? widget.settings : null;
  const rss = widget.type === 'rss' ? widget.settings : null;
  const status = widget.type === 'status' ? widget.settings : null;
  openForm({
    title: 'Edit widget',
    fields: [
      { name: 'title', label: 'Title', value: widget.title, required: true },
      { name: 'category_id', label: 'Category', type: 'select', value: widget.category_id, options: categoryOptions() },
      ...(status ? [] : [{ name: 'span', label: 'Width', type: 'select' as const, value: widget.span, options: widthOptions }]), // the sidebar has one width
      ...(search
        ? [
            { name: 'url_template', label: 'Search URL (%s is the query)', value: search.url_template, required: true },
            { name: 'placeholder', label: 'Placeholder', value: search.placeholder },
          ]
        : []),
      ...(bookmarks ? [layoutField(bookmarks.layout)] : []),
      ...(status ? [{ name: 'interval_seconds', label: 'Check every (seconds)', type: 'number' as const, value: status.interval_seconds, min: 10, max: 3600, required: true }] : []),
      ...(rss ? [{ name: 'hide_read', label: 'Hide articles I have read', type: 'checkbox' as const, value: rss.hide_read }] : []),
      ...(rss ? [{ name: 'group_stories', label: 'Group the same story from different feeds', type: 'checkbox' as const, value: rss.group_stories }] : []),
      ...(widget.type === 'briefing' ? briefingFields(widget.settings) : []),
      ...(widget.type === 'calendar' ? calendarFields(widget.settings.days, widget.settings.max_events) : []),
      ...(widget.type === 'tasks' ? taskFields(widget.settings.sort) : []),
      ...(widget.type === 'weather' ? weatherFields(widget.settings.units, widget.settings.days) : []),
      ...(widget.type === 'news' ? newsFields(widget.settings) : []),
    ],
    onSubmit: async (v) => {
      if (widget.type === 'news') await saveNewsKey(v.news_key);
      const next = await api(
        'PATCH',
        `/api/widgets/${widget.id}`,
        {
          title: v.title,
          category_id: v.category_id,
          ...(status ? {} : { span: Number(v.span) }),
          ...(bookmarks ? { settings: { layout: v.layout } } : {}),
          ...(search ? { settings: { url_template: v.url_template, placeholder: v.placeholder } } : {}),
          ...(rss ? { settings: { hide_read: v.hide_read === 'true', group_stories: v.group_stories === 'true' } } : {}),
          ...(widget.type === 'briefing' ? { settings: briefingSettings(v) } : {}),
          ...(widget.type === 'calendar' ? { settings: calendarSettings(v) } : {}),
          ...(widget.type === 'tasks' ? { settings: { sort: v.task_sort } } : {}),
          ...(widget.type === 'weather' ? { settings: weatherSettings(v) } : {}),
          ...(widget.type === 'news' ? { settings: newsSettings(v) } : {}),
          ...(status ? { settings: { interval_seconds: Number(v.interval_seconds) } } : {}),
        },
        revision,
      );
      setState(next);
    },
  });
}

export function deleteWidgetDialog(widget: Widget): void {
  openForm({
    title: `Delete “${widget.title}”?`,
    message: widget.type === 'notes' ? 'The note file stays in the notes folder of your data directory.' : widget.type === 'tasks' ? 'The file with its tasks stays in the tasks folder of your data directory.' : 'This removes the widget and its entries.',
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
      { name: 'color', label: 'Tab color', type: 'select', value: category?.color ?? '', options: [...(category ? [] : [['', 'Automatic'] as [string, string]]), ...Object.entries(CATEGORY_COLOR_NAMES)], hint: 'Also shown as a line on the cards of this category.' },
    ],
    onSubmit: async (values) => {
      if (category) {
        setState(await api('PATCH', `/api/categories/${category.id}`, values, revision));
      } else {
        const result = await api<AppState & { created: string }>('POST', '/api/categories', { ...values, color: values.color || undefined });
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

export function settingsDialog(options: { onReload: () => void; onData: () => void }): void {
  const s = ui.data.settings;
  const revision = ui.data.revision;
  openForm({
    title: 'Settings',
    actions: [
      { label: 'Add RSS feed', hint: 'Add one or more feeds to an RSS widget', run: () => addFeedDialog() },
      { label: 'Data', hint: 'Import, export, backup', run: options.onData },
      { label: 'Reload config', hint: 'Re-read the YAML files', run: options.onReload },
    ],
    fields: [
      { name: 'title', label: 'App title', value: s.title, required: true },
      { name: 'theme', label: 'Theme', type: 'select', value: s.theme, options: Object.entries(THEME_NAMES) },
      { name: 'terminal_accent', label: 'Terminal accent', type: 'select', value: s.terminal_accent, options: Object.entries(ACCENT_NAMES) },
      { name: 'scanlines', label: 'CRT scanlines (terminal theme)', type: 'checkbox', value: s.scanlines },
      { name: 'show_favicons', label: 'Show site favicons', type: 'checkbox', value: s.show_favicons },
      {
        name: 'background',
        label: 'Background image (dark themes)',
        type: 'file',
        accept: 'image/png,image/jpeg,image/webp,image/gif',
        binary: true,
        maxBytes: MAX_UPLOAD_BYTES,
        hint: 'PNG, JPG, WebP or GIF, up to 25 MB; large photos are shrunk before upload. Used in Dark, Ember and terminal themes, and in light themes when no light image is set.',
      },
      ...(s.background_image
        ? [{ name: 'remove_background', label: 'Remove the dark theme background image', type: 'checkbox' as const, value: false }]
        : []),
      {
        name: 'background_light',
        label: 'Background image (light themes, optional)',
        type: 'file',
        accept: 'image/png,image/jpeg,image/webp,image/gif',
        binary: true,
        maxBytes: MAX_UPLOAD_BYTES,
        hint: 'PNG, JPG, WebP or GIF, up to 25 MB. Shown in Light, and in System when the system uses light mode.',
      },
      ...(s.background_image_light
        ? [{ name: 'remove_background_light', label: 'Remove the light theme background image', type: 'checkbox' as const, value: false }]
        : []),
      {
        name: 'background_dim',
        label: 'Dark layer over the background (%)',
        type: 'number',
        value: s.background_dim,
        min: 0,
        max: 100,
        required: true,
        hint: '0 shows the picture clearly. 100 hides it behind the page color.',
      },
      {
        name: 'background_blur',
        label: 'Blur of the background (%)',
        type: 'number',
        value: s.background_blur,
        min: 0,
        max: 100,
        required: true,
        hint: '0 keeps the picture sharp. 100 makes it very soft, which helps busy photos.',
      },
      {
        name: 'card_opacity',
        label: 'Card opacity (%)',
        type: 'number',
        value: s.card_opacity,
        min: 0,
        max: 100,
        required: true,
        hint: '100 keeps cards solid. Lower values let the background picture show through.',
      },
      { name: 'cve_details', label: 'Show details on CVE ids in articles', type: 'checkbox', value: s.cve_details, hint: 'The server looks up the ids at GitHub (CVE and CISA lists) and FIRST (EPSS).' },
      { name: 'default_category', label: 'Landing view', type: 'select', value: s.default_category, options: [['all', 'All'], ...categoryOptions()] },
      { name: 'rss_refresh_minutes', label: 'RSS refresh (minutes)', type: 'number', value: s.rss_refresh_minutes, min: 1, max: 10080, required: true },
      { name: 'http_timeout_seconds', label: 'Feed timeout (seconds)', type: 'number', value: s.http_timeout_seconds, min: 1, max: 120, required: true },
    ],
    onSubmit: async (v, files) => {
      const {
        background: _background,
        remove_background: _remove,
        background_light: _backgroundLight,
        remove_background_light: _removeLight,
        ...values
      } = v;
      const uploads: [url: string, file: File, type: string][] = [];
      for (const [field, url, label] of [
        ['background', '/api/background', 'dark theme'],
        ['background_light', '/api/background/light', 'light theme'],
      ] as const) {
        const file = files[field];
        if (!file) continue;
        const type = backgroundType(file);
        if (!type) throw new Error(`Choose a PNG, JPG, WebP or GIF image for the ${label}.`);
        uploads.push([url, file, type]);
      }
      const prepared: [url: string, blob: Blob][] = [];
      for (const [url, file, type] of uploads) {
        const blob = await shrinkImage(file, type);
        if (blob.size > MAX_BACKGROUND_BYTES) throw new Error('The image is still larger than 5 MB after shrinking. Choose a smaller file.');
        prepared.push([url, blob]);
      }

      const settings = {
        ...values,
        scanlines: v.scanlines === 'true',
        show_favicons: v.show_favicons === 'true',
        cve_details: v.cve_details === 'true',
        background_dim: Number(v.background_dim),
        background_blur: Number(v.background_blur),
        card_opacity: Number(v.card_opacity),
        rss_refresh_minutes: Number(v.rss_refresh_minutes),
        http_timeout_seconds: Number(v.http_timeout_seconds),
      };
      const images: Record<string, string | null> = {};
      if (v.remove_background === 'true') images.background_image = null;
      if (v.remove_background_light === 'true') images.background_image_light = null;
      for (const [url, blob] of prepared) {
        const key = url.endsWith('/light') ? 'background_image_light' : 'background_image';
        images[key] = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result).split(',')[1]);
          reader.onerror = () => reject(new Error('Could not read the background image.'));
          reader.readAsDataURL(blob);
        });
      }
      setState(Object.keys(images).length
        ? await api('POST', '/api/settings/appearance', { settings, images }, revision)
        : await api('PATCH', '/api/settings', settings, revision));
    },
  });
}
