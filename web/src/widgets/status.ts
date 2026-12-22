import type { Check, Widget } from '../../../server/schema.ts';
import { api } from '../api.ts';
import { change, setState, ui } from '../context.ts';
import { openForm } from '../dialogs.ts';
import { button, h, relativeTime, toast } from '../dom.ts';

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
interface Cached {
  key: string;
  at: number;
  report?: Report;
  failure?: string;
  busy?: boolean;
}

const cache = new Map<string, Cached>();

function rows(entry: Cached | undefined): HTMLElement[] {
  if (!entry?.report) return [h('p', { class: 'muted text-sm' }, entry?.failure ?? 'Checking…')];
  if (!entry.report.checks.length) return [h('p', { class: 'muted text-sm' }, 'No checks yet. Turn on Edit mode to add one.')];
  return [
    h(
      'ul',
      { class: 'rows' },
      ...entry.report.checks.map((check) => {
        const history = check.history ?? [];
        const pct = check.uptime_percent;
        return h(
          'li',
          { class: `status-row ${check.ok ? 'up' : 'down'}`, title: `${check.target}\n${check.detail}` },
          h('span', { class: 'status-state' }, check.ok ? '● UP' : '✕ DOWN'),
          h(
            'span',
            { class: 'min-w-0' },
            h('span', { class: 'block truncate' }, check.name),
            h('span', { class: 'status-detail block truncate text-xs' }, `${check.detail} · since ${relativeTime(check.since)}`),
            history.length > 0 &&
              h(
                'span',
                { class: 'status-history-wrap' },
                h(
                  'span',
                  { class: 'status-history', role: 'img', 'aria-label': `Uptime ${pct ?? 0}% of the last ${history.length} checks` },
                  ...history.map((ok) => h('span', { class: ok ? 'up' : 'down' })),
                ),
                h('span', { class: 'muted text-xs' }, `${pct ?? 0}% up`),
              ),
          ),
          h('span', { class: 'muted text-xs' }, check.ms === null ? '' : `${check.ms} ms`),
        );
      }),
    ),
  ];
}

function paint(id: string): void {
  document.querySelector(`[data-id="${id}"] .status-content`)?.replaceChildren(...rows(cache.get(id)));
}

export async function loadStatus(widget: StatusWidget, force = false): Promise<void> {
  const key = JSON.stringify(widget.settings);
  let entry = cache.get(widget.id);
  if (!entry || entry.key !== key) cache.set(widget.id, (entry = { key, at: 0, report: entry?.report }));
  if (entry.busy || (!force && Date.now() - entry.at < widget.settings.interval_seconds * 1000)) return;
  entry.busy = true;
  try {
    entry.report = await api<Report>('GET', `/api/widgets/${widget.id}/status${force ? '?force=1' : ''}`);
    entry.failure = undefined;
  } catch (error) {
    entry.failure = (error as Error).message;
    if (force) toast(entry.failure);
  }
  entry.busy = false;
  entry.at = Date.now();
  paint(widget.id);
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
                onSubmit: () => change('PATCH', `/api/widgets/${widget.id}`, { settings: { checks: checks.filter((_, i) => i !== index) } }, ui.data.revision),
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
  return h('div', {}, ui.editing && editor(widget), h('div', { class: 'status-content' }, ...rows(cache.get(widget.id))));
}
