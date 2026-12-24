/** Reading, saving and searching notes. */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { writeFileAtomic } from '../atomic.ts';
import { HttpError } from '../errors.ts';
import { findWidget, parseBody } from '../helpers.ts';
import { appendArticle } from '../note-article.ts';
import { findNotes } from '../note-search.ts';
import type { RouteContext } from './context.ts';

const MAX_NOTE_CHARS = 200_000;
const noteBody = z.strictObject({ content: z.string().max(MAX_NOTE_CHARS), version: z.string().max(64).optional() });

const articleBody = z.strictObject({
  title: z.string().trim().min(1).max(2000),
  link: z.union([z.literal(''), z.url({ protocol: /^https?$/ }).max(4096)]).transform((v) => v && new URL(v).href),
  source: z.string().max(200).default(''),
  published: z.iso.datetime().nullable().default(null),
  snippet: z.string().max(1000).default(''),
});

export function registerNoteRoutes({ app, store }: RouteContext): void {
  const notePath = (id: string) => {
    const widget = findWidget(store.data, id);
    if (widget.type !== 'notes') throw new HttpError(400, 'Not a notes widget');
    return join(store.notesDir, `${widget.id}.md`); // id is schema-checked, so no path traversal
  };

  const readNote = (path: string) =>
    readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });

  /** Changes whenever the text does, also when the file is edited by hand. */
  const versionOf = (content: string) => createHash('sha256').update(content).digest('hex').slice(0, 16);

  // One save at a time, so that comparing the version and writing the file cannot interleave.
  let queue: Promise<unknown> = Promise.resolve();

  app.get('/api/notes/search', async (request) => {
    const raw = (request.query as { q?: unknown }).q;
    const query = typeof raw === 'string' ? raw.trim().slice(0, 200) : '';
    if (!query) return { results: [] };
    await store.refresh();
    const notes = store.data.widgets.filter((widget) => widget.type === 'notes');
    const docs = await Promise.all(
      notes.map(async ({ id, title }) => ({ id, title, content: await readNote(join(store.notesDir, `${id}.md`)) })),
    );
    return { results: findNotes(docs, query) };
  });

  app.get<{ Params: { id: string } }>('/api/notes/:id', async (request) => {
    const content = await readNote(notePath(request.params.id));
    return { content, version: versionOf(content) };
  });

  /** With `version` (from an earlier answer), refuses to replace a text that changed since then. */
  app.put<{ Params: { id: string } }>('/api/notes/:id', async (request) => {
    const { content, version } = parseBody(noteBody, request.body);
    const path = notePath(request.params.id);
    const save = queue.then(async () => {
      if (version !== undefined) {
        const current = await readNote(path);
        if (current !== content && versionOf(current) !== version) {
          throw new HttpError(409, 'This note was changed somewhere else in the meantime.');
        }
      }
      await writeFileAtomic(path, content);
    });
    queue = save.catch(() => {});
    await save;
    return { ok: true, version: versionOf(content) };
  });

  /** Adds an article at the end of a note. */
  app.post<{ Params: { id: string } }>('/api/notes/:id/articles', async (request) => {
    const article = parseBody(articleBody, request.body);
    const path = notePath(request.params.id);
    const save = queue.then(async () => {
      const current = await readNote(path);
      const content = appendArticle(current, article);
      if (content === null) return { added: false, content: current, version: versionOf(current) };
      if (content.length > MAX_NOTE_CHARS) throw new HttpError(422, 'This note is full. Choose another one.');
      await writeFileAtomic(path, content);
      return { added: true, content, version: versionOf(content) };
    });
    queue = save.catch(() => {});
    return save;
  });
}
