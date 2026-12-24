import Sortable from 'sortablejs';
import type { Settings, Widget } from '../../server/schema.ts';
import { api, setUnauthorizedHandler } from './api.ts';
import type { AppState } from './api.ts';
import { openMenu } from './dialogs.ts';
import { openNotesSearch } from './notes-search.ts';
import { showLogin } from './login.ts';
import { change, onRender, onRenderWidget, onReset, reload, rerender, resetCaches, setState, ui } from './context.ts';
import { button, emptyState, h, relativeTime, toast } from './dom.ts';
import { openShortcutsHelp } from './shortcuts.ts';
import { THEME_NAMES } from './labels.ts';
import * as manage from './manage.ts';
import './styles.css';
import { bookmarksBody, checkBookmarks } from './widgets/bookmarks.ts';
import { briefingBody, clearBriefings, loadBriefing } from './widgets/briefing.ts';
import { clearNotes, flushNotes, noteColorClass, notesBody, refreshNotes } from './widgets/notes.ts';
import { clearCredits, loadCredits, openrouterBody } from './widgets/openrouter.ts';
import { clearFeedCache, loadFeeds, markAllRead, paintNewsTicker, rssBody, showNewest } from './widgets/rss.ts';
import { searchBody } from './widgets/search.ts';
import { loadStatus, paintStatusStrip, statusBody } from './widgets/status.ts';
import { watchlistRulesDialog } from './watchlist.ts';

const $ = (id: string) => document.getElementById(id)!;
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
let sortable: Sortable | null = null;

// ---- theme ------------------------------------------------------------------
let themeFadeTimer: ReturnType<typeof setTimeout> | undefined;
function applyTheme(settings: Settings): void {
  const element = document.documentElement;
  // Fade colors for a moment when the theme changes (not on the first load).
  if (element.dataset.theme && element.dataset.theme !== settings.theme && !reducedMotion.matches) {
    element.classList.add('theme-fade');
    clearTimeout(themeFadeTimer);
    themeFadeTimer = setTimeout(() => element.classList.remove('theme-fade'), 450);
  }
  const root = element.dataset;
  root.theme = settings.theme;
  root.accent = settings.terminal_accent;
  root.scanlines = String(settings.scanlines);
  document.title = settings.title;
  // Light themes can show their own image; without one they use the main image.
  const lightTheme = settings.theme === 'light' || (settings.theme === 'system' && matchMedia('(prefers-color-scheme: light)').matches);
  const lightImage = lightTheme && settings.background_image_light ? settings.background_image_light : '';
  const backgroundName = lightImage || settings.background_image;
  const hasBackground = Boolean(backgroundName);
  element.classList.toggle('has-background', hasBackground);
  if (hasBackground) {
    const path = lightImage ? '/api/background/light' : '/api/background';
    element.style.setProperty('--custom-background', `url("${path}?v=${encodeURIComponent(backgroundName)}")`);
  } else {
    element.style.removeProperty('--custom-background');
  }
  element.style.setProperty('--background-dim', `${settings.background_dim}%`);
  element.style.setProperty('--background-blur', `${settings.background_blur * 0.2}px`);
  element.style.setProperty('--background-scale', String(1 + (settings.background_blur / 100) * 0.1));
  element.style.setProperty('--card-opacity', `${settings.card_opacity}%`);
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

// ---- compact mode -------------------------------------------------------------
// Remembered in this browser, like the folded widgets.
const COMPACT_KEY = 'kickpage-compact';
let compact = (() => {
  try {
    return localStorage.getItem(COMPACT_KEY) === '1';
  } catch {
    return false;
  }
})();

function applyCompact(): void {
  document.documentElement.classList.toggle('compact', compact);
}

function toggleCompact(): void {
  compact = !compact;
  try {
    localStorage.setItem(COMPACT_KEY, compact ? '1' : '0');
  } catch {
    // Storage can be full or blocked; the mode still works for this page view.
  }
  applyCompact();
  document.querySelectorAll<HTMLButtonElement>('[data-compact-toggle]').forEach((control) => {
    control.setAttribute('aria-pressed', String(compact));
    control.title = compact ? 'Compact mode is on' : 'Compact mode is off';
  });
}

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
    resetCaches();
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
  const tab = (id: string, label: string, color?: string) =>
    h(
      'button',
      {
        type: 'button',
        class: 'btn tab',
        'aria-current': ui.category === id ? 'page' : false,
        'data-drop-category': id === 'all' ? false : id,
        onclick: () => selectCategory(id),
      },
      color && h('span', { class: `tab-dot color-${color}`, 'aria-hidden': 'true' }),
      label,
    );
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

  const filter = h('input', {
    class: 'input filter-input',
    type: 'search',
    placeholder: 'Filter widgets…',
    'aria-label': 'Filter widgets and bookmarks',
    autocomplete: 'off',
    value: ui.filter,
    oninput: (event: Event) => {
      ui.filter = (event.target as HTMLInputElement).value;
      applyFilter();
    },
  });

  $('header').replaceChildren(
    h(
      'div',
      { class: 'mx-auto flex w-full max-w-[1500px] flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2' },
      h('h1', { class: 'app-title' }, settings.title),
      h(
        'nav',
        { class: 'flex flex-1 flex-wrap gap-1', 'aria-label': 'Categories' },
        tab('all', 'All'),
        ...categories.map((c) => tab(c.id, `${retro ? '' : c.icon} ${c.name}`.trim(), c.color)),
      ),
      h(
        'div',
        { class: 'flex flex-wrap items-center gap-2' },
        h('span', { id: 'status-strip', hidden: true }),
        filter,
        button('Search notes', openNotesSearch, { title: 'Search all notes' }),
        button(allCollapsed() ? 'Expand all' : 'Collapse all', toggleAllCollapsed, {
          id: 'collapse-all',
          title: 'Fold or open all widgets on this page',
        }),
        button('Compact', toggleCompact, {
          'aria-pressed': String(compact),
          'data-compact-toggle': true,
          title: compact ? 'Compact mode is on' : 'Compact mode is off',
        }),
        button('?', openShortcutsHelp, { 'aria-label': 'Keyboard shortcuts', title: 'Keyboard shortcuts (?)' }),
        select,
        button('>_', toggleRetro, { 'aria-pressed': String(retro), 'aria-label': 'Toggle retro terminal theme', title: 'Retro terminal (t)' }),
        button(ui.editing ? 'Done' : 'Settings', toggleEdit, {
          class: ui.editing ? 'btn-primary' : '',
          'aria-pressed': String(ui.editing),
          title: 'Edit mode (e)',
        }),
      ),
    ),
  );
  paintStatusStrip();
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
    button('Settings', () => manage.settingsDialog({ onReload: () => void reloadConfig(), onData: dataMenu })),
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
    case 'openrouter':
      return openrouterBody(widget);
    case 'briefing':
      return briefingBody(widget);
  }
}

/** Hides cards and bookmark rows that do not contain the filter text. */
function applyFilter(): void {
  const board = $('grid');
  if (!board || !ui.data) return;
  const query = ui.filter.trim().toLowerCase();
  let cards = 0;
  let shown = 0;
  for (const node of board.querySelectorAll<HTMLElement>(':scope > .widget')) {
    cards++;
    const widget = ui.data.widgets.find((w) => w.id === node.dataset.id);
    if (!widget) continue;
    const titleHit = !query || widget.title.toLowerCase().includes(query);
    let hit = titleHit;
    if (widget.type === 'bookmarks') {
      let linkHit = false;
      node.querySelectorAll<HTMLElement>('.rows > .row').forEach((row) => {
        const bookmark = row.querySelector<HTMLElement>('.bookmark');
        const haystack = `${bookmark?.textContent ?? ''} ${bookmark?.getAttribute('title') ?? ''}`.toLowerCase();
        const match = !query || titleHit || haystack.includes(query);
        row.hidden = !match;
        if (match && !titleHit) linkHit = true;
      });
      hit = titleHit || linkHit;
    }
    node.hidden = !hit;
    if (hit) shown++;
  }
  let notice = board.querySelector<HTMLElement>('.filter-empty');
  if (query && cards > 0 && shown === 0) {
    if (!notice) {
      notice = h('p', { class: 'muted empty filter-empty' });
      board.append(notice);
    }
    notice.textContent = `No widgets or bookmarks match “${ui.filter.trim()}”.`;
  } else {
    notice?.remove();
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
  if (widget.type === 'openrouter') tools.push(button('Refresh', () => void loadCredits(widget, true)));
  if (widget.type === 'briefing') tools.push(button('Create now', () => void loadBriefing(widget, true), { class: 'briefing-create' }));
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
    { class: `widget span-${widget.span}${folded ? ' collapsed' : ''}${widget.type === 'notes' ? noteColorClass(widget.id) : ''}`, 'data-id': widget.id, 'aria-label': widget.title },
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

// ---- card reuse ---------------------------------------------------------------
interface Drawn {
  signature: string;
  element: HTMLElement;
}
/** The cards on screen. A render only rebuilds those whose configuration changed. */
let cards = new Map<string, Drawn>();

/** Everything outside the widget's own live data that its card shows. */
function signatureOf(widget: Widget): string {
  const { settings, categories } = ui.data;
  return JSON.stringify([
    { ...widget, order: 0 },
    categories.find((c) => c.id === widget.category_id)?.name,
    ui.category === 'all',
    ui.editing,
    widget.type === 'rss' && [settings.watchlist_rules, settings.cve_details],
    widget.type === 'bookmarks' && settings.show_favicons,
  ]);
}

function cardFor(widget: Widget): Drawn {
  const signature = signatureOf(widget);
  const drawn = cards.get(widget.id);
  return drawn?.signature === signature ? drawn : { signature, element: card(widget) };
}

/** Redraws a single card in place. */
function renderWidget(id: string): void {
  const drawn = cards.get(id);
  const widget = ui.data?.widgets.find((w) => w.id === id);
  if (!drawn || !widget) return;
  cards.delete(id);
  if (dragging() || (typing() && drawn.element.contains(document.activeElement))) {
    deferred = true; // forgotten above, so the render that catches up builds it anew
    return;
  }
  const next = cardFor(widget);
  drawn.element.replaceWith(next.element);
  cards.set(id, next);
  applyFilter();
}

function grid(): void {
  sortable?.destroy();
  sortable = null;
  const board = $('grid');
  const widgets = visibleWidgets();
  board.classList.toggle('editing', ui.editing);
  const next = widgets.map(cardFor);
  cards = new Map(next.map((entry) => [entry.element.dataset.id!, entry]));
  // Leave cards that stay in place alone: moving them would reset their scroll position.
  const elements = next.map((entry) => entry.element);
  if (board.childElementCount !== elements.length || elements.some((element, i) => board.children[i] !== element)) board.replaceChildren(...elements);
  if (!widgets.length) {
    cards.clear();
    board.replaceChildren(h('div', { class: 'empty' }, emptyState('Nothing here yet.', 'Add widget', manage.addWidgetDialog)));
    return;
  }
  applyFilter();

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
      } else if (deferred) {
        render();
      }
    },
  });
}

// ---- render -----------------------------------------------------------------
let deferred = false;
const dragging = () => document.body.classList.contains('dragging');
const typing = () => document.activeElement?.matches('#grid input, #grid textarea, .filter-input') ?? false;

function render(): void {
  applyTheme(ui.data.settings);
  const banner = $('banner');
  banner.hidden = !ui.data.config_error;
  banner.textContent = ui.data.config_error
    ? `Config files have errors; showing the last valid version. UI saves are blocked until fixed.\n${ui.data.config_error}`
    : '';
  // Do not rebuild under someone's fingers; catch up when the field loses focus or the card is dropped.
  if (typing() || dragging()) {
    deferred = true;
    return;
  }
  deferred = false;
  header();
  paintNewsTicker();
  toolbar();
  grid();
}

async function checkForChanges(): Promise<void> {
  if (document.hidden || !ui.data) return;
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
  } else if (event.key === 'f') {
    event.preventDefault();
    document.querySelector<HTMLInputElement>('.filter-input')?.focus();
  } else if (event.key === '?') {
    event.preventDefault();
    openShortcutsHelp();
  } else if (event.key === 'e') toggleEdit();
  else if (event.key === 't') toggleRetro();
  else if (/^[0-9]$/.test(event.key) && ids[Number(event.key)]) selectCategory(ids[Number(event.key)]);
});

document.addEventListener('focusout', () => setTimeout(() => deferred && !typing() && !dragging() && render()));
window.addEventListener('pagehide', () => void flushNotes(true));
window.addEventListener('focus', () => {
  void checkForChanges();
  refreshNotes();
});
document.addEventListener('visibilitychange', () => {
  // Hiding is the last moment that is sure to be noticed on phones, so save now.
  if (document.hidden) return void flushNotes();
  void checkForChanges();
  refreshNotes();
  refreshFeeds();
});
window.addEventListener('hashchange', () => {
  if (!ui.data) return;
  const id = location.hash.slice(1);
  selectCategory(ui.data.categories.some((c) => c.id === id) ? id : 'all');
});

setInterval(() => void checkForChanges(), 10_000);
/** Updates relative times and stale feeds. Hidden tabs wait until they are shown again. */
function refreshFeeds(): void {
  if (!ui.data || document.hidden) return;
  document.querySelectorAll<HTMLElement>('time[data-time]').forEach((n) => (n.textContent = relativeTime(n.dataset.time!)));
  for (const widget of visibleWidgets()) {
    if (widget.type === 'rss') void loadFeeds(widget);
    else if (widget.type === 'briefing') void loadBriefing(widget);
  }
}
setInterval(refreshFeeds, 60_000);

applyCompact();
// System theme can switch between light and dark while the page is open.
matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => {
  if (ui.data?.settings.theme === 'system') applyTheme(ui.data.settings);
});
onRender(render);
onRenderWidget(renderWidget);
onReset(() => {
  clearFeedCache();
  clearNotes();
  clearCredits();
  clearBriefings();
  cards.clear();
});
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
