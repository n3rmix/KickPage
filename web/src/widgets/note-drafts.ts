/** One record per editor, not just per note: a second tab must not erase the first tab's work. */
export interface Draft { key: string; id: string; content: string; version: string; at: number }
const editor = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
let database: Promise<IDBDatabase> | undefined;
function open(): Promise<IDBDatabase> {
  return database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('kickpage-note-drafts', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('drafts', { keyPath: 'key' }).createIndex('id', 'id');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('Draft storage is blocked'));
  });
}

async function transaction<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('drafts', mode);
    const request = run(tx.objectStore('drafts'));
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error);
  });
}

export function keepDraft(id: string, content: string, version: string) {
  return transaction('readwrite', (store) => store.put({ key: editor + ':' + id, id, content, version, at: Date.now() }));
}

export async function findDrafts(id: string): Promise<Draft[]> {
  const entries: Draft[] = await transaction('readonly', (store) => store.index('id').getAll(id));
  return entries.sort((a, b) => b.at - a.at);
}

export function dropDraft(id: string, prior?: Draft) {
  return transaction('readwrite', (store) => {
    const key = prior?.key ?? editor + ':' + id;
    const current = store.get(key);
    current.onsuccess = () => {
      // A different tab may have edited this record since the recovery prompt appeared.
      if (!prior || (current.result?.at === prior.at && current.result.content === prior.content)) store.delete(key);
    };
    return current;
  });
}
