/** Shared UI state and the single path for applying server responses. */
import { api, ApiError } from './api.ts';
import type { AppState } from './api.ts';
import { toast } from './dom.ts';

export const ui = {
  data: null as unknown as AppState,
  category: 'all',
  editing: false,
  /** True when the server asks for a password. */
  authRequired: false,
};

let render: () => void = () => {};
export const onRender = (fn: () => void) => (render = fn);
export const rerender = () => render();

export function setState(next: AppState): void {
  ui.data = next;
  if (ui.category !== 'all' && !next.categories.some((c) => c.id === ui.category)) ui.category = 'all';
  render();
}

export async function reload(): Promise<void> {
  setState(await api('GET', '/api/state'));
}

/** Runs a change, applies the returned state and reports failures. */
export async function change(method: string, path: string, body?: unknown, revision?: string): Promise<void> {
  try {
    setState(await api(method, path, body, revision));
  } catch (error) {
    toast((error as Error).message);
    if (error instanceof ApiError && error.status !== 0) await reload().catch(() => {});
  }
}
