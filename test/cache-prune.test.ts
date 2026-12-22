import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { FeedService } from '../server/feeds.ts';

const filename = (url: string) => `${createHash('sha256').update(url).digest('hex').slice(0, 32)}.json`;

describe('feed cache prune', () => {
  const options = () => ({ timeoutMs: 1000, allowPrivate: false });

  it('removes cache files of feeds that no widget uses, and keeps the rest', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kickpage-cache-'));
    const used = 'https://used.example/feed.xml';
    const stale = 'https://stale.example/feed.xml';
    await writeFile(join(dir, filename(used)), '{}');
    await writeFile(join(dir, filename(stale)), '{}');
    await writeFile(join(dir, 'notes.txt'), 'keep me');

    const service = new FeedService(dir, options);
    assert.equal(await service.prune([used]), 1);
    assert.deepEqual((await readdir(dir)).sort(), [filename(used), 'notes.txt'].sort());

    // A folder that does not exist yet is not an error.
    assert.equal(await new FeedService(join(dir, 'missing'), options).prune([used]), 0);
    await rm(dir, { recursive: true, force: true });
  });

  it('prunes on the first scheduler tick', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kickpage-cache-'));
    const active = 'https://active.example/feed.xml';
    // A fresh cache entry means the feed is not due, so no network request happens.
    const entry = { url: active, title: '', items: [], fetchedAt: new Date().toISOString(), attemptedAt: new Date().toISOString(), error: null };
    await writeFile(join(dir, filename(active)), JSON.stringify(entry));
    await writeFile(join(dir, filename('https://old.example/feed.xml')), '{}');

    const service = new FeedService(dir, options);
    // No feed is due (empty list means nothing to fetch), but the prune still runs.
    service.startScheduler(async () => [{ url: active, intervalMinutes: 60 }]);
    for (let n = 0; n < 50 && (await readdir(dir)).length > 1; n++) await new Promise((resolve) => setTimeout(resolve, 20));
    service.stop();

    assert.deepEqual(await readdir(dir), [filename(active)]);
    await rm(dir, { recursive: true, force: true });
  });
});
