/** HTTP fetching for user-supplied URLs, with SSRF, size and time limits. */
import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { RequestOptions as HttpsRequestOptions } from 'node:https';
import { BlockList, isIP } from 'node:net';
import type { LookupFunction } from 'node:net';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';

export const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 5;

const blockedV4 = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], // "this" network
  ['10.0.0.0', 8], // RFC 1918
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12], // RFC 1918
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16], // RFC 1918
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved and broadcast
] as const) {
  blockedV4.addSubnet(network, prefix, 'ipv4');
}
blockedV4.addAddress('168.63.129.16', 'ipv4'); // Azure platform endpoint

// For IPv6 allow global unicast only, which excludes ::1, fc00::/7, fe80::/10 and IPv4-mapped forms.
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const specialV6 = new BlockList();
specialV6.addSubnet('2001::', 23, 'ipv6'); // IETF protocol assignments, Teredo
specialV6.addSubnet('2001:db8::', 32, 'ipv6');
specialV6.addSubnet('2002::', 16, 'ipv6'); // 6to4 can wrap private IPv4
specialV6.addSubnet('3fff::', 20, 'ipv6');

export function isPublicAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return !blockedV4.check(ip, 'ipv4');
  if (family === 6) return globalV6.check(ip, 'ipv6') && !specialV6.check(ip, 'ipv6');
  return false;
}

export class FetchError extends Error {
  /** True when the address policy refused the target, so nothing was contacted. */
  get blocked(): boolean {
    return this.message === BLOCKED;
  }
  constructor(message: string) {
    super(message);
    this.name = 'FetchError';
  }
}

export interface FetchOptions {
  timeoutMs: number;
  maxBytes?: number;
  headers?: Record<string, string>;
  /** Set by ALLOW_PRIVATE_RSS_URLS=true. */
  allowPrivate?: boolean;
  /** Address policy, replaceable in tests and for status checks. */
  isAllowed?: (ip: string) => boolean;
  method?: 'GET' | 'HEAD' | 'POST';
  /** Sent with POST. */
  body?: string;
  /** false: return the status and headers only, without downloading the body. */
  readBody?: boolean;
  /** 0 returns a redirect response as it is. Default 5. */
  maxRedirects?: number;
  /** Accept self-signed certificates (status checks of internal services). */
  insecureTls?: boolean;
}

export interface FetchResult {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
  url: string;
}

export const BLOCKED = 'Blocked: the URL points to a loopback, link-local or private address';

export function parseHttpUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new FetchError('Not a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new FetchError('Only http:// and https:// URLs are allowed');
  }
  return url;
}

/**
 * DNS lookup that rejects non-public answers. It runs as the socket connects, so the
 * address that was checked is the address that gets used (no DNS-rebinding window).
 */
export function guardedLookup(isAllowed: (ip: string) => boolean): LookupFunction {
  return (hostname, options, callback) => {
    dnsLookup(hostname, { ...options, all: true }).then(
      (addresses) => {
        if (!addresses.length || addresses.some((a) => !isAllowed(a.address))) {
          callback(new FetchError(BLOCKED), '', 4);
        } else if (options.all) {
          callback(null, addresses);
        } else {
          callback(null, addresses[0].address, addresses[0].family);
        }
      },
      (error) => callback(error, '', 4),
    );
  };
}

function send(url: URL, options: FetchOptions, signal: AbortSignal): Promise<IncomingMessage> {
  const isAllowed = options.allowPrivate ? () => true : (options.isAllowed ?? isPublicAddress);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  // IP literals never reach the lookup hook, so check them here.
  if (isIP(host) && !isAllowed(host)) return Promise.reject(new FetchError(BLOCKED));

  return new Promise((resolve, reject) => {
    const requestOptions: HttpsRequestOptions = {
      agent: false,
      signal,
      method: options.method ?? 'GET',
      lookup: guardedLookup(isAllowed),
      headers: { 'user-agent': 'KickPage/1.0 (feed reader)', 'accept-encoding': 'gzip, deflate, br', ...options.headers },
      ...(options.insecureTls ? { rejectUnauthorized: false } : {}),
    };
    const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, requestOptions, resolve);
    request.on('error', reject);
    request.end(options.body);
  });
}

async function readBody(response: IncomingMessage, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  const tooLarge = () => new FetchError(`Response is larger than ${Math.round(maxBytes / 1024 / 1024)} MB`);
  if (Number(response.headers['content-length'] ?? 0) > maxBytes) throw tooLarge();

  const encoding = (response.headers['content-encoding'] ?? '').toLowerCase();
  const decoder =
    encoding === 'gzip' || encoding === 'x-gzip'
      ? createGunzip()
      : encoding === 'deflate'
        ? createInflate()
        : encoding === 'br'
          ? createBrotliDecompress()
          : null;

  const chunks: Buffer[] = [];
  let size = 0;
  // Counted after decompression, so a small compressed bomb is still capped.
  const sink = new Writable({
    write(chunk: Buffer, _encoding, done) {
      size += chunk.length;
      if (size > maxBytes) return done(tooLarge());
      chunks.push(chunk);
      done();
    },
  });
  await pipeline(decoder ? [response, decoder, sink] : [response, sink], { signal });
  return Buffer.concat(chunks);
}

export async function safeFetch(target: string, options: FetchOptions): Promise<FetchResult> {
  const signal = AbortSignal.timeout(options.timeoutMs);
  let url = parseHttpUrl(target);
  let response: IncomingMessage | undefined;

  try {
    const maxRedirects = options.maxRedirects ?? MAX_REDIRECTS;
    for (let hop = 0; hop <= maxRedirects; hop++) {
      response = await send(url, options, signal);
      const status = response.statusCode ?? 0;
      const location = response.headers.location;

      if (maxRedirects > 0 && [301, 302, 303, 307, 308].includes(status) && location) {
        response.destroy();
        url = parseHttpUrl(new URL(location, url).href); // every hop is re-checked
        continue;
      }
      const body = options.readBody !== false && status >= 200 && status < 300 ? await readBody(response, options.maxBytes ?? MAX_RESPONSE_BYTES, signal) : Buffer.alloc(0);
      return { status, headers: response.headers, body, url: url.href };
    }
    throw new FetchError('Too many redirects');
  } catch (error) {
    if (signal.aborted) throw new FetchError(`Timed out after ${options.timeoutMs / 1000}s`);
    if (error instanceof FetchError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    throw new FetchError(code === 'ENOTFOUND' ? `Host not found: ${url.hostname}` : `Request failed: ${code ?? (error as Error).message}`);
  } finally {
    response?.destroy();
  }
}
