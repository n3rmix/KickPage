/** Finds articles of different feeds that report the same story. Works on titles, links and CVE ids, without AI. */
import { findCves } from './cve.ts';

export interface Clusterable {
  /** Which feed it comes from. Two articles of one feed are two stories, unless they are the same article. */
  feed: string;
  title: string;
  snippet: string;
  link: string;
  published: string | null;
}

const WINDOW_MS = 3 * 86_400_000;
const MIN_SHARED = 3;
const MIN_SIMILARITY = 0.6;
/** An article that lists many CVE ids is a round-up, not a story about one of them. */
const MAX_STORY_CVES = 2;
/** Words in more articles than this say little, and comparing all of those articles would be slow. */
const MAX_COMMON = 150;

const STOP_WORDS = new Set(
  (
    'a an the and or but if of in on at by to for from with without into over under after before as is are was were be been has have had do does did will would can could may might ' +
    'not no it its this that these those their his her our your you we they he she who what when where why how all any more most new now up out off about than then just also says said say via ' +
    'der die das den dem des ein eine einer eines einem einen und oder aber von vom zu zum zur im in am an auf aus bei mit ohne nach vor für über unter ist sind war waren wird werden hat haben ' +
    'nicht kein keine sich auch als wie so es er sie wir ihr dass neue neuer neues neuen'
  ).split(' '),
);

const stem = (word: string) => (word.length > 4 ? word.replace(/(?:ing|ed|es|s|e)$/, '') : word);

export function titleWords(title: string): Set<string> {
  const words = title
    .normalize('NFKC')
    .toLowerCase()
    .replace(/cve-\d{4}-\d+/g, ' ') // compared on their own
    .replace(/(?<=\p{L})['’](?:s\b)?/gu, '')
    .replace(/(?<=[\p{L}\p{N}])[-.](?=[\p{L}\p{N}])/gu, '') // zero-day, 11.2
    .match(/[\p{L}\p{N}]+/gu);
  return new Set((words ?? []).filter((word) => !STOP_WORDS.has(word) && (word.length > 1 || /\d/.test(word))).map(stem));
}

/** The address without tracking parameters, so a link shared by two feeds is recognized. Empty for home pages. */
export function plainLink(link: string): string {
  try {
    const url = new URL(link);
    for (const name of [...url.searchParams.keys()]) if (/^(utm_|mc_|fbclid$|gclid$|ref$|cmpid$)/i.test(name)) url.searchParams.delete(name);
    url.searchParams.sort();
    const path = url.pathname.replace(/\/+$/, '');
    return path || url.search ? `${url.hostname.replace(/^www\./, '')}${path}${url.search}` : '';
  } catch {
    return '';
  }
}

interface Prepared {
  feed: string;
  words: Set<string>;
  numbers: string[];
  cves: string[];
  link: string;
  time: number | null;
}

function sameStory(a: Prepared, b: Prepared): boolean {
  if (a.link && a.link === b.link) return true;
  if (a.feed === b.feed) return false;
  if (a.time !== null && b.time !== null && Math.abs(a.time - b.time) > WINDOW_MS) return false;
  if (a.cves.length && b.cves.length) {
    const shared = a.cves.some((id) => b.cves.includes(id));
    if (!shared) return false;
    if (a.cves.length <= MAX_STORY_CVES && b.cves.length <= MAX_STORY_CVES) return true;
  }
  // "Windows 10 update" and "Windows 11 update" read alike but are not the same.
  if (a.numbers.length && b.numbers.length && !a.numbers.some((n) => b.numbers.includes(n))) return false;
  let shared = 0;
  for (const word of a.words) if (b.words.has(word)) shared++;
  return shared >= MIN_SHARED && (2 * shared) / (a.words.size + b.words.size) >= MIN_SIMILARITY;
}

/** Returns the positions of the articles, grouped by story. Every article is in exactly one group. */
export function clusterStories(items: Clusterable[]): number[][] {
  const prepared = items.map((item): Prepared => {
    const words = titleWords(item.title);
    const time = item.published ? Date.parse(item.published) : NaN;
    return {
      feed: item.feed,
      words,
      numbers: [...words].filter((word) => /\d/.test(word)),
      cves: findCves(`${item.title}\n${item.snippet}`),
      link: plainLink(item.link),
      time: Number.isNaN(time) ? null : time,
    };
  });

  const clusters: number[][] = [];
  const clusterOf = new Map<number, number[]>();
  /** Which earlier articles have this word, link or CVE id. Only those can be the same story. */
  const index = new Map<string, number[]>();
  prepared.forEach((item, position) => {
    const terms = [...[...item.words].map((word) => `w ${word}`), ...item.cves.map((id) => `c ${id}`), ...(item.link ? [`l ${item.link}`] : [])];
    const candidates = new Set<number>();
    for (const term of terms) {
      const others = index.get(term);
      if (others && others.length <= MAX_COMMON) for (const other of others) candidates.add(other);
    }
    let home: number[] | undefined;
    const tried = new Set<number[]>();
    for (const candidate of [...candidates].sort((a, b) => a - b)) {
      const cluster = clusterOf.get(candidate)!;
      if (tried.has(cluster)) continue;
      tried.add(cluster);
      // Like at least half of the group, so a chain of small similarities cannot join unrelated stories.
      const alike = cluster.filter((member) => sameStory(prepared[member], item));
      const link = alike.some((member) => item.link && prepared[member].link === item.link);
      if (link || (alike.length * 2 >= cluster.length && alike.length > 0 && !cluster.some((member) => prepared[member].feed === item.feed))) {
        home = cluster;
        break;
      }
    }
    if (home) home.push(position);
    else clusters.push((home = [position]));
    clusterOf.set(position, home);
    for (const term of terms) {
      const others = index.get(term);
      if (others) others.push(position);
      else index.set(term, [position]);
    }
  });
  return clusters;
}
