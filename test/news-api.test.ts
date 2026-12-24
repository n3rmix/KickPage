/** The News widget: NewsAPI's answers, the daily limit, and keeping the key secret. */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { buildApp } from '../server/app.ts';
import { toArticles } from '../server/news-api.ts';
import { readZip } from '../server/zip.ts';

const cleanup: (() => unknown)[] = [];
after(async () => {
  for (const task of cleanup.reverse()) await task();
});

const KEY = 'SECRETSECRET00000000000000000001';
const article = (title: string | null, url = `https://example.com/${encodeURIComponent(title ?? 'x')}`) => ({ source: { id: null, name: 'Example' }, author: null, title, description: `<b>About</b> ${title} &amp; more`, url, urlToImage: null, publishedAt: '2026-03-10T09:00:00Z', content: 'x' });

describe('NewsAPI answers', () => {
  it('drops withdrawn, repeated and unsafe articles, and HTML', () => {
    const list = toArticles({ articles: [article('A'), article('[Removed]'), article(null), article('Again', 'https://example.com/A'), article('Bad', 'javascript:alert(1)'), { ...article('B'), source: null, publishedAt: 'soon', description: null }] });
    assert.deepEqual(list, [
      { title: 'A', link: 'https://example.com/A', source: 'Example', published: '2026-03-10T09:00:00.000Z', snippet: 'About A & more' },
      { title: 'B', link: 'https://example.com/B', source: '', published: null, snippet: '' },
    ]);
    assert.throws(() => toArticles({ status: 'ok' }));
  });
});

describe('news widget', () => {
  it('checks the key, saves requests, survives the limit and never gives the key away', async () => {
    const asked: URL[] = [];
    let status = 200;
    const server = createServer((req, res) => {
      const url = new URL(req.url!, 'http://x');
      asked.push(url);
      const code = req.headers['x-api-key'] !== KEY ? 401 : status;
      res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(code === 200 ? { status: 'ok', totalResults: 2, articles: [article('One'), article(`Two ${url.searchParams.get('q') ?? ''}`)] } : { status: 'error', code: 'x', message: `key ${KEY}` }));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    cleanup.push(() => (server.closeAllConnections(), server.close()));
    const dir = await mkdtemp(join(tmpdir(), 'kickpage-news-'));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const start = () => buildApp({ configDir: dir, scheduler: false, newsSource: { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, isAllowed: () => true } });
    let app = await start();
    cleanup.push(() => app.close());
    const seen: string[] = [];
    const call = async (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: object) => {
      const response = await app.inject({ method, url, payload, headers: { 'x-kickpage': '1' } });
      seen.push(response.body);
      return { status: response.statusCode, body: response.json() };
    };
    const add = async (settings: object) => (await call('POST', '/api/widgets', { type: 'news', title: 'News', category_id: 'home', settings })).body.created as string;
    const keyFile = join(dir, 'state/newsapi.json');

    const id = await add({});
    assert.equal((await call('GET', `/api/widgets/${id}/news`)).body.needs_key, true);
    assert.equal(asked.length, 0, 'nothing is asked without a key');
    assert.equal((await call('PUT', '/api/news/key', { key: 'short' })).status, 400);
    const wrong = await call('PUT', '/api/news/key', { key: 'x'.repeat(32) });
    assert.deepEqual([wrong.status, wrong.body.error], [422, 'NewsAPI does not accept this key']);
    await assert.rejects(readFile(keyFile), { code: 'ENOENT' });
    assert.equal((await call('PUT', '/api/news/key', { key: KEY })).status, 200);
    if (process.platform !== 'win32') assert.equal((await stat(keyFile)).mode & 0o777, 0o600);

    asked.length = 0;
    const twin = await add({ max_articles: 1 });
    const [first, second] = await Promise.all([call('GET', `/api/widgets/${id}/news`), call('GET', `/api/widgets/${twin}/news`)]);
    assert.deepEqual([first.body.articles.length, second.body.articles.length, first.body.needs_key], [2, 1, false]);
    await call('GET', `/api/widgets/${id}/news?force=1`);
    assert.equal(asked.length, 1, 'the same question is asked once');
    assert.equal(asked[0].pathname + asked[0].search, '/v2/top-headlines?country=us&category=general&pageSize=50');

    assert.equal((await call('PATCH', `/api/widgets/${id}`, { settings: { mode: 'search', query: ' ' } })).status, 400);
    await call('PATCH', `/api/widgets/${id}`, { settings: { mode: 'search', query: 'a & b', language: 'de' } });
    await call('GET', `/api/widgets/${id}/news`);
    assert.deepEqual([asked[1].pathname, asked[1].searchParams.get('q'), asked[1].searchParams.get('language')], ['/v2/everything', 'a & b', 'de']);

    // A restart costs no request; a used-up limit keeps the articles and stops all widgets from asking.
    await app.close();
    app = await start();
    assert.equal((await call('GET', `/api/widgets/${id}/news`)).body.articles.length, 2);
    assert.equal(asked.length, 2);
    status = 429;
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 2 * 3_600_000;
      const limited = (await call('GET', `/api/widgets/${id}/news`)).body;
      assert.match(limited.problem, /limit .* used up/);
      assert.equal(limited.articles.length, 2);
      await call('GET', `/api/widgets/${twin}/news?force=1`);
      assert.equal(asked.length, 3);
      status = 401;
      Date.now = () => realNow() + 4 * 3_600_000;
      const refused = (await call('GET', `/api/widgets/${id}/news`)).body;
      assert.deepEqual([refused.needs_key, refused.articles.length], [true, 2]);
    } finally {
      Date.now = realNow;
    }

    const zip = readZip((await app.inject('/api/backup')).rawPayload, { maxEntries: 100, maxFileBytes: 1e7, maxTotalBytes: 1e8 });
    for (const place of [await readFile(join(dir, 'widgets.yaml'), 'utf8'), await readFile(join(dir, 'cache/newsapi/articles.json'), 'utf8'), zip.map((e) => e.data.toString()).join(), ...seen]) assert.doesNotMatch(place, /SECRET/);
    await call('DELETE', `/api/widgets/${id}`);
    assert.match(await readFile(keyFile, 'utf8'), /SECRET/, 'another news widget still needs it');
    await call('DELETE', `/api/widgets/${twin}`);
    await assert.rejects(readFile(keyFile), { code: 'ENOENT' });
  });
});
