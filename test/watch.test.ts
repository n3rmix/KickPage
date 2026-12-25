import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../server/app.ts';
import { matchAll, regexProblem } from '../server/regex.ts';
import { ReadState } from '../server/read-state.ts';
import { validateBundle } from '../server/schema.ts';
import type { Rule } from '../server/schema.ts';
import { applyRules } from '../server/watch.ts';

const rule = (r: Partial<Rule> & { match: string }): Rule => ({ regex: false, action: 'highlight', label: '', ...r });
const item = (title: string, snippet = '') => ({ title, snippet });

describe('regex safety', () => {
  it('accepts normal patterns and rejects broken ones', () => {
    assert.equal(regexProblem('CVE-\\d{4}-\\d+'), null);
    assert.equal(regexProblem('\\b(?:apt|ransomware)\\b'), null);
    assert.match(regexProblem('(unclosed')!, /invalid regular expression/);
  });
  it('rejects catastrophic patterns instead of hanging', () => {
    const started = Date.now();
    for (const bad of ['(a+)+$', '(a|aa)+$', '(.*a){20}']) assert.match(regexProblem(bad)!, /too slow/, bad);
    assert.ok(Date.now() - started < 1500);
  });
  it('stops a runaway pattern at match time and keeps working afterwards', () => {
    const started = Date.now();
    assert.equal(matchAll('(a+)+$', ['a'.repeat(45) + '!'], 80), null);
    assert.ok(Date.now() - started < 1000);
    assert.deepEqual(matchAll('cve-\\d+', ['see CVE-2024-1', 'nothing']), [true, false]);
  });
});

describe('rules', () => {
  const items = [item('New CVE-2024-3400 exploited', 'in the wild'), item('Sponsored: buy now'), item('Ransomware gang hits hospital')];
  it('highlights and hides, case-insensitively, over title and snippet', () => {
    const result = applyRules(items, [
      rule({ match: 'CVE-\\d{4}-\\d+', regex: true, label: 'CVE' }),
      rule({ match: 'ransomware' }),
      rule({ match: 'sponsored', action: 'hide' }),
      rule({ match: 'wild' }),
    ]);
    assert.deepEqual(result.hits, [['CVE', 'wild'], [], ['ransomware']]);
    assert.deepEqual(result.hidden, [false, true, false]);
    assert.deepEqual(result.broken, []);
  });
  it('treats plain matches literally', () => {
    assert.deepEqual(applyRules([item('a.b'), item('axb')], [rule({ match: 'a.b' })]).hits, [['a.b'], []]);
  });
  it('is a no-op without rules', () => assert.deepEqual(applyRules(items, []).hidden, [false, false, false]));
  it('is rejected by the config schema when the pattern is unusable', () => {
    const bundle = (match: string) =>
      validateBundle({
        settings: {},
        categories: { categories: [{ id: 'home', name: 'Home' }] },
        widgets: { widgets: [{ id: 'r', type: 'rss', title: 'R', category_id: 'home', settings: { rules: [{ match, regex: true }] } }] },
      });
    assert.doesNotThrow(() => bundle('cve'));
    assert.throws(() => bundle('(a+)+$'), /too slow/);
    assert.throws(() => bundle('['), /invalid regular expression/);
  });
});

describe('read state', () => {
  it('persists, un-reads, and drops widgets that no longer exist', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kickpage-read-'));
    const state = new ReadState(dir);
    await state.mark('w1', ['aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb'], true, ['w1', 'w2']);
    await state.mark('w2', ['cccccccccccccccc'], true, ['w1', 'w2']);
    assert.deepEqual([...(await new ReadState(dir).readKeys('w1'))].sort(), ['aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb'], 'survives a restart');
    await state.mark('w1', ['aaaaaaaaaaaaaaaa'], false, ['w1']);
    assert.deepEqual([...(await state.readKeys('w1'))], ['bbbbbbbbbbbbbbbb']);
    assert.deepEqual(Object.keys(JSON.parse(await readFile(join(dir, 'read.json'), 'utf8'))), ['w1'], 'w2 was removed');
    await rm(dir, { recursive: true, force: true });
  });
  it('starts empty when the file is damaged', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kickpage-read-'));
    await writeFile(join(dir, 'read.json'), '{ not json');
    assert.equal((await new ReadState(dir).readKeys('w')).size, 0);
    await rm(dir, { recursive: true, force: true });
  });
});

describe('feed API with rules and read tracking', () => {
  let app: FastifyInstance;
  let dir = '';
  let widget = '';
  let feedUrl = '';
  const server = createServer((_req, res) => {
    const entries = [
      ['CVE-2024-1111 in Widget', 1],
      ['Sponsored post', 2],
      ['Quiet day', 3],
      ['Another CVE-2025-2222', 4],
    ]
      .map(([t, n]) => `<item><title>${t}</title><link>https://example.com/${n}</link><guid>g${n}</guid><pubDate>Mon, 0${n} Dec 2026 10:00:00 GMT</pubDate></item>`)
      .join('');
    res.end(`<rss version="2.0"><channel><title>T</title>${entries}</channel></rss>`);
  });
  const call = async (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) => {
    const response = await app.inject({ method, url, payload, headers: { 'x-kickpage': '1' } });
    return { status: response.statusCode, body: response.json() };
  };

  before(async () => {
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    feedUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/feed.xml`;
    dir = await mkdtemp(join(tmpdir(), 'kickpage-watch-'));
    app = await buildApp({ configDir: dir, allowPrivate: true, scheduler: false });
    widget = (await call('POST', '/api/feeds/import', { urls: feedUrl })).body.widget_id;
  });
  after(async () => {
    await app.close();
    server.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('highlights, hides and counts', async () => {
    const patched = await call('PATCH', `/api/widgets/${widget}`, {
      settings: { rules: [{ match: 'CVE-\\d{4}-\\d+', regex: true, label: 'CVE' }, { match: 'sponsored', action: 'hide' }] },
    });
    assert.equal(patched.status, 200);
    const { body } = await call('GET', `/api/widgets/${widget}/items`);
    assert.deepEqual(body.items.map((i: { title: string }) => i.title), ['Another CVE-2025-2222', 'Quiet day', 'CVE-2024-1111 in Widget']);
    assert.deepEqual(body.items.map((i: { matches: string[] }) => i.matches), [['CVE'], [], ['CVE']]);
    assert.equal(body.hidden, 1);
    assert.equal(body.unread, 3);
    const pulse = (await call('GET', '/api/pulse')).body;
    assert.equal(pulse.stories.flat().length, 3);
    assert.deepEqual(pulse.stories[0][0].matches, ['CVE']);
    assert.deepEqual(pulse.stories[0][0].cves, ['CVE-2025-2222']);
    assert.equal(pulse.stories[0][0].link, 'https://example.com/4');
    assert.ok(!JSON.stringify(pulse).includes(feedUrl));
  });

  it('keeps feeds when only rules are patched, and rules when only feeds are', async () => {
    await call('PATCH', `/api/widgets/${widget}`, { settings: { hide_read: false } });
    const state = (await call('GET', '/api/state')).body.widgets.find((w: { id: string }) => w.id === widget);
    assert.equal(state.settings.feeds.length, 1);
    assert.equal(state.settings.rules.length, 2);
  });

  it('rejects an unusable regex with a clear message', async () => {
    const bad = await call('PATCH', `/api/widgets/${widget}`, { settings: { rules: [{ match: '(a+)+$', regex: true }] } });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /too slow/);
  });

  it('marks articles read, then hides them on request, and marks all', async () => {
    const first = (await call('GET', `/api/widgets/${widget}/items`)).body.items[0];
    await call('POST', `/api/widgets/${widget}/read`, { keys: [first.key], read: true });
    let items = (await call('GET', `/api/widgets/${widget}/items`)).body;
    assert.equal(items.items.find((i: { key: string }) => i.key === first.key).read, true);
    assert.equal(items.unread, 2);

    await call('PATCH', `/api/widgets/${widget}`, { settings: { hide_read: true } });
    items = (await call('GET', `/api/widgets/${widget}/items`)).body;
    assert.equal(items.items.length, 2);

    const all = await call('POST', `/api/widgets/${widget}/read-all`);
    assert.equal(all.body.items.length, 0);
    assert.equal(all.body.unread, 0);
    assert.match(await readFile(join(dir, 'state', 'read.json'), 'utf8'), /"rss-/);

    await call('POST', `/api/widgets/${widget}/read`, { keys: [first.key], read: false });
    assert.equal((await call('GET', `/api/widgets/${widget}/items`)).body.items.length, 1);
  });

  it('validates read requests', async () => {
    assert.equal((await call('POST', `/api/widgets/${widget}/read`, { keys: ['../x'], read: true })).status, 400);
    assert.equal((await call('POST', '/api/widgets/missing/read', { keys: [], read: true })).status, 404);
  });

  it('applies global watchlist rules to every RSS widget', async () => {
    await call('PATCH', `/api/widgets/${widget}`, { settings: { rules: [], hide_read: false } });
    const saved = await call('PATCH', '/api/settings', {
      watchlist_rules: [{ match: 'CVE-\\d{4}-\\d+', regex: true, label: 'CVE' }, { match: 'quiet', action: 'hide' }],
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.settings.watchlist_rules.length, 2);
    const { body } = await call('GET', `/api/widgets/${widget}/items`);
    assert.deepEqual(body.items.map((i: { title: string }) => i.title), ['Another CVE-2025-2222', 'Sponsored post', 'CVE-2024-1111 in Widget']);
    assert.deepEqual(body.items.map((i: { matches: string[] }) => i.matches), [['CVE'], [], ['CVE']]);
    assert.equal(body.hidden, 1);
    assert.deepEqual(body.broken_rules, []);

    const bad = await call('PATCH', '/api/settings', { watchlist_rules: [{ match: '(a+)+$', regex: true }] });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /too slow/);
  });
});
