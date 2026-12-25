import { button, h } from './dom.ts';

const SHORTCUTS: [keys: string, what: string][] = [
  ['Ctrl+K / Cmd+K', 'Command Center outside a note editor'],
  ['/', 'Focus the first search box'],
  ['f', 'Focus the filter for widgets and bookmarks'],
  ['e', 'Turn edit mode on or off'],
  ['s', 'Minimize or show the status sidebar'],
  ['t', 'Switch to the retro terminal theme and back'],
  ['0 – 9', 'Open a category tab (0 is All)'],
  ['?', 'Show this list'],
  ['Ctrl+B / Ctrl+I / Ctrl+K', 'Bold, italic or link in a note editor'],
  ['Enter', 'Continue a list in a note editor'],
  ['Esc', 'Close a dialog, or leave a text field'],
];

/** A small dialog with all keyboard shortcuts. */
export function openShortcutsHelp(): void {
  const dialog = h('dialog', { class: 'dialog', 'aria-label': 'Keyboard shortcuts' });
  dialog.append(
    h(
      'div',
      { class: 'flex flex-col gap-3' },
      h('h2', { class: 'dialog-title' }, 'Keyboard shortcuts'),
      h(
        'dl',
        { class: 'shortcuts' },
        ...SHORTCUTS.flatMap(([keys, what]) => [
          h('dt', {}, h('kbd', { class: 'kbd' }, keys)),
          h('dd', { class: 'muted text-sm' }, what),
        ]),
      ),
      h('div', { class: 'flex justify-end' }, button('Close', () => dialog.close())),
    ),
  );
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}
