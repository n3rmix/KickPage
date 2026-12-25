/** Upload, download and removal of the two background images. */
import { HttpError } from '../errors.ts';
import { z } from 'zod';
import { parseBody, revisionOf } from '../helpers.ts';
import { settingsSchema } from '../schema.ts';
import { MAX_BACKGROUND_BYTES, backgroundName, detectImage, mimeOfBackground, readBackground, removeBackground, removeBackgroundFiles, writeBackground } from '../background.ts';
import type { RouteContext } from './context.ts';

export function registerBackgroundRoutes({ app, store, state }: RouteContext): void {
  // Image uploads are sent as the raw request body (not JSON), so they get their own size limit.
  app.addContentTypeParser(/^image\//, { parseAs: 'buffer', bodyLimit: MAX_BACKGROUND_BYTES }, (_request, body, done) => done(null, body));

  // Two slots share the same folder: the main image (dark themes) and an optional image for light themes.
  const backgroundSlots = [
    ['/api/background', 'background_image'],
    ['/api/background/light', 'background_image_light'],
  ] as const;

  // Write content-addressed files first. The single settings rename publishes both
  // slots together; old images stay live until the settings change is committed.
  const image = z.string().max(4 * Math.ceil(MAX_BACKGROUND_BYTES / 3)).nullable().optional();
  const appearance = z.strictObject({
    settings: z.record(z.string(), z.unknown()),
    images: z.strictObject({ background_image: image, background_image_light: image }),
  });
  app.post('/api/settings/appearance', { bodyLimit: 15 * 1024 * 1024 }, async (request) => {
    const { settings, images } = parseBody(appearance, request.body);
    const uploads = new Map<string, Buffer>();
    for (const [, key] of backgroundSlots) {
      delete settings[key];
      const encoded = images[key];
      if (encoded === undefined) continue;
      if (encoded === null) {
        settings[key] = '';
        continue;
      }
      const bytes = Buffer.from(encoded, 'base64');
      const kind = detectImage(bytes);
      if (!kind || bytes.length > MAX_BACKGROUND_BYTES || bytes.toString('base64') !== encoded) {
        throw new HttpError(400, 'Choose a valid PNG, JPG, WebP or GIF under 5 MiB.');
      }
      const name = backgroundName(bytes, kind.ext);
      uploads.set(name, bytes);
      settings[key] = name;
    }
    await store.refresh();
    const before = backgroundSlots.map(([, key]) => store.data.settings[key]);
    try {
      for (const [name, bytes] of uploads) await writeBackground(store, name, bytes);
      await store.mutate((draft) => {
        draft.settings = parseBody(settingsSchema, { ...draft.settings, ...settings });
      }, revisionOf(request));
    } finally {
      // Only collect images involved in this operation. Never report a committed
      // change as failed just because an obsolete file could not be removed.
      const keep = backgroundSlots.map(([, key]) => store.data.settings[key]);
      for (const name of new Set([...before, ...uploads.keys()])) {
        if (name && !keep.includes(name)) await removeBackground(store, name).catch(console.error);
      }
    }
    return state();
  });

  for (const [url, key] of backgroundSlots) {
    const referenced = () => [store.data.settings.background_image, store.data.settings.background_image_light].filter(Boolean);

    app.get<{ Querystring: { v?: string } }>(url, async (request, reply) => {
      await store.refresh();
      const name = store.data.settings[key];
      if (!name) throw new HttpError(404, 'No background image is set');
      const image = await readBackground(store, name);
      if (!image) throw new HttpError(404, 'The background image file is missing. Upload it again in Settings.');
      // The UI puts the file name (a content hash) in ?v=, so that exact URL can be cached for good.
      const caching = request.query.v === name ? 'private, max-age=31536000, immutable' : 'no-store';
      return reply.header('content-type', mimeOfBackground(name)).header('cache-control', caching).send(image);
    });

    app.post(url, { bodyLimit: MAX_BACKGROUND_BYTES }, async (request) => {
      if (!Buffer.isBuffer(request.body) || !request.body.length) {
        throw new HttpError(400, 'Send the image as the request body with an image content type.');
      }
      const kind = detectImage(request.body);
      if (!kind) throw new HttpError(400, 'That file is not a PNG, JPG, WebP or GIF image.');
      const name = backgroundName(request.body, kind.ext);
      await writeBackground(store, name, request.body);
      try {
        await store.mutate((draft) => {
          draft.settings[key] = name;
        });
      } catch (error) {
        await removeBackgroundFiles(store, referenced()).catch(() => {});
        throw error;
      }
      await removeBackgroundFiles(store, referenced());
      return state();
    });

    app.delete(url, async () => {
      await store.mutate((draft) => {
        draft.settings[key] = '';
      });
      await removeBackgroundFiles(store, referenced());
      return state();
    });
  }
}
