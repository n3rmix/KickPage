/** OpenRouter credit usage for the openrouter widget. Results are cached in memory, and only run while someone is looking. */
import { createHash } from 'node:crypto';
import { HttpError } from './errors.ts';
import { safeFetch } from './ssrf.ts';
import type { Widget } from './schema.ts';

type OpenRouterSettings = Extract<Widget, { type: 'openrouter' }>['settings'];

export interface AccountCredits {
  total_credits: number;
  total_usage: number;
}

export interface KeyInfo {
  label: string | null;
  usage: number;
  usage_daily: number;
  usage_weekly: number;
  usage_monthly: number;
  limit: number | null;
  limit_remaining: number | null;
}

export interface CreditsReport {
  checked_at: string;
  interval_minutes: number;
  /** Account credits from /credits. Null when the key may not read them. */
  account: AccountCredits | null;
  /** Usage and limit of this key, from /key. Works with any API key. */
  key: KeyInfo;
}

export interface OpenRouterOptions {
  /** OpenRouter API key, from OPENROUTER_API_KEY in the environment. */
  apiKey?: string;
  /** API root. Tests point this at a local server. */
  baseUrl?: string;
  timeoutMs?: number;
  /** Address policy for the API host. Tests allow loopback. */
  isAllowed?: (ip: string) => boolean;
}

const BASE_URL = 'https://openrouter.ai/api/v1';
const MIN_GAP_MS = 5000; // a forced refresh cannot hammer the API
const MAX_BYTES = 100_000;

const finite = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const zero = (value: unknown): number => finite(value) ?? 0;

function parseKey(body: unknown): KeyInfo | null {
  const data = (body as { data?: unknown } | null)?.data;
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  const usage = finite(d.usage);
  if (usage === null) return null;
  return {
    label: typeof d.label === 'string' ? d.label : null,
    usage,
    usage_daily: zero(d.usage_daily),
    usage_weekly: zero(d.usage_weekly),
    usage_monthly: zero(d.usage_monthly),
    limit: finite(d.limit),
    limit_remaining: finite(d.limit_remaining),
  };
}

function parseCredits(body: unknown): AccountCredits | null {
  const data = (body as { data?: unknown } | null)?.data;
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  const total_credits = finite(d.total_credits);
  const total_usage = finite(d.total_usage);
  return total_credits === null || total_usage === null ? null : { total_credits, total_usage };
}

export class OpenRouterService {
  #apiKey: string;
  #base: string;
  #timeoutMs: number;
  #isAllowed: ((ip: string) => boolean) | undefined;
  #cache = new Map<string, { fingerprint: string; interval: number; report: CreditsReport; at: number }>();
  #running = new Map<string, Promise<CreditsReport>>();

  constructor(options: OpenRouterOptions = {}) {
    this.#apiKey = options.apiKey?.trim() ?? '';
    this.#base = (options.baseUrl ?? BASE_URL).replace(/\/+$/, '');
    this.#timeoutMs = options.timeoutMs ?? 10_000;
    this.#isAllowed = options.isAllowed;
  }

  async get(widgetId: string, settings: OpenRouterSettings, force = false): Promise<CreditsReport> {
    if (!this.#apiKey) {
      throw new HttpError(400, 'OPENROUTER_API_KEY is not set on the server. Add it to .env and restart KickPage.');
    }
    if (!/^[A-Za-z0-9._-]+$/.test(this.#apiKey)) {
      throw new HttpError(422, 'OPENROUTER_API_KEY has characters that are not allowed (use letters, digits, ".", "_" and "-").');
    }
    const fingerprint = createHash('sha256').update(this.#apiKey).digest('hex').slice(0, 16);
    const cached = this.#cache.get(widgetId);
    if (cached && cached.fingerprint === fingerprint && cached.interval === settings.interval_minutes) {
      const age = Date.now() - cached.at;
      if (age < (force ? MIN_GAP_MS : settings.interval_minutes * 60_000)) return cached.report;
    }

    let running = this.#running.get(widgetId);
    if (!running) {
      running = this.#run(settings)
        .then((report) => {
          this.#cache.set(widgetId, { fingerprint, interval: settings.interval_minutes, report, at: Date.now() });
          return report;
        })
        .finally(() => this.#running.delete(widgetId));
      this.#running.set(widgetId, running);
    }
    return running;
  }

  async #request(path: string, apiKey: string): Promise<{ status: number; body: unknown }> {
    const response = await safeFetch(`${this.#base}${path}`, {
      timeoutMs: this.#timeoutMs,
      maxBytes: MAX_BYTES,
      ...(this.#isAllowed ? { isAllowed: this.#isAllowed } : {}),
      headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
    });
    if (response.status < 200 || response.status >= 300) return { status: response.status, body: null };
    try {
      return { status: response.status, body: JSON.parse(response.body.toString('utf8')) as unknown };
    } catch {
      return { status: response.status, body: null };
    }
  }

  async #run(settings: OpenRouterSettings): Promise<CreditsReport> {
    const [keyResult, creditsResult] = await Promise.allSettled([
      this.#request('/key', this.#apiKey),
      this.#request('/credits', this.#apiKey),
    ]);
    if (keyResult.status === 'rejected') {
      throw new HttpError(422, `Could not reach OpenRouter: ${(keyResult.reason as Error).message}`);
    }
    const keyResponse = keyResult.value;
    if (keyResponse.status === 401 || keyResponse.status === 403) {
      throw new HttpError(422, `OpenRouter rejected the API key (HTTP ${keyResponse.status}). Check the key in Edit.`);
    }
    if (keyResponse.status !== 200) throw new HttpError(422, `OpenRouter answered HTTP ${keyResponse.status} for the API key.`);
    const key = parseKey(keyResponse.body);
    if (!key) throw new HttpError(422, 'OpenRouter gave an unexpected answer for the API key.');

    // Account credits need a key with access to /credits. Other keys still show their own usage.
    const account =
      creditsResult.status === 'fulfilled' && creditsResult.value.status === 200 ? parseCredits(creditsResult.value.body) : null;
    return { checked_at: new Date().toISOString(), interval_minutes: settings.interval_minutes, account, key };
  }
}
