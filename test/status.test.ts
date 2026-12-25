import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createHttp } from 'node:http';
import { createServer as createTcp } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../server/app.ts';
import { validateBundle } from '../server/schema.ts';
import type { Check } from '../server/schema.ts';
import { StatusService, addressPolicy } from '../server/status.ts';

describe('address policy', () => {
  it('allows public addresses only by default', () => {
    const policy = addressPolicy([]);
    assert.equal(policy('8.8.8.8'), true);
    for (const ip of ['127.0.0.1', '192.168.1.5', '10.0.0.1', '169.254.169.254', '::1']) assert.equal(policy(ip), false, ip);
  });
  it('adds networks and single addresses from the allow-list', () => {
    const policy = addressPolicy([' 192.168.0.0/16 ', '10.0.0.5', '::1', 'fd00::/8', '']);
    assert.equal(policy('192.168.200.1'), true);
    assert.equal(policy('10.0.0.5'), true);
    assert.equal(policy('10.0.0.6'), false);
    assert.equal(policy('::1'), true);
    assert.equal(policy('fd00::7'), true);
    assert.equal(policy('172.16.0.1'), false);
    assert.equal(policy('169.254.169.254'), false, 'cloud metadata stays blocked unless listed');
  });
  it('refuses a malformed allow-list at startup', () => {
    for (const bad of ['192.168.0.0/99', 'not-an-ip', '10.0.0.0/x', '10.0.0.0/8/8']) assert.throws(() => addressPolicy([bad]), /STATUS_ALLOW_CIDRS/, bad);
  });
});

describe('status checks', () => {
  let code = 200;
  let hits = 0;
  let httpPort = 0;
  let tcpPort = 0;
  const http = createHttp((req, res) => {
    hits++;
    if (req.url === '/redirect') return void res.writeHead(302, { location: 'http://10.0.0.1/' }).end();
    if (req.url === '/hang') return; // never answers
    res.writeHead(code).end('x'.repeat(1000));
  });
  const tcp = createTcp((socket) => socket.end());
  const local = addressPolicy(['127.0.0.0/8']);
  const checks = (...list: Check[]) => ({ interval_seconds: 0, checks: list });
  const web = (path: string, extra: object = {}): Check => ({ name: 'web', type: 'http', url: `http://127.0.0.1:${httpPort}${path}`, timeout_seconds: 5, insecure_tls: false, ...extra }) as Check;

  before(async () => {
    await new Promise<void>((done) => http.listen(0, '127.0.0.1', done));
    await new Promise<void>((done) => tcp.listen(0, '127.0.0.1', done));
    httpPort = (http.address() as AddressInfo).port;
    tcpPort = (tcp.address() as AddressInfo).port;
  });
  after(() => {
    http.closeAllConnections();
    http.close();
    tcp.close();
  });

  const run = async (policy: (ip: string) => boolean, check: Check) => (await new StatusService(policy).get('w', checks(check))).checks[0];

  it('reports an HTTP service as up, with its latency', async () => {
    code = 200;
    const result = await run(local, web('/'));
    assert.equal(result.ok, true);
    assert.equal(result.detail, 'HTTP 200');
    assert.ok(result.ms !== null && result.ms < 2000);
  });
  it('treats errors as down, unless that status is expected', async () => {
    code = 503;
    assert.deepEqual((await run(local, web('/'))).ok, false);
    assert.equal((await run(local, web('/', { expect_status: [503] }))).ok, true);
    assert.equal((await run(local, web('/', { expect_status: [200, 204] }))).ok, false);
  });
  it('counts a redirect as an answer, without following it', async () => {
    const result = await run(local, web('/redirect'));
    assert.equal(result.ok, true);
    assert.equal(result.detail, 'HTTP 302');
  });
  it('blocks private targets unless allowed, and says how to allow them', async () => {
    const result = await run(addressPolicy([]), web('/'));
    assert.equal(result.ok, false);
    assert.match(result.detail, /Blocked.*STATUS_ALLOW_CIDRS/);
    assert.equal((await run(addressPolicy([]), { name: 'db', type: 'tcp', host: '127.0.0.1', port: tcpPort, timeout_seconds: 2 })).ok, false);
  });
  it('gives up on a service that never answers', async () => {
    const started = Date.now();
    const result = await run(local, web('/hang', { timeout_seconds: 1 }));
    assert.equal(result.ok, false);
    assert.match(result.detail, /Timed out after 1s/);
    assert.ok(Date.now() - started < 3000);
  });
  it('checks TCP ports: open, closed and unknown host', async () => {
    const tcpCheck = (host: string, port: number): Check => ({ name: 't', type: 'tcp', host, port, timeout_seconds: 2 });
    assert.deepEqual((await run(local, tcpCheck('127.0.0.1', tcpPort))).detail, 'Port open');
    assert.equal((await run(local, tcpCheck('127.0.0.1', tcpPort))).ok, true);
    const closed = await run(local, tcpCheck('127.0.0.1', 1));
    assert.deepEqual([closed.ok, closed.detail], [false, 'Connection refused']);
    assert.match((await run(local, tcpCheck('does-not-exist.invalid', 80))).detail, /Host not found/);
  });
  it('caches results and tracks how long a state has lasted', async () => {
    const service = new StatusService(local);
    const settings = { interval_seconds: 60, checks: [web('/')] };
    code = 200;
    hits = 0;
    const first = await service.get('w', settings);
    assert.equal(await service.get('w', settings), first, 'served from cache');
    assert.equal(await service.get('w', settings, true), first, 'a forced refresh is still rate limited');
    assert.equal(hits, 1);

    const fast = new StatusService(local);
    const a = (await fast.get('w', checks(web('/')))).checks[0];
    await new Promise((resolve) => setTimeout(resolve, 20));
    const b = (await fast.get('w', checks(web('/')))).checks[0];
    assert.equal(b.since, a.since, 'unchanged state keeps its start time');
    code = 500;
    await new Promise((resolve) => setTimeout(resolve, 20));
    const c = (await fast.get('w', checks(web('/')))).checks[0];
    assert.equal(c.ok, false);
    assert.notEqual(c.since, a.since, 'a change restarts it');
  });
  it('keeps a short history and an uptime percentage per check', async () => {
    const service = new StatusService(local);
    const settings = { interval_seconds: 0, checks: [web('/')] };
    code = 200;
    const first = (await service.get('w', settings)).checks[0];
    assert.deepEqual(first.history, [true]);
    assert.equal(first.uptime_percent, 100);
    code = 500;
    const second = (await service.get('w', settings)).checks[0];
    assert.deepEqual(second.history, [true, false]);
    assert.equal(second.uptime_percent, 50);
    code = 200;
    const third = (await service.get('w', settings)).checks[0];
    assert.deepEqual(third.history, [true, false, true]);
    assert.equal(third.uptime_percent, 67);
    for (let n = 0; n < 60; n++) await service.get('w', settings);
    const later = (await service.get('w', settings)).checks[0];
    assert.equal(later.history.length, 50, 'history is capped');
  });
  it('shares one run between simultaneous requests', async () => {
    code = 200;
    hits = 0;
    const service = new StatusService(local);
    const settings = { interval_seconds: 60, checks: [web('/'), web('/')] };
    await Promise.all([service.get('w', settings), service.get('w', settings), service.get('w', settings)]);
    assert.equal(hits, 2);
  });
});

describe('status widget config and API', () => {
  const bundle = (settings: unknown) =>
    validateBundle({
      settings: {},
      categories: { categories: [{ id: 'home', name: 'Home' }] },
      widgets: { widgets: [{ id: 's', type: 'status', title: 'S', category_id: 'home', settings }] },
    });

  it('validates checks', () => {
    assert.doesNotThrow(() => bundle({ checks: [{ name: 'a', type: 'http', url: 'https://x.example' }, { name: 'b', type: 'tcp', host: '10.0.0.1', port: 22 }, { name: 'c', type: 'tcp', host: '::1', port: 80 }] }));
    assert.throws(() => bundle({ checks: [{ name: 'a', type: 'http', url: 'ftp://x.example' }] }), /http/);
    assert.throws(() => bundle({ checks: [{ name: 'b', type: 'tcp', host: 'bad host', port: 22 }] }), /host name/);
    assert.throws(() => bundle({ checks: [{ name: 'b', type: 'tcp', host: 'x', port: 70000 }] }), /port/);
    assert.throws(() => bundle({ interval_seconds: 1 }), /interval_seconds/);
  });

  it('serves a report through the API', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kickpage-status-'));
    const app = await buildApp({ configDir: dir, scheduler: false, statusAllow: ['127.0.0.0/8'] });
    const call = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) => app.inject({ method, url, payload, headers: { 'x-kickpage': '1' } });
    const server = createTcp((socket) => socket.end());
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const port = (server.address() as AddressInfo).port;

    const created = (await call('POST', '/api/widgets', { type: 'status', title: 'S', category_id: 'home', settings: { checks: [{ name: 'local', type: 'tcp', host: '127.0.0.1', port }] } })).json();
    const report = (await call('GET', `/api/widgets/${created.created}/status`)).json();
    assert.equal(report.checks[0].ok, true);
    const pulse = (await call('GET', '/api/pulse')).json();
    assert.equal(pulse.services[0].name, 'local');
    assert.equal(pulse.services[0].checked, report.checked_at);
    assert.equal(report.interval_seconds, 60);

    const notStatus = (await call('GET', '/api/widgets/missing/status')).statusCode;
    assert.equal(notStatus, 404);
    const rss = (await call('POST', '/api/widgets', { type: 'notes', title: 'N', category_id: 'home' })).json().created;
    assert.equal((await call('GET', `/api/widgets/${rss}/status`)).statusCode, 400);

    server.close();
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
});
