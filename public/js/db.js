// book2scan storage: IndexedDB. Stores: books, pages (metadata), blobs (images).
const NAME = 'book2scan', VER = 1;
let dbp;

function open() {
  return dbp ??= new Promise((res, rej) => {
    const r = indexedDB.open(NAME, VER);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('books', { keyPath: 'id' });
      d.createObjectStore('pages', { keyPath: 'id' });
      d.createObjectStore('blobs');
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

/** Run fn(tx) in one transaction; resolves with fn's request result (if it returns a request). */
async function tx(stores, mode, fn) {
  const d = await open();
  return new Promise((res, rej) => {
    const t = d.transaction(stores, mode);
    let out;
    t.oncomplete = () => res(out && 'result' in out ? out.result : out);
    t.onerror = t.onabort = () => rej(t.error || new Error('Storage error'));
    out = fn(t);
  });
}

export const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

export const DB = {
  get: (store, key) => tx([store], 'readonly', t => t.objectStore(store).get(key)),
  all: (store) => tx([store], 'readonly', t => t.objectStore(store).getAll()),
  put: (store, val, key) => tx([store], 'readwrite', t => { t.objectStore(store).put(val, key); }),
  blob: (key) => tx(['blobs'], 'readonly', t => t.objectStore('blobs').get(key)),

  async pagesOf(book) {
    const d = await open();
    return new Promise((res, rej) => {
      const t = d.transaction(['pages'], 'readonly'), s = t.objectStore('pages'), out = new Array(book.pageIds.length);
      book.pageIds.forEach((id, i) => { s.get(id).onsuccess = e => { out[i] = e.target.result; }; });
      t.oncomplete = () => res(out.filter(Boolean));
      t.onerror = () => rej(t.error);
    });
  },

  /** Atomically write page metas + blobs and the updated book record. */
  save(book, pages, blobs) {
    book.updated = Date.now();
    for (const p of pages) p.rev = book.updated; // lets sync send only the pages that changed
    return tx(['books', 'pages', 'blobs'], 'readwrite', t => {
      const ps = t.objectStore('pages'), bs = t.objectStore('blobs');
      for (const p of pages) ps.put(p);
      for (const [k, v] of Object.entries(blobs || {})) bs.put(v, k);
      t.objectStore('books').put(book);
    });
  },

  /** Delete pages (and blobs nobody references any more). `remaining` = pages that stay in the book. */
  removePages(book, gone, remaining) {
    book.updated = Date.now();
    const keep = new Set(remaining.map(p => p.origId));
    return tx(['books', 'pages', 'blobs'], 'readwrite', t => {
      const ps = t.objectStore('pages'), bs = t.objectStore('blobs');
      for (const p of gone) {
        ps.delete(p.id); bs.delete('img:' + p.id); bs.delete('thumb:' + p.id);
        if (!keep.has(p.origId)) bs.delete('orig:' + p.origId);
      }
      t.objectStore('books').put(book);
    });
  },

  /** Store pages and blobs exactly as given (data arriving from sync keeps its own times). */
  write: (pages, blobs) => tx(['pages', 'blobs'], 'readwrite', t => {
    const ps = t.objectStore('pages'), bs = t.objectStore('blobs');
    for (const p of pages) ps.put(p);
    for (const [k, v] of Object.entries(blobs || {})) bs.put(v, k);
  }),

  deleteBlobs: (keys) => tx(['blobs'], 'readwrite', t => { for (const k of keys) t.objectStore('blobs').delete(k); }),

  async deleteBook(book) {
    const pages = await DB.pagesOf(book);
    return tx(['books', 'pages', 'blobs'], 'readwrite', t => {
      const ps = t.objectStore('pages'), bs = t.objectStore('blobs');
      for (const p of pages) { ps.delete(p.id); bs.delete('img:' + p.id); bs.delete('thumb:' + p.id); bs.delete('orig:' + p.origId); }
      t.objectStore('books').delete(book.id);
    });
  },
};
