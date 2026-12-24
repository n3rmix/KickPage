import type { Bookmark, Widget } from '../../../server/schema.ts';
import { api } from '../api.ts';
import { change, rerenderWidget, setState, ui, undoable } from '../context.ts';
import { openForm } from '../dialogs.ts';
import { button, emptyState, h, toast } from '../dom.ts';

type BookmarksWidget = Extract<Widget, { type: 'bookmarks' }>;

interface LinkCheck {
  url: string;
  ok: boolean;
  blocked: boolean;
  status: number | null;
  detail: string;
}

/** Last check result per widget, kept until the page reloads. */
const checks = new Map<string, { busy: boolean; results: Map<string, LinkCheck> }>();

/** Asks the server to test every http(s) link and marks the dead ones in the list. */
export async function checkBookmarks(widget: BookmarksWidget): Promise<void> {
  let entry = checks.get(widget.id);
  if (entry?.busy) return;
  if (!entry) checks.set(widget.id, (entry = { busy: false, results: new Map() }));
  entry.busy = true;
  try {
    const { results } = await api<{ results: LinkCheck[] }>('POST', '/api/bookmarks/check', { widget_id: widget.id });
    entry.results = new Map(results.map((result) => [result.url, result]));
    if (results.length) {
      const dead = results.filter((result) => !result.ok && !result.blocked).length;
      const blocked = results.filter((result) => result.blocked).length;
      const count = results.length - blocked;
      toast(`${count} link${count === 1 ? '' : 's'} checked, ${dead} failed${blocked ? `, ${blocked} private not checked` : ''}`);
    } else {
      toast('No http(s) links to check');
    }
  } catch (error) {
    toast((error as Error).message);
  }
  entry.busy = false;
  rerenderWidget(widget.id);
}

function icon(link: Bookmark): HTMLElement {
  const letter = () => {
    const tile = h('span', { class: 'bookmark-icon bookmark-letter', 'aria-hidden': 'true' }, [...link.title][0].toUpperCase());
    // The same site always gets the same color.
    let hash = 0;
    for (const char of link.title) hash = (hash * 31 + char.codePointAt(0)!) % 360;
    tile.style.setProperty('--hue', String(hash));
    return tile;
  };
  const image = (src: string) => {
    const img = h('img', { class: 'bookmark-icon', src, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' });
    img.addEventListener('error', () => img.replaceWith(letter()));
    return img;
  };
  if (/^(https?:|data:image\/)/i.test(link.icon)) return image(link.icon);
  if (link.icon) return h('span', { class: 'bookmark-icon', 'aria-hidden': 'true' }, link.icon);
  // The favicon comes straight from the bookmarked site; no third-party icon service is involved.
  if (ui.data.settings.show_favicons && /^https?:/i.test(link.url)) return image(new URL('/favicon.ico', link.url).href);
  return letter();
}

function checkBadge(result: LinkCheck | undefined): HTMLElement | false {
  if (!result || result.ok) return false;
  if (result.blocked) {
    return h('span', { class: 'chip', title: 'The server does not contact private addresses, so this link was not tested.' }, 'Not checked');
  }
  return h('span', { class: 'badge-error', title: result.detail }, result.status ? `Dead · HTTP ${result.status}` : 'Unreachable');
}

function linkForm(widget: BookmarksWidget, index: number | null): void {
  const revision = ui.data.revision;
  const current = index === null ? null : widget.settings.links[index];
  openForm({
    title: current ? 'Edit link' : 'Add link',
    fields: [
      { name: 'title', label: 'Title', value: current?.title, required: true },
      { name: 'url', label: 'URL', type: 'url', value: current?.url, required: true, placeholder: 'https://' },
      { name: 'description', label: 'Description', value: current?.description },
      { name: 'icon', label: 'Icon', value: current?.icon, hint: 'Emoji or image URL. Empty uses the site favicon.' },
    ],
    onSubmit: async (values) => {
      const links = [...widget.settings.links];
      links[index ?? links.length] = values as Bookmark;
      setState(await api('PATCH', `/api/widgets/${widget.id}`, { settings: { links } }, revision));
    },
  });
}

export function bookmarksBody(widget: BookmarksWidget): HTMLElement {
  const { links } = widget.settings;
  const save = (next: Bookmark[]) =>
    change('PATCH', `/api/widgets/${widget.id}`, { settings: { links: next } }, ui.data.revision);
  const move = (index: number, by: number) => {
    const next = [...links];
    next.splice(index + by, 0, ...next.splice(index, 1));
    return save(next);
  };
  const checked = checks.get(widget.id)?.results;
  const grid = widget.settings.layout === 'grid' && !ui.editing; // the edit buttons need the width of a list

  return h(
    'div',
    {},
    h(
      'ul',
      { class: grid ? 'rows bookmark-grid' : 'rows' },
      ...links.map((link, index) =>
        h(
          'li',
          { class: 'row' },
          h(
            'a',
            { class: 'bookmark', href: link.url, target: '_blank', rel: 'noopener noreferrer', title: grid && link.description ? `${link.description}\n${link.url}` : link.url },
            icon(link),
            h(
              'span',
              { class: 'min-w-0' },
              h('span', { class: grid ? 'bookmark-name' : 'block truncate' }, link.title),
              !grid && link.description && h('span', { class: 'block truncate muted text-xs' }, link.description),
            ),
          ),
          checkBadge(checked?.get(link.url)),
          ui.editing &&
            h(
              'span',
              { class: 'row-tools' },
              index > 0 && button('↑', () => move(index, -1), { 'aria-label': `Move ${link.title} up` }),
              index < links.length - 1 && button('↓', () => move(index, 1), { 'aria-label': `Move ${link.title} down` }),
              button('Edit', () => linkForm(widget, index)),
              button('Del', () =>
                openForm({
                  title: `Delete “${link.title}”?`,
                  submitLabel: 'Delete',
                  onSubmit: async () => {
                    await undoable(
                      `Deleted “${link.title}”`,
                      () => api('PATCH', `/api/widgets/${widget.id}`, { settings: { links: links.filter((_, i) => i !== index) } }, ui.data.revision),
                      () => api('PATCH', `/api/widgets/${widget.id}`, { settings: { links } }, ui.data.revision),
                    );
                  },
                }),
              ),
            ),
        ),
      ),
    ),
    !links.length && emptyState('No links yet.', 'Add link', () => linkForm(widget, null)),
    links.length > 0 && ui.editing && button('+ Add link', () => linkForm(widget, null), { class: 'mt-2' }),
  );
}
