import type { Feed, Widget } from '../../../server/schema.ts';
import { api } from '../api.ts';
import { change, setState, ui } from '../context.ts';
import { openForm } from '../dialogs.ts';
import { button, h, relativeTime, toast } from '../dom.ts';

type RssWidget = Extract<Widget, { type: 'rss' }>;

interface Item {
  title: string;
  link: string;
  published: string | null;
  snippet: string;
  source: string;
}
interface FeedData {
  feeds: { name: string; feed_url: string; error: string | null; fetched_at: string | null }[];
  items: Item[];
}
interface Cached {
  key: string;
  at: number;
  data?: FeedData;
  failure?: string;
  busy?: boolean;
}

const cache = new Map<string, Cached>();
const STALE_MS = 60_000;

export const clearFeedCache = () => cache.clear();

function content(entry: Cached): HTMLElement[] {
  if (!entry.data) return [h('p', { class: 'muted text-sm' }, entry.failure ?? 'Loading…')];
  const errors = entry.data.feeds
    .filter((f) => f.error)
    .map((f) =>
      h(
        'p',
        { class: 'badge-error' },
        h('strong', {}, f.name),
        ` ${f.error}${f.fetched_at ? ` (showing items from ${relativeTime(f.fetched_at)})` : ''}`,
      ),
    );
  const items = entry.data.items.map((item) =>
    h(
      'li',
      { class: 'article' },
      item.link
        ? h('a', { class: 'article-title', href: item.link, target: '_blank', rel: 'noopener noreferrer' }, item.title)
        : h('span', { class: 'article-title' }, item.title),
      h(
        'div',
        { class: 'muted text-xs' },
        item.source,
        item.published && ' · ',
        item.published && h('time', { datetime: item.published, 'data-time': item.published }, relativeTime(item.published)),
      ),
      item.snippet && h('p', { class: 'snippet' }, item.snippet),
    ),
  );
  return [
    ...errors,
    items.length ? h('ul', { class: 'articles' }, ...items) : h('p', { class: 'muted text-sm' }, 'No articles.'),
  ];
}

function paint(id: string): void {
  const entry = cache.get(id);
  const target = document.querySelector(`[data-id="${id}"] .rss-content`);
  if (entry && target) target.replaceChildren(...content(entry));
}

export async function loadFeeds(widget: RssWidget, force = false): Promise<void> {
  const key = JSON.stringify(widget.settings.feeds);
  let entry = cache.get(widget.id);
  if (!entry || entry.key !== key) cache.set(widget.id, (entry = { key, at: 0, data: entry?.data }));
  if (entry.busy || (!force && Date.now() - entry.at < STALE_MS)) return;
  entry.busy = true;
  try {
    entry.data = await api<FeedData>(force ? 'POST' : 'GET', `/api/widgets/${widget.id}/${force ? 'refresh' : 'items'}`);
    entry.failure = undefined;
  } catch (error) {
    entry.failure = (error as Error).message;
    if (force) toast(entry.failure);
  }
  entry.busy = false;
  entry.at = Date.now();
  paint(widget.id);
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

function sources(widget: RssWidget, addFeed: (widgetId: string) => void): HTMLElement {
  const { feeds } = widget.settings;
  const remove = (feed: Feed, index: number) =>
    openForm({
      title: `Remove “${feed.name}”?`,
      submitLabel: 'Remove',
      onSubmit: () =>
        change('PATCH', `/api/widgets/${widget.id}`, { settings: { feeds: feeds.filter((_, i) => i !== index) } }, ui.data.revision),
    });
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
          h('span', { class: 'row-tools' }, button('Edit', () => feedForm(widget, index)), button('Del', () => remove(feed, index))),
        ),
      ),
    ),
    button('+ Add feed', () => addFeed(widget.id), { class: 'mt-2' }),
  );
}

export function rssBody(widget: RssWidget, addFeed: (widgetId: string) => void): HTMLElement {
  void loadFeeds(widget);
  const entry = cache.get(widget.id)!;
  return h(
    'div',
    {},
    ui.editing && sources(widget, addFeed),
    widget.settings.feeds.length
      ? h('div', { class: 'rss-content' }, ...content(entry))
      : h('p', { class: 'muted text-sm' }, 'No feeds yet. Use “Add RSS feed”.'),
  );
}
