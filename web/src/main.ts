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
import { iconButton } from './icons.ts';
import { THEME_NAMES } from './labels.ts';
import * as manage from './manage.ts';
import { packCards } from './packing.ts';
import { inSidebar, renderSidebar, toggleSidebar } from './sidebar.ts';
import './styles.css';
import { bookmarksBody, checkBookmarks } from './widgets/bookmarks.ts';
import { checkSchedule, resolveWorkspace, workspace, workspaceMenu, workspaceWidgets, editWorkspace } from './workspaces.ts';
import { commandKey, commandCenter } from './commands.ts';
import { pulse } from './pulse.ts';
import './hub.css';
import { briefingBody, clearBriefings, loadBriefing } from './widgets/briefing.ts';
import { calendarBody, clearCalendars, loadCalendar } from './widgets/calendar.ts';
import { clearTasks, prepareTaskSnapshot, tasksBody } from './widgets/tasks.ts';
import { clearWeather, loadWeather, weatherBody } from './widgets/weather.ts';
import { clearNews, loadNews, newsBody } from './widgets/news.ts';
import { clearNotes, flushNotes, noteColorClass, notesBody, prepareSnapshot, refreshNotes } from './widgets/notes.ts';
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
  const override = workspace()?.theme;
  if (override) settings = { ...settings, theme: override };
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
  const lightTheme = ['light', 'paper'].includes(settings.theme) || (settings.theme === 'system' && matchMedia('(prefers-color-scheme: light)').matches);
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
  if (workspace()) {
    void updateView({ theme });
    return;
  }
  const current = ui.data.settings.theme;
  if (current !== 'retro-terminal') localStorage.setItem('kickpage-theme', current);
  ui.data.settings.theme = theme;
  applyTheme(ui.data.settings); // instant; the save follows
  void change('PATCH', '/api/settings', { theme });
}

const toggleRetro = () =>
  setTheme(
    (workspace()?.theme || ui.data.settings.theme) === 'retro-terminal'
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
  document.getElementById('compact-toggle')?.setAttribute('aria-pressed', String(compact));
  packCards(gridCards()); // the gaps are smaller
}

// ---- collapsed widgets --------------------------------------------------------
// Folded widgets are remembered in this browser, like the minimized notes.
const COLLAPSED_KEY = 'kickpage-widgets-collapsed';
let collapsed = new Set<string>(
  (() => {
    try {
      const parsed: unknown = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '[]');
      return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
    } catch {
      return [];
    }
  })(),
);

const defaultFolds = collapsed;
function updateView(patch: Partial<NonNullable<ReturnType<typeof workspace>>>) {
  const workspaces = ui.data.settings.workspaces.map((w) => w.id === workspace()?.id ? { ...w, ...patch } : w);
  return change('PATCH', '/api/settings', { workspaces }, ui.data.revision);
}
function persistCollapsed(): void {
  if (workspace()) {
    void updateView({ folded: [...collapsed] });
    return;
  }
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
  const drawn = cards.get(id);
  const widget = workspaceWidgets().find((w) => w.id === id);
  if (drawn && widget) drawn.signature = signatureOf(widget);
  const region = element.querySelector<HTMLElement>('.widget-body');
  region?.setAttribute('aria-hidden', String(folded));
  region?.toggleAttribute('inert', folded);
  const control = element.querySelector<HTMLButtonElement>('.collapse-toggle');
  if (!control) return;
  control.setAttribute('aria-expanded', String(!folded));
  control.title = folded ? 'Expand' : 'Collapse';
  control.setAttribute('aria-label', control.title);
}

function toggleCollapsed(id: string): void {
  if (collapsed.has(id)) collapsed.delete(id);
  else collapsed.add(id);
  persistCollapsed();
  paintCollapsed(id);
  updateCollapseAll();
}

/** Search fields have no title bar to fold into, and the sidebar is minimized as a whole. */
const foldable = (widget: Widget) => widget.type !== 'search' && !inSidebar(widget);

const allCollapsed = () => {
  const widgets = visibleWidgets().filter(foldable);
  return widgets.length > 0 && widgets.every((w) => collapsed.has(w.id));
};

function updateCollapseAll(): void {
  const control = document.querySelector('#collapse-all .more-label');
  if (control) control.textContent = allCollapsed() ? 'Expand all' : 'Collapse all';
}

function toggleAllCollapsed(): void {
  const open = !allCollapsed(); // fold everything unless all are already folded
  for (const widget of visibleWidgets().filter(foldable)) {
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

async function exportBackup(): Promise<void> {
  try {
    await Promise.all([prepareSnapshot(), prepareTaskSnapshot()]);
    const response = await fetch('/api/backup');
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new Error(body.error ?? 'Export failed: HTTP ' + response.status);
    }
    const link = document.createElement('a');
    link.download = 'kickpage-backup-' + new Date().toISOString().slice(0, 10) + '.zip';
    link.href = URL.createObjectURL(await response.blob());
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
  } catch (error) {
    toast((error as Error).message);
  }
}

function dataMenu(): void {
  openMenu('Data', [
    { label: 'Import bookmarks…', hint: 'From a Chrome, Edge, Firefox or Safari export', action: manage.importBookmarksDialog },
    { label: 'Export bookmarks', hint: 'An HTML file any browser can import', href: '/api/export/bookmarks' },
    { label: 'Export feeds (OPML)', hint: 'For use in other feed readers', href: '/api/export/opml' },
    { label: 'Export all data', hint: 'Settings, feeds, bookmarks, notes, tasks and read markers as one zip', action: exportBackup },
    { label: 'Import all data…', hint: 'Restore from such a zip; replaces what is here', action: manage.restoreDialog },
    ...(ui.authRequired ? [{ label: 'Log out', action: () => void logout() }] : []),
  ]);
}

// ---- "more" menu ----------------------------------------------------------------
let menuOpen = false;

function setMenu(open: boolean): void {
  menuOpen = open;
  document.getElementById('more-menu')?.toggleAttribute('hidden', !open);
  document.getElementById('more-toggle')?.setAttribute('aria-expanded', String(open));
}

/** Everything that is not needed all the time. */
function moreMenu(): HTMLElement {
  const theme = workspace()?.theme || ui.data.settings.theme;
  const row = (id: string, label: string, run: () => void, props: Record<string, unknown> = {}, key?: string) =>
    h(
      'button',
      {
        type: 'button',
        id,
        class: 'more-item',
        onclick: () => {
          setMenu(false);
          run();
        },
        ...props,
      },
      h('span', { class: 'more-label' }, label),
      key && h('kbd', { class: 'kbd' }, key),
    );
  const select = h(
    'select',
    {
      id: 'theme-select',
      class: 'input',
      onchange: (e: Event) => setTheme((e.target as HTMLSelectElement).value as Settings['theme']),
    },
    ...Object.entries(THEME_NAMES).map(([value, label]) => h('option', { value }, label)),
  );
  select.value = theme;
  return h(
    'div',
    { class: 'more' },
    iconButton('more', 'More', () => setMenu(!menuOpen), { id: 'more-toggle', 'aria-expanded': String(menuOpen), 'aria-controls': 'more-menu' }),
    h(
      'div',
      { id: 'more-menu', class: 'more-menu', hidden: !menuOpen },
      row('notes-search', 'Search notes', openNotesSearch),
      row('collapse-all', allCollapsed() ? 'Expand all' : 'Collapse all', toggleAllCollapsed),
      row('compact-toggle', 'Compact mode', toggleCompact, { 'aria-pressed': String(compact) }),
      row('retro-toggle', 'Retro terminal', toggleRetro, { 'aria-pressed': String(theme === 'retro-terminal') }, 't'),
      row('shortcuts-help', 'Keyboard shortcuts', openShortcutsHelp, {}, '?'),
      h('label', { class: 'more-theme' }, 'Theme', select),
    ),
  );
}
document.addEventListener('pointerdown', (event) => {
  if (menuOpen && !(event.target as Element).closest('.more')) setMenu(false);
});
document.addEventListener('focusin', (event) => {
  if (menuOpen && !(event.target as Element).closest('.more')) setMenu(false);
});

function header(): void {
  const { settings, categories } = ui.data;
  const retro = (workspace()?.theme || settings.theme) === 'retro-terminal';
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
  const filter = h('input', {
    class: 'input filter-input',
    type: 'search',
    placeholder: 'Filter…',
    'aria-label': 'Filter widgets and bookmarks',
    title: 'Filter widgets and bookmarks (f)',
    autocomplete: 'off',
    value: ui.filter,
    oninput: (event: Event) => {
      ui.filter = (event.target as HTMLInputElement).value;
      applyFilter();
    },
  });

  const bar = $('header');
  // A redraw keeps the focus on the control that caused it, and the place in a row of many tabs.
  const focused = bar.contains(document.activeElement) ? document.activeElement!.id : '';
  const scrolled = bar.querySelector('.tabs')?.scrollLeft ?? 0;
  bar.replaceChildren(
    h(
      'div',
      { class: 'topbar-row' },
      h('h1', { class: 'app-title' }, settings.title),
      h(
        'nav',
        { class: 'tabs', 'aria-label': 'Categories' },
        tab('all', 'All'),
        ...categories.map((c) => tab(c.id, `${retro ? '' : c.icon} ${c.name}`.trim(), c.color)),
      ),
      h(
        'div',
        { class: 'topbar-tools' },
        h('span', { id: 'status-strip', hidden: true }),
        filter,
        moreMenu(),
        button(ui.editing ? 'Done' : 'Settings', toggleEdit, {
          id: 'edit-toggle',
          class: ui.editing ? 'btn-primary' : '',
          'aria-pressed': String(ui.editing),
          title: 'Edit mode (e)',
        }),
      ),
    ),
  );
  bar.append(h('nav', { class: 'hub-nav', 'aria-label': 'Dashboard tools' },
    button('Commands', () => commandCenter(exportBackup), { title: 'Command Center (Ctrl or Cmd + K)' }),
    button(workspace()?.name ?? 'Workspaces', workspaceMenu, { title: 'Smart Workspaces', class: 'hub-switch' }),
    button('Pulse', () => pulse())));
  const tabs = bar.querySelector<HTMLElement>('.tabs')!;
  tabs.scrollLeft = scrolled;
  const current = tabs.querySelector<HTMLElement>('[aria-current]');
  if (current) {
    const left = current.offsetLeft - tabs.offsetLeft;
    if (left < tabs.scrollLeft) tabs.scrollLeft = left - 24;
    else if (left + current.offsetWidth > tabs.scrollLeft + tabs.clientWidth) tabs.scrollLeft = left + current.offsetWidth - tabs.clientWidth + 24;
  }
  if (focused) document.getElementById(focused)?.focus({ preventScroll: true });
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
    h('span', { class: 'muted ml-auto text-xs' }, workspace() ? 'Order and width apply to this workspace. Widget content is shared.' : 'Drag a title bar to reorder, or drop it on a category tab to move it.'),
  );
}

// ---- grid -------------------------------------------------------------------
const gridCards = () => [...$('grid').querySelectorAll<HTMLElement>(':scope > .widget')];
const gridIds = () => gridCards().map((n) => n.dataset.id!);

/** The widgets in the grid. The sidebar shows its own on every tab. */
function visibleWidgets(): Widget[] {
  const { categories } = ui.data;
  const widgets = workspaceWidgets();
  return widgets.filter((w) => !inSidebar(w) && categories.some((c) => c.id === w.category_id) && (ui.category === 'all' || w.category_id === ui.category));
}

function saveOrder(ids: string[]) {
  const view = workspace();
  if (!view) return change('PUT', '/api/layout', { ids });
  const queue = [...ids];
  return updateView({ widgets: view.widgets.map((id) => ids.includes(id) ? queue.shift()! : id) });
}
function moveWidget(id: string, by: number): void {
  const ids = ui.data.widgets.some((w) => w.id === id && inSidebar(w)) ? workspaceWidgets().filter(inSidebar).map((w) => w.id) : gridIds();
  const from = ids.indexOf(id);
  const to = from + by;
  if (to < 0 || to >= ids.length) return;
  ids.splice(to, 0, ...ids.splice(from, 1));
  void saveOrder(ids).then(() =>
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
    case 'calendar':
      return calendarBody(widget);
    case 'tasks':
      return tasksBody(widget);
    case 'weather':
      return weatherBody(widget);
    case 'news':
      return newsBody(widget);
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
  const inSide = workspaceWidgets().some((w) => inSidebar(w) && w.title.toLowerCase().includes(query));
  if (query && cards > 0 && shown === 0 && !inSide) {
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
      iconButton('read', 'Mark all read', () => void markAllRead(widget)),
      iconButton('refresh', 'Refresh', async (event) => {
        const control = event.currentTarget as HTMLButtonElement;
        control.disabled = true;
        await loadFeeds(widget, true);
        control.disabled = false;
      }),
    );
  }
  if (widget.type === 'bookmarks') tools.push(iconButton('links', 'Check links', () => void checkBookmarks(widget)));
  if (widget.type === 'status') tools.push(iconButton('refresh', 'Check now', () => void loadStatus(widget, true)));
  if (widget.type === 'openrouter') tools.push(iconButton('refresh', 'Refresh', () => void loadCredits(widget, true)));
  if (widget.type === 'calendar' && widget.settings.calendars.length) tools.push(iconButton('refresh', 'Refresh', () => void loadCalendar(widget, true)));
  if (widget.type === 'weather' && widget.settings.place) tools.push(iconButton('refresh', 'Refresh', () => void loadWeather(widget, true)));
  if (widget.type === 'news') tools.push(iconButton('refresh', 'Refresh', () => void loadNews(widget, true)));
  if (widget.type === 'briefing') tools.push(button('Create now', () => void loadBriefing(widget, true), { class: 'briefing-create' }));
  if (ui.editing) {
    tools.push(
      iconButton('up', 'Move earlier', () => moveWidget(widget.id, -1), { 'data-move': '-1' }),
      iconButton('down', 'Move later', () => moveWidget(widget.id, 1), { 'data-move': '1' }),
      ...(inSidebar(widget) ? [] : [iconButton('width', `Width ${widget.span} of 3, change`, () => {
        const span = (widget.span % 3) + 1;
        const view = workspace();
        if (view) void updateView({ widths: { ...view.widths, [widget.id]: span } });
        else void change('PATCH', `/api/widgets/${widget.id}`, { span });
      })]),
      iconButton('edit', 'Edit', () => manage.editWidgetDialog(widget)),
      iconButton('trash', 'Delete', () => manage.deleteWidgetDialog(widget)),
    );
  }
  const folded = foldable(widget) && collapsed.has(widget.id);
  if (foldable(widget)) {
    tools.push(
      iconButton('chevron', folded ? 'Expand' : 'Collapse', () => toggleCollapsed(widget.id), { class: 'collapse-toggle', 'aria-expanded': String(!folded) }),
    );
  }
  const noteColor = widget.type === 'notes' ? noteColorClass(widget.id) : '';
  const bare = widget.type === 'search' && !ui.editing; // only the field; edit mode shows the card around it
  return h(
    'section',
    { class: `widget${inSidebar(widget) ? '' : ` span-${widget.span}`}${folded ? ' collapsed' : ''}${bare ? ' widget-bare' : noteColor || ` category-line color-${category.color}`}`, 'data-id': widget.id, 'aria-label': widget.title },
    !bare && h(
      'header',
      { class: 'widget-header' },
      h('h2', { class: 'widget-title' }, widget.title),
      ui.category === 'all' && !inSidebar(widget) && h('span', { class: 'chip' }, category.name),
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
    categories.filter((c) => c.id === widget.category_id).map((c) => [c.name, c.color]),
    ui.category === 'all' && !inSidebar(widget),
    ui.editing,
    collapsed.has(widget.id),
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
  const widget = ui.data && workspaceWidgets().find((w) => w.id === id);
  if (!drawn || !widget) return;
  cards.delete(id);
  if (dragging() || (typing() && drawn.element.contains(document.activeElement))) {
    deferred = true; // forgotten above, so the render that catches up builds it anew
    return;
  }
  const next = cardFor(widget);
  drawn.element.replaceWith(next.element);
  cards.set(id, next);
  packCards(gridCards());
  applyFilter();
}

function grid(): void {
  sortable?.destroy();
  sortable = null;
  const board = $('grid');
  const widgets = visibleWidgets();
  board.classList.toggle('editing', ui.editing);
  board.classList.toggle('packed', widgets.length > 0);
  const next = widgets.map(cardFor);
  const side = workspaceWidgets().filter(inSidebar).map(cardFor);
  cards = new Map([...next, ...side].map((entry) => [entry.element.dataset.id!, entry]));
  renderSidebar(side.map((entry) => entry.element));
  // Leave cards that stay in place alone: moving them would reset their scroll position.
  const elements = next.map((entry) => entry.element);
  if (board.childElementCount !== elements.length || elements.some((element, i) => board.children[i] !== element)) board.replaceChildren(...elements);
  if (!widgets.length) {
    packCards([]);
    board.replaceChildren(h('div', { class: 'empty' }, workspace()
      ? emptyState('No workspace widgets on this tab.', 'Edit workspace', () => editWorkspace(workspace()))
      : emptyState('Nothing here yet.', 'Add widget', manage.addWidgetDialog)));
    return;
  }
  packCards(elements);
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
      const target = !workspace() && dropTarget((event as unknown as { originalEvent?: Event }).originalEvent);
      const widget = ui.data.widgets.find((w) => w.id === id);
      if (target && widget && target !== widget.category_id) {
        void change('PATCH', `/api/widgets/${id}`, { category_id: target });
      } else if (target) {
        rerender();
      } else if (gridIds().join() !== before) {
        void saveOrder(gridIds());
      } else if (deferred) {
        render();
      }
    },
  });
}

// ---- render -----------------------------------------------------------------
let deferred = false;
const dragging = () => document.body.matches('.dragging, .sorting-tasks');
const typing = () => document.activeElement?.matches('#grid input, #grid textarea, .filter-input') ?? false;

function render(): void {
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
  resolveWorkspace();
  collapsed = workspace() ? new Set(workspace()!.folded) : defaultFolds;
  applyTheme(ui.data.settings);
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
  if (ui.data && !document.querySelector('dialog[open]') && commandKey(event, exportBackup)) return;
  if (event.key === 'Escape' && menuOpen) {
    setMenu(false);
    document.getElementById('more-toggle')?.focus();
    return;
  }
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
  else if (event.key === 's') toggleSidebar();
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
  void checkSchedule();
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

// The sidebar stays below the header, whose height depends on the tabs and the theme.
new ResizeObserver(() => {
  const bar = $('header');
  const end = bar.offsetHeight + (parseFloat(getComputedStyle(bar).top) || 0);
  document.documentElement.style.setProperty('--header-end', `${end}px`);
}).observe($('header'));

applyCompact();
// System theme can switch between light and dark while the page is open.
matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => {
  if (ui.data && (workspace()?.theme || ui.data.settings.theme) === 'system') applyTheme(ui.data.settings);
});
onRender(render);
onRenderWidget(renderWidget);
onReset(() => {
  clearFeedCache();
  clearNotes();
  clearCredits();
  clearBriefings();
  clearCalendars();
  clearTasks();
  clearWeather();
  clearNews();
  cards.clear();
});
setUnauthorizedHandler(showLogin);
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let retrySeconds = 2;
let connecting = false;
async function start(): Promise<void> {
  if (connecting || ui.data) return;
  clearTimeout(retryTimer);
  retryTimer = undefined;
  connecting = true;
  const banner = $('banner');
  try {
    const session = await api<{ required: boolean; authenticated: boolean }>('GET', '/api/auth/status');
    ui.authRequired = session.required;
    if (session.required && !session.authenticated) {
      banner.hidden = true;
      showLogin();
      return;
    }
    const initial = await api('GET', '/api/state');
    ui.category = location.hash.slice(1) || initial.settings.default_category;
    setState(initial);
    void checkSchedule();
  } catch (error) {
    if (ui.data) { toast((error as Error).message); return; }
    banner.hidden = false;
    banner.replaceChildren(h('p', {}, `Could not load KickPage: ${(error as Error).message}. Retrying in ${retrySeconds} seconds.`),
      button('Retry now', () => void start()));
    retryTimer = setTimeout(() => void start(), retrySeconds * 1000);
    retrySeconds = Math.min(30, retrySeconds * 2);
  } finally {
    connecting = false;
  }
}
window.addEventListener('online', () => { if (!ui.data && retryTimer) void start(); });
setInterval(() => void checkSchedule(), 30_000);
void start();
