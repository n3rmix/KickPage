/** "Add to note": keeps an article in one of your notes. */
import { api } from './api.ts';
import type { AppState } from './api.ts';
import { setState, ui } from './context.ts';
import { openForm } from './dialogs.ts';
import { toast } from './dom.ts';
import { addArticle } from './widgets/notes.ts';
import type { NoteArticle } from '../../server/note-article.ts';

const LAST_KEY = 'kickpage-article-note';

export function addToNoteDialog({ title, link, source, published, snippet }: NoteArticle, categoryId: string): void {
  const notes = ui.data.widgets.filter((w) => w.type === 'notes').map((w): [string, string] => [w.id, w.title]);
  let last: string | null = null;
  try {
    last = localStorage.getItem(LAST_KEY);
  } catch {
    // Storage can be blocked; then the first note is suggested.
  }
  openForm({
    title: 'Add to note',
    submitLabel: 'Add',
    message: title,
    fields: [
      { name: 'note', label: 'Note', type: 'select', value: notes.some(([id]) => id === last) ? last! : (notes[0]?.[0] ?? ''), options: [...notes, ['', 'New note…']] },
      { name: 'title', label: 'Title of the new note', value: 'Research', required: true, showIf: (v) => !v.note },
    ],
    onSubmit: async (values) => {
      let id = values.note;
      if (!id) {
        const next = await api<AppState & { created: string }>('POST', '/api/widgets', { type: 'notes', title: values.title, category_id: categoryId });
        setState(next);
        id = next.created;
      }
      const name = ui.data.widgets.find((w) => w.id === id)?.title ?? 'the note';
      const added = await addArticle(id, { title, link, source, published, snippet });
      try {
        localStorage.setItem(LAST_KEY, id);
      } catch {
        // See above.
      }
      toast(added ? `Added to “${name}”` : `“${name}” has this article already`);
    },
  });
}
