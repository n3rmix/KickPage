/** The Tasks widget: due dates, repeats, order, undo, and the file behind it. */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { buildApp } from '../server/app.ts';
import { nextDue } from '../server/task-dates.ts';
import type { Task } from '../server/tasks.ts';
import { dueLabel, localDate, splitTasks } from '../web/src/widgets/task-list.ts';

const cleanup: (() => unknown)[] = [];
after(async () => {
  for (const task of cleanup.reverse()) await task();
});

async function open() {
  const dir = await mkdtemp(join(tmpdir(), 'kickpage-tasks-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const app = await buildApp({ configDir: dir, scheduler: false });
  cleanup.push(() => app.close());
  const call = async (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: object) => {
    const response = await app.inject({ method, url, payload, headers: { 'x-kickpage': '1' } });
    return { status: response.statusCode, body: response.json() };
  };
  const id = (await call('POST', '/api/widgets', { type: 'tasks', title: 'Tasks', category_id: 'home' })).body.created as string;
  return { app, dir, call, id, base: `/api/widgets/${id}/tasks`, file: join(dir, 'tasks', `${id}.json`) };
}
const titles = (body: { tasks: Task[] }) => body.tasks.map((t) => t.title);

describe('task retries', () => {
  it('rejects stale occurrences and restores the exact deleted record only once', async () => {
    const { call, base } = await open();
    const body = { title: 'Month end', due: '2099-01-31', repeat: 'monthly', request_id: 'a'.repeat(32) };
    const first = (await call('POST', base, body)).body.tasks;
    assert.deepEqual((await call('POST', base, body)).body.tasks, first);
    const url = base + '/' + first[0].id;
    const completion = { done: true, today: body.due, expected_due: body.due };
    const advanced = (await call('PATCH', url, completion)).body.tasks;
    assert.equal(advanced[0].due, '2099-02-28');
    assert.equal((await call('PATCH', url, completion)).status, 409);
    const { removed } = (await call('DELETE', url)).body;
    assert.deepEqual((await call('POST', base + '/undo', removed)).body.tasks, advanced);
    assert.equal((await call('POST', base + '/undo', removed)).status, 409);
    assert.deepEqual((await call('GET', base)).body.tasks, advanced);
  });
});

describe('due dates', () => {
  it('finds the next date after today', () => {
    const next = (repeat: Parameters<typeof nextDue>[0], anchor: string, due: string, today: string) => nextDue(repeat, anchor, due, today);
    assert.equal(next('daily', '2026-01-01', '2026-01-01', '2026-01-01'), '2026-01-02');
    assert.equal(next('daily', '2026-01-01', '2026-01-01', '2026-03-10'), '2026-03-11', 'missed days do not pile up');
    assert.equal(next('daily', '2026-01-01', '2026-01-05', '2026-01-01'), '2026-01-06', 'finished early');
    assert.equal(next('weekdays', '2026-01-02', '2026-01-02', '2026-01-02'), '2026-01-05', 'Friday to Monday');
    assert.equal(next('weekly', '2026-01-01', '2026-01-01', '2026-01-08'), '2026-01-15', 'keeps the weekday');
    assert.equal(next('monthly', '2026-01-31', '2026-01-31', '2026-01-31'), '2026-02-28');
    assert.equal(next('monthly', '2026-01-31', '2026-02-28', '2026-02-28'), '2026-03-31', 'back to the 31st');
    assert.equal(next('monthly', '2026-12-15', '2026-12-15', '2026-12-20'), '2027-01-15');
    assert.equal(next('yearly', '2024-02-29', '2024-02-29', '2024-03-01'), '2025-02-28');
    assert.equal(next('yearly', '2024-02-29', '2027-02-28', '2027-02-28'), '2028-02-29');
  });

  it('says when a task is due', () => {
    const label = (due: string) => dueLabel(due, '2026-03-28'); // the clocks change that night
    assert.deepEqual(label('2026-03-28'), { text: 'Today', state: 'today' });
    assert.deepEqual(label('2026-03-29'), { text: 'Tomorrow', state: 'later' });
    assert.deepEqual(label('2026-03-27'), { text: 'Yesterday', state: 'late' });
    assert.deepEqual(label('2026-03-31'), { text: 'Tue, Mar 31', state: 'later' });
    assert.deepEqual(label('2025-12-24'), { text: 'Dec 24, 2025', state: 'late' });
    assert.equal(localDate(new Date(2026, 0, 5, 23, 59)), '2026-01-05');
  });

  it('sorts by date with undated tasks last, and finished ones apart', () => {
    const task = (title: string, due = '', done_at: string | null = null) => ({ title, due, done_at }) as Task;
    const list = [task('none'), task('b', '2026-02-01'), task('old', '', '2026-01-01T00:00:00Z'), task('a', '2026-01-01'), task('new', '', '2026-01-02T00:00:00Z')];
    const names = (tasks: Task[]) => tasks.map((t) => t.title).join();
    assert.equal(names(splitTasks(list, 'due').open), 'a,b,none');
    assert.equal(names(splitTasks(list, 'manual').open), 'none,b,a');
    assert.equal(names(splitTasks(list, 'due').done), 'new,old');
  });
});

describe('tasks widget', () => {
  it('adds, finishes, reorders, deletes and brings back', async () => {
    const { call, base } = await open();
    assert.deepEqual((await call('GET', base)).body, { tasks: [] });
    // At once, as from several tabs: none may get lost.
    await Promise.all(['one', 'two', 'three', 'four'].map((title) => call('POST', base, { title })));
    let { body } = await call('GET', base);
    assert.deepEqual(titles(body).sort(), ['four', 'one', 'three', 'two']);
    const idOf = (title: string) => (body.tasks as Task[]).find((t) => t.title === title)!.id;
    body = (await call('PUT', `${base}/order`, { ids: ['one', 'two', 'three', 'four'].map(idOf) })).body;
    body = (await call('PUT', `${base}/order`, { ids: [idOf('four'), idOf('one'), 'gone'] })).body;
    assert.deepEqual(titles(body), ['four', 'two', 'three', 'one'], 'only the listed ones trade places');

    body = (await call('PATCH', `${base}/${idOf('two')}`, { done: true })).body;
    assert.ok(body.tasks[1].done_at);
    body = (await call('PATCH', `${base}/${idOf('two')}`, { done: false })).body;
    assert.equal(body.tasks[1].done_at, null);
    body = (await call('DELETE', `${base}/${idOf('three')}`)).body;
    body = (await call('POST', base, { title: 'three', position: 2 })).body;
    assert.deepEqual(titles(body), ['four', 'two', 'three', 'one']);
    await call('PATCH', `${base}/${idOf('one')}`, { done: true });
    assert.deepEqual(titles((await call('DELETE', `${base}/done`)).body), ['four', 'two', 'three']);
    assert.equal((await call('PATCH', `${base}/nope`, { done: true })).status, 404);
  });

  it('moves a repeating task on, and back when undone', async () => {
    const { call, base } = await open();
    const task = (await call('POST', base, { title: 'Bins', due: '2026-01-31', repeat: 'monthly' })).body.tasks[0] as Task;
    const patch = async (body: object) => (await call('PATCH', `${base}/${task.id}`, body)).body.tasks[0] as Task;
    let now = await patch({ done: true, today: '2026-01-31' });
    assert.deepEqual([now.due, now.done_at], ['2026-02-28', null]);
    now = await patch({ done: false });
    assert.equal(now.due, '2026-01-31');
    await patch({ done: true, today: '2026-01-31' });
    now = await patch({ title: 'Put bins out', due: '2026-02-28' });
    now = await patch({ done: true, today: '2026-02-28' });
    assert.equal(now.due, '2026-03-31', 'editing the title does not lose the 31st');
    await patch({ due: '2026-04-10' });
    assert.equal((await patch({ done: true, today: '2026-04-10' })).due, '2026-05-10');
    assert.equal((await call('PATCH', `${base}/${task.id}`, { due: '' })).status, 422);
  });

  it('refuses bad input and links that are no web address', async () => {
    const { call, base } = await open();
    for (const bad of [{ title: ' ' }, { title: 'x', due: '2026-02-30' }, { title: 'x', repeat: 'daily' }, { title: 'x', link: 'javascript:alert(1)' }, { title: 'x', extra: 1 }]) {
      assert.equal((await call('POST', base, bad)).status, 400, JSON.stringify(bad));
    }
    const notes = (await call('POST', '/api/widgets', { type: 'notes', title: 'N', category_id: 'home' })).body.created;
    assert.equal((await call('GET', `/api/widgets/${notes}/tasks`)).status, 400);
  });

  it('never overwrites a file it cannot read, and keeps it when the widget is deleted', async () => {
    const { call, base, file, id } = await open();
    await call('POST', base, { title: 'Keep me' });
    const good = await readFile(file, 'utf8');
    await writeFile(file, good.slice(0, -10));
    const { status, body } = await call('POST', base, { title: 'New' });
    assert.equal(status, 409);
    assert.match(body.error, /cannot be read/);
    assert.equal(await readFile(file, 'utf8'), good.slice(0, -10));
    await writeFile(file, good);
    await call('DELETE', `/api/widgets/${id}`);
    assert.equal(await readFile(file, 'utf8'), good);
  });

  it('is part of the backup', async () => {
    const source = await open();
    await source.call('POST', source.base, { title: 'Travels along', due: '2026-05-01', repeat: 'weekly', link: 'https://example.com/a' });
    const zip = (await source.app.inject('/api/backup')).rawPayload;
    const target = await open();
    await target.call('POST', target.base, { title: 'Replaced' });
    const restored = await target.app.inject({ method: 'POST', url: '/api/restore', payload: zip, headers: { 'x-kickpage': '1', 'content-type': 'application/zip' } });
    assert.equal(restored.statusCode, 200, restored.body);
    assert.equal(restored.json().summary.tasks, 1);
    assert.deepEqual((await target.call('GET', source.base)).body, (await source.call('GET', source.base)).body);
    await assert.rejects(readFile(target.file), { code: 'ENOENT' });
  });
});
