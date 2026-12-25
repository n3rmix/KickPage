import type { Widget, Workspace } from '../../server/schema.ts';
import { api } from './api.ts';
import { rerender, setState, ui } from './context.ts';
import { button, h } from './dom.ts';
import { THEME_NAMES } from './labels.ts';
import { matchesWorkspace } from './workspace-rules.ts';
import { loadCalendar, workspaceEvents } from './widgets/calendar.ts';

const modeKey = 'kickpage-workspace-mode';
let mode = 'auto';
try { mode = localStorage.getItem(modeKey) ?? mode; } catch { /* tab only */ }
let active: Workspace | undefined;
export const workspace = () => active;
const list = () => ui.data.settings.workspaces;
const newId = () => 'ws-' + Array.from(crypto.getRandomValues(new Uint32Array(2))).join('-');

function scheduled() {
  const now = new Date();
  const events = workspaceEvents();
  const ids = new Set(ui.data.widgets.map((widget) => widget.id));
  return list().find((w) => w.widgets.some((id) => ids.has(id)) && matchesWorkspace(w, now, events));
}

export function resolveWorkspace(): boolean {
  const previous = active?.id;
  if (mode !== 'off' && mode !== 'auto' && !list().some((w) => w.id === mode)) mode = 'auto';
  const manual = list().find((w) => w.id === mode);
  active = mode === 'auto' ? scheduled() : manual?.widgets.some((id) => ui.data.widgets.some((w) => w.id === id)) ? manual : undefined;
  if (previous === active?.id) return false;
  ui.filter = '';
  ui.category = 'all';
  history.replaceState(null, '', '#all');
  return true;
}

export function selectWorkspace(next: string): void {
  mode = next;
  try { localStorage.setItem(modeKey, mode); } catch { /* tab only */ }
  ui.category = 'all';
  ui.filter = '';
  history.replaceState(null, '', '#all');
  rerender();
  if (mode === 'auto') void checkSchedule();
}

export async function checkSchedule(): Promise<void> {
  if (!ui.data || document.hidden || mode !== 'auto' || !list().length) return;
  if (list().some((w) => w.automatic && w.event)) {
    await Promise.all(ui.data.widgets.map((w) => w.type === 'calendar' && loadCalendar(w)));
  }
  if (mode !== 'auto' || document.querySelector('dialog[open]') || ui.editing) return;
  if (scheduled()?.id !== active?.id) rerender();
}

export function workspaceWidgets(): Widget[] {
  if (!active) return ui.data.widgets;
  const byId = new Map(ui.data.widgets.map((widget) => [widget.id, widget]));
  const { widths, widgets } = active;
  return widgets.flatMap((id) => {
    const widget = byId.get(id);
    return widget ? [{ ...widget, span: Object.hasOwn(widths, id) ? widths[id] : widget.span }] : [];
  });
}

function modal(title: string) {
  const dialog = h('dialog', { class: 'dialog hub-dialog', 'aria-label': title });
  dialog.append(h('div', { class: 'hub-heading' }, h('h2', { class: 'dialog-title' }, title), button('Close', () => dialog.close())));
  document.body.append(dialog);
  dialog.onclose = () => dialog.remove();
  return dialog;
}

export function workspaceMenu(): void {
  const dialog = modal('Smart Workspaces');
  const choose = (id: string) => { dialog.close(); selectWorkspace(id); };
  const row = (id: string, name: string, info: string, item?: Workspace) =>
    h('div', { class: 'hub-row' },
      h('button', { type: 'button', class: 'hub-choice', 'aria-pressed': String(id === mode), onclick: () => choose(id) },
        h('strong', {}, name), h('small', {}, info)),
      item && button('Edit', () => { dialog.close(); editWorkspace(item); }, { 'aria-label': 'Edit ' + name }));
  dialog.append(
    row('auto', 'Automatic', 'First matching schedule wins. Times use this device’s clock.'),
    row('off', 'All widgets', 'Pause automatic switching and use the default layout.'),
    ...list().map((w) => row(w.id, w.name, [
      w.widgets.length + ' widgets', w.automatic ? w.start + ' to ' + w.end : 'Manual', w.event,
    ].filter(Boolean).join(' · '), w)),
    button('New workspace', () => { dialog.close(); editWorkspace(); }, { class: 'btn-primary mt-3' }),
  );
  dialog.showModal();
}

export function editWorkspace(current?: Workspace): void {
  const revision = ui.data.revision;
  const existing = list();
  const dialog = modal(current ? 'Edit workspace' : 'New workspace');
  const name = h('input', { class: 'input', required: true, maxlength: 60, value: current?.name ?? '', placeholder: 'Morning briefing' });
  const theme = h('select', { class: 'input' }, h('option', { value: '' }, 'Dashboard theme'),
    ...Object.entries(THEME_NAMES).map(([key, label]) => h('option', { value: key }, label)));
  theme.value = current?.theme ?? '';
  const auto = h('input', { type: 'checkbox', checked: current?.automatic });
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((text, i) =>
    h('label', {}, h('input', { type: 'checkbox', checked: current?.days.includes(i) ?? true }), text));
  const time = (value: string) => h('input', { class: 'input', type: 'time', required: true, value });
  const start = time(current?.start ?? '08:00');
  const end = time(current?.end ?? '17:00');
  const event = h('input', { class: 'input', maxlength: 100, value: current?.event, placeholder: 'Optional, e.g. Team sync' });
  const label = (text: string, field: HTMLElement) => h('label', { class: 'field' }, h('span', {}, text), field);
  const schedule = h('div', { class: 'hub-stack', hidden: !auto.checked },
    h('div', { class: 'hub-days' }, ...days.slice(1), days[0]),
    h('div', { class: 'hub-pair' }, label('Start', start), label('End', end)),
    h('small', { class: 'muted' }, 'Equal times mean all day. Overnight schedules start on the selected day.'),
    label('Active calendar event contains', event));
  auto.onchange = () => { schedule.hidden = !auto.checked; };
  const holder = h('div', { class: 'workspace-list' });
  const order = current?.widgets ?? [];
  const rank = (id: string) => order.includes(id) ? order.indexOf(id) : Infinity;
  const rows = [...ui.data.widgets].sort((a, b) => rank(a.id) - rank(b.id)).map((widget) => {
    const checked = current ? order.includes(widget.id) : ui.category === 'all' || widget.category_id === ui.category;
    const show = h('input', { type: 'checkbox', checked });
    const fold = h('input', { type: 'checkbox', checked: current?.folded.includes(widget.id) });
    const move = (by: number) => {
      const i = rows.findIndex((r) => r.id === widget.id);
      if (!rows[i + by]) return;
      rows.splice(i + by, 0, ...rows.splice(i, 1));
      const focused = document.activeElement as HTMLElement;
      holder.replaceChildren(...rows.map((r) => r.element));
      focused.focus();
    };
    const element = h('div', { class: 'hub-row' },
      h('label', { class: 'hub-grow' }, show, ' ', widget.title, h('small', { class: 'muted' }, ' · ' + widget.type)),
      !['status', 'search'].includes(widget.type) && h('label', {}, fold, ' Fold'),
      button('↑', () => move(-1), { 'aria-label': 'Move ' + widget.title + ' earlier' }),
      button('↓', () => move(1), { 'aria-label': 'Move ' + widget.title + ' later' }));
    return { id: widget.id, show, fold, element };
  });
  holder.append(...rows.map((r) => r.element));
  const error = h('p', { class: 'form-error', role: 'alert' });
  const save = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Save workspace');
  async function persist(next: Workspace[], choice: string) {
    save.disabled = true;
    try {
      const state = await api('PATCH', '/api/settings', { workspaces: next }, revision);
      dialog.close();
      setState(state);
      selectWorkspace(choice);
    } catch (e) { error.textContent = (e as Error).message; }
    finally { save.disabled = false; }
  }
  const form = h('form', { class: 'hub-stack', onsubmit: (e: Event) => {
    e.preventDefault();
    const selected = rows.filter((r) => r.show.checked);
    const enabled = days.flatMap((day, i) => day.querySelector('input')!.checked ? [i] : []);
    if (!selected.length || !enabled.length) { error.textContent = 'Choose at least one widget and one day.'; return; }
    const w: Workspace = { id: current?.id ?? newId(), name: name.value.trim(), widgets: selected.map((r) => r.id),
      widths: Object.fromEntries(selected.map(({ id }) => [id, current?.widths[id] ?? ui.data.widgets.find((w) => w.id === id)!.span])),
      folded: selected.filter((r) => r.fold.checked).map((r) => r.id), theme: theme.value as Workspace['theme'],
      automatic: auto.checked, days: enabled, start: start.value, end: end.value, event: event.value.trim() };
    void persist(current ? existing.map((item) => item.id === w.id ? w : item) : [...existing, w], w.automatic ? 'auto' : w.id);
  } },
  h('div', { class: 'hub-pair' }, label('Workspace name', name), label('Theme', theme)),
  h('label', {}, auto, ' Switch automatically'), schedule,
  h('strong', {}, 'Visible widgets'), holder, error,
  h('div', { class: 'hub-actions' }, save, current && button('Delete workspace', () => {
    if (confirm('Delete this workspace? Your widgets will stay.')) void persist(existing.filter((w) => w.id !== current.id), mode === current.id ? 'auto' : mode);
  })));
  dialog.append(form);
  dialog.showModal();
}
