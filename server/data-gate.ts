import { HttpError } from './errors.ts';
import { RecoveryRequired } from './restore-transaction.ts';

/** Ordinary requests run concurrently. A snapshot or restore waits for earlier
 * handlers and holds later ones until the complete operation has settled. */
export class DataGate {
  #barrier: Promise<void> = Promise.resolve();
  #active = new Set<Promise<void>>();
  #blocked = false;

  run<T>(exclusive: boolean, task: () => T | Promise<T>): Promise<T> {
    const ready = exclusive ? Promise.all([this.#barrier, ...this.#active]) : this.#barrier;
    const result = ready.then(async () => {
      if (this.#blocked) throw new HttpError(503, 'Restart required to recover an interrupted restore.');
      try {
        return await task();
      } catch (error) {
        if (error instanceof RecoveryRequired) this.#blocked = true;
        throw error;
      }
    });
    const done = result.then(() => {}, () => {});
    if (exclusive) this.#barrier = done;
    else {
      this.#active.add(done);
      void done.then(() => this.#active.delete(done));
    }
    return result;
  }
}
