/** Turns an article into a Markdown list entry for a note. */
export interface NoteArticle {
  title: string;
  link: string;
  source: string;
  published: string | null;
  snippet: string;
}

/** Feed text must stay text: no formatting, images or HTML of its own. */
const plain = (text: string) => text.replace(/\s+/g, ' ').trim().replace(/[\\`*_[\]<>#~|!&]/g, '\\$&');

export function articleEntry({ title, link, source, published, snippet }: NoteArticle): string {
  const meta = [plain(source), published?.slice(0, 10)].filter(Boolean).join(', ');
  const name = plain(title);
  return `- ${link ? `**[${name}](<${link}>)**` : `**${name}**`}${meta ? ` (${meta})` : ''}${snippet.trim() ? `  \n  ${plain(snippet).replace(/^([-+=]|\d+[.)])/, (mark) => mark.replace(/.$/, '\\$&'))}` : ''}\n`;
}

/** Null when the note has this article already. */
export function appendArticle(content: string, article: NoteArticle): string | null {
  const entry = articleEntry(article);
  if (article.link ? content.includes(`](<${article.link}>)`) : content.includes(entry)) return null;
  if (!content.trim()) return entry;
  const text = content.replace(/\s+$/, '');
  // Articles one after another form a list; anything else gets an empty line in between.
  const last = text.split('\n').slice(-2);
  return `${text}\n${last.some((line) => line.startsWith('- **')) ? '' : '\n'}${entry}`;
}
