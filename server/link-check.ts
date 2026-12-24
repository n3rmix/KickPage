/** Checks bookmark links for dead targets, using the SSRF-safe fetch. */
import { FetchError, safeFetch } from './ssrf.ts';

export interface LinkCheckResult {
  url: string;
  ok: boolean;
  /** True when the address is private and was not contacted, so nothing is known about it. */
  blocked: boolean;
  /** HTTP status of the last answer, or null when no server answered. */
  status: number | null;
  detail: string;
}

export interface LinkCheckOptions {
  timeoutMs: number;
  allowPrivate?: boolean;
  /** How many links to check at the same time. Default 8. */
  maxParallel?: number;
}

const isHttp = (value: string) => /^https?:\/\//i.test(value);

/** A HEAD request is enough for most servers; some answer 405 or 501, so try GET then. */
async function checkOne(url: string, options: LinkCheckOptions): Promise<LinkCheckResult> {
  const base = {
    timeoutMs: options.timeoutMs,
    allowPrivate: options.allowPrivate,
    readBody: false,
    headers: { accept: '*/*' },
  };
  try {
    let response = await safeFetch(url, { ...base, method: 'HEAD' });
    if (response.status === 405 || response.status === 501) response = await safeFetch(url, { ...base, method: 'GET' });
    const ok = response.status >= 200 && response.status < 400;
    return { url, ok, blocked: false, status: response.status, detail: `HTTP ${response.status}` };
  } catch (error) {
    return { url, ok: false, blocked: error instanceof FetchError && error.blocked, status: null, detail: (error as Error).message };
  }
}

/** Checks each unique http(s) URL once. Links with other schemes (mailto:, ssh:, ...) are skipped. */
export async function checkLinks(urls: string[], options: LinkCheckOptions): Promise<LinkCheckResult[]> {
  const targets = [...new Set(urls.filter(isHttp))];
  const results = new Array<LinkCheckResult>(targets.length);
  let next = 0;
  const workers = Math.min(options.maxParallel ?? 8, targets.length);
  const worker = async () => {
    for (let index = next++; index < targets.length; index = next++) {
      results[index] = await checkOne(targets[index], options);
    }
  };
  await Promise.all(Array.from({ length: workers }, worker));
  return results;
}
