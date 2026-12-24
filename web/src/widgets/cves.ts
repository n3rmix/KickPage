/** Badges for CVE ids in articles: severity, chance of exploitation, and whether attackers use it already. */
import type { CveInfo } from '../../../server/cve.ts';
import { api } from '../api.ts';
import { ui } from '../context.ts';
import { h } from '../dom.ts';

const FRESH_MS = 30 * 60_000;
const BATCH = 200;

const known = new Map<string, CveInfo>();
const askedAt = new Map<string, number>();
const waiting = new Set<string>();
let timer: ReturnType<typeof setTimeout> | undefined;

async function ask(): Promise<void> {
  timer = undefined;
  const ids = [...waiting].slice(0, BATCH);
  for (const id of ids) waiting.delete(id);
  if (waiting.size) timer = setTimeout(() => void ask());
  try {
    const { cves } = await api<{ cves: CveInfo[] }>('POST', '/api/cves', { ids });
    for (const cve of cves) known.set(cve.id, cve);
    document.querySelectorAll<HTMLElement>('[data-cves]').forEach((node) => {
      const shown = node.dataset.cves!.split(' ');
      if (shown.some((id) => ids.includes(id))) node.replaceChildren(...badges(shown, Number(node.dataset.max)));
    });
  } catch {
    // The ids are still shown. Asked again the next time the articles are drawn.
    for (const id of ids) askedAt.delete(id);
  }
}

function want(ids: string[]): void {
  const now = Date.now();
  for (const id of ids) {
    if (now - (askedAt.get(id) ?? 0) < FRESH_MS) continue;
    askedAt.set(id, now);
    waiting.add(id);
  }
  if (waiting.size) timer ??= setTimeout(() => void ask(), 50); // one request for all widgets
}

const percent = (value: number) => (value < 0.01 ? '<1%' : value > 0.99 ? '>99%' : `${Math.round(value * 100)}%`);

function badge(id: string): HTMLElement {
  const cve = known.get(id);
  const details = [
    cve?.title,
    cve?.rejected && 'This id was withdrawn.',
    cve && cve.score !== null && `Severity ${cve.score.toFixed(1)} of 10 (${cve.severity})`,
    cve && cve.epss !== null && `${percent(cve.epss)} chance of being exploited in the next 30 days (EPSS)`,
    cve?.exploited && `Listed by CISA as exploited${cve.ransomware ? ', also by ransomware groups' : ''}`,
  ].filter(Boolean);
  return h(
    'a',
    {
      class: `cve${cve?.severity && !cve.rejected ? ` cve-${cve.severity}` : ''}`,
      href: `https://nvd.nist.gov/vuln/detail/${id}`,
      target: '_blank',
      rel: 'noopener noreferrer',
      title: details.join('\n') || 'No details yet',
    },
    h('span', {}, id),
    cve?.rejected ? h('span', {}, 'withdrawn') : cve && cve.score !== null && h('b', {}, cve.score.toFixed(1)),
    cve && cve.epss !== null && h('span', {}, `EPSS ${percent(cve.epss)}`),
    cve?.exploited && h('span', { class: 'cve-exploited' }, cve.ransomware ? 'Ransomware' : 'Exploited'),
  );
}

function badges(ids: string[], max: number): HTMLElement[] {
  const weight = (id: string) => (known.get(id)?.exploited ? 100 : 0) + (known.get(id)?.score ?? -1);
  const sorted = [...ids].sort((a, b) => weight(b) - weight(a));
  const rest = sorted.slice(max);
  return [...sorted.slice(0, max).map(badge), ...(rest.length ? [h('span', { class: 'muted text-xs', title: rest.join('\n') }, `+${rest.length} more`)] : [])];
}

export function cveBadges(ids: string[], max = 3): HTMLElement | false {
  if (!ids.length || !ui.data.settings.cve_details) return false;
  want(ids);
  return h('div', { class: 'cves', 'data-cves': ids.join(' '), 'data-max': max }, ...badges(ids, max));
}
