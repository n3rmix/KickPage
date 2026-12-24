/** OpenRouter: credit usage for the openrouter widget (cached, refreshed every 60 seconds) and chat requests for the briefing. */
import { HttpError } from './errors.ts';
import { safeFetch } from './ssrf.ts';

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
  /** How long a cached answer stays fresh. Default: 60 seconds. */
  refreshMs?: number;
  timeoutMs?: number;
  /** Address policy for the API host. Tests allow loopback. */
  isAllowed?: (ip: string) => boolean;
}

const BASE_URL = 'https://openrouter.ai/api/v1';
/** The server and the widget both refresh credits at this rate. */
export const OPENROUTER_REFRESH_MS = 60_000;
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

export interface ChatMessage {
  role: 'system' | 'user';
  content: string;
}

export interface ChatRequest {
  /** The most this request can cost, in US dollars. */
  maxCost: number;
  /** `onRefused` runs when OpenRouter turned the request down, so nothing was charged. */
  send: (onRefused: () => Promise<void>) => Promise<{ text: string; cost: number | null }>;
}

type Json = Record<string, unknown>;

/** US dollars per token, and per request. */
interface Price {
  prompt: number;
  completion: number;
  request: number;
}

const MODELS_FRESH_MS = 6 * 3_600_000;
const CHAT_TIMEOUT_MS = 120_000;
/** Providers of one model differ in price. Dearer ones than this are not used. */
const PRICE_MARGIN = 1.25;
/** Tokens around each message that are not part of its text. */
const MESSAGE_OVERHEAD = 50;

export class OpenRouterService {
  #apiKey: string;
  #base: string;
  #refreshMs: number;
  #timeoutMs: number;
  #isAllowed: ((ip: string) => boolean) | undefined;
  /** One key serves every widget, so there is one answer for all of them. */
  #cached: { report: CreditsReport; at: number } | undefined;
  #running: Promise<CreditsReport> | undefined;
  #models: { prices: Map<string, Json>; at: number } | undefined;

  constructor(options: OpenRouterOptions = {}) {
    this.#apiKey = options.apiKey?.trim() ?? '';
    this.#base = (options.baseUrl ?? BASE_URL).replace(/\/+$/, '');
    this.#refreshMs = options.refreshMs ?? OPENROUTER_REFRESH_MS;
    this.#timeoutMs = options.timeoutMs ?? 10_000;
    this.#isAllowed = options.isAllowed;
  }

  /** The cached answer, or a new one once it is older than the refresh time. */
  async get(force = false): Promise<CreditsReport> {
    const age = this.#cached ? Date.now() - this.#cached.at : Infinity;
    if (this.#cached && age < (force ? MIN_GAP_MS : this.#refreshMs)) return this.#cached.report;
    return this.refresh();
  }

  /** Always asks OpenRouter. The server timer uses this, so a cache that is almost stale never skips a turn. */
  async refresh(): Promise<CreditsReport> {
    this.#requireKey();
    this.#running ??= this.#run()
      .then((report) => {
        this.#cached = { report, at: Date.now() };
        return report;
      })
      .finally(() => (this.#running = undefined));
    return this.#running;
  }

  #requireKey(): void {
    if (!this.#apiKey) {
      throw new HttpError(400, 'OPENROUTER_API_KEY is not set on the server. Add it to .env and restart KickPage.');
    }
    if (!/^[A-Za-z0-9._-]+$/.test(this.#apiKey)) {
      throw new HttpError(422, 'OPENROUTER_API_KEY has characters that are not allowed (use letters, digits, ".", "_" and "-").');
    }
  }

  /** The price of a prompt of at most this many tokens. */
  async #price(model: string, promptTokens: number): Promise<Price> {
    if (!this.#models || Date.now() - this.#models.at > MODELS_FRESH_MS) {
      const { status, body } = await this.#request('/models', this.#apiKey, { maxBytes: 20_000_000 }).catch((error: Error) => {
        throw new HttpError(422, `Could not reach OpenRouter: ${error.message}`);
      });
      const rows = (body as { data?: unknown } | null)?.data;
      if (status !== 200 || !Array.isArray(rows)) throw new HttpError(422, `OpenRouter did not give its list of models (HTTP ${status}).`);
      const prices = new Map((rows as { id?: unknown; pricing?: Json }[]).map((row) => [String(row.id), row.pricing ?? {}]));
      this.#models = { prices, at: Date.now() };
    }
    const pricing = this.#models.prices.get(model);
    if (!pricing) throw new HttpError(422, `OpenRouter has no model "${model}". Look up the id on openrouter.ai/models.`);
    // Some models cost more from a certain prompt size, or at certain times. Count with the dearest that can apply.
    const overrides = (Array.isArray(pricing.overrides) ? (pricing.overrides as Json[]) : []).filter((o) => !(Number(o.min_prompt_tokens) > promptTokens));
    const highest = (name: string, missing: number) => Math.max(...[pricing, ...overrides].map((p, i) => Number(p[name] ?? (i ? 0 : missing))));
    const price: Price = {
      prompt: highest('prompt', NaN),
      completion: Math.max(highest('completion', NaN), highest('internal_reasoning', 0)),
      request: highest('request', 0),
    };
    // Routers such as openrouter/auto list -1: without a price there is no limit to rely on.
    if (!Object.values(price).every((value) => value >= 0) || Number(pricing.prompt) < 0 || Number(pricing.completion) < 0) {
      throw new HttpError(422, `The model "${model}" has no fixed price, so its cost cannot be limited. Choose another one.`);
    }
    return price;
  }

  /** Works out the highest possible cost before anything is sent. */
  async prepareChat(model: string, messages: ChatMessage[], maxTokens: number): Promise<ChatRequest> {
    this.#requireKey();
    // A token is at least one byte of text, so this cannot be too low.
    const promptTokens = messages.reduce((sum, { content }) => sum + Buffer.byteLength(content) + MESSAGE_OVERHEAD, 0);
    const price = await this.#price(model, promptTokens);
    const maxCost = (promptTokens * price.prompt + maxTokens * price.completion + price.request) * PRICE_MARGIN;
    const limit = (value: number) => Number((value * PRICE_MARGIN * 1e6).toFixed(6)); // dollars per million tokens

    const send: ChatRequest['send'] = async (onRefused) => {
      const { status, body } = await this.#request('/chat/completions', this.#apiKey, {
        timeoutMs: CHAT_TIMEOUT_MS,
        maxBytes: 2_000_000,
        json: {
          model,
          messages,
          max_tokens: maxTokens,
          provider: { max_price: { prompt: limit(price.prompt), completion: limit(price.completion) }, data_collection: 'deny' },
        },
      }).catch((error: Error) => {
        throw new HttpError(422, `No answer from OpenRouter: ${error.message}`);
      });
      if (status !== 200) {
        if (status >= 400 && status < 500) await onRefused();
        const reasons: Record<number, string> = {
          401: 'OpenRouter rejected the API key. Check OPENROUTER_API_KEY in .env.',
          402: 'Your OpenRouter account has too few credits.',
          404: `No provider offers "${model}" at its listed price without keeping your data. Choose another model.`,
          429: 'OpenRouter is busy or your limit is reached. Try again later.',
        };
        throw new HttpError(422, reasons[status] ?? `OpenRouter answered HTTP ${status}.`);
      }
      const { choices, usage } = (body ?? {}) as { choices?: { message?: { content?: unknown } }[]; usage?: { cost?: unknown } };
      const text = choices?.[0]?.message?.content;
      const cost = finite(usage?.cost);
      return { text: typeof text === 'string' ? text : '', cost: cost !== null && cost >= 0 ? cost : null };
    };
    return { maxCost, send };
  }

  async #request(
    path: string,
    apiKey: string,
    { json, timeoutMs = this.#timeoutMs, maxBytes = MAX_BYTES }: { json?: unknown; timeoutMs?: number; maxBytes?: number } = {},
  ): Promise<{ status: number; body: unknown }> {
    const response = await safeFetch(`${this.#base}${path}`, {
      timeoutMs,
      maxBytes,
      ...(json === undefined ? {} : { method: 'POST' as const, body: JSON.stringify(json), maxRedirects: 0 }),
      ...(this.#isAllowed ? { isAllowed: this.#isAllowed } : {}),
      headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json', ...(json === undefined ? {} : { 'content-type': 'application/json' }) },
    });
    if (response.status < 200 || response.status >= 300) return { status: response.status, body: null };
    try {
      return { status: response.status, body: JSON.parse(response.body.toString('utf8')) as unknown };
    } catch {
      return { status: response.status, body: null };
    }
  }

  async #run(): Promise<CreditsReport> {
    const [keyResult, creditsResult] = await Promise.allSettled([
      this.#request('/key', this.#apiKey),
      this.#request('/credits', this.#apiKey),
    ]);
    if (keyResult.status === 'rejected') {
      throw new HttpError(422, `Could not reach OpenRouter: ${(keyResult.reason as Error).message}`);
    }
    const keyResponse = keyResult.value;
    if (keyResponse.status === 401 || keyResponse.status === 403) {
      throw new HttpError(422, `OpenRouter rejected the API key (HTTP ${keyResponse.status}). Check OPENROUTER_API_KEY in .env.`);
    }
    if (keyResponse.status !== 200) throw new HttpError(422, `OpenRouter answered HTTP ${keyResponse.status} for the API key.`);
    const key = parseKey(keyResponse.body);
    if (!key) throw new HttpError(422, 'OpenRouter gave an unexpected answer for the API key.');

    // Account credits need a key with access to /credits. Other keys still show their own usage.
    const account =
      creditsResult.status === 'fulfilled' && creditsResult.value.status === 200 ? parseCredits(creditsResult.value.body) : null;
    return { checked_at: new Date().toISOString(), account, key };
  }
}
