import { randomUUID } from 'node:crypto';
import { cp, lstat, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { replaceBackground } from './background.ts';
import { ReadState, SavedState } from './read-state.ts';
import type { ParsedBackup } from './restore.ts';
import { ConfigStore } from './store.ts';
import { TaskStore } from './tasks.ts';

// Never swap the mount point, backups, cache or the entire state directory.
// These names and their order also define the on-disk recovery journal.
const targets = ['config.yaml', 'categories.yaml', 'widgets.yaml', 'notes', 'tasks',
  'state/read.json', 'state/saved.json', 'background'];
const journal = (dir: string) => join(dir, '.restore-pending');

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

// Renaming the journal is the commit point. Never recursively delete a live
// journal: an interruption during cleanup must not initiate a partial rollback.
async function finish(dir: string): Promise<void> {
  const garbage = join(dir, '.restore-finished-' + randomUUID());
  await rename(journal(dir), garbage);
  await rm(garbage, { recursive: true, force: true }).catch(console.error);
}

/** Also safe to restart halfway through rollback. */
export async function recoverRestore(dir: string): Promise<void> {
  const work = journal(dir);
  if (!(await exists(work))) return;
  for (let i = targets.length - 1; i >= 0; i--) {
    const live = join(dir, targets[i]);
    const old = join(work, 'old-' + i);
    if (await exists(old)) {
      await rm(live, { recursive: true, force: true });
      await rename(old, live);
    } else if (await exists(join(work, 'absent-' + i))) {
      await rm(live, { recursive: true, force: true });
    }
  }
  await finish(dir);
}

async function stage(dir: string, next: string, backup: ParsedBackup): Promise<void> {
  const staged = new ConfigStore(next);
  await staged.init();
  // Keep unrelated files that the previous in-place restore left alone.
  for (const [folder, suffix] of [['notes', '.md'], ['tasks', '.json']]) {
    const source = join(dir, folder);
    if (!(await exists(source))) continue;
    for (const file of await readdir(source)) {
      if (!file.endsWith(suffix)) await cp(join(source, file), join(next, folder, file), { recursive: true });
    }
  }
  await staged.replaceAll(backup.raw, backup.notes);
  await new TaskStore(next).replace(backup.tasks);
  await new ReadState(staged.stateDir).replace(backup.read);
  await new SavedState(staged.stateDir).replace(backup.saved);
  await replaceBackground(staged, backup.backgrounds);
}

export class RecoveryRequired extends AggregateError {}

export async function restoreTransaction(store: ConfigStore, backup: ParsedBackup,
  verify: (staged: ConfigStore) => Promise<unknown>): Promise<void> {
  const dir = store.dir;
  const work = journal(dir);
  const next = join(work, 'next');
  await mkdir(work, { mode: 0o700 });
  try {
    await stage(dir, next, backup);
    await verify(new ConfigStore(next));
    for (const [i, name] of targets.entries()) {
      const live = join(dir, name);
      const replacement = join(next, name);
      if (await exists(live)) await rename(live, join(work, 'old-' + i));
      else await writeFile(join(work, 'absent-' + i), '', { flag: 'wx' });
      if (await exists(replacement)) await rename(replacement, live);
    }
    await store.refresh();
    if (store.error) throw new Error(store.error);
    await finish(dir);
  } catch (error) {
    try {
      await recoverRestore(dir);
      await store.refresh();
    } catch (rollback) {
      throw new RecoveryRequired([error, rollback], 'Restore rollback failed. Restart to retry recovery.');
    }
    throw error;
  }
}
