import type { Bookmark, Widget } from '../../../server/schema.ts';
import { api } from '../api.ts';
import { change, setState, ui } from '../context.ts';
import { openForm } from '../dialogs.ts';
import { button, h } from '../dom.ts';

type BookmarksWidget = Extract<Widget, { type: 'bookmarks' }>;

function icon(link: Bookmark): HTMLElement {
  const letter = () => h('span', { class: 'bookmark-icon', 'aria-hidden': 'true' }, link.title.slice(0, 1).toUpperCase());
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

  return h(
    'div',
    {},
    h(
      'ul',
      { class: 'rows' },
      ...links.map((link, index) =>
        h(
          'li',
          { class: 'row' },
          h(
            'a',
            { class: 'bookmark', href: link.url, rel: 'noreferrer', title: link.url },
            icon(link),
            h(
              'span',
              { class: 'min-w-0' },
              h('span', { class: 'block truncate' }, link.title),
              link.description && h('span', { class: 'block truncate muted text-xs' }, link.description),
            ),
          ),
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
                  onSubmit: () => save(links.filter((_, i) => i !== index)),
                }),
              ),
            ),
        ),
      ),
    ),
    !links.length && h('p', { class: 'muted text-sm' }, 'No links yet. Turn on Edit mode to add one.'),
    ui.editing && button('+ Add link', () => linkForm(widget, null), { class: 'mt-2' }),
  );
}
