import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { THEMES } from '../server/schema.ts';
import { THEME_NAMES } from '../web/src/labels.ts';

const css = readFileSync(new URL('../web/src/styles.css', import.meta.url), 'utf8');

/** WCAG contrast between two #rrggbb colors. */
function contrast(a: string, b: string): number {
  const luminance = (color: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

describe('themes', () => {
  it('offers every theme in the menu', () => assert.deepEqual(Object.keys(THEME_NAMES).sort(), [...THEMES].sort()));

  // The terminal theme mixes its colors from the chosen accent; system is dark or light.
  for (const theme of THEMES.filter((name) => name !== 'system' && name !== 'retro-terminal')) {
    it(`${theme} is readable`, () => {
      const block = css.match(new RegExp(`\\[data-theme='${theme}'\\] \\{([^}]*--bg:[^}]*)\\}`))?.[1] ?? '';
      const color = (name: string) => block.match(new RegExp(`--${name}: (#[0-9a-f]{6});`))?.[1] ?? assert.fail(`--${name} is missing`);
      for (const ink of ['text', 'muted', 'accent', 'danger', 'ok']) {
        for (const ground of ['surface', 'bg']) {
          const ratio = contrast(color(ink), color(ground));
          assert.ok(ratio >= 4.5, `${ink} on ${ground} is only ${ratio.toFixed(2)}:1`);
        }
      }
      assert.ok(contrast(color('on-accent'), color('accent')) >= 4.5, 'on-accent on accent');
    });
  }
});
