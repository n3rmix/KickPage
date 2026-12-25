/** To-do lists: one file per tasks widget in the tasks folder. Like notes, the file stays when the widget is deleted. */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { writeFileAtomic } from './atomic.ts';
import { HttpError } from './errors.ts';
import { ID_PATTERN, formatIssues } from './schema.ts';
import { REPEATS, nextDue } from './task-dates.ts';

export const MAX_TASKS = 500;

const date = z.iso.date();
export const taskFields = {
  title: z.string().trim().min(1).max(500),
  /** Empty: no due date. */
  due: z.union([z.literal(''), date]),
  repeat: z.enum(REPEATS),
  link: z.union([z.literal(''), z.url({ protocol: /^https?$/ }).max(4096)]),
};

export const taskSchema = z.strictObject({
  id: z.string().regex(ID_PATTERN),
  title: taskFields.title,
  due: taskFields.due.default(''),
  repeat: taskFields.repeat.default(''),
  link: taskFields.link.default(''),
  /** When it was finished. A repeating task is never finished; it moves on to its next date. */
  done_at: z.iso.datetime().nullable().default(null),
  /** The date the user chose, from which repeats are counted. */
  anchor: taskFields.due.default(''),
  /** The date before the last move, so that a click by mistake can be taken back. */
  previous_due: taskFields.due.default(''),
});
export type Task = z.infer<typeof taskSchema>;
export type NewTask = Pick<Task, 'title' | 'due' | 'repeat' | 'link'> & { position?: number; done?: boolean; request_id?: string };
export type TaskPatch = Partial<Pick<Task, 'title' | 'due' | 'repeat' | 'link'>> & { done?: boolean; today?: string; expected_due?: string };

const listSchema = z.array(taskSchema).max(MAX_TASKS);

/** Checks the content of a task file. Throws with a readable message. */
export function parseTasks(raw: string): Task[] {
  const result = listSchema.safeParse(JSON.parse(raw));
  if (!result.success) throw new Error(formatIssues('tasks', result.error).join('; '));
  return result.data;
}

const find = (tasks: Task[], id: string): Task => {
  const task = tasks.find((t) => t.id === id);
  if (!task) throw new HttpError(404, 'This task no longer exists');
  return task;
};

export class TaskStore {
  readonly dir: string;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(dataDir: string) {
    this.dir = join(dataDir, 'tasks');
  }

  #path = (widgetId: string) => join(this.dir, `${widgetId}.json`); // ids are schema-checked, so no path traversal

  async list(widgetId: string): Promise<Task[]> {
    try {
      return parseTasks(await readFile(this.#path(widgetId), 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      // Refuse rather than start empty: the next save would wipe the list.
      throw new HttpError(409, `tasks/${widgetId}.json cannot be read, so it is left alone: ${(error as Error).message}`);
    }
  }

  /** One change at a time, so two browsers cannot lose each other's tasks. */
  #enqueue<T>(run: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(run);
    this.#queue = result.catch(() => {});
    return result;
  }

  #change(widgetId: string, edit: (tasks: Task[]) => Task[] | void): Promise<Task[]> {
    return this.#enqueue(async () => {
      const tasks = await this.list(widgetId);
      const next = edit(tasks) ?? tasks;
      await mkdir(this.dir, { recursive: true });
      await writeFileAtomic(this.#path(widgetId), `${JSON.stringify(next, null, 2)}\n`);
      return next;
    });
  }

  add(widgetId: string, { position, done, request_id, ...fields }: NewTask): Promise<Task[]> {
    return this.#change(widgetId, (tasks) => {
      const id = 't-' + (request_id ?? randomBytes(6).toString('hex'));
      if (tasks.some((task) => task.id === id)) return; // retry after a lost response
      if (tasks.length >= MAX_TASKS) throw new HttpError(422, `A list holds at most ${MAX_TASKS} tasks. Clear the finished ones first.`);
      const task: Task = { id, ...fields, done_at: done ? new Date().toISOString() : null, anchor: fields.due, previous_due: '' };
      tasks.splice(position ?? tasks.length, 0, task);
    });
  }

  restore(widgetId: string, task: Task, position: number): Promise<Task[]> {
    return this.#change(widgetId, (tasks) => {
      if (tasks.some((item) => item.id === task.id)) throw new HttpError(409, 'This task already exists.');
      if (tasks.length >= MAX_TASKS) throw new HttpError(422, 'This list is full.');
      tasks.splice(position, 0, task);
    });
  }

  update(widgetId: string, taskId: string, { done, today, expected_due, ...fields }: TaskPatch): Promise<Task[]> {
    return this.#change(widgetId, (tasks) => {
      const task = find(tasks, taskId);
      if (expected_due !== undefined && task.due !== expected_due) throw new HttpError(409, 'This task has already moved. Refreshing the list.');
      if (fields.due !== undefined && fields.due !== task.due) Object.assign(task, { anchor: fields.due, previous_due: '' });
      Object.assign(task, fields);
      if (task.repeat && !task.due) throw new HttpError(422, 'A repeating task needs a due date');
      if (done === undefined) return;
      if (!task.repeat || task.done_at) {
        task.done_at = done ? (task.done_at ?? new Date().toISOString()) : null;
      } else if (done) {
        task.previous_due = task.due;
        task.due = nextDue(task.repeat, task.anchor || task.due, task.due, today ?? new Date().toISOString().slice(0, 10));
      } else if (task.previous_due) {
        task.due = task.previous_due;
        task.previous_due = '';
      }
    });
  }

  async remove(widgetId: string, taskId: string) {
    let removed!: { task: Task; position: number };
    const tasks = await this.#change(widgetId, (list) => {
      const task = find(list, taskId);
      const position = list.indexOf(task);
      removed = { task, position };
      list.splice(position, 1);
    });
    return { tasks, removed };
  }

  clearDone(widgetId: string): Promise<Task[]> {
    return this.#change(widgetId, (tasks) => tasks.filter((t) => !t.done_at));
  }

  /** Reorders the listed tasks among the places they already have; tasks added elsewhere meanwhile stay put. */
  order(widgetId: string, ids: string[]): Promise<Task[]> {
    return this.#change(widgetId, (tasks) => {
      const moving = [...new Set(ids)].flatMap((id) => tasks.find((t) => t.id === id) ?? []);
      const places = new Set(moving);
      let next = 0;
      return tasks.map((task) => (places.has(task) ? moving[next++] : task));
    });
  }

  /** Replaces all lists, as when restoring a backup. */
  replace(lists: Map<string, Task[]>): Promise<void> {
    return this.#enqueue(async () => {
      await mkdir(this.dir, { recursive: true });
      for (const name of await readdir(this.dir)) {
        if (name.endsWith('.json') && !lists.has(name.slice(0, -5))) await rm(join(this.dir, name), { force: true });
      }
      for (const [id, tasks] of lists) await writeFileAtomic(this.#path(id), `${JSON.stringify(tasks, null, 2)}\n`);
    });
  }
}
