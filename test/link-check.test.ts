import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../server/app.ts';
import { checkLinks } from '../server/link-check.ts';

describe('link check', () => {
  let base = '';
  const server = createServer((req, res) => {
    if (req.url === '/missing') return void res.writeHead(404).end('no');
    if (req.url === '/no-head') return void res.writeHead(req.method === 'HEAD' ? 405 : 200).end('ok');
    if (req.url === '/redirect') return void res.writeHead(302, { location: '/ok' }).end();
    res.writeHead(200).end('ok');
  });
  before(async () => {
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => {
    server.closeAllConnections();
    server.close();
  });

  it('reports live, missing and moved targets, and tries GET when HEAD is refused', async () => {
    const results = await checkLinks(
      [`${base}/ok`, `${base}/missing`, `${base}/no-head`, `${base}/redirect`, `${base}/ok`, 'mailto:a@b.example'],
      { timeoutMs: 2000, allowPrivate: true },
    );
    assert.deepEqual(
      results.map((r) => [new URL(r.url).pathname, r.ok, r.status]),
      [['/ok', true, 200], ['/missing', false, 404], ['/no-head', true, 200], ['/redirect', true, 200]],
      'duplicates and non-http links are dropped',
    );
  });

  it('blocks private targets unless private access is allowed', async () => {
    const [blocked] = await checkLinks([`${base}/ok`], { timeoutMs: 2000 });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, null);
    assert.match(blocked.detail, /Blocked/);
  });

  it('checks the links of a bookmarks widget through the API', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kickpage-links-'));
    const app = await buildApp({ configDir: dir, scheduler: false, allowPrivate: true });
    const call = (method: 'GET' | 'POST', url: string, payload?: object) =>
      app.inject({ method, url, payload, headers: { 'x-kickpage': '1' } });

    const created = (
      await call('POST', '/api/widgets', {
        type: 'bookmarks',
        title: 'Links',
        category_id: 'home',
        settings: { links: [{ title: 'Good', url: `${base}/ok` }, { title: 'Bad', url: `${base}/missing` }, { title: 'Mail', url: 'mailto:a@b.example' }] },
      })
    ).json();
    const response = await call('POST', '/api/bookmarks/check', { widget_id: created.created });
    assert.equal(response.statusCode, 200);
    const { results } = response.json();
    assert.deepEqual(results.map((r: { url: string; ok: boolean }) => [new URL(r.url).pathname, r.ok]), [['/ok', true], ['/missing', false]]);

    const notes = (await call('POST', '/api/widgets', { type: 'notes', title: 'N', category_id: 'home' })).json().created;
    assert.equal((await call('POST', '/api/bookmarks/check', { widget_id: notes })).statusCode, 400);
    assert.equal((await call('POST', '/api/bookmarks/check', { widget_id: 'missing' })).statusCode, 404);

    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
});
