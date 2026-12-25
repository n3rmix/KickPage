import { api, type AppState } from './api.ts';
import { setState, ui } from './context.ts';
import { openForm } from './dialogs.ts';
import { button, h, toast } from './dom.ts';
import { addFeedDialog, addWidgetDialog } from './manage.ts';
import { openNotesSearch } from './notes-search.ts';
import { pulse } from './pulse.ts';
import { addTask, taskFields, taskValues } from './widgets/tasks.ts';
import { selectWorkspace, workspaceMenu } from './workspaces.ts';
import { parseTask, fuzzy } from './command-parser.ts';
import { refreshCapturedNote } from './widgets/notes.ts';

const category = () => ui.category === 'all' ? ui.data.categories[0].id : ui.category;
function destination(type: 'tasks' | 'bookmarks') {
  const options = ui.data.widgets.filter((w) => w.type === type).map((w): [string, string] => [w.id, w.title]);
  options.push(['', 'New widget']);
  return { name: 'id', label: 'Destination', type: 'select' as const, options };
}
async function create(type: string, title: string, settings = {}) {
  const result = await api<AppState & { created: string }>('POST', '/api/widgets', { type, title, category_id: category(), settings });
  setState(result);
  return result.created;
}
function task(text = '') {
  let created = '';
  const request_id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, '0')).join('');
  openForm({ title: 'Add task', fields: [destination('tasks'), ...taskFields(parseTask(text))],
    onSubmit: async (v) => {
      const id = v.id || (created ||= await create('tasks', 'Tasks'));
      await addTask(id, { ...taskValues(v), request_id });
      toast('Task added');
    } });
}
function note(text = '') {
  let id = '';
  openForm({ title: 'New note', fields: [
    { name: 'title', label: 'Title', value: text.split('\n')[0].slice(0, 50), required: true },
    { name: 'content', label: 'Note', type: 'textarea', value: text, required: true },
  ], onSubmit: async (v) => {
    id ||= await create('notes', v.title);
    // Only replace an empty note, including when retrying a lost response.
    const path = '/api/notes/' + id;
    const current = await api<{ content: string; version: string }>('GET', path);
    if (current.content && current.content !== v.content) throw new Error('This note was edited. Open it to review the changes.');
    await api('PUT', path, { content: v.content, version: current.version });
    refreshCapturedNote(id);
    toast('Note saved');
  } });
}
function bookmark(url = '') {
  const revision = ui.data.revision;
  openForm({ title: 'Add bookmark', fields: [destination('bookmarks'),
    { name: 'title', label: 'Title', required: true }, { name: 'url', label: 'URL', type: 'url', value: url, required: true }],
    onSubmit: async ({ id, title, url }) => {
      const link = { title, url, icon: '', description: '' };
      if (!id) await create('bookmarks', 'Bookmarks', { links: [link] });
      else {
        const w = ui.data.widgets.find((w) => w.id === id);
        if (w?.type !== 'bookmarks') throw new Error('Choose another destination.');
        setState(await api('PATCH', '/api/widgets/' + id, { settings: { links: [...w.settings.links, link] } }, revision));
      }
      toast('Bookmark added');
    } });
}

interface Action { id: string; label: string; run: () => void }
type Backup = () => Promise<void>;
function actions(backup: Backup): Action[] {
  return [
    { id: 'pulse', label: 'Pulse', run: () => pulse() },
    { id: 'workspaces', label: 'Smart Workspaces', run: workspaceMenu },
    ...ui.data.settings.workspaces.map((w) => ({ id: 'ws:' + w.id, label: w.name, run: () => selectWorkspace(w.id) })),
    { id: 'all', label: 'All widgets', run: () => selectWorkspace('off') },
    { id: 'auto', label: 'Automatic workspaces', run: () => selectWorkspace('auto') },
    { id: 'task', label: 'Add task', run: task },
    { id: 'note', label: 'New note', run: note },
    { id: 'search', label: 'Search notes', run: () => openNotesSearch() },
    { id: 'bookmark', label: 'Add bookmark', run: bookmark },
    { id: 'feed', label: 'Add RSS feed', run: () => addFeedDialog() },
    { id: 'widget', label: 'Add widget', run: addWidgetDialog },
    { id: 'status', label: 'Service status', run: () => pulse(undefined, true) },
    { id: 'backup', label: 'Download backup', run: backup },
  ];
}
const prefs = { pins: [] as string[], recent: [] as string[], keys: {} as Record<string, string> };
const storage = 'kickpage-commands-v1';
try {
  const saved = JSON.parse(localStorage.getItem(storage) ?? 'null');
  if (Array.isArray(saved?.pins) && Array.isArray(saved.recent) && saved.keys && typeof saved.keys === 'object') {
    prefs.pins = saved.pins; prefs.recent = saved.recent; prefs.keys = saved.keys;
  }
} catch { /* tab only */ }
function save() {
  try { localStorage.setItem(storage, JSON.stringify(prefs)); } catch { toast('Command preferences will only last this session.'); }
}
function invoke(a: Action) {
  if (a.id) {
    prefs.recent = [a.id, ...prefs.recent.filter((id) => id !== a.id)].slice(0, 5);
    save();
  }
  a.run();
}
export function commandKey(e: KeyboardEvent, backup: Backup): boolean {
  if (e.defaultPrevented || e.isComposing || e.repeat || (e.target as HTMLElement).matches('textarea, [contenteditable]')) return false;
  const key = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && key === 'k') {
    e.preventDefault(); commandCenter(backup); return true;
  }
  if (!e.altKey || !e.shiftKey || e.ctrlKey || e.metaKey || !/^Key[A-Z]$/.test(e.code)) return false;
  const action = actions(backup).find((a) => prefs.keys[a.id] === e.code.slice(3));
  if (!action) return false;
  e.preventDefault(); invoke(action); return true;
}

export function commandCenter(backup: Backup) {
  const dialog = h('dialog', { class: 'dialog hub-dialog', 'aria-label': 'Command Center' });
  const input = h('input', { class: 'input', placeholder: 'Find a command or paste something', 'aria-label': 'Command', autocomplete: 'off' });
  const results = h('div', { class: 'command-results' });
  const all = actions(backup);
  let selected = 0;
  let items: Action[] = [];
  function execute(a: Action) { dialog.close(); invoke(a); }
  function draw() {
    const raw = input.value.trim();
    const q = raw.replace(/^[>?]\s*/, '');
    const rank = (a: Action) => q ? fuzzy(a.label, q) : prefs.pins.includes(a.id) ? -10 : prefs.recent.includes(a.id) ? prefs.recent.indexOf(a.id) : 10;
    items = all.filter((a) => Number.isFinite(rank(a))).sort((a, b) => rank(a) - rank(b));
    const capture = (label: string, run: () => void) => ({ id: '', label, run });
    const text = raw.slice(1).trim();
    if (pasted) items = [capture('Save paragraph as note', () => note(pasted))];
    else if (raw.startsWith('!')) items = [capture('Add task: ' + text, () => task(text))];
    else if (raw.startsWith('#')) items = [capture('Search notes: ' + text, () => openNotesSearch(text))];
    else if (raw.startsWith('@')) items = [capture('Search articles: ' + text, () => pulse(text))];
    else if (raw === '/status') items = all.filter((a) => a.id === 'status');
    else if (/^https?:\/\/\S+$/i.test(raw)) {
      items = [capture('Bookmark URL', () => bookmark(raw)), capture('Subscribe to RSS', () => addFeedDialog('', raw))];
      if (/feed|rss|atom|\.xml/i.test(raw)) items.reverse();
    } else if (/^CVE-\d{4}-\d{4,}$/i.test(raw)) {
      items = [capture('Find reports for ' + raw, () => pulse(raw)), capture('Open NVD record', () => window.open('https://nvd.nist.gov/vuln/detail/' + raw.toUpperCase(), '_blank', 'noopener'))];
    } else if (raw && !/^[>?]/.test(raw)) {
      if (parseTask(raw).due) items.unshift(capture('Add dated task', () => task(raw)));
      items.push(capture('Save as note', () => note(raw)));
    }
    selected = 0;
    results.replaceChildren(...items.map((a) => {
      const pinned = prefs.pins.includes(a.id);
      const hotkey = prefs.keys[a.id];
      return h('div', { class: 'hub-row' },
        h('button', { type: 'button', class: 'hub-choice', onclick: () => execute(a) }, a.label,
          !pinned && prefs.recent.includes(a.id) && h('small', {}, 'Recent')),
        a.id && button(pinned ? 'Unpin' : 'Pin', () => {
          prefs.pins = pinned ? prefs.pins.filter((id) => id !== a.id) : [...prefs.pins, a.id];
          save(); draw(); input.focus();
        }, { 'aria-label': (pinned ? 'Unpin ' : 'Pin ') + a.label }),
        a.id && button(hotkey ? 'Alt+Shift+' + hotkey : 'Keys', () => {
          const letter = prompt('Alt + Shift + letter. Leave empty to remove.', hotkey ?? '')?.trim().toUpperCase();
          if (letter === undefined) return;
          if (letter && (!/^[A-Z]$/.test(letter) || all.some((b) => b.id !== a.id && prefs.keys[b.id] === letter))) {
            alert('Choose an unused letter from A to Z.'); return;
          }
          prefs.keys[a.id] = letter;
          save(); draw(); input.focus();
        }, { 'aria-label': 'Shortcut for ' + a.label }));
    }));
    if (raw === '?') results.prepend(h('p', { class: 'muted text-sm' },
      'Use arrows and Enter. Try ! Call tomorrow, # meeting, @ news, a URL or a CVE ID. Pin actions or assign Alt + Shift + letter with Keys.'));
    if (!items.length) results.append('No matching commands.');
    highlight();
  }
  function highlight() {
    results.querySelectorAll('.hub-row').forEach((r, i) => r.classList.toggle('selected', i === selected));
    results.querySelector('.selected')?.scrollIntoView({ block: 'nearest' });
  }
  let pasted = '';
  input.onpaste = (event) => {
    const value = event.clipboardData?.getData('text/plain');
    if (value?.includes('\n') && !input.value) {
      event.preventDefault(); pasted = value; input.value = value; draw();
    }
  };
  input.oninput = () => { pasted = ''; draw(); };
  input.onkeydown = (e) => {
    if (!items.length || e.isComposing) return;
    if (e.key === 'Enter') {
      // The chosen action may focus a prefilled form before this key's default submit.
      e.preventDefault();
      e.stopPropagation();
      execute(items[selected]);
    }
    else if (['ArrowDown', 'ArrowUp'].includes(e.key)) {
      e.preventDefault();
      selected = (selected + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      highlight();
    }
  };
  dialog.append(h('div', { class: 'hub-heading' }, h('h2', { class: 'dialog-title' }, 'Command Center'), button('Close', () => dialog.close())),
    input, h('p', { class: 'muted text-sm my-2' }, '> Commands · ! Task · # Notes · @ Articles · /status · ? Help'), results);
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  dialog.showModal(); draw(); input.focus();
}
