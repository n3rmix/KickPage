/** The watchlist rule dialog, used for the rules of one widget and for the global ones. */
import type { Rule } from '../../server/schema.ts';
import { openForm } from './dialogs.ts';

export const ruleText = (rule: Rule) => `${rule.action === 'hide' ? 'Hide' : 'Highlight'}: ${rule.match}`;

export function openRuleForm(title: string, current: Rule | null, save: (rule: Rule) => Promise<void>): void {
  openForm({
    title,
    fields: [
      { name: 'match', label: 'Text to look for', value: current?.match, required: true, placeholder: 'ransomware, or CVE-\\d{4}-\\d+', hint: 'Checked against the title and the summary, ignoring case.' },
      { name: 'regex', label: 'Regular expression', type: 'checkbox', value: current?.regex ?? false },
      { name: 'action', label: 'When it matches', type: 'select', value: current?.action ?? 'highlight', options: [['highlight', 'Highlight the article'], ['hide', 'Hide the article']] },
      { name: 'label', label: 'Badge text (optional)', value: current?.label, hint: 'Shown next to highlighted articles. Defaults to the text above.' },
    ],
    onSubmit: (values) => save({ match: values.match, regex: values.regex === 'true', action: values.action as Rule['action'], label: values.label }),
  });
}
