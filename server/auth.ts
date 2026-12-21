/**
 * Optional password login. Off unless KICKPAGE_PASSWORD_HASH or KICKPAGE_PASSWORD is set.
 * Sessions are signed cookies, so nothing is stored on disk.
 */
import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt) as (
  password: string,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>;

const COST = { N: 16384, r: 8, p: 1 };
const KEY_LENGTH = 32;
export const SESSION_COOKIE = 'kp_session';

const memoryFor = (N: number, r: number) => 256 * N * r;

/** Format `scrypt:N:r:p:salt:hash`. No "$", so it survives .env files and Docker Compose unchanged. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, KEY_LENGTH, { ...COST, maxmem: memoryFor(COST.N, COST.r) });
  return ['scrypt', COST.N, COST.r, COST.p, salt.toString('base64url'), hash.toString('base64url')].join(':');
}

export async function verifyHash(password: string, stored: string): Promise<boolean> {
  const [scheme, n, r, p, salt, hash] = stored.split(':');
  const [N, R, P] = [Number(n), Number(r), Number(p)];
  if (scheme !== 'scrypt' || !salt || !hash || ![N, R, P].every(Number.isInteger) || N < 2 || N > 2 ** 20 || R < 1 || R > 32 || P < 1 || P > 16) {
    return false;
  }
  const expected = Buffer.from(hash, 'base64url');
  const actual = await scryptAsync(password, Buffer.from(salt, 'base64url'), expected.length, { N, r: R, p: P, maxmem: memoryFor(N, R) }).catch(() => null);
  return actual !== null && actual.length === expected.length && timingSafeEqual(actual, expected);
}

const digest = (value: string) => createHash('sha256').update(value).digest();
const base64 = (buffer: Buffer) => buffer.toString('base64url');

/** Blocks an address for a while after repeated wrong passwords. */
export class LoginLimiter {
  #entries = new Map<string, { failures: number; since: number; lockedUntil: number }>();
  #now: () => number;
  max: number;
  windowMs: number;

  constructor(max = 5, windowMs = 15 * 60_000, now: () => number = Date.now) {
    this.max = max;
    this.windowMs = windowMs;
    this.#now = now;
  }

  /** Seconds until another attempt is allowed, or 0. */
  retryAfter(key: string): number {
    const entry = this.#entries.get(key);
    return entry && entry.lockedUntil > this.#now() ? Math.ceil((entry.lockedUntil - this.#now()) / 1000) : 0;
  }

  fail(key: string): void {
    const now = this.#now();
    if (this.#entries.size > 1000) {
      for (const [k, e] of this.#entries) if (e.lockedUntil < now && now - e.since > this.windowMs) this.#entries.delete(k);
    }
    let entry = this.#entries.get(key);
    if (!entry || now - entry.since > this.windowMs) this.#entries.set(key, (entry = { failures: 0, since: now, lockedUntil: 0 }));
    if (++entry.failures >= this.max) entry.lockedUntil = now + this.windowMs;
  }

  succeed(key: string): void {
    this.#entries.delete(key);
  }
}

export interface AuthOptions {
  /** Preferred: output of `npm run hash-password`. */
  passwordHash?: string;
  /** Convenience for trying it out; compared in constant time. */
  password?: string;
  /** Keeps sessions valid across restarts. Random per start when unset. */
  secret?: string;
  sessionDays?: number;
  now?: () => number;
}

export class Auth {
  readonly sessionSeconds: number;
  readonly limiter: LoginLimiter;
  #options: AuthOptions;
  #key: Buffer;
  #now: () => number;

  constructor(options: AuthOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.sessionSeconds = Math.round((options.sessionDays ?? 30) * 86400);
    this.limiter = new LoginLimiter(5, 15 * 60_000, this.#now);
    // Changing the password invalidates every session.
    this.#key = createHash('sha256')
      .update(options.secret ?? randomBytes(32))
      .update('\0')
      .update(options.passwordHash ?? options.password ?? '')
      .digest();
  }

  async checkPassword(candidate: string): Promise<boolean> {
    const { passwordHash, password } = this.#options;
    if (passwordHash) return verifyHash(candidate, passwordHash);
    return password !== undefined && timingSafeEqual(digest(candidate), digest(password));
  }

  issue(): string {
    const expires = String(this.#now() + this.sessionSeconds * 1000);
    return `${expires}.${base64(createHmac('sha256', this.#key).update(expires).digest())}`;
  }

  valid(token: string | undefined): boolean {
    if (!token) return false;
    const [expires, signature] = token.split('.');
    if (!expires || !signature || !/^\d+$/.test(expires) || Number(expires) <= this.#now()) return false;
    const expected = createHmac('sha256', this.#key).update(expires).digest();
    const given = Buffer.from(signature, 'base64url');
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  cookie(token: string, secure: boolean): string {
    return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${this.sessionSeconds}${secure ? '; Secure' : ''}`;
  }

  clearCookie(secure: boolean): string {
    return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`;
  }
}

export function createAuth(options: AuthOptions | undefined): Auth | null {
  return options && (options.passwordHash || options.password) ? new Auth(options) : null;
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return undefined;
}
