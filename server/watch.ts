/** Watchlist rules for feed articles: highlight what matters, hide the noise. */
import { matchAll } from './regex.ts';
import type { FeedItem } from './feed.ts';
import type { Rule } from './schema.ts';

export interface RuleResult {
  /** Per item: labels of the highlight rules it matched. */
  hits: string[][];
  /** Per item: true if a hide rule matched. */
  hidden: boolean[];
  /** Labels of rules that were skipped because they ran out of time. */
  broken: string[];
}

export function applyRules(items: { title: string; snippet: string }[], rules: Rule[]): RuleResult {
  const result: RuleResult = { hits: items.map(() => []), hidden: items.map(() => false), broken: [] };
  if (!rules.length || !items.length) return result;

  const texts = items.map((item) => `${item.title}\n${item.snippet}`);
  const lowered = texts.map((text) => text.toLowerCase());

  for (const rule of rules) {
    const matched = rule.regex ? matchAll(rule.match, texts) : lowered.map((text) => text.includes(rule.match.toLowerCase()));
    if (!matched) {
      result.broken.push(rule.label || rule.match);
      continue;
    }
    matched.forEach((hit, index) => {
      if (!hit) return;
      if (rule.action === 'hide') result.hidden[index] = true;
      else result.hits[index].push(rule.label || rule.match);
    });
  }
  return result;
}

/** Remembers the last verdict per widget, so an unchanged feed is not matched again on every request. */
export class RuleCache {
  #entries = new Map<string, { feeds: { items: FeedItem[] }[]; rules: string; result: RuleResult }>();

  /** Feed entries are replaced on every fetch and never changed in place, so identity shows whether one is new. */
  apply(widgetId: string, feeds: { items: FeedItem[] }[], rules: Rule[]): RuleResult {
    const signature = JSON.stringify(rules);
    const known = this.#entries.get(widgetId);
    if (known && known.rules === signature && known.feeds.length === feeds.length && known.feeds.every((feed, i) => feed === feeds[i])) {
      return known.result;
    }
    const result = applyRules(feeds.flatMap((feed) => feed.items), rules);
    // A rule that ran out of time may just have hit a busy moment: try it again next time.
    if (result.broken.length) this.#entries.delete(widgetId);
    else this.#entries.set(widgetId, { feeds, rules: signature, result });
    return result;
  }

  prune(liveWidgets: string[]): void {
    for (const id of this.#entries.keys()) if (!liveWidgets.includes(id)) this.#entries.delete(id);
  }
}
