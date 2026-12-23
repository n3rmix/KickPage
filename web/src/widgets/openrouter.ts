import type { Widget } from '../../../server/schema.ts';
import { api } from '../api.ts';
import { ui } from '../context.ts';
import { h, relativeTime, toast } from '../dom.ts';

type OpenRouterWidget = Extract<Widget, { type: 'openrouter' }>;

interface AccountCredits {
  total_credits: number;
  total_usage: number;
}
interface KeyInfo {
  label: string | null;
  usage: number;
  usage_daily: number;
  usage_weekly: number;
  usage_monthly: number;
  limit: number | null;
  limit_remaining: number | null;
}
interface Report {
  checked_at: string;
  account: AccountCredits | null;
  key: KeyInfo;
}
interface Cached {
  at: number;
  busy: boolean;
  report?: Report;
  failure?: string;
}

const cache = new Map<string, Cached>();

/** Drops small numbers to 4 decimals, so tiny usage values do not show as $0.00. */
function money(value: number): string {
  const abs = Math.abs(value);
  const digits = abs > 0 && abs < 0.01 ? 4 : 2;
  return `${value < 0 ? '-' : ''}$${abs.toFixed(digits)}`;
}

function stat(label: string, value: string, sub?: string): HTMLElement {
  return h(
    'li',
    { class: 'credits-stat' },
    h('span', { class: 'credits-stat-label' }, label),
    h('b', { class: 'credits-stat-value' }, value),
    sub && h('span', { class: 'credits-stat-sub' }, sub),
  );
}

function rows(entry: Cached | undefined): HTMLElement[] {
  if (!entry?.report) return [h('p', { class: 'muted text-sm' }, entry?.failure ?? 'Loading…')];
  const { account, key, checked_at: checkedAt } = entry.report;
  const limit = key.limit;
  const keyLeft = key.limit_remaining;
  const summaryText = account
    ? `Used ${money(account.total_usage)} of ${money(account.total_credits)}`
    : `Spent ${money(key.usage)} with this key`;

  // The bar shows the share of credits or key limit already spent.
  let percent: number | null = null;
  if (account && account.total_credits > 0) percent = (account.total_usage / account.total_credits) * 100;
  else if (!account && limit !== null && limit > 0 && keyLeft !== null) percent = ((limit - keyLeft) / limit) * 100;
  percent = percent === null ? null : Math.max(0, Math.min(100, percent));

  const low =
    (account !== null && account.total_credits - account.total_usage <= 0) || (account === null && keyLeft !== null && keyLeft <= 0);

  const stats: HTMLElement[] = [];
  if (account) {
    stats.push(stat('Left', money(account.total_credits - account.total_usage), `of ${money(account.total_credits)}`));
    stats.push(stat('Used', money(account.total_usage), 'account total'));
    if (keyLeft !== null) stats.push(stat('Key left', money(keyLeft), limit !== null ? `of ${money(limit)} limit` : 'limit'));
  } else {
    if (keyLeft !== null) stats.push(stat('Key left', money(keyLeft), limit !== null ? `of ${money(limit)} limit` : undefined));
    stats.push(stat('Used', money(key.usage), 'this key'));
  }
  stats.push(stat('Today', money(key.usage_daily)));
  stats.push(stat('This week', money(key.usage_weekly)));
  stats.push(stat('This month', money(key.usage_monthly)));

  const fill = h('span', { class: 'credits-bar-fill' });
  fill.style.width = `${Math.round(percent ?? 0)}%`;
  const nodes: HTMLElement[] = [
    h(
      'div',
      { class: `credits-summary${low ? ' low' : ''}` },
      h('span', { class: 'credits-summary-text' }, h('span', { class: 'credits-dot', 'aria-hidden': 'true' }), summaryText),
      h(
        'span',
        { class: 'credits-summary-meta muted text-xs' },
        'Checked ',
        h('time', { datetime: checkedAt, 'data-time': checkedAt }, relativeTime(checkedAt)),
      ),
      percent !== null &&
        h('span', { class: 'credits-bar', role: 'img', 'aria-label': `${Math.round(percent)}% used` }, fill),
    ),
    h('ul', { class: 'credits-grid' }, ...stats),
  ];
  if (account) nodes.push(h('p', { class: 'credits-footer muted text-xs' }, `This key: ${money(key.usage)} all time`));
  return nodes;
}

function paint(id: string): void {
  document.querySelector(`[data-id="${id}"] .credits-content`)?.replaceChildren(...rows(cache.get(id)));
}

export async function loadCredits(widget: OpenRouterWidget, force = false): Promise<void> {
  let entry = cache.get(widget.id);
  if (!entry) cache.set(widget.id, (entry = { at: 0, busy: false }));
  // The server refreshes credits every 60 seconds; this only keeps the widget from asking too often.
  if (entry.busy || (!force && Date.now() - entry.at < 10_000)) return;
  entry.busy = true;
  try {
    entry.report = await api<Report>('GET', `/api/widgets/${widget.id}/credits${force ? '?force=1' : ''}`);
    entry.failure = undefined;
  } catch (error) {
    entry.failure = (error as Error).message;
    if (force) toast(entry.failure);
  }
  entry.busy = false;
  entry.at = Date.now();
  paint(widget.id);
}

/** Clears the cached answer of one widget, or of all widgets, so the next render asks the server again. */
export function clearCredits(id?: string): void {
  if (id === undefined) cache.clear();
  else cache.delete(id);
}

// Polls the server cache, so the widget shows the numbers from the last 60 second server refresh.
setInterval(() => {
  if (document.hidden) return;
  document.querySelectorAll<HTMLElement>('.credits-content').forEach((node) => {
    const widget = ui.data?.widgets.find((w) => w.id === node.closest<HTMLElement>('[data-id]')?.dataset.id);
    if (widget?.type === 'openrouter') void loadCredits(widget);
  });
}, 15_000);

export function openrouterBody(widget: OpenRouterWidget): HTMLElement {
  void loadCredits(widget);
  return h('div', { class: 'credits-content' }, ...rows(cache.get(widget.id)));
}
