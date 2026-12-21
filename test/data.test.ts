import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { crc32, inflateRawSync } from 'node:zlib';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../server/app.ts';
import { buildBookmarksHtml, parseBookmarks } from '../server/bookmarks.ts';
import { buildOpml, parseOpml } from '../server/feed.ts';
import { createZip } from '../server/zip.ts';

const CHROME_EXPORT = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">
<TITLE>Bookmarks</TITLE>
<H1>Bookmarks</H1>
<DL><p>
    <DT><H3 ADD_DATE="1" PERSONAL_TOOLBAR_FOLDER="true">Bookmarks bar</H3>
    <DL><p>
        <DT><A HREF="https://example.com/a" ADD_DATE="1" ICON="data:image/png;base64,AAAA">Example &amp; Co</A>
        <DT><A HREF="javascript:alert(1)">Bookmarklet</A>
        <DT><H3>Work</H3>
        <DL><p>
            <DT><A HREF="https://work.example/">Work</A>
            <DT><A HREF="https://work.example/">Work again</A>
            <DT><A HREF="https://work.example/two"></A>
        </DL><p>
        <DT><A HREF="chrome://settings">Settings</A>
        <DT><A HREF="file:///etc/passwd">Local</A>
    </DL><p>
    <DT><A HREF="https://root.example/">Loose</A>
</DL><p>
`;

describe('bookmark import', () => {
  const result = parseBookmarks(CHROME_EXPORT);
  const byPath = (path: string) => result.folders.find((f) => f.path.join('/') === path);

  it('keeps the folder structure', () => {
    assert.deepEqual(result.folders.map((f) => f.path.join('/')), ['Bookmarks bar', 'Bookmarks bar/Work', '']);
  });
  it('decodes titles and falls back to the host name', () => {
    assert.equal(byPath('Bookmarks bar')!.links[0].title, 'Example & Co');
    assert.equal(byPath('Bookmarks bar/Work')!.links[1].title, 'work.example');
  });
  it('skips unsafe or browser-internal schemes and duplicates, and says so', () => {
    assert.equal(result.skipped, 3, 'javascript:, chrome:, file:');
    assert.equal(result.duplicates, 1);
    assert.equal(byPath('Bookmarks bar/Work')!.links.length, 2);
  });
  it('returns loose links under an empty path', () => assert.equal(byPath('')!.links[0].url, 'https://root.example/'));
  it('copes with junk', () => {
    assert.deepEqual(parseBookmarks('not html at all').folders, []);
    assert.deepEqual(parseBookmarks('').folders, []);
  });
});

describe('bookmark export', () => {
  it('round-trips through the importer, with escaping', () => {
    const html = buildBookmarksHtml([
      { name: 'Home & <Away>', folders: [{ name: 'Links', links: [{ title: 'A "quoted" <b>', url: 'https://a.example/?x=1&y=2' }] }] },
    ]);
    const parsed = parseBookmarks(html);
    assert.deepEqual(parsed.folders.map((f) => f.path), [['Home & <Away>', 'Links']]);
    assert.deepEqual(parsed.folders[0].links, [{ title: 'A "quoted" <b>', url: 'https://a.example/?x=1&y=2' }]);
    assert.doesNotMatch(html, /<b>/);
  });
});

describe('OPML export', () => {
  it('round-trips through the importer', () => {
    const feeds = parseOpml(buildOpml([{ title: 'News & more', feeds: [{ name: 'A <b>', url: 'https://a.example/f?x=1&y=2' }] }]));
    assert.deepEqual(feeds, [{ name: 'A <b>', url: 'https://a.example/f?x=1&y=2' }]);
  });
});

/** Independent reader: parses the central directory, inflates and verifies CRC32. */
function readZip(zip: Buffer): Map<string, string> {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0, 'end of central directory');
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  const files = new Map<string, string>();
  for (let i = 0; i < count; i++) {
    assert.equal(zip.readUInt32LE(at), 0x02014b50);
    const [method, crc, csize, usize, nameLength, extra, comment, local] = [
      zip.readUInt16LE(at + 10), zip.readUInt32LE(at + 16), zip.readUInt32LE(at + 20), zip.readUInt32LE(at + 24),
      zip.readUInt16LE(at + 28), zip.readUInt16LE(at + 30), zip.readUInt16LE(at + 32), zip.readUInt32LE(at + 42),
    ];
    const name = zip.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    const dataStart = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const raw = zip.subarray(dataStart, dataStart + csize);
    const data = method === 8 ? inflateRawSync(raw) : raw;
    assert.equal(data.length, usize, name);
    assert.equal(crc32(data), crc, `${name} checksum`);
    files.set(name, data.toString('utf8'));
    at += 46 + nameLength + extra + comment;
  }
  return files;
}

describe('zip writer', () => {
  it('stores compressible and incompressible files, with unicode names', () => {
    const noise = Buffer.from(Array.from({ length: 64 }, (_, i) => (i * 97) % 251));
    const files = readZip(createZip([
      { name: 'a.txt', data: Buffer.from('hello '.repeat(500)) },
      { name: 'notes/ünï.md', data: Buffer.from('# x') },
      { name: 'empty.json', data: Buffer.alloc(0) },
      { name: 'noise.bin', data: noise },
    ]));
    assert.deepEqual([...files.keys()], ['a.txt', 'notes/ünï.md', 'empty.json', 'noise.bin']);
    assert.equal(files.get('a.txt'), 'hello '.repeat(500));
    assert.equal(files.get('empty.json'), '');
  });
  it('works with no files', () => assert.equal(readZip(createZip([])).size, 0));
});

describe('data API', () => {
  let app: FastifyInstance;
  let dir = '';
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kickpage-data-'));
    app = await buildApp({ configDir: dir, scheduler: false });
  });
  after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const post = (url: string, payload: object) => app.inject({ method: 'POST', url, payload, headers: { 'x-kickpage': '1' } });

  it('imports a browser export as one widget per folder', async () => {
    const response = await post('/api/bookmarks/import', { html: CHROME_EXPORT });
    assert.equal(response.statusCode, 200);
    const { summary, widgets } = response.json();
    assert.deepEqual(summary, { links: 4, widgets: 3, skipped: 3, duplicates: 1 });
    assert.deepEqual(widgets.map((w: { title: string }) => w.title), ['Bookmarks bar', 'Bookmarks bar / Work', 'Imported bookmarks']);
    assert.ok(widgets.every((w: { category_id: string }) => w.category_id === 'home'));
  });

  it('imports into an existing widget without adding duplicates', async () => {
    const id = (await app.inject({ method: 'GET', url: '/api/state' })).json().widgets[0].id;
    const response = await post('/api/bookmarks/import', { html: CHROME_EXPORT, widget_id: id });
    const widget = response.json().widgets.find((w: { id: string }) => w.id === id);
    assert.equal(widget.settings.links.length, 4, 'one link already existed');
    assert.equal(response.json().summary.links, 3);
  });

  it('rejects files without bookmarks and wrong targets', async () => {
    assert.equal((await post('/api/bookmarks/import', { html: '<p>hi</p>' })).statusCode, 400);
    assert.equal((await post('/api/bookmarks/import', { html: CHROME_EXPORT, widget_id: 'missing' })).statusCode, 404);
    assert.equal((await post('/api/bookmarks/import', { html: CHROME_EXPORT, category_id: 'nope' })).statusCode, 400);
  });

  it('exports bookmarks and feeds as downloads', async () => {
    const bookmarks = await app.inject({ method: 'GET', url: '/api/export/bookmarks' });
    assert.match(String(bookmarks.headers['content-disposition']), /attachment; filename="kickpage-bookmarks\.html"/);
    assert.ok(parseBookmarks(bookmarks.body).folders.length >= 3);
    const opml = await app.inject({ method: 'GET', url: '/api/export/opml' });
    assert.match(opml.body, /<opml version="2.0">/);
  });

  it('builds a backup with config, notes and state but not the cache', async () => {
    await writeFile(join(dir, 'notes', 'n1.md'), '# my note');
    await writeFile(join(dir, 'state', 'read.json'), '{}');
    await writeFile(join(dir, 'cache', 'feed.json'), '{}');
    const response = await app.inject({ method: 'GET', url: '/api/backup' });
    assert.equal(response.headers['content-type'], 'application/zip');
    assert.match(String(response.headers['content-disposition']), /kickpage-backup-\d{4}-\d{2}-\d{2}\.zip/);
    const files = readZip(response.rawPayload);
    assert.deepEqual([...files.keys()].sort(), ['categories.yaml', 'config.yaml', 'notes/n1.md', 'state/read.json', 'widgets.yaml']);
    assert.equal(files.get('notes/n1.md'), '# my note');
    assert.match(files.get('widgets.yaml')!, /Bookmarks bar/);
  });
});
