import type { Category, Settings, Widget } from '../../server/schema.ts';

export interface AppState {
  settings: Settings;
  categories: Category[];
  widgets: Widget[];
  revision: string;
  config_error: string | null;
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

let onUnauthorized: () => void = () => {};
export const setUnauthorizedHandler = (handler: () => void) => (onUnauthorized = handler);

// Browsers refuse keepalive requests once the bodies in flight pass 64 KiB together, so larger ones go out normally.
const KEEPALIVE_BUDGET = 60_000;
let keepaliveBytes = 0;

/** `leaving`: the page is being closed, so ask the browser to finish the request anyway. */
export async function api<T = AppState>(method: string, path: string, body?: unknown, revision?: string, leaving = false): Promise<T> {
  const headers: Record<string, string> = { 'x-kickpage': '1' };
  const isFile = body instanceof Blob;
  if (isFile) headers['content-type'] = body.type || 'application/octet-stream';
  else if (body !== undefined) headers['content-type'] = 'application/json';
  if (revision) headers['x-revision'] = revision;

  const payload = body === undefined ? undefined : isFile ? body : JSON.stringify(body);
  const bytes = leaving && payload !== undefined ? new Blob([payload]).size : 0;
  const keepalive = leaving && keepaliveBytes + bytes <= KEEPALIVE_BUDGET;
  if (keepalive) keepaliveBytes += bytes;

  const response = await fetch(path, {
    method,
    headers,
    body: payload,
    keepalive,
  })
    .catch(() => {
      throw new ApiError(0, 'Cannot reach the KickPage server');
    })
    .finally(() => {
      if (keepalive) keepaliveBytes -= bytes;
    });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401 && path !== '/api/login') onUnauthorized();
  if (!response.ok) throw new ApiError(response.status, data.error ?? `HTTP ${response.status}`);
  return data as T;
}
