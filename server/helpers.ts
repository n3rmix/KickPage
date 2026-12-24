/** Small helpers shared by the API route modules. */
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { HttpError } from './errors.ts';
import { ALL_CATEGORY, ConfigError, ID_PATTERN, formatIssues } from './schema.ts';
import type { ConfigBundle, Widget } from './schema.ts';

export const idList = z.strictObject({ ids: z.array(z.string().regex(ID_PATTERN)).max(1000) });

export function parseBody<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const result = schema.safeParse(value);
  if (!result.success) throw new ConfigError(formatIssues('request', result.error));
  return result.data;
}

export function slugId(name: string, taken: string[]): string {
  const base =
    name
      .normalize('NFKD')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'item';
  let candidate = base;
  for (let n = 2; candidate === ALL_CATEGORY || taken.includes(candidate); n++) candidate = `${base}-${n}`;
  return candidate;
}

export const widgetId = (type: string) => `${type}-${randomBytes(4).toString('hex')}`;
export const nextOrder = (items: { order: number }[]) => Math.max(-1, ...items.map((i) => i.order)) + 1;
export const byOrder = <T extends { order: number }>(items: T[]) => [...items].sort((a, b) => a.order - b.order);
export const revisionOf = (request: { headers: Record<string, unknown> }) => (request.headers['x-revision'] as string | undefined) || undefined;

export function findWidget(data: ConfigBundle, id: string): Widget {
  const widget = data.widgets.find((w) => w.id === id);
  if (!widget) throw new HttpError(404, 'Widget not found');
  return widget;
}
