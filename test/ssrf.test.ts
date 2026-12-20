import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';
import { isPublicAddress, safeFetch } from '../server/ssrf.ts';

describe('address policy', () => {
  it('blocks loopback, private, link-local and special ranges', () => {
    for (const ip of [
      '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '0.0.0.0',
      '100.64.0.1', '224.0.0.1', '255.255.255.255', '168.63.129.16', '::1', '::', 'fe80::1', 'fc00::1', 'fd12::1',
      'ff02::1', '::ffff:127.0.0.1', '::ffff:8.8.8.8', '64:ff9b::a00:1', '2002:7f00:1::', 'not-an-ip',
    ]) {
      assert.equal(isPublicAddress(ip), false, ip);
    }
  });
  it('allows public addresses', () => {
    for (const ip of ['8.8.8.8', '172.32.0.1', '1.1.1.1', '2606:4700:4700::1111']) assert.equal(isPublicAddress(ip), true, ip);
  });
});

describe('safeFetch', () => {
  let base = '';
  const server = createServer((req, res) => {
    if (req.url === '/redirect-private') return void res.writeHead(302, { location: 'http://10.0.0.1/' }).end();
    if (req.url === '/redirect-file') return void res.writeHead(302, { location: 'file:///etc/passwd' }).end();
    if (req.url === '/loop') return void res.writeHead(302, { location: '/loop' }).end();
    if (req.url === '/big') return void res.end(Buffer.alloc(4096));
    if (req.url === '/bomb') return void res.writeHead(200, { 'content-encoding': 'gzip' }).end(gzipSync(Buffer.alloc(100_000)));
    if (req.url === '/slow') return void res.writeHead(200).write('partial');
    res.end('ok');
  });
  before(async () => {
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => {
    server.closeAllConnections();
    server.close();
  });

  const timeoutMs = 2000;
  const testPolicy = { timeoutMs, isAllowed: (ip: string) => ip === '127.0.0.1' };

  it('blocks private targets by literal, by name and in alternate notation', async () => {
    const port = new URL(base).port;
    for (const url of [base, `http://localhost:${port}/`, `http://2130706433:${port}/`, 'http://[::1]/', 'http://169.254.169.254/']) {
      await assert.rejects(safeFetch(url, { timeoutMs }), /Blocked/, url);
    }
  });
  it('rejects other schemes', async () => {
    for (const url of ['file:///etc/passwd', 'ftp://example.com/', 'nonsense']) {
      await assert.rejects(safeFetch(url, { timeoutMs }), /allowed|valid/, url);
    }
  });
  it('allows private targets when explicitly enabled', async () => {
    assert.equal((await safeFetch(base, { timeoutMs, allowPrivate: true })).body.toString(), 'ok');
  });
  it('re-checks redirects', async () => {
    await assert.rejects(safeFetch(`${base}/redirect-private`, testPolicy), /Blocked/);
    await assert.rejects(safeFetch(`${base}/redirect-file`, testPolicy), /Only http/);
    await assert.rejects(safeFetch(`${base}/loop`, testPolicy), /Too many redirects/);
  });
  it('caps response size, including after decompression', async () => {
    await assert.rejects(safeFetch(`${base}/big`, { ...testPolicy, maxBytes: 1000 }), /larger than/);
    await assert.rejects(safeFetch(`${base}/bomb`, { ...testPolicy, maxBytes: 10_000 }), /larger than/);
  });
  it('times out a stalled response', async () => {
    await assert.rejects(safeFetch(`${base}/slow`, { ...testPolicy, timeoutMs: 300 }), /Timed out/);
  });
});
