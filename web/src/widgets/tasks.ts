import Sortable from 'sortablejs';
import type { Widget } from '../../../server/schema.ts';
import type { Repeat } from '../../../server/task-dates.ts';
import type { Task } from '../../../server/tasks.ts';
import { api } from '../api.ts';
import { rerender, ui } from '../context.ts';
import { openForm } from '../dialogs.ts';
import type { Field } from '../dialogs.ts';
import { h, toast } from '../dom.ts';
import { icon, iconButton } from '../icons.ts';
import { loadCached } from './loader.ts';
import type { Cached } from './loader.ts';
import { dueLabel, localDate, splitTasks } from './task-list.ts';

type TasksWidget = Extract<Widget, { type: 'tasks' }>;
interface Answer {
  tasks: Task[];
  removed?: { task: Task; position: number };
}

const cache = new Map<string, Cached<Answer>>();
/** What is typed but not added yet; a redraw must not lose it. */
const drafts = new Map<string, { title: string; due: string }>();
interface Submission { title: string; due: string; request_id: string; pending: boolean }
const submissions = new Map<string, Set<Submission>>();
const completing = new Set<string>();
const writes = new Map<string, Promise<unknown>>();
const showDone = new Set<string>();
const sorters = new Map<string, Sortable>();
let sorting = false;

/** Clears the cached lists, so the next render asks the server again. */
export const clearTasks = () => cache.clear();

/** A queued request has not reached the server's snapshot gate yet. */
export async function prepareTaskSnapshot(): Promise<void> {
  await Promise.allSettled([...writes.values()]);
  for (const widget of ui.data.widgets) {
    if (widget.type === 'tasks' && (writes.has(widget.id) || submissions.get(widget.id)?.size)) {
      throw new Error('Some tasks are not saved. Retry or discard them before continuing.');
    }
  }
}

export const REPEAT_NAMES: Record<Repeat, string> = { '': 'Never', daily: 'Every day', weekdays: 'Monday to Friday', weekly: 'Every week', monthly: 'Every month', yearly: 'Every year' };

/** Sends a change and shows the list the server answers with. Failures are shown, and the list is read again. */
// Preserve submission order even if the network would finish the second write first.
function write(id: string, method: string, path: string, body?: object): Promise<Answer> {
  const run = async () => {
    const answer = await api<Answer>(method, `/api/widgets/${id}/tasks${path}`, body);
    apply(id, answer);
    return answer;
  };
  const result = (writes.get(id) ?? Promise.resolve()).then(run, run);
  writes.set(id, result);
  const release = () => { if (writes.get(id) === result) writes.delete(id); };
  void result.then(release, release);
  return result;
}

async function send(id: string, method: string, path = '', body?: object): Promise<Answer | null> {
  try {
    return await write(id, method, path, body);
  } catch (error) {
    toast((error as Error).message);
    const widget = widgetOf(id);
    if (widget) void loadTasks(widget, true);
    return null;
  }
}

function apply(id: string, data: Answer): void {
  // A new entry, so that an answer still on its way from before this change is not shown.
  cache.set(id, { key: '', at: Date.now(), data });
  paint(id);
}

const widgetOf = (id: string) => ui.data?.widgets.find((w): w is TasksWidget => w.id === id && w.type === 'tasks');

export const taskFields = (task?: Partial<Task>): Field[] => [
  { name: 'title', label: 'Task', value: task?.title, required: true },
  { name: 'due', label: 'Due date', type: 'date', value: task?.due ?? '' },
  { name: 'repeat', label: 'Repeat', type: 'select', value: task?.repeat ?? '', options: Object.entries(REPEAT_NAMES), hint: 'When you finish it, it moves to the next date.', showIf: (v) => Boolean(v.due) },
  { name: 'link', label: 'Link', type: 'url', value: task?.link ?? '', placeholder: 'https://…' },
];
export const taskValues = (v: Record<string, string>) => ({ title: v.title, due: v.due, repeat: v.due ? v.repeat : '', link: v.link });

function editForm(widget: TasksWidget, task: Task): void {
  openForm({
    title: 'Edit task',
    fields: taskFields(task),
    onSubmit: async (v) => { await write(widget.id, 'PATCH', '/' + task.id, taskValues(v)); },
  });
}

/** For articles: adds a task to a list and returns nothing; the caller tells the user. */
export async function addTask(widgetId: string, task: object): Promise<void> {
  await write(widgetId, 'POST', '', task);
}

async function setDone(widget: TasksWidget, task: Task, done: boolean): Promise<void> {
  const key = widget.id + ':' + task.id;
  if (completing.has(key)) return;
  completing.add(key);
  try {
    const result = await send(widget.id, 'PATCH', '/' + task.id, { done, today: localDate(), expected_due: task.due });
    if (!result || !done) return;
    const next = result.tasks.find((t) => t.id === task.id)?.due;
    toast(task.repeat && next ? `Done. Next: ${dueLabel(next).text}` : 'Done', {
      label: 'Undo', run: () => void send(widget.id, 'PATCH', '/' + task.id, { done: false, expected_due: next }),
    });
  } finally {
    completing.delete(key);
    paint(widget.id);
  }
}

async function remove(widget: TasksWidget, task: Task): Promise<void> {
  const removed = (await send(widget.id, 'DELETE', '/' + task.id))?.removed;
  if (removed) toast('Task deleted', { label: 'Undo', run: () => void send(widget.id, 'POST', '/undo', removed) });
}

function move(widget: TasksWidget, id: string, by: -1 | 1): void {
  const ids = splitTasks(cache.get(widget.id)?.data?.tasks ?? [], 'manual').open.map((t) => t.id);
  const to = ids.indexOf(id) + by;
  if (to < 0 || to >= ids.length) return;
  ids.splice(to, 0, ...ids.splice(ids.indexOf(id), 1));
  void send(widget.id, 'PUT', '/order', { ids });
}

function row(widget: TasksWidget, task: Task): HTMLElement {
  const done = Boolean(task.done_at);
  const due = task.due && !done ? dueLabel(task.due) : null;
  const handle =
    widget.settings.sort === 'manual' &&
    !done &&
    iconButton('grip', `Move “${task.title}”: drag, or press the arrow keys`, () => {}, {
      class: 'task-grip',
      'data-focus': `grip ${task.id}`,
      onkeydown: (event: KeyboardEvent) => {
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
        event.preventDefault();
        move(widget, task.id, event.key === 'ArrowUp' ? -1 : 1);
      },
    });
  const check = h('button', {
    type: 'button',
    class: 'task-check',
    role: 'checkbox',
    'aria-checked': String(done),
    'aria-label': `${task.title}: done`,
    'data-focus': `check ${task.id}`,
    'aria-disabled': String(completing.has(widget.id + ':' + task.id)),
    onclick: (event: MouseEvent) => {
      if (event.detail > 1) return;
      (event.currentTarget as HTMLElement).setAttribute('aria-disabled', 'true');
      void setDone(widget, task, !done);
    },
  });
  if (done) check.append(icon('check'));
  return h(
    'li',
    { class: `task${done ? ' done' : ''}`, 'data-task': task.id },
    handle,
    check,
    h(
      'span',
      { class: 'task-text' },
      task.link ? h('a', { class: 'task-title', href: task.link, target: '_blank', rel: 'noopener noreferrer' }, task.title) : h('span', { class: 'task-title' }, task.title),
      due && h('span', { class: `task-due ${due.state}` }, due.state === 'late' ? `Overdue: ${due.text}` : due.text, task.repeat && ` · ${REPEAT_NAMES[task.repeat].toLowerCase()}`),
    ),
    h(
      'span',
      { class: 'task-tools' },
      iconButton('edit', `Edit “${task.title}”`, () => editForm(widget, task), { 'data-focus': `edit ${task.id}` }),
      iconButton('trash', `Delete “${task.title}”`, () => void remove(widget, task), { 'data-focus': `trash ${task.id}` }),
    ),
  );
}

function rows(widget: TasksWidget): HTMLElement[] {
  const entry = cache.get(widget.id);
  if (!entry?.data) return [h('p', { class: `text-sm ${entry?.failure ? 'badge-error task-problem' : 'muted'}` }, entry?.failure ?? 'Loading…')];
  const { open, done } = splitTasks(entry.data.tasks, widget.settings.sort);
  const list = h('ul', { class: 'tasks' }, ...open.map((task) => row(widget, task)));
  if (widget.settings.sort === 'manual') {
    sorters.set(
      widget.id,
      new Sortable(list, {
        draggable: '.task',
        handle: '.task-grip',
        animation: matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 150,
        ghostClass: 'sortable-ghost',
        fallbackClass: 'sortable-fallback',
        forceFallback: true, // as for the cards
        fallbackTolerance: 4,
        onStart: () => {
          sorting = true;
          document.body.classList.add('sorting-tasks'); // the page waits with redraws
        },
        onEnd: () => {
          sorting = false;
          document.body.classList.remove('sorting-tasks');
          const ids = [...list.querySelectorAll<HTMLElement>('[data-task]')].map((node) => node.dataset.task!);
          if (ids.join() !== open.map((t) => t.id).join()) void send(widget.id, 'PUT', '/order', { ids });
          rerender();
        },
      }),
    );
  }
  return [
    ...(entry.failure ? [h('p', { class: 'badge-error task-problem' }, entry.failure)] : []),
    open.length ? list : h('p', { class: 'muted text-sm' }, done.length ? 'All done.' : 'No tasks yet.'),
    ...(done.length
      ? [
          h(
            'details',
            {
              class: 'tasks-done',
              open: showDone.has(widget.id),
              ontoggle: (event: Event) => ((event.currentTarget as HTMLDetailsElement).open ? showDone.add(widget.id) : showDone.delete(widget.id)),
            },
            h('summary', { class: 'muted text-xs', 'data-focus': 'done' }, `Done (${done.length})`),
            h('ul', { class: 'tasks' }, ...done.map((task) => row(widget, task))),
            h('button', { type: 'button', class: 'btn mt-2', onclick: () => clearForm(widget, done.length) }, 'Clear done'),
          ),
        ]
      : []),
  ];
}

function clearForm(widget: TasksWidget, count: number): void {
  openForm({
    title: `Delete ${count} finished task${count === 1 ? '' : 's'}?`,
    submitLabel: 'Delete',
    onSubmit: async () => { await write(widget.id, 'DELETE', '/done'); },
  });
}

function paint(id: string): void {
  const widget = widgetOf(id);
  const target = document.querySelector<HTMLElement>(`[data-id="${id}"] .task-content`);
  if (!widget || !target || sorting) return;
  const focused = target.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.focus : undefined;
  sorters.get(id)?.destroy();
  sorters.delete(id);
  target.replaceChildren(...rows(widget));
  // Keyboard users stay where they were, although the rows are new.
  if (focused) target.querySelector<HTMLElement>(`[data-focus="${focused}"]`)?.focus();
}

export async function loadTasks(widget: TasksWidget, force = false): Promise<void> {
  const before = JSON.stringify(cache.get(widget.id)?.data);
  await loadCached(cache, widget.id, {
    key: '',
    maxAgeMs: 25_000,
    force,
    request: () => api<Answer>('GET', `/api/widgets/${widget.id}/tasks`),
    // Without news, nothing is redrawn under the pointer.
    paint: () => {
      const entry = cache.get(widget.id);
      if (entry?.failure || force || JSON.stringify(entry?.data) !== before) paint(widget.id);
    },
  });
}

// Changes from other browsers, and "Today" after midnight.
let day = localDate();
setInterval(() => {
  if (document.hidden) return;
  const turned = day !== localDate();
  day = localDate();
  document.querySelectorAll<HTMLElement>('.task-content').forEach((node) => {
    const widget = widgetOf(node.closest<HTMLElement>('[data-id]')?.dataset.id ?? '');
    if (!widget) return;
    if (turned) paint(widget.id);
    void loadTasks(widget);
  });
}, 30_000);

function paintSubmissions(id: string, target = document.querySelector<HTMLElement>(`[data-id="${id}"] .task-submissions`)): void {
  if (!target) return;
  const entries = submissions.get(id);
  target.replaceChildren(...[...(entries ?? [])].map((item) => h('div', { class: 'flex flex-wrap items-center gap-2 my-2' },
    h('span', { class: item.pending ? 'muted' : 'badge-error' }, (item.pending ? 'Saving: ' : 'Not saved: ') + item.title + (item.due ? ' · ' + item.due : '')),
    !item.pending && h('button', { type: 'button', class: 'btn', onclick: () => void submitTask(id, item) }, 'Retry'),
    !item.pending && h('button', { type: 'button', class: 'btn', onclick: () => { entries?.delete(item); paintSubmissions(id); } }, 'Discard'),
  )));
}

async function submitTask(id: string, item: Submission): Promise<void> {
  if (item.pending) return;
  item.pending = true;
  const entries = submissions.get(id) ?? new Set<Submission>();
  entries.add(item);
  submissions.set(id, entries);
  paintSubmissions(id);
  const { title, due, request_id } = item;
  if (await send(id, 'POST', '', { title, due, request_id })) entries.delete(item);
  item.pending = false;
  paintSubmissions(id);
}

export function tasksBody(widget: TasksWidget): HTMLElement {
  void loadTasks(widget);
  const draft = drafts.get(widget.id);
  const title = h('input', { class: 'input task-new', placeholder: 'Add a task…', 'aria-label': 'New task', maxlength: 500, required: true, value: draft?.title });
  const due = h('input', { class: 'input task-new-due', type: 'date', 'aria-label': 'Due date (optional)', title: 'Due date (optional)', value: draft?.due });
  const keep = () => drafts.set(widget.id, { title: title.value, due: due.value });
  const form = h(
    'form',
    {
      class: 'task-form',
      oninput: keep,
      onsubmit: async (event: Event) => {
        event.preventDefault();
        const sent = { title: title.value.trim(), due: due.value };
        if (!sent.title) return;
        title.value = due.value = ''; // at once, so the next one can be typed
        keep();
        const request_id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, '0')).join('');
        await submitTask(widget.id, { ...sent, request_id, pending: false });
      },
    },
    title,
    due,
    h('button', { type: 'submit', class: 'btn' }, 'Add'),
  );
  sorters.get(widget.id)?.destroy();
  sorters.delete(widget.id);
  const pending = h('div', { class: 'task-submissions', 'aria-live': 'polite' });
  paintSubmissions(widget.id, pending);
  return h('div', {}, form, pending, h('div', { class: 'task-content' }, ...rows(widget)));
}
