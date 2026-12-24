/** The articles of an RSS widget as they are shown: rules applied, stories grouped, read and saved markers added. */
import { createHash } from 'node:crypto';
import { clusterStories } from './cluster.ts';
import { findCves } from './cve.ts';
import { HttpError } from './errors.ts';
import type { FeedItem } from './feed.ts';
import type { FeedService } from './feeds.ts';
import { findWidget } from './helpers.ts';
import type { ReadState, SavedState } from './read-state.ts';
import type { Widget } from './schema.ts';
import type { ConfigStore } from './store.ts';
import { RuleCache } from './watch.ts';
import type { RuleResult } from './watch.ts';

export type RssWidget = Extract<Widget, { type: 'rss' }>;

const MAX_ITEM_CVES = 20;

const itemKey = (feedUrl: string, itemId: string) => createHash('sha1').update(`${feedUrl}\0${itemId}`).digest('hex').slice(0, 16);

export interface Article extends FeedItem {
  source: string;
  feed: string;
  key: string;
  read: boolean;
  cves: string[];
}

export class ArticleService {
  #store: ConfigStore;
  #feeds: FeedService;
  #readState: ReadState;
  #savedState: SavedState;
  #rules = new RuleCache();
  /** The rule verdict is a new object whenever feeds or rules changed, so it also tells when to group again. */
  #groups = new WeakMap<RuleResult, number[][]>();

  constructor(store: ConfigStore, feeds: FeedService, readState: ReadState, savedState: SavedState) {
    this.#store = store;
    this.#feeds = feeds;
    this.#readState = readState;
    this.#savedState = savedState;
  }

  rssWidget(id: string): RssWidget {
    const widget = findWidget(this.#store.data, id);
    if (widget.type !== 'rss') throw new HttpError(400, 'Not an RSS widget');
    return widget;
  }

  /** All articles of a widget, before rules and limits. */
  async load(id: string, force: boolean) {
    const widget = this.rssWidget(id);
    const results = await Promise.all(
      widget.settings.feeds.map(async (feed) => {
        const cached = force ? null : await this.#feeds.read(feed.feed_url);
        return { feed, entry: cached ?? (await this.#feeds.refresh(feed.feed_url)) };
      }),
    );
    const read = await this.#readState.readKeys(widget.id);
    const perFeed = results.map(({ feed, entry }) =>
      entry.items.map((item): Article => {
        const key = itemKey(feed.feed_url, item.id);
        // Entries cached by an older version have no ids from the full text yet.
        const cves = [...new Set([...findCves(`${item.title}\n${item.snippet}`), ...(item.cves ?? [])])].slice(0, MAX_ITEM_CVES);
        return { ...item, source: feed.name, feed: feed.feed_url, key, read: read.has(key), cves };
      }),
    );
    return { widget, results, perFeed };
  }

  /** Articles that no rule hides, grouped into stories. */
  async stories(id: string, force = false) {
    const { widget, results, perFeed } = await this.load(id, force);
    const rules = [...this.#store.data.settings.watchlist_rules, ...widget.settings.rules];
    this.#rules.prune(this.#store.data.widgets.map((w) => w.id));
    const verdict = this.#rules.apply(widget.id, results.map(({ entry }) => entry), rules);
    const all = perFeed.flat().map((item, i) => ({ ...item, matches: verdict.hits[i], hidden: verdict.hidden[i] }));

    let groups: number[][];
    if (widget.settings.group_stories) {
      const known = this.#groups.get(verdict);
      if (known) groups = known;
      else {
        const visible = all.flatMap((item, i) => (item.hidden ? [] : [i]));
        groups = clusterStories(visible.map((i) => all[i])).map((group) => group.map((n) => visible[n]));
        this.#groups.set(verdict, groups);
      }
    } else groups = all.flatMap((item, i) => (item.hidden ? [] : [[i]]));
    return { widget, results, perFeed, verdict, all, groups };
  }

  async view(id: string, force: boolean) {
    const { widget, results, perFeed, verdict, all, groups } = await this.stories(id, force);
    const savedItems = await this.#savedState.list(widget.id);
    const savedKeys = new Set(savedItems.map((entry) => entry.key));

    // Reading one report of a story is reading the story, also when another feed picks it up later.
    const readStories = new Set(groups.flatMap((group) => (group.some((i) => all[i].read) ? group : [])));

    // Rules and "hide read" run before the per-feed limit, so hidden articles do not leave gaps.
    const shown = new Set<number>();
    let offset = 0;
    let hiddenByRules = 0;
    perFeed.forEach((list, f) => {
      let count = 0;
      for (let i = offset; i < offset + list.length && count < results[f].feed.max_items; i++) {
        if (all[i].hidden) hiddenByRules++;
        else if (!widget.settings.hide_read || !readStories.has(i)) {
          shown.add(i);
          count++;
        }
      }
      offset += list.length;
    });

    const byTime = (a: { published: string | null }, b: { published: string | null }) => (b.published ?? '').localeCompare(a.published ?? '');
    const items = groups
      .flatMap((group) => {
        const visible = group.filter((i) => shown.has(i)).map((i) => all[i]);
        if (!visible.length) return [];
        // The first report leads, so a story stays in its place when others follow.
        const lead = visible.sort(byTime).at(-1)!;
        const members = group.map((i) => all[i]);
        const { hidden: _hidden, feed: _feed, ...item } = lead;
        return [
          {
            ...item,
            read: readStories.has(group[0]),
            saved: savedKeys.has(lead.key),
            matches: [...new Set(members.flatMap((member) => member.matches))],
            cves: [...new Set([lead, ...members].flatMap((member) => member.cves))].slice(0, MAX_ITEM_CVES),
            related: members
              .filter((member) => member.key !== lead.key)
              .sort(byTime)
              .map(({ key, title, link, source, published }) => ({ key, title, link, source, published })),
          },
        ];
      })
      .sort(byTime);

    return {
      feeds: results.map(({ feed, entry }) => ({
        name: feed.name,
        feed_url: feed.feed_url,
        error: entry.error,
        fetched_at: entry.fetchedAt,
      })),
      items,
      unread: items.filter((item) => !item.read).length,
      hidden: hiddenByRules,
      broken_rules: verdict.broken,
      saved_items: savedItems,
    };
  }
}
