import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../server/app.ts';

describe('API', () => {
  let app: FastifyInstance;
  let dir = '';
  let feedUrl = '';
  let feedStatus = 200;
  const server = createServer((req, res) => {
    if (req.url === '/page') return void res.end('<html></html>');
    res.writeHead(feedStatus).end('<rss version="2.0"><channel><title>Local</title><item><title>Hi</title></item></channel></rss>');
  });

  before(async () => {
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    feedUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/feed.xml`;
    dir = await mkdtemp(join(tmpdir(), 'kickpage-api-'));
    app = await buildApp({ configDir: dir, allowPrivate: true, scheduler: false });
  });
  after(async () => {
    await app.close();
    server.close();
    await rm(dir, { recursive: true, force: true });
  });

  const call = async (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: object, headers = {}) => {
    const response = await app.inject({ method, url, payload, headers: { 'x-kickpage': '1', ...headers } });
    return { status: response.statusCode, body: response.json() };
  };

  it('refuses writes without the CSRF header', async () => {
    const response = await app.inject({ method: 'PATCH', url: '/api/settings', payload: { title: 'x' } });
    assert.equal(response.statusCode, 403);
  });

  it('applies ALLOWED_HOSTS but leaves the health probe reachable', async () => {
    const locked = await buildApp({ configDir: dir, scheduler: false, allowedHosts: ['kickpage.lan'] });
    const get = (url: string, host: string) => locked.inject({ method: 'GET', url, headers: { host } });
    assert.equal((await get('/api/state', 'evil.example')).statusCode, 421);
    assert.equal((await get('/api/state', 'kickpage.lan')).statusCode, 200);
    assert.equal((await get('/api/health', '127.0.0.1:8080')).statusCode, 200);
    await locked.close();
  });

  it('imports feeds, reporting failures, and serves items', async () => {
    const page = feedUrl.replace('feed.xml', 'page');
    const { body } = await call('POST', '/api/feeds/import', { urls: `${feedUrl}\n${page}\nftp://x` });
    assert.deepEqual(body.added.map((f: { name: string }) => f.name), ['Local']);
    assert.equal(body.failed.length, 2);
    assert.match(await readFile(join(dir, 'widgets.yaml'), 'utf8'), /feed_url/);

    const items = await call('GET', `/api/widgets/${body.widget_id}/items`);
    assert.equal(items.body.items[0].title, 'Hi');

    feedStatus = 500;
    const failed = await call('POST', `/api/widgets/${body.widget_id}/refresh`);
    assert.match(failed.body.feeds[0].error, /HTTP 500/);
    assert.equal(failed.body.items.length, 1, 'cached items survive a failed refresh');
    feedStatus = 200;
  });

  it('saves and unsaves an article, keeping its title', async () => {
    const imported = await call('POST', '/api/feeds/import', { urls: feedUrl, name: 'Saved feed' });
    const id = imported.body.widget_id;
    const before = await call('GET', `/api/widgets/${id}/items`);
    const key = before.body.items[0].key;
    assert.equal(before.body.items[0].saved, false);
    assert.deepEqual(before.body.saved_items, []);

    const saved = await call('POST', `/api/widgets/${id}/save`, { keys: [key], saved: true });
    assert.equal(saved.body.items[0].saved, true);
    assert.equal(saved.body.saved_items.length, 1);
    assert.equal(saved.body.saved_items[0].title, 'Hi');
    assert.equal(saved.body.saved_items[0].key, key);

    const removed = await call('POST', `/api/widgets/${id}/save`, { keys: [key], saved: false });
    assert.equal(removed.body.items[0].saved, false);
    assert.equal(removed.body.saved_items.length, 0);
  });

  it('rejects an invalid feed added through widget settings', async () => {
    const { status } = await call('POST', '/api/widgets', {
      type: 'rss',
      title: 'Bad',
      category_id: 'home',
      settings: { feeds: [{ name: 'x', feed_url: feedUrl.replace('feed.xml', 'page') }] },
    });
    assert.equal(status, 422);
  });

  it('manages categories, layout and notes', async () => {
    const work = (await call('POST', '/api/categories', { name: 'Work' })).body.created;
    const a = (await call('POST', '/api/widgets', { type: 'notes', title: 'A', category_id: work })).body.created;
    const b = (await call('POST', '/api/widgets', { type: 'notes', title: 'B', category_id: work })).body.created;

    const laidOut = await call('PUT', '/api/layout', { ids: [b, a] });
    const order = laidOut.body.widgets.map((w: { id: string }) => w.id).filter((id: string) => id === a || id === b);
    assert.deepEqual(order, [b, a]);

    await call('PUT', `/api/notes/${a}`, { content: '# hi' });
    assert.equal(await readFile(join(dir, 'notes', `${a}.md`), 'utf8'), '# hi');

    // Search looks through all notes, ignores case, and needs every word.
    await call('PUT', `/api/notes/${a}`, { content: '# Shopping\nBuy apples and milk' });
    await call('PUT', `/api/notes/${b}`, { content: 'No fruit here' });
    const apples = await call('GET', '/api/notes/search?q=APPLES');
    assert.equal(apples.body.results.length, 1);
    assert.equal(apples.body.results[0].widget_id, a);
    assert.equal(apples.body.results[0].title, 'A');
    assert.match(apples.body.results[0].snippet, /apples/);
    assert.equal((await call('GET', '/api/notes/search?q=apples%20milk')).body.results.length, 1);
    assert.equal((await call('GET', '/api/notes/search?q=apples%20zebra')).body.results.length, 0);
    assert.deepEqual((await call('GET', '/api/notes/search?q=')).body.results, []);
    assert.equal((await call('GET', '/api/notes/search')).body.results.length, 0);

    assert.equal((await call('DELETE', `/api/categories/${work}`)).status, 400);
    const deleted = await call('DELETE', `/api/categories/${work}?move_to=home`);
    assert.ok(deleted.body.widgets.every((w: { category_id: string }) => w.category_id === 'home'));
  });

  it('answers 409 to a stale edit and 400 to invalid values', async () => {
    assert.equal((await call('PATCH', '/api/categories/home', { name: 'H' }, { 'x-revision': 'stale' })).status, 409);
    assert.equal((await call('PATCH', '/api/settings', { theme: 'no-such-theme' })).status, 400);
    assert.equal((await call('GET', '/api/notes/..%2F..%2Fetc')).status, 404);
  });
});
