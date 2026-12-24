/** Reads a backup zip (see /api/backup) and checks it before anything on disk is touched. */
import { parse } from 'yaml';
import { detectImage } from './background.ts';
import { HttpError } from './errors.ts';
import { ConfigError, ID_PATTERN, validateBundle } from './schema.ts';
import type { ConfigBundle } from './schema.ts';
import type { ReadData, SavedData, SavedEntry } from './read-state.ts';
import { parseTasks } from './tasks.ts';
import type { Task } from './tasks.ts';
import { ZipError, readZip } from './zip.ts';

import { BACKUP_LIMITS, MAX_BACKUP_BYTES } from './backup-limits.ts';
const MAX_NOTE_CHARS = 200_000; // same limit as saving a note
const YAML_FILES = ['config.yaml', 'categories.yaml', 'widgets.yaml'] as const;

export interface ParsedBackup {
  raw: { settings: unknown; categories: unknown; widgets: unknown };
  bundle: ConfigBundle;
  notes: Map<string, string>;
  /** Tasks by widget. */
  tasks: Map<string, Task[]>;
  /** null when the backup has no read markers. */
  read: ReadData | null;
  /** null when the backup has no saved articles. */
  saved: SavedData | null;
  /** The background images from the backup that are present and valid (dark slot and optional light slot). */
  backgrounds: { name: string; data: Buffer }[];
  /** Files in the zip that were not used. */
  ignored: string[];
}

function cleanReadData(value: unknown): ReadData {
  const result: ReadData = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ConfigError(['state/read.json: expected an object']);
  for (const [widget, keys] of Object.entries(value)) {
    if (!ID_PATTERN.test(widget) || !keys || typeof keys !== 'object' || Array.isArray(keys)) continue;
    const entries = Object.entries(keys as Record<string, unknown>).flatMap(([key, at]): [string, number][] =>
      key.length <= 300 && typeof at === 'number' && Number.isFinite(at) ? [[key, at]] : [],
    );
    if (entries.length) result[widget] = Object.fromEntries(entries.slice(0, 5000));
  }
  return result;
}

function cleanSavedData(value: unknown): SavedData {
  const result: SavedData = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ConfigError(['state/saved.json: expected an object']);
  for (const [widget, entries] of Object.entries(value)) {
    if (!ID_PATTERN.test(widget) || !entries || typeof entries !== 'object' || Array.isArray(entries)) continue;
    const clean: Record<string, SavedEntry> = {};
    for (const [key, raw] of Object.entries(entries as Record<string, unknown>)) {
      if (key.length > 300 || !raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const entry = raw as Record<string, unknown>;
      const title = typeof entry.title === 'string' ? entry.title.slice(0, 300) : '';
      const link = typeof entry.link === 'string' && /^https?:\/\//i.test(entry.link) ? entry.link.slice(0, 2048) : '';
      const source = typeof entry.source === 'string' ? entry.source.slice(0, 120) : '';
      const savedAt = typeof entry.saved_at === 'number' && Number.isFinite(entry.saved_at) ? entry.saved_at : Date.now();
      if (title) clean[key] = { key, title, link, source, saved_at: savedAt };
    }
    if (Object.keys(clean).length) result[widget] = clean;
  }
  return result;
}

export function parseBackup(zip: Buffer): ParsedBackup {
  if (zip.length > MAX_BACKUP_BYTES) throw new HttpError(413, 'Backup exceeds 25 MiB compressed.');
  let entries;
  try {
    entries = readZip(zip, BACKUP_LIMITS);
  } catch (error) {
    if (error instanceof ZipError) throw new HttpError(400, error.message);
    throw error;
  }
  const files = new Map(entries.map((e) => [e.name.replace(/\\/g, '/').replace(/^\.\//, ''), e.data]));

  // A zip made by archiving the data folder itself has everything under one top-level folder.
  const anchor = [...files.keys()].find((name) => /^([^/]+\/)?widgets\.yaml$/.test(name));
  const prefix = anchor ? anchor.slice(0, -'widgets.yaml'.length) : '';
  const used = new Set<string>();
  const take = (name: string) => {
    used.add(prefix + name);
    return files.get(prefix + name);
  };

  const missing = YAML_FILES.filter((name) => !files.has(prefix + name));
  if (missing.length) {
    throw new HttpError(400, `This does not look like a KickPage backup (missing ${missing.join(', ')}). Use a file from Data → Export all data.`);
  }

  const issues: string[] = [];
  const documents = YAML_FILES.map((name) => {
    try {
      return parse(take(name)!.toString('utf8')) as unknown;
    } catch (error) {
      issues.push(`${name}: ${(error as Error).message}`);
      return undefined;
    }
  });
  if (issues.length) throw new ConfigError(issues);
  const raw = { settings: documents[0], categories: documents[1], widgets: documents[2] };
  const bundle = validateBundle(raw); // throws ConfigError with readable messages

  const notes = new Map<string, string>();
  for (const name of files.keys()) {
    const match = name.startsWith(`${prefix}notes/`) && /^notes\/([^/]+)\.md$/.exec(name.slice(prefix.length));
    if (!match || !ID_PATTERN.test(match[1])) continue;
    const text = take(`notes/${match[1]}.md`)!.toString('utf8');
    if (text.length > MAX_NOTE_CHARS) throw new HttpError(400, `The note "${match[1]}" is too long (more than ${MAX_NOTE_CHARS} characters).`);
    notes.set(match[1], text);
  }

  const tasks = new Map<string, Task[]>();
  for (const name of files.keys()) {
    const match = name.startsWith(`${prefix}tasks/`) && /^tasks\/([^/]+)\.json$/.exec(name.slice(prefix.length));
    if (!match || !ID_PATTERN.test(match[1])) continue;
    try {
      tasks.set(match[1], parseTasks(take(`tasks/${match[1]}.json`)!.toString('utf8')));
    } catch (error) {
      throw new ConfigError([`tasks/${match[1]}.json: ${(error as Error).message}`]);
    }
  }

  let read: ReadData | null = null;
  const readFile = take('state/read.json');
  if (readFile) {
    try {
      read = cleanReadData(JSON.parse(readFile.toString('utf8')));
    } catch (error) {
      if (error instanceof ConfigError) throw error;
      throw new ConfigError(['state/read.json: not valid JSON']);
    }
  }

  let saved: SavedData | null = null;
  const savedFile = take('state/saved.json');
  if (savedFile) {
    try {
      saved = cleanSavedData(JSON.parse(savedFile.toString('utf8')));
    } catch (error) {
      if (error instanceof ConfigError) throw error;
      throw new ConfigError(['state/saved.json: not valid JSON']);
    }
  }

  // Background images are optional. If a setting points to a missing or broken file, clear that setting.
  const backgrounds: { name: string; data: Buffer }[] = [];
  const seenBackgrounds = new Map<string, Buffer>();
  for (const key of ['background_image', 'background_image_light'] as const) {
    const name = bundle.settings[key];
    if (!name) continue;
    const data = seenBackgrounds.get(name) ?? take(`background/${name}`);
    const kind = data ? detectImage(data) : null;
    if (data && kind && name.endsWith(`.${kind.ext}`)) {
      if (!seenBackgrounds.has(name)) backgrounds.push({ name, data });
      seenBackgrounds.set(name, data);
    } else {
      (raw.settings as Record<string, unknown>)[key] = '';
    }
  }

  const ignored = [...files.keys()].filter((name) => !used.has(name)).slice(0, 20);
  return { raw, bundle, notes, tasks, read, saved, backgrounds, ignored };
}
