/** Dialog for the global watchlist rules that apply to every RSS widget. */
import type { AppState } from './api.ts';
import { api } from './api.ts';
import type { Rule } from '../../server/schema.ts';
import { reload, setState, ui, undoable } from './context.ts';
import { openForm } from './dialogs.ts';
import { openRuleForm, ruleText } from './rule-form.ts';
import { button, h, toast } from './dom.ts';

function saveRules(rules: Rule[], revision = ui.data.revision): Promise<AppState> {
  return api<AppState>('PATCH', '/api/settings', { watchlist_rules: rules }, revision);
}

function ruleForm(current: Rule | null, index: number | null, after: () => void): void {
  const { revision } = ui.data;
  const rules = ui.data.settings.watchlist_rules;
  openRuleForm(current ? 'Edit global rule' : 'Add global watchlist rule', current, async (rule) => {
    const next = [...rules];
    next[index ?? next.length] = rule;
    setState(await saveRules(next, revision));
    after();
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
    // Changes below start from this list, so they are only saved if nobody else changed it since.
    const rules = ui.data.settings.watchlist_rules;
    const { revision } = ui.data;
    const move = (index: number, by: number) => {
      const next = [...rules];
      next.splice(index + by, 0, ...next.splice(index, 1));
      void saveRules(next, revision)
        .then((state) => {
          setState(state);
          draw();
          toast('Rule order saved');
        })
        .catch((error: Error) => {
          toast(error.message);
          void reload().then(draw, () => {});
        });
    };
    const remove = (rule: Rule, index: number) => {
      openForm({
        title: `Remove rule “${rule.match}”?`,
        submitLabel: 'Remove',
        onSubmit: async () => {
          await undoable(
            `Removed rule “${rule.label || rule.match}”`,
            () => saveRules(rules.filter((_, i) => i !== index), revision),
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
                  h('span', { class: 'truncate text-sm', title: rule.regex ? 'Regular expression' : 'Text' }, ruleText(rule)),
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
