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

export async function api<T = AppState>(method: string, path: string, body?: unknown, revision?: string): Promise<T> {
  const headers: Record<string, string> = { 'x-kickpage': '1' };
  const isFile = body instanceof Blob;
  if (isFile) headers['content-type'] = body.type || 'application/octet-stream';
  else if (body !== undefined) headers['content-type'] = 'application/json';
  if (revision) headers['x-revision'] = revision;

  const response = await fetch(path, {
    method,
    headers,
    body: body === undefined ? undefined : isFile ? body : JSON.stringify(body),
    keepalive: method === 'PUT' && path.startsWith('/api/notes/'),
  }).catch(() => {
    throw new ApiError(0, 'Cannot reach the KickPage server');
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401 && path !== '/api/login') onUnauthorized();
  if (!response.ok) throw new ApiError(response.status, data.error ?? `HTTP ${response.status}`);
  return data as T;
}
