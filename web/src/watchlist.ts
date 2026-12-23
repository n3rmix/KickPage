/** Dialog for the global watchlist rules that apply to every RSS widget. */
import type { AppState } from './api.ts';
import { api } from './api.ts';
import type { Rule } from '../../server/schema.ts';
import { setState, ui, undoable } from './context.ts';
import { openForm } from './dialogs.ts';
import { button, h, toast } from './dom.ts';

function saveRules(rules: Rule[]): Promise<AppState> {
  return api<AppState>('PATCH', '/api/settings', { watchlist_rules: rules }, ui.data.revision);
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
      setState(await saveRules(rules));
      after();
    },
  });
}

/** Says which global rules match a piece of text and what they do. */
function testResult(text: string, rules: Rule[]): string {
  const sample = text.trim();
  if (!sample) return 'Type text to see which rule matches and what it does.';
  const hits: string[] = [];
  let broken = 0;
  for (const rule of rules) {
    let matched = false;
    try {
      matched = rule.regex ? new RegExp(rule.match, 'i').test(sample) : sample.toLowerCase().includes(rule.match.toLowerCase());
    } catch {
      broken++;
      continue;
    }
    if (matched) hits.push(`${rule.action === 'hide' ? 'Hidden' : 'Highlighted'} by “${rule.label || rule.match}”`);
  }
  const brokenNote = broken ? ' Some rules have an invalid pattern.' : '';
  return (hits.length ? hits.join(' · ') : 'No rule matches.') + brokenNote;
}

export function watchlistRulesDialog(): void {
  const dialog = h('dialog', { class: 'dialog', 'aria-label': 'Global watchlist rules' });
  let testText = '';

  const draw = () => {
    const rules = ui.data.settings.watchlist_rules;
    const move = (index: number, by: number) => {
      const next = [...rules];
      next.splice(index + by, 0, ...next.splice(index, 1));
      void saveRules(next)
        .then((state) => {
          setState(state);
          draw();
          toast('Rule order saved');
        })
        .catch((error: Error) => toast(error.message));
    };
    const remove = (rule: Rule, index: number) => {
      openForm({
        title: `Remove rule “${rule.match}”?`,
        submitLabel: 'Remove',
        onSubmit: async () => {
          await undoable(
            `Removed rule “${rule.label || rule.match}”`,
            () => saveRules(rules.filter((_, i) => i !== index)),
            () => saveRules(rules),
          );
          draw();
        },
      });
    };

    const testInput = h('input', {
      class: 'input',
      type: 'text',
      placeholder: 'Type text to test these rules',
      'aria-label': 'Test the global rules',
      autocomplete: 'off',
      value: testText,
    });
    const testOut = h('p', { class: 'muted text-xs', 'aria-live': 'polite' }, testResult(testText, rules));
    testInput.addEventListener('input', () => {
      testText = testInput.value;
      testOut.textContent = testResult(testText, rules);
    });

    dialog.replaceChildren(
      h(
        'div',
        { class: 'flex flex-col gap-3' },
        h('h2', { class: 'dialog-title' }, 'Global watchlist rules'),
        h('p', { class: 'muted text-sm' }, 'These rules apply to every RSS widget, together with the rules of that widget.'),
        h('div', { class: 'watchlist-test' }, h('label', { class: 'text-xs font-semibold', for: 'watchlist-test' }, 'Test a title or summary'), testInput, testOut),
        rules.length
          ? h(
              'ul',
              { class: 'rows' },
              ...rules.map((rule, index) =>
                h(
                  'li',
                  { class: 'row' },
                  h('span', { class: 'truncate text-sm', title: rule.regex ? 'Regular expression' : 'Text' }, `${rule.action === 'hide' ? 'Hide' : 'Highlight'}: ${rule.match}`),
                  h(
                    'span',
                    { class: 'row-tools' },
                    index > 0 && button('↑', () => move(index, -1), { 'aria-label': `Move rule ${rule.match} up` }),
                    index < rules.length - 1 && button('↓', () => move(index, 1), { 'aria-label': `Move rule ${rule.match} down` }),
                    button('Edit', () => ruleForm(rule, index, draw)),
                    button('Del', () => remove(rule, index)),
                  ),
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
    testInput.id = 'watchlist-test';
  };

  draw();
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}
