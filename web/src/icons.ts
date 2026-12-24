/** Line icons for buttons. Drawn here, so nothing is loaded from elsewhere. */
import { button } from './dom.ts';

const PATHS = {
  refresh: 'M20 11a8 8 0 1 0-.6 4M20 5v6h-6',
  read: 'M2 13l4 4L15 7M11 16l1 1L22 7',
  links: 'M10 14a4 4 0 0 0 6 .4l3-3a4 4 0 0 0-5.700-5.700l-1.500 1.500M14 10a4 4 0 0 0-6-.4l-3 3a4 4 0 0 0 5.700 5.700l1.500-1.500',
  chevron: 'M6 15l6-6 6 6',
  up: 'M12 19V5M6 11l6-6 6 6',
  down: 'M12 5v14M6 13l6 6 6-6',
  width: 'M3 12h18M7 8l-4 4 4 4M17 8l4 4-4 4',
  edit: 'M4 20h4L19 9l-4-4L4 16zM13 7l4 4',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  sidebar: 'M4 5h16v14H4zM9.500 5v14',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14M16 16l5 5',
  grip: 'M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01',
  check: 'M5 12.500l4.500 4.500L19 7.500',
} as const;

export function icon(name: keyof typeof PATHS): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', `icon icon-${name}`);
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', PATHS[name]);
  svg.append(path);
  return svg;
}

/** A button that shows only an icon. The label is its tooltip and what screen readers say. */
export function iconButton(name: keyof typeof PATHS, label: string, onClick: (event: MouseEvent) => void, props: Record<string, unknown> = {}): HTMLButtonElement {
  const { class: extra, ...rest } = props;
  const control = button('', onClick, { class: `btn-icon ${extra ?? ''}`, 'aria-label': label, title: label, ...rest });
  control.append(icon(name));
  return control;
}
