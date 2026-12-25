import type { PulseData } from '../../server/pulse.ts';

export interface Snapshot {
  at: number;
  reports: Record<string, string>;
  cves: string[];
  tasks: Record<string, string>;
  services: Record<string, boolean>;
  outages: Record<string, string | undefined>;
}

export function changes(data: PulseData, today: string, previous?: Snapshot) {
  const reports = data.stories.flat();
  const version = (r: typeof reports[number]) => JSON.stringify([r.version, r.matches, r.cves]);
  const cves = [...new Set(reports.flatMap((r) => r.cves))];
  const tasks = data.pending.filter((t) => t.due <= today);
  const snapshot: Snapshot = {
    at: Date.now(), reports: Object.fromEntries(reports.map((r) => [r.key, version(r)])), cves,
    tasks: Object.fromEntries(tasks.map((t) => [t.key, t.due])),
    services: Object.fromEntries(data.services.map((s) => [s.key, s.ok])),
    outages: Object.fromEntries(data.services.map((s) => [s.key, s.outage])),
  };
  const stories = data.stories.flatMap((group) => {
    const changed = group.filter((r) => previous?.reports[r.key] !== snapshot.reports[r.key]);
    if (!changed.length) return [];
    const updated = group.some((r) => previous?.reports[r.key] !== undefined);
    const feeds = new Set(group.map((r) => r.feed)).size;
    const labels = [...new Set(group.flatMap((r) => r.matches))];
    const ids = [...new Set(group.flatMap((r) => r.cves))];
    const score = Number(!!labels.length) * 20 + Number(!!ids.length) * 10 + Math.min(9, feeds);
    return [{ group, changed, updated, feeds, labels, ids, score }];
  }).sort((a, b) => b.score - a.score);
  const interruptions = data.services.filter((s) => s.outage
    ? s.outage !== previous?.outages?.[s.key] : !s.ok && previous?.services[s.key] !== false);
  return {
    snapshot, stories, tasks, newTasks: tasks.filter((t) => previous?.tasks[t.key] !== t.due),
    down: data.services.filter((s) => !s.ok),
    interruptions,
    recovered: data.services.filter((s) => s.ok && (previous?.services[s.key] === false || interruptions.includes(s))),
    fresh: reports.filter((r) => !previous?.reports[r.key]).length,
    hits: stories.flatMap((s) => s.changed).filter((r) => r.matches.length).length,
    newCves: cves.filter((id) => !previous?.cves.includes(id)),
  };
}
