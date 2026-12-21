/** Import, export and backup endpoints. */
import type { FastifyInstance } from 'fastify';
import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { buildBookmarksHtml, parseBookmarks } from './bookmarks.ts';
import type { ExportFolder } from './bookmarks.ts';
import { HttpError } from './errors.ts';
import { buildOpml } from './feed.ts';
import { byOrder, findWidget, nextOrder, parseBody, widgetId } from './helpers.ts';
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

async function readIfExists(path: string): Promise<Buffer | null> {
  return readFile(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

async function filesIn(dir: string, extension: string): Promise<string[]> {
  const names = await readdir(dir).catch(() => [] as string[]);
  return names.filter((n) => n.endsWith(extension) && !n.startsWith('.')).sort();
}

export function registerDataRoutes(app: FastifyInstance, store: ConfigStore, state: () => object): void {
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
          settings: { links: group.links.map(toLink) },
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

  /** Everything that is yours: the three YAML files, notes and read state. Not the disposable cache. */
  app.get('/api/backup', async (_request, reply) => {
    await store.refresh();
    const entries: ZipEntry[] = [];
    const add = async (name: string, path: string) => {
      const data = await readIfExists(path);
      if (data) entries.push({ name, data, date: (await stat(path)).mtime });
    };
    for (const file of ['config.yaml', 'categories.yaml', 'widgets.yaml']) await add(file, join(store.dir, file));
    for (const file of await filesIn(store.notesDir, '.md')) await add(`notes/${file}`, join(store.notesDir, file));
    for (const file of await filesIn(store.stateDir, '.json')) await add(`state/${file}`, join(store.stateDir, file));
    return reply
      .header('content-type', 'application/zip')
      .header('content-disposition', attachment(`kickpage-backup-${new Date().toISOString().slice(0, 10)}.zip`))
      .send(createZip(entries));
  });
}
