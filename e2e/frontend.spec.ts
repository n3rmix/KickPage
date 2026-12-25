import { test as base, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildApp } from '../server/app.ts';

const test = base.extend<{ site: { url: string; tasks: string; note: string; rejectNotes: boolean; versions: unknown[] } }>({
  site: async ({}, use) => {
    const dir = await mkdtemp(join(tmpdir(), 'kickpage-browser-'));
    const app = await buildApp({ configDir: dir, scheduler: false, staticDir: resolve('dist/web') });
    const site = { url: '', tasks: '', note: '', rejectNotes: false, versions: [] as unknown[] };
    app.addHook('preHandler', async (request, reply) => {
      if (request.method !== 'PUT' || request.url !== site.note) return;
      site.versions.push((request.body as { version?: string }).version);
      if (site.rejectNotes) return reply.code(503).send({ error: 'Temporary write failure' });
    });
    try {
      const url = await app.listen({ host: '127.0.0.1', port: 0 });
      const post = async (path: string, payload: object) => {
        const result = await app.inject({ method: 'POST', url: path, payload, headers: { 'x-kickpage': '1' } });
        expect(result.statusCode).toBe(200);
        return result.json();
      };
      const widget = async (type: string) => (await post('/api/widgets', { type, title: type, category_id: 'home' })).created;
      const tasks = '/api/widgets/' + await widget('tasks') + '/tasks';
      const note = '/api/notes/' + await widget('notes');
      await post(tasks, { title: 'Monthly report', due: '2099-01-31', repeat: 'monthly' });
      await use(Object.assign(site, { url, tasks, note }));
    } finally {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
});

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
test('Command Center captures a dated task and preserves the note link shortcut', async ({ page, site }) => {
  await page.goto(site.url);
  await expect(button(page, 'Commands')).toBeVisible();
  await page.keyboard.press('Control+k');
  const command = page.getByRole('textbox', { name: 'Command', exact: true });
  await command.fill('! Call customer today');
  await command.press('Enter');
  await expect(page.locator('input[name=title]')).toHaveValue('Call customer');
  await button(page, 'Save').click();
  await expect(page.locator('.task-title').getByText('Call customer')).toBeVisible();
  await button(page, 'Write').click();
  await page.locator('.note-editor').press('Control+k');
  await expect(command).not.toBeVisible();
  await expect(page.locator('.note-editor')).toHaveValue(/\[/);
});

test('workspace visibility, theme and manual selection persist without changing the dashboard', async ({ page, site }) => {
  await page.setViewportSize({ width: 360, height: 760 });
  await page.goto(site.url);
  await button(page, 'Workspaces').click();
  await button(page, 'New workspace').click();
  await page.getByLabel('Workspace name').fill('Focus');
  await page.locator('dialog select').selectOption('paper');
  await page.locator('.workspace-list .hub-grow').filter({ hasText: 'tasks' }).locator('input').uncheck();
  await button(page, 'Save workspace').click();
  await expect(button(page, 'Focus')).toBeVisible();
  await page.reload();
  await expect(button(page, 'Focus')).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'paper');
  await expect(page.getByLabel('New task')).toHaveCount(0);
  await button(page, 'Commands').click();
  await page.getByRole('textbox', { name: 'Command' }).fill('> all widgets');
  await page.keyboard.press('Enter');
  await expect(page.getByLabel('New task')).toBeVisible();
  await expect(page.locator('html')).not.toHaveAttribute('data-theme', 'paper');
});

test('pinned actions and assigned shortcuts persist, and capture keeps paragraph breaks', async ({ page, site }) => {
  await page.goto(site.url);
  await button(page, 'Commands').click();
  await button(page, 'Pin New note').click();
  page.once('dialog', (dialog) => dialog.accept('P'));
  await button(page, 'Shortcut for Pulse').click();
  await page.reload();
  await expect(button(page, 'Commands')).toBeVisible();
  await page.keyboard.press('Alt+Shift+p');
  await expect(button(page, 'Mark reviewed')).toBeVisible();
  await button(page, 'Close').click();
  await button(page, 'Commands').click();
  await expect(button(page, 'Unpin New note')).toBeVisible();
  const input = page.getByRole('textbox', { name: 'Command' });
  await input.evaluate((element) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', 'First line\nSecond line');
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, cancelable: true }));
  });
  await input.press('Enter');
  await expect(page.locator('textarea[name=content]')).toHaveValue('First line\nSecond line');
  await expect(button(page, 'Save')).toBeEnabled();
  await expect(page.locator('#grid')).not.toContainText('Second line');
  await button(page, 'Save').click();
  await expect(page.locator('#grid')).toContainText('Second line');
});

test('Pulse saves a review only on acknowledgement', async ({ page, site }) => {
  await page.goto(site.url);
  await button(page, 'Pulse').click();
  await expect(page.getByText(/First review/)).toBeVisible();
  await button(page, 'Close').click();
  await button(page, 'Pulse').click();
  await expect(page.getByText(/First review/)).toBeVisible();
  await button(page, 'Mark reviewed').click();
  await page.reload();
  await button(page, 'Pulse').click();
  await expect(page.getByText(/Since your review/)).toBeVisible();
});
async function settings(page: Page) {
  if (!(await page.locator('#toolbar button').count())) await page.locator('#header').getByText('Settings').click();
  await page.locator('#toolbar').getByText('Settings').click();
}

test('rapid completion and delete/undo retain the original month-end schedule', async ({ page, site }) => {
  await page.goto(site.url);
  let clicks = 0;
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/tasks/*', async (route) => {
    if (route.request().method() === 'PATCH') { clicks++; await wait; }
    await route.continue();
  });
  const check = page.getByRole('checkbox', { name: 'Monthly report: done' });
  await check.dblclick();
  await expect(check).toHaveAttribute('aria-disabled', 'true');
  release();
  await expect(page.locator('.task-due')).toContainText('Feb 28');
  expect(clicks).toBe(1);
  const list = async () => (await (await page.request.get(site.url + site.tasks)).json()).tasks;
  const original = await list();
  await button(page, 'Delete “Monthly report”').click();
  await button(page, 'Undo').click();
  await expect(check).toBeVisible();
  expect(await list()).toEqual(original);
  await check.click();
  await expect(page.locator('.task-due')).toContainText('Mar 31');
});

test('a failed submission survives the next draft and retries without duplicates', async ({ page, site }) => {
  await page.goto(site.url);
  const field = page.getByLabel('New task');
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**' + site.tasks, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    await route.fetch(); // server committed but the response is lost
    await wait;
    await route.abort();
  });
  await field.fill('First');
  await field.press('Enter');
  await field.fill('Second');
  release();
  await expect(page.locator('.task-submissions')).toContainText('Not saved: First');
  await settings(page);
  await button(page, 'Data').click();
  await page.getByText('Export all data', { exact: true }).click();
  await expect(page.locator('#toast')).toContainText('Some tasks are not saved');
  await page.unroute('**' + site.tasks);
  await button(page, 'Retry').click();
  await expect(page.locator('.task-submissions')).toBeEmpty();
  await expect(field).toHaveValue('Second');
  await expect(page.locator('.task-title').getByText('First')).toHaveCount(1);
});

test('a rejected note save can be recovered after reload', async ({ page, site }) => {
  await page.goto(site.url);
  site.rejectNotes = true;
  await button(page, 'Write').click();
  await page.locator('.note-editor').fill('Recover this text');
  await expect(button(page, 'Retry save')).toBeVisible();
  await page.reload();
  await page.getByText('Unsaved draft', { exact: false }).click();
  expect((await (await page.request.get(site.url + site.note)).json()).content).toBe('');
  site.rejectNotes = false;
  await button(page, 'Recover draft').click();
  await expect(page.locator('.note-editor')).toHaveValue('Recover this text');
  await button(page, 'Done').click();
  await expect.poll(async () => (await (await page.request.get(site.url + site.note)).json()).content).toBe('Recover this text');
  expect(site.versions.length).toBeGreaterThan(1);
  for (const version of site.versions) expect(version).toMatch(/^[a-f0-9]{16}$/);
});

test('closing during an outstanding save does not issue a blind write', async ({ page, site }) => {
  await page.goto(site.url);
  await button(page, 'Write').click();
  const editor = page.locator('.note-editor');
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**' + site.note, async (route) => {
    if (route.request().method() === 'PUT') await wait;
    await route.continue();
  });
  const started = page.waitForRequest((r) => r.method() === 'PUT');
  await editor.fill('Older edit');
  await started;
  await editor.fill('Last edit');
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
  release();
  await expect.poll(async () => (await (await page.request.get(site.url + site.note)).json()).content).toBe('Last edit');
  expect(site.versions).toHaveLength(2);
  for (const version of site.versions) expect(version).toMatch(/^[a-f0-9]{16}$/);
  expect(site.versions[1]).not.toBe(site.versions[0]);
});

test('two editors conflict and declining overwrite preserves the other tab', async ({ page, context, site }) => {
  const other = await context.newPage();
  for (const tab of [page, other]) {
    await tab.goto(site.url);
    await button(tab, 'Write').click();
    await expect(tab.locator('.note-editor')).toBeVisible();
  }
  await page.locator('.note-editor').fill('First tab');
  await expect(page.locator('.note-conflict')).toHaveText('Saved');
  await other.locator('.note-editor').fill('Second tab');
  await expect(button(other, 'Keep my text')).toBeVisible();
  other.once('dialog', (dialog) => dialog.dismiss());
  await button(other, 'Keep my text').click();
  await expect(button(other, 'Keep my text')).toBeVisible();
  expect((await (await page.request.get(site.url + site.note)).json()).content).toBe('First tab');
});

test('startup retries a transient connection failure automatically', async ({ page, site }) => {
  await page.route('**/api/state', (route) => route.abort(), { times: 1 });
  await page.goto(site.url);
  await expect(button(page, 'Retry now')).toBeVisible();
  await expect(page.getByLabel('New task')).toBeVisible();
  await expect(page.locator('#banner')).toBeHidden();
});

test('a bad second image does not partially commit settings', async ({ page, site }) => {
  await page.goto(site.url);
  await settings(page);
  await page.getByLabel('App title').fill('Changed title');
  const image = { name: 'test.gif', mimeType: 'image/gif', buffer: Buffer.from('GIF89a') };
  await page.locator('[name=background]').setInputFiles(image);
  const light = page.locator('[name=background_light]');
  await light.setInputFiles({ ...image, buffer: Buffer.from('invalid') });
  await button(page, 'Save').click();
  await expect(page.locator('.form-error')).toContainText('valid PNG');
  const state = async () => (await (await page.request.get(site.url + '/api/state')).json()).settings;
  expect(await state()).toMatchObject({ title: 'KickPage', background_image: '' });
  await light.setInputFiles(image);
  await button(page, 'Save').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(await state()).toMatchObject({ title: 'Changed title', background_image_light: expect.stringMatching(/gif$/) });
});

test('backup and restore round trip through the data menu', async ({ page, site }) => {
  await page.goto(site.url);
  const dataMenu = async () => {
    await settings(page);
    await button(page, 'Data').click();
  };
  await dataMenu();
  const download = page.waitForEvent('download');
  await page.getByText('Export all data', { exact: true }).click();
  const file = await (await download).path();
  await button(page, 'Delete “Monthly report”').click();
  await expect(page.locator('.task-title')).toHaveCount(0);
  await dataMenu();
  await page.getByText('Import all data…', { exact: true }).click();
  await page.locator('[name=zip]').setInputFiles(file);
  await button(page, 'Replace everything').click();
  await expect(page.getByText('Backup imported')).toBeVisible();
  await button(page, 'OK').click();
  await expect(page.locator('.task-title')).toHaveText('Monthly report');
});

test.describe('phone', () => {
  test.use({ viewport: { width: 360, height: 780 }, hasTouch: true, isMobile: true });
  test('touch controls have room and the dashboard fits', async ({ page, site }) => {
    await page.goto(site.url);
    await expect(page.locator('.task-check')).toBeVisible();
    await expect(button(page, 'Yellow')).toBeVisible();
    expect(await page.locator('.app-title').evaluate((title) => title.scrollWidth <= title.clientWidth)).toBe(true);
    for (const selector of ['.task-check', '.task-grip', '.task-tools button', '.note-color-dot', '.widget-tools .btn-icon']) {
      const box = await page.locator(selector).first().boundingBox();
      expect(box?.width, selector).toBeGreaterThanOrEqual(44);
      expect(box?.height, selector).toBeGreaterThanOrEqual(44);
    }
    await button(page, 'Yellow').tap();
    await expect(button(page, 'Yellow')).toHaveAttribute('aria-pressed', 'true');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  });
});
