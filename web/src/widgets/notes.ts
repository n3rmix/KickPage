import DOMPurify from 'dompurify';
import { marked } from 'marked';
import type { Widget } from '../../../server/schema.ts';
import { api } from '../api.ts';
import { rerender } from '../context.ts';
import { button, h, toast } from '../dom.ts';
import { applyEdit, continueList, countTasks, insertLink, toggleCode, toggleLines, toggleTask, toggleWrap } from './format.ts';
import type { Edit } from './format.ts';

interface Note {
  content: string;
  loaded: boolean;
  editing: boolean;
  dirty: boolean;
  at: number;
  timer?: ReturnType<typeof setTimeout>;
}

const notes = new Map<string, Note>();

// Sticky-note colors are a personal view choice, remembered in this browser.
const NOTE_COLOR_KEY = 'kickpage-note-colors';
const NOTE_COLORS: [value: string, label: string][] = [
  ['', 'No color'],
  ['yellow', 'Yellow'],
  ['green', 'Green'],
  ['blue', 'Blue'],
  ['pink', 'Pink'],
  ['purple', 'Purple'],
];
const noteColors: Record<string, string> = (() => {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(NOTE_COLOR_KEY) ?? '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
})();

/** CSS class for the card of a note with a color label. */
export function noteColorClass(id: string): string {
  const color = noteColors[id];
  return color ? ` note-color-${color}` : '';
}

function setNoteColor(id: string, color: string): void {
  if (color) noteColors[id] = color;
  else delete noteColors[id];
  try {
    localStorage.setItem(NOTE_COLOR_KEY, JSON.stringify(noteColors));
  } catch {
    // Storage can be full or blocked; the color still applies for this page view.
  }
  rerender();
}

function colorPicker(id: string): HTMLElement {
  const current = noteColors[id] ?? '';
  return h(
    'div',
    { class: 'note-colors', role: 'group', 'aria-label': 'Note color' },
    ...NOTE_COLORS.map(([value, label]) =>
      h('button', {
        type: 'button',
        class: `note-color-dot${value ? ` color-${value}` : ' none'}${current === value ? ' active' : ''}`,
        'aria-label': label,
        'aria-pressed': String(current === value),
        title: label,
        onclick: () => setNoteColor(id, value),
      }),
    ),
  );
}

// Minimized notes widgets are remembered in this browser, so the choice survives a reload.
const STORAGE_KEY = 'kickpage-notes-minimized';
const minimized = new Set<string>(
  (() => {
    try {
      const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]');
      return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
    } catch {
      return [];
    }
  })(),
);

function persistMinimized(): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([...minimized]));
  } catch {
    // Storage can be full or blocked; the toggle still works for this page view.
  }
}

function setMinimized(id: string, value: boolean): void {
  if (value) minimized.add(id);
  else minimized.delete(id);
  persistMinimized();
  rerender();
}

/** Opens a minimized note before the page scrolls to it. */
export function revealNote(id: string): void {
  if (minimized.delete(id)) persistMinimized();
}

interface Tool {
  label: string;
  name: string;
  /** Keyboard shortcut (with Ctrl or Cmd). */
  key?: string;
  style?: string;
  apply: (e: Edit) => Edit;
}

const TOOLS: Tool[] = [
  { label: 'B', name: 'Bold', key: 'b', style: 'tool-bold', apply: (e) => toggleWrap(e, '**') },
  { label: 'I', name: 'Italic', key: 'i', style: 'tool-italic', apply: (e) => toggleWrap(e, '_') },
  { label: 'S', name: 'Strikethrough', style: 'tool-strike', apply: (e) => toggleWrap(e, '~~') },
  { label: 'H', name: 'Heading', apply: (e) => toggleLines(e, 'heading') },
  { label: '•', name: 'Bulleted list', apply: (e) => toggleLines(e, 'bullet') },
  { label: '1.', name: 'Numbered list', apply: (e) => toggleLines(e, 'number') },
  { label: '☐', name: 'Checklist', apply: (e) => toggleLines(e, 'task') },
  { label: '>', name: 'Quote', apply: (e) => toggleLines(e, 'quote') },
  { label: '</>', name: 'Code', apply: toggleCode },
  { label: 'Link', name: 'Link', key: 'k', apply: insertLink },
];

const selection = (area: HTMLTextAreaElement): Edit => ({ value: area.value, start: area.selectionStart, end: area.selectionEnd });

function toolbar(area: HTMLTextAreaElement): HTMLElement {
  return h(
    'div',
    { class: 'note-toolbar', role: 'toolbar', 'aria-label': 'Formatting' },
    ...TOOLS.map((tool) =>
      button(tool.label, () => applyEdit(area, tool.apply(selection(area))), {
        class: `btn-tool ${tool.style ?? ''}`,
        'aria-label': tool.name,
        title: tool.key ? `${tool.name} (Ctrl+${tool.key.toUpperCase()})` : tool.name,
        onmousedown: (event: Event) => event.preventDefault(), // keep the selection and focus in the editor
      }),
    ),
  );
}

function onEditorKey(event: KeyboardEvent): void {
  if (event.isComposing) return;
  const area = event.target as HTMLTextAreaElement;
  const command = event.ctrlKey || event.metaKey;
  const tool = command && !event.altKey && !event.shiftKey ? TOOLS.find((t) => t.key === event.key.toLowerCase()) : undefined;
  if (tool) {
    event.preventDefault();
    applyEdit(area, tool.apply(selection(area)));
  } else if (event.key === 'Enter' && !command && !event.shiftKey && !event.altKey) {
    const next = continueList(selection(area));
    if (next) {
      event.preventDefault();
      applyEdit(area, next);
    }
  }
}

DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A') {
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer');
  }
});

function markdown(source: string): DocumentFragment {
  const clean = DOMPurify.sanitize(marked.parse(source, { async: false }), {
    FORBID_TAGS: ['style', 'form'],
    FORBID_ATTR: ['style', 'id', 'name'],
    RETURN_DOM_FRAGMENT: true,
  });
  return clean ?? new DocumentFragment();
}

/** Forget loaded notes (after "Reload config"), keeping anything not yet saved. */
export function clearNotes(): void {
  for (const note of notes.values()) note.at = 0;
}

async function save(id: string, note: Note): Promise<void> {
  clearTimeout(note.timer);
  if (!note.dirty) return;
  note.dirty = false;
  try {
    await api('PUT', `/api/notes/${id}`, { content: note.content });
  } catch (error) {
    note.dirty = true;
    toast(`Note not saved: ${(error as Error).message}`);
  }
}

export const flushNotes = () => Promise.all([...notes].map(([id, note]) => save(id, note)));

async function load(id: string, note: Note): Promise<void> {
  if (note.editing || note.dirty || Date.now() - note.at < 10_000) return;
  note.at = Date.now();
  try {
    const { content } = await api<{ content: string }>('GET', `/api/notes/${id}`);
    const changed = !note.loaded || content !== note.content;
    if (note.editing || note.dirty) return;
    note.content = content;
    note.loaded = true;
    if (changed) rerender();
  } catch (error) {
    toast((error as Error).message);
  }
}

export function notesBody(widget: Extract<Widget, { type: 'notes' }>): HTMLElement {
  const { id } = widget;
  let note = notes.get(id);
  if (!note) notes.set(id, (note = { content: '', loaded: false, editing: false, dirty: false, at: 0 }));
  const current = note;
  void load(id, current);

  if (!current.loaded) return h('p', { class: 'muted text-sm' }, 'Loading…');

  if (current.editing) {
    const area = h('textarea', {
      class: 'input note-editor',
      rows: 10,
      'aria-label': `${widget.title} (markdown)`,
      value: current.content,
      onkeydown: onEditorKey,
      oninput: (event: Event) => {
        current.content = (event.target as HTMLTextAreaElement).value;
        current.dirty = true;
        clearTimeout(current.timer);
        current.timer = setTimeout(() => void save(id, current), 700);
      },
    });
    return h(
      'div',
      {},
      toolbar(area),
      area,
      h('p', { class: 'muted mt-1 text-xs' }, 'Markdown. Ctrl+B bold, Ctrl+I italic, Ctrl+K link. Enter continues a list.'),
      button('Done', () => {
        current.editing = false;
        void save(id, current);
        rerender();
      }, { class: 'mt-2' }),
    );
  }

  const isMinimized = minimized.has(id);
  const toggle = button(isMinimized ? 'Show' : 'Minimize', () => setMinimized(id, !isMinimized), {
    'aria-expanded': String(!isMinimized),
    title: isMinimized ? 'Show this note' : 'Hide this note',
  });
  const write = button('Write', () => {
    current.editing = true;
    rerender();
    document.querySelector<HTMLTextAreaElement>(`[data-id="${id}"] textarea`)?.focus();
  });
  if (isMinimized) return h('div', { class: 'flex gap-2' }, toggle, write);

  const view = h('div', { class: 'markdown' });
  view.append(markdown(current.content || '*Empty note.*'));

  // Task-list checkboxes become clickable. Only when they match the source one-to-one, so a click
  // can never tick the wrong line.
  const boxes = [...view.querySelectorAll<HTMLInputElement>('input[type=checkbox]')];
  if (boxes.length === countTasks(current.content)) {
    boxes.forEach((box, n) => {
      box.disabled = false;
      box.setAttribute('aria-label', box.closest('li')?.textContent?.trim().slice(0, 80) || 'Task');
      box.addEventListener('change', () => {
        const next = toggleTask(current.content, n);
        if (next === null) return;
        current.content = next; // the box already shows the new state, so no redraw is needed
        current.dirty = true;
        void save(id, current);
      });
    });
  } else {
    boxes.forEach((box) => (box.disabled = true)); // includes raw <input> typed into the note
  }
  return h('div', {}, view, h('div', { class: 'mt-2 flex flex-wrap items-center gap-2' }, write, toggle, colorPicker(id)));
}
