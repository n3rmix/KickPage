/** One test per bug that was fixed, so it cannot come back unnoticed. */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import type { IncomingHttpHeaders, RequestListener, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { buildApp } from '../server/app.ts';
import type { AppOptions } from '../server/app.ts';
import { hashPassword } from '../server/auth.ts';
import { FeedService } from '../server/feeds.ts';
import type { Rule } from '../server/schema.ts';
import { RuleCache } from '../server/watch.ts';

const cleanup: (() => unknown)[] = [];
after(async () => {
  for (const task of cleanup.reverse()) await task();
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'kickpage-regression-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function open(options: Partial<AppOptions> = {}) {
  const dir = await tempDir();
  const app = await buildApp({ configDir: dir, scheduler: false, ...options });
  cleanup.push(() => app.close());
  const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, payload?: object | Buffer, headers: Record<string, string> = {}) =>
    app.inject({ method, url, payload, headers: { 'x-kickpage': '1', ...headers } });
  const add = async (type: string, settings: object = {}) =>
    (await call('POST', '/api/widgets', { type, title: type, category_id: 'home', settings })).json().created as string;
  return { app, dir, call, add };
}

async function serve(listener: RequestListener): Promise<string> {
  const server: Server = createServer(listener);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  cleanup.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('login', () => {
  it('cannot be skipped with another spelling of the URL', async () => {
    const { app } = await open({ auth: { password: 'pw' } });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app.server.address() as AddressInfo;
    // Real sockets, because the raw request target matters here.
    const send = (path: string, method = 'GET') =>
      new Promise<{ status: number; headers: IncomingHttpHeaders }>((resolve, reject) => {
        const request = httpRequest({ host: '127.0.0.1', port, path, method, headers: { 'x-kickpage': '1', connection: 'close' } }, (response) => {
          response.resume();
          resolve({ status: response.statusCode!, headers: response.headers });
        });
        request.on('error', reject);
        request.end();
      });
    for (const path of ['/api/state', '/%61pi/state', '/ap%69/state', '/api/%73tate', 'http://x/api/state', '/%61pi/backup', '/%61pi/state?x=/api/health', '/%61pi/background']) {
      assert.equal((await send(path)).status, 401, path);
      assert.equal((await send(path, 'HEAD')).status, 401, `HEAD ${path}`);
    }
    assert.equal((await send('/%61pi/reload', 'POST')).status, 401);
    for (const path of ['//api/state', '/api/state/', '/API/state', '/api//state']) assert.notEqual((await send(path)).status, 200, path);
    assert.equal((await send('/api/health?x=1')).status, 200);
    assert.equal((await send('/%61pi/health')).headers['cache-control'], 'no-store');
  });

  it('counts guesses that arrive at the same time', async () => {
    const { call } = await open({ auth: { passwordHash: await hashPassword('right-password') } });
    const codes = (await Promise.all(Array.from({ length: 20 }, () => call('POST', '/api/login', { password: 'wrong' })))).map((r) => r.statusCode);
    assert.equal(codes.filter((code) => code === 401).length, 5);
    assert.equal(codes.filter((code) => code === 429).length, 15);
  });

  it('forgets earlier mistakes after the right password', async () => {
    const { call } = await open({ auth: { password: 'pw' } });
    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < 4; i++) assert.equal((await call('POST', '/api/login', { password: 'no' })).statusCode, 401);
      assert.equal((await call('POST', '/api/login', { password: 'pw' })).statusCode, 200);
    }
  });
});

describe('notes', () => {
  it('refuses to replace a text that changed since it was read', async () => {
    const { call, add, dir } = await open();
    const url = `/api/notes/${await add('notes')}`;
    const { version } = (await call('GET', url)).json();
    const first = await call('PUT', url, { content: 'one', version });
    assert.equal(first.statusCode, 200);
    assert.equal((await call('GET', url)).json().version, first.json().version);

    const stale = await call('PUT', url, { content: 'two', version });
    assert.equal(stale.statusCode, 409);
    assert.match(stale.json().error, /changed somewhere else/);
    assert.equal((await call('GET', url)).json().content, 'one');

    assert.equal((await call('PUT', url, { content: 'one', version })).statusCode, 200, 'the same text is no conflict');
    await writeFile(join(dir, 'notes', `${url.split('/').pop()}.md`), 'by hand');
    assert.equal((await call('PUT', url, { content: 'three', version: first.json().version })).statusCode, 409, 'sees edits of the file');
    assert.equal((await call('PUT', url, { content: 'three' })).statusCode, 200, 'without a version it always saves');
  });

  it('lets only one of two saves from the same version win', async () => {
    const { call, add } = await open();
    const url = `/api/notes/${await add('notes')}`;
    const { version } = (await call('GET', url)).json();
    const codes = (await Promise.all(['a', 'b'].map((content) => call('PUT', url, { content, version })))).map((r) => r.statusCode);
    assert.deepEqual(codes.sort(), [200, 409]);
  });
});

describe('live checks', () => {
  it('runs edited status checks at once instead of answering from the cache', async () => {
    const base = await serve((_req, res) => res.end('ok'));
    const { call, add } = await open({ statusAllow: ['127.0.0.0/8'] });
    const id = await add('status');
    assert.equal((await call('GET', `/api/widgets/${id}/status`)).json().checks.length, 0);
    await call('PATCH', `/api/widgets/${id}`, { settings: { checks: [{ name: 'a', type: 'http', url: base }] } });
    const { checks } = (await call('GET', `/api/widgets/${id}/status`)).json();
    assert.deepEqual(checks.map((c: { ok: boolean }) => c.ok), [true]);
  });

  it('does not call a private bookmark dead', async () => {
    const { call, add } = await open();
    const widget_id = await add('bookmarks', { links: [{ title: 'Router', url: 'http://192.168.1.1/' }] });
    const [result] = (await call('POST', '/api/bookmarks/check', { widget_id })).json().results;
    assert.equal(result.blocked, true);
  });

  it('refreshes OpenRouter credits on every turn of the timer', async () => {
    let hits = 0;
    const openrouterBase = await serve((req, res) => {
      if (req.url === '/key') hits++;
      setTimeout(() => res.end('{"data":{"usage":1}}'), 30); // the delay used to make every second turn hit the cache
    });
    const { add } = await open({ scheduler: true, openRouterKey: 'k', openrouterBase, openrouterRefreshMs: 100 });
    await add('openrouter');
    await add('openrouter'); // both widgets share one answer
    const from = hits;
    await new Promise((done) => setTimeout(done, 1050));
    assert.ok(hits - from >= 8 && hits - from <= 11, `${hits - from} refreshes in 10 turns`);
  });
});

describe('settings', () => {
  it('refuses a save that is based on an old revision', async () => {
    const { call } = await open();
    const { revision } = (await call('GET', '/api/state')).json();
    assert.equal((await call('PATCH', '/api/settings', { title: 'A' }, { 'x-revision': revision })).statusCode, 200);
    assert.equal((await call('PATCH', '/api/settings', { title: 'B' }, { 'x-revision': revision })).statusCode, 409);
    assert.equal((await call('GET', '/api/state')).json().settings.title, 'A');
  });
});

describe('caching', () => {
  it('serves compressed assets that browsers may keep, but not the page itself', async () => {
    const staticDir = await tempDir();
    await mkdir(join(staticDir, 'assets'));
    await writeFile(join(staticDir, 'index.html'), '<html></html>');
    await writeFile(join(staticDir, 'assets', 'a-1.js'), 'plain');
    await writeFile(join(staticDir, 'assets', 'a-1.js.br'), 'brotli');
    await writeFile(join(staticDir, 'assets', 'a-1.js.gz'), 'gzip');
    const { call } = await open({ staticDir });
    for (const [accept, encoding, body] of [['gzip, br', 'br', 'brotli'], ['gzip', 'gzip', 'gzip'], ['identity', undefined, 'plain']] as const) {
      const response = await call('GET', '/assets/a-1.js', undefined, { 'accept-encoding': accept });
      assert.equal(response.headers['content-encoding'], encoding);
      assert.equal(response.body, body);
      assert.match(String(response.headers['content-type']), /javascript/);
      assert.match(String(response.headers['cache-control']), /max-age=31536000, immutable/);
      assert.match(String(response.headers.vary), /accept-encoding/i);
    }
    assert.equal((await call('GET', '/')).headers['cache-control'], 'private, no-cache');
  });

  it('lets browsers keep the background image under its versioned URL only', async () => {
    const { call } = await open();
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20)]);
    const name = (await call('POST', '/api/background', png, { 'content-type': 'image/png' })).json().settings.background_image;
    assert.match(String((await call('GET', `/api/background?v=${name}`)).headers['cache-control']), /private.*immutable/);
    assert.equal((await call('GET', '/api/background')).headers['cache-control'], 'no-store');
    assert.equal((await call('GET', '/api/background?v=other')).headers['cache-control'], 'no-store');
  });

  it('still sends the ETag after a failed feed fetch', async () => {
    const seen: (string | undefined)[] = [];
    const url = await serve((req, res) => {
      seen.push(req.headers['if-none-match']);
      if (seen.length === 2) return void res.writeHead(500).end();
      if (req.headers['if-none-match']) return void res.writeHead(304).end();
      res.setHeader('etag', '"a"');
      res.end('<rss><channel><title>t</title><item><title>x</title></item></channel></rss>');
    });
    const feeds = new FeedService(await tempDir(), () => ({ timeoutMs: 2000, allowPrivate: true }));
    await feeds.refresh(url);
    assert.match((await feeds.refresh(url)).error ?? '', /500/);
    const entry = await feeds.refresh(url);
    assert.deepEqual(seen, [undefined, '"a"', '"a"']);
    assert.deepEqual([entry.error, entry.items.length], [null, 1]);
  });

  it('matches rules again only when the feed or the rules changed', () => {
    const cache = new RuleCache();
    const feed = (title: string) => ({ items: [{ id: title, title, link: '', published: null, snippet: '' }] });
    const rule = (match: string): Rule => ({ match, regex: true, action: 'hide', label: '' });
    const one = feed('cat');
    const first = cache.apply('w', [one], [rule('c.t')]);
    assert.deepEqual(first.hidden, [true]);
    assert.equal(cache.apply('w', [one], [rule('c.t')]), first);
    assert.deepEqual(cache.apply('w', [one], [rule('dog')]).hidden, [false]);
    assert.deepEqual(cache.apply('w', [feed('dog')], [rule('dog')]).hidden, [true]);
    cache.prune([]);
    const slow = feed('a'.repeat(45) + '!');
    assert.equal(cache.apply('w', [slow], [rule('(a+)+$')]).broken.length, 1);
    assert.deepEqual(cache.apply('w', [one], [rule('c.t')]).hidden, [true], 'a rule that timed out does not break later ones');
  });
});
