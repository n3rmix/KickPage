/**
 * Markdown editing helpers for the notes editor.
 * Pure functions on { value, start, end }, so they can be tested without a browser.
 */
export interface Edit {
  value: string;
  /** Selection start and end; equal when there is only a caret. */
  start: number;
  end: number;
}

export type LineKind = 'heading' | 'bullet' | 'number' | 'task' | 'quote';

const HAS: Record<LineKind, RegExp> = {
  heading: /^\s*#{1,6} /,
  bullet: /^\s*[-*+] (?!\[[ xX]\] )/,
  number: /^\s*\d+[.)] /,
  task: /^\s*[-*+] \[[ xX]\] /,
  quote: /^\s*>/,
};
/** Any block marker at the start of a line, with the indentation captured. */
const ANY_MARKER = /^(\s*)(?:#{1,6} |[-*+] \[[ xX]\] |[-*+] |\d+[.)] |> ?)/;
const KIND_MARKER: Record<LineKind, RegExp> = {
  heading: /^(\s*)#{1,6} /,
  bullet: /^(\s*)[-*+] /,
  number: /^(\s*)\d+[.)] /,
  task: /^(\s*)[-*+] \[[ xX]\] /,
  quote: /^(\s*)> ?/,
};

const slice = (e: Edit) => e.value.slice(e.start, e.end);

/** Bold, italic and similar: wraps the selection, or removes the markers if already present. */
export function toggleWrap(e: Edit, before: string, after = before, placeholder = 'text'): Edit {
  const { value, start, end } = e;
  const selected = slice(e);

  if (selected.length >= before.length + after.length && selected.startsWith(before) && selected.endsWith(after)) {
    const inner = selected.slice(before.length, selected.length - after.length);
    return { value: value.slice(0, start) + inner + value.slice(end), start, end: start + inner.length };
  }
  if (start >= before.length && value.slice(start - before.length, start) === before && value.slice(end, end + after.length) === after) {
    return {
      value: value.slice(0, start - before.length) + selected + value.slice(end + after.length),
      start: start - before.length,
      end: end - before.length,
    };
  }
  const inner = selected || placeholder;
  const from = start + before.length;
  return { value: value.slice(0, start) + before + inner + after + value.slice(end), start: from, end: from + inner.length };
}

function lineBounds(value: string, start: number, end: number): [number, number] {
  const first = value.lastIndexOf('\n', start - 1) + 1;
  const last = end > start && value[end - 1] === '\n' ? end - 1 : end; // a selection that ends at a line start excludes that line
  const stop = value.indexOf('\n', last);
  return [first, stop === -1 ? value.length : stop];
}

/** Headings, lists and quotes: applies the marker to every selected line, or removes it if all have it. */
export function toggleLines(e: Edit, kind: LineKind): Edit {
  const { value, start, end } = e;
  const [from, to] = lineBounds(value, start, end);
  const lines = value.slice(from, to).split('\n');
  const targets = lines.filter((l) => l.trim());
  const removing = targets.length > 0 && targets.every((l) => HAS[kind].test(l));

  let n = 0;
  const next = lines.map((line) => {
    if (targets.length && !line.trim()) return line;
    if (removing) return line.replace(KIND_MARKER[kind], '$1');
    const stripped = line.replace(ANY_MARKER, '$1');
    const marker = { heading: '## ', bullet: '- ', number: `${++n}. `, task: '- [ ] ', quote: '> ' }[kind];
    const indent = /^\s*/.exec(stripped)![0];
    return indent + marker + stripped.slice(indent.length);
  });

  const text = next.join('\n');
  const result = value.slice(0, from) + text + value.slice(to);
  if (start === end) {
    const delta = text.length - (to - from);
    const caret = Math.max(from, start + delta);
    return { value: result, start: caret, end: caret };
  }
  return { value: result, start: from, end: from + text.length };
}

/** Turns the selection into `[text](url)`, selecting the part still to be typed. */
export function insertLink(e: Edit): Edit {
  const { value, start, end } = e;
  const selected = slice(e);
  const isUrl = /^https?:\/\/\S+$/.test(selected);
  const label = isUrl ? 'link text' : selected || 'link text';
  const url = isUrl ? selected : 'https://';
  const text = `[${label}](${url})`;
  const [selStart, selEnd] = isUrl ? [start + 1, start + 1 + label.length] : [start + label.length + 3, start + label.length + 3 + url.length];
  return { value: value.slice(0, start) + text + value.slice(end), start: selStart, end: selEnd };
}

/** Inline code, or a fenced block when the selection spans several lines. */
export function toggleCode(e: Edit): Edit {
  const selected = slice(e);
  if (!selected.includes('\n')) return toggleWrap(e, '`', '`', 'code');
  const block = `\`\`\`\n${selected.replace(/\n$/, '')}\n\`\`\`${selected.endsWith('\n') ? '\n' : ''}`;
  return { value: e.value.slice(0, e.start) + block + e.value.slice(e.end), start: e.start + 4, end: e.start + 4 + selected.replace(/\n$/, '').length };
}

/**
 * Enter inside a list or quote: starts the next item, or ends the list on an empty item.
 * Returns null when Enter should behave normally.
 */
export function continueList(e: Edit): Edit | null {
  const { value, start, end } = e;
  if (start !== end) return null;
  const lineStart = value.lastIndexOf('\n', start - 1) + 1;
  const stop = value.indexOf('\n', start);
  const line = value.slice(lineStart, stop === -1 ? value.length : stop);
  const m = /^(\s*)(?:([-*+]) (\[[ xX]\] )?|(\d+)([.)]) |(>) ?)/.exec(line);
  if (!m || start - lineStart < m[0].length) return null;

  if (!line.slice(m[0].length).trim()) {
    return { value: value.slice(0, lineStart) + value.slice(lineStart + m[0].length), start: lineStart, end: lineStart };
  }
  const marker = m[2] ? `${m[2]} ${m[3] ? '[ ] ' : ''}` : m[4] ? `${Number(m[4]) + 1}${m[5]} ` : '> ';
  const insert = `\n${m[1]}${marker}`;
  const caret = start + insert.length;
  return { value: value.slice(0, start) + insert + value.slice(start), start: caret, end: caret };
}

const TASK = /^((?:\s*>)*\s*(?:[-*+]|\d+[.)])\s+\[)([ xX])(\]\s)/;

/** Source lines holding a task-list checkbox, in document order, ignoring fenced code. */
function taskLines(lines: string[]): number[] {
  const found: number[] = [];
  let fence = '';
  lines.forEach((line, index) => {
    const mark = /^\s*(```|~~~)/.exec(line)?.[1];
    if (mark) fence = fence ? (fence === mark ? '' : fence) : mark;
    else if (!fence && TASK.test(line)) found.push(index);
  });
  return found;
}

export const countTasks = (source: string) => taskLines(source.split('\n')).length;

/** Flips the n-th checkbox in the source, or returns null if there is no such checkbox. */
export function toggleTask(source: string, n: number): string | null {
  const lines = source.split('\n');
  const index = taskLines(lines)[n];
  if (index === undefined) return null;
  lines[index] = lines[index].replace(TASK, (_, head: string, mark: string, tail: string) => `${head}${mark === ' ' ? 'x' : ' '}${tail}`);
  return lines.join('\n');
}

/** Replaces text in a textarea in a way the browser can undo (Ctrl+Z), then restores the selection. */
export function applyEdit(area: HTMLTextAreaElement, next: Edit): void {
  const prev = area.value;
  let head = 0;
  while (head < prev.length && head < next.value.length && prev[head] === next.value[head]) head++;
  let tail = 0;
  while (tail < prev.length - head && tail < next.value.length - head && prev[prev.length - 1 - tail] === next.value[next.value.length - 1 - tail]) tail++;

  const insert = next.value.slice(head, next.value.length - tail);
  area.focus();
  area.setSelectionRange(head, prev.length - tail);
  if (insert ? !document.execCommand('insertText', false, insert) : head !== prev.length - tail && !document.execCommand('delete')) {
    area.setRangeText(insert, head, prev.length - tail, 'end'); // fallback without undo history
    area.dispatchEvent(new Event('input', { bubbles: true }));
  }
  area.setSelectionRange(next.start, next.end);
}
