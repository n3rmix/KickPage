import type { Widget } from '../../../server/schema.ts';
import { h } from '../dom.ts';

export function searchBody(widget: Extract<Widget, { type: 'search' }>): HTMLElement {
  const { url_template, placeholder } = widget.settings;
  const input = h('input', { class: 'input search-input', type: 'search', placeholder, 'aria-label': widget.title });
  return h(
    'form',
    {
      class: 'search',
      onsubmit: (event: Event) => {
        event.preventDefault();
        const query = input.value.trim();
        if (query) window.location.assign(url_template.replaceAll('%s', encodeURIComponent(query)));
      },
    },
    h('span', { class: 'prompt', 'aria-hidden': 'true' }, '>', h('span', { class: 'cursor' }, '_')),
    input,
    h('button', { type: 'submit', class: 'btn' }, 'Search'),
  );
}
