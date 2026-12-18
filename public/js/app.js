import { DB, uid } from './db.js';
import { Camera, DEMO } from './camera.js';
import { buildPdf } from './pdf.js';
import { Drive } from './drive.js';

const V = self.Vision;
const $ = (s) => document.querySelector(s);
function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') e.className = v;
    else if (k === 'html') e.innerHTML = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) e.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) e.append(k);
  return e;
}
const svg = (d) => `<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const I = {
  back: svg('<path d="M15 5l-7 7 7 7"/>'),
  more: svg('<circle cx="5" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="19" cy="12" r="1.2"/>'),
  close: svg('<path d="M6 6l12 12M18 6L6 18"/>'),
  torch: svg('<path d="M13 2L5 13h6l-1 9 8-11h-6z"/>'),
  sliders: svg('<path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/>'),
  camera: svg('<path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/>'),
  crop: svg('<path d="M7 3v14h14M3 7h14v14"/>'),
  filter: svg('<circle cx="12" cy="12" r="8"/><path d="M12 4v16"/><path d="M12 8h6.9M12 12h8M12 16h6.9"/>'),
  rotate: svg('<path d="M20 12a8 8 0 1 1-2.6-5.9"/><path d="M20 4v5h-5"/>'),
  cloud: svg('<path d="M7 18a4 4 0 0 1-.6-7.96A6 6 0 0 1 18 9.5a4.25 4.25 0 0 1 .5 8.5z"/>'),
  map: svg('<rect x="4" y="4" width="16" height="16" rx="1"/><path d="M4 9.3h16M4 14.6h16M9.3 4v16M14.6 4v16"/>'),
};

/* ---------------- settings ---------------- */
const settings = Object.assign({ scanMode: 'photo', pace: 'tap', flatten: true, mode: 'single', filter: 'clean', strict: 'standard', rtl: false, sound: true, deviceId: '' },
  JSON.parse(localStorage.getItem('b2s') || '{}'));
const saveSettings = () => localStorage.setItem('b2s', JSON.stringify(settings));
// abs: lowest acceptable edge acutance; rel: fraction of the best sharpness this camera has shown.
const GATE = { off: { abs: 0, rel: 0 }, standard: { abs: 0.25, rel: 0.85 }, strict: { abs: 0.32, rel: 0.93 } };
const FILTERS = [['clean', 'Clean', 'White paper, shadows removed, colour kept'], ['gray', 'Grayscale', 'Clean, without colour'], ['bw', 'High contrast', 'Crisp black text on white'], ['original', 'Original', 'Straightened only, untouched tones']];
// 0–100 display scale: ~0 = edges smeared over 3+ px, 100 = pixel-crisp
const Q = (s) => s == null || s < 0 ? '–' : String(Math.round(Math.min(1, Math.max(0, (s - 0.18) / 0.42)) * 100));
const JPEG_Q = 0.95;
// pace: 'tap' = tap once per page, it fires by itself when sharp · 'turn' = hands-free, re-arms when a page turn is seen · 'manual' = shutter only
const PACES = [['tap', 'TAP', 'Tap for each page — it captures by itself the moment the page is sharp'], ['turn', 'AUTO', 'Hands-free — captures again after it sees the page turn'], ['manual', 'MANUAL', 'The shutter captures immediately (still sharpness-checked)']];
const auto = () => settings.pace !== 'manual';

/* ---------------- small UI kit ---------------- */
let toastTimer;
function toast(msg, ms = 2600) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}
function busy(text) { $('#busy').hidden = !text; $('#busy-text').textContent = text || ''; }
// On a computer, a sheet opened from a control at the top of the page (menu, title, cloud) appears next to that
// control; everything opened from the bottom buttons, and everything on a phone, stays a bottom sheet.
const finePointer = matchMedia('(hover: hover) and (pointer: fine)');
let lastClick = null; // { rect, at } of the control that was just clicked
document.addEventListener('click', (e) => {
  const inSheet = e.target.closest?.('.sheet-back');
  if (inSheet) { lastClick = inSheet._anchor ? { rect: inSheet._anchor, at: performance.now(), force: true } : null; return; } // a follow-up sheet stays where its parent was
  const c = e.target.closest?.('button, a, label, .bar-title');
  lastClick = c ? { rect: c.getBoundingClientRect(), at: performance.now() } : null;
}, true);
function sheet(build, anchorEl) {
  const back = el('div', { class: 'sheet-back' }), box = el('div', { class: 'sheet' });
  const close = () => back.remove();
  if (finePointer.matches) {
    const recent = lastClick && performance.now() - lastClick.at < 700 ? lastClick : null;
    const a = anchorEl ? anchorEl.getBoundingClientRect() : recent ? recent.rect : null, force = !!anchorEl || !!recent?.force;
    if (a && a.width && (force || a.bottom < innerHeight * 0.3)) {
      back._anchor = a; back.classList.add('anchored');
      const up = a.bottom > innerHeight * 0.55; // low on the page: open upward
      const top = Math.round(a.bottom + 6), cx = a.left + a.width / 2, right = cx > innerWidth / 2, mid = Math.abs(cx - innerWidth / 2) < innerWidth * 0.15;
      if (up) { box.style.bottom = Math.round(innerHeight - a.top + 6) + 'px'; box.style.maxHeight = Math.round(a.top - 18) + 'px'; }
      else { box.style.top = top + 'px'; box.style.maxHeight = `calc(100dvh - ${top + 12}px)`; }
      if (mid) box.style.left = Math.max(12, Math.round(cx - 180)) + 'px'; // a centred control (the book title): centre under it
      else if (right) box.style.right = Math.max(12, Math.round(innerWidth - a.right)) + 'px'; else box.style.left = Math.max(12, Math.round(a.left)) + 'px';
      box.style.transformOrigin = (up ? 'bottom ' : 'top ') + (mid ? 'center' : right ? 'right' : 'left');
    }
  }
  lastClick = null;
  back.addEventListener('click', (e) => { if (e.target === back) close(); });
  back.append(box); build(box, close); $('#sheet-root').append(back);
  return close;
}
function menu(title, items, anchorEl) {
  sheet((box, close) => {
    if (title) box.append(el('div', { class: 'sheet-title' }, title));
    for (const it of items) box.append(el('button', { class: 'sheet-item' + (it.danger ? ' danger' : '') + (it.active ? ' active' : ''), onclick: () => { close(); it.run(); } },
      el('span', {}, it.label), it.note ? el('small', {}, it.note) : null));
    box.append(el('button', { class: 'sheet-item cancel', onclick: close }, 'Cancel'));
  }, anchorEl);
}
function confirmSheet(title, text, okLabel, danger, fromCloud) {
  return new Promise((res) => sheet((box, close) => {
    box.append(el('div', { class: 'sheet-title' }, title), text ? el('p', { class: 'sheet-text' }, text) : null,
      el('button', { class: 'sheet-item' + (danger ? ' danger' : ' active'), onclick: () => { close(); res(true); } }, okLabel),
      el('button', { class: 'sheet-item cancel', onclick: () => { close(); res(false); } }, 'Cancel'));
  }, fromCloud ? $('#lib-cloud') : undefined)); // account messages open under the cloud button on a computer
}
function askText(title, value, okLabel) {
  return new Promise((res) => sheet((box, close) => {
    const input = el('input', { class: 'field', type: 'text', value, placeholder: 'Book title', enterkeyhint: 'done', autocomplete: 'off' });
    const done = (v) => { close(); res(v); };
    const form = el('form', { onsubmit: (e) => { e.preventDefault(); done(input.value.trim() || null); } },
      el('div', { class: 'sheet-title' }, title), input,
      el('div', { class: 'sheet-actions' }, el('button', { class: 'btn', type: 'button', onclick: () => done(null) }, 'Cancel'), el('button', { class: 'btn primary', type: 'submit' }, okLabel)));
    box.append(form); setTimeout(() => { input.focus(); input.select(); }, 50);
  }));
}
function seg(options, value, onChange) {
  const box = el('div', { class: 'seg' });
  for (const [val, label] of options) box.append(el('button', { type: 'button', 'aria-pressed': String(val === value), onclick: (e) => {
    box.querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', 'false')); e.currentTarget.setAttribute('aria-pressed', 'true'); onChange(val);
  } }, label));
  return box;
}
function show(name) {
  document.querySelectorAll('.view').forEach(v => { v.hidden = v.id !== 'v-' + name; });
  view = name;
}
let view = 'library';

/* ---------------- blobs / canvases ---------------- */
const urls = new Map();
async function blobUrl(key) {
  if (urls.has(key)) return urls.get(key);
  const b = await DB.blob(key); if (!b) return '';
  const u = URL.createObjectURL(b); urls.set(key, u); return u;
}
function dropUrl(key) { const u = urls.get(key); if (u) { URL.revokeObjectURL(u); urls.delete(key); } }
function freeUrls() { for (const u of urls.values()) URL.revokeObjectURL(u); urls.clear(); }
const mkCanvas = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };
const toBlob = (c, q) => new Promise((res, rej) => c.toBlob(b => b ? res(b) : rej(new Error('Could not encode image (out of memory?)')), 'image/jpeg', q));
function rgbaCanvas(buf, w, h) { const c = mkCanvas(w, h); c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(buf), w, h), 0, 0); return c; }
function thumbCanvas(c) { const k = Math.min(1, 420 / Math.max(c.width, c.height)), t = mkCanvas(Math.round(c.width * k), Math.round(c.height * k)); const x = t.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage(c, 0, 0, t.width, t.height); return t; }
/** Largest canvas this browser really gives us (older iOS stops at 16.7 MP). Probed once. */
let maxArea = 0;
function canvasLimit() {
  if (maxArea) return maxArea;
  maxArea = 16e6;
  try {
    const c = mkCanvas(6200, 8200), x = c.getContext('2d'); x.fillStyle = '#f00'; x.fillRect(6199, 8199, 1, 1);
    if (x.getImageData(6199, 8199, 1, 1).data[3] === 255) maxArea = 50e6;
    c.width = c.height = 0;
  } catch { /* keep the safe limit */ }
  return maxArea;
}
/** Decode a photo to raw pixels at its full size. Read in tiles, so a 48 MP photo never needs one giant canvas. */
async function decodePixels(blob) {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image(); img.src = url; await img.decode();
    const w = img.naturalWidth, h = img.naturalHeight;
    if (w * h > 64e6) throw new Error('photo is larger than 64 MP');
    const data = new Uint8ClampedArray(w * h * 4), T = 2048, c = mkCanvas(Math.min(T, w), Math.min(T, h)), x = c.getContext('2d', { willReadFrequently: true });
    x.fillStyle = '#fff';
    for (let ty = 0; ty < h; ty += T) for (let tx = 0; tx < w; tx += T) {
      const tw = Math.min(T, w - tx), th = Math.min(T, h - ty);
      x.fillRect(0, 0, tw, th); x.drawImage(img, tx, ty, tw, th, 0, 0, tw, th);
      const d = x.getImageData(0, 0, tw, th).data;
      for (let r = 0; r < th; r++) data.set(d.subarray(r * tw * 4, (r + 1) * tw * 4), ((ty + r) * w + tx) * 4);
    }
    c.width = c.height = 0;
    return { buf: data.buffer, w, h };
  } finally { URL.revokeObjectURL(url); }
}

/* ---------------- worker ---------------- */
const worker = new Worker('js/worker.js');
const jobs = new Map();
worker.onmessage = (e) => {
  const m = e.data, j = jobs.get(m.id); if (!j) return;
  if (m.type === 'verdict') { j.onVerdict?.(m); if (!m.ok && !j.soft) { jobs.delete(m.id); j.res({ rejected: true, score: m.score, need: m.need }); } }
  else if (m.type === 'result') { jobs.delete(m.id); j.res(m); }
  else { jobs.delete(m.id); j.rej(new Error(m.message || 'Processing failed')); }
};
worker.onerror = (e) => { for (const j of jobs.values()) j.rej(new Error(e.message || 'Worker failed')); jobs.clear(); };
function runJob(buf, sw, sh, opts, onVerdict) {
  return new Promise((res, rej) => {
    const id = uid(); jobs.set(id, { res, rej, onVerdict, soft: !!opts.gate?.soft });
    opts.maxArea = canvasLimit();
    worker.postMessage({ id, buf, sw, sh, opts }, [buf]);
  });
}

/* =====================================================================
   LIBRARY
   ===================================================================== */
let cur = { book: null, pages: [], idx: 0 };
const fmtDate = (t) => new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

async function openLibrary() {
  freeUrls();
  autoSync();
  const books = (await DB.all('books')).sort((a, b) => b.updated - a.updated), list = $('#lib-list');
  list.replaceChildren(); $('#lib-empty').hidden = books.length > 0;
  for (const b of books) {
    const img = el('img', { alt: '', loading: 'lazy' });
    if (b.pageIds[0]) blobUrl('thumb:' + b.pageIds[0]).then(u => { if (u) img.src = u; });
    const more = el('button', { class: 'icon-btn bc-more', 'aria-label': 'Options for ' + b.title, html: I.more, onclick: async () => {
      cur = { book: b, pages: await DB.pagesOf(b), idx: 0 }; // the book's actions work on `cur`, without opening the book
      menu(b.title, bookActions(), more);
    } });
    list.append(el('div', { class: 'book-row' }, el('button', { class: 'book-card', onclick: () => openBook(b.id) }, el('div', { class: 'cover' }, img),
      el('div', { class: 'bc-meta' }, el('div', { class: 'bc-title' }, b.title), el('div', { class: 'bc-sub' }, `${b.pageIds.length} page${b.pageIds.length === 1 ? '' : 's'} · ${fmtDate(b.updated)}`))), more));
  }
  navigator.storage?.estimate?.().then(e => { if (e?.usage) $('#lib-storage').textContent = (e.usage / 1048576 < 1000 ? (e.usage / 1048576).toFixed(0) + ' MB' : (e.usage / 1073741824).toFixed(1) + ' GB') + ' stored'; }).catch(() => {});
  show('library');
}
$('#lib-new').onclick = async () => {
  const title = await askText('New book', '', 'Create'); if (!title) return;
  const book = { id: uid(), title, created: Date.now(), updated: Date.now(), pageIds: [] };
  await DB.put('books', book);
  navigator.storage?.persist?.().catch(() => {});
  await openBook(book.id); settings.scanMode === 'photo' ? openShoot(null, false) : openScanner();
};

/* =====================================================================
   BOOK
   ===================================================================== */
async function openBook(id) {
  const book = await DB.get('books', id); if (!book) return openLibrary();
  cur = { book, pages: await DB.pagesOf(book), idx: 0 };
  renderBook(); show('book');
}
function renderBook() {
  $('#book-title').textContent = cur.book.title;
  const grid = $('#book-grid'); grid.replaceChildren();
  $('#book-empty').hidden = cur.pages.length > 0; $('#book-export').disabled = !cur.pages.length;
  cur.pages.forEach((p, i) => {
    const img = el('img', { alt: 'Page ' + (i + 1), loading: 'lazy' });
    blobUrl('thumb:' + p.id).then(u => { if (u) img.src = u; });
    grid.append(el('button', { class: 'page-cell', style: `aspect-ratio:${p.w}/${p.h}`, onclick: () => openPage(i) }, img,
      el('span', { class: 'pc-num' }, String(i + 1)), !p.detected ? el('span', { class: 'pc-flag' }, 'crop') : null));
  });
}
$('#book-back').onclick = openLibrary;
$('#book-scan').onclick = () => startScan();
$('#book-export').onclick = exportPdf;
$('#book-title').onclick = renameBook;
async function renameBook() {
  const t = await askText('Rename book', cur.book.title, 'Save'); if (!t) return;
  cur.book.title = t; await DB.save(cur.book, [], {}); refreshBookView();
}
const refreshBookView = () => (view === 'book' ? renderBook() : view === 'library' ? openLibrary() : null);
/** Actions on the whole book in `cur`. Used by the ⋯ in the book and by the ⋯ on each book of the main screen. */
const bookActions = () => [
  { label: 'Rename', run: renameBook },
  { label: 'Add photos', note: 'From the library, or the iPhone camera at full sensor resolution', run: () => pickFiles() },
  cur.pages.length ? { label: 'Export PDF', run: exportPdf } : null,
  cur.pages.length ? { label: 'Share page images', run: exportImages } : null,
  Drive.connected && Drive.isLocalOnly(cur.book.id) ? { label: 'Back up to Google Drive', note: 'This book is on this device only', run: () => { Drive.include(cur.book.id); runSync(true); } } : null,
  { label: 'Delete book', danger: true, run: async () => {
    const synced = Drive.connected && !Drive.isLocalOnly(cur.book.id);
    if (await confirmSheet('Delete this book?', `“${cur.book.title}” and its ${cur.pages.length} pages will be removed from this device${synced ? ', and moved to the trash in Google Drive' : ''}.`, 'Delete book', true)) { await DB.deleteBook(cur.book); Drive.forget(cur.book.id); openLibrary(); }
  } },
].filter(Boolean);
$('#book-menu').onclick = () => menu(cur.book.title, bookActions());

/* =====================================================================
   GOOGLE DRIVE (optional) — the app is fully usable without it
   ===================================================================== */
const cloudBtn = $('#lib-cloud');
function paintCloud() {
  if (!Drive.configured) return;
  cloudBtn.hidden = false; cloudBtn.innerHTML = I.cloud;
  const s = Drive.status.state;
  cloudBtn.dataset.state = !Drive.connected ? 'off' : s === 'syncing' ? 'syncing' : s === 'error' ? 'error' : (s === 'auth' || !Drive.ready) ? 'auth' : 'ok';
}
Drive.onStatus(() => { paintCloud(); const t = $('#cloud-status'); if (t) t.textContent = cloudLine(); });
function cloudLine() {
  const s = Drive.status;
  if (s.state === 'syncing') return s.text;
  if (s.state === 'error') return 'Sync failed: ' + s.text;
  if (!Drive.ready) return 'Sign-in expired — tap Sync now to continue';
  return Drive.lastSync ? 'Last synced ' + new Date(Drive.lastSync).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : 'Not synced yet';
}
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
/** Run a sync. `ask` = this is a connect, so books that were never in Drive need the user's yes first. */
async function runSync(loud, ask) {
  try {
    const r = await Drive.sync({
      skipId: view !== 'library' && cur.book ? cur.book.id : undefined,
      confirmBackup: ask ? (books) => confirmSheet(`Back up ${plural(books.length, 'book')} to Google Drive?`,
        `${books.map(b => '“' + b.title + '”').slice(0, 6).join(', ')}${books.length > 6 ? ' and more' : ''} — ${books.length === 1 ? 'this book is' : 'these books are'} only on this device. Backing up uploads the scanned pages to a “book2scan” folder in your Drive. If you cancel, ${books.length === 1 ? 'it stays' : 'they stay'} on this device only.`, 'Back up', false, true) : undefined,
    });
    if (r.down || r.removed) { if (view === 'library') openLibraryQuiet(); }
    if (loud) toast(r.up || r.down || r.removed ? ['Synced', r.up ? plural(r.up, 'book') + ' backed up' : '', r.down ? plural(r.down, 'book') + ' downloaded' : '', r.removed ? plural(r.removed, 'book') + ' removed' : ''].filter(Boolean).join(' · ') : 'Everything is in sync', 3500);
  } catch (e) { if (loud) toast(e.auth ? 'Google sign-in expired — open the cloud menu and tap Sync now' : 'Sync failed: ' + e.message, 5000); else console.warn('sync:', e.message); }
  paintCloud();
}
let lastAuto = 0;
/** Background sync: only when it can run without asking Google for anything. */
function autoSync() { if (Drive.ready && Date.now() - lastAuto > 20000) { lastAuto = Date.now(); runSync(false); } }
async function openLibraryQuiet() { lastAuto = Date.now(); await openLibrary(); }
document.addEventListener('visibilitychange', () => { if (!document.hidden && view === 'library') autoSync(); });
cloudBtn.onclick = () => {
  Drive.prepare(); // so the sign-in window can open straight from the next tap
  sheet((box, close) => {
    box.classList.add('drive-panel');
    box.append(el('div', { class: 'drive-head' }, el('div', { class: 'sheet-title' }, 'Google Drive'),
      el('button', { class: 'icon-btn drive-x', 'aria-label': 'Close', html: I.close, onclick: close })));
    if (!Drive.connected) {
      box.append(el('p', { class: 'drive-lead' }, 'Back up your books and open them on your other devices.'),
        el('p', { class: 'sheet-text' }, 'Optional. Books go to a “book2scan” folder in your Drive. The app can only see the files it creates there. Without it, everything stays on this device.'),
        el('button', { class: 'btn primary wide', onclick: async () => {
          try { await Drive.connect(); close(); paintCloud(); toast('Connected as ' + Drive.user.email); runSync(true, true); }
          catch (e) { toast(e.message, 5000); }
        } }, 'Connect to Google Drive'));
    } else {
      box.append(el('p', { class: 'drive-lead' }, Drive.user.email), el('p', { class: 'sheet-text', id: 'cloud-status' }, cloudLine()),
        el('button', { class: 'btn primary wide', onclick: async () => {
          try { if (!Drive.ready) await Drive.renew(); } catch (e) { return toast(e.message, 5000); }
          paintCloud(); runSync(true, true);
        } }, 'Sync now'),
        el('label', { class: 'sheet-item sheet-check' }, el('span', {}, 'Also back up original photos'), el('small', {}, 'Needed to re-crop or change the look on another device. Much larger uploads.'),
          el('input', { type: 'checkbox', checked: Drive.originals, onchange: (e) => { Drive.originals = e.target.checked; } })),
        el('button', { class: 'sheet-item danger', onclick: async () => {
          close();
          if (await confirmSheet('Disconnect Google Drive?', 'Your books stay on this device and in your Drive. Syncing stops until you connect again.', 'Disconnect', true, true)) { Drive.disconnect(); paintCloud(); toast('Disconnected'); }
        } }, 'Disconnect'));
    }
  }, cloudBtn);
};
paintCloud();
// Fetch Google's sign-in script shortly after start, so Connect and Sync now work on the first tap.
if (Drive.configured) setTimeout(() => Drive.prepare(), 1500);

function offerFiles(title, files) {
  const total = files.reduce((s, f) => s + f.size, 0);
  sheet((box, close) => {
    box.append(el('div', { class: 'sheet-title' }, title), el('p', { class: 'sheet-text' }, `${(total / 1048576).toFixed(1)} MB · ready`));
    if (navigator.canShare?.({ files })) box.append(el('button', { class: 'sheet-item active', onclick: async () => { try { await navigator.share({ files }); close(); } catch (e) { if (e.name !== 'AbortError') toast('Sharing failed: ' + e.message); } } }, 'Share / Save to Files'));
    if (files.length === 1) box.append(el('button', { class: 'sheet-item', onclick: () => { const u = URL.createObjectURL(files[0]); const a = el('a', { href: u, download: files[0].name }); document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 60000); close(); } }, 'Download'));
    box.append(el('button', { class: 'sheet-item cancel', onclick: close }, 'Close'));
  });
}
const safeName = (s) => s.replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 80) || 'book';
async function exportPdf() {
  if (!cur.pages.length) return;
  busy('Building PDF…');
  try {
    const items = [];
    for (const p of cur.pages) items.push({ blob: await DB.blob('img:' + p.id), w: p.w, h: p.h });
    const pdf = buildPdf(cur.book.title, items);
    offerFiles('PDF · ' + cur.pages.length + ' pages', [new File([pdf], safeName(cur.book.title) + '.pdf', { type: 'application/pdf' })]);
  } catch (e) { toast('Export failed: ' + e.message); } finally { busy(false); }
}
async function exportImages() {
  busy('Preparing images…');
  try {
    const files = [], name = safeName(cur.book.title);
    for (let i = 0; i < cur.pages.length; i++) files.push(new File([await DB.blob('img:' + cur.pages[i].id)], `${name} ${String(i + 1).padStart(3, '0')}.jpg`, { type: 'image/jpeg' }));
    offerFiles(files.length + ' page images', files);
  } catch (e) { toast('Export failed: ' + e.message); } finally { busy(false); }
}

/* =====================================================================
   PAGE VIEW
   ===================================================================== */
let zoomMode = 'fit', mapOn = false;
async function openPage(idx) {
  cur.idx = Math.max(0, Math.min(cur.pages.length - 1, idx));
  const p = cur.pages[cur.idx]; if (!p) return openBook(cur.book.id);
  show('page');
  $('#page-title').textContent = `Page ${cur.idx + 1} of ${cur.pages.length}`;
  $('#page-img').src = await blobUrl('img:' + p.id);
  const s = p.sharp || {}, worst = s.low >= 0 && s.score >= 0 && s.low < s.score * 0.7;
  $('#page-info').replaceChildren(...[
    el('span', {}, `${p.w} × ${p.h} px`), el('span', {}, `${(p.w * p.h / 1e6).toFixed(1)} MP`),
    el('span', { class: s.score < 0 ? '' : s.score >= GATE.standard.abs ? 'good' : 'bad' }, 'Sharpness ' + Q(s.score)),
    worst ? el('span', { class: 'warn' }, 'softest area ' + Q(s.low)) : null,
    p.fix ? el('span', {}, p.fix) : null,
    !p.detected ? el('span', { class: 'warn' }, 'edges not found — adjust crop') : null].filter(Boolean));
  zoomMode = 'fit'; mapOn = false; layoutPage();
}
function layoutPage() {
  const p = cur.pages[cur.idx]; if (!p || view !== 'page') return;
  const st = $('#page-stage'), img = $('#page-img'), dpr = window.devicePixelRatio || 1;
  const fit = Math.min(st.clientWidth / p.w, st.clientHeight / p.h);
  const k = zoomMode === 'fit' ? fit : zoomMode === '1' ? 1 / dpr : 2 / dpr;
  img.style.width = Math.round(p.w * k) + 'px'; img.style.height = Math.round(p.h * k) + 'px';
  $('#page-zoom').textContent = zoomMode === 'fit' ? 'Fit' : zoomMode === '1' ? '100%' : '200%';
  const map = $('#page-map'); map.hidden = !mapOn;
  if (mapOn) drawMap(map, p);
}
function drawMap(c, p) {
  const s = p.sharp; if (!s?.vals) return;
  let { cols, rows, vals } = s; const rot = p.rotation || 0;
  const at = (i, j) => { // cell of the rotated page -> stored grid
    if (rot === 90) return vals[(rows - 1 - i) * cols + j];
    if (rot === 180) return vals[(rows - 1 - j) * cols + (cols - 1 - i)];
    if (rot === 270) return vals[i * cols + (cols - 1 - j)];
    return vals[j * cols + i];
  };
  const C = rot % 180 ? rows : cols, R = rot % 180 ? cols : rows;
  c.width = C * 80; c.height = R * 80; const x = c.getContext('2d');
  const best = Math.max(...vals), need = Math.max(GATE.standard.abs, best * 0.8);
  x.font = '600 13px system-ui'; x.textAlign = 'center'; x.textBaseline = 'middle';
  for (let j = 0; j < R; j++) for (let i = 0; i < C; i++) {
    const v = at(i, j); if (v == null || v < 0) continue;
    x.fillStyle = v >= need ? 'rgba(61,220,132,.30)' : v >= need * 0.75 ? 'rgba(245,184,61,.40)' : 'rgba(255,93,93,.50)';
    x.fillRect(i * 80 + 1, j * 80 + 1, 78, 78);
    x.fillStyle = 'rgba(0,0,0,.6)'; x.fillText(Q(v), i * 80 + 62, j * 80 + 68);
  }
}
$('#page-zoom').onclick = () => { zoomMode = zoomMode === 'fit' ? '1' : zoomMode === '1' ? '2' : 'fit'; layoutPage(); };
$('#page-img').ondblclick = () => { zoomMode = zoomMode === 'fit' ? '1' : 'fit'; layoutPage(); };
$('#page-back').onclick = () => { renderBook(); show('book'); };
const tool = (icon, label, run) => el('button', { class: 'tool', onclick: run }, el('span', { html: icon }), el('span', {}, label));
$('#page-tools').append(
  tool(I.camera, 'Rescan', () => startScan(cur.pages[cur.idx].id)),
  tool(I.crop, 'Crop', () => openCrop()),
  tool(I.filter, 'Look', () => { const p = cur.pages[cur.idx]; menu('Page look', [...FILTERS.map(([v, l, n]) => ({ label: l, note: n, active: p.filter === v, run: () => reprocess(p, { filter: v }) })),
    { label: p.flat === false ? 'Straighten text: off' : 'Straighten text: on', note: 'Deskew, flatten curved lines, even out margins. Tap to switch.', run: () => reprocess(p, { flat: p.flat === false }) }]); }),
  tool(I.rotate, 'Rotate', () => { const p = cur.pages[cur.idx]; reprocess(p, { rotation: ((p.rotation || 0) + 90) % 360 }); }),
  tool(I.map, 'Sharpness', () => { mapOn = !mapOn; layoutPage(); }),
  tool(I.more, 'More', () => {
    const i = cur.idx, n = cur.pages.length;
    menu(`Page ${i + 1}`, [
      i > 0 && { label: 'Move earlier', run: () => movePage(i, i - 1) },
      i < n - 1 && { label: 'Move later', run: () => movePage(i, i + 1) },
      { label: 'Share this page', run: async () => offerFiles('Page ' + (i + 1), [new File([await DB.blob('img:' + cur.pages[i].id)], `${safeName(cur.book.title)} ${String(i + 1).padStart(3, '0')}.jpg`, { type: 'image/jpeg' })]) },
      { label: 'Delete page', danger: true, run: async () => {
        if (!await confirmSheet('Delete this page?', '', 'Delete page', true)) return;
        const [gone] = cur.pages.splice(i, 1); cur.book.pageIds = cur.pages.map(p => p.id);
        await DB.removePages(cur.book, [gone], cur.pages); dropUrl('img:' + gone.id);
        cur.pages.length ? openPage(Math.min(i, cur.pages.length - 1)) : (renderBook(), show('book'));
      } },
    ].filter(Boolean));
  }));
async function movePage(a, b) {
  const [p] = cur.pages.splice(a, 1); cur.pages.splice(b, 0, p);
  cur.book.pageIds = cur.pages.map(x => x.id); await DB.save(cur.book, [], {}); openPage(b);
}

/** Re-run straighten/clean from the stored original with a new crop, look or rotation. */
async function reprocess(p, change) {
  busy('Processing…');
  try {
    const orig = await DB.blob('orig:' + p.origId); if (!orig) throw new Error('Original photo is missing');
    const src = await decodePixels(orig), next = { ...p, ...change };
    const res = await runJob(src.buf, src.w, src.h, { quads: [next.quad], filter: next.filter, rotation: next.rotation || 0, flatten: next.flat !== false });
    const r = res.pages[0], out = rgbaCanvas(r.buf, r.w, r.h);
    const blobs = { ['img:' + p.id]: await toBlob(out, JPEG_Q), ['thumb:' + p.id]: await toBlob(thumbCanvas(out), 0.8) };
    out.width = out.height = 0;
    Object.assign(p, change, { w: r.w, h: r.h, sharp: r.sharp, fix: r.fix || '' }); if (change.quad) p.detected = true;
    await DB.save(cur.book, [p], blobs);
    dropUrl('img:' + p.id); dropUrl('thumb:' + p.id);
    await openPage(cur.idx);
  } catch (e) { toast('Could not process: ' + e.message, 4000); }
  finally { busy(false); }
}

/* =====================================================================
   SCANNER
   ===================================================================== */
const video = $('#video'), cam = new Camera(video);
const aCan = mkCanvas(8, 8), actx = aCan.getContext('2d', { willReadFrequently: true });
const pCan = mkCanvas(8, 8), pctx = pCan.getContext('2d', { willReadFrequently: true });
const full = [mkCanvas(8, 8), mkCanvas(8, 8)], fctx = full.map(c => c.getContext('2d', { willReadFrequently: true }));
const tileBuf = new Uint8Array(128 * 128);
const UV = [[.5, .5], [.3, .3], [.7, .7], [.3, .7], [.7, .3]];
const CENTER = [{ x: .2, y: .2 }, { x: .8, y: .2 }, { x: .8, y: .8 }, { x: .2, y: .8 }];
const S = { running: false, replaceId: null, quad: null, shown: null, hint: '', stableSince: 0, armed: true, busy: false, bursting: false,
  ref: 0, ema: -1, lastTick: 0, lastCapAt: 0, moveTicks: 0, lostTicks: 0, lowSince: 0, prev: null, vw: 0, vh: 0, pillUntil: 0 };
let wake = null, audio = null;

const nextFrame = () => new Promise((r) => {
  let done = false; const fin = () => { if (!done) { done = true; r(); } };
  if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(fin); else requestAnimationFrame(fin);
  setTimeout(fin, 250);
});
const median = (a) => { if (!a.length) return -1; a.sort((x, y) => x - y); return a[a.length >> 1]; };
const need = () => { const g = GATE[settings.strict]; return g.abs ? Math.max(g.abs, g.rel * S.ref) : 0; };

async function openScanner(replaceId = null) {
  S.replaceId = replaceId;
  show('scan');
  try { audio = audio || new (window.AudioContext || window.webkitAudioContext)(); audio.resume?.(); } catch { /* no sound */ }
  $('#scan-title').textContent = cur.book.title;
  const modeBox = $('#scan-mode'); modeBox.hidden = !!replaceId;
  modeBox.replaceChildren(seg([['single', 'Single page'], ['spread', 'Two-page spread']], settings.mode, (v) => { settings.mode = v; saveSettings(); }));
  showPace();
  updateScanHead();
  await startCamera();
}
function updateScanHead() {
  const n = cur.pages.length;
  $('#scan-sub').textContent = S.replaceId ? `Rescanning page ${cur.pages.findIndex(p => p.id === S.replaceId) + 1}` : `${n} page${n === 1 ? '' : 's'}`;
  $('#scan-count').textContent = String(n);
  const last = cur.pages[n - 1], img = $('#scan-last-img');
  if (last) blobUrl('thumb:' + last.id).then(u => { img.src = u; img.hidden = false; }); else img.hidden = true;
}
async function startCamera() {
  const err = $('#scan-error'); err.hidden = true; setPill('Starting camera…', '');
  try {
    await cam.start(settings.deviceId);
    Object.assign(S, { running: true, quad: null, shown: null, armed: true, busy: false, bursting: false, ref: 0, ema: -1, prev: null, vw: 0, vh: 0, stableSince: performance.now(), lowSince: 0 });
    $('#scan-torch').hidden = !cam.caps().torch; showPace();
    try { wake = await navigator.wakeLock?.request('screen'); } catch { /* optional */ }
    loop();
  } catch (e) {
    S.running = false; setPill('Camera unavailable', 'bad');
    err.replaceChildren(el('p', {}, e.message || String(e)), el('button', { class: 'btn primary', onclick: () => pickFiles() }, 'Take or choose photos instead'));
    err.hidden = false;
  }
}
function stopCamera() { S.running = false; cam.stop(); wake?.release?.().catch(() => {}); wake = null; }
async function closeScanner() {
  stopCamera(); full.forEach(c => { c.width = c.height = 8; });
  const id = S.replaceId; S.replaceId = null;
  if (id && cur.pages.some(p => p.id === id)) return openPage(cur.pages.findIndex(p => p.id === id));
  renderBook(); show('book');
}
$('#scan-close').onclick = closeScanner;
$('#scan-last').onclick = closeScanner;
function showPace() {
  const b = $('#scan-auto'), p = PACES.find(x => x[0] === settings.pace) || PACES[0];
  b.textContent = p[1]; b.setAttribute('aria-pressed', String(auto()));
  $('#scan-shutter').classList.toggle('next', settings.pace === 'tap' && !S.armed);
}
$('#scan-auto').onclick = () => {
  settings.pace = PACES[(PACES.findIndex(x => x[0] === settings.pace) + 1) % PACES.length][0]; saveSettings();
  S.armed = true; S.pillUntil = 0; showPace(); toast(PACES.find(x => x[0] === settings.pace)[2], 3200);
};
$('#scan-shutter').onclick = () => {
  // Tap pace: one tap says "the next page is ready" — the capture itself still waits for a sharp, steady frame.
  if (settings.pace === 'tap' && !S.armed) { S.armed = true; S.pillUntil = 0; S.stableSince = performance.now() - 200; showPace(); return; }
  capture(true);
};
$('#scan-torch').onclick = async (e) => {
  const on = e.currentTarget.getAttribute('aria-pressed') !== 'true';
  try { await cam.set('torch', on); e.currentTarget.setAttribute('aria-pressed', String(on)); } catch { toast('Torch is not available on this camera'); }
};
document.addEventListener('visibilitychange', () => {
  if (view !== 'scan') return;
  if (document.hidden) stopCamera(); else if (!S.running) startCamera();
});

function layoutFrame(stageSel = '#scan-stage', frameSel = '#scan-frame', w = S.vw, h = S.vh) {
  const st = $(stageSel), f = $(frameSel); if (!w || !h) return;
  const fw = Math.min(st.clientWidth, st.clientHeight * w / h);
  f.style.width = fw + 'px'; f.style.height = fw * h / w + 'px';
}
addEventListener('resize', () => { if (view === 'scan') layoutFrame(); if (view === 'crop') layoutCrop(); if (view === 'page') layoutPage(); });

function setPill(text, cls, hold = 0) {
  const now = performance.now();
  if (!hold && now < S.pillUntil) return;
  if (hold) S.pillUntil = now + hold;
  const p = $('#scan-pill'); if (p.textContent !== text) p.textContent = text; p.className = 'pill ' + cls;
}

function loop() {
  if (!S.running) return;
  nextFrame().then(() => {
    const now = performance.now();
    if (S.running && !S.bursting && now - S.lastTick >= 110) { S.lastTick = now; try { tick(now); } catch (e) { console.error(e); } }
    loop();
  });
}

function patchCenters(vw, vh) {
  const m = V.quadMap((S.quad || CENTER).map(p => ({ x: p.x * vw, y: p.y * vh })));
  return UV.map(([u, v]) => m(u, v));
}
const clampI = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(v)));
/** Sharpness of the live video, measured on 1:1 sensor pixels (never on the scaled preview). */
function scoreLive(vw, vh) {
  const P = Math.min(vw, vh, vw * vh < 2e6 ? 96 : 128), cs = patchCenters(vw, vh);
  if (pCan.width !== P * 5 || pCan.height !== P) { pCan.width = P * 5; pCan.height = P; }
  cs.forEach((c, i) => pctx.drawImage(video, clampI(c[0] - P / 2, 0, vw - P), clampI(c[1] - P / 2, 0, vh - P), P, P, i * P, 0, P, P));
  const d = pctx.getImageData(0, 0, P * 5, P).data, vals = [];
  for (let i = 0; i < 5; i++) { V.tileGray(d, P * 5, P, i * P + P / 2, P / 2, P, tileBuf); const a = V.acutance(tileBuf, P, P); if (a >= 0) vals.push(a); }
  return median(vals);
}
function scoreCanvas(ctx, vw, vh) {
  const P = Math.min(vw, vh, vw * vh < 2e6 ? 96 : 128), vals = [];
  for (const c of patchCenters(vw, vh)) {
    const d = ctx.getImageData(clampI(c[0] - P / 2, 0, vw - P), clampI(c[1] - P / 2, 0, vh - P), P, P).data;
    V.tileGray(d, P, P, P / 2, P / 2, P, tileBuf); const a = V.acutance(tileBuf, P, P); if (a >= 0) vals.push(a);
  }
  return median(vals);
}

function tick(now) {
  const vw = video.videoWidth, vh = video.videoHeight; if (!vw || !vh) return;
  if (vw !== S.vw || vh !== S.vh) { S.vw = vw; S.vh = vh; layoutFrame(); S.ref = 0; S.ema = -1; S.prev = null; S.quad = null; }
  const k = 256 / Math.max(vw, vh), aw = Math.max(8, Math.round(vw * k)), ah = Math.max(8, Math.round(vh * k));
  if (aCan.width !== aw || aCan.height !== ah) { aCan.width = aw; aCan.height = ah; S.prev = null; }
  actx.drawImage(video, 0, 0, aw, ah);
  const d = actx.getImageData(0, 0, aw, ah).data, n = aw * ah, white = new Uint8Array(n), luma = new Uint8Array(n);
  for (let i = 0, j = 0; i < n; i++, j += 4) { const r = d[j], g = d[j + 1], b = d[j + 2]; white[i] = r < g ? (r < b ? r : b) : (g < b ? g : b); luma[i] = (r * 77 + g * 150 + b * 29) >> 8; }
  let motion = 0;
  if (S.prev && S.prev.length === n) { let s = 0, c = 0; for (let i = 0; i < n; i += 3) { s += Math.abs(luma[i] - S.prev[i]); c++; } motion = s / c; }
  S.prev = luma;

  // --- page outline ---
  const det = V.detectQuad(white, aw, ah, S.replaceId ? 'single' : settings.mode), quad = det.quad && det.quad.map(p => ({ x: p.x / aw, y: p.y / ah }));
  S.hint = det.hint;
  if (quad) {
    let delta = 1;
    if (S.quad) { delta = 0; for (let i = 0; i < 4; i++) delta = Math.max(delta, Math.hypot(quad[i].x - S.quad[i].x, quad[i].y - S.quad[i].y)); }
    if (delta > 0.012) S.stableSince = now;
    S.shown = S.shown && delta < 0.1 ? S.shown.map((p, i) => ({ x: p.x + (quad[i].x - p.x) * 0.5, y: p.y + (quad[i].y - p.y) * 0.5 })) : quad;
    S.quad = quad; S.lostTicks = 0;
  } else { S.lostTicks++; if (S.lostTicks > 2) { S.quad = null; S.shown = null; } S.stableSince = now; }
  if (motion > 3) S.stableSince = now;
  S.moveTicks = motion > 6 ? S.moveTicks + 1 : 0;
  if (settings.pace === 'turn' && !S.armed && now - S.lastCapAt > 1200 && (S.moveTicks >= 2 || S.lostTicks >= 10)) S.armed = true; // page was turned

  // --- true sharpness ---
  const live = scoreLive(vw, vh);
  if (live >= 0) { S.ema = S.ema < 0 ? live : S.ema * 0.5 + live * 0.5; S.ref = Math.max(S.ref * 0.9997, S.ema); } else S.ema = -1;
  const nd = need(), sharpOk = !nd || S.ema >= nd, steady = now - S.stableSince;
  if (S.quad && steady > 300 && !sharpOk && S.ema >= 0) { S.lowSince = S.lowSince || now; } else S.lowSince = 0;

  // --- UI ---
  const top = Math.max(S.ref, nd, 0.3) * 1.12;
  $('#meter-fill').style.transform = `scaleX(${S.ema < 0 ? 0 : Math.min(1, S.ema / top)})`;
  $('#meter-fill').className = 'meter-fill ' + (sharpOk && S.ema >= 0 ? 'ok' : '');
  $('#meter-need').style.left = (nd ? Math.min(100, nd / top * 100) : 0) + '%'; $('#meter-need').hidden = !nd;
  const poly = $('#ov-quad'), gut = $('#ov-gutter');
  if (S.shown) {
    poly.setAttribute('points', S.shown.map(p => p.x.toFixed(4) + ',' + p.y.toFixed(4)).join(' '));
    poly.setAttribute('class', sharpOk && steady > 300 ? 'ready' : 'found');
    if (settings.mode === 'spread' && !S.replaceId) { const q = S.shown; gut.setAttribute('x1', (q[0].x + q[1].x) / 2); gut.setAttribute('y1', (q[0].y + q[1].y) / 2); gut.setAttribute('x2', (q[3].x + q[2].x) / 2); gut.setAttribute('y2', (q[3].y + q[2].y) / 2); gut.style.display = ''; }
    else gut.style.display = 'none';
  } else { poly.setAttribute('points', ''); gut.style.display = 'none'; }

  if (S.busy) setPill('Processing…', 'ok');
  else if (!S.quad) setPill(det.hint === 'small' ? 'Move closer to the page' : auto() ? (settings.mode === 'spread' && !S.replaceId ? 'Centre the open book in the frame' : 'Centre one page in the frame') : 'No page found — shutter saves the full frame', '');
  else if (auto() && !S.armed) setPill(settings.pace === 'tap' ? 'Saved ✓  turn the page, then tap' : 'Turn the page', 'ok');
  else if (steady < 300) setPill('Hold steady', 'warn');
  else if (!sharpOk) setPill(S.lowSince && now - S.lowSince > 5000 ? `Still soft (${Q(S.ema)} / ${Q(nd)}) — add light, or move back a little` : `Focusing… ${Q(S.ema)} / ${Q(nd)}`, 'warn');
  else setPill(auto() ? 'Sharp — capturing' : `Sharp ${Q(S.ema)} — ready`, 'ok');

  // --- auto capture ---
  if (auto() && S.armed && !S.busy && S.quad && (S.ema >= 0 ? steady > 450 && sharpOk : steady > 1500)) capture(false);
}

function shutterFx() {
  const f = $('#flash'); f.classList.remove('go'); void f.offsetWidth; f.classList.add('go');
  if (settings.sound && audio) try {
    const o = audio.createOscillator(), g = audio.createGain(), t = audio.currentTime;
    o.frequency.value = 1150; g.gain.setValueAtTime(0.12, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.07);
    o.connect(g).connect(audio.destination); o.start(t); o.stop(t + 0.08);
  } catch { /* silent */ }
}

async function capture(manual) {
  if (S.busy || !S.running) return;
  S.busy = true; S.bursting = true;
  const vw = video.videoWidth, vh = video.videoHeight, nd = need(), hintQuad = S.quad, replaceId = S.replaceId;
  const rejected = (score, n) => {
    setPill(`Not sharp enough (${Q(score)} / ${Q(n)}) — ${manual ? 'hold steady and try again' : 'retrying'}`, 'bad', manual ? 2200 : 900);
    S.stableSince = performance.now();
  };
  try {
    // Burst: grab several full-resolution frames, keep only the sharpest one.
    let best = -2, bi = -1, c = 0;
    for (let i = 0; i < 4; i++) {
      if (i) await nextFrame();
      if (full[c].width !== vw || full[c].height !== vh) { full[c].width = vw; full[c].height = vh; }
      fctx[c].drawImage(video, 0, 0, vw, vh);
      const sc = scoreCanvas(fctx[c], vw, vh);
      if (bi < 0 || sc > best) { best = sc; bi = c; c ^= 1; }
    }
    S.bursting = false;
    if (nd && best >= 0 && best < nd * 0.9) return rejected(best, nd);

    const img = fctx[bi].getImageData(0, 0, vw, vh);
    const res = await runJob(img.data.buffer, vw, vh, { mode: replaceId ? 'single' : settings.mode, rtl: settings.rtl, filter: settings.filter, flatten: settings.flatten, hintQuad, gate: { need: nd } }, (v) => {
      if (!v.ok) return;
      shutterFx(); S.armed = false; S.lastCapAt = performance.now(); showPace();
      setPill(settings.pace === 'tap' ? 'Saved ✓  turn the page, then tap' : 'Captured ✓  turn the page', 'ok', 1200);
    });
    if (res.rejected) return rejected(res.score, res.need); // the full-frame check found soft areas
    await saveResult(res, full[bi], replaceId);
    if (!res.detected) toast('Page edges not found — saved the whole frame. Adjust the crop from the page view.', 4000);
    if (replaceId) { toast('Page replaced'); return closeScanner(); }
    updateScanHead();
  } catch (e) { console.error(e); toast('Capture failed: ' + (e.message || e), 4000); }
  finally { S.busy = false; S.bursting = false; }
}

/** Encode and store the pages returned by the worker. `orig` is the untouched source frame. */
async function saveResult(res, orig, replaceId) {
  const origId = uid(), blobs = { ['orig:' + origId]: orig instanceof Blob ? orig : await toBlob(orig, JPEG_Q) }, metas = [];
  for (const p of res.pages) {
    const id = uid(), c = rgbaCanvas(p.buf, p.w, p.h);
    blobs['img:' + id] = await toBlob(c, JPEG_Q); blobs['thumb:' + id] = await toBlob(thumbCanvas(c), 0.8);
    c.width = c.height = 0;
    metas.push({ id, bookId: cur.book.id, w: p.w, h: p.h, quad: p.quad, filter: settings.filter, rotation: 0, flat: settings.flatten, fix: p.fix || '', origId, sharp: p.sharp, detected: res.detected, created: Date.now() });
  }
  const idx = replaceId ? cur.pages.findIndex(p => p.id === replaceId) : -1;
  if (idx >= 0) {
    const [old] = cur.pages.splice(idx, 1, ...metas); cur.book.pageIds = cur.pages.map(p => p.id);
    await DB.save(cur.book, metas, blobs); await DB.removePages(cur.book, [old], cur.pages);
    S.replaceId = metas[0].id;
  } else { cur.pages.push(...metas); cur.book.pageIds = cur.pages.map(p => p.id); await DB.save(cur.book, metas, blobs); }
  return metas;
}

/* ---- photos from the native camera / library (full sensor resolution on iPhone) ---- */
const fileInput = $('#file-input');
function pickFiles() { fileInput.value = ''; fileInput.click(); }
fileInput.onchange = async () => {
  const files = [...fileInput.files]; if (!files.length) return;
  const replaceId = view === 'scan' ? S.replaceId : null, nd = GATE[settings.strict].abs;
  let added = 0;
  for (let i = 0; i < files.length; i++) {
    busy(`Checking photo ${i + 1} of ${files.length}…`);
    try {
      const src = await decodePixels(files[i]);
      const res = await runJob(src.buf, src.w, src.h, { mode: replaceId ? 'single' : settings.mode, rtl: settings.rtl, filter: settings.filter, flatten: settings.flatten, gate: { need: nd, soft: true } });
      if (!res.ok) { busy(false); if (!await confirmSheet('This photo is not sharp', `Sharpness ${Q(res.score)} — below the ${Q(res.need)} needed for crisp text. Retaking it is recommended.`, 'Keep it anyway', true)) continue; busy('Saving…'); }
      await saveResult(res, files[i], replaceId && i === 0 ? replaceId : null); added++; // the photo file itself is kept as the original
    } catch (e) { toast('Could not read photo: ' + (e.message || e), 5000); }
  }
  busy(false);
  if (view === 'scan') { if (replaceId && added) return closeScanner(); updateScanHead(); } else refreshBookView();
  if (added) toast(`${added} photo${added === 1 ? '' : 's'} added`);
};

/* =====================================================================
   PHOTO SCAN — one photo per page with the phone's own camera (full sensor
   resolution). Each photo is detected, straightened, cropped and checked;
   when it passes, the camera is offered again for the next page.
   ===================================================================== */
const camInput = $('#cam-input');
const shoot = { replaceId: null, pending: null, working: false, chain: Promise.resolve(), preview: '' };
function startScan(replaceId = null) { settings.scanMode === 'photo' ? openShoot(replaceId, true) : openScanner(replaceId); }
function openCamera() { camInput.value = ''; try { camInput.click(); } catch { /* the button stays available */ } }
function openShoot(replaceId = null, fire = true) {
  shoot.replaceId = replaceId; shoot.pending = null;
  show('shoot'); renderShoot();
  if (fire) openCamera(); // still inside the tap that brought us here, so the camera opens directly
}
function shootTarget() {
  if (shoot.replaceId) return cur.pages.findIndex(p => p.id === shoot.replaceId) + 1;
  return cur.pages.length + 1;
}
function renderShoot(status, cls) {
  const n = cur.pages.length;
  $('#shoot-title').textContent = `${cur.book.title} · ${n} page${n === 1 ? '' : 's'}`;
  const next = $('#shoot-next');
  next.textContent = shoot.pending ? `Retake page ${shootTarget()}` : shoot.replaceId ? `Retake page ${shootTarget()}` : `Photograph page ${shootTarget()}`;
  next.disabled = shoot.working;
  $('#shoot-keep').hidden = !shoot.pending;
  if (status !== undefined) { const s = $('#shoot-status'); s.textContent = status; s.className = 'shoot-status ' + (cls || ''); }
}
function shootPreview(src) {
  if (shoot.preview) URL.revokeObjectURL(shoot.preview);
  shoot.preview = src instanceof Blob ? URL.createObjectURL(src) : '';
  const img = $('#shoot-img'); img.hidden = !shoot.preview; $('#shoot-empty').hidden = !!shoot.preview;
  if (shoot.preview) img.src = shoot.preview;
}
camInput.onchange = () => { const f = camInput.files[0]; camInput.value = ''; if (f) shoot.chain = shoot.chain.then(() => handleShot(f)); };
async function handleShot(file) {
  shoot.pending = null; shoot.working = true; shootPreview(file); renderShoot('Reading photo…', '');
  try {
    const src = await decodePixels(file), nd = GATE[settings.strict].abs, mp = (src.w * src.h / 1e6).toFixed(0);
    renderShoot(`Checking sharpness of the ${mp} MP photo…`, '');
    const res = await runJob(src.buf, src.w, src.h, { mode: shoot.replaceId ? 'single' : settings.mode, rtl: settings.rtl, filter: settings.filter, flatten: settings.flatten, gate: { need: nd, soft: true } }, (v) => {
      if (!v.ok) return renderShoot(`Not sharp enough (${Q(v.score)} / ${Q(v.need)}) — preparing a preview…`, 'bad');
      // Quality passed: the page is finished in the background while the next one is being photographed.
      shoot.working = false; renderShoot(`Sharp ✓ (${Q(v.score)}) — straightening and cropping…`, 'ok');
      if (view === 'shoot' && !shoot.replaceId) openCamera(); // works where the browser allows it; otherwise the button is one tap
    });
    const page = res.pages[0], out = rgbaCanvas(page.buf, page.w, page.h);
    shootPreview(await toBlob(thumbCanvas(out), 0.85)); out.width = out.height = 0;
    if (!res.ok) { shoot.pending = { res, file }; shoot.working = false; return renderShoot(`Not sharp enough: ${Q(res.score)}, needs ${Q(res.need)}. Retake it, holding the phone still.`, 'bad'); }
    await commitShot(res, file);
  } catch (e) { console.error(e); shoot.working = false; renderShoot('Could not process this photo: ' + (e.message || e), 'bad'); }
}
async function commitShot(res, file) {
  const replaceId = shoot.replaceId, metas = await saveResult(res, file, replaceId), p = metas[0];
  shoot.pending = null; shoot.working = false;
  if (replaceId) { shoot.replaceId = null; toast('Page replaced'); return openPage(cur.pages.findIndex(x => x.id === p.id)); }
  const n = cur.pages.length, bits = [`Page ${n} saved`, `${(p.w * p.h / 1e6).toFixed(1)} MP`, 'sharpness ' + Q(p.sharp.score)];
  if (metas.length > 1) bits[0] = `Pages ${n - 1}–${n} saved`;
  if (p.fix) bits.push(p.fix);
  if (!res.detected) bits.push('page edges not found — whole photo kept, adjust the crop later');
  renderShoot(bits.join(' · '), res.detected ? 'ok' : 'warn');
}
$('#shoot-next').onclick = () => openCamera();
$('#shoot-keep').onclick = async () => { const p = shoot.pending; if (!p) return; shoot.working = true; renderShoot('Saving…', ''); try { await commitShot(p.res, p.file); } catch (e) { shoot.working = false; renderShoot('Could not save: ' + e.message, 'bad'); } };
$('#shoot-back').onclick = () => { const id = shoot.replaceId; shoot.replaceId = null; shootPreview(null); if (id) return openPage(cur.pages.findIndex(p => p.id === id)); renderBook(); show('book'); };
$('#shoot-live').onclick = () => { const id = shoot.replaceId; settings.scanMode = 'live'; saveSettings(); shootPreview(null); openScanner(id); };

/* ---- tap to focus ---- */
$('#scan-frame').addEventListener('click', async (e) => {
  if (!S.running) return;
  const r = e.currentTarget.getBoundingClientRect(), x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
  const ring = $('#focus-ring'); ring.style.left = x * 100 + '%'; ring.style.top = y * 100 + '%'; ring.hidden = false;
  clearTimeout(ring.t); ring.t = setTimeout(() => { ring.hidden = true; }, 900);
  await cam.focusAt(x, y);
});

/* ---- camera & capture settings ---- */
$('#scan-settings').onclick = () => sheet(async (box, close) => {
  const row = (label, control, note) => el('div', { class: 'row' }, el('div', { class: 'row-label' }, label, note ? el('small', {}, note) : null), control);
  box.classList.add('tall');
  box.append(el('div', { class: 'sheet-title' }, 'Capture'),
    row('Sharpness gate', seg([['off', 'Off'], ['standard', 'Standard'], ['strict', 'Strict']], settings.strict, (v) => { settings.strict = v; saveSettings(); }), 'A page is only saved when its real pixels are sharp, not just the preview.'),
    row('Page look', seg(FILTERS.slice(0, 4).map(([v, l]) => [v, l === 'High contrast' ? 'B&W' : l === 'Grayscale' ? 'Gray' : l]), settings.filter, (v) => { settings.filter = v; saveSettings(); })),
    row('Straighten text', seg([[true, 'On'], [false, 'Off']], settings.flatten, (v) => { settings.flatten = v; saveSettings(); }), 'Deskews, flattens curved lines near the spine, fixes sideways pages.'),
    row('Pace', seg(PACES.map(p => [p[0], p[1][0] + p[1].slice(1).toLowerCase()]), settings.pace, (v) => { settings.pace = v; saveSettings(); S.armed = true; showPace(); }), 'Tap: one tap per page. Auto: hands-free on page turn. Manual: shutter only.'),
    row('Spread order', seg([[false, 'Left page first'], [true, 'Right page first']], settings.rtl, (v) => { settings.rtl = v; saveSettings(); }), 'Right first for Hebrew, Arabic, manga.'),
    row('Shutter sound', seg([[true, 'On'], [false, 'Off']], settings.sound, (v) => { settings.sound = v; saveSettings(); })),
    el('div', { class: 'sheet-title' }, 'Camera'));
  const st = cam.settings();
  if (st.width) box.append(el('p', { class: 'sheet-text' }, `Live capture ${st.width} × ${st.height} px (${(st.width * st.height / 1e6).toFixed(1)} MP) — the largest frame this browser provides.`));
  const devs = await Camera.devices();
  if (devs.length > 1) {
    const sel = el('select', { class: 'field', onchange: async () => { settings.deviceId = sel.value; saveSettings(); close(); stopCamera(); await startCamera(); } },
      devs.map((d, i) => el('option', { value: d.deviceId, selected: d.deviceId === (st.deviceId || settings.deviceId) }, d.label || 'Camera ' + (i + 1))));
    box.append(row('Lens', sel));
  }
  for (const c of cam.controls()) {
    if (c.kind === 'toggle') box.append(row(c.label, seg([[true, 'On'], [false, 'Off']], c.value, (v) => cam.set(c.prop, v).catch(() => toast('Not available')))));
    else if (c.kind === 'mode') box.append(row(c.label, seg(c.options.map(o => [o, o]), c.value, (v) => cam.set(c.prop, v).catch(() => toast('Not available')))));
    else { const out = el('output', {}, String(+(+c.value).toFixed(2)));
      box.append(row(c.label, el('div', { class: 'range' }, el('input', { type: 'range', min: c.min, max: c.max, step: c.step, value: c.value, oninput: (e) => { out.textContent = String(+(+e.target.value).toFixed(2)); cam.set(c.prop, +e.target.value).catch(() => {}); if (c.prop === 'zoom') S.ref = 0; } }), out))); }
  }
  box.append(el('button', { class: 'sheet-item', onclick: () => { close(); const id = S.replaceId; stopCamera(); S.replaceId = null; settings.scanMode = 'photo'; saveSettings(); openShoot(id, true); } }, el('span', {}, 'Switch to photo-per-page scanning'), el('small', {}, 'Full sensor resolution, up to 48 MP, kept at full size. Each photo is still checked for sharpness.')),
    el('button', { class: 'sheet-item cancel', onclick: close }, 'Done'));
});

/* =====================================================================
   CROP EDITOR
   ===================================================================== */
const crop = { quad: null, w: 0, h: 0, img: $('#crop-img') };
async function openCrop() {
  const p = cur.pages[cur.idx];
  busy('Loading original…');
  try {
    const url = await blobUrl('orig:' + p.origId); if (!url) throw new Error('Original photo is missing');
    crop.img.src = url; await crop.img.decode();
    crop.w = crop.img.naturalWidth; crop.h = crop.img.naturalHeight; crop.quad = p.quad.map(q => ({ ...q }));
    show('crop'); layoutCrop();
  } catch (e) { toast(e.message); } finally { busy(false); }
}
function layoutCrop() {
  layoutFrame('#crop-stage', '#crop-frame', crop.w, crop.h);
  $('#crop-quad').setAttribute('points', crop.quad.map(p => p.x + ',' + p.y).join(' '));
  document.querySelectorAll('#crop-frame .handle').forEach((h, i) => { h.style.left = crop.quad[i].x * 100 + '%'; h.style.top = crop.quad[i].y * 100 + '%'; });
}
function drawLoupe(p) {
  const c = $('#crop-loupe'), x = c.getContext('2d'), R = 60; // 120 source px shown at 2×
  x.fillStyle = '#000'; x.fillRect(0, 0, 240, 240); x.imageSmoothingEnabled = false;
  x.drawImage(crop.img, p.x * crop.w - R, p.y * crop.h - R, R * 2, R * 2, 0, 0, 240, 240);
  x.strokeStyle = '#f5b83d'; x.lineWidth = 2; x.beginPath(); x.moveTo(120, 96); x.lineTo(120, 144); x.moveTo(96, 120); x.lineTo(144, 120); x.stroke();
  c.classList.toggle('low', p.y < 0.5); c.hidden = false;
}
document.querySelectorAll('#crop-frame .handle').forEach((h) => {
  const i = +h.dataset.i; let off = null;
  h.addEventListener('pointerdown', (e) => {
    h.setPointerCapture(e.pointerId); const r = $('#crop-frame').getBoundingClientRect();
    off = { x: crop.quad[i].x - (e.clientX - r.left) / r.width, y: crop.quad[i].y - (e.clientY - r.top) / r.height }; drawLoupe(crop.quad[i]);
  });
  h.addEventListener('pointermove', (e) => {
    if (!off) return; const r = $('#crop-frame').getBoundingClientRect();
    crop.quad[i] = { x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width + off.x)), y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height + off.y)) };
    layoutCrop(); drawLoupe(crop.quad[i]);
  });
  const end = () => { off = null; $('#crop-loupe').hidden = true; };
  h.addEventListener('pointerup', end); h.addEventListener('pointercancel', end);
});
$('#crop-cancel').onclick = () => openPage(cur.idx);
$('#crop-full').onclick = () => { crop.quad = [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }]; layoutCrop(); };
$('#crop-auto').onclick = () => {
  const k = 480 / Math.max(crop.w, crop.h), w = Math.round(crop.w * k), h = Math.round(crop.h * k), c = mkCanvas(w, h), x = c.getContext('2d', { willReadFrequently: true });
  x.drawImage(crop.img, 0, 0, w, h);
  const d = x.getImageData(0, 0, w, h).data, white = new Uint8Array(w * h);
  for (let i = 0, j = 0; i < w * h; i++, j += 4) white[i] = Math.min(d[j], d[j + 1], d[j + 2]);
  const det = V.detectQuad(white, w, h, 'single');
  if (det.quad) { crop.quad = det.quad.map(p => ({ x: p.x / w, y: p.y / h })); layoutCrop(); } else toast('No page outline found — drag the corners by hand');
};
$('#crop-apply').onclick = () => {
  const q = crop.quad, area = Math.abs((q[2].x - q[0].x) * (q[3].y - q[1].y) - (q[3].x - q[1].x) * (q[2].y - q[0].y)) / 2;
  if (area < 0.01) return toast('The crop is too small');
  show('page'); reprocess(cur.pages[cur.idx], { quad: q.map(p => ({ ...p })) });
};

/* ---------------- boot ---------------- */
for (const [id, icon] of [['book-back', I.back], ['book-menu', I.more], ['page-back', I.back], ['scan-close', I.close], ['shoot-back', I.back], ['scan-torch', I.torch], ['scan-settings', I.sliders]]) $('#' + id).innerHTML = icon;
if ('serviceWorker' in navigator && !DEMO && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
// A computer has no page camera: show only the QR code that opens the app on a phone. (?app or ?demo runs the app anyway.)
const PC = matchMedia('(hover: hover) and (pointer: fine)').matches, DESKTOP = PC && !/[?&](app|demo)\b/.test(location.search);
if (PC) { // on a computer the QR code stays beside the logo, so the phone is always one scan away
  const q = document.querySelector('#lib-qr'), svg = () => document.querySelector('#desk .desk-qr').cloneNode(true);
  const big = document.createElement('span'); big.className = 'lib-qr-pop';
  const note = document.createElement('span'); note.textContent = "Scan with your phone's camera to open the book scanner.";
  big.append(svg(), note); q.append(svg(), big); q.hidden = false;
}
if (DESKTOP) { for (const v of document.querySelectorAll('.view')) v.hidden = true; document.querySelector('#desk').hidden = false; }
else openLibrary().catch((e) => { console.error(e); toast('Storage is unavailable: ' + e.message + '. Private Browsing cannot keep scans.', 6000); show('library'); });
window.b2s = { S, settings, cam, V, runJob, decodePixels, canvasLimit, shot: handleShot, Drive, DB }; // for debugging
