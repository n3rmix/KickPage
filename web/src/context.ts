/** Shared UI state and the single path for applying server responses. */
import { api, ApiError } from './api.ts';
import type { AppState } from './api.ts';
import { toast } from './dom.ts';

export const ui = {
  data: null as unknown as AppState,
  category: 'all',
  editing: false,
  /** Text in the quick filter for widgets and bookmarks. */
  filter: '',
  /** True when the server asks for a password. */
  authRequired: false,
};

let render: () => void = () => {};
export const onRender = (fn: () => void) => (render = fn);
export const rerender = () => render();

let renderWidget: (id: string) => void = () => {};
export const onRenderWidget = (fn: (id: string) => void) => (renderWidget = fn);
/** Redraws one card. Use it when something changed that is not part of the configuration. */
export const rerenderWidget = (id: string) => renderWidget(id);

let reset: () => void = () => {};
export const onReset = (fn: () => void) => (reset = fn);
/** Forgets everything loaded for the widgets, so the next render asks the server again. */
export const resetCaches = () => reset();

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

/** Runs a change and shows a toast with an Undo button that runs the reverse change. */
export async function undoable(message: string, run: () => Promise<AppState>, undo: () => Promise<AppState>): Promise<void> {
  try {
    setState(await run());
    toast(message, {
      label: 'Undo',
      run: () => {
        void undo()
          .then((next) => {
            setState(next);
            toast('Restored');
          })
          .catch((error: Error) => toast(`Could not undo: ${error.message}`));
      },
    });
  } catch (error) {
    toast((error as Error).message);
  }
}
