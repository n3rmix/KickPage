/** File-backed configuration store. The YAML files on disk are the source of truth. */
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { writeFileAtomic } from './atomic.ts';
import { HttpError } from './errors.ts';
import { ConfigError, validateBundle } from './schema.ts';
import type { ConfigBundle } from './schema.ts';

const FILES = { settings: 'config.yaml', categories: 'categories.yaml', widgets: 'widgets.yaml' } as const;
type Section = keyof typeof FILES;
const SECTIONS = Object.keys(FILES) as Section[];

const HEADER =
  '# Managed by KickPage. Hand edits are welcome (press "Reload config" or just wait a few seconds).\n' +
  '# Note: comments in this file are not kept when the UI saves it.\n';

const DEFAULTS: Record<Section, unknown> = {
  settings: {},
  categories: { categories: [{ id: 'home', name: 'Home', icon: '🏠', color: 'orange', order: 0 }] },
  widgets: { widgets: [] },
};

function toDocument(section: Section, bundle: ConfigBundle): unknown {
  if (section === 'settings') return bundle.settings;
  if (section === 'categories') return { categories: bundle.categories };
  return { widgets: bundle.widgets };
}

const serialize = (document: unknown) => HEADER + stringify(document, { lineWidth: 100 });
const hashOf = (texts: string[]) => createHash('sha256').update(texts.join('\u0000')).digest('hex').slice(0, 16);

export class ConfigStore {
  readonly dir: string;
  readonly notesDir: string;
  readonly cacheDir: string;
  /** Small pieces of your own state, such as read markers. Included in backups. */
  readonly stateDir: string;
  /** Uploaded background image (one file; the name is in settings.background_image). */
  readonly backgroundDir: string;
  /** Set when the files on disk are invalid; the last good config stays in use. */
  error: string | null = null;
  revision = '';

  #data: ConfigBundle | null = null;
  #seenHash = '';
  #queue: Promise<unknown> = Promise.resolve();

  constructor(dir: string) {
    this.dir = dir;
    this.notesDir = join(dir, 'notes');
    this.cacheDir = join(dir, 'cache');
    this.stateDir = join(dir, 'state');
    this.backgroundDir = join(dir, 'background');
  }

  get data(): ConfigBundle {
    if (!this.#data) throw new Error('ConfigStore.init() has not run');
    return this.#data;
  }

  /** Creates missing files, then loads. Throws if the existing files are invalid. */
  async init(): Promise<void> {
    await mkdir(this.notesDir, { recursive: true });
    await mkdir(this.cacheDir, { recursive: true });
    await mkdir(this.stateDir, { recursive: true });
    await mkdir(this.backgroundDir, { recursive: true });
    for (const section of SECTIONS) {
      const path = join(this.dir, FILES[section]);
      try {
        await readFile(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        await writeFileAtomic(path, serialize(DEFAULTS[section]));
      }
    }
    await this.#sync();
    if (this.error) throw new ConfigError(this.error.split('\n'));
  }

  /** Picks up edits made to the files on disk. */
  refresh(): Promise<void> {
    return this.#enqueue(() => this.#sync());
  }

  /**
   * Applies a change to a copy of the latest on-disk config, validates it and saves it.
   * Pass expectedRevision for edits that replace values the caller read earlier.
   */
  mutate<T>(change: (draft: ConfigBundle) => T, expectedRevision?: string): Promise<T> {
    return this.#enqueue(async () => {
      await this.#sync();
      if (this.error) {
        throw new HttpError(409, `Fix the config files before saving from the UI:\n${this.error}`);
      }
      if (expectedRevision && expectedRevision !== this.revision) {
        throw new HttpError(409, 'The configuration changed in the meantime. It has been reloaded; please retry.');
      }

      const draft = structuredClone(this.data);
      const result = change(draft);
      const next = validateBundle({
        settings: draft.settings,
        categories: { categories: draft.categories },
        widgets: { widgets: draft.widgets },
      });

      const changed = SECTIONS.filter(
        (s) => JSON.stringify(toDocument(s, next)) !== JSON.stringify(toDocument(s, this.data)),
      );
      // Order the writes so a crash between two files still leaves valid cross-references.
      const removesCategory = this.data.categories.some((c) => !next.categories.some((n) => n.id === c.id));
      const sequence: Section[] = removesCategory
        ? ['settings', 'widgets', 'categories']
        : ['categories', 'widgets', 'settings'];
      for (const section of sequence.filter((s) => changed.includes(s))) {
        await writeFileAtomic(join(this.dir, FILES[section]), serialize(toDocument(section, next)));
      }

      this.#data = next;
      this.#seenHash = this.revision = hashOf(await this.#readAll());
      return result;
    });
  }

  /**
   * Replaces the configuration and every note, as when restoring a backup. Nothing is written unless the new
   * configuration is valid. Works even while the files on disk are broken.
   */
  replaceAll(raw: { settings: unknown; categories: unknown; widgets: unknown }, notes: Map<string, string>): Promise<ConfigBundle> {
    return this.#enqueue(async () => {
      const next = validateBundle(raw);
      await mkdir(this.notesDir, { recursive: true });
      for (const name of await readdir(this.notesDir)) {
        if (name.endsWith('.md') && !notes.has(name.slice(0, -3))) await rm(join(this.notesDir, name), { force: true });
      }
      for (const [id, text] of notes) await writeFileAtomic(join(this.notesDir, `${id}.md`), text);
      for (const section of ['categories', 'widgets', 'settings'] as const) {
        await writeFileAtomic(join(this.dir, FILES[section]), serialize(toDocument(section, next)));
      }
      this.#data = next;
      this.error = null;
      this.#seenHash = this.revision = hashOf(await this.#readAll());
      return next;
    });
  }

  #enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(task, task);
    this.#queue = run.catch(() => {});
    return run;
  }

  #readAll(): Promise<string[]> {
    return Promise.all(
      SECTIONS.map((s) =>
        readFile(join(this.dir, FILES[s]), 'utf8').catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return '';
          throw error;
        }),
      ),
    );
  }

  async #sync(): Promise<void> {
    const texts = await this.#readAll();
    const hash = hashOf(texts);
    if (hash === this.#seenHash) return;

    try {
      const issues: string[] = [];
      const documents = SECTIONS.map((section, i) => {
        if (!texts[i].trim()) {
          issues.push(`${FILES[section]}: file is missing or empty`);
          return undefined;
        }
        try {
          return parse(texts[i]) as unknown;
        } catch (error) {
          issues.push(`${FILES[section]}: ${(error as Error).message}`);
          return undefined;
        }
      });
      if (issues.length) throw new ConfigError(issues);
      const [settings, categories, widgets] = documents;
      this.#data = validateBundle({ settings, categories, widgets });
      this.revision = hash;
      this.error = null;
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      this.error = error.message;
    }
    this.#seenHash = hash;
  }
}
