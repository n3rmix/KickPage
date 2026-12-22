/** Full-text search across notes. Pure, so it can be tested without a server. */

export interface NoteDoc {
  id: string;
  title: string;
  content: string;
}

export interface NoteMatch {
  widget_id: string;
  title: string;
  /** Plain text around the first match, with ellipses where text was cut. */
  snippet: string;
}

/**
 * Finds notes that contain every word of the query (case-insensitive).
 * Returns one result per note, with a short snippet around the first match.
 */
export function findNotes(docs: NoteDoc[], query: string): NoteMatch[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  const results: NoteMatch[] = [];
  for (const doc of docs) {
    const text = doc.content.replace(/\s+/g, ' ').trim();
    const lower = text.toLowerCase();
    if (!terms.every((term) => lower.includes(term))) continue;
    const pos = lower.indexOf(terms[0]);
    const start = Math.max(0, pos - 60);
    const end = Math.min(text.length, pos + 100);
    const snippet = `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
    results.push({ widget_id: doc.id, title: doc.title, snippet });
  }
  return results;
}
