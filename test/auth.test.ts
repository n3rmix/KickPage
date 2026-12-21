import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../server/app.ts';
import { Auth, LoginLimiter, hashPassword, readCookie, verifyHash } from '../server/auth.ts';

describe('password hashing', () => {
  it('verifies the right password and rejects others', async () => {
    const hash = await hashPassword('correct horse');
    assert.match(hash, /^scrypt:\d+:\d+:\d+:[\w-]+:[\w-]+$/);
    assert.ok(!hash.includes('$'), 'safe for .env and Docker Compose');
    assert.equal(await verifyHash('correct horse', hash), true);
    assert.equal(await verifyHash('correct horsE', hash), false);
  });
  it('uses a fresh salt every time', async () => assert.notEqual(await hashPassword('x'), await hashPassword('x')));
  it('rejects malformed or hostile hash strings', async () => {
    for (const bad of ['', 'plain', 'scrypt:1:2:3', 'scrypt:99999999999:8:1:aa:bb', 'bcrypt:16384:8:1:aa:bb', 'scrypt:16384:8:1::']) {
      assert.equal(await verifyHash('x', bad), false, bad);
    }
  });
});

describe('sessions', () => {
  let now = 1_000_000;
  const auth = new Auth({ password: 'pw', secret: 's', sessionDays: 1, now: () => now });

  it('accepts its own token until it expires', () => {
    const token = auth.issue();
    assert.equal(auth.valid(token), true);
    now += 86_400_000 - 1;
    assert.equal(auth.valid(token), true);
    now += 2;
    assert.equal(auth.valid(token), false);
  });
  it('rejects tampered, foreign and empty tokens', () => {
    const [expires, signature] = auth.issue().split('.');
    assert.equal(auth.valid(`${Number(expires) + 1}.${signature}`), false, 'extended expiry');
    assert.equal(auth.valid(`${expires}.${signature}x`), false);
    assert.equal(auth.valid(new Auth({ password: 'pw', secret: 'other', now: () => now }).issue()), false, 'other secret');
    assert.equal(auth.valid(new Auth({ password: 'different', secret: 's', now: () => now }).issue()), false, 'other password');
    for (const junk of [undefined, '', '.', 'abc', '1.2.3', '-5.x']) assert.equal(auth.valid(junk), false);
  });
  it('compares a plain password in constant time form', async () => {
    assert.equal(await auth.checkPassword('pw'), true);
    assert.equal(await auth.checkPassword('pw '), false);
  });
  it('sets safe cookie attributes', () => {
    assert.match(auth.cookie('t', true), /HttpOnly; SameSite=Lax; Max-Age=86400; Secure$/);
    assert.equal(readCookie('a=1; kp_session=tok=en; b=2', 'kp_session'), 'tok=en');
  });
});

describe('login limiter', () => {
  it('locks after five failures, expires, and resets on success', () => {
    let now = 0;
    const limiter = new LoginLimiter(5, 60_000, () => now);
    for (let i = 0; i < 4; i++) limiter.fail('ip');
    assert.equal(limiter.retryAfter('ip'), 0);
    limiter.fail('ip');
    assert.equal(limiter.retryAfter('ip'), 60);
    assert.equal(limiter.retryAfter('other'), 0);
    now = 61_000;
    assert.equal(limiter.retryAfter('ip'), 0);
    limiter.fail('ip');
    limiter.succeed('ip');
    for (let i = 0; i < 4; i++) limiter.fail('ip');
    assert.equal(limiter.retryAfter('ip'), 0);
  });
});

describe('API with login enabled', () => {
  let app: FastifyInstance;
  let dir = '';
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kickpage-auth-'));
    app = await buildApp({ configDir: dir, scheduler: false, auth: { passwordHash: await hashPassword('s3cret-pass') } });
  });
  after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });

  const call = (method: 'GET' | 'POST', url: string, payload?: object, headers: Record<string, string> = {}) =>
    app.inject({ method, url, payload, headers: { 'x-kickpage': '1', ...headers } });
  const cookieOf = (response: { headers: Record<string, unknown> }) => String(response.headers['set-cookie']).split(';')[0];

  it('keeps the API closed but leaves health and status open', async () => {
    assert.equal((await call('GET', '/api/state')).statusCode, 401);
    assert.equal((await call('POST', '/api/widgets', {})).statusCode, 401);
    assert.equal((await call('GET', '/api/export/opml')).statusCode, 401, 'exports are protected too');
    assert.equal((await call('GET', '/api/health')).statusCode, 200);
    assert.deepEqual((await call('GET', '/api/auth/status')).json(), { required: true, authenticated: false });
  });

  it('rejects a wrong password without a cookie', async () => {
    const response = await call('POST', '/api/login', { password: 'nope' });
    assert.equal(response.statusCode, 401);
    assert.equal(response.headers['set-cookie'], undefined);
  });

  it('signs in, serves the API, and signs out', async () => {
    const login = await call('POST', '/api/login', { password: 's3cret-pass' });
    assert.equal(login.statusCode, 200);
    assert.match(String(login.headers['set-cookie']), /HttpOnly/);
    const cookie = cookieOf(login);

    assert.equal((await call('GET', '/api/state', undefined, { cookie })).statusCode, 200);
    assert.equal((await call('GET', '/api/auth/status', undefined, { cookie })).json().authenticated, true);
    assert.equal((await call('GET', '/api/state', undefined, { cookie: 'kp_session=forged.value' })).statusCode, 401);

    const out = await call('POST', '/api/logout');
    assert.match(String(out.headers['set-cookie']), /Max-Age=0/);
  });

  it('still requires the CSRF header, even when signed in', async () => {
    const { headers } = await call('POST', '/api/login', { password: 's3cret-pass' });
    const response = await app.inject({ method: 'PATCH', url: '/api/settings', payload: {}, headers: { cookie: String(headers['set-cookie']).split(';')[0] } });
    assert.equal(response.statusCode, 403);
  });

  it('locks an address after repeated wrong passwords', async () => {
    const attempt = () => call('POST', '/api/login', { password: 'wrong' }, { 'x-forwarded-for': '9.9.9.9' });
    for (let i = 0; i < 5; i++) await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'wrong' }, headers: { 'x-kickpage': '1' }, remoteAddress: '10.1.1.1' });
    const locked = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 's3cret-pass' }, headers: { 'x-kickpage': '1' }, remoteAddress: '10.1.1.1' });
    assert.equal(locked.statusCode, 429, 'even the right password is refused while locked');
    assert.ok(Number(locked.headers['retry-after']) > 0);
    assert.equal((await attempt()).statusCode, 401, 'other addresses are unaffected');
  });

  it('hides your title and theme from visitors who are not signed in', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kickpage-page-'));
    await mkdir(join(root, 'config'));
    await mkdir(join(root, 'web'));
    await writeFile(join(root, 'config', 'config.yaml'), 'title: Private Dashboard\ntheme: light\n');
    await writeFile(join(root, 'web', 'index.html'), '<html data-theme="dark"><head><title>KickPage</title></head></html>');
    const page = await buildApp({ configDir: join(root, 'config'), staticDir: join(root, 'web'), scheduler: false, auth: { password: 'pw' } });
    const anonymous = (await page.inject({ method: 'GET', url: '/' })).body;
    assert.match(anonymous, /<title>KickPage<\/title>/);
    assert.doesNotMatch(anonymous, /Private Dashboard|light/);
    const login = await page.inject({ method: 'POST', url: '/api/login', payload: { password: 'pw' }, headers: { 'x-kickpage': '1' } });
    const signedIn = (await page.inject({ method: 'GET', url: '/', headers: { cookie: String(login.headers['set-cookie']).split(';')[0] } })).body;
    assert.match(signedIn, /<title>Private Dashboard<\/title>/);
    assert.match(signedIn, /data-theme="light"/);
    await page.close();
    await rm(root, { recursive: true, force: true });
  });
});

describe('API without login', () => {
  it('stays open and reports that no login is needed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kickpage-open-'));
    const app = await buildApp({ configDir: dir, scheduler: false });
    assert.equal((await app.inject({ method: 'GET', url: '/api/state' })).statusCode, 200);
    assert.deepEqual((await app.inject({ method: 'GET', url: '/api/auth/status' })).json(), { required: false, authenticated: true });
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
});
