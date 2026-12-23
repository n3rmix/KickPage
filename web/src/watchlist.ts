/** Dialog for the global watchlist rules that apply to every RSS widget. */
import type { Rule } from '../../server/schema.ts';
import { api } from './api.ts';
import { setState, ui } from './context.ts';
import { openForm } from './dialogs.ts';
import { button, h } from './dom.ts';

function saveRules(rules: Rule[]): Promise<void> {
  return api('PATCH', '/api/settings', { watchlist_rules: rules }, ui.data.revision).then(setState);
}

function ruleForm(current: Rule | null, index: number | null, after: () => void): void {
  openForm({
    title: current ? 'Edit global rule' : 'Add global watchlist rule',
    fields: [
      { name: 'match', label: 'Text to look for', value: current?.match, required: true, placeholder: 'ransomware, or CVE-\\d{4}-\\d+', hint: 'Checked against the title and the summary of every feed article, ignoring case.' },
      { name: 'regex', label: 'Regular expression', type: 'checkbox', value: current?.regex ?? false },
      { name: 'action', label: 'When it matches', type: 'select', value: current?.action ?? 'highlight', options: [['highlight', 'Highlight the article'], ['hide', 'Hide the article']] },
      { name: 'label', label: 'Badge text (optional)', value: current?.label, hint: 'Shown next to highlighted articles. Defaults to the text above.' },
    ],
    onSubmit: async (values) => {
      const rules = [...ui.data.settings.watchlist_rules];
      rules[index ?? rules.length] = { match: values.match, regex: values.regex === 'true', action: values.action as Rule['action'], label: values.label || '' };
      await saveRules(rules);
      after();
    },
  });
}

export function watchlistRulesDialog(): void {
  const dialog = h('dialog', { class: 'dialog', 'aria-label': 'Global watchlist rules' });

  const draw = () => {
    const rules = ui.data.settings.watchlist_rules;
    const remove = (rule: Rule, index: number) => {
      openForm({
        title: `Remove rule “${rule.match}”?`,
        submitLabel: 'Remove',
        onSubmit: async () => {
          await saveRules(rules.filter((_, i) => i !== index));
          draw();
        },
      });
    };

    dialog.replaceChildren(
      h(
        'div',
        { class: 'flex flex-col gap-3' },
        h('h2', { class: 'dialog-title' }, 'Global watchlist rules'),
        h('p', { class: 'muted text-sm' }, 'These rules apply to every RSS widget, together with the rules of that widget.'),
        rules.length
          ? h(
              'ul',
              { class: 'rows' },
              ...rules.map((rule, index) =>
                h(
                  'li',
                  { class: 'row' },
                  h('span', { class: 'truncate text-sm', title: rule.regex ? 'Regular expression' : 'Text' }, `${rule.action === 'hide' ? 'Hide' : 'Highlight'}: ${rule.match}`),
                  h('span', { class: 'row-tools' }, button('Edit', () => ruleForm(rule, index, draw)), button('Del', () => remove(rule, index))),
                ),
              ),
            )
          : h('p', { class: 'muted text-sm' }, 'No global rules yet.'),
        h(
          'div',
          { class: 'flex justify-between gap-2' },
          button('+ Add rule', () => ruleForm(null, null, draw)),
          button('Close', () => dialog.close()),
        ),
      ),
    );
  };

  draw();
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}
