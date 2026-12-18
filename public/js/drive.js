// book2scan ⇄ Google Drive. Optional: nothing here runs until the user connects an account.
// Same approach as ReceiptVault Pro: Google Identity Services token client, the narrow
// drive.file scope (the app only sees files it created), an app folder found by name, and
// appProperties on every file so nothing depends on file names.
//
// Layout in Drive:   book2scan/ <book title>/ book.json, page-<id>.jpg … (and orig-<id>.jpg if enabled)
// Sync rule: per book, the side with the newer `updated` time wins. Pages carry a `rev`, so only
// changed pages travel. A book deleted on one device is moved to Drive's trash and removed elsewhere.
import { DB } from './db.js';
import { GOOGLE_CLIENT_ID } from './config.js';

const API = 'https://www.googleapis.com/drive/v3', UP = 'https://www.googleapis.com/upload/drive/v3';
const SCOPE = 'https://www.googleapis.com/auth/drive.file openid email profile';
const FOLDER = 'book2scan', FOLDER_MIME = 'application/vnd.google-apps.folder', KEY = 'b2s_drive';
const SMALL = 4.5 * 1048576; // above this a file goes up with a resumable upload

const st = Object.assign({ user: null, token: null, folderId: '', lastSync: 0, originals: false, deleted: [], localOnly: [], map: {} },
  JSON.parse(localStorage.getItem(KEY) || '{}'));
if (!st.origSet) st.originals = true; // originals are backed up unless the user switched that off themself
const persist = () => localStorage.setItem(KEY, JSON.stringify(st));

class AuthNeeded extends Error { constructor() { super('Google sign-in is needed again'); this.auth = true; } }

/* ---------------- sign-in ---------------- */
let gis, client;
function loadGis() {
  return gis ??= new Promise((res, rej) => {
    if (window.google?.accounts?.oauth2) return res();
    const s = document.createElement('script'); s.src = 'https://accounts.google.com/gsi/client'; s.async = true;
    s.onload = () => res(); s.onerror = () => { gis = null; rej(new Error('Could not reach Google sign-in. Check the connection.')); };
    document.head.append(s);
  });
}
/** Ask Google for an access token. Must run inside a tap (it may open a window). */
function requestToken(prompt) {
  return new Promise((res, rej) => {
    if (!window.google?.accounts?.oauth2) return rej(new Error('Google sign-in is still loading — try again in a moment'));
    client ??= google.accounts.oauth2.initTokenClient({ client_id: GOOGLE_CLIENT_ID, scope: SCOPE, callback: () => {}, error_callback: () => {} });
    client.callback = (r) => {
      if (r.error) return rej(new Error(r.error_description || r.error));
      if (!String(r.scope || '').includes('drive.file')) return rej(new Error('Drive access was not granted. Connect again and tick the Google Drive box.'));
      st.token = { access_token: r.access_token, expires_at: Date.now() + Number(r.expires_in || 3600) * 1000 }; persist(); res(st.token.access_token);
    };
    client.error_callback = (e) => rej(new Error(e?.type === 'popup_closed' ? 'Sign-in was cancelled' : e?.type === 'popup_failed_to_open' ? 'The sign-in window was blocked. Allow pop-ups for this site.' : (e?.message || 'Sign-in failed')));
    client.requestAccessToken({ prompt, login_hint: st.user?.email || undefined });
  });
}
const tokenValid = () => !!st.token && Date.now() < st.token.expires_at - 60000;
function token() { if (tokenValid()) return st.token.access_token; throw new AuthNeeded(); }

/* ---------------- Drive REST ---------------- */
async function call(url, opts = {}, raw = false) {
  const r = await fetch(url, { ...opts, headers: { Authorization: 'Bearer ' + token(), ...(opts.headers || {}) } });
  if (r.status === 401) { st.token = null; persist(); throw new AuthNeeded(); }
  if (!r.ok) { let m = ''; try { m = (await r.json()).error?.message || ''; } catch { /* no body */ } throw new Error(`Google Drive error ${r.status}${m ? ': ' + m : ''}`); }
  return raw ? r : r.status === 204 ? null : r.json();
}
const json = (method, body) => ({ method, headers: { 'Content-Type': 'application/json; charset=UTF-8' }, body: JSON.stringify(body) });
async function list(q, fields) {
  const out = []; let page = '';
  do {
    const u = `${API}/files?q=${encodeURIComponent(q)}&spaces=drive&pageSize=1000&fields=${encodeURIComponent(`nextPageToken,files(${fields})`)}${page ? '&pageToken=' + page : ''}`;
    const r = await call(u); out.push(...(r.files || [])); page = r.nextPageToken || '';
  } while (page);
  return out;
}
const mkFolder = (name, parent, appProperties) => call(`${API}/files?fields=id`, json('POST', { name, mimeType: FOLDER_MIME, parents: parent ? [parent] : undefined, appProperties }));
const patch = (id, body) => call(`${API}/files/${id}?fields=id`, json('PATCH', body));
const trash = (id) => patch(id, { trashed: true });
const download = async (id) => (await call(`${API}/files/${id}?alt=media`, {}, true)).blob();
/** Create (or, with `id`, replace) a file. */
async function upload(meta, blob, id) {
  const base = `${UP}/files${id ? '/' + id : ''}`, method = id ? 'PATCH' : 'POST', type = blob.type || 'application/octet-stream';
  if (id) meta = { name: meta.name, appProperties: meta.appProperties }; // parents cannot be patched this way
  if (blob.size <= SMALL) {
    const b = 'b2s' + Math.random().toString(36).slice(2);
    const body = new Blob([`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${b}\r\nContent-Type: ${type}\r\n\r\n`, blob, `\r\n--${b}--`]);
    return call(`${base}?uploadType=multipart&fields=id`, { method, headers: { 'Content-Type': `multipart/related; boundary=${b}` }, body });
  }
  const start = await call(`${base}?uploadType=resumable&fields=id`, { ...json(method, meta), headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': type } }, true);
  const loc = start.headers.get('Location'); if (!loc) throw new Error('Google Drive did not accept the large upload');
  return call(loc, { method: 'PUT', headers: { 'Content-Type': type }, body: blob });
}

/* ---------------- app folder ---------------- */
async function rootFolder() {
  if (st.folderId) {
    try { const f = await call(`${API}/files/${st.folderId}?fields=id,trashed`); if (!f.trashed) return st.folderId; }
    catch (e) { if (e.auth) throw e; }
    st.folderId = '';
  }
  const found = await list(`name = '${FOLDER}' and mimeType = '${FOLDER_MIME}' and trashed = false`, 'id,createdTime');
  found.sort((a, b) => (a.createdTime < b.createdTime ? -1 : 1)); // oldest wins, so two devices agree
  st.folderId = found[0]?.id || (await mkFolder(FOLDER, null, { b2s: 'root' })).id; persist();
  return st.folderId;
}

/* ---------------- one book up / down ---------------- */
const revOf = (p) => String(p.rev || p.created || 0);
const safe = (s) => String(s).replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || 'Untitled';
const kids = (folderId) => list(`'${folderId}' in parents and trashed = false`, 'id,name,appProperties');

async function push(book, remote, root, say) {
  const folderId = remote?.id || (await mkFolder(safe(book.title), root, { b2s: 'book', bid: book.id, upd: '0' })).id;
  const files = await kids(folderId), pages = await DB.pagesOf(book), prop = (f) => f.appProperties || {};
  let n = 0;
  for (const p of pages) {
    say(`Backing up “${book.title}” — page ${++n} of ${pages.length}`);
    const f = files.find(x => prop(x).b2s === 'img' && prop(x).pid === p.id);
    if (!f || prop(f).rev !== revOf(p)) {
      const blob = await DB.blob('img:' + p.id); if (!blob) continue;
      await upload({ name: `page-${p.id}.jpg`, parents: [folderId], appProperties: { b2s: 'img', pid: p.id, rev: revOf(p) } }, blob, f?.id);
    }
    if (st.originals && p.origId && !files.some(x => prop(x).b2s === 'orig' && prop(x).oid === p.origId)) {
      const blob = await DB.blob('orig:' + p.origId);
      if (blob) { const up = await upload({ name: `orig-${p.origId}.jpg`, parents: [folderId], appProperties: { b2s: 'orig', oid: p.origId } }, blob); files.push({ id: up.id, appProperties: { b2s: 'orig', oid: p.origId } }); }
    }
  }
  const pids = new Set(pages.map(p => p.id)), oids = new Set(pages.map(p => p.origId));
  for (const f of files) if ((prop(f).b2s === 'img' && !pids.has(prop(f).pid)) || (prop(f).b2s === 'orig' && !oids.has(prop(f).oid))) await trash(f.id);
  const manifest = new Blob([JSON.stringify({ v: 1, book: { id: book.id, title: book.title, created: book.created, updated: book.updated, pageIds: book.pageIds }, pages })], { type: 'application/json' });
  await upload({ name: 'book.json', parents: [folderId], appProperties: { b2s: 'manifest' } }, manifest, files.find(x => prop(x).b2s === 'manifest')?.id);
  // the folder's `upd` is written last: until then other devices keep treating the old copy as current
  await patch(folderId, { name: safe(book.title), appProperties: { b2s: 'book', bid: book.id, upd: String(book.updated) } });
  st.map[book.id] = { driveId: folderId, syncedAt: book.updated }; persist();
}

async function makeThumb(blob) {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image(); img.src = url; await img.decode();
    const k = Math.min(1, 420 / Math.max(img.naturalWidth, img.naturalHeight)), c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    const out = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.8)); c.width = c.height = 0; return out;
  } finally { URL.revokeObjectURL(url); }
}

async function pull(remote, say) {
  const files = await kids(remote.id), prop = (f) => f.appProperties || {};
  const mf = files.find(x => prop(x).b2s === 'manifest'); if (!mf) return false; // an upload that never finished
  const m = JSON.parse(await (await download(mf.id)).text()), book = { ...m.book };
  const old = await DB.get('books', book.id), oldPages = old ? await DB.pagesOf(old) : [];
  let n = 0;
  for (const p of m.pages) {
    say(`Downloading “${book.title}” — page ${++n} of ${m.pages.length}`);
    const have = await DB.get('pages', p.id), blobs = {};
    if (!have || revOf(have) !== revOf(p) || !(await DB.blob('img:' + p.id))) {
      const f = files.find(x => prop(x).b2s === 'img' && prop(x).pid === p.id); if (!f) throw new Error(`“${book.title}” is incomplete in Google Drive`);
      const img = await download(f.id); blobs['img:' + p.id] = img; blobs['thumb:' + p.id] = await makeThumb(img);
    }
    if (st.originals && p.origId && !(await DB.blob('orig:' + p.origId))) {
      const f = files.find(x => prop(x).b2s === 'orig' && prop(x).oid === p.origId); if (f) blobs['orig:' + p.origId] = await download(f.id);
    }
    await DB.write([p], blobs);
  }
  const keep = new Set(m.pages.map(p => p.id)), gone = oldPages.filter(p => !keep.has(p.id));
  if (gone.length) await DB.removePages(book, gone, m.pages);
  book.updated = m.book.updated; await DB.put('books', book); // removePages stamps the time; the synced time must stay
  st.map[book.id] = { driveId: remote.id, syncedAt: book.updated }; persist();
  return true;
}

/* ---------------- sync ---------------- */
let running = null, listeners = new Set(), status = { state: 'idle', text: '' };
function say(state, text) { status = { state, text }; for (const f of listeners) f(status); }

/**
 * opts.confirmBackup(books) → Promise<boolean>: asked before books that have never been in Drive are uploaded
 *   (only passed when the account is being connected). Declined books stay on this device only.
 * opts.skipId: a book that is open for editing right now; it is pushed but never replaced.
 * Returns { up, down, removed }.
 */
function sync(opts = {}) { return running ??= doSync(opts).finally(() => { running = null; }); }
async function doSync(opts) {
  if (!st.user) throw new Error('Not connected to Google Drive');
  const done = { up: 0, down: 0, removed: 0 };
  try {
    say('syncing', 'Checking Google Drive…');
    const root = await rootFolder();
    const folders = await list(`'${root}' in parents and mimeType = '${FOLDER_MIME}'`, 'id,name,trashed,appProperties');
    const remote = new Map(); // book id → best folder (a live one beats a trashed one, then the newest)
    for (const f of folders) {
      const bid = f.appProperties?.bid; if (!bid) continue;
      const cur = remote.get(bid), upd = (x) => Number(x.appProperties?.upd || 0);
      if (!cur || (cur.trashed && !f.trashed) || (cur.trashed === f.trashed && upd(f) > upd(cur))) remote.set(bid, f);
    }
    for (const id of [...st.deleted]) { // books deleted here → Drive's trash
      const r = remote.get(id); if (r && !r.trashed) { await trash(r.id); r.trashed = true; }
      st.deleted = st.deleted.filter(x => x !== id); delete st.map[id]; persist();
    }
    const local = await DB.all('books'), ups = [], fresh = [], downs = [];
    for (const b of local) {
      const r = remote.get(b.id), known = st.map[b.id];
      if (st.localOnly.includes(b.id)) continue;
      if (r && !r.trashed) {
        const upd = Number(r.appProperties.upd || 0);
        if (b.updated > upd) ups.push([b, r]); else if (upd > b.updated && b.id !== opts.skipId) downs.push(r);
        else if (!known) { st.map[b.id] = { driveId: r.id, syncedAt: b.updated }; persist(); }
      } else if (r && r.trashed && known && b.updated <= known.syncedAt) { // deleted on another device, unchanged here
        if (b.id !== opts.skipId) { await DB.deleteBook(b); delete st.map[b.id]; persist(); done.removed++; }
      } else if (known) ups.push([b, null]); // was in Drive, folder is gone or it changed here since: put it back
      else fresh.push(b);
    }
    const mine = new Set(local.map(b => b.id));
    for (const [bid, r] of remote) if (!r.trashed && !mine.has(bid)) downs.push(r);

    if (fresh.length) {
      const ok = opts.confirmBackup ? await opts.confirmBackup(fresh) : true;
      if (ok) for (const b of fresh) ups.push([b, null]);
      else { st.localOnly.push(...fresh.map(b => b.id)); persist(); }
    }
    for (const [b, r] of ups) { await push(b, r, root, (t) => say('syncing', t)); done.up++; }
    for (const r of downs) { if (await pull(r, (t) => say('syncing', t))) done.down++; }
    st.lastSync = Date.now(); persist();
    say('idle', '');
    return done;
  } catch (e) {
    say(e.auth ? 'auth' : 'error', e.auth ? 'Tap to sign in again' : e.message);
    throw e;
  }
}

/* ---------------- public ---------------- */
export const Drive = {
  configured: !!GOOGLE_CLIENT_ID,
  get user() { return st.user; },
  get connected() { return !!st.user; },
  get ready() { return !!st.user && tokenValid(); }, // can sync right now without asking Google
  get lastSync() { return st.lastSync; },
  get status() { return status; },
  get originals() { return st.originals; },
  set originals(v) { st.originals = !!v; st.origSet = true; persist(); },
  isLocalOnly: (id) => st.localOnly.includes(id),
  /** Load Google's sign-in script ahead of the tap that will use it. */
  prepare: () => (GOOGLE_CLIENT_ID ? loadGis().catch(() => {}) : Promise.resolve()),
  /** Sign in (call from a tap). */
  async connect() {
    if (!GOOGLE_CLIENT_ID) throw new Error('Google Drive sync is not set up for this site');
    await loadGis(); // normally loaded long before the tap; if not, a short wait still counts as part of the tap
    await requestToken(st.user ? '' : 'consent');
    const r = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', { headers: { Authorization: 'Bearer ' + st.token.access_token } });
    if (!r.ok) throw new Error('Could not read the Google account');
    const u = await r.json();
    if (st.user && st.user.id !== u.sub) { st.folderId = ''; st.map = {}; st.deleted = []; } // a different account: forget the old one's bookkeeping
    st.user = { id: u.sub, email: u.email, name: u.name || u.email }; persist();
    return st.user;
  },
  /** Renew an expired sign-in (call from a tap). */
  renew: async () => { await loadGis(); return requestToken(''); },
  /** Forget the account on this device. Scans stay here and in Drive; access is not revoked, so a later sign-in sees the same files. */
  disconnect() { st.user = null; st.token = null; st.folderId = ''; st.map = {}; st.deleted = []; st.localOnly = []; st.lastSync = 0; persist(); say('idle', ''); },
  sync,
  /** Call when a book is deleted on this device, so it is removed from Drive too (to Drive's trash). */
  forget(id) { if (st.user && st.map[id]) { st.deleted.push(id); } st.localOnly = st.localOnly.filter(x => x !== id); delete st.map[id]; persist(); },
  /** Let a book that was kept local-only be backed up on the next sync. */
  include(id) { st.localOnly = st.localOnly.filter(x => x !== id); persist(); },
  onStatus(f) { listeners.add(f); return () => listeners.delete(f); },
};
