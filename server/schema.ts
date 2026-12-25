/** Zod schemas for every file in ./config. The frontend imports the types only. */
import { z } from 'zod';
import { NEWS_CATEGORIES, NEWS_LANGUAGES } from './news-options.ts';
import { regexProblem } from './regex.ts';

export const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const ALL_CATEGORY = 'all';
export const THEMES = ['dark', 'light', 'system', 'ember', 'aurora', 'paper', 'neon', 'retro-terminal'] as const;
export const ACCENTS = ['green', 'amber', 'cyan'] as const;
export const CATEGORY_COLORS = ['orange', 'amber', 'green', 'blue', 'purple', 'pink', 'red', 'gray'] as const;
/** The order in which categories get a color of their own. */
const AUTO_COLORS = ['orange', 'blue', 'green', 'purple', 'pink', 'amber', 'red', 'gray'] as const;

/** A color that is not used yet, or the least used one. */
export function freeColor(used: string[]): (typeof CATEGORY_COLORS)[number] {
  const count = (color: string) => used.filter((other) => other === color).length;
  return [...AUTO_COLORS].sort((a, b) => count(a) - count(b))[0];
}

export const WIDGET_TYPES = ['bookmarks', 'rss', 'search', 'notes', 'status', 'openrouter', 'briefing', 'calendar', 'tasks', 'weather', 'news'] as const;
export const MAX_CALENDARS = 10;
export const MAX_CALENDAR_DAYS = 90;

const SAFE_LINK_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'ftp:', 'ssh:']);

function protocolOf(value: string): string | null {
  try {
    return new URL(value).protocol;
  } catch {
    return null;
  }
}

export const isSafeLinkUrl = (value: string) => SAFE_LINK_PROTOCOLS.has(protocolOf(value) ?? '');
const isHttp = (v: string) => ['http:', 'https:'].includes(protocolOf(v) ?? '');

const id = z.string().regex(ID_PATTERN, 'use lowercase letters, digits, "-" or "_" (max 64)');
const linkUrl = z
  .string()
  .trim()
  .max(2048)
  .refine((v) => SAFE_LINK_PROTOCOLS.has(protocolOf(v) ?? ''), 'must be an http, https, mailto, ftp or ssh URL');
const httpUrl = z.string().trim().max(2048).refine(isHttp, 'must be an http:// or https:// URL');
const order = z.number().int().default(0);

export const ruleSchema = z
  .strictObject({
    match: z.string().trim().min(1).max(200),
    regex: z.boolean().default(false),
    action: z.enum(['highlight', 'hide']).default('highlight'),
    label: z.string().trim().max(40).default(''),
  })
  .superRefine((rule, context) => {
    const problem = rule.regex ? regexProblem(rule.match) : null;
    if (problem) context.addIssue({ code: 'custom', path: ['match'], message: problem });
  });

const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const workspace = z.strictObject({
  id: id.refine((s) => !['off', 'auto'].includes(s)), name: z.string().trim().min(1).max(60),
  widgets: z.array(id).min(1).max(300).refine((ids) => new Set(ids).size === ids.length, 'Duplicate widget'),
  folded: z.array(id).max(300).default([]),
  widths: z.record(id, z.number().int().min(1).max(3)).default({}),
  theme: z.union([z.enum(THEMES), z.literal('')]).default(''),
  automatic: z.boolean().default(false),
  days: z.array(z.number().int().min(0).max(6)).min(1).max(7).default([1,2,3,4,5,6,0]),
  start: clock.default('00:00'), end: clock.default('00:00'),
  event: z.string().trim().max(100).default(''),
});
export type Workspace = z.infer<typeof workspace>;

export const settingsSchema = z.strictObject({
  workspaces: z.array(workspace).max(30).refine((list) =>
    new Set(list.map((w) => w.id)).size === list.length &&
    new Set(list.map((w) => w.name.toLowerCase())).size === list.length, 'Workspace names and IDs must be unique').default([]),
  title: z.string().trim().min(1).max(80).default('KickPage'),
  theme: z.enum(THEMES).default('dark'),
  terminal_accent: z.enum(ACCENTS).default('green'),
  scanlines: z.boolean().default(true),
  show_favicons: z.boolean().default(true),
  /** Image file in data/background, set by uploading one in Settings; empty means none. Used in dark themes, and in light themes when no light image is set. */
  background_image: z
    .string()
    .regex(/^(|background-[a-f0-9]{12}\.(png|jpg|gif|webp))$/, 'must be empty or a background file name')
    .default(''),
  /** Optional image for light themes (Light, and System when the system uses light mode). */
  background_image_light: z
    .string()
    .regex(/^(|background-[a-f0-9]{12}\.(png|jpg|gif|webp))$/, 'must be empty or a background file name')
    .default(''),
  /** Percent of the page color laid over the background image: 0 shows the picture, 100 hides it. */
  background_dim: z.number().int().min(0).max(100).default(72),
  /** Percent of blur on the background image: 0 keeps it sharp, 100 makes it very soft. */
  background_blur: z.number().int().min(0).max(100).default(0),
  /** Percent opacity of the dashboard cards: 100 keeps them solid, lower lets the background image show through. */
  card_opacity: z.number().int().min(0).max(100).default(100),
  default_category: id.default(ALL_CATEGORY),
  rss_refresh_minutes: z.number().int().min(1).max(10080).default(30),
  http_timeout_seconds: z.number().int().min(1).max(120).default(10),
  /** Look up CVE ids found in articles at the CVE Program, FIRST (EPSS) and CISA (KEV). */
  cve_details: z.boolean().default(true),
  /** Watchlist rules that apply to every RSS widget, before its own rules. */
  watchlist_rules: z.array(ruleSchema).max(50).default([]),
});

export const categorySchema = z.strictObject({
  id: id.refine((v) => v !== ALL_CATEGORY, '"all" is reserved for the built-in view'),
  name: z.string().trim().min(1).max(60),
  icon: z.string().max(16).default(''),
  /** Left out: chosen by KickPage, a different one for each category. */
  color: z.enum(CATEGORY_COLORS).optional(),
  order,
});

export const bookmarkSchema = z.strictObject({
  title: z.string().trim().min(1).max(120),
  url: linkUrl,
  description: z.string().max(300).default(''),
  icon: z.string().max(2048).default(''),
});

export const feedSchema = z.strictObject({
  name: z.string().trim().min(1).max(120),
  feed_url: httpUrl,
  max_items: z.number().int().min(1).max(50).default(8),
  refresh_interval_override: z.number().int().min(1).max(10080).optional(),
});

const widgetBase = {
  id,
  title: z.string().trim().min(1).max(120),
  category_id: id,
  order,
  span: z.number().int().min(1).max(3).default(1),
};

const bookmarksSettings = z.strictObject({
  links: z.array(bookmarkSchema).max(500).default([]),
  /** A list with descriptions, or a grid of icons. */
  layout: z.enum(['list', 'grid']).default('list'),
});
const rssSettings = z.strictObject({
  feeds: z.array(feedSchema).max(100).default([]),
  rules: z.array(ruleSchema).max(50).default([]),
  hide_read: z.boolean().default(false),
  /** Show articles of different feeds about the same story as one entry. */
  group_stories: z.boolean().default(true),
});
const searchUrl = z
  .string()
  .trim()
  .max(2048)
  .refine((v) => isHttp(v) && v.includes('%s'), 'must be an http(s) URL containing %s');

/** A search shortcut: a prefix word ("gh fastify") or a pattern the whole query must match (a CVE id). */
export const routeSchema = z
  .strictObject({
    name: z.string().trim().max(40).default(''),
    prefix: z
      .string()
      .trim()
      .regex(/^[a-z0-9!@#$%&*_.+-]{1,12}$/i, 'use 1 to 12 letters, digits or symbols, without spaces')
      .optional(),
    pattern: z.string().trim().min(1).max(200).optional(),
    transform: z.enum(['none', 'upper', 'lower']).default('none'),
    url_template: searchUrl,
  })
  .superRefine((route, context) => {
    if ((route.prefix === undefined) === (route.pattern === undefined)) {
      context.addIssue({ code: 'custom', message: 'give either a prefix or a pattern, not both and not neither' });
    }
    const problem = route.pattern === undefined ? null : regexProblem(route.pattern);
    if (problem) context.addIssue({ code: 'custom', path: ['pattern'], message: problem });
  });

const searchSettings = z.strictObject({
  url_template: searchUrl.default('https://duckduckgo.com/?q=%s'),
  placeholder: z.string().max(80).default('Search the web'),
  routes: z.array(routeSchema).max(50).default([]),
});
const notesSettings = z.strictObject({});

const hostName = z
  .string()
  .trim()
  .min(1)
  .max(253)
  .regex(/^([a-z0-9]([a-z0-9.-]*[a-z0-9])?|[0-9a-f:]+)$/i, 'must be a host name or an IP address');
const checkBase = { name: z.string().trim().min(1).max(60), timeout_seconds: z.number().int().min(1).max(30).default(5) };

export const checkSchema = z.discriminatedUnion('type', [
  z.strictObject({
    ...checkBase,
    type: z.literal('http'),
    url: httpUrl,
    /** Status codes that count as up. Default: 200 to 399. */
    expect_status: z.array(z.number().int().min(100).max(599)).max(20).optional(),
    insecure_tls: z.boolean().default(false),
  }),
  z.strictObject({ ...checkBase, type: z.literal('tcp'), host: hostName, port: z.number().int().min(1).max(65535) }),
]);

const statusSettings = z.strictObject({
  interval_seconds: z.number().int().min(10).max(3600).default(60),
  checks: z.array(checkSchema).max(100).default([]),
});

// Credits refresh every 60 seconds, so there are no settings. Old configs may still have interval_minutes; it is ignored.
const openrouterSettings = z.preprocess((value) => {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const { interval_minutes: _ignored, ...rest } = value as Record<string, unknown>;
    return rest;
  }
  return value;
}, z.strictObject({}));

function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

const briefingSettings = z.strictObject({
  /** Write one every day at `time`. Off by default, because it sends article texts out and costs money. */
  automatic: z.boolean().default(false),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'must be a time like 07:00').default('07:00'),
  /** IANA name such as Europe/Berlin. Empty uses the zone of the server. */
  time_zone: z.string().max(60).refine((v) => !v || isTimeZone(v), 'must be a time zone like Europe/Berlin').default(''),
  /** Only RSS widgets of this category. Empty uses all of them. */
  from_category: z.union([z.literal(''), id]).default(''),
  model: z.string().trim().regex(/^~?[a-z0-9][\w.-]*\/[\w.:-]{1,100}$/i, 'must be an OpenRouter model id like vendor/model').default('anthropic/claude-haiku-5.5'),
  stories: z.number().int().min(1).max(10).default(5),
  language: z.string().trim().min(1).max(40).default('English'),
  daily_budget_usd: z.number().min(0.01).max(20).default(0.1),
});

const calendarSettings = z.strictObject({
  /** Which calendars to show. Their secret addresses are in state/calendars.json, under the same id. */
  calendars: z.array(z.strictObject({ id, name: z.string().trim().min(1).max(60), color: z.enum(CATEGORY_COLORS).default('blue') })).max(MAX_CALENDARS).default([]),
  /** How far to look ahead. */
  days: z.number().int().min(1).max(MAX_CALENDAR_DAYS).default(14),
  max_events: z.number().int().min(1).max(50).default(10),
});

/** The tasks themselves are in tasks/<widget id>.json. */
const taskSettings = z.strictObject({
  /** manual: the order you drag them into. due: earliest date first. */
  sort: z.enum(['manual', 'due']).default('manual'),
});

const weatherSettings = z.strictObject({
  place: z
    .strictObject({ name: z.string().trim().min(1).max(100), region: z.string().max(200).default(''), latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180) })
    .nullable()
    .default(null),
  units: z.enum(['metric', 'imperial']).default('metric'),
  days: z.number().int().min(1).max(7).default(5),
});

/** NewsAPI. The key is in state/newsapi.json. */
const newsSettings = z
  .strictObject({
    /** headlines: top headlines, which NewsAPI offers for the US only. search: articles about `query` from everywhere. */
    mode: z.enum(['headlines', 'search']).default('headlines'),
    category: z.enum(NEWS_CATEGORIES).default('general'),
    query: z.string().trim().max(500).default(''),
    language: z.union([z.literal(''), z.enum(NEWS_LANGUAGES)]).default('en'),
    sort: z.enum(['publishedAt', 'relevancy', 'popularity']).default('publishedAt'),
    max_articles: z.number().int().min(1).max(50).default(10),
    /** A free key allows 100 requests a day. */
    refresh_minutes: z.number().int().min(15).max(1440).default(60),
  })
  .refine((settings) => settings.mode !== 'search' || settings.query, { message: 'A search needs words to search for', path: ['query'] });

export const widgetSchema = z.discriminatedUnion('type', [
  z.strictObject({ ...widgetBase, type: z.literal('bookmarks'), settings: bookmarksSettings.prefault({}) }),
  z.strictObject({ ...widgetBase, type: z.literal('rss'), settings: rssSettings.prefault({}) }),
  z.strictObject({ ...widgetBase, type: z.literal('search'), settings: searchSettings.prefault({}) }),
  z.strictObject({ ...widgetBase, type: z.literal('notes'), settings: notesSettings.prefault({}) }),
  z.strictObject({ ...widgetBase, type: z.literal('status'), settings: statusSettings.prefault({}) }),
  z.strictObject({ ...widgetBase, type: z.literal('openrouter'), settings: openrouterSettings.prefault({}) }),
  z.strictObject({ ...widgetBase, type: z.literal('briefing'), settings: briefingSettings.prefault({}) }),
  z.strictObject({ ...widgetBase, type: z.literal('calendar'), settings: calendarSettings.prefault({}) }),
  z.strictObject({ ...widgetBase, type: z.literal('tasks'), settings: taskSettings.prefault({}) }),
  z.strictObject({ ...widgetBase, type: z.literal('weather'), settings: weatherSettings.prefault({}) }),
  z.strictObject({ ...widgetBase, type: z.literal('news'), settings: newsSettings.prefault({}) }),
]);

export const categoriesFileSchema = z.strictObject({ categories: z.array(categorySchema).min(1).max(50) });
export const widgetsFileSchema = z.strictObject({ widgets: z.array(widgetSchema).max(300).default([]) });

export type Settings = z.infer<typeof settingsSchema>;
export type Category = z.infer<typeof categorySchema> & { color: (typeof CATEGORY_COLORS)[number] };
export type Widget = z.infer<typeof widgetSchema>;
export type WidgetType = Widget['type'];
export type Bookmark = z.infer<typeof bookmarkSchema>;
export type Feed = z.infer<typeof feedSchema>;
export type Rule = z.infer<typeof ruleSchema>;
export type Route = z.infer<typeof routeSchema>;
export type Check = z.infer<typeof checkSchema>;

export interface ConfigBundle {
  settings: Settings;
  categories: Category[];
  widgets: Widget[];
}

export class ConfigError extends Error {
  issues: string[];
  constructor(issues: string[]) {
    super(issues.join('\n'));
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

export function formatIssues(file: string, error: z.ZodError): string[] {
  return error.issues.map((i) => `${file}: ${i.path.join('.') || '(root)'}: ${i.message}`);
}

function duplicates(ids: string[]): string[] {
  return [...new Set(ids.filter((v, i) => ids.indexOf(v) !== i))];
}

function withColors(categories: z.infer<typeof categorySchema>[]): Category[] {
  // Older versions saved orange for every category nobody had picked a color for. All orange means: not picked.
  const unpicked = categories.length > 1 && categories.every((c) => c.color === 'orange');
  const used = unpicked ? [] : categories.flatMap((c) => c.color ?? []);
  return categories.map((category) => {
    const color = (unpicked ? undefined : category.color) ?? freeColor(used);
    if (unpicked || !category.color) used.push(color);
    return { ...category, color };
  });
}

/** Validates the three documents together, including cross-file references. */
export function validateBundle(raw: { settings: unknown; categories: unknown; widgets: unknown }): ConfigBundle {
  const settings = settingsSchema.safeParse(raw.settings ?? {});
  const categories = categoriesFileSchema.safeParse(raw.categories ?? {});
  const widgets = widgetsFileSchema.safeParse(raw.widgets ?? {});

  const issues = [
    ...(settings.success ? [] : formatIssues('config.yaml', settings.error)),
    ...(categories.success ? [] : formatIssues('categories.yaml', categories.error)),
    ...(widgets.success ? [] : formatIssues('widgets.yaml', widgets.error)),
  ];
  if (!settings.success || !categories.success || !widgets.success) throw new ConfigError(issues);

  const categoryIds = categories.data.categories.map((c) => c.id);
  for (const dup of duplicates(categoryIds)) issues.push(`categories.yaml: duplicate category id "${dup}"`);
  for (const dup of duplicates(widgets.data.widgets.map((w) => w.id))) {
    issues.push(`widgets.yaml: duplicate widget id "${dup}"`);
  }
  for (const w of widgets.data.widgets) {
    if (!categoryIds.includes(w.category_id)) {
      issues.push(`widgets.yaml: widget "${w.id}" refers to unknown category "${w.category_id}"`);
    }
  }
  const fallback = settings.data.default_category;
  if (fallback !== ALL_CATEGORY && !categoryIds.includes(fallback)) {
    issues.push(`config.yaml: default_category "${fallback}" does not exist`);
  }
  if (issues.length) throw new ConfigError(issues);

  return { settings: settings.data, categories: withColors(categories.data.categories), widgets: widgets.data.widgets };
}
