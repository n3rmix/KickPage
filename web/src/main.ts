import Sortable from 'sortablejs';
import type { Settings, Widget } from '../../server/schema.ts';
import { api, setUnauthorizedHandler } from './api.ts';
import type { AppState } from './api.ts';
import { openMenu } from './dialogs.ts';
import { openNotesSearch } from './notes-search.ts';
import { showLogin } from './login.ts';
import { change, onRender, reload, rerender, setState, ui } from './context.ts';
import { button, h, relativeTime, toast } from './dom.ts';
import { THEME_NAMES } from './labels.ts';
import * as manage from './manage.ts';
import './styles.css';
import { bookmarksBody, checkBookmarks } from './widgets/bookmarks.ts';
import { clearNotes, flushNotes, notesBody } from './widgets/notes.ts';
import { clearFeedCache, loadFeeds, markAllRead, rssBody, showNewest } from './widgets/rss.ts';
import { searchBody } from './widgets/search.ts';
import { loadStatus, statusBody } from './widgets/status.ts';
import { watchlistRulesDialog } from './watchlist.ts';

const $ = (id: string) => document.getElementById(id)!;
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
let sortable: Sortable | null = null;

// ---- theme ------------------------------------------------------------------
function applyTheme(settings: Settings): void {
  const root = document.documentElement.dataset;
  root.theme = settings.theme;
  root.accent = settings.terminal_accent;
  root.scanlines = String(settings.scanlines);
  document.title = settings.title;
}

function setTheme(theme: Settings['theme']): void {
  const current = ui.data.settings.theme;
  if (current !== 'retro-terminal') localStorage.setItem('kickpage-theme', current);
  ui.data.settings.theme = theme;
  applyTheme(ui.data.settings); // instant; the save follows
  void change('PATCH', '/api/settings', { theme });
}

const toggleRetro = () =>
  setTheme(
    ui.data.settings.theme === 'retro-terminal'
      ? ((localStorage.getItem('kickpage-theme') as Settings['theme'] | null) ?? 'dark')
      : 'retro-terminal',
  );

// ---- collapsed widgets --------------------------------------------------------
// Folded widgets are remembered in this browser, like the minimized notes.
const COLLAPSED_KEY = 'kickpage-widgets-collapsed';
const collapsed = new Set<string>(
  (() => {
    try {
      const parsed: unknown = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '[]');
      return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
    } catch {
      return [];
    }
  })(),
);

function persistCollapsed(): void {
  try {
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsed]));
  } catch {
    // Storage can be full or blocked; the fold still works for this page view.
  }
}

/** Folds or opens one card in place, so the height change animates. */
function paintCollapsed(id: string): void {
  const folded = collapsed.has(id);
  const element = document.querySelector<HTMLElement>(`[data-id="${id}"]`);
  if (!element) return;
  element.classList.toggle('collapsed', folded);
  const region = element.querySelector<HTMLElement>('.widget-body');
  region?.setAttribute('aria-hidden', String(folded));
  region?.toggleAttribute('inert', folded);
  const control = element.querySelector<HTMLButtonElement>('.collapse-toggle');
  if (!control) return;
  control.textContent = folded ? 'Expand' : 'Collapse';
  control.setAttribute('aria-expanded', String(!folded));
  control.title = folded ? 'Expand this widget' : 'Fold this widget';
}

function toggleCollapsed(id: string): void {
  if (collapsed.has(id)) collapsed.delete(id);
  else collapsed.add(id);
  persistCollapsed();
  paintCollapsed(id);
  updateCollapseAll();
}

const allCollapsed = () => {
  const widgets = visibleWidgets();
  return widgets.length > 0 && widgets.every((w) => collapsed.has(w.id));
};

function updateCollapseAll(): void {
  const control = document.getElementById('collapse-all');
  if (control) control.textContent = allCollapsed() ? 'Expand all' : 'Collapse all';
}

function toggleAllCollapsed(): void {
  const open = !allCollapsed(); // fold everything unless all are already folded
  for (const widget of visibleWidgets()) {
    if (open) collapsed.add(widget.id);
    else collapsed.delete(widget.id);
    paintCollapsed(widget.id);
  }
  persistCollapsed();
  updateCollapseAll();
}

// ---- navigation -------------------------------------------------------------
function selectCategory(id: string): void {
  ui.category = id;
  history.replaceState(null, '', `#${id}`);
  rerender();
}

function toggleEdit(): void {
  ui.editing = !ui.editing;
  rerender();
}

async function reloadConfig(): Promise<void> {
  try {
    clearFeedCache();
    clearNotes();
    setState(await api('POST', '/api/reload'));
    toast(ui.data.config_error ? 'The config files have errors' : 'Configuration reloaded');
  } catch (error) {
    toast((error as Error).message);
  }
}

async function logout(): Promise<void> {
  await api('POST', '/api/logout').catch(() => {});
  location.reload();
}

function dataMenu(): void {
  openMenu('Data', [
    { label: 'Import bookmarks…', hint: 'From a Chrome, Edge, Firefox or Safari export', action: manage.importBookmarksDialog },
    { label: 'Export bookmarks', hint: 'An HTML file any browser can import', href: '/api/export/bookmarks' },
    { label: 'Export feeds (OPML)', hint: 'For use in other feed readers', href: '/api/export/opml' },
    { label: 'Export all data', hint: 'Settings, feeds, bookmarks, notes and read markers as one zip', href: '/api/backup' },
    { label: 'Import all data…', hint: 'Restore from such a zip; replaces what is here', action: manage.restoreDialog },
    ...(ui.authRequired ? [{ label: 'Log out', action: () => void logout() }] : []),
  ]);
}

function header(): void {
  const { settings, categories } = ui.data;
  const retro = settings.theme === 'retro-terminal';
  const tab = (id: string, label: string) =>
    button(label, () => selectCategory(id), {
      class: 'tab',
      'aria-current': ui.category === id ? 'page' : false,
      'data-drop-category': id === 'all' ? false : id,
    });
  const select = h(
    'select',
    {
      class: 'input w-auto',
      'aria-label': 'Theme',
      onchange: (e: Event) => setTheme((e.target as HTMLSelectElement).value as Settings['theme']),
    },
    ...Object.entries(THEME_NAMES).map(([value, label]) => h('option', { value }, label)),
  );
  select.value = settings.theme;

  $('header').replaceChildren(
    h(
      'div',
      { class: 'mx-auto flex w-full max-w-[1500px] flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2' },
      h('h1', { class: 'app-title' }, settings.title),
      h(
        'nav',
        { class: 'flex flex-1 flex-wrap gap-1', 'aria-label': 'Categories' },
        tab('all', 'All'),
        ...categories.map((c) => tab(c.id, `${retro ? '' : c.icon} ${c.name}`.trim())),
      ),
      h(
        'div',
        { class: 'flex flex-wrap items-center gap-2' },
        button('Search notes', openNotesSearch, { title: 'Search all notes' }),
        button(allCollapsed() ? 'Expand all' : 'Collapse all', toggleAllCollapsed, {
          id: 'collapse-all',
          title: 'Fold or open all widgets on this page',
        }),
        button('Add RSS feed', () => manage.addFeedDialog()),
        button('Data', dataMenu, { title: 'Import, export, backup' }),
        button('Reload config', () => void reloadConfig(), { title: 'Re-read the YAML files' }),
        select,
        button('>_', toggleRetro, { 'aria-pressed': String(retro), 'aria-label': 'Toggle retro terminal theme', title: 'Retro terminal (t)' }),
        button(ui.editing ? 'Done' : 'Edit', toggleEdit, {
          class: ui.editing ? 'btn-primary' : '',
          'aria-pressed': String(ui.editing),
          title: 'Edit mode (e)',
        }),
      ),
    ),
  );
}

function toolbar(): void {
  const bar = $('toolbar');
  bar.hidden = !ui.editing;
  if (!ui.editing) return bar.replaceChildren();

  const { categories } = ui.data;
  const index = categories.findIndex((c) => c.id === ui.category);
  const category = categories[index];
  const reorder = (by: number) => {
    const ids = categories.map((c) => c.id);
    ids.splice(index + by, 0, ...ids.splice(index, 1));
    void change('PUT', '/api/categories/order', { ids });
  };
  bar.replaceChildren(
    button('+ Widget', manage.addWidgetDialog),
    button('+ Category', () => manage.categoryDialog()),
    button('Settings', manage.settingsDialog),
    button('Watchlist', watchlistRulesDialog, { title: 'Rules for every RSS widget' }),
    ...(category
      ? [
          h('span', { class: 'muted ml-3 text-sm' }, `${category.name}:`),
          button('Rename', () => manage.categoryDialog(category)),
          ...(index > 0 ? [button('← Move', () => reorder(-1))] : []),
          ...(index < categories.length - 1 ? [button('Move →', () => reorder(1))] : []),
          ...(categories.length > 1 ? [button('Delete', () => manage.deleteCategoryDialog(category))] : []),
        ]
      : []),
    h('span', { class: 'muted ml-auto text-xs' }, 'Drag a title bar to reorder, or drop it on a category tab to move it.'),
  );
}

// ---- grid -------------------------------------------------------------------
const gridIds = () => [...$('grid').querySelectorAll<HTMLElement>(':scope > .widget')].map((n) => n.dataset.id!);

function visibleWidgets(): Widget[] {
  const { widgets, categories } = ui.data;
  return widgets.filter((w) => categories.some((c) => c.id === w.category_id) && (ui.category === 'all' || w.category_id === ui.category));
}

function moveWidget(id: string, by: number): void {
  const ids = gridIds();
  const from = ids.indexOf(id);
  const to = from + by;
  if (to < 0 || to >= ids.length) return;
  ids.splice(to, 0, ...ids.splice(from, 1));
  void change('PUT', '/api/layout', { ids }).then(() =>
    document.querySelector<HTMLElement>(`[data-id="${id}"] [data-move="${by}"]`)?.focus(),
  );
}

function body(widget: Widget): HTMLElement {
  switch (widget.type) {
    case 'bookmarks':
      return bookmarksBody(widget);
    case 'rss':
      return rssBody(widget, manage.addFeedDialog);
    case 'search':
      return searchBody(widget);
    case 'notes':
      return notesBody(widget);
    case 'status':
      return statusBody(widget);
  }
}

function card(widget: Widget): HTMLElement {
  const category = ui.data.categories.find((c) => c.id === widget.category_id)!;
  const tools: HTMLElement[] = [];
  if (widget.type === 'rss') {
    tools.push(
      button('Mark all read', () => void markAllRead(widget)),
      button('Refresh', async (event) => {
        const control = event.currentTarget as HTMLButtonElement;
        control.disabled = true;
        await loadFeeds(widget, true);
        control.disabled = false;
      }),
    );
  }
  if (widget.type === 'bookmarks') tools.push(button('Check links', () => void checkBookmarks(widget)));
  if (widget.type === 'status') tools.push(button('Check now', () => void loadStatus(widget, true)));
  if (ui.editing) {
    tools.push(
      button('↑', () => moveWidget(widget.id, -1), { 'aria-label': 'Move earlier', 'data-move': '-1' }),
      button('↓', () => moveWidget(widget.id, 1), { 'aria-label': 'Move later', 'data-move': '1' }),
      button(`${widget.span}×`, () => void change('PATCH', `/api/widgets/${widget.id}`, { span: (widget.span % 3) + 1 }), {
        'aria-label': `Width ${widget.span} of 3, change`,
        title: 'Change width',
      }),
      button('Edit', () => manage.editWidgetDialog(widget)),
      button('Del', () => manage.deleteWidgetDialog(widget)),
    );
  }
  const folded = collapsed.has(widget.id);
  tools.push(
    button(folded ? 'Expand' : 'Collapse', () => toggleCollapsed(widget.id), {
      class: 'collapse-toggle',
      'aria-expanded': String(!folded),
      title: folded ? 'Expand this widget' : 'Fold this widget',
    }),
  );
  return h(
    'section',
    { class: `widget span-${widget.span}${folded ? ' collapsed' : ''}`, 'data-id': widget.id, 'aria-label': widget.title },
    h(
      'header',
      { class: 'widget-header' },
      h('h2', { class: 'widget-title' }, widget.title),
      ui.category === 'all' && h('span', { class: 'chip' }, category.name),
      widget.type === 'rss' &&
        h('button', {
          type: 'button',
          class: 'chip unread-chip',
          hidden: true,
          title: 'Show the newest article',
          onclick: () => showNewest(widget.id),
        }),
      widget.type === 'rss' && h('span', { class: 'chip saved-chip', hidden: true }),
      h('div', { class: 'widget-tools' }, ...tools),
    ),
    h('div', { class: 'widget-body', 'aria-hidden': String(folded), inert: folded }, body(widget)),
  );
}

/** Where the pointer was released, for drops onto a category tab. */
function dropTarget(event: Event | undefined): string | undefined {
  if (!event) return;
  const point = 'changedTouches' in event ? (event as TouchEvent).changedTouches[0] : (event as MouseEvent);
  return document.elementFromPoint(point.clientX, point.clientY)?.closest<HTMLElement>('[data-drop-category]')?.dataset.dropCategory;
}

function grid(): void {
  sortable?.destroy();
  sortable = null;
  const board = $('grid');
  const widgets = visibleWidgets();
  board.classList.toggle('editing', ui.editing);
  board.replaceChildren(...widgets.map(card));
  if (!widgets.length) {
    board.replaceChildren(h('p', { class: 'muted empty' }, 'Nothing here yet. Turn on Edit mode to add a widget.'));
    return;
  }

  // Dragging works in normal view too. Widgets shift while you drag, and the order is saved on drop.
  const before = widgets.map((w) => w.id).join();
  sortable = new Sortable(board, {
    draggable: '.widget',
    handle: '.widget-header',
    filter: 'button, a, input, select, textarea',
    preventOnFilter: false,
    animation: reducedMotion.matches ? 0 : 180,
    ghostClass: 'sortable-ghost',
    fallbackClass: 'sortable-fallback',
    forceFallback: true, // same pointer behaviour for mouse and touch in every browser
    fallbackTolerance: 4,
    onStart: () => document.body.classList.add('dragging'),
    onEnd: (event) => {
      document.body.classList.remove('dragging');
      const id = (event.item as HTMLElement).dataset.id!;
      const target = dropTarget((event as unknown as { originalEvent?: Event }).originalEvent);
      const widget = ui.data.widgets.find((w) => w.id === id);
      if (target && widget && target !== widget.category_id) {
        void change('PATCH', `/api/widgets/${id}`, { category_id: target });
      } else if (target) {
        rerender();
      } else if (gridIds().join() !== before) {
        void change('PUT', '/api/layout', { ids: gridIds() });
      }
    },
  });
}

// ---- render -----------------------------------------------------------------
let deferred = false;
const typing = () => document.activeElement?.matches('#grid input, #grid textarea') ?? false;

function render(): void {
  applyTheme(ui.data.settings);
  const banner = $('banner');
  banner.hidden = !ui.data.config_error;
  banner.textContent = ui.data.config_error
    ? `Config files have errors; showing the last valid version. UI saves are blocked until fixed.\n${ui.data.config_error}`
    : '';
  // Do not rebuild under someone's fingers; catch up when the field loses focus.
  if (typing()) {
    deferred = true;
    return;
  }
  deferred = false;
  header();
  toolbar();
  grid();
}

async function checkForChanges(): Promise<void> {
  if (document.hidden) return;
  try {
    const latest = await api<Pick<AppState, 'revision' | 'config_error'>>('GET', '/api/revision');
    if (latest.revision !== ui.data.revision || latest.config_error !== ui.data.config_error) await reload();
  } catch {
    // Server restarting; try again on the next tick.
  }
}

document.addEventListener('keydown', (event) => {
  const target = event.target as HTMLElement;
  if (!ui.data || event.metaKey || event.ctrlKey || event.altKey || document.querySelector('dialog[open]')) return;
  if (target.matches('input, textarea, select')) {
    if (event.key === 'Escape') target.blur();
    return;
  }
  const ids = ['all', ...ui.data.categories.map((c) => c.id)];
  if (event.key === '/') {
    event.preventDefault();
    document.querySelector<HTMLInputElement>('.search-input')?.focus();
  } else if (event.key === 'e') toggleEdit();
  else if (event.key === 't') toggleRetro();
  else if (/^[0-9]$/.test(event.key) && ids[Number(event.key)]) selectCategory(ids[Number(event.key)]);
});

document.addEventListener('focusout', () => setTimeout(() => deferred && !typing() && render()));
window.addEventListener('pagehide', flushNotes);
window.addEventListener('focus', () => void checkForChanges());
window.addEventListener('hashchange', () => {
  const id = location.hash.slice(1);
  selectCategory(ui.data.categories.some((c) => c.id === id) ? id : 'all');
});

setInterval(() => void checkForChanges(), 10_000);
setInterval(() => {
  document.querySelectorAll<HTMLElement>('time[data-time]').forEach((n) => (n.textContent = relativeTime(n.dataset.time!)));
  for (const widget of visibleWidgets()) if (widget.type === 'rss') void loadFeeds(widget);
}, 60_000);

onRender(render);
setUnauthorizedHandler(showLogin);
try {
  const session = await api<{ required: boolean; authenticated: boolean }>('GET', '/api/auth/status');
  ui.authRequired = session.required;
  if (session.required && !session.authenticated) {
    showLogin();
  } else {
    const initial = await api('GET', '/api/state');
    ui.category = location.hash.slice(1) || initial.settings.default_category;
    setState(initial);
  }
} catch (error) {
  toast((error as Error).message);
}
