/** "Add to tasks": turns an article into a task that links to it. */
import { api } from './api.ts';
import type { AppState } from './api.ts';
import { setState, ui } from './context.ts';
import { openForm } from './dialogs.ts';
import { toast } from './dom.ts';
import { addTask, taskFields, taskValues } from './widgets/tasks.ts';

export function addToTasksDialog({ title, link }: { title: string; link: string }, categoryId: string): void {
  const lists = ui.data.widgets.filter((w) => w.type === 'tasks').map((w): [string, string] => [w.id, w.title]);
  openForm({
    title: 'Add to tasks',
    submitLabel: 'Add',
    fields: [
      { name: 'list', label: 'List', type: 'select', value: lists[0]?.[0] ?? '', options: [...lists, ['', 'New list…']] },
      { name: 'list_title', label: 'Title of the new list', value: 'Tasks', required: true, showIf: (v) => !v.list },
      ...taskFields({ title: `Read: ${title}`.slice(0, 500), link: /^https?:\/\//i.test(link) ? link : '' }),
    ],
    onSubmit: async (values) => {
      let id = values.list;
      if (!id) {
        const next = await api<AppState & { created: string }>('POST', '/api/widgets', { type: 'tasks', title: values.list_title, category_id: categoryId });
        setState(next);
        id = next.created;
      }
      await addTask(id, taskValues(values));
      toast(`Added to “${ui.data.widgets.find((w) => w.id === id)?.title ?? 'the list'}”`);
    },
  });
}
