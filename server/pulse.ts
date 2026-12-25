import { createHash } from 'node:crypto';
import { clusterStories } from './cluster.ts';
import { findCves } from './cve.ts';
import { RuleCache } from './watch.ts';
import type { RouteContext } from './routes/context.ts';
import type { FeedItem } from './feed.ts';

const digest = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 20);
const limit = 1000;
type Report = Pick<FeedItem, 'title' | 'link' | 'snippet' | 'published'> & {
  key: string; version: string; feed: string; source: string; matches: string[]; cves: string[];
};

export function registerPulse({ app, store, feeds, tasks, statusService }: RouteContext): void {
  const rules = new RuleCache();
  app.get('/api/pulse', async () => {
    await store.refresh();
    const { widgets, settings } = store.data;
    const reports = new Map<string, Report>();
    const warnings = new Set<string>();
    const pending: PulseData['pending'] = [];
    const services: PulseData['services'] = [];
    const subscriptions = new Set<string>();
    rules.prune(widgets.map((w) => w.id));
    for (const widget of widgets) {
      if (widget.type === 'tasks') {
        try {
          for (const task of await tasks.list(widget.id)) {
            if (!task.done_at && task.due) pending.push({ key: digest(widget.id, task.id), widget: widget.id, title: task.title, due: task.due });
          }
        } catch { warnings.add(widget.title + ': task list unavailable'); }
      }
      if (widget.type === 'status') {
        const last = statusService.latest(widget.id, widget.settings);
        if (!last && widget.settings.checks.length) warnings.add(widget.title + ': no service readings yet');
        for (const check of last?.checks ?? []) services.push({
          key: digest(widget.id, check.name, check.target), widget: widget.id, name: check.name, ok: check.ok,
          since: check.since, checked: last!.checked_at, outage: check.last_outage,
        });
      }
      if (widget.type !== 'rss') continue;
      const sources = widget.settings.feeds;
      const entries = await Promise.all(sources.map(async (feed) => {
        subscriptions.add(feed.feed_url);
        const entry = await feeds.read(feed.feed_url);
        if (!entry || entry.error) warnings.add(feed.name + (entry ? ': refresh failed' : ': no cached reports yet'));
        return entry ?? { items: [] };
      }));
      const verdict = rules.apply(widget.id, entries, [...settings.watchlist_rules, ...widget.settings.rules]);
      if (verdict.broken.length) warnings.add(widget.title + ': some watchlist rules were skipped');
      let offset = 0;
      entries.forEach(({ items }, index) => {
        const feed = sources[index];
        for (const item of items) {
          const i = offset++;
          if (verdict.hidden[i]) continue;
          const key = digest(feed.feed_url, item.id);
          const hits = verdict.hits[i];
          const prior = reports.get(key);
          if (prior) {
            prior.matches = [...new Set([...prior.matches, ...hits])];
            continue;
          }
          const { title, link, published, snippet } = item;
          reports.set(key, { key, version: digest(title, link, snippet), title, link, published,
            snippet: snippet.slice(0, 500), feed: digest(feed.feed_url), source: feed.name, matches: hits,
            cves: [...new Set([...findCves(title + ' ' + snippet), ...(item.cves ?? [])])].slice(0, 20) });
        }
      });
    }
    const recent = [...reports.values()].sort((a, b) => (b.published ?? '').localeCompare(a.published ?? '')).slice(0, limit);
    if (reports.size > limit) warnings.add('Showing the latest ' + limit + ' cached reports.');
    const stories = clusterStories(recent).map((group) => group.map((i) => recent[i]));
    return { stories, pending: pending.sort((a, b) => a.due.localeCompare(b.due)), services,
      warnings: [...warnings], feeds: subscriptions.size };
  });
}

export type PulseData = {
  stories: Report[][];
  pending: { key: string; widget: string; title: string; due: string }[];
  services: { key: string; widget: string; name: string; ok: boolean; since: string; checked: string; outage?: string }[];
  warnings: string[]; feeds: number;
};
