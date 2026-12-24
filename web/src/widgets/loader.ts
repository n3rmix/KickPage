/** Loading and caching shared by the widgets that show live data from the server. */
import { toast } from '../dom.ts';

export interface Cached<T> {
  /** Settings this answer belongs to; other settings mean it has to be loaded again. */
  key: string;
  at: number;
  data?: T;
  failure?: string;
  busy?: boolean;
}

interface LoadOptions<T, C extends Cached<T>> {
  key: string;
  /** Answers younger than this are kept, unless forced. */
  maxAgeMs: number;
  force: boolean;
  request: () => Promise<T>;
  onData?: (entry: C, data: T) => void;
  paint: () => void;
}

export async function loadCached<T, C extends Cached<T>>(cache: Map<string, C>, id: string, options: LoadOptions<T, C>): Promise<void> {
  const { key, maxAgeMs, force, request, onData, paint } = options;
  let entry = cache.get(id);
  // With new settings, the old answer stays on screen until the new one is here.
  if (!entry || entry.key !== key) cache.set(id, (entry = { key, at: 0, data: entry?.data } as C));
  if (entry.busy || (!force && Date.now() - entry.at < maxAgeMs)) return;
  entry.busy = true;
  try {
    const data = await request();
    onData?.(entry, data);
    entry.data = data;
    entry.failure = undefined;
  } catch (error) {
    entry.failure = (error as Error).message;
    if (force) toast(entry.failure);
  }
  entry.busy = false;
  entry.at = Date.now();
  paint();
}
