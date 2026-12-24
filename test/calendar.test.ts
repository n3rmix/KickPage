/** The Google Calendar widget: reading iCal files, sorting into days, and keeping the addresses secret. */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { buildApp } from '../server/app.ts';
import { calendarName, eventsBetween, fromWallClock, parseCalendar } from '../server/ical.ts';
import { readZip } from '../server/zip.ts';
import { agenda, dayLabel } from '../web/src/widgets/calendar-days.ts';
import type { AgendaEvent } from '../web/src/widgets/calendar-days.ts';

const cleanup: (() => unknown)[] = [];
after(async () => {
  for (const task of cleanup.reverse()) await task();
});

// Berlin, the way Google writes it.
const BERLIN = `BEGIN:VTIMEZONE
TZID:Europe/Berlin
X-LIC-LOCATION:Europe/Berlin
BEGIN:DAYLIGHT
TZOFFSETFROM:+0100
TZOFFSETTO:+0200
TZNAME:CEST
DTSTART:19700329T020000
RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU
END:DAYLIGHT
BEGIN:STANDARD
TZOFFSETFROM:+0200
TZOFFSETTO:+0100
TZNAME:CET
DTSTART:19701025T030000
RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU
END:STANDARD
END:VTIMEZONE`;
const calendar = (events: string[], zones = BERLIN) =>
  ['BEGIN:VCALENDAR', 'PRODID:-//Google Inc//Google Calendar 70.9054//EN', 'VERSION:2.0', 'X-WR-CALNAME:Work', 'X-WR-TIMEZONE:Europe/Berlin', zones, ...events.map((e) => `BEGIN:VEVENT\n${e}\nEND:VEVENT`), 'END:VCALENDAR']
    .filter(Boolean)
    .join('\n')
    .replace(/\n/g, '\r\n');
const between = (events: string[], from: string, to: string, zones?: string) => eventsBetween(parseCalendar(calendar(events, zones)), Date.parse(from), Date.parse(to));

describe('iCal files', () => {
  it('reads names, times in UTC, escaped text, places and Meet links', () => {
    const [event] = between(['UID:1@google.com\nDTSTART:20260310T090000Z\nDTEND:20260310T093000Z\nSUMMARY:Plan\\, review\\; ship\nLOCATION:Room 1\\nBerlin\nX-GOOGLE-CONFERENCE:https://meet.google.com/abc-defg-hij'], '2026-03-01', '2026-04-01');
    assert.equal(calendarName(parseCalendar(calendar([]))), 'Work');
    assert.deepEqual({ ...event, key: '' }, { key: '', title: 'Plan, review; ship', start: '2026-03-10T09:00:00.000Z', end: '2026-03-10T09:30:00.000Z', all_day: false, location: 'Room 1\nBerlin', meeting: 'https://meet.google.com/abc-defg-hij' });
  });

  it('keeps the clock time of a weekly event when the clocks change', () => {
    const events = between(['UID:w\nDTSTART;TZID=Europe/Berlin:20250106T090000\nDTEND;TZID=Europe/Berlin:20250106T100000\nRRULE:FREQ=WEEKLY;BYDAY=MO\nSUMMARY:Weekly'], '2026-03-20', '2026-04-08');
    assert.deepEqual(events.map((e) => e.start), ['2026-03-23T08:00:00.000Z', '2026-03-30T07:00:00.000Z', '2026-04-06T07:00:00.000Z']);
  });

  it('respects moved, cancelled and left out dates, also when a date moves into the span from far away', () => {
    const at = (day: string) => `DTSTART;TZID=Europe/Berlin:${day}T090000\nDTEND;TZID=Europe/Berlin:${day}T100000`;
    const events = between(
      [
        `UID:s\n${at('20260601')}\nRRULE:FREQ=DAILY;COUNT=60\nEXDATE;TZID=Europe/Berlin:20260602T090000\nSUMMARY:Daily`,
        `UID:s\nRECURRENCE-ID;TZID=Europe/Berlin:20260603T090000\nDTSTART;TZID=Europe/Berlin:20260603T140000\nDTEND;TZID=Europe/Berlin:20260603T150000\nSUMMARY:Daily (moved)`,
        `UID:s\nRECURRENCE-ID:20260604T070000Z\n${at('20260604')}\nSTATUS:CANCELLED\nSUMMARY:Daily`,
        `UID:s\nRECURRENCE-ID;TZID=Europe/Berlin:20260720T090000\n${at('20260605').replaceAll('T09', 'T17').replaceAll('T10', 'T18')}\nSUMMARY:Daily (early)`,
      ],
      '2026-06-01',
      '2026-06-06',
    );
    assert.deepEqual(events.map((e) => [e.title, e.start.slice(5, 16)]), [
      ['Daily', '06-01T07:00'],
      ['Daily (moved)', '06-03T12:00'],
      ['Daily', '06-05T07:00'],
      ['Daily (early)', '06-05T15:00'],
    ]);
  });

  it('keeps all-day events as dates, and drops what is over or cancelled', () => {
    const events = between(
      [
        'UID:a\nDTSTART;VALUE=DATE:20260301\nDTEND;VALUE=DATE:20260304\nSUMMARY:Trip',
        'UID:b\nDTSTART;VALUE=DATE:20240305\nRRULE:FREQ=YEARLY\nSUMMARY:Birthday',
        'UID:c\nDTSTART;VALUE=DATE:20260301\nDTEND;VALUE=DATE:20260302\nSUMMARY:Over',
        'UID:d\nDTSTART:20260305T100000Z\nDTEND:20260305T110000Z\nSTATUS:CANCELLED\nSUMMARY:Off',
        'UID:e\nDTSTART:20260306T100000Z',
      ],
      '2026-03-03T10:00:00Z',
      '2026-03-10',
    );
    assert.deepEqual(events.map((e) => [e.title, e.start, e.end]), [
      ['Trip', '2026-03-01', '2026-03-04'],
      ['Birthday', '2026-03-05', '2026-03-06'],
      ['(No title)', '2026-03-06T10:00:00.000Z', '2026-03-06T10:00:00.000Z'],
    ]);
  });

  it('understands zones without a definition and times without a zone', () => {
    const events = between(
      ['UID:a\nDTSTART;TZID=America/New_York:20260310T090000\nDTEND;TZID=America/New_York:20260310T100000\nSUMMARY:NY', 'UID:b\nDTSTART:20260310T090000\nDTEND:20260310T100000\nSUMMARY:Local'],
      '2026-03-01',
      '2026-04-01',
      '',
    );
    assert.deepEqual(events.map((e) => [e.title, e.start]), [['Local', '2026-03-10T08:00:00.000Z'], ['NY', '2026-03-10T13:00:00.000Z']]);
    assert.equal(new Date(fromWallClock(Date.UTC(2026, 9, 25, 12), 'Europe/Berlin')).toISOString(), '2026-10-25T11:00:00.000Z');
  });

  it('skips broken events, survives endless ones and refuses other files', () => {
    const started = Date.now();
    const events = between(['UID:x\nSUMMARY:No date', 'UID:y\nDTSTART:19000101T000000Z\nRRULE:FREQ=SECONDLY\nSUMMARY:Endless', 'UID:z\nDTSTART:20260302T000000Z\nSUMMARY:Fine'], '2026-03-01', '2026-04-01');
    assert.deepEqual(events.map((e) => e.title), ['Fine']);
    assert.ok(Date.now() - started < 5000);
    for (const other of ['<html></html>', '', 'BEGIN:VCARD\nEND:VCARD']) assert.throws(() => parseCalendar(other), /did not answer with a calendar/);
  });
});

describe('agenda', () => {
  const now = new Date(2026, 2, 3, 10, 0);
  const event = (title: string, start: string | Date, end: string | Date): AgendaEvent => ({
    title, calendar: 'Work', color: 'blue', location: '', meeting: '', all_day: typeof start === 'string',
    start: typeof start === 'string' ? start : start.toISOString(), end: typeof end === 'string' ? end : end.toISOString(),
  });

  it('groups by local day, starts with today and counts what is left', () => {
    const { groups, more } = agenda(
      [
        event('Over', new Date(2026, 2, 3, 8), new Date(2026, 2, 3, 9)),
        event('Running', new Date(2026, 2, 3, 9, 30), new Date(2026, 2, 3, 11)),
        event('Trip', '2026-03-01', '2026-03-05'),
        event('Yesterday', '2026-03-02', '2026-03-03'),
        event('Late', new Date(2026, 2, 4, 20), new Date(2026, 2, 5, 0)),
        event('Last day', new Date(2026, 2, 9, 23), new Date(2026, 2, 9, 23, 30)),
        event('Too far', '2026-03-10', '2026-03-11'),
      ],
      7, 3, now,
    );
    assert.deepEqual(groups.map((g) => [dayLabel(g.day, now), g.events.map((e) => [e.title, e.last_day?.getDate()])]), [
      ['Today', [['Trip', 4], ['Running', undefined]]],
      ['Tomorrow', [['Late', undefined]]],
    ]);
    assert.equal(more, 1);
  });
});

describe('calendar widget', () => {
  const soon = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString().replace(/[-:]|\.\d+/g, '');
  const event = (uid: string, hours: number) => `UID:${uid}\nDTSTART:${soon(hours)}\nDTEND:${soon(hours + 1)}\nSUMMARY:${uid}`;

  it('adds calendars, merges their events and never gives an address away', async () => {
    const files: Record<string, string> = {
      '/calendar/ical/me/private-SECRET1/basic.ics': calendar([event('Shared', 5), event('Mine', 2), event('Far', 24 * 30)]),
      '/calendar/ical/team/private-SECRET2/basic.ics': calendar([event('Shared', 5), event('Team', 3)]),
      '/calendar/ical/page/basic.ics': '<html>Sign in</html>',
    };
    let hits = 0;
    const server = createServer((req, res) => {
      hits++;
      if (req.url === '/calendar/ical/moved/basic.ics') return res.writeHead(302, { location: '/calendar/ical/me/private-SECRET1/basic.ics' }).end();
      const body = files[req.url!];
      res.writeHead(body ? 200 : 404).end(body);
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    cleanup.push(() => (server.closeAllConnections(), server.close()));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const dir = await mkdtemp(join(tmpdir(), 'kickpage-calendar-'));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const start = () => buildApp({ configDir: dir, scheduler: false, calendarSource: { origin, isAllowed: () => true } });
    let app = await start();
    cleanup.push(() => app.close());
    const seen: string[] = [];
    const call = async (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) => {
      const response = await app.inject({ method, url, payload, headers: { 'x-kickpage': '1' } });
      seen.push(response.body);
      return { status: response.statusCode, body: response.json() };
    };
    const secrets = async () => JSON.parse(await readFile(join(dir, 'state/calendars.json'), 'utf8')) as Record<string, string>;

    const id = (await call('POST', '/api/widgets', { type: 'calendar', title: 'Calendar', category_id: 'home' })).body.created;
    const calendars = `/api/widgets/${id}/calendars`;
    for (const [address, reason] of [
      ['https://calendar.google.com/calendar/embed?src=me', /not an iCal address/],
      [`${origin}/calendar/embed`, /not an iCal address/],
      [`${origin}/calendar/ical/gone/basic.ics`, /does not know this address/],
      [`${origin}/calendar/ical/page/basic.ics`, /did not answer with a calendar/],
      [`${origin}/calendar/ical/moved/basic.ics`, /HTTP 302/],
    ] as const) {
      const { status, body } = await call('POST', calendars, { address });
      assert.equal(status, 422, address);
      assert.match(body.error, reason);
    }
    assert.equal((await call('POST', calendars, { address: `${origin}/calendar/ical/me/private-SECRET1/basic.ics` })).status, 200);
    const added = await call('POST', calendars, { address: `${origin}/calendar/ical/team/private-SECRET2/basic.ics`, name: 'Team', color: 'pink' });
    const list = () => app.inject('/api/state').then((r) => r.json().widgets.find((w: { id: string }) => w.id === id).settings.calendars);
    assert.deepEqual((await list()).map((c: { name: string; color: string }) => [c.name, c.color]), [['Work', 'blue'], ['Team', 'pink']]);
    assert.equal(added.body.config_error, null);

    const before = hits;
    const report = (await call('GET', `/api/widgets/${id}/events`)).body;
    assert.deepEqual(report.events.map((e: { title: string; calendar: string }) => [e.title, e.calendar]), [['Mine', 'Work'], ['Team', 'Team'], ['Shared', 'Work']]);
    assert.deepEqual(report.problems, []);
    await call('GET', `/api/widgets/${id}/events`);
    await call('GET', `/api/widgets/${id}/events?force=1`);
    assert.equal(hits - before, 2, 'answers come from memory');

    // A failure after a restart names the calendar, not its address, and the other calendar still works.
    delete files['/calendar/ical/team/private-SECRET2/basic.ics'];
    await app.close();
    app = await start();
    const partly = (await call('GET', `/api/widgets/${id}/events`)).body;
    assert.deepEqual(partly.problems.map((p: { calendar: string }) => p.calendar), ['Team']);
    assert.equal(partly.events.length, 2);

    // Secrets stay out of the config, every answer and the backup, and only the owner may read the file.
    assert.equal(Object.keys(await secrets()).length, 2);
    if (process.platform !== 'win32') assert.equal((await stat(join(dir, 'state/calendars.json'))).mode & 0o777, 0o600);
    const zip = (await app.inject('/api/backup')).rawPayload;
    const exported = readZip(zip, { maxEntries: 100, maxFileBytes: 1e7, maxTotalBytes: 1e8 }).map((e) => e.data.toString()).join();
    for (const place of [await readFile(join(dir, 'widgets.yaml'), 'utf8'), exported, ...seen]) assert.doesNotMatch(place, /SECRET/);

    // Renaming keeps the address; removing a calendar, or the widget, forgets it.
    const [first, second] = await list();
    assert.equal((await call('PATCH', `${calendars}/${second.id}`, { name: 'Crew', color: 'red' })).status, 200);
    assert.equal(Object.keys(await secrets()).length, 2);
    assert.equal((await call('PATCH', `${calendars}/${second.id}`, { address: 'https://example.com/calendar/ical/x.ics' })).status, 422);
    assert.equal((await call('PATCH', `${calendars}/nope`, { name: 'x' })).status, 404);
    await call('PATCH', `/api/widgets/${id}`, { settings: { calendars: [first] } });
    assert.deepEqual(Object.keys(await secrets()), [first.id]);
    await call('DELETE', `/api/widgets/${id}`);
    assert.deepEqual(await secrets(), {});
  });

  it('says so when an address is missing, as after importing a backup', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kickpage-calendar-'));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const app = await buildApp({ configDir: dir, scheduler: false });
    cleanup.push(() => app.close());
    const created = await app.inject({ method: 'POST', url: '/api/widgets', headers: { 'x-kickpage': '1' }, payload: { type: 'calendar', title: 'C', category_id: 'home', settings: { calendars: [{ id: 'cal-1', name: 'Work' }] } } });
    const report = (await app.inject(`/api/widgets/${created.json().created}/events`)).json();
    assert.match(report.problems[0].message, /not saved here/);
    assert.equal(report.checked_at, null);
  });
});
