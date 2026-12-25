import type { PulseData } from '../../server/pulse.ts';
import { api } from './api.ts';
import { h, button, toast } from './dom.ts';
import { changes, type Snapshot } from './pulse-delta.ts';
import { localDate } from './widgets/task-list.ts';

const key = 'kickpage-pulse-v1';
function baseline(): Snapshot | undefined {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (value?.reports && value.services && value.tasks && Array.isArray(value.cves) && Number.isFinite(value.at)) return value;
  } catch { /* First review or storage disabled. */ }
}

export async function pulse(query?: string, statusOnly = false) {
  const title = statusOnly ? 'Service status' : query !== undefined ? 'Article search' : 'Pulse';
  const dialog = h('dialog', { class: 'dialog hub-dialog', 'aria-label': title });
  const body = h('div', { class: 'hub-stack' }, 'Reading cached reports…');
  dialog.append(h('div', { class: 'hub-heading' }, h('h2', { class: 'dialog-title' }, title), button('Close', () => dialog.close())), body);
  document.body.append(dialog);
  dialog.onclose = () => dialog.remove();
  dialog.showModal();
  try {
    const data = await api<PulseData>('GET', '/api/pulse');
    if (!dialog.open) return;
    const previous = baseline();
    if (query !== undefined) {
      const term = query.toLowerCase();
      data.stories = data.stories.filter((group) => group.some((r) =>
        [r.title, r.snippet, r.source, ...r.matches, ...r.cves].join(' ').toLowerCase().includes(term)));
    }
    const delta = changes(data, localDate(), query === undefined ? previous : undefined);
    const { stories, down, recovered, tasks } = delta;
    body.replaceChildren();
    if (query === undefined) {
      if (!statusOnly) {
        const metrics = [
          [delta.fresh, 'New reports'], [stories.length, 'Changed stories'],
          [stories.filter((s) => s.updated).length, 'Updated stories'],
          [stories.reduce((sum, s) => sum + s.group.length - 1, 0), 'Related reports'],
          [delta.hits, 'Watchlist hits'], [delta.newCves.length, 'New CVE IDs'],
          [delta.interruptions.length, 'Services interrupted'], [delta.newTasks.length, 'Newly due'],
        ] as const;
        body.append(h('p', { class: 'muted' }, previous ? 'Since your review on ' + new Date(previous.at).toLocaleString() : 'First review. Showing the current snapshot.'),
          h('div', { class: 'pulse-metrics' }, ...metrics.map(([n, label]) => h('div', {}, h('strong', {}, String(n)), label))),
          button('Mark reviewed', () => {
            try {
              if ((baseline()?.at ?? 0) > (previous?.at ?? 0)) throw new Error('Reviewed in another tab. Reopen Pulse.');
              localStorage.setItem(key, JSON.stringify(delta.snapshot));
              dialog.close();
              toast('Pulse review saved on this device.');
            } catch (error) { body.prepend(h('p', { role: 'alert' }, 'Review not saved. ' + (error as Error).message)); }
          }, { class: 'btn-primary' }));
      }
      if (down.length || recovered.length || statusOnly) {
        body.append(h('h3', {}, 'Service readings'),
          ...[...down, ...recovered].map((s) => h('p', {}, s.name + (s.ok && s.outage ? ' · Down at ' + new Date(s.outage).toLocaleString() : '') + (s.ok ? ' · Recovered' : ' · Down') +
            ' since ' + new Date(s.since).toLocaleString() + ' · Checked ' + new Date(s.checked).toLocaleString())));
        if (!down.length) body.append(data.services.length ? 'No failures in the latest readings.' : 'No service readings available.');
      }
      if (!statusOnly && tasks.length) body.append(h('h3', {}, 'Due today or overdue'),
        ...tasks.map((t) => h('p', {}, t.due + ' · ' + t.title)));
    }
    if (data.warnings.length) body.append(h('details', { class: 'muted' }, h('summary', {}, 'Coverage notes (' + data.warnings.length + ')'),
      ...data.warnings.map((w) => h('p', {}, w))));
    if (statusOnly) return;
    body.append(h('h3', {}, query === undefined ? 'Story changes' : 'Results for “' + query + '”'),
      h('small', { class: 'muted' }, 'Across ' + data.feeds + ' subscribed feeds. Feed counts do not establish independent confirmation.'));
    if (!stories.length) body.append(query === undefined ? 'No new or updated stories.' : 'No matching cached reports.');
    for (const s of stories) {
      const lead = s.changed[0];
      const link = (r: typeof lead) => /^https?:\/\//i.test(r.link)
        ? h('a', { href: r.link, target: '_blank', rel: 'noopener noreferrer' }, r.title) : r.title;
      body.append(h('article', { class: 'pulse-story' },
        h('small', {}, [query === undefined && (s.updated ? 'Updated' : 'New'), lead.source, s.feeds + (s.feeds === 1 ? ' feed' : ' feeds'), ...s.labels, ...s.ids].filter(Boolean).join(' · ')),
        h('strong', {}, link(lead)), h('p', {}, lead.snippet),
        s.group.length > 1 && h('details', {}, h('summary', {}, 'Coverage timeline (' + s.group.length + ')'),
          ...[...s.group].reverse().map((r) => h('p', {}, (r.published?.slice(0, 10) ?? 'Undated') + ' · ' + r.source +
            (query === undefined && s.changed.includes(r) ? ' · Changed · ' : ' · '), link(r))))));
    }
  } catch (e) { body.textContent = (e as Error).message; }
}
