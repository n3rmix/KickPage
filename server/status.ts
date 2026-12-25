/** Up/down checks for the status widget. Results are cached, and only run while someone is looking. */
import { BlockList, connect, isIP } from 'node:net';
import { BLOCKED, FetchError, guardedLookup, isPublicAddress, safeFetch } from './ssrf.ts';
import type { Check } from './schema.ts';

export interface CheckResult {
  name: string;
  type: 'http' | 'tcp';
  target: string;
  ok: boolean;
  /** Time to answer, when it did. */
  ms: number | null;
  detail: string;
  /** When it last changed between up and down. */
  since: string;
  /** Most recent observed outage start, retained after recovery until restart. */
  last_outage?: string;
  /** The last results, oldest first (at most HISTORY_LENGTH). */
  history: boolean[];
  /** Share of the recorded results that were up, in percent. */
  uptime_percent: number | null;
}

export interface StatusReport {
  interval_seconds: number;
  checked_at: string;
  checks: CheckResult[];
}

/** Public addresses plus the networks listed in STATUS_ALLOW_CIDRS (e.g. "192.168.0.0/16,10.0.0.5"). */
export function addressPolicy(allowList: string[]): (ip: string) => boolean {
  const extra = new BlockList();
  for (const entry of allowList.map((e) => e.trim()).filter(Boolean)) {
    const parts = entry.split('/');
    const [address, prefix] = parts;
    const family = isIP(address);
    if (!family || parts.length > 2 || (prefix !== undefined && !/^\d{1,3}$/.test(prefix))) throw new Error(`Invalid STATUS_ALLOW_CIDRS entry: "${entry}"`);
    const type = family === 4 ? 'ipv4' : 'ipv6';
    try {
      if (prefix === undefined) extra.addAddress(address, type);
      else extra.addSubnet(address, Number(prefix), type);
    } catch {
      throw new Error(`Invalid STATUS_ALLOW_CIDRS entry: "${entry}"`);
    }
  }
  return (ip) => {
    const family = isIP(ip);
    return isPublicAddress(ip) || (family !== 0 && extra.check(ip, family === 4 ? 'ipv4' : 'ipv6'));
  };
}

function explain(error: unknown): string {
  if (error instanceof FetchError) {
    return error.blocked ? `${error.message}. Allow its network with STATUS_ALLOW_CIDRS on the server.` : error.message;
  }
  const code = (error as NodeJS.ErrnoException).code;
  const known: Record<string, string> = {
    ECONNREFUSED: 'Connection refused',
    ENOTFOUND: 'Host not found',
    EHOSTUNREACH: 'Host unreachable',
    ENETUNREACH: 'Network unreachable',
    ECONNRESET: 'Connection reset',
  };
  return (code && known[code]) || (error as Error).message || 'Failed';
}

type Outcome = Pick<CheckResult, 'ok' | 'ms' | 'detail'>;

async function checkHttp(check: Extract<Check, { type: 'http' }>, isAllowed: (ip: string) => boolean): Promise<Outcome> {
  const started = Date.now();
  try {
    const response = await safeFetch(check.url, {
      timeoutMs: check.timeout_seconds * 1000,
      isAllowed,
      readBody: false,
      maxRedirects: 0, // a redirect is an answer: the service is up
      insecureTls: check.insecure_tls,
      headers: { accept: '*/*' },
    });
    const ok = check.expect_status ? check.expect_status.includes(response.status) : response.status >= 200 && response.status < 400;
    return { ok, ms: Date.now() - started, detail: `HTTP ${response.status}` };
  } catch (error) {
    return { ok: false, ms: null, detail: explain(error) };
  }
}

function checkTcp(check: Extract<Check, { type: 'tcp' }>, isAllowed: (ip: string) => boolean): Promise<Outcome> {
  return new Promise((resolve) => {
    const host = check.host.replace(/^\[|\]$/g, '');
    if (isIP(host) && !isAllowed(host)) return resolve({ ok: false, ms: null, detail: explain(new FetchError(BLOCKED)) });
    const started = Date.now();
    const socket = connect({ host, port: check.port, lookup: guardedLookup(isAllowed), timeout: check.timeout_seconds * 1000 });
    socket.once('connect', () => {
      resolve({ ok: true, ms: Date.now() - started, detail: 'Port open' });
      socket.destroy();
    });
    socket.once('timeout', () => {
      resolve({ ok: false, ms: null, detail: `Timed out after ${check.timeout_seconds}s` });
      socket.destroy();
    });
    socket.once('error', (error) => resolve({ ok: false, ms: null, detail: explain(error) }));
  });
}

const MAX_PARALLEL = 8;
const MIN_GAP_MS = 5000; // a forced refresh cannot hammer the targets
const HISTORY_LENGTH = 50;

const targetOf = (check: Check) => (check.type === 'http' ? check.url : `${check.host}:${check.port}`);
const stateKey = (widgetId: string, index: number, check: Check) => `${widgetId}#${index}#${check.type}#${targetOf(check)}`;

export class StatusService {
  #isAllowed: (ip: string) => boolean;
  #last = new Map<string, { settings: string; report: StatusReport; at: number }>();
  #running = new Map<string, Promise<StatusReport>>();
  /** Last known state per check, to report how long it has been up or down. */
  #states = new Map<string, { ok: boolean; since: string; last_outage?: string }>();
  /** Recent results per check, oldest first. Kept in memory, so it starts empty on each run. */
  #history = new Map<string, boolean[]>();

  constructor(isAllowed: (ip: string) => boolean) {
    this.#isAllowed = isAllowed;
  }

  /** Pulse summarizes existing observations without starting additional checks. */
  latest(id: string, settings: unknown) {
    const last = this.#last.get(id);
    return last?.settings === JSON.stringify(settings) ? last.report : undefined;
  }

  async get(widgetId: string, settings: { interval_seconds: number; checks: Check[] }, force = false): Promise<StatusReport> {
    const fingerprint = JSON.stringify(settings);
    const last = this.#last.get(widgetId);
    const cached = last?.settings === fingerprint ? last : undefined; // edited checks run again at once
    const age = cached ? Date.now() - cached.at : Infinity;
    if (cached && age < (force ? MIN_GAP_MS : settings.interval_seconds * 1000)) return cached.report;

    const runKey = `${widgetId}#${fingerprint}`;
    let running = this.#running.get(runKey);
    if (!running) {
      running = this.#run(widgetId, settings).finally(() => this.#running.delete(runKey));
      this.#running.set(runKey, running);
    }
    return running;
  }

  /** Drops everything remembered about widgets that no longer exist. */
  prune(liveWidgets: string[]): void {
    const live = new Set(liveWidgets);
    for (const id of this.#last.keys()) if (!live.has(id)) this.#last.delete(id);
    for (const key of this.#states.keys()) if (!live.has(key.slice(0, key.indexOf('#')))) this.#forget(key);
  }

  #forget(key: string): void {
    this.#states.delete(key);
    this.#history.delete(key);
  }

  async #run(widgetId: string, settings: { interval_seconds: number; checks: Check[] }): Promise<StatusReport> {
    const results = new Array<CheckResult>(settings.checks.length);
    let next = 0;
    const worker = async () => {
      for (let index = next++; index < settings.checks.length; index = next++) {
        results[index] = await this.#check(widgetId, index, settings.checks[index]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL, settings.checks.length) }, worker));

    const current = new Set(settings.checks.map((check, index) => stateKey(widgetId, index, check)));
    for (const key of this.#states.keys()) if (key.startsWith(`${widgetId}#`) && !current.has(key)) this.#forget(key);

    const report = { interval_seconds: settings.interval_seconds, checked_at: new Date().toISOString(), checks: results };
    this.#last.set(widgetId, { settings: JSON.stringify(settings), report, at: Date.now() });
    return report;
  }

  async #check(widgetId: string, index: number, check: Check): Promise<CheckResult> {
    const target = targetOf(check);
    const outcome = check.type === 'http' ? await checkHttp(check, this.#isAllowed) : await checkTcp(check, this.#isAllowed);

    const key = stateKey(widgetId, index, check);
    const now = new Date().toISOString();
    const before = this.#states.get(key);
    const state = before && before.ok === outcome.ok ? before :
      { ok: outcome.ok, since: now, last_outage: outcome.ok ? before?.last_outage : now };
    this.#states.set(key, state);
    const history = this.#history.get(key) ?? [];
    history.push(outcome.ok);
    if (history.length > HISTORY_LENGTH) history.shift();
    this.#history.set(key, history);
    const up = history.filter(Boolean).length;
    return {
      name: check.name,
      type: check.type,
      target,
      ...outcome,
      since: state.since,
      last_outage: state.last_outage,
      history: [...history],
      uptime_percent: Math.round((up / history.length) * 100),
    };
  }
}
