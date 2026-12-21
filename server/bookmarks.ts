/** Reads and writes the "Netscape bookmark file" format every browser can import and export. */
import { Parser } from 'htmlparser2';
import { isSafeLinkUrl } from './schema.ts';

export interface ImportedLink {
  title: string;
  url: string;
}

export interface ImportedFolder {
  /** Folder names from the top, e.g. ["Bookmarks bar", "Work"]. Empty for loose links. */
  path: string[];
  links: ImportedLink[];
}

export interface ParsedBookmarks {
  folders: ImportedFolder[];
  /** Links skipped because of their scheme (javascript:, chrome://, file:, ...) or length. */
  skipped: number;
  duplicates: number;
}

const collapse = (value: string) => value.replace(/\s+/g, ' ').trim();

export function parseBookmarks(html: string): ParsedBookmarks {
  const stack: string[] = []; // one entry per open <DL>; '' for lists without a folder name
  let nextFolder = '';
  let capture: 'h3' | 'a' | null = null;
  let text = '';
  let href = '';
  let skipped = 0;
  let duplicates = 0;

  const folders = new Map<string, ImportedFolder>();
  const seen = new Map<string, Set<string>>();

  const addLink = (title: string, url: string) => {
    if (!isSafeLinkUrl(url) || url.length > 2048) return void skipped++;
    const path = stack.filter(Boolean);
    const key = path.join('\u0000');
    const urls = seen.get(key) ?? seen.set(key, new Set()).get(key)!;
    if (urls.has(url)) return void duplicates++;
    urls.add(url);
    const folder = folders.get(key) ?? folders.set(key, { path, links: [] }).get(key)!;
    let label = collapse(title);
    if (!label) label = /^https?:/.test(url) ? new URL(url).hostname : url;
    folder.links.push({ title: label.slice(0, 120), url });
  };

  const parser = new Parser(
    {
      onopentag(name, attributes) {
        if (name === 'dl') {
          stack.push(nextFolder);
          nextFolder = '';
        } else if (name === 'h3') {
          capture = 'h3';
          text = '';
        } else if (name === 'a') {
          capture = 'a';
          text = '';
          href = (attributes.href ?? '').trim();
        }
      },
      ontext(chunk) {
        if (capture) text += chunk;
      },
      onclosetag(name) {
        if (name === 'dl') stack.pop();
        else if (name === 'h3' && capture === 'h3') {
          nextFolder = collapse(text).slice(0, 80);
          capture = null;
        } else if (name === 'a' && capture === 'a') {
          addLink(text, href);
          capture = null;
        }
      },
    },
    { decodeEntities: true },
  );
  parser.end(html);

  return { folders: [...folders.values()], skipped, duplicates };
}

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export interface ExportFolder {
  name: string;
  folders?: ExportFolder[];
  links?: ImportedLink[];
}

/** Produces a file that Chrome, Firefox, Safari and Edge can import. */
export function buildBookmarksHtml(root: ExportFolder[]): string {
  const lines: string[] = [
    '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    '<TITLE>Bookmarks</TITLE>',
    '<H1>Bookmarks</H1>',
    '<DL><p>',
  ];
  const walk = (folders: ExportFolder[], depth: number) => {
    const pad = '    '.repeat(depth);
    for (const folder of folders) {
      lines.push(`${pad}<DT><H3>${escapeHtml(folder.name)}</H3>`, `${pad}<DL><p>`);
      for (const link of folder.links ?? []) {
        lines.push(`${pad}    <DT><A HREF="${escapeHtml(link.url)}">${escapeHtml(link.title)}</A>`);
      }
      walk(folder.folders ?? [], depth + 1);
      lines.push(`${pad}</DL><p>`);
    }
  };
  walk(root, 1);
  lines.push('</DL><p>', '');
  return lines.join('\n');
}
