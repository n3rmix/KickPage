/** Import, export and backup endpoints. */
import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { restoreTransaction } from './restore-transaction.ts';
import { buildBookmarksHtml, parseBookmarks } from './bookmarks.ts';
import type { ExportFolder } from './bookmarks.ts';
import { HttpError } from './errors.ts';
import { buildOpml } from './feed.ts';
import { byOrder, findWidget, nextOrder, parseBody, widgetId } from './helpers.ts';
import type { ReadState, SavedState } from './read-state.ts';
import { BACKUP_LIMITS, MAX_BACKUP_BYTES } from './backup-limits.ts';
import { parseBackup } from './restore.ts';
import type { ConfigStore } from './store.ts';
import { createZip } from './zip.ts';
import type { ZipEntry } from './zip.ts';

const MAX_LINKS = 5000;
const MAX_LINKS_PER_WIDGET = 500; // schema limit
const MAX_WIDGETS = 300; // schema limit

const importSchema = z.strictObject({
  html: z.string().min(1).max(5_000_000),
  category_id: z.string().default(''),
  widget_id: z.string().default(''),
});

const attachment = (name: string) => `attachment; filename="${name}"`;

async function filesIn(dir: string, extension: string): Promise<string[]> {
  const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  return names.filter((n) => n.endsWith(extension) && !n.startsWith('.')).sort();
}

/** Everything that is yours: the three YAML files, notes, tasks and read state. Not the disposable cache. */
async function buildBackup(store: ConfigStore): Promise<Buffer> {
  const entries: ZipEntry[] = [];
  let total = 0;
  const add = async (name: string, path: string, optional = false) => {
    const info = await stat(path).catch((error: NodeJS.ErrnoException) => {
      if (optional && error.code === 'ENOENT') return null;
      throw error;
    });
    if (!info) return;
    total += info.size;
    if (info.size > BACKUP_LIMITS.maxFileBytes || total > BACKUP_LIMITS.maxTotalBytes || entries.length >= BACKUP_LIMITS.maxEntries) {
      throw new HttpError(422, 'Backup exceeds restore limits at ' + name + '. Stop KickPage and copy the data directory instead.');
    }
    entries.push({ name, data: await readFile(path), date: info.mtime });
  };
  for (const file of ['config.yaml', 'categories.yaml', 'widgets.yaml']) await add(file, join(store.dir, file));
  for (const file of await filesIn(store.notesDir, '.md')) await add(`notes/${file}`, join(store.notesDir, file));
  for (const file of await filesIn(join(store.dir, 'tasks'), '.json')) await add(`tasks/${file}`, join(store.dir, 'tasks', file));
  for (const file of ['read.json', 'saved.json']) await add(`state/${file}`, join(store.stateDir, file), true);
  for (const file of await filesIn(store.backgroundDir, '')) await add(`background/${file}`, join(store.backgroundDir, file));
  const zip = createZip(entries);
  const checked = parseBackup(zip);
  const skipped = checked.ignored.find((name) => !name.startsWith('background/'));
  if (skipped) throw new HttpError(422, 'Cannot restore ' + skipped + '. Check the filename before exporting.');
  for (const name of [checked.bundle.settings.background_image, checked.bundle.settings.background_image_light]) {
    if (name && !checked.backgrounds.some((image) => image.name === name)) {
      throw new HttpError(422, 'Missing or invalid background: ' + name);
    }
  }
  return zip;
}

const KEEP_SAFETY_COPIES = 5;

/** Saves what is there now, so a restore can be undone. Returns the file name. */
async function saveSafetyCopy(store: ConfigStore): Promise<string> {
  const dir = join(store.dir, 'backups');
  await mkdir(dir, { recursive: true });
  const data = await buildBackup(store);
  const name = `before-restore-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}.zip`;
  const path = join(dir, name);
  const handle = await open(path, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    await rm(path, { force: true });
    throw error;
  }
  return name;
}

async function pruneCopies(dir: string, current: string): Promise<void> {
  const old = (await filesIn(dir, '.zip')).filter((n) => n !== current && n.startsWith('before-restore-')).reverse();
  for (const file of old.slice(KEEP_SAFETY_COPIES - 1)) await rm(join(dir, file), { force: true });
}

export function registerDataRoutes(app: FastifyInstance, store: ConfigStore, state: () => object, readState: ReadState, savedState: SavedState): void {
  app.post('/api/bookmarks/import', async (request) => {
    const body = parseBody(importSchema, request.body);
    await store.refresh();
    const parsed = parseBookmarks(body.html);
    const total = parsed.folders.reduce((sum, f) => sum + f.links.length, 0);
    if (!total) throw new HttpError(400, 'No bookmarks found. Choose the HTML file your browser exports.');
    if (total > MAX_LINKS) throw new HttpError(400, `That file has ${total} bookmarks; import at most ${MAX_LINKS} at a time.`);

    const summary = { links: 0, widgets: 0, skipped: parsed.skipped, duplicates: parsed.duplicates };
    await store.mutate((draft) => {
      const toLink = (l: { title: string; url: string }) => ({ title: l.title, url: l.url, description: '', icon: '' });

      if (body.widget_id) {
        const widget = findWidget(draft, body.widget_id);
        if (widget.type !== 'bookmarks') throw new HttpError(400, 'Not a bookmarks widget');
        const known = new Set(widget.settings.links.map((l) => l.url));
        const fresh = parsed.folders.flatMap((f) => f.links).filter((l) => !known.has(l.url) && known.add(l.url));
        if (widget.settings.links.length + fresh.length > MAX_LINKS_PER_WIDGET) {
          throw new HttpError(400, `A widget holds at most ${MAX_LINKS_PER_WIDGET} links. Import into a new widget instead.`);
        }
        widget.settings.links.push(...fresh.map(toLink));
        summary.links = fresh.length;
        summary.duplicates += total - fresh.length;
        return;
      }

      const categoryId = body.category_id || byOrder(draft.categories)[0].id;
      const groups = parsed.folders.flatMap((folder) => {
        const name = folder.path.join(' / ') || 'Imported bookmarks';
        const parts = Math.ceil(folder.links.length / MAX_LINKS_PER_WIDGET);
        return Array.from({ length: parts }, (_, i) => ({
          title: (parts > 1 ? `${name} (${i + 1})` : name).slice(0, 120),
          links: folder.links.slice(i * MAX_LINKS_PER_WIDGET, (i + 1) * MAX_LINKS_PER_WIDGET),
        }));
      });
      if (draft.widgets.length + groups.length > MAX_WIDGETS) {
        throw new HttpError(400, `That would create ${groups.length} widgets and exceed the limit of ${MAX_WIDGETS}. Import into one widget instead.`);
      }
      for (const group of groups) {
        draft.widgets.push({
          id: widgetId('bookmarks'),
          type: 'bookmarks',
          title: group.title,
          category_id: categoryId,
          span: 1,
          order: nextOrder(draft.widgets),
          settings: { links: group.links.map(toLink), layout: 'list' },
        });
        summary.links += group.links.length;
        summary.widgets++;
      }
    });
    return { ...state(), summary };
  });

  app.get('/api/export/opml', async (_request, reply) => {
    await store.refresh();
    const groups = byOrder(store.data.widgets).flatMap((w) =>
      w.type === 'rss' && w.settings.feeds.length
        ? [{ title: w.title, feeds: w.settings.feeds.map((f) => ({ name: f.name, url: f.feed_url })) }]
        : [],
    );
    return reply
      .header('content-type', 'text/x-opml; charset=utf-8')
      .header('content-disposition', attachment('kickpage-feeds.opml'))
      .send(buildOpml(groups));
  });

  app.get('/api/export/bookmarks', async (_request, reply) => {
    await store.refresh();
    const tree: ExportFolder[] = byOrder(store.data.categories).map((category) => ({
      name: category.name,
      folders: byOrder(store.data.widgets)
        .filter((w) => w.category_id === category.id && w.type === 'bookmarks' && w.settings.links.length)
        .map((w) => ({
          name: w.title,
          links: w.type === 'bookmarks' ? w.settings.links.map((l) => ({ title: l.title, url: l.url })) : [],
        })),
    }));
    return reply
      .header('content-type', 'text/html; charset=utf-8')
      .header('content-disposition', attachment('kickpage-bookmarks.html'))
      .send(buildBookmarksHtml(tree.filter((c) => c.folders?.length)));
  });

  app.get('/api/backup', async (_request, reply) => {
    await store.refresh();
    const archive = await buildBackup(store);
    return reply
      .header('content-type', 'application/zip')
      .header('content-disposition', attachment(`kickpage-backup-${new Date().toISOString().slice(0, 10)}.zip`))
      .send(archive);
  });

  // The zip is sent as the raw request body (not JSON), so it is limited separately from other requests.
  app.addContentTypeParser('application/zip', { parseAs: 'buffer', bodyLimit: MAX_BACKUP_BYTES }, (_request, body, done) => done(null, body));

  /** Replaces all settings, categories, widgets (feeds and bookmarks), notes, tasks and read markers. */
  app.post('/api/restore', { bodyLimit: MAX_BACKUP_BYTES }, async (request) => {
    if (!Buffer.isBuffer(request.body) || !request.body.length) throw new HttpError(400, 'Send the backup zip as the request body.');
    const backup = parseBackup(request.body); // validates everything first; nothing is written if it fails
    const safetyCopy = await saveSafetyCopy(store);
    await restoreTransaction(store, backup, buildBackup);
    readState.invalidate();
    savedState.invalidate();
    await pruneCopies(join(store.dir, 'backups'), safetyCopy).catch(console.error);
    const { widgets, categories } = backup.bundle;
    return {
      ...state(),
      summary: {
        categories: categories.length,
        widgets: widgets.length,
        feeds: widgets.reduce((n, w) => n + (w.type === 'rss' ? w.settings.feeds.length : 0), 0),
        links: widgets.reduce((n, w) => n + (w.type === 'bookmarks' ? w.settings.links.length : 0), 0),
        notes: backup.notes.size,
        tasks: [...backup.tasks.values()].reduce((n, list) => n + list.length, 0),
        ignored: backup.ignored,
        safety_copy: `backups/${safetyCopy}`,
      },
    };
  });
}
