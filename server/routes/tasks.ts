/** The to-do lists of tasks widgets. Every change answers with the whole list. */
import { z } from 'zod';
import { HttpError } from '../errors.ts';
import { findWidget, idList, parseBody } from '../helpers.ts';
import { MAX_TASKS, taskFields, taskSchema } from '../tasks.ts';
import type { Task } from '../tasks.ts';
import type { RouteContext } from './context.ts';

const newTask = z
  .strictObject({
    title: taskFields.title,
    due: taskFields.due.default(''),
    repeat: taskFields.repeat.default(''),
    link: taskFields.link.default(''),
    /** Where in the list, and whether it was finished: for taking back a deletion. */
    position: z.number().int().min(0).max(MAX_TASKS).optional(),
    done: z.boolean().optional(),
    request_id: z.string().regex(/^[a-f0-9]{32}$/).optional(),
  })
  .refine((task) => !task.repeat || task.due, 'A repeating task needs a due date');
const patchTask = z.strictObject({
  title: taskFields.title.optional(),
  due: taskFields.due.optional(),
  repeat: taskFields.repeat.optional(),
  link: taskFields.link.optional(),
  done: z.boolean().optional(),
  /** The date where the user is; the server may be in another time zone. */
  today: z.iso.date().optional(),
  expected_due: taskFields.due.optional(),
});
const undoTask = z.strictObject({
  task: taskSchema.refine((task) => !task.repeat || Boolean(task.due), 'A repeating task needs a due date'),
  position: z.number().int().min(0).max(MAX_TASKS),
});

interface ListParams {
  Params: { id: string };
}
interface TaskParams {
  Params: { id: string; task: string };
}

export function registerTaskRoutes({ app, store, tasks }: RouteContext): void {
  const listOf = (id: string) => {
    const widget = findWidget(store.data, id);
    if (widget.type !== 'tasks') throw new HttpError(400, 'Not a tasks widget');
    return widget.id;
  };
  const answer = async (list: Promise<Task[]>) => ({ tasks: await list });

  app.get<ListParams>('/api/widgets/:id/tasks', async (request) => answer(tasks.list(listOf(request.params.id))));
  app.post<ListParams>('/api/widgets/:id/tasks', async (request) => answer(tasks.add(listOf(request.params.id), parseBody(newTask, request.body))));
  app.put<ListParams>('/api/widgets/:id/tasks/order', async (request) => answer(tasks.order(listOf(request.params.id), parseBody(idList, request.body).ids)));
  app.delete<ListParams>('/api/widgets/:id/tasks/done', async (request) => answer(tasks.clearDone(listOf(request.params.id))));
  app.patch<TaskParams>('/api/widgets/:id/tasks/:task', async (request) =>
    answer(tasks.update(listOf(request.params.id), request.params.task, parseBody(patchTask, request.body))),
  );
  app.delete<TaskParams>('/api/widgets/:id/tasks/:task', async (request) => tasks.remove(listOf(request.params.id), request.params.task));
  app.post<ListParams>('/api/widgets/:id/tasks/undo', async (request) => {
    const { task, position } = parseBody(undoTask, request.body);
    return answer(tasks.restore(listOf(request.params.id), task, position));
  });
}
