import type { NewsArticle, NewsReport } from '../../../server/news-api.ts';
import type { Widget } from '../../../server/schema.ts';
import { api } from '../api.ts';
import { addToNoteDialog } from '../article-note.ts';
import { addToTasksDialog } from '../article-task.ts';
import { ui } from '../context.ts';
import { openForm } from '../dialogs.ts';
import type { Field } from '../dialogs.ts';
import { button, emptyState, h, relativeTime } from '../dom.ts';
import { loadCached } from './loader.ts';
import type { Cached } from './loader.ts';

type NewsWidget = Extract<Widget, { type: 'news' }>;

const cache = new Map<string, Cached<NewsReport>>();
/** Clears the cached answers, so the next render asks the server again. */
export const clearNews = () => cache.clear();

export const keyField = (hint: string, required = false): Field => ({ name: 'news_key', label: 'NewsAPI key', type: 'password', autocomplete: 'off', required, hint });

/** Checks and saves the key on the server. Does nothing when the field is empty. */
export async function saveNewsKey(key: string): Promise<void> {
  if (!key.trim()) return;
  await api('PUT', '/api/news/key', { key: key.trim() });
  clearNews();
}

function keyForm(widget: NewsWidget): void {
  openForm({
    title: 'NewsAPI key',
    fields: [keyField('From your account at newsapi.org. It is kept on the server, used by all news widgets, and not shown again.', true)],
    onSubmit: async (v) => {
      await saveNewsKey(v.news_key);
      void loadNews(widget);
    },
  });
}

function row(article: NewsArticle, widget: NewsWidget, position: number): HTMLElement {
  return h(
    'li',
    { class: `article${position === 0 ? ' lead' : ''}` },
    h('a', { class: 'article-title', href: article.link, target: '_blank', rel: 'noopener noreferrer' }, article.title),
    h(
      'div',
      { class: 'article-actions' },
      button('✎', () => addToNoteDialog(article, widget.category_id), { class: 'note-toggle', 'aria-label': 'Add to note', title: 'Add to note' }),
      button('☑', () => addToTasksDialog(article, widget.category_id), { class: 'note-toggle', 'aria-label': 'Add to tasks', title: 'Add to tasks' }),
    ),
    h(
      'div',
      { class: 'muted text-xs' },
      article.source,
      article.source && article.published && ' · ',
      article.published && h('time', { datetime: article.published, 'data-time': article.published }, relativeTime(article.published)),
    ),
    article.snippet && h('p', { class: 'snippet' }, article.snippet),
  );
}

function rows(entry: Cached<NewsReport> | undefined, widget: NewsWidget): HTMLElement[] {
  if (!entry?.data) return [h('p', { class: `text-sm ${entry?.failure ? 'badge-error news-problem' : 'muted'}` }, entry?.failure ?? 'Loading…')];
  const { needs_key: needsKey, checked_at: checkedAt, articles } = entry.data;
  const problem = entry.failure || entry.data.problem;
  return [
    ...(problem ? [h('p', { class: 'badge-error news-problem' }, problem)] : []),
    ...(needsKey ? [emptyState('This widget needs your NewsAPI key.', 'Enter key', () => keyForm(widget))] : []),
    ...(articles.length ? [h('ul', { class: 'articles' }, ...articles.map((article, i) => row(article, widget, i)))] : checkedAt ? [h('p', { class: 'muted text-sm' }, 'No articles found.')] : []),
    ...(checkedAt
      ? [
          h(
            'p',
            { class: 'muted text-xs news-source' },
            'Checked ',
            h('time', { datetime: checkedAt, 'data-time': checkedAt }, relativeTime(checkedAt)),
            ' · ',
            h('a', { href: 'https://newsapi.org/', target: '_blank', rel: 'noopener noreferrer' }, 'Powered by NewsAPI.org'),
          ),
        ]
      : []),
  ];
}

function paint(id: string): void {
  const widget = ui.data?.widgets.find((w) => w.id === id);
  const target = document.querySelector<HTMLElement>(`[data-id="${id}"] .news-content`);
  if (widget?.type !== 'news' || !target || target.querySelector(':focus-visible')) return;
  const scrolled = target.querySelector('.articles')?.scrollTop ?? 0;
  target.replaceChildren(...rows(cache.get(id), widget));
  target.querySelector('.articles')?.scrollTo(0, scrolled);
}

export function loadNews(widget: NewsWidget, force = false): Promise<void> {
  return loadCached(cache, widget.id, {
    key: JSON.stringify(widget.settings),
    maxAgeMs: 5 * 60_000, // the server decides when to ask NewsAPI again
    force,
    request: () => api<NewsReport>('GET', `/api/widgets/${widget.id}/news${force ? '?force=1' : ''}`),
    paint: () => paint(widget.id),
  });
}

setInterval(() => {
  if (document.hidden) return;
  document.querySelectorAll<HTMLElement>('.news-content').forEach((node) => {
    const widget = ui.data?.widgets.find((w) => w.id === node.closest<HTMLElement>('[data-id]')?.dataset.id);
    if (widget?.type === 'news') void loadNews(widget);
  });
}, 60_000);

export function newsBody(widget: NewsWidget): HTMLElement {
  void loadNews(widget);
  return h('div', { class: 'news-content' }, ...rows(cache.get(widget.id), widget));
}
