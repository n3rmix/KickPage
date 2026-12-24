import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { parse } from 'yaml';
import { writeFileAtomic } from '../server/atomic.ts';
import { ConfigError, validateBundle } from '../server/schema.ts';
import { ConfigStore } from '../server/store.ts';

const dirs: string[] = [];
const temp = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kickpage-'));
  dirs.push(dir);
  return dir;
};
after(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));

const bundle = (widgets: unknown[] = [], settings: unknown = {}) => ({
  settings,
  categories: { categories: [{ id: 'home', name: 'Home' }] },
  widgets: { widgets },
});
const widget = { id: 'w1', type: 'bookmarks', title: 'Links', category_id: 'home' };

describe('config validation', () => {
  it('accepts the shipped sample config', async () => {
    const read = async (name: string) => parse(await readFile(resolve(import.meta.dirname, '../config.example', name), 'utf8'));
    const result = validateBundle({
      settings: await read('config.yaml'),
      categories: await read('categories.yaml'),
      widgets: await read('widgets.yaml'),
    });
    assert.ok(result.widgets.length >= 4);
  });

  it('applies defaults', () => {
    const result = validateBundle(bundle([widget]));
    assert.equal(result.settings.theme, 'dark');
    assert.equal(result.widgets[0].span, 1);
    assert.deepEqual(result.widgets[0].settings, { links: [], layout: 'list' });
  });

  it('gives categories without a chosen color different ones and keeps chosen ones', () => {
    const colors = (list: (string | undefined)[]) => {
      const input = bundle([]);
      input.categories = { categories: list.map((color, i) => ({ id: i ? `c${i}` : 'home', name: `C${i}`, order: i, ...(color && { color }) })) } as never;
      return validateBundle(input).categories.map((category) => category.color);
    };
    assert.deepEqual(colors([undefined, undefined, undefined]), ['orange', 'blue', 'green']);
    assert.deepEqual(colors([undefined, 'orange', undefined]), ['blue', 'orange', 'green']);
    assert.deepEqual(colors(['pink', 'pink']), ['pink', 'pink']);
    // Saved by an older version, which wrote orange for everything.
    assert.deepEqual(colors(['orange', 'orange', 'orange']), ['orange', 'blue', 'green']);
    assert.deepEqual(colors(['orange']), ['orange']);
    assert.equal(new Set(colors(Array(8).fill(undefined))).size, 8);
  });

  const invalid: [string, ReturnType<typeof bundle>, RegExp][] = [
    ['unknown theme', bundle([], { theme: 'no-such-theme' }), /theme/],
    ['misspelled key', bundle([], { thme: 'dark' }), /thme/],
    ['unknown category', bundle([{ ...widget, category_id: 'nope' }]), /unknown category/],
    ['duplicate widget id', bundle([widget, widget]), /duplicate widget id/],
    ['path traversal id', bundle([{ ...widget, id: '../../etc' }]), /widgets\.0\.id/],
    ['javascript: link', bundle([{ ...widget, settings: { links: [{ title: 'x', url: 'javascript:alert(1)' }] } }]), /url/],
    ['non-http feed', bundle([{ ...widget, type: 'rss', settings: { feeds: [{ name: 'x', feed_url: 'file:///etc/passwd' }] } }]), /feed_url/],
    ['span out of range', bundle([{ ...widget, span: 4 }]), /span/],
    ['missing default category', bundle([], { default_category: 'gone' }), /default_category/],
  ];
  for (const [name, input, expected] of invalid) {
    it(`rejects ${name}`, () => {
      assert.throws(() => validateBundle(input), (e: ConfigError) => e instanceof ConfigError && expected.test(e.message));
    });
  }
});

describe('atomic writes', () => {
  it('replaces content and leaves no temp files', async () => {
    const dir = await temp();
    const path = join(dir, 'a.yaml');
    await writeFileAtomic(path, 'one');
    await writeFileAtomic(path, 'two');
    assert.equal(await readFile(path, 'utf8'), 'two');
    assert.deepEqual(await readdir(dir), ['a.yaml']);
  });

  it('keeps the target and cleans up when the rename fails', async () => {
    const dir = await temp();
    const path = join(dir, 'taken');
    await writeFileAtomic(join(dir, 'keep'), 'safe');
    await import('node:fs/promises').then((fs) => fs.mkdir(path));
    await assert.rejects(writeFileAtomic(path, 'data'));
    assert.deepEqual((await readdir(dir)).sort(), ['keep', 'taken']);
  });

  it('never exposes a partial file to concurrent readers', async () => {
    const path = join(await temp(), 'big');
    const versions = ['a'.repeat(200_000), 'b'.repeat(200_000)];
    await writeFileAtomic(path, versions[0]);
    let writing = true;
    const writer = (async () => {
      for (let i = 0; i < 30; i++) await writeFileAtomic(path, versions[i % 2]);
      writing = false;
    })();
    while (writing) assert.ok(versions.includes(await readFile(path, 'utf8')));
    await writer;
  });
});

describe('config store', () => {
  it('creates defaults and persists changes', async () => {
    const dir = await temp();
    const store = new ConfigStore(dir);
    await store.init();
    await store.mutate((d) => void (d.settings.theme = 'retro-terminal'));
    assert.match(await readFile(join(dir, 'config.yaml'), 'utf8'), /theme: retro-terminal/);
  });

  it('refuses invalid changes without touching disk', async () => {
    const dir = await temp();
    const store = new ConfigStore(dir);
    await store.init();
    const before = await readFile(join(dir, 'categories.yaml'), 'utf8');
    await assert.rejects(store.mutate((d) => void (d.categories = [])), ConfigError);
    assert.equal(await readFile(join(dir, 'categories.yaml'), 'utf8'), before);
  });

  it('picks up disk edits, keeps the last good config on errors and never overwrites a broken file', async () => {
    const dir = await temp();
    const store = new ConfigStore(dir);
    await store.init();
    const path = join(dir, 'config.yaml');

    await writeFile(path, 'title: Edited\n');
    await store.refresh();
    assert.equal(store.data.settings.title, 'Edited');

    await writeFile(path, 'title: [unclosed\n');
    await store.refresh();
    assert.match(store.error!, /config\.yaml/);
    assert.equal(store.data.settings.title, 'Edited');
    await assert.rejects(store.mutate(() => {}), /Fix the config files/);
    assert.equal(await readFile(path, 'utf8'), 'title: [unclosed\n');

    await writeFile(path, 'title: Fixed\n');
    await store.refresh();
    assert.equal(store.error, null);
  });

  it('rejects a stale revision', async () => {
    const dir = await temp();
    const store = new ConfigStore(dir);
    await store.init();
    const stale = store.revision;
    await writeFile(join(dir, 'config.yaml'), 'title: Someone else\n');
    await assert.rejects(store.mutate((d) => void (d.settings.title = 'Mine'), stale), /changed in the meantime/);
    assert.equal(store.data.settings.title, 'Someone else');
  });

  it('serialises concurrent changes', async () => {
    const store = new ConfigStore(await temp());
    await store.init();
    await Promise.all(
      [1, 2, 3, 4, 5].map((n) => store.mutate((d) => void d.categories.push({ id: `c${n}`, name: `C${n}`, icon: '', color: 'orange', order: n }))),
    );
    assert.equal(store.data.categories.length, 6);
  });

  it('fails to start on an invalid file', async () => {
    const dir = await temp();
    await writeFile(join(dir, 'config.yaml'), 'theme: no-such-theme\n');
    await assert.rejects(new ConfigStore(dir).init(), ConfigError);
  });
});
