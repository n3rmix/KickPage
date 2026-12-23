import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../server/app.ts';
import { validateBundle } from '../server/schema.ts';

describe('openrouter widget config', () => {
  const bundle = (settings: unknown) =>
    validateBundle({
      settings: {},
      categories: { categories: [{ id: 'home', name: 'Home' }] },
      widgets: { widgets: [{ id: 'o', type: 'openrouter', title: 'Credits', category_id: 'home', settings }] },
    });

  it('has no settings of its own', () => {
    assert.deepEqual(bundle({}).widgets[0].settings, {});
  });

  it('ignores an old interval_minutes value', () => {
    assert.deepEqual(bundle({ interval_minutes: 10 }).widgets[0].settings, {});
  });

  it('rejects other settings, like an API key', () => {
    assert.throws(() => bundle({ api_key: 'sk-or-test' }), /api_key/);
    assert.throws(() => bundle({ unknown: 1 }), /unknown/);
  });
});

describe('openrouter credits API', () => {
  const dirs: string[] = [];
  let base = '';
  let keyHits = 0;
  let creditsHits = 0;

  // A small stand-in for the OpenRouter API. The key decides the answer.
  const upstream = createServer((req, res) => {
    const key = (req.headers.authorization ?? '').replace(/^Bearer /, '');
    const json = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (req.url === '/api/v1/key') {
      keyHits += 1;
      if (key === 'sk-or-account' || key === 'sk-or-limited') {
        return json(200, {
          data: {
            label: 'sk-or-v1-...abcd',
            usage: 5.25,
            usage_daily: 0.42,
            usage_weekly: 1.5,
            usage_monthly: 4.2,
            limit: key === 'sk-or-limited' ? 20 : null,
            limit_remaining: key === 'sk-or-limited' ? 14.75 : null,
          },
        });
      }
      return json(401, { error: { message: 'No auth credentials found', code: 401 } });
    }
    if (req.url === '/api/v1/credits') {
      creditsHits += 1;
      if (key === 'sk-or-account') return json(200, { data: { total_credits: 100.5, total_usage: 25.75 } });
      return json(403, { error: 'forbidden' });
    }
    return json(404, { error: 'not found' });
  });

  before(async () => {
    await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
    base = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/api/v1`;
  });

  after(async () => {
    upstream.closeAllConnections();
    await new Promise<void>((done) => upstream.close(() => done()));
    await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  /** Starts the app with an OPENROUTER_API_KEY value (or none) and a fresh data folder. */
  const open = async (apiKey?: string, extra: { scheduler?: boolean; refreshMs?: number } = {}) => {
    const dir = await mkdtemp(join(tmpdir(), 'kickpage-openrouter-'));
    dirs.push(dir);
    const app = await buildApp({
      configDir: dir,
      scheduler: extra.scheduler ?? false,
      ...(extra.refreshMs === undefined ? {} : { openrouterRefreshMs: extra.refreshMs }),
      openrouterBase: base,
      ...(apiKey === undefined ? {} : { openRouterKey: apiKey }),
    });
    const call = async (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object, revision?: string) =>
      app.inject({
        method,
        url,
        payload,
        headers: { 'x-kickpage': '1', ...(revision ? { 'x-revision': revision } : {}) },
      });
    const add = async (settings: object = {}) =>
      (await call('POST', '/api/widgets', { type: 'openrouter', title: 'Credits', category_id: 'home', settings })).json().created as string;
    return { app, dir, call, add };
  };

  it('reads account credits and key usage with the key from the environment', async () => {
    // Spaces around the value in .env are ignored.
    const { app, dir, call, add } = await open('  sk-or-account  ');
    const id = await add();
    const keyBefore = keyHits;
    const creditsBefore = creditsHits;
    const report = (await call('GET', `/api/widgets/${id}/credits`)).json();
    assert.deepEqual(report.account, { total_credits: 100.5, total_usage: 25.75 });
    assert.equal(report.key.usage, 5.25);
    assert.equal(report.key.usage_daily, 0.42);
    assert.equal(report.key.usage_weekly, 1.5);
    assert.equal(report.key.usage_monthly, 4.2);
    assert.equal(report.key.limit, null);
    assert.equal(report.interval_minutes, undefined);
    assert.ok(report.checked_at);
    assert.equal(keyHits - keyBefore, 1);
    assert.equal(creditsHits - creditsBefore, 1);

    // A second request within 60 seconds uses the cached answer.
    const again = (await call('GET', `/api/widgets/${id}/credits`)).json();
    assert.equal(again.checked_at, report.checked_at);
    assert.equal(keyHits - keyBefore, 1);
    assert.equal(creditsHits - creditsBefore, 1);

    // Force also waits 5 seconds before it asks the API again.
    const forced = (await call('GET', `/api/widgets/${id}/credits?force=1`)).json();
    assert.equal(forced.checked_at, report.checked_at);
    assert.equal(keyHits - keyBefore, 1);

    const state = (await call('GET', '/api/state')).json();
    assert.ok(!JSON.stringify(state).includes('sk-or-account'), 'the key is not sent to the browser');
    assert.ok(!(await readFile(join(dir, 'widgets.yaml'), 'utf8')).includes('sk-or-account'), 'the key is not in widgets.yaml');
    await app.close();
  });

  it('refreshes credits on the server without a browser request', async () => {
    const { app, add } = await open('sk-or-account', { scheduler: true, refreshMs: 40 });
    const keyBefore = keyHits;
    const creditsBefore = creditsHits;
    await add();
    const deadline = Date.now() + 2000;
    while ((keyHits - keyBefore < 2 || creditsHits - creditsBefore < 2) && Date.now() < deadline) {
      await new Promise((done) => setTimeout(done, 20));
    }
    assert.ok(keyHits - keyBefore >= 2, 'the server calls /key again on its timer');
    assert.ok(creditsHits - creditsBefore >= 2, 'the server calls /credits again on its timer');
    await app.close();
  });

  it('still shows key usage and limit when the key cannot read account credits', async () => {
    const { app, call, add } = await open('sk-or-limited');
    const id = await add();
    const report = (await call('GET', `/api/widgets/${id}/credits`)).json();
    assert.equal(report.account, null);
    assert.equal(report.key.usage, 5.25);
    assert.equal(report.key.limit, 20);
    assert.equal(report.key.limit_remaining, 14.75);
    await app.close();
  });

  it('tells the user when OPENROUTER_API_KEY is not set', async () => {
    const { app, call, add } = await open();
    const id = await add();
    const missing = await call('GET', `/api/widgets/${id}/credits`);
    assert.equal(missing.statusCode, 400);
    assert.match(missing.json().error, /OPENROUTER_API_KEY is not set.*\.env/);
    await app.close();
  });

  it('reports a rejected or malformed key', async () => {
    const bad = await open('sk-or-bad');
    const rejected = await bad.call('GET', `/api/widgets/${await bad.add()}/credits`);
    assert.equal(rejected.statusCode, 422);
    assert.match(rejected.json().error, /rejected the API key \(HTTP 401\).*OPENROUTER_API_KEY/);
    await bad.app.close();

    const malformed = await open('sk-or bad key');
    const wrong = await malformed.call('GET', `/api/widgets/${await malformed.add()}/credits`);
    assert.equal(wrong.statusCode, 422);
    assert.match(wrong.json().error, /characters that are not allowed/);
    await malformed.app.close();
  });

  it('rejects other widget types and unknown widgets', async () => {
    const { app, call } = await open('sk-or-account');
    const notes = (await call('POST', '/api/widgets', { type: 'notes', title: 'N', category_id: 'home' })).json().created;
    assert.equal((await call('GET', `/api/widgets/${notes}/credits`)).statusCode, 400);
    assert.equal((await call('GET', '/api/widgets/missing/credits')).statusCode, 404);
    await app.close();
  });
});
