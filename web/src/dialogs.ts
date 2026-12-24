import { button, h } from './dom.ts';

export interface Field {
  name: string;
  label: string;
  type?: 'text' | 'url' | 'number' | 'textarea' | 'select' | 'checkbox' | 'file' | 'time' | 'date' | 'password';
  value?: string | number | boolean;
  options?: [value: string, label: string][];
  required?: boolean;
  placeholder?: string;
  hint?: string;
  min?: number;
  max?: number;
  step?: number;
  accept?: string;
  autocomplete?: 'off';
  /** File fields: hand over the file itself (see onSubmit) instead of reading it as text. */
  binary?: boolean;
  /** File fields: size limit in bytes (default 1.5 MB). */
  maxBytes?: number;
  showIf?: (values: Record<string, string>) => boolean;
}

export interface FormAction {
  label: string;
  hint?: string;
  run: () => void;
}

interface FormOptions {
  title: string;
  fields?: Field[];
  message?: string;
  /** Extra buttons shown under the fields; each closes the dialog, then runs. */
  actions?: FormAction[];
  submitLabel?: string;
  /** Throwing keeps the dialog open and shows the message. */
  onSubmit: (values: Record<string, string>, files: Record<string, File>) => Promise<void> | void;
}

export function openForm({ title, fields = [], message, actions = [], submitLabel = 'Save', onSubmit }: FormOptions): void {
  const controls = new Map<string, HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>();
  const rows: [Field, HTMLElement][] = fields.map((field) => {
    const common = { name: field.name, class: 'input', required: field.required, placeholder: field.placeholder };
    let control: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
    if (field.type === 'textarea') control = h('textarea', { ...common, rows: 5 });
    else if (field.type === 'select') {
      control = h('select', common, ...(field.options ?? []).map(([value, label]) => h('option', { value }, label)));
    } else {
      control = h('input', { ...common, type: field.type ?? 'text', min: field.min, max: field.max, step: field.step, accept: field.accept, autocomplete: field.autocomplete });
    }
    if (field.type === 'checkbox') (control as HTMLInputElement).checked = Boolean(field.value);
    else if (field.type !== 'file' && field.value !== undefined) control.value = String(field.value);
    controls.set(field.name, control);
    const row = h(
      'label',
      { class: field.type === 'checkbox' ? 'field field-inline' : 'field' },
      h('span', {}, field.label),
      control,
      field.hint && h('small', {}, field.hint),
    );
    return [field, row];
  });

  const values = () =>
    Object.fromEntries(
      [...controls].map(([name, c]) => [name, c instanceof HTMLInputElement && c.type === 'checkbox' ? String(c.checked) : c.value]),
    );
  const sync = () => {
    const current = values();
    for (const [field, row] of rows) {
      const visible = !field.showIf || field.showIf(current);
      row.hidden = !visible;
      controls.get(field.name)!.disabled = !visible; // hidden required fields must not block submit
    }
  };

  const error = h('p', { class: 'form-error', role: 'alert' });
  const submit = h('button', { type: 'submit', class: 'btn btn-primary' }, submitLabel);
  const dialog = h('dialog', { class: 'dialog', 'aria-label': title });
  const form = h(
    'form',
    {
      class: 'flex flex-col gap-3',
      oninput: sync,
      onsubmit: async (event: Event) => {
        event.preventDefault();
        error.textContent = '';
        submit.disabled = true;
        const result = values();
        const files: Record<string, File> = {};
        try {
          for (const [name, control] of controls) {
            if (control instanceof HTMLInputElement && control.type === 'file') {
              const file = control.files?.[0];
              const field = fields.find((f) => f.name === name);
              const limit = field?.maxBytes ?? 1_500_000;
              if (file && file.size > limit) throw new Error(`File is too large (${Math.round(limit / 1_000_000)} MB max)`);
              if (file) files[name] = file;
              result[name] = file && !field?.binary ? await file.text() : '';
            }
          }
          await onSubmit(result, files);
          dialog.close();
        } catch (failure) {
          error.textContent = (failure as Error).message;
        } finally {
          submit.disabled = false;
        }
      },
    },
    h('h2', { class: 'dialog-title' }, title),
    message && h('p', { class: 'muted whitespace-pre-wrap break-words' }, message),
    ...rows.map(([, row]) => row),
    actions.length > 0 &&
      h(
        'div',
        { class: 'form-actions flex flex-wrap gap-2' },
        ...actions.map((action) =>
          button(
            action.label,
            () => {
              dialog.close();
              action.run();
            },
            { title: action.hint },
          ),
        ),
      ),
    error,
    h('div', { class: 'flex justify-end gap-2' }, button('Cancel', () => dialog.close()), submit),
  );

  dialog.append(form);
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  sync();
  dialog.showModal();
}

export interface MenuItem {
  label: string;
  hint?: string;
  /** Runs after the menu closes. */
  action?: () => void;
  /** A download link instead of an action. */
  href?: string;
}

/** A list of actions and downloads in a dialog. */
export function openMenu(title: string, items: MenuItem[]): void {
  const dialog = h('dialog', { class: 'dialog', 'aria-label': title });
  const row = (item: MenuItem) => {
    const label = h('span', { class: 'flex flex-col text-left' }, h('span', {}, item.label), item.hint && h('small', { class: 'muted' }, item.hint));
    return item.href
      ? h('a', { class: 'btn menu-item', href: item.href, download: '', onclick: () => dialog.close() }, label)
      : h('button', { type: 'button', class: 'btn menu-item', onclick: () => { dialog.close(); item.action?.(); } }, label);
  };
  dialog.append(
    h('div', { class: 'flex flex-col gap-2' }, h('h2', { class: 'dialog-title' }, title), ...items.map(row), h('div', { class: 'flex justify-end' }, button('Close', () => dialog.close()))),
  );
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}
