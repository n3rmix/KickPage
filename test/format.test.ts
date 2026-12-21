import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { continueList, countTasks, insertLink, toggleCode, toggleLines, toggleTask, toggleWrap } from '../web/src/widgets/format.ts';
import type { Edit } from '../web/src/widgets/format.ts';

/** "|" marks the caret; "«" and "»" mark a selection. */
function parse(text: string): Edit {
  const start = text.includes('«') ? text.indexOf('«') : text.indexOf('|');
  const stripped = text.replace('«', '');
  const end = text.includes('»') ? stripped.indexOf('»') : start;
  return { value: stripped.replace(/[»|]/, ''), start, end };
}
function show({ value, start, end }: Edit): string {
  return start === end
    ? `${value.slice(0, start)}|${value.slice(start)}`
    : `${value.slice(0, start)}«${value.slice(start, end)}»${value.slice(end)}`;
}

describe('inline formatting', () => {
  it('wraps a selection and keeps it selected', () => {
    assert.equal(show(toggleWrap(parse('a «word» b'), '**')), 'a **«word»** b');
  });
  it('inserts a placeholder at a bare caret', () => {
    assert.equal(show(toggleWrap(parse('a |'), '_')), 'a _«text»_');
  });
  it('toggles off when the markers surround the selection', () => {
    assert.equal(show(toggleWrap(parse('a **«word»** b'), '**')), 'a «word» b');
  });
  it('toggles off when the selection includes the markers', () => {
    assert.equal(show(toggleWrap(parse('a «**word**» b'), '**')), 'a «word» b');
  });
  it('does not mistake bold for italic', () => {
    assert.equal(show(toggleWrap(parse('**«word»**'), '_')), '**_«word»_**');
  });
});

describe('line formatting', () => {
  it('adds and removes a bullet at a caret', () => {
    const on = toggleLines(parse('one|'), 'bullet');
    assert.equal(show(on), '- one|');
    assert.equal(show(toggleLines(on, 'bullet')), 'one|');
  });
  it('numbers every selected line and skips blank ones', () => {
    assert.equal(show(toggleLines(parse('«a\n\nb\nc»'), 'number')), '«1. a\n\n2. b\n3. c»');
  });
  it('removes only when every line already has the marker', () => {
    assert.equal(show(toggleLines(parse('«- a\nb»'), 'bullet')), '«- a\n- b»');
    assert.equal(show(toggleLines(parse('«- a\n- b»'), 'bullet')), '«a\nb»');
  });
  it('switches between list types and keeps indentation', () => {
    assert.equal(show(toggleLines(parse('  - [ ] a|'), 'number')), '  1. a|');
    assert.equal(show(toggleLines(parse('1. a|'), 'task')), '- [ ] a|');
  });
  it('sets and clears headings', () => {
    assert.equal(show(toggleLines(parse('Title|'), 'heading')), '## Title|');
    assert.equal(show(toggleLines(parse('### Title|'), 'heading')), 'Title|', 'a second press removes it');
  });
  it('quotes lines and puts a marker on an empty line', () => {
    assert.equal(show(toggleLines(parse('|'), 'quote')), '> |');
  });
  it('leaves a selection that ends at a line start from touching the next line', () => {
    assert.equal(show(toggleLines(parse('«a\n»b'), 'bullet')), '«- a»\nb');
  });
});

describe('links and code', () => {
  it('wraps text and selects the URL', () => {
    assert.equal(show(insertLink(parse('see «docs» now'))), 'see [docs](«https://») now');
  });
  it('turns a selected URL into a link and selects the label', () => {
    assert.equal(show(insertLink(parse('«https://a.io/x»'))), '[«link text»](https://a.io/x)');
  });
  it('uses inline code for one line and a fence for several', () => {
    assert.equal(show(toggleCode(parse('«x»'))), '`«x»`');
    assert.equal(show(toggleCode(parse('«a\nb»'))), '```\n«a\nb»\n```');
  });
});

describe('list continuation', () => {
  it('continues bullets, tasks, quotes and numbers', () => {
    assert.equal(show(continueList(parse('- a|'))!), '- a\n- |');
    assert.equal(show(continueList(parse('- [x] a|'))!), '- [x] a\n- [ ] |');
    assert.equal(show(continueList(parse('> a|'))!), '> a\n> |');
    assert.equal(show(continueList(parse('  9. a|'))!), '  9. a\n  10. |');
  });
  it('moves text after the caret to the new item', () => {
    assert.equal(show(continueList(parse('- ab|cd'))!), '- ab\n- |cd');
  });
  it('ends the list on an empty item', () => {
    assert.equal(show(continueList(parse('- a\n- |'))!), '- a\n|');
    assert.equal(show(continueList(parse('1. |'))!), '|');
  });
  it('does nothing outside lists, inside the marker, or with a selection', () => {
    assert.equal(continueList(parse('plain|')), null);
    assert.equal(continueList(parse('-| a')), null);
    assert.equal(continueList(parse('- «a»')), null);
    assert.equal(continueList(parse('2024-01-01|')), null);
  });
});

describe('task checkboxes', () => {
  const doc = '- [ ] a\n```\n- [ ] not a task\n```\n  1. [x] b\n> - [ ] c\nplain [ ] text';
  it('counts tasks in document order and ignores code fences', () => assert.equal(countTasks(doc), 3));
  it('toggles the n-th task', () => {
    assert.equal(toggleTask(doc, 0), doc.replace('- [ ] a', '- [x] a'));
    assert.equal(toggleTask(doc, 1), doc.replace('1. [x] b', '1. [ ] b'));
    assert.equal(toggleTask(doc, 2), doc.replace('> - [ ] c', '> - [x] c'));
  });
  it('returns null for a missing task', () => assert.equal(toggleTask(doc, 3), null));
});
