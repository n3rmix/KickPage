import type { Feed, Rule, Widget } from '../../../server/schema.ts';
import { api } from '../api.ts';
import { workspaceWidgets } from '../workspaces.ts';
import { addToNoteDialog } from '../article-note.ts';
import { addToTasksDialog } from '../article-task.ts';
import { change, setState, ui, undoable } from '../context.ts';
import { openForm } from '../dialogs.ts';
import { openRuleForm, ruleText } from '../rule-form.ts';
import { button, emptyState, h, relativeTime, toast } from '../dom.ts';
import { cveBadges } from './cves.ts';
import { loadCached } from './loader.ts';
import type { Cached } from './loader.ts';

type RssWidget = Extract<Widget, { type: 'rss' }>;

interface Item {
  title: string;
  link: string;
  published: string | null;
  snippet: string;
  source: string;
  key: string;
  read: boolean;
  saved: boolean;
  matches: string[];
  cves: string[];
  /** Reports of the same story by other feeds. */
  related: { key: string; title: string; link: string; source: string; published: string | null }[];
}
interface SavedItem {
  key: string;
  title: string;
  link: string;
  source: string;
  saved_at: number;
}
interface FeedData {
  feeds: { name: string; feed_url: string; error: string | null; fetched_at: string | null }[];
  items: Item[];
  unread: number;
  hidden: number;
  broken_rules: string[];
  saved_items: SavedItem[];
}
interface CachedFeed extends Cached<FeedData> {
  /** Article keys that were present on the last load. */
  known?: Set<string>;
  /** Article keys that arrived after the first load, until the pulse is cleared. */
  fresh?: Set<string>;
}

const cache = new Map<string, CachedFeed>();
/** Stories whose other sources are unfolded, by article key. */
const unfolded = new Set<string>();
/** Everything that is read or unread together. */
const storyKeys = (item: Item) => [item.key, ...item.related.map((other) => other.key)];
/** A little under the 60 second timer, or every second turn would find the answer still fresh and skip it. */
const STALE_MS = 50_000;

export const clearFeedCache = () => cache.clear();

const card = (id: string) => document.querySelector(`[data-id="${id}"]`);

/** The "n new" counter in the widget header. */
function updateChip(id: string): void {
  const chip = card(id)?.querySelector<HTMLElement>('.unread-chip');
  const unread = cache.get(id)?.data?.items.filter((item) => !item.read).length ?? 0;
  if (chip) {
    chip.hidden = unread === 0;
    chip.textContent = `${unread} new`;
  }
}

/** The "N saved" counter in the widget header. */
function updateSavedChip(id: string): void {
  const chip = card(id)?.querySelector<HTMLElement>('.saved-chip');
  const saved = cache.get(id)?.data?.saved_items?.length ?? 0;
  if (chip) {
    chip.hidden = saved === 0;
    chip.textContent = `${saved} saved`;
  }
}

/** Updates read state in memory and on screen without redrawing (keeps the list's scroll position). */
function applyRead(widgetId: string, keys: string[], read: boolean): void {
  const entry = cache.get(widgetId);
  for (const item of entry?.data?.items ?? []) if (keys.includes(item.key)) item.read = read;
  for (const key of keys) {
    const row = card(widgetId)?.querySelector<HTMLElement>(`[data-key="${key}"]`);
    if (!row) continue;
    row.classList.toggle('read', read);
    const toggle = row.querySelector<HTMLButtonElement>('.read-toggle');
    if (toggle) {
      toggle.textContent = read ? '↺' : '✓';
      toggle.setAttribute('aria-label', read ? 'Mark as unread' : 'Mark as read');
      toggle.title = toggle.getAttribute('aria-label')!;
    }
  }
  updateChip(widgetId);
}

function setRead(widgetId: string, keys: string[], read: boolean): void {
  applyRead(widgetId, keys, read);
  api('POST', `/api/widgets/${widgetId}/read`, { keys, read }).catch((error: Error) => {
    applyRead(widgetId, keys, !read);
    toast(`Could not save read state: ${error.message}`);
  });
}

/** Marks articles that were not in the previous load, so they slide in and pulse. */
function trackNewItems(entry: CachedFeed, data: FeedData): void {
  const keys = data.items.flatMap(storyKeys);
  const fresh = entry.fresh ?? new Set<string>();
  if (!entry.known) {
    // First load: everything is old news.
    entry.known = new Set(keys);
    entry.fresh = fresh;
    return;
  }
  // A story that gets another source is not a new article.
  for (const item of data.items) if (!storyKeys(item).some((key) => entry.known!.has(key))) fresh.add(item.key);
  for (const key of keys) {
    entry.known.add(key);
  }
  const current = new Set(keys);
  for (const key of fresh) if (!current.has(key)) fresh.delete(key);
  entry.fresh = fresh;
}

/** Scrolls to the newest new or unread article and clears the new-item pulse. */
export function showNewest(id: string): void {
  const root = card(id);
  if (!root) return;
  const rows = [...root.querySelectorAll<HTMLElement>('.rss-content ul.articles:first-of-type > .article')];
  const target =
    rows.find((row) => row.classList.contains('fresh') && !row.classList.contains('read')) ??
    rows.find((row) => row.classList.contains('fresh')) ??
    rows.find((row) => !row.classList.contains('read')) ??
    rows[0];
  target?.scrollIntoView({
    block: 'center',
    behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
  });
  for (const row of rows) row.classList.remove('fresh');
  cache.get(id)?.fresh?.clear();
}

function relatedList(item: Item, onOpen?: () => void): HTMLElement {
  return h(
    'ul',
    { class: 'related' },
    ...item.related.map(({ title, link, source, published }) =>
      h(
        'li',
        {},
        h('span', { class: 'muted' }, `${source}: `),
        link ? h('a', { href: link, target: '_blank', rel: 'noopener noreferrer', onclick: onOpen, onauxclick: onOpen }, title) : title,
        published && h('span', { class: 'muted' }, ' · ', h('time', { datetime: published, 'data-time': published }, relativeTime(published))),
      ),
    ),
  );
}

/** "3 sources" on a story, which unfolds the other reports in place. */
function sourcesToggle(widgetId: string, item: Item): HTMLElement | false {
  if (!item.related.length) return false;
  const count = new Set([item.source, ...item.related.map((other) => other.source)]).size;
  const open = unfolded.has(item.key);
  return h(
    'button',
    {
      type: 'button',
      class: 'chip sources-chip',
      'aria-expanded': String(open),
      title: open ? 'Hide the other reports' : 'Show the other reports',
      onclick: (event: MouseEvent) => {
        const control = event.currentTarget as HTMLElement;
        const row = control.closest('.article')!;
        if (unfolded.delete(item.key)) row.querySelector('.related')?.remove();
        else {
          unfolded.add(item.key);
          row.append(relatedList(item, () => setRead(widgetId, storyKeys(item), true)));
        }
        control.setAttribute('aria-expanded', String(unfolded.has(item.key)));
        control.title = unfolded.has(item.key) ? 'Hide the other reports' : 'Show the other reports';
      },
    },
    count > 1 ? `${count} sources` : `${item.related.length + 1} reports`,
  );
}

/** Opens a small side panel with the article summary and a link to the original site. */
function openPreview(widget: RssWidget, item: Item): void {
  document.querySelector('.preview-panel')?.remove();
  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') close();
  };
  const close = () => {
    panel.remove();
    document.removeEventListener('keydown', onKey);
  };
  const panel = h(
    'aside',
    { class: 'preview-panel', role: 'dialog', 'aria-label': 'Article preview' },
    h(
      'div',
      { class: 'flex items-start justify-between gap-3' },
      h('h2', { class: 'text-base font-semibold' }, item.title),
      button('Close', close),
    ),
    h(
      'p',
      { class: 'muted text-xs' },
      item.source,
      item.published && ' · ',
      item.published && h('time', { datetime: item.published, 'data-time': item.published }, relativeTime(item.published)),
    ),
    item.matches.length > 0 && h('div', {}, ...item.matches.map((label) => h('span', { class: 'match' }, label))),
    h('p', { class: 'preview-text text-sm' }, item.snippet || 'No summary for this article.'),
    cveBadges(item.cves, 20),
    item.related.length > 0 && h('div', {}, h('h3', { class: 'muted text-xs font-semibold uppercase' }, 'Also reported by'), relatedList(item)),
    h(
      'div',
      { class: 'mt-auto flex flex-wrap gap-2' },
      item.link && h('a', { class: 'btn btn-primary', href: item.link, target: '_blank', rel: 'noopener noreferrer' }, 'Open original ↗'),
      button('Add to note', () => addToNoteDialog(item, widget.category_id)),
      button('Add to tasks', () => addToTasksDialog(item, widget.category_id)),
    ),
  );
  document.addEventListener('keydown', onKey);
  document.body.append(panel);
  panel.querySelector<HTMLElement>('button, a')?.focus();
}

/** Saves or unsaves articles and shows the updated list from the server. */
async function setSaved(widgetId: string, keys: string[], saved: boolean): Promise<void> {
  try {
    const data = await api<FeedData>('POST', `/api/widgets/${widgetId}/save`, { keys, saved });
    const entry = cache.get(widgetId) ?? { key: '', at: 0 };
    entry.data = data;
    entry.at = Date.now();
    cache.set(widgetId, entry);
    paint(widgetId);
  } catch (error) {
    toast(`Could not save article: ${(error as Error).message}`);
  }
}

export async function markAllRead(widget: RssWidget): Promise<void> {
  try {
    const entry = cache.get(widget.id) ?? { key: '', at: 0 };
    entry.data = await api<FeedData>('POST', `/api/widgets/${widget.id}/read-all`);
    entry.fresh?.clear();
    entry.at = Date.now();
    cache.set(widget.id, entry);
    paint(widget.id);
  } catch (error) {
    toast((error as Error).message);
  }
}

/** Fades the last lines of a list while there is more to scroll to. */
function fadeEnd(list: HTMLElement): HTMLElement {
  const update = () => list.classList.toggle('more', list.scrollHeight - list.scrollTop - list.clientHeight > 4);
  list.addEventListener('scroll', update, { passive: true });
  const observer = new ResizeObserver(update); // also runs once the list is on the page
  observer.observe(list);
  for (const row of list.children) observer.observe(row);
  return list;
}

function content(widget: RssWidget, entry: CachedFeed): HTMLElement[] {
  if (!entry.data) return [h('p', { class: 'muted text-sm' }, entry.failure ?? 'Loading…')];
  const notices = [
    ...entry.data.feeds
      .filter((f) => f.error)
      .map((f) =>
        h(
          'p',
          { class: 'badge-error' },
          h('strong', {}, f.name),
          ` ${f.error}${f.fetched_at ? ` (showing items from ${relativeTime(f.fetched_at)})` : ''}`,
        ),
      ),
    ...entry.data.broken_rules.map((rule) => h('p', { class: 'badge-error' }, `Rule “${rule}” took too long and was skipped.`)),
  ];

  const items = entry.data.items.map((item, position) =>
    h(
      'li',
      {
        class: `article${position === 0 ? ' lead' : ''}${item.read ? ' read' : ''}${item.matches.length ? ' hit' : ''}${item.saved ? ' saved' : ''}${entry.fresh?.has(item.key) ? ' fresh' : ''}`,
        'data-key': item.key,
        onanimationend: (event: AnimationEvent) => {
          if (event.animationName !== 'fresh-pulse') return;
          (event.currentTarget as HTMLElement).classList.remove('fresh');
          entry.fresh?.delete(item.key);
        },
      },
      h(
        'div',
        { class: 'article-head' },
        item.link
          ? h('a', {
              class: 'article-title',
              href: item.link,
              target: '_blank',
              rel: 'noopener noreferrer',
              onclick: (event: MouseEvent) => {
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; // open in a new tab as usual
                event.preventDefault();
                setRead(widget.id, storyKeys(item), true);
                openPreview(widget, item);
              },
              onauxclick: () => setRead(widget.id, storyKeys(item), true), // middle click
            }, item.title)
          : h('span', { class: 'article-title' }, item.title),
      ),
      h(
        'div',
        { class: 'article-actions' },
        button('✎', () => addToNoteDialog(item, widget.category_id), { class: 'note-toggle', 'aria-label': 'Add to note', title: 'Add to note' }),
        button(item.saved ? '★' : '☆', (event) => {
          const row = (event.currentTarget as HTMLElement).closest<HTMLElement>('[data-key]')!;
          void setSaved(widget.id, [item.key], !row.classList.contains('saved'));
        }, {
          class: 'save-toggle',
          'aria-label': item.saved ? 'Remove from saved' : 'Save article',
          title: item.saved ? 'Remove from saved' : 'Save article',
        }),
        button(item.read ? '↺' : '✓', (event) => {
          const row = (event.currentTarget as HTMLElement).closest<HTMLElement>('[data-key]')!;
          setRead(widget.id, storyKeys(item), !row.classList.contains('read'));
        }, {
          class: 'read-toggle',
          'aria-label': item.read ? 'Mark as unread' : 'Mark as read',
          title: item.read ? 'Mark as unread' : 'Mark as read',
        }),
      ),
      h(
        'div',
        { class: 'muted text-xs' },
        item.source,
        item.published && ' · ',
        item.published && h('time', { datetime: item.published, 'data-time': item.published }, relativeTime(item.published)),
        sourcesToggle(widget.id, item),
        ...item.matches.map((label) => h('span', { class: 'match' }, label)),
      ),
      item.snippet && h('p', { class: 'snippet' }, item.snippet),
      cveBadges(item.cves),
      unfolded.has(item.key) && item.related.length > 0 && relatedList(item, () => setRead(widget.id, storyKeys(item), true)),
    ),
  );
  const output: HTMLElement[] = [
    ...notices,
    items.length ? fadeEnd(h('ul', { class: 'articles' }, ...items)) : h('p', { class: 'muted text-sm' }, 'No articles.'),
  ];
  if (entry.data.hidden > 0) output.push(h('p', { class: 'muted mt-1 text-xs' }, `${entry.data.hidden} hidden by your rules`));

  // Saved articles that are no longer in the feed stay here until you unsave them.
  const shownKeys = new Set(entry.data.items.map((item) => item.key));
  const kept = (entry.data.saved_items ?? []).filter((saved) => !shownKeys.has(saved.key));
  if (kept.length) {
    output.push(
      h('h3', { class: 'muted mt-2 text-xs font-semibold uppercase' }, 'Saved articles'),
      h(
        'ul',
        { class: 'articles' },
        ...kept.map((saved) =>
          h(
            'li',
            { class: 'article saved' },
            h(
              'div',
              { class: 'article-head' },
              saved.link
                ? h('a', { class: 'article-title', href: saved.link, target: '_blank', rel: 'noopener noreferrer' }, saved.title)
                : h('span', { class: 'article-title' }, saved.title),
              button('★', () => void setSaved(widget.id, [saved.key], false), {
                class: 'save-toggle',
                'aria-label': 'Remove from saved',
                title: 'Remove from saved',
              }),
            ),
            h('div', { class: 'muted text-xs' }, saved.source),
          ),
        ),
      ),
    );
  }
  return output;
}

function paint(id: string): void {
  const entry = cache.get(id);
  const widget = ui.data.widgets.find((w) => w.id === id);
  const target = card(id)?.querySelector('.rss-content');
  if (entry && target && widget?.type === 'rss') {
    const scrolled = target.querySelector('.articles')?.scrollTop ?? 0;
    target.replaceChildren(...content(widget, entry));
    const list = target.querySelector('.articles');
    if (scrolled && list) list.scrollTop = scrolled;
  }
  updateChip(id);
  updateSavedChip(id);
  paintNewsTicker();
}

// ---- news ticker --------------------------------------------------------------
// A scrolling bar of unread headlines from the RSS widgets in the current view.
let tickerSignature = '';

/** Rebuilds the ticker only when the list of headlines changes, so the scroll does not jump. */
export function paintNewsTicker(): void {
  const bar = document.getElementById('ticker');
  if (!bar || !ui.data) return;
  const items: Item[] = [];
  for (const widget of workspaceWidgets()) {
    if (widget.type !== 'rss') continue;
    if (ui.category !== 'all' && widget.category_id !== ui.category) continue;
    for (const item of cache.get(widget.id)?.data?.items ?? []) {
      if (!item.read && item.link) items.push(item);
      if (items.length >= 25) break;
    }
    if (items.length >= 25) break;
  }
  const signature = items.map((item) => item.key).join('|');
  if (signature === tickerSignature && bar.childElementCount > 0) {
    bar.hidden = false;
    return;
  }
  tickerSignature = signature;
  if (items.length === 0) {
    bar.hidden = true;
    bar.replaceChildren();
    return;
  }
  const group = () =>
    h(
      'div',
      { class: 'ticker-group' },
      ...items.map((item) =>
        h(
          'a',
          { class: 'ticker-item', href: item.link, target: '_blank', rel: 'noopener noreferrer', title: item.title },
          h('span', { class: 'ticker-source' }, item.source),
          item.title,
        ),
      ),
    );
  const copy = group();
  copy.setAttribute('aria-hidden', 'true');
  // Links in the copy must stay out of the tab order.
  copy.querySelectorAll('a').forEach((link) => link.setAttribute('tabindex', '-1'));
  const track = h('div', { class: 'ticker-track' }, group(), copy);
  track.style.setProperty('--ticker-duration', `${Math.max(24, items.length * 7)}s`);
  bar.replaceChildren(
    h('span', { class: 'ticker-label' }, 'Latest'),
    h('div', { class: 'ticker-viewport' }, track),
  );
  bar.hidden = false;
}

export function loadFeeds(widget: RssWidget, force = false): Promise<void> {
  return loadCached(cache, widget.id, {
    key: JSON.stringify([widget.settings.feeds, widget.settings.rules, widget.settings.hide_read, widget.settings.group_stories, ui.data.settings.watchlist_rules]),
    maxAgeMs: STALE_MS,
    force,
    request: () => api<FeedData>(force ? 'POST' : 'GET', `/api/widgets/${widget.id}/${force ? 'refresh' : 'items'}`),
    onData: trackNewItems,
    paint: () => paint(widget.id),
  });
}

function feedForm(widget: RssWidget, index: number): void {
  const revision = ui.data.revision;
  const feed = widget.settings.feeds[index];
  openForm({
    title: 'Edit feed',
    fields: [
      { name: 'name', label: 'Name', value: feed.name, required: true },
      { name: 'feed_url', label: 'Feed URL', type: 'url', value: feed.feed_url, required: true },
      { name: 'max_items', label: 'Articles to show', type: 'number', value: feed.max_items, min: 1, max: 50, required: true },
      {
        name: 'interval',
        label: 'Refresh every (minutes)',
        type: 'number',
        value: feed.refresh_interval_override ?? '',
        min: 1,
        max: 10080,
        hint: `Empty uses the global setting (${ui.data.settings.rss_refresh_minutes}).`,
      },
    ],
    onSubmit: async (values) => {
      const feeds = [...widget.settings.feeds];
      feeds[index] = {
        name: values.name,
        feed_url: values.feed_url,
        max_items: Number(values.max_items),
        ...(values.interval ? { refresh_interval_override: Number(values.interval) } : {}),
      };
      setState(await api('PATCH', `/api/widgets/${widget.id}`, { settings: { feeds } }, revision));
    },
  });
}

function ruleForm(widget: RssWidget, index: number | null): void {
  const revision = ui.data.revision;
  const current = index === null ? null : widget.settings.rules[index];
  openRuleForm(current ? 'Edit rule' : 'Add watchlist rule', current, async (rule) => {
    const rules = [...widget.settings.rules];
    rules[index ?? rules.length] = rule;
    setState(await api('PATCH', `/api/widgets/${widget.id}`, { settings: { rules } }, revision));
  });
}

function sources(widget: RssWidget, addFeed: (widgetId: string) => void): HTMLElement {
  const { feeds, rules } = widget.settings;
  const removeFeed = (feed: Feed, index: number) =>
    openForm({
      title: `Remove “${feed.name}”?`,
      submitLabel: 'Remove',
      onSubmit: async () => {
        await undoable(
          `Removed feed “${feed.name}”`,
          () => api('PATCH', `/api/widgets/${widget.id}`, { settings: { feeds: feeds.filter((_, i) => i !== index) } }, ui.data.revision),
          () => api('PATCH', `/api/widgets/${widget.id}`, { settings: { feeds } }, ui.data.revision),
        );
      },
    });
  const removeRule = (rule: Rule, index: number) =>
    openForm({
      title: `Remove rule “${rule.match}”?`,
      submitLabel: 'Remove',
      onSubmit: async () => {
        await undoable(
          `Removed rule “${rule.label || rule.match}”`,
          () => api('PATCH', `/api/widgets/${widget.id}`, { settings: { rules: rules.filter((_, i) => i !== index) } }, ui.data.revision),
          () => api('PATCH', `/api/widgets/${widget.id}`, { settings: { rules } }, ui.data.revision),
        );
      },
    });
  const moveRule = (index: number, by: number) => {
    const next = [...rules];
    next.splice(index + by, 0, ...next.splice(index, 1));
    return change('PATCH', `/api/widgets/${widget.id}`, { settings: { rules: next } }, ui.data.revision);
  };

  return h(
    'div',
    { class: 'sources' },
    h(
      'ul',
      { class: 'rows' },
      ...feeds.map((feed, index) =>
        h(
          'li',
          { class: 'row' },
          h('span', { class: 'truncate text-sm', title: feed.feed_url }, feed.name),
          h('span', { class: 'row-tools' }, button('Edit', () => feedForm(widget, index)), button('Del', () => removeFeed(feed, index))),
        ),
      ),
    ),
    button('+ Add feed', () => addFeed(widget.id), { class: 'mt-2' }),
    h('h3', { class: 'muted mt-3 text-xs font-semibold uppercase' }, 'Watchlist rules'),
    h(
      'ul',
      { class: 'rows' },
      ...rules.map((rule, index) =>
        h(
          'li',
          { class: 'row' },
          h('span', { class: 'truncate text-sm', title: rule.regex ? 'Regular expression' : 'Text' }, ruleText(rule)),
          h(
            'span',
            { class: 'row-tools' },
            index > 0 && button('↑', () => void moveRule(index, -1), { 'aria-label': `Move rule ${rule.match} up` }),
            index < rules.length - 1 && button('↓', () => void moveRule(index, 1), { 'aria-label': `Move rule ${rule.match} down` }),
            button('Edit', () => ruleForm(widget, index)),
            button('Del', () => removeRule(rule, index)),
          ),
        ),
      ),
    ),
    button('+ Add rule', () => ruleForm(widget, null), { class: 'mt-2' }),
    ui.data.settings.watchlist_rules.length > 0 &&
      h('p', { class: 'muted mt-1 text-xs' }, `${ui.data.settings.watchlist_rules.length} global rule(s) from Watchlist also apply.`),
  );
}

export function rssBody(widget: RssWidget, addFeed: (widgetId: string) => void): HTMLElement {
  void loadFeeds(widget);
  const entry = cache.get(widget.id)!;
  queueMicrotask(() => {
    // the card is in the page once this render finishes
    updateChip(widget.id);
    updateSavedChip(widget.id);
  });
  return h(
    'div',
    {},
    ui.editing && sources(widget, addFeed),
    widget.settings.feeds.length
      ? h('div', { class: 'rss-content' }, ...content(widget, entry))
      : emptyState('No feeds yet.', 'Add feed', () => addFeed(widget.id)),
  );
}
