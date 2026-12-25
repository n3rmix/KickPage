import assert from 'node:assert/strict';
import { it } from 'node:test';
import { settingsSchema } from '../server/schema.ts';
import { matchesWorkspace } from '../web/src/workspace-rules.ts';
import { changes } from '../web/src/pulse-delta.ts';
import { parseTask, fuzzy } from '../web/src/command-parser.ts';

it('matches overnight schedules on the starting weekday and respects exclusive event ends', () => {
  const w = settingsSchema.parse({ workspaces: [{ id: 'night', name: 'Night', widgets: ['notes'],
    days: [1], start: '22:00', end: '02:00', automatic: true }] }).workspaces[0];
  assert.ok(matchesWorkspace(w, new Date(2026, 0, 6, 1), []));
  assert.ok(!matchesWorkspace(w, new Date(2026, 0, 6, 2), []));
  assert.ok(!matchesWorkspace(w, new Date(2026, 0, 5, 1), []));
  w.event = 'call';
  const event = { title: 'On Call', all_day: true, start: '2026-01-05', end: '2026-01-06',
    location: '', meeting: '', calendar: '', color: '' };
  assert.ok(matchesWorkspace(w, new Date(2026, 0, 5, 22), [event]));
  assert.ok(!matchesWorkspace(w, new Date(2026, 0, 6, 1), [event]));
  assert.ok(!settingsSchema.safeParse({ workspaces: [{ ...w, end: '24:99' }] }).success);
  assert.ok(!settingsSchema.safeParse({ workspaces: [w, w] }).success);
});

it('recognizes local dates and fuzzy commands without silently dropping invalid dates', () => {
  assert.deepEqual(parseTask('Review tomorrow', new Date(2026, 11, 31)), { title: 'Review', due: '2027-01-01' });
  assert.equal(parseTask('Review 2026-02-30').due, '');
  assert.ok(fuzzy('Download backup', 'bkp') < Infinity);
  assert.equal(fuzzy('Pulse', 'esp'), Infinity);
});

it('distinguishes coverage updates, revisions, new CVEs, tasks and service recoveries', () => {
  const r = { key: 'a', version: 'v1', feed: 'x', title: 'Report', link: '', published: null, snippet: '', source: 'X', matches: ['test'], cves: ['CVE-2026-1234'] };
  const service = { key: 's', name: 'Service', widget: 'status', ok: false, since: '', checked: '' };
  const data = { stories: [[r]], services: [service], pending: [{ key: 't', title: 'Task', due: '2026-01-02', widget: 'tasks' }], feeds: 1, warnings: [] };
  const first = changes(data, '2026-01-01');
  assert.equal(first.interruptions.length, 1);
  assert.equal(changes(data, '2026-01-01', first.snapshot).stories.length, 0);
  data.stories[0].push({ ...r, key: 'b', feed: 'y' });
  r.version = 'v2';
  service.ok = true;
  const next = changes(data, '2026-01-02', first.snapshot);
  assert.equal(next.fresh, 1);
  assert.equal(next.stories[0].changed.length, 2);
  assert.equal(next.stories[0].updated, true);
  assert.equal(next.stories[0].feeds, 2);
  assert.equal(next.recovered.length, 1);
  assert.equal(next.newTasks.length, 1);
  assert.deepEqual(next.newCves, []);
  const restored = { ...service, outage: '2026-01-03T12:00:00Z' };
  const outage = changes({ ...data, services: [restored] }, '2026-01-03', next.snapshot);
  assert.equal(outage.interruptions.length, 1);
  assert.equal(outage.recovered.length, 1);
  assert.equal(changes({ ...data, services: [restored] }, '2026-01-03', outage.snapshot).interruptions.length, 0);
});
