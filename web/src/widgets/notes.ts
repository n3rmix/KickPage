import DOMPurify from 'dompurify';
import { marked } from 'marked';
import type { Widget } from '../../../server/schema.ts';
import { api } from '../api.ts';
import { rerender } from '../context.ts';
import { button, h, toast } from '../dom.ts';

interface Note {
  content: string;
  loaded: boolean;
  editing: boolean;
  dirty: boolean;
  at: number;
  timer?: ReturnType<typeof setTimeout>;
}

const notes = new Map<string, Note>();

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

export const flushNotes = () => notes.forEach((note, id) => void save(id, note));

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
      area,
      button('Done', () => {
        current.editing = false;
        void save(id, current);
        rerender();
      }, { class: 'mt-2' }),
    );
  }

  const view = h('div', { class: 'markdown' });
  view.append(markdown(current.content || '*Empty note.*'));
  return h(
    'div',
    {},
    view,
    button('Write', () => {
      current.editing = true;
      rerender();
      document.querySelector<HTMLTextAreaElement>(`[data-id="${id}"] textarea`)?.focus();
    }, { class: 'mt-2' }),
  );
}
