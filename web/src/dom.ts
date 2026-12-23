export type Child = Node | string | null | undefined | false;
type Props = Record<string, unknown>;

/** Tiny element builder. Strings are always inserted as text, never as HTML. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Props = {},
  ...children: (Child | Child[])[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on')) element.addEventListener(key.slice(2), value as EventListener);
    else if (key === 'value') (element as HTMLInputElement).value = String(value);
    else element.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children.flat()) if (child || child === '') element.append(child);
  return element;
}

export function button(label: string, onClick: (event: MouseEvent) => void, props: Props = {}): HTMLButtonElement {
  const { class: extra, ...rest } = props;
  return h('button', { type: 'button', class: `btn ${extra ?? ''}`, onclick: onClick, ...rest }, label);
}

export interface ToastAction {
  label: string;
  run: () => void;
}

let toastTimer: ReturnType<typeof setTimeout>;
export function toast(message: string, action?: ToastAction): void {
  const node = document.getElementById('toast')!;
  node.replaceChildren(
    h('span', {}, message),
    ...(action
      ? [button(action.label, () => { clearTimeout(toastTimer); node.hidden = true; action.run(); }, { class: 'toast-action' })]
      : []),
  );
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (node.hidden = true), action ? 9000 : 6000);
}

/** A short message with a first-step button, for empty lists. */
export function emptyState(message: string, actionLabel?: string, action?: () => void): HTMLElement {
  return h(
    'div',
    { class: 'empty-state' },
    h('p', { class: 'muted text-sm' }, message),
    actionLabel && action && button(actionLabel, action),
  );
}

const relative = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
export function relativeTime(iso: string): string {
  const seconds = (Date.parse(iso) - Date.now()) / 1000;
  for (const [unit, size] of [['year', 31536000], ['month', 2592000], ['day', 86400], ['hour', 3600], ['minute', 60]] as const) {
    if (Math.abs(seconds) >= size) return relative.format(Math.round(seconds / size), unit);
  }
  return 'just now';
}
