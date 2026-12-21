import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { parse } from 'yaml';
import { validateBundle } from '../server/schema.ts';
import { resolveSearch } from '../web/src/widgets/search-routes.ts';
import type { SearchRoute } from '../web/src/widgets/search-routes.ts';

const DEFAULT = 'https://duck.example/?q=%s';
const routes: SearchRoute[] = [
  { name: 'GitHub', prefix: 'gh', transform: 'none', url_template: 'https://gh.example/s?q=%s' },
  { name: 'CVE', pattern: '^CVE-\\d{4}-\\d{4,}$', transform: 'upper', url_template: 'https://nvd.example/%s' },
  { name: '', prefix: '!w', transform: 'lower', url_template: 'https://wiki.example/?s=%s' },
  { name: 'Broken', pattern: '(', transform: 'none', url_template: 'https://never.example/%s' },
];

describe('search routing', () => {
  it('falls back to the default engine', () => {
    assert.deepEqual(resolveSearch('hello world', DEFAULT, routes), { url: 'https://duck.example/?q=hello%20world', name: '' });
  });
  it('routes by keyword and sends only the rest of the query', () => {
    assert.deepEqual(resolveSearch('  GH  fastify  routing ', DEFAULT, routes), { url: 'https://gh.example/s?q=fastify%20routing', name: 'GitHub' });
  });
  it('does not treat a keyword alone, or a longer word, as a route', () => {
    assert.equal(resolveSearch('gh', DEFAULT, routes).name, '');
    assert.equal(resolveSearch('github actions', DEFAULT, routes).name, '');
  });
  it('routes by pattern, ignoring case, and applies the transform', () => {
    assert.deepEqual(resolveSearch('cve-2024-3400', DEFAULT, routes), { url: 'https://nvd.example/CVE-2024-3400', name: 'CVE' });
    assert.equal(resolveSearch('cve-2024-3400 details', DEFAULT, routes).name, '', 'the whole query must match');
  });
  it('supports symbol keywords, a fallback label, and encodes the query', () => {
    assert.deepEqual(resolveSearch('!w A&B/C', DEFAULT, routes), { url: 'https://wiki.example/?s=a%26b%2Fc', name: '!w' });
  });
  it('ignores an invalid pattern instead of crashing', () => assert.equal(resolveSearch('(', DEFAULT, routes).name, ''));
  it('handles an empty query', () => assert.equal(resolveSearch('   ', DEFAULT, routes).name, ''));
});

describe('route validation', () => {
  const bundle = (routes: unknown[]) =>
    validateBundle({
      settings: {},
      categories: { categories: [{ id: 'home', name: 'Home' }] },
      widgets: { widgets: [{ id: 's', type: 'search', title: 'S', category_id: 'home', settings: { routes } }] },
    });
  const ok = { prefix: 'gh', url_template: 'https://x.example/?q=%s' };

  it('accepts prefix and pattern routes', () => {
    assert.doesNotThrow(() => bundle([ok, { pattern: '^\\d+$', url_template: 'https://x.example/%s' }]));
  });
  it('needs exactly one of prefix and pattern', () => {
    assert.throws(() => bundle([{ url_template: ok.url_template }]), /either a prefix or a pattern/);
    assert.throws(() => bundle([{ ...ok, pattern: 'x' }]), /either a prefix or a pattern/);
  });
  it('rejects bad prefixes, templates, slow and invalid patterns', () => {
    assert.throws(() => bundle([{ ...ok, prefix: 'two words' }]), /without spaces/);
    assert.throws(() => bundle([{ ...ok, url_template: 'https://x.example/' }]), /containing %s/);
    assert.throws(() => bundle([{ ...ok, url_template: 'javascript:alert(%s)' }]), /http\(s\)/);
    assert.throws(() => bundle([{ pattern: '(a+)+$', url_template: ok.url_template }]), /too slow/);
    assert.throws(() => bundle([{ pattern: '[', url_template: ok.url_template }]), /invalid regular expression/);
  });
});

it('the shipped sample config still validates', async () => {
  const read = async (name: string) => parse(await readFile(resolve(import.meta.dirname, '../config.example', name), 'utf8'));
  const result = validateBundle({ settings: await read('config.yaml'), categories: await read('categories.yaml'), widgets: await read('widgets.yaml') });
  const search = result.widgets.find((w) => w.type === 'search');
  assert.ok(search?.type === 'search' && search.settings.routes.length >= 4);
});
