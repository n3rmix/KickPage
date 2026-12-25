import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { ConfigStore } from '../server/store.ts';
import { restoreTransaction } from '../server/restore-transaction.ts';
import { DataGate } from '../server/data-gate.ts';
import { BACKUP_LIMITS, MAX_BACKUP_BYTES } from '../server/backup-limits.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { buildApp } from '../server/app.ts';
import { prepareDataDir } from '../server/data-dir.ts';
import { parseBackup } from '../server/restore.ts';
import { ZipError, createZip, readZip } from '../server/zip.ts';

const limits = { maxEntries: 100, maxFileBytes: 1_000_000, maxTotalBytes: 2_000_000 };
const temp = () => mkdtemp(join(tmpdir(), 'kickpage-restore-'));
const text = (value: string) => Buffer.from(value);

const CONFIG = 'title: Restored\ntheme: light\n';
const CATEGORIES = 'categories:\n  - { id: home, name: Home, icon: "H", order: 0 }\n';
const WIDGETS = `widgets:
  - id: links
    type: bookmarks
    title: Links
    category_id: home
    order: 0
    settings:
      links:
        - { title: Example, url: "https://example.org" }
  - id: news
    type: rss
    title: News
    category_id: home
    order: 1
    settings:
      feeds:
        - { name: Feed, feed_url: "https://example.org/feed.xml" }
  - id: scratch
    type: notes
    title: Scratch
    category_id: home
    order: 2
`;
const goodZip = (extra: { name: string; data: Buffer }[] = []) =>
  createZip([
    { name: 'config.yaml', data: text(CONFIG) },
    { name: 'categories.yaml', data: text(CATEGORIES) },
    { name: 'widgets.yaml', data: text(WIDGETS) },
    { name: 'notes/scratch.md', data: text('# Restored note\n') },
    { name: 'state/read.json', data: text(JSON.stringify({ news: { 'a-key': 123 }, 'bad id!': { x: 1 } })) },
    ...extra,
  ]);

describe('zip reader', () => {
  it('reads what the writer wrote, including non-ASCII names and empty files', () => {
    const entries = readZip(createZip([
      { name: 'a.txt', data: text('hello '.repeat(500)) },
      { name: 'ünï/cødé.txt', data: text('x') },
      { name: 'empty.txt', data: Buffer.alloc(0) },
    ]), limits);
    assert.deepEqual(entries.map((e) => e.name), ['a.txt', 'ünï/cødé.txt', 'empty.txt']);
    assert.equal(entries[0].data.toString(), 'hello '.repeat(500));
    assert.equal(entries[2].data.length, 0);
  });

  it('rejects anything that is not a zip, or is damaged', () => {
    assert.throws(() => readZip(text('not a zip at all'), limits), ZipError);
    assert.throws(() => readZip(Buffer.alloc(0), limits), ZipError);
    const zip = createZip([{ name: 'a.txt', data: text('hello world '.repeat(100)) }]);
    const flipped = Buffer.from(zip);
    flipped[40] ^= 0xff; // inside the packed data
    assert.throws(() => readZip(flipped, limits), /damaged/);
    assert.throws(() => readZip(zip.subarray(0, zip.length - 30), limits), ZipError);
  });

  it('enforces size and count limits before inflating', () => {
    const big = createZip([{ name: 'big.txt', data: Buffer.alloc(3_000_000) }]); // compresses to almost nothing
    assert.ok(big.length < 10_000);
    assert.throws(() => readZip(big, limits), /too large/);
    const many = createZip(Array.from({ length: 5 }, (_, i) => ({ name: `f${i}`, data: text('x') })));
    assert.throws(() => readZip(many, { ...limits, maxEntries: 4 }), /too many/);
    const sum = createZip(Array.from({ length: 3 }, (_, i) => ({ name: `f${i}`, data: Buffer.alloc(900_000) })));
    assert.throws(() => readZip(sum, limits), /too large once unpacked/);
  });

  it('refuses a file that claims to be smaller than it is', () => {
    const zip = createZip([{ name: 'a.txt', data: text('a'.repeat(5000)) }]);
    const lying = Buffer.from(zip);
    const central = lying.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    lying.writeUInt32LE(10, central + 24); // declared size
    assert.throws(() => readZip(lying, limits), ZipError);
  });

  it('refuses encrypted files', () => {
    const zip = createZip([{ name: 'a.txt', data: text('secret') }]);
    const encrypted = Buffer.from(zip);
    const central = encrypted.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    encrypted.writeUInt16LE(encrypted.readUInt16LE(central + 8) | 1, central + 8);
    assert.throws(() => readZip(encrypted, limits), /Password/);
  });
});

describe('parseBackup', () => {
  it('reads settings, widgets, notes and read markers', () => {
    const backup = parseBackup(goodZip());
    assert.equal(backup.bundle.settings.title, 'Restored');
    assert.equal(backup.bundle.widgets.length, 3);
    assert.equal(backup.notes.get('scratch'), '# Restored note\n');
    assert.deepEqual(backup.read, { news: { 'a-key': 123 } }, 'entries with invalid widget ids are dropped');
  });

  it('accepts a zip of the whole data folder (one top-level folder) and reports unused files', () => {
    const wrapped = createZip([
      { name: 'data/config.yaml', data: text(CONFIG) },
      { name: 'data/categories.yaml', data: text(CATEGORIES) },
      { name: 'data/widgets.yaml', data: text(WIDGETS) },
      { name: 'data/notes/scratch.md', data: text('n') },
      { name: 'data/cache/feeds.json', data: text('{}') },
    ]);
    const backup = parseBackup(wrapped);
    assert.equal(backup.notes.get('scratch'), 'n');
    assert.deepEqual(backup.ignored, ['data/cache/feeds.json']);
  });

  it('reads saved articles and drops invalid entries', () => {
    const backup = parseBackup(
      goodZip([
        {
          name: 'state/saved.json',
          data: text(JSON.stringify({ news: { 'a-key': { key: 'a-key', title: 'Kept', link: 'https://example.org/a', source: 'Feed', saved_at: 42 }, bad: { title: 'Bad link', link: 'javascript:x' } }, 'bad id!': { x: { title: 'x' } } })),
        },
      ]),
    );
    assert.deepEqual(backup.saved, {
      news: {
        'a-key': { key: 'a-key', title: 'Kept', link: 'https://example.org/a', source: 'Feed', saved_at: 42 },
        bad: { key: 'bad', title: 'Bad link', link: '', source: '', saved_at: backup.saved!.news.bad.saved_at },
      },
    });
    assert.equal(backup.ignored.includes('state/saved.json'), false);
    assert.throws(() => parseBackup(goodZip([{ name: 'state/saved.json', data: text('not json') }])), /state\/saved\.json/);
  });

  it('ignores note names that are not valid ids (no path tricks)', () => {
    const backup = parseBackup(goodZip([{ name: 'notes/../../evil.md', data: text('x') }, { name: 'notes/Bad Name.md', data: text('x') }]));
    assert.deepEqual([...backup.notes.keys()], ['scratch']);
    assert.equal(backup.ignored.length, 2);
  });

  it('explains what is wrong', () => {
    assert.throws(() => parseBackup(createZip([{ name: 'x.txt', data: text('x') }])), /does not look like a KickPage backup \(missing config.yaml, categories.yaml, widgets.yaml\)/);
    const brokenYaml = createZip([
      { name: 'config.yaml', data: text('title: [unclosed') },
      { name: 'categories.yaml', data: text(CATEGORIES) },
      { name: 'widgets.yaml', data: text(WIDGETS) },
    ]);
    assert.throws(() => parseBackup(brokenYaml), /config\.yaml/);
    const badWidget = createZip([
      { name: 'config.yaml', data: text(CONFIG) },
      { name: 'categories.yaml', data: text(CATEGORIES) },
      { name: 'widgets.yaml', data: text(WIDGETS.replace('category_id: home\n    order: 0', 'category_id: nowhere\n    order: 0')) },
    ]);
    assert.throws(() => parseBackup(badWidget), /nowhere/);
    assert.throws(() => parseBackup(goodZip([{ name: 'notes/long.md', data: text('x'.repeat(200_001)) }])), /too long/);
  });
});

describe('data directory', () => {
  it('fills an empty folder from the example, and never overwrites', async () => {
    const root = await temp();
    const example = join(root, 'example');
    await mkdir(join(example, 'notes'), { recursive: true });
    await writeFile(join(example, 'widgets.yaml'), 'widgets: []\n');
    await writeFile(join(example, 'notes', 'a.md'), 'sample');
    const dir = join(root, 'data');

    assert.match((await prepareDataDir({ dir, exampleDir: example })) ?? '', /starter configuration/);
    assert.equal(await readFile(join(dir, 'notes', 'a.md'), 'utf8'), 'sample');

    await writeFile(join(dir, 'widgets.yaml'), 'mine\n');
    await rm(join(dir, 'notes', 'a.md'));
    assert.equal(await prepareDataDir({ dir, exampleDir: example }), null);
    assert.equal(await readFile(join(dir, 'widgets.yaml'), 'utf8'), 'mine\n');
    assert.deepEqual(await readdir(join(dir, 'notes')), [], 'a note you deleted does not come back');
    await rm(root, { recursive: true, force: true });
  });

  it('copies an old config folder once, and leaves the original in place', async () => {
    const root = await temp();
    const legacy = join(root, 'config');
    await mkdir(legacy);
    await writeFile(join(legacy, 'widgets.yaml'), 'legacy\n');
    const dir = join(root, 'data');
    assert.match((await prepareDataDir({ dir, exampleDir: join(root, 'none'), legacyDir: legacy })) ?? '', /Copied your existing configuration/);
    assert.equal(await readFile(join(dir, 'widgets.yaml'), 'utf8'), 'legacy\n');
    assert.equal(await readFile(join(legacy, 'widgets.yaml'), 'utf8'), 'legacy\n');
    await writeFile(join(legacy, 'widgets.yaml'), 'changed later\n');
    await prepareDataDir({ dir, exampleDir: join(root, 'none'), legacyDir: legacy });
    assert.equal(await readFile(join(dir, 'widgets.yaml'), 'utf8'), 'legacy\n');
    await rm(root, { recursive: true, force: true });
  });

  it('the shipped starter configuration is complete and valid', async () => {
    const root = await temp();
    const dir = join(root, 'data');
    await prepareDataDir({ dir, exampleDir: join(import.meta.dirname, '../config.example') });
    const app = await buildApp({ configDir: dir, scheduler: false });
    const state = (await app.inject({ method: 'GET', url: '/api/state' })).json();
    assert.ok(state.widgets.length > 5);
    assert.ok((await readFile(join(dir, 'notes', 'welcome-notes.md'), 'utf8')).includes('Scratchpad'));
    await app.close();
    await rm(root, { recursive: true, force: true });
  });
});

describe('export and import everything', () => {
  const send = (app: Awaited<ReturnType<typeof buildApp>>, body: Buffer, headers: Record<string, string> = {}) =>
    app.inject({ method: 'POST', url: '/api/restore', payload: body, headers: { 'x-kickpage': '1', 'content-type': 'application/zip', ...headers } });

  it('round trips workspace settings through a full restore', async (t) => {
    const dir = await temp();
    const app = await buildApp({ configDir: dir, scheduler: false });
    t.after(async () => { await app.close(); await rm(dir, { recursive: true }); });
    const patch = (workspaces: object[]) => app.inject({ method: 'PATCH', url: '/api/settings',
      headers: { 'x-kickpage': '1' }, payload: { workspaces } });
    const saved = await patch([{ id: 'work', name: 'Work', widgets: ['tasks'], theme: 'paper', automatic: true }]);
    assert.equal(saved.statusCode, 200);
    const zip = await app.inject('/api/backup');
    await patch([]);
    const result = await send(app, zip.rawPayload);
    assert.equal(result.statusCode, 200, result.body);
    assert.deepEqual((await app.inject('/api/state')).json().settings.workspaces, saved.json().settings.workspaces);
  });

  it('round trips 215 large notes above the old 40 MiB ceiling', async (t) => {
    const dir = await temp();
    const app = await buildApp({ configDir: dir, scheduler: false });
    t.after(async () => { await app.close(); await rm(dir, { recursive: true }); });
    const body = 'a'.repeat(199_000);
    for (let i = 0; i < 215; i++) await writeFile(join(dir, 'notes', 'note' + i + '.md'), body);
    const zip = await app.inject('/api/backup');
    assert.equal(zip.statusCode, 200);
    await rm(join(dir, 'notes'), { recursive: true });
    await mkdir(join(dir, 'notes'));
    const result = await send(app, zip.rawPayload);
    assert.equal(result.statusCode, 200, result.body);
    assert.equal(result.json().summary.notes, 215);
    for (let i = 0; i < 215; i++) assert.equal(await readFile(join(dir, 'notes', 'note' + i + '.md'), 'utf8'), body);
  });

  it('refuses an unusable export or safety copy without replacing live data', async (t) => {
    const dir = await temp();
    const app = await buildApp({ configDir: dir, scheduler: false });
    t.after(async () => { await app.close(); await rm(dir, { recursive: true }); });
    const path = join(dir, 'notes', 'huge.md');
    await writeFile(path, Buffer.alloc(BACKUP_LIMITS.maxFileBytes + 1));
    const result = await app.inject('/api/backup');
    assert.equal(result.statusCode, 422);
    assert.equal(result.headers['content-disposition'], undefined);
    assert.equal((await send(app, goodZip())).statusCode, 422);
    assert.deepEqual(await readdir(join(dir, 'notes')), ['huge.md']);
    assert.throws(() => parseBackup(Buffer.alloc(MAX_BACKUP_BYTES + 1)), /compressed/);
  });

  it('keeps distinct recovery copies even with the same timestamp', async (t) => {
    const dir = await temp();
    const app = await buildApp({ configDir: dir, scheduler: false });
    t.after(async () => { await app.close(); await rm(dir, { recursive: true }); });
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const results = await Promise.all([send(app, goodZip()), send(app, goodZip())]);
    const names = results.map((r) => r.json().summary.safety_copy);
    assert.notEqual(names[0], names[1]);
    const copies = await Promise.all(names.map(async (name) => parseBackup(await readFile(join(dir, name)))));
    assert.deepEqual(copies.map((copy) => copy.notes.size).sort(), [0, 1]);
  });

  it('rolls back all replacements on a late failure, including absent files', async (t) => {
    const dir = await temp();
    t.after(() => rm(dir, { recursive: true }));
    const store = new ConfigStore(dir);
    await store.init();
    const original = store.revision;
    await writeFile(join(dir, 'notes', 'old.md'), 'old');
    await writeFile(join(dir, 'state', 'saved.json'), '{}');
    await writeFile(join(dir, 'background', 'old.png'), 'old');
    const refresh = store.refresh.bind(store);
    t.mock.method(store, 'refresh', async () => { await refresh(); throw new Error('late failure'); }, { times: 1 });
    await assert.rejects(restoreTransaction(store, parseBackup(goodZip()), async () => {}), /late failure/);
    assert.equal(store.revision, original);
    assert.deepEqual(await readdir(store.notesDir), ['old.md']);
    assert.equal(await readFile(join(store.notesDir, 'old.md'), 'utf8'), 'old');
    assert.deepEqual(await readdir(store.stateDir), ['saved.json']);
    assert.deepEqual(await readdir(store.backgroundDir), ['old.png']);
    assert.ok(!(await readdir(dir)).includes('tasks'));
  });

  it('recovers an interrupted swap before creating defaults on startup', async (t) => {
    const dir = await temp();
    t.after(() => rm(dir, { recursive: true }));
    const store = new ConfigStore(dir);
    await store.init();
    const pending = join(dir, '.restore-pending');
    await mkdir(pending);
    await writeFile(join(dir, 'notes', 'old.md'), 'original');
    await rename(store.notesDir, join(pending, 'old-3'));
    await mkdir(store.notesDir);
    await writeFile(join(store.notesDir, 'new.md'), 'unfinished');
    await rename(join(dir, 'config.yaml'), join(pending, 'old-0'));
    const app = await buildApp({ configDir: dir, scheduler: false });
    t.after(() => app.close());
    assert.equal((await app.inject('/api/state')).json().revision, store.revision);
    assert.deepEqual(await readdir(store.notesDir), ['old.md']);
    assert.ok(!(await readdir(dir)).includes('.restore-pending'));
  });

  it('keeps writes on either side of a snapshot, even when it fails', async () => {
    const gate = new DataGate();
    const log: string[] = [];
    const first = gate.run(false, async () => { await Promise.resolve(); log.push('before'); });
    const snapshot = gate.run(true, async () => { log.push('snapshot'); throw new Error('failed'); });
    const last = gate.run(false, () => log.push('after'));
    await Promise.all([first, assert.rejects(snapshot, /failed/), last]);
    assert.deepEqual(log, ['before', 'snapshot', 'after']);
  });

  it('moves a whole setup from one server to another', async () => {
    const [a, b] = [await temp(), await temp()];
    const source = await buildApp({ configDir: a, scheduler: false });
    const call = (app: typeof source, method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) =>
      app.inject({ method, url, payload, headers: { 'x-kickpage': '1' } });
    await call(source, 'POST', '/api/widgets', { type: 'bookmarks', title: 'Mine', category_id: 'home', settings: { links: [{ title: 'One', url: 'https://one.example' }] } });
    const note = (await call(source, 'POST', '/api/widgets', { type: 'notes', title: 'Notes', category_id: 'home' })).json().widgets.find((w: { title: string }) => w.title === 'Notes');
    await call(source, 'PUT', `/api/notes/${note.id}`, { content: 'remember **this**' });
    const backup = (await call(source, 'GET', '/api/backup')).rawPayload;

    const target = await buildApp({ configDir: b, scheduler: false });
    await call(target, 'POST', '/api/widgets', { type: 'notes', title: 'Old', category_id: 'home' });
    const oldNote = (await call(target, 'GET', '/api/state')).json().widgets[0];
    await call(target, 'PUT', `/api/notes/${oldNote.id}`, { content: 'old text' });

    const response = await send(target, backup);
    assert.equal(response.statusCode, 200, response.body);
    const result = response.json();
    assert.deepEqual(result.widgets.map((w: { title: string }) => w.title).sort(), ['Mine', 'Notes']);
    assert.equal(result.summary.links, 1);
    assert.equal(result.summary.notes, 1);
    assert.equal((await call(target, 'GET', `/api/notes/${note.id}`)).json().content, 'remember **this**');
    assert.deepEqual(await readdir(join(b, 'notes')), [`${note.id}.md`], 'notes that are not in the backup are removed');
    assert.equal(result.revision, (await call(target, 'GET', '/api/state')).json().revision);

    const safety = await readdir(join(b, 'backups'));
    assert.equal(safety.length, 1);
    assert.match(result.summary.safety_copy, /^backups\/before-restore-.*\.zip$/);
    const saved = parseBackup(await readFile(join(b, 'backups', safety[0])));
    assert.equal([...saved.notes.values()][0], 'old text', 'the previous data can be restored again');

    assert.equal((await call(target, 'GET', '/api/backup')).rawPayload.includes('backups/'), false, 'safety copies are not part of a backup');
    await Promise.all([source.close(), target.close(), rm(a, { recursive: true, force: true }), rm(b, { recursive: true, force: true })]);
  });

  it('changes nothing when the backup is bad', async () => {
    const dir = await temp();
    const app = await buildApp({ configDir: dir, scheduler: false });
    const before = await readFile(join(dir, 'widgets.yaml'), 'utf8');
    const bad = createZip([
      { name: 'config.yaml', data: text(CONFIG) },
      { name: 'categories.yaml', data: text(CATEGORIES) },
      { name: 'widgets.yaml', data: text(WIDGETS.replace('type: rss', 'type: rocket')) },
    ]);
    for (const body of [bad, text('plain text'), Buffer.alloc(0)]) {
      const response = await send(app, body);
      assert.equal(response.statusCode, 400, response.body);
      assert.ok(response.json().error.length > 5);
    }
    assert.equal(await readFile(join(dir, 'widgets.yaml'), 'utf8'), before);
    assert.equal((await readdir(dir)).includes('backups'), false, 'no safety copy for a failed restore');
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('requires the X-KickPage header and a zip content type, and keeps only the newest safety copies', async () => {
    const dir = await temp();
    const app = await buildApp({ configDir: dir, scheduler: false });
    const zip = goodZip();
    assert.equal((await app.inject({ method: 'POST', url: '/api/restore', payload: zip, headers: { 'content-type': 'application/zip' } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/api/restore', payload: '{}', headers: { 'x-kickpage': '1', 'content-type': 'application/json' } })).statusCode, 400);

    await mkdir(join(dir, 'backups'), { recursive: true });
    for (let n = 1; n <= 7; n++) await writeFile(join(dir, 'backups', `before-restore-2020-01-0${n}T00-00-00.zip`), 'x');
    assert.equal((await send(app, zip)).statusCode, 200);
    const kept = await readdir(join(dir, 'backups'));
    assert.equal(kept.length, 5);
    assert.ok(!kept.includes('before-restore-2020-01-01T00-00-00.zip'));
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('is behind the login, like every other API call', async () => {
    const dir = await temp();
    const app = await buildApp({ configDir: dir, scheduler: false, auth: { password: 'pw' } });
    assert.equal((await send(app, goodZip())).statusCode, 401);
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
});
