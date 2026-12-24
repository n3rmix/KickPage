/**
 * What is known about a CVE: severity (CVSS), how likely it is to be exploited (EPSS) and whether CISA lists it as
 * exploited (KEV). Answers are cached on disk, so each id is looked up about once a day.
 */
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from './atomic.ts';
import { safeFetch } from './ssrf.ts';

export interface CveInfo {
  id: string;
  title: string;
  score: number | null;
  severity: 'critical' | 'high' | 'medium' | 'low' | 'none' | null;
  /** Chance of exploitation in the next 30 days, 0 to 1. */
  epss: number | null;
  /** In CISA's catalog of known exploited vulnerabilities. Null when the catalog could not be read. */
  exploited: boolean | null;
  ransomware: boolean;
  rejected: boolean;
}

/** From the CVE record and EPSS. Exploited or not comes from the catalog at the time of asking. */
interface Entry extends Omit<CveInfo, 'exploited' | 'ransomware'> {
  at: number;
  /** A source could not be reached, so try again soon. */
  partial: boolean;
}
interface Catalog {
  at: number;
  /** Id, and whether ransomware groups are known to use it. */
  ids: Record<string, boolean>;
}

export interface CveOptions {
  /** Address policy for the sources. Tests allow loopback. */
  isAllowed?: (ip: string) => boolean;
  /** Replaces the sources. Tests point these at a local server. */
  recordsUrl?: string;
  epssUrl?: string;
  kevUrl?: string;
}

// The CVE Program and CISA publish these repositories themselves.
const RECORDS_URL = 'https://raw.githubusercontent.com/CVEProject/cvelistV5/main/cves';
const KEV_URL = 'https://raw.githubusercontent.com/cisagov/kev-data/main/known_exploited_vulnerabilities.json';
const EPSS_URL = 'https://api.first.org/data/v1/epss';

const FRESH_MS = 24 * 3_600_000;
const KEV_FRESH_MS = 6 * 3_600_000;
const RETRY_MS = 10 * 60_000;
const MAX_ENTRIES = 5000;
const MAX_PARALLEL = 6;
const EPSS_BATCH = 90; // the API takes up to 2000 characters of ids
export const MAX_CVES = 200;

const CVE = /\bCVE-\d{4}-\d{4,7}\b/gi;

/** The CVE ids in a text, in upper case and without repeats. */
export const findCves = (text: string): string[] => [...new Set((text.match(CVE) ?? []).map((id) => id.toUpperCase()))];

export function recordPath(id: string): string {
  const [, year, number] = id.split('-');
  return `${year}/${number.slice(0, -3)}xxx/${id}.json`;
}

const severityOf = (score: number): CveInfo['severity'] =>
  score >= 9 ? 'critical' : score >= 7 ? 'high' : score >= 4 ? 'medium' : score > 0 ? 'low' : 'none';

type Json = Record<string, unknown>;
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.filter((v): v is Json => Boolean(v) && typeof v === 'object') : []);

/** Reads a CVE record (format 5). The score of the vendor wins over the one added by CISA. */
export function parseRecord(id: string, record: unknown): Pick<CveInfo, 'title' | 'score' | 'severity' | 'rejected'> {
  const { cveMetadata, containers } = (record ?? {}) as { cveMetadata?: Json; containers?: { cna?: Json; adp?: unknown } };
  if (cveMetadata?.cveId !== id) throw new Error('Not the record that was asked for');
  const cna = containers?.cna ?? {};
  let score: number | null = null;
  for (const container of [cna, ...list(containers?.adp)]) {
    const metrics = list(container.metrics);
    for (const version of ['cvssV3_1', 'cvssV4_0', 'cvssV3_0', 'cvssV2_0']) {
      const value = metrics.map((metric) => (metric[version] as Json | undefined)?.baseScore).find((v) => typeof v === 'number');
      if (score === null && typeof value === 'number' && value >= 0 && value <= 10) score = value;
    }
  }
  const description = list(cna.descriptions).find((d) => String(d.lang).startsWith('en'))?.value;
  const title = typeof cna.title === 'string' ? cna.title : typeof description === 'string' ? description : '';
  return { title: title.replace(/\s+/g, ' ').trim().slice(0, 200), score, severity: score === null ? null : severityOf(score), rejected: cveMetadata.state === 'REJECTED' };
}

export class CveService {
  #dir: string;
  #options: CveOptions;
  #timeoutMs: () => number;
  #entries: Map<string, Entry> | undefined;
  #catalog: Catalog | undefined;
  #catalogTriedAt = 0;
  #catalogRunning: Promise<void> | undefined;
  /** Lookups run one after another, so two widgets never ask for the same id twice. */
  #queue: Promise<unknown> = Promise.resolve();

  constructor(cacheDir: string, timeoutMs: () => number, options: CveOptions = {}) {
    this.#dir = join(cacheDir, 'cve'); // a folder of its own: the feed cache deletes files it does not know
    this.#timeoutMs = timeoutMs;
    this.#options = options;
  }

  async get(ids: string[]): Promise<CveInfo[]> {
    const wanted = [...new Set(ids)].slice(0, MAX_CVES);
    if (!wanted.length) return [];
    const run = this.#queue.then(() => this.#update(wanted));
    this.#queue = run.catch(() => {});
    await Promise.all([run, this.#updateCatalog()]);
    return this.#answer(wanted);
  }

  /** Only what is known already, without asking anyone. */
  async peek(ids: string[]): Promise<CveInfo[]> {
    await this.#load();
    return this.#answer(ids);
  }

  #answer(ids: string[]): CveInfo[] {
    return ids.flatMap((id) => {
      const entry = this.#entries!.get(id);
      const exploited = this.#catalog ? Object.hasOwn(this.#catalog.ids, id) : null;
      if (!entry && !exploited) return [];
      const { title = '', score = null, severity = null, epss = null, rejected = false } = entry ?? {};
      return [{ id, title, score, severity, epss, rejected, exploited, ransomware: this.#catalog?.ids[id] === true }];
    });
  }

  async #json(url: string, maxBytes: number): Promise<{ status: number; body: unknown }> {
    const { status, body } = await safeFetch(url, {
      timeoutMs: this.#timeoutMs(),
      maxBytes,
      headers: { accept: 'application/json' },
      ...(this.#options.isAllowed ? { isAllowed: this.#options.isAllowed } : {}),
    });
    return { status, body: status === 200 ? (JSON.parse(body.toString('utf8')) as unknown) : null };
  }

  async #load(): Promise<Map<string, Entry>> {
    if (this.#entries) return this.#entries;
    const read = async (name: string): Promise<unknown> => {
      try {
        return JSON.parse(await readFile(join(this.#dir, name), 'utf8'));
      } catch {
        return null; // the cache is disposable
      }
    };
    const [details, catalog] = await Promise.all([read('details.json'), read('kev.json')]);
    const known = catalog as Catalog | null;
    if (known && typeof known.at === 'number' && known.ids && typeof known.ids === 'object') this.#catalog ??= known;
    this.#entries ??= new Map(list(details).map((entry) => [String(entry.id), entry as unknown as Entry]));
    return this.#entries;
  }

  async #save(name: string, data: unknown): Promise<void> {
    try {
      await mkdir(this.#dir, { recursive: true });
      await writeFileAtomic(join(this.#dir, name), JSON.stringify(data));
    } catch (error) {
      console.error('Could not write the CVE cache:', (error as Error).message);
    }
  }

  async #update(ids: string[]): Promise<void> {
    const entries = await this.#load();
    const now = Date.now();
    const due = ids.filter((id) => {
      const entry = entries.get(id);
      return !entry || now - entry.at >= (entry.partial ? RETRY_MS : FRESH_MS);
    });
    if (!due.length) return;

    const [records, scores] = await Promise.all([this.#records(due), this.#epss(due)]);
    for (const id of due) {
      const old = entries.get(id);
      const record = records.get(id);
      const epss = scores.get(id);
      entries.delete(id); // to the end, so the oldest are dropped first
      entries.set(id, {
        id,
        title: record?.title ?? old?.title ?? '',
        score: record ? record.score : (old?.score ?? null),
        severity: record ? record.severity : (old?.severity ?? null),
        rejected: record?.rejected ?? old?.rejected ?? false,
        epss: epss === undefined ? (old?.epss ?? null) : epss,
        at: now,
        partial: !record || epss === undefined,
      });
    }
    for (const id of entries.keys()) {
      if (entries.size <= MAX_ENTRIES) break;
      entries.delete(id);
    }
    await this.#save('details.json', [...entries.values()]);
  }

  /** Ids that are missing in the answer could not be asked for. */
  async #records(ids: string[]) {
    const found = new Map<string, ReturnType<typeof parseRecord>>();
    const waiting = [...ids];
    const worker = async () => {
      for (let id = waiting.shift(); id; id = waiting.shift()) {
        try {
          const { status, body } = await this.#json(`${this.#options.recordsUrl ?? RECORDS_URL}/${recordPath(id)}`, 5_000_000);
          if (status === 200) found.set(id, parseRecord(id, body));
          // Not published yet: nothing to show, and no reason to ask again soon.
          else if (status === 404) found.set(id, { title: '', score: null, severity: null, rejected: false });
        } catch {
          // Tried again after RETRY_MS.
        }
      }
    };
    await Promise.all(Array.from({ length: MAX_PARALLEL }, worker));
    return found;
  }

  /** Null means the source has no score for that id; ids that are missing could not be asked for. */
  async #epss(ids: string[]): Promise<Map<string, number | null>> {
    const found = new Map<string, number | null>();
    for (let i = 0; i < ids.length; i += EPSS_BATCH) {
      const batch = ids.slice(i, i + EPSS_BATCH);
      try {
        const { status, body } = await this.#json(`${this.#options.epssUrl ?? EPSS_URL}?limit=${EPSS_BATCH}&cve=${batch.join(',')}`, 1_000_000);
        if (status !== 200) continue;
        for (const id of batch) found.set(id, null);
        for (const row of list((body as Json).data)) {
          const value = Number(row.epss);
          if (found.has(String(row.cve)) && value >= 0 && value <= 1) found.set(String(row.cve), value);
        }
      } catch {
        // Tried again after RETRY_MS.
      }
    }
    return found;
  }

  #updateCatalog(): Promise<void> {
    this.#catalogRunning ??= (async () => {
      await this.#load();
      const now = Date.now();
      if ((this.#catalog && now - this.#catalog.at < KEV_FRESH_MS) || now - this.#catalogTriedAt < RETRY_MS) return;
      this.#catalogTriedAt = now;
      try {
        const { body } = await this.#json(this.#options.kevUrl ?? KEV_URL, 20_000_000);
        const rows = list((body as Json | null)?.vulnerabilities);
        if (!rows.length) return;
        this.#catalog = { at: now, ids: Object.fromEntries(rows.map((row) => [String(row.cveID), row.knownRansomwareCampaignUse === 'Known'])) };
        await this.#save('kev.json', this.#catalog);
      } catch {
        // Keeps the older catalog, if there is one.
      }
    })().finally(() => (this.#catalogRunning = undefined));
    return this.#catalogRunning;
  }
}
