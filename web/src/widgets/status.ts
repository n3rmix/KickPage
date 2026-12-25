import type { Check, Widget } from '../../../server/schema.ts';
import { api } from '../api.ts';
import { workspaceWidgets } from '../workspaces.ts';
import { setState, ui, undoable } from '../context.ts';
import { openForm } from '../dialogs.ts';
import { button, emptyState, h, relativeTime, toast } from '../dom.ts';
import { toggleSidebar } from '../sidebar.ts';
import { loadCached } from './loader.ts';
import type { Cached } from './loader.ts';

type StatusWidget = Extract<Widget, { type: 'status' }>;

interface Row {
  name: string;
  type: 'http' | 'tcp';
  target: string;
  ok: boolean;
  ms: number | null;
  detail: string;
  since: string;
  history: boolean[];
  uptime_percent: number | null;
}
interface Report {
  interval_seconds: number;
  checked_at: string;
  checks: Row[];
}
const cache = new Map<string, Cached<Report>>();

// ---- check details tooltip ---------------------------------------------------
// A fixed panel outside the card, so the card's overflow never cuts it off.
let tip: HTMLElement | null = null;

function tipElement(): HTMLElement {
  if (!tip) {
    tip = h('div', { class: 'status-tip', role: 'tooltip', hidden: true });
    document.body.append(tip);
  }
  return tip;
}

function showTip(tile: HTMLElement): void {
  const element = tipElement();
  element.replaceChildren(
    h('strong', {}, tile.dataset.name ?? ''),
    h('span', { class: 'status-tip-line' }, tile.dataset.target ?? ''),
    h('span', { class: 'status-tip-line' }, tile.dataset.detail ?? ''),
    h('span', { class: 'status-tip-line' }, `Since ${tile.dataset.since ?? ''}`),
  );
  element.hidden = false;
  const rect = tile.getBoundingClientRect();
  const box = element.getBoundingClientRect();
  const margin = 8;
  const left = Math.max(margin, Math.min(rect.left, window.innerWidth - box.width - margin));
  let top = rect.bottom + 6;
  if (top + box.height > window.innerHeight - margin) top = Math.max(margin, rect.top - 6 - box.height);
  // Beside the narrow column of rings, so it does not cover the next one.
  const beside = tile.closest('.sidebar.minimized') && matchMedia('(min-width: 900px)').matches;
  if (beside) top = Math.max(margin, Math.min(rect.top, window.innerHeight - box.height - margin));
  element.style.left = `${beside ? rect.right + 14 : left}px`;
  element.style.top = `${top}px`;
}

function hideTip(): void {
  if (tip) tip.hidden = true;
}

const tileAt = (target: EventTarget | null) => (target instanceof Element ? target.closest<HTMLElement>('.status-tile') : null);
const inside = (tile: HTMLElement, target: EventTarget | null) => target instanceof Node && tile.contains(target);

document.addEventListener('pointerover', (event) => {
  const tile = tileAt(event.target);
  if (tile && !inside(tile, event.relatedTarget)) showTip(tile);
});
document.addEventListener('pointerout', (event) => {
  const tile = tileAt(event.target);
  if (tile && !inside(tile, event.relatedTarget) && document.activeElement !== tile) hideTip();
});
document.addEventListener('focusin', (event) => {
  const tile = tileAt(event.target);
  if (tile) showTip(tile);
});
document.addEventListener('focusout', (event) => {
  const tile = tileAt(event.target);
  if (tile && !tile.matches(':hover')) hideTip();
});
window.addEventListener('scroll', hideTip, true);
window.addEventListener('resize', hideTip);
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') hideTip();
});

/** HTTP checks open their address in a new tab. TCP checks copy host:port. */
function activateCheck(check: Row): void {
  if (check.type === 'http') {
    window.open(check.target, '_blank', 'noopener,noreferrer');
    return;
  }
  void navigator.clipboard
    .writeText(check.target)
    .then(() => toast(`Copied ${check.target}`))
    .catch(() => toast(`Could not copy ${check.target}`));
}

/** Two letters that stand for a check in the minimized sidebar: “Cloudflare DNS” is CD, “GitHub” is Gi. */
function initials(name: string): string {
  const [first = '', second] = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  return second ? [...first][0] + [...second][0] : [...(first || name)].slice(0, 2).join('');
}

function rows(entry: Cached<Report> | undefined, widget?: StatusWidget): HTMLElement[] {
  if (!entry?.data) return [h('p', { class: 'muted text-sm' }, entry?.failure ?? 'Checking…')];
  if (!entry.data.checks.length) {
    return [emptyState('No checks yet.', widget ? 'Add check' : undefined, widget ? () => checkForm(widget, null) : undefined)];
  }
  // Down checks come first. The sort is stable, so the other checks keep their order.
  const checks = [...entry.data.checks].sort((a, b) => Number(a.ok) - Number(b.ok));
  const down = checks.filter((check) => !check.ok).length;
  const up = checks.length - down;
  const upPct = Math.round((up / checks.length) * 100);
  const checkedAt = entry.data.checked_at;
  const summaryLine =
    down === 0
      ? `All ${checks.length} ${checks.length === 1 ? 'check is' : 'checks are'} up`
      : `${down} of ${checks.length} ${down === 1 ? 'checks is' : 'checks are'} down`;
  const fill = h('span', { class: 'status-summary-bar-fill' });
  fill.style.width = `${upPct}%`;
  const tiles = checks.map((check) => {
    const history = check.history ?? [];
    const pct = check.uptime_percent;
    const action = check.type === 'http' ? `Open ${check.target} in a new tab` : `Copy ${check.target}`;
    return h(
      'li',
      {
        class: `status-tile ${check.ok ? 'up' : 'down'}`,
        role: 'button',
        tabindex: '0',
        'aria-label': `${check.name}: ${check.ok ? 'up' : 'down'}. ${check.detail}. ${action}`,
        'data-name': check.name,
        'data-target': check.target,
        'data-detail': check.detail,
        'data-since': relativeTime(check.since),
        onclick: () => activateCheck(check),
        onkeydown: (event: KeyboardEvent) => {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          activateCheck(check);
        },
      },
      h(
        'span',
        { class: 'status-tile-head' },
        h('span', { class: 'status-ring', 'aria-hidden': 'true', 'data-initials': initials(check.name) }, check.ok ? 'UP' : 'DOWN'),
        h(
          'span',
          { class: 'status-tile-names' },
          h('span', { class: 'status-tile-name' }, check.name),
          h('span', { class: 'status-tile-target' }, check.target),
        ),
        check.ms !== null && h('span', { class: 'status-tile-ms' }, `${check.ms} ms`),
      ),
      h(
        'span',
        { class: 'status-tile-stats' },
        h(
          'span',
          { class: 'status-tile-uptime' },
          h('b', {}, pct === null ? '—' : `${pct}%`),
          h('span', { class: 'status-tile-uptime-label' }, ' up'),
        ),
        history.length > 0 &&
          h(
            'span',
            { class: 'status-history', role: 'img', 'aria-label': `Uptime ${pct ?? 0}% of the last ${history.length} checks` },
            ...history.map((ok) => h('span', { class: ok ? 'up' : 'down' })),
          ),
      ),
    );
  });
  return [
    h(
      'div',
      { class: `status-summary ${down === 0 ? 'up' : 'down'}` },
      h('span', { class: 'status-summary-text' }, h('span', { class: 'status-summary-dot', 'aria-hidden': 'true' }), summaryLine),
      h(
        'span',
        { class: 'status-summary-meta muted text-xs' },
        'Checked ',
        h('time', { datetime: checkedAt, 'data-time': checkedAt }, relativeTime(checkedAt)),
      ),
      h('span', { class: 'status-summary-bar', role: 'img', 'aria-label': `${upPct}% of checks are up` }, fill),
    ),
    h('ul', { class: 'status-board' }, ...tiles),
  ];
}

function paint(id: string): void {
  hideTip();
  const widget = ui.data?.widgets.find((w) => w.id === id);
  document
    .querySelector(`[data-id="${id}"] .status-content`)
    ?.replaceChildren(...rows(cache.get(id), widget?.type === 'status' ? widget : undefined));
  paintStatusStrip();
}

/** Updates the single status light in the header: red when any check is down, green when all are up. */
export function paintStatusStrip(): void {
  const strip = document.getElementById('status-strip');
  if (!strip) return;
  let total = 0;
  const down: string[] = [];
  let target: StatusWidget | null = null;
  for (const widget of ui.data ? workspaceWidgets() : []) {
    if (widget.type !== 'status') continue;
    const checks = cache.get(widget.id)?.data?.checks ?? [];
    if (checks.length > 0) target ??= widget;
    for (const check of checks) {
      total += 1;
      if (!check.ok) {
        down.push(check.name);
        target = widget;
      }
    }
  }
  if (!total) {
    strip.hidden = true;
    strip.replaceChildren();
    return;
  }
  const status = down.length > 0 ? 'down' : 'up';
  const label =
    down.length > 0
      ? `${down.length} of ${total} ${down.length === 1 ? 'check is' : 'checks are'} down: ${down.join(', ')}`
      : `All ${total} ${total === 1 ? 'check is' : 'checks are'} up`;
  strip.hidden = false;
  strip.replaceChildren(
    h('button', {
      type: 'button',
      class: `status-indicator ${status}`,
      title: label,
      'aria-label': `${label}. Show the status widget.`,
      onclick: () => {
        if (!target) return;
        const widget = target;
        toggleSidebar(false);
        requestAnimationFrame(() =>
          document.querySelector<HTMLElement>(`[data-id="${widget.id}"]`)?.scrollIntoView({
            block: 'center',
            behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
          }),
        );
      },
    }, h('span', { class: 'status-indicator-dot', 'aria-hidden': 'true' })),
  );
}

export function loadStatus(widget: StatusWidget, force = false): Promise<void> {
  return loadCached(cache, widget.id, {
    key: JSON.stringify(widget.settings),
    maxAgeMs: widget.settings.interval_seconds * 1000,
    force,
    request: () => api<Report>('GET', `/api/widgets/${widget.id}/status${force ? '?force=1' : ''}`),
    paint: () => paint(widget.id),
  });
}

// Keeps visible status widgets current without touching the rest of the page.
setInterval(() => {
  if (document.hidden) return;
  document.querySelectorAll<HTMLElement>('.status-content').forEach((node) => {
    const widget = ui.data?.widgets.find((w) => w.id === node.closest<HTMLElement>('[data-id]')?.dataset.id);
    if (widget?.type === 'status') void loadStatus(widget);
  });
}, 5000);

function checkForm(widget: StatusWidget, index: number | null): void {
  const revision = ui.data.revision;
  const current = index === null ? null : widget.settings.checks[index];
  const http = current?.type === 'http' ? current : null;
  const tcp = current?.type === 'tcp' ? current : null;
  const is = (kind: string) => (v: Record<string, string>) => v.type === kind;
  openForm({
    title: current ? 'Edit check' : 'Add check',
    fields: [
      { name: 'name', label: 'Name', value: current?.name, required: true },
      { name: 'type', label: 'Check', type: 'select', value: current?.type ?? 'http', options: [['http', 'Web address (HTTP)'], ['tcp', 'Port (TCP)']] },
      { name: 'url', label: 'URL', type: 'url', value: http?.url, required: true, placeholder: 'https://example.com/health', showIf: is('http') },
      { name: 'expect_status', label: 'Counts as up (status codes)', value: http?.expect_status?.join(', '), placeholder: '200, 204', hint: 'Empty means any answer from 200 to 399.', showIf: is('http') },
      { name: 'insecure_tls', label: 'Accept a self-signed certificate', type: 'checkbox', value: http?.insecure_tls ?? false, showIf: is('http') },
      { name: 'host', label: 'Host', value: tcp?.host, required: true, placeholder: '192.168.1.10', showIf: is('tcp') },
      { name: 'port', label: 'Port', type: 'number', value: tcp?.port, min: 1, max: 65535, required: true, showIf: is('tcp') },
      { name: 'timeout_seconds', label: 'Give up after (seconds)', type: 'number', value: current?.timeout_seconds ?? 5, min: 1, max: 30, required: true },
    ],
    onSubmit: async (v) => {
      const base = { name: v.name, timeout_seconds: Number(v.timeout_seconds) };
      const codes = v.expect_status?.split(/[\s,]+/).filter(Boolean).map(Number) ?? [];
      const check: Check =
        v.type === 'tcp'
          ? { ...base, type: 'tcp', host: v.host, port: Number(v.port) }
          : { ...base, type: 'http', url: v.url, insecure_tls: v.insecure_tls === 'true', ...(codes.length ? { expect_status: codes } : {}) };
      const checks = [...widget.settings.checks];
      checks[index ?? checks.length] = check;
      setState(await api('PATCH', `/api/widgets/${widget.id}`, { settings: { checks } }, revision));
    },
  });
}

function editor(widget: StatusWidget): HTMLElement {
  const { checks } = widget.settings;
  return h(
    'div',
    { class: 'sources' },
    h(
      'ul',
      { class: 'rows' },
      ...checks.map((check, index) =>
        h(
          'li',
          { class: 'row' },
          h('span', { class: 'truncate text-sm', title: check.type === 'http' ? check.url : `${check.host}:${check.port}` }, `${check.name} (${check.type.toUpperCase()})`),
          h(
            'span',
            { class: 'row-tools' },
            button('Edit', () => checkForm(widget, index)),
            button('Del', () =>
              openForm({
                title: `Remove “${check.name}”?`,
                submitLabel: 'Remove',
                onSubmit: async () => {
                  await undoable(
                    `Removed check “${check.name}”`,
                    () => api('PATCH', `/api/widgets/${widget.id}`, { settings: { checks: checks.filter((_, i) => i !== index) } }, ui.data.revision),
                    () => api('PATCH', `/api/widgets/${widget.id}`, { settings: { checks } }, ui.data.revision),
                  );
                },
              }),
            ),
          ),
        ),
      ),
    ),
    button('+ Add check', () => checkForm(widget, null), { class: 'mt-2' }),
  );
}

export function statusBody(widget: StatusWidget): HTMLElement {
  void loadStatus(widget);
  return h('div', {}, ui.editing && editor(widget), h('div', { class: 'status-content' }, ...rows(cache.get(widget.id), widget)));
}
