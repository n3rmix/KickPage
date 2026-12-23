import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../server/app.ts';

// Small files with the right first bytes. The server checks the image type, not the full picture.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nWQAAAAASUVORK5CYII=', 'base64');
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x10, 0, 0, 0]), Buffer.from('WEBP'), Buffer.from('VP8 ')]);
const GIF = Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1');

describe('background image API', () => {
  let app: FastifyInstance;
  let dir = '';

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kickpage-background-'));
    app = await buildApp({ configDir: dir, scheduler: false });
  });

  after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });

  const upload = (data: Buffer, type: string, headers: Record<string, string> = {}) =>
    app.inject({ method: 'POST', url: '/api/background', payload: data, headers: { 'x-kickpage': '1', 'content-type': type, ...headers } });
  const state = async () => (await app.inject({ method: 'GET', url: '/api/state' })).json();
  const files = () => readdir(join(dir, 'background'));

  it('starts without a background image', async () => {
    assert.equal((await state()).settings.background_image, '');
    assert.equal((await state()).settings.background_dim, 72);
    assert.equal((await app.inject({ method: 'GET', url: '/api/background' })).statusCode, 404);
  });

  it('sets the dark layer strength from 0 to 100', async () => {
    const patch = (value: number) =>
      app.inject({ method: 'PATCH', url: '/api/settings', payload: { background_dim: value }, headers: { 'x-kickpage': '1' } });
    const clear = await patch(0);
    assert.equal(clear.statusCode, 200);
    assert.equal(clear.json().settings.background_dim, 0);
    const solid = await patch(100);
    assert.equal(solid.json().settings.background_dim, 100);
    for (const bad of [-1, 101, 12.5]) assert.equal((await patch(bad)).statusCode, 400);
    assert.equal((await patch(72)).json().settings.background_dim, 72);
  });

  it('accepts an uploaded PNG and serves it back', async () => {
    const response = await upload(PNG, 'image/png');
    assert.equal(response.statusCode, 200);
    const name = response.json().settings.background_image;
    assert.match(name, /^background-[a-f0-9]{12}\.png$/);
    assert.deepEqual(await files(), [name]);

    const image = await app.inject({ method: 'GET', url: '/api/background' });
    assert.equal(image.statusCode, 200);
    assert.equal(image.headers['content-type'], 'image/png');
    assert.deepEqual(image.rawPayload, PNG);
    assert.equal(image.headers['cache-control'], 'no-store');
  });

  it('replaces the old file when a new image is uploaded', async () => {
    const oldName = (await state()).settings.background_image;
    const response = await upload(JPG, 'image/jpeg');
    assert.equal(response.statusCode, 200);
    const name = response.json().settings.background_image;
    assert.match(name, /^background-[a-f0-9]{12}\.jpg$/);
    assert.notEqual(name, oldName);
    assert.deepEqual(await files(), [name]);

    const image = await app.inject({ method: 'GET', url: '/api/background' });
    assert.equal(image.headers['content-type'], 'image/jpeg');
    assert.deepEqual(image.rawPayload, JPG);

    // WebP and GIF are accepted too.
    assert.equal((await upload(WEBP, 'image/webp')).statusCode, 200);
    assert.match((await state()).settings.background_image, /\.webp$/);
    assert.equal((await upload(GIF, 'image/gif')).statusCode, 200);
    assert.match((await state()).settings.background_image, /\.gif$/);
    assert.equal((await files()).length, 1);
  });

  it('refuses files that are not PNG, JPG, WebP or GIF images', async () => {
    const before = (await state()).settings.background_image;
    const text = await upload(Buffer.from('not an image'), 'image/png');
    assert.equal(text.statusCode, 400);
    assert.match(text.json().error, /not a PNG, JPG, WebP or GIF/);

    const svg = await upload(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), 'image/svg+xml');
    assert.equal(svg.statusCode, 400);
    assert.match(svg.json().error, /not a PNG, JPG, WebP or GIF/);

    assert.equal((await state()).settings.background_image, before, 'a refused file keeps the old image');
    assert.equal((await files()).length, 1);
  });

  it('removes the background image', async () => {
    const removed = await app.inject({ method: 'DELETE', url: '/api/background', headers: { 'x-kickpage': '1' } });
    assert.equal(removed.statusCode, 200);
    assert.equal(removed.json().settings.background_image, '');
    assert.deepEqual(await files(), []);
    assert.equal((await app.inject({ method: 'GET', url: '/api/background' })).statusCode, 404);
  });

  it('includes the image in a backup and restores it', async () => {
    const name = (await upload(PNG, 'image/png')).json().settings.background_image;
    const backup = await app.inject({ method: 'GET', url: '/api/backup' });
    assert.equal(backup.statusCode, 200);

    await app.inject({ method: 'DELETE', url: '/api/background', headers: { 'x-kickpage': '1' } });
    assert.equal((await state()).settings.background_image, '');

    const restored = await app.inject({
      method: 'POST',
      url: '/api/restore',
      payload: backup.rawPayload,
      headers: { 'x-kickpage': '1', 'content-type': 'application/zip' },
    });
    assert.equal(restored.statusCode, 200);
    assert.equal(restored.json().settings.background_image, name);
    assert.deepEqual(await files(), [name]);
    const image = await app.inject({ method: 'GET', url: '/api/background' });
    assert.equal(image.statusCode, 200);
    assert.deepEqual(image.rawPayload, PNG);
  });

  it('clears a missing background image when restoring a backup without the file', async () => {
    await upload(PNG, 'image/png');
    const backup = await app.inject({ method: 'GET', url: '/api/backup' });
    // Restore a backup that has a background setting but no background folder entry.
    const { readZip, createZip } = await import('../server/zip.ts');
    const entries = readZip(backup.rawPayload, { maxEntries: 2000, maxFileBytes: 5 * 1024 * 1024, maxTotalBytes: 40 * 1024 * 1024 }).filter(
      (entry) => !entry.name.startsWith('background/'),
    );
    const withoutImage = createZip(entries);
    const restored = await app.inject({
      method: 'POST',
      url: '/api/restore',
      payload: withoutImage,
      headers: { 'x-kickpage': '1', 'content-type': 'application/zip' },
    });
    assert.equal(restored.statusCode, 200);
    assert.equal(restored.json().settings.background_image, '');
    assert.deepEqual(await files(), []);
  });
});
