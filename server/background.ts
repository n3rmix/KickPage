/** Custom background image: checks the file type and reads, writes or removes images in data/background. */
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ConfigStore } from './store.ts';

export const MAX_BACKGROUND_BYTES = 5 * 1024 * 1024;
export type BackgroundExt = 'png' | 'jpg' | 'gif' | 'webp';

export interface ImageKind {
  ext: BackgroundExt;
  mime: string;
}

const MIME: Record<BackgroundExt, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

/** Recognizes PNG, JPEG, GIF and WebP by their first bytes. SVG and other formats are refused. */
export function detectImage(data: Buffer): ImageKind | null {
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { ext: 'png', mime: MIME.png };
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return { ext: 'jpg', mime: MIME.jpg };
  if (data.length >= 6 && ['GIF87a', 'GIF89a'].includes(data.subarray(0, 6).toString('latin1'))) return { ext: 'gif', mime: MIME.gif };
  if (data.length >= 12 && data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP') {
    return { ext: 'webp', mime: MIME.webp };
  }
  return null;
}

/** The stored file name is derived from the content hash, so a new image gets a new URL. */
export function backgroundName(data: Buffer, ext: BackgroundExt): string {
  return `background-${createHash('sha256').update(data).digest('hex').slice(0, 12)}.${ext}`;
}

export function safeBackgroundName(name: string): string | null {
  return /^background-[a-f0-9]{12}\.(png|jpg|gif|webp)$/.test(name) ? name : null;
}

export function mimeOfBackground(name: string): string {
  const ext = name.split('.').pop() as BackgroundExt | undefined;
  return ext && ext in MIME ? MIME[ext] : 'application/octet-stream';
}

export async function writeBackground(store: ConfigStore, name: string, data: Buffer): Promise<void> {
  await mkdir(store.backgroundDir, { recursive: true });
  const path = join(store.backgroundDir, name);
  const tmp = join(store.backgroundDir, `.${name}.${randomBytes(4).toString('hex')}.tmp`);
  await writeFile(tmp, data, { mode: 0o644 });
  try {
    await rename(tmp, path);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

export async function removeBackground(store: ConfigStore, name: string): Promise<void> {
  if (safeBackgroundName(name)) await rm(join(store.backgroundDir, name), { force: true });
}

export async function readBackground(store: ConfigStore, name: string): Promise<Buffer | null> {
  const safe = safeBackgroundName(name);
  if (!safe) return null;
  return readFile(join(store.backgroundDir, safe)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

/** Removes every stored background image, except the files named in `keep`. */
export async function removeBackgroundFiles(store: ConfigStore, keep: string[] = []): Promise<void> {
  const names = await readdir(store.backgroundDir).catch(() => [] as string[]);
  const kept = new Set(keep);
  await Promise.all(names.filter((name) => !kept.has(name)).map((name) => rm(join(store.backgroundDir, name), { recursive: true, force: true })));
}

/** Used by restore: drops the current images and writes the ones from the backup, if any. */
export async function replaceBackground(store: ConfigStore, images: { name: string; data: Buffer }[]): Promise<void> {
  await removeBackgroundFiles(store);
  for (const image of images) await writeBackground(store, image.name, image.data);
}
