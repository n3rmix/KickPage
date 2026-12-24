/**
 * Keeps your data out of the source tree. Everything you create lives in one folder (default ./data) that git
 * ignores, so updating the code can never overwrite it. A first start fills it from config.example/.
 */
import { cp, mkdir, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { recoverRestore } from './restore-transaction.ts';

const exists = (path: string) => stat(path).then(() => true, () => false);

export interface DataDirOptions {
  dir: string;
  /** Sample files copied in when the folder has no configuration yet. */
  exampleDir: string;
  /** Folder used by earlier versions (./config). Copied once, only when `dir` is the default. */
  legacyDir?: string;
}

/** Returns a line describing what was done, if anything. */
export async function prepareDataDir({ dir, exampleDir, legacyDir }: DataDirOptions): Promise<string | null> {
  if (!(await exists(dir))) {
    if (legacyDir && (await exists(join(legacyDir, 'widgets.yaml')))) {
      await cp(legacyDir, dir, { recursive: true, errorOnExist: true, force: false });
      return `Copied your existing configuration from ${legacyDir} to ${dir}. The old folder is no longer used.`;
    }
  }
  await mkdir(dir, { recursive: true });
  await recoverRestore(dir);
  const hasConfig = (await readdir(dir)).some((name) => name.endsWith('.yaml'));
  if (!hasConfig && (await exists(exampleDir))) {
    await cp(exampleDir, dir, { recursive: true, errorOnExist: false, force: false });
    return `Created a starter configuration in ${dir}.`;
  }
  return null;
}
