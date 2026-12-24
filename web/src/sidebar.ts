/** The sidebar on the left with the status widgets. It can be minimized to one small ring per check. */
import type { Widget } from '../../server/schema.ts';
import { ui } from './context.ts';
import { iconButton } from './icons.ts';

export const inSidebar = (widget: Widget) => widget.type === 'status';

// Remembered in this browser. Until someone chooses, it is open where there is room beside the widgets.
const KEY = 'kickpage-sidebar';
const wide = matchMedia('(min-width: 900px)');
let choice = (() => {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
})();

/** Edit mode always shows it open, because the edit buttons need the room. */
const minimized = () => !ui.editing && (choice ? choice === 'minimized' : !wide.matches);

function paint(): void {
  const small = minimized();
  const side = document.getElementById('sidebar')!;
  side.classList.toggle('minimized', small);
  side.parentElement!.classList.toggle('sidebar-open', !side.hidden && !small);
  toggle.hidden = ui.editing;
  toggle.title = `${small ? 'Show' : 'Minimize'} the status sidebar (s)`;
  toggle.setAttribute('aria-label', toggle.title);
  toggle.setAttribute('aria-expanded', String(!small));
}

const toggle = iconButton('sidebar', '', () => toggleSidebar(), { id: 'sidebar-toggle', 'aria-controls': 'sidebar' });

export function toggleSidebar(small = !minimized()): void {
  if (ui.editing || document.getElementById('sidebar')?.hidden !== false) return;
  choice = small ? 'minimized' : 'open';
  try {
    localStorage.setItem(KEY, choice);
  } catch {
    // Storage can be full or blocked; the choice still counts for this page view.
  }
  paint();
}

/** Puts the cards into the sidebar. Without any, the sidebar takes no room. */
export function renderSidebar(cards: HTMLElement[]): void {
  const side = document.getElementById('sidebar')!;
  side.hidden = cards.length === 0;
  const next = [toggle, ...cards];
  if (side.childElementCount !== next.length || next.some((node, i) => side.children[i] !== node)) side.replaceChildren(...next);
  paint();
}

wide.addEventListener('change', () => ui.data && paint());
