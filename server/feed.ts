/**
 * RSS 2.0 / RSS 1.0 / Atom parsing and OPML reading.
 * Everything returned here is plain text or a checked http(s) URL; the UI never renders feed markup.
 */
import { decodeHTML, decodeXML } from 'entities';
import { XMLParser } from 'fast-xml-parser';
import { Parser } from 'htmlparser2';
import { findCves } from './cve.ts';

export interface FeedItem {
  id: string;
  title: string;
  link: string;
  published: string | null;
  snippet: string;
  /** CVE ids in the title and the full text, which is longer than the snippet. */
  cves?: string[];
}

export interface ParsedFeed {
  title: string;
  items: FeedItem[];
}

export class FeedParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FeedParseError';
  }
}

const MAX_ITEMS = 100;
const SNIPPET_LENGTH = 220;
const MAX_ITEM_CVES = 20;

const parserOptions = {
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  // No entity expansion by the XML parser (rules out DTD entity bombs); we decode text ourselves.
  processEntities: false,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
};
// stopNodes keeps the raw inner text of fields that may carry markup.
const feedParser = new XMLParser({
  ...parserOptions,
  stopNodes: ['*.title', '*.description', '*.summary', '*.content', '*.content:encoded'],
});
const opmlParser = new XMLParser(parserOptions);

type Node = Record<string, unknown>;

const list = <T = Node>(value: unknown): T[] => (value === undefined ? [] : Array.isArray(value) ? value : [value]) as T[];

function rawText(value: unknown): string {
  const first = list<unknown>(value)[0];
  if (typeof first === 'string') return first;
  if (first && typeof first === 'object') return rawText((first as Node)['#text']);
  return '';
}

/** Undo XML escaping exactly once; CDATA sections are taken literally. */
function xmlText(raw: string): string {
  return raw
    .split(/(<!\[CDATA\[[\s\S]*?\]\]>)/)
    .map((part) => (part.startsWith('<![CDATA[') ? part.slice(9, -3) : decodeXML(part)))
    .join('');
}

const collapse = (value: string) => value.replace(/\s+/g, ' ').trim();

export function htmlToText(html: string): string {
  let out = '';
  let skip = 0;
  const hidden = new Set(['script', 'style', 'noscript', 'template', 'iframe', 'svg']);
  const inline = new Set(['a', 'abbr', 'b', 'code', 'em', 'i', 'mark', 'small', 'span', 'strong', 'sub', 'sup', 'u']);
  const parser = new Parser(
    {
      onopentag: (name) => {
        if (hidden.has(name)) skip++;
        if (!inline.has(name)) out += ' ';
      },
      ontext: (text) => {
        if (!skip) out += text;
      },
      onclosetag: (name) => {
        if (hidden.has(name)) skip = Math.max(0, skip - 1);
        if (!inline.has(name)) out += ' ';
      },
    },
    { decodeEntities: true },
  );
  parser.end(html);
  return collapse(out);
}

function truncate(value: string, length: number): string {
  return value.length <= length ? value : `${value.slice(0, length).replace(/\s+\S*$/, '')}…`;
}

function titleText(node: unknown): string {
  const type = (list<Node>(node)[0] as Node | undefined)?.['@_type'];
  const value = xmlText(rawText(node));
  return collapse(type === 'html' || type === 'xhtml' ? htmlToText(value) : decodeHTML(value));
}

function httpLink(href: string, base: string): string {
  if (!href) return '';
  try {
    const url = new URL(href, base);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : '';
  } catch {
    return '';
  }
}

function isoDate(value: unknown): string | null {
  const time = Date.parse(xmlText(rawText(value)).trim());
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

/** Ids in the full text. Left out when there are none, to keep the cache small. */
function cvesIn(...parts: unknown[]): { cves?: string[] } {
  const cves = findCves(parts.map((part) => xmlText(rawText(part))).join('\n')).slice(0, MAX_ITEM_CVES);
  return cves.length ? { cves } : {};
}

function rssItem(item: Node, base: string): FeedItem {
  const guid = xmlText(rawText(item.guid)).trim();
  const permalink = (item.guid as Node | undefined)?.['@_isPermaLink'] !== 'false' && /^https?:/i.test(guid);
  const link = httpLink(xmlText(rawText(item.link)).trim() || (permalink ? guid : ''), base);
  const snippet = truncate(htmlToText(xmlText(rawText(item.description ?? item['content:encoded']))), SNIPPET_LENGTH);
  const title = titleText(item.title) || truncate(snippet, 80) || '(untitled)';
  return { id: guid || link || title, title, link, published: isoDate(item.pubDate ?? item['dc:date']), snippet, ...cvesIn(item.title, item.description, item['content:encoded']) };
}

function atomItem(entry: Node, base: string): FeedItem {
  const links = list(entry.link);
  const alternate = links.find((l) => (l['@_rel'] ?? 'alternate') === 'alternate') ?? links[0];
  const link = httpLink(decodeXML(String(alternate?.['@_href'] ?? '')), base);
  const snippet = truncate(htmlToText(xmlText(rawText(entry.summary ?? entry.content))), SNIPPET_LENGTH);
  const title = titleText(entry.title) || truncate(snippet, 80) || '(untitled)';
  const id = xmlText(rawText(entry.id)).trim();
  return { id: id || link || title, title, link, published: isoDate(entry.published ?? entry.updated), snippet, ...cvesIn(entry.title, entry.summary, entry.content) };
}

export function decodeBody(body: Buffer, contentType = ''): string {
  const head = body.subarray(0, 200).toString('latin1');
  const label = /charset=["']?([\w-]+)/i.exec(contentType)?.[1] ?? /<\?xml[^>]*encoding=["']([\w-]+)["']/i.exec(head)?.[1];
  try {
    return new TextDecoder(label ?? 'utf-8').decode(body);
  } catch {
    return new TextDecoder().decode(body);
  }
}

export function parseFeed(xml: string, baseUrl: string): ParsedFeed {
  let doc: Node;
  try {
    doc = feedParser.parse(xml.replace(/^\uFEFF/, '').trimStart()) as Node;
  } catch (error) {
    throw new FeedParseError(`Invalid XML: ${(error as Error).message}`);
  }

  const rss = doc.rss as Node | undefined;
  const rdf = doc['rdf:RDF'] as Node | undefined;
  const atom = doc.feed as Node | undefined;
  const channel = list(rss?.channel ?? rdf?.channel)[0];

  if (channel && typeof channel === 'object') {
    const items = list(rss ? channel.item : rdf?.item);
    return { title: titleText(channel.title), items: items.slice(0, MAX_ITEMS).map((i) => rssItem(i, baseUrl)) };
  }
  if (atom && typeof atom === 'object') {
    return { title: titleText(atom.title), items: list(atom.entry).slice(0, MAX_ITEMS).map((e) => atomItem(e, baseUrl)) };
  }
  throw new FeedParseError('Not an RSS or Atom feed');
}

export function parseOpml(xml: string): { name: string; url: string }[] {
  let doc: Node;
  try {
    doc = opmlParser.parse(xml.replace(/^\uFEFF/, '').trimStart()) as Node;
  } catch (error) {
    throw new FeedParseError(`Invalid XML: ${(error as Error).message}`);
  }
  const body = (doc.opml as Node | undefined)?.body as Node | undefined;
  if (!body) throw new FeedParseError('Not an OPML file');

  const found: { name: string; url: string }[] = [];
  const walk = (outlines: Node[], depth: number) => {
    for (const outline of outlines) {
      if (!outline || typeof outline !== 'object') continue;
      const url = outline['@_xmlUrl'];
      if (typeof url === 'string') {
        const name = String(outline['@_title'] ?? outline['@_text'] ?? '');
        found.push({ name: collapse(decodeHTML(name)), url: decodeXML(url).trim() });
      }
      if (depth < 20) walk(list(outline.outline), depth + 1);
    }
  };
  walk(list(body.outline), 0);
  return found;
}

const escapeXml = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function buildOpml(groups: { title: string; feeds: { name: string; url: string }[] }[]): string {
  const lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<opml version="2.0">', '  <head><title>KickPage feeds</title></head>', '  <body>'];
  for (const group of groups) {
    lines.push(`    <outline text="${escapeXml(group.title)}" title="${escapeXml(group.title)}">`);
    for (const feed of group.feeds) {
      lines.push(`      <outline type="rss" text="${escapeXml(feed.name)}" title="${escapeXml(feed.name)}" xmlUrl="${escapeXml(feed.url)}"/>`);
    }
    lines.push('    </outline>');
  }
  lines.push('  </body>', '</opml>', '');
  return lines.join('\n');
}
