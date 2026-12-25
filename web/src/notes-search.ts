import { api } from './api.ts';
import { rerender, ui } from './context.ts';
import { h } from './dom.ts';
import { flushNotes, revealNote } from './widgets/notes.ts';
import { selectWorkspace, workspace } from './workspaces.ts';

interface NoteMatch {
  widget_id: string;
  title: string;
  snippet: string;
}

/** Opens a search dialog that looks through the text of all notes. */
export function openNotesSearch(initial = ''): void {
  const dialog = h('dialog', { class: 'dialog notes-search', 'aria-label': 'Search notes' });
  const input = h('input', {
    class: 'input',
    type: 'search',
    placeholder: 'Word or phrase',
    'aria-label': 'Search all notes',
    autocomplete: 'off',
  });
  const status = h('p', { class: 'muted text-sm', 'aria-live': 'polite' }, 'Type a word to search all notes.');
  const results = h('div', { class: 'notes-results' });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let seq = 0;

  const jump = (widgetId: string): void => {
    const widget = ui.data.widgets.find((w) => w.id === widgetId);
    if (!widget) return;
    dialog.close();
    const view = workspace();
    if (view && (!view.widgets.includes(widgetId) || view.folded.includes(widgetId))) selectWorkspace('off');
    revealNote(widget.id); // a minimized note opens so the match is visible
    const category = ui.data.categories.some((c) => c.id === widget.category_id) ? widget.category_id : 'all';
    ui.category = category;
    history.replaceState(null, '', `#${category}`);
    rerender();
    requestAnimationFrame(() => {
      const card = document.querySelector<HTMLElement>(`[data-id="${widget.id}"]`);
      card?.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
      card?.classList.add('note-target');
      setTimeout(() => card?.classList.remove('note-target'), 1800);
    });
  };

  const run = async (): Promise<void> => {
    const query = input.value.trim();
    const mine = ++seq;
    if (!query) {
      results.replaceChildren();
      status.textContent = 'Type a word to search all notes.';
      return;
    }
    status.textContent = 'Searching…';
    try {
      await flushNotes(); // include edits that are still waiting to be saved
      const data = await api<{ results: NoteMatch[] }>('GET', `/api/notes/search?q=${encodeURIComponent(query)}`);
      if (mine !== seq) return;
      results.replaceChildren(
        ...data.results.map((match) =>
          h(
            'button',
            { type: 'button', class: 'note-result', onclick: () => jump(match.widget_id) },
            h('span', { class: 'note-result-title' }, match.title),
            h('span', { class: 'note-result-snippet muted text-sm' }, match.snippet || '(no text)'),
          ),
        ),
      );
      status.textContent = data.results.length ? `${data.results.length} ${data.results.length === 1 ? 'note matches' : 'notes match'}.` : `No notes match “${query}”.`;
    } catch (error) {
      if (mine !== seq) return;
      results.replaceChildren();
      status.textContent = (error as Error).message;
    }
  };

  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => void run(), 180);
  });
  dialog.append(
    h(
      'div',
      { class: 'flex flex-col gap-3' },
      h('h2', { class: 'dialog-title' }, 'Search notes'),
      input,
      status,
      results,
      h('div', { class: 'flex justify-end' }, h('button', { type: 'button', class: 'btn', onclick: () => dialog.close() }, 'Close')),
    ),
  );
  dialog.addEventListener('close', () => {
    clearTimeout(timer);
    dialog.remove();
  });
  document.body.append(dialog);
  dialog.showModal();
  input.focus();
  if (initial) { input.value = initial; void run(); }
}
