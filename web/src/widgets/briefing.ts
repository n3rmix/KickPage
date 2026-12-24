import type { BriefingReport, BriefingWidget } from '../../../server/briefing.ts';
import { api } from '../api.ts';
import { ui } from '../context.ts';
import { h, relativeTime } from '../dom.ts';
import { loadCached } from './loader.ts';
import type { Cached } from './loader.ts';

const POLL_MS = 3000;
const cache = new Map<string, Cached<BriefingReport>>();

const money = (usd: number) => `$${usd > 0 && usd < 0.01 ? usd.toFixed(4) : usd.toFixed(2)}`;

function content(widget: BriefingWidget): HTMLElement[] {
  const entry = cache.get(widget.id);
  if (!entry?.data) return [h('p', { class: 'muted text-sm' }, entry?.failure ?? 'Loading…')];
  const { briefing, error, running, spent_today: spent } = entry.data;
  const { settings } = widget;
  const nodes: HTMLElement[] = [];
  if (running) nodes.push(h('p', { class: 'muted text-sm', role: 'status' }, 'Writing your briefing… this can take a minute.'));
  else if (error) nodes.push(h('p', { class: 'badge-error' }, error));

  if (briefing) {
    if (briefing.overview) nodes.push(h('p', { class: 'briefing-overview' }, briefing.overview));
    nodes.push(
      h(
        'ol',
        { class: 'briefing-items' },
        ...briefing.items.map((item) =>
          h(
            'li',
            {},
            h('h3', { class: 'briefing-headline' }, item.headline),
            item.why && h('p', { class: 'text-sm' }, item.why),
            h(
              'p',
              { class: 'briefing-sources muted text-xs' },
              ...item.articles.map(({ title, link, source }) =>
                link ? h('a', { href: link, title, target: '_blank', rel: 'noopener noreferrer' }, source) : h('span', { title }, source),
              ),
            ),
          ),
        ),
      ),
    );
  } else if (!running && !error) {
    nodes.push(
      h('p', { class: 'muted text-sm' }, 'No briefing yet. “Create now” picks the stories that matter from your unread articles.'),
      h('p', { class: 'muted mt-1 text-xs' }, `This sends their titles and summaries to OpenRouter (${settings.model}).`),
    );
  }
  nodes.push(
    h(
      'p',
      { class: 'muted mt-2 text-xs' },
      briefing && h('time', { datetime: briefing.at, 'data-time': briefing.at }, relativeTime(briefing.at)),
      briefing && ` · from ${briefing.considered} stories · ${briefing.model} · written by AI, check the sources · `,
      `${money(spent)} of ${money(settings.daily_budget_usd)} spent today · `,
      settings.automatic ? `every day at ${settings.time}` : 'only when you ask',
    ),
  );
  return nodes;
}

function paint(id: string): void {
  const widget = ui.data?.widgets.find((w) => w.id === id);
  const card = document.querySelector(`[data-id="${id}"]`);
  if (widget?.type !== 'briefing' || !card) return;
  card.querySelector('.briefing-content')?.replaceChildren(...content(widget));
  const running = cache.get(id)?.data?.running ?? false;
  const control = card.querySelector<HTMLButtonElement>('.briefing-create');
  if (control) control.disabled = running;
  if (running) setTimeout(() => void loadBriefing(widget), POLL_MS);
}

export function loadBriefing(widget: BriefingWidget, create = false): Promise<void> {
  return loadCached(cache, widget.id, {
    key: '',
    maxAgeMs: cache.get(widget.id)?.data?.running ? POLL_MS - 500 : 50_000,
    force: create,
    request: () => api<BriefingReport>(create ? 'POST' : 'GET', `/api/widgets/${widget.id}/briefing`),
    paint: () => paint(widget.id),
  });
}

export const clearBriefings = () => cache.clear();

export function briefingBody(widget: BriefingWidget): HTMLElement {
  void loadBriefing(widget);
  return h('div', { class: 'briefing-content' }, ...content(widget));
}
