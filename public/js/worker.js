/* book2scan processing worker: verify sharpness on the real pixels, straighten, clean. */
importScripts('vision.js');
const V = self.Vision;
const MAX_AREA = 16e6; // iOS canvas limit

self.onmessage = (e) => {
  const m = e.data;
  try { process(m); }
  catch (err) { postMessage({ type: 'error', id: m.id, message: String((err && err.message) || err) }); }
};

function process(m) {
  const src = new Uint8ClampedArray(m.buf), sw = m.sw, sh = m.sh, o = m.opts;
  let quads, detected = true;

  if (o.quads) {
    quads = o.quads.map(q => q.map(p => ({ x: p.x * sw, y: p.y * sh })));
  } else {
    const k = Math.max(1, Math.ceil(Math.max(sw, sh) / 512));
    const dw = Math.floor(sw / k), dh = Math.floor(sh / k);
    const det = V.detectQuad(downWhite(src, sw, k, dw, dh), dw, dh, o.mode);
    let q;
    if (det.quad) q = det.quad.map(p => ({ x: p.x * k, y: p.y * k }));
    else if (o.hintQuad) q = o.hintQuad.map(p => ({ x: p.x * sw, y: p.y * sh }));
    else { detected = false; q = [{ x: 0, y: 0 }, { x: sw, y: 0 }, { x: sw, y: sh }, { x: 0, y: sh }]; }
    quads = (o.mode === 'spread' && detected) ? splitSpread(src, sw, sh, q, o.rtl) : [q];
  }

  // --- sharpness on native-resolution tiles, before anything is resampled ---
  const tile = Math.min(sw, sh) < 1400 ? 96 : 128;
  const grids = quads.map(q => {
    const s = V.quadSize(q);
    return s.w > s.h ? V.sharpGrid(src, sw, sh, q, 8, 6, tile) : V.sharpGrid(src, sw, sh, q, 6, 8, tile);
  });
  const need = (o.gate && o.gate.need) || 0;
  let ok = true, score = -1;
  for (const g of grids) {
    if (g.score < 0) continue; // blank page: nothing to judge
    score = score < 0 ? g.score : Math.min(score, g.score);
    if (need && (g.score < need * 0.95 || g.low < need * 0.6)) ok = false;
  }
  const norm = q => q.map(p => ({ x: p.x / sw, y: p.y / sh }));
  postMessage({ type: 'verdict', id: m.id, ok, score, need, detected, quads: quads.map(norm) });
  if (!ok && !(o.gate && o.gate.soft)) return;

  const pages = [], transfer = [];
  quads.forEach((q, i) => {
    let geom = null, g = grids[i];
    if (o.flatten) {
      const a = analyze(src, sw, sh, q, !o.quads);
      geom = a.geom;
      if (a.quad !== q) { q = quads[i] = a.quad; const z = V.quadSize(q); g = z.w > z.h ? V.sharpGrid(src, sw, sh, q, 8, 6, tile) : V.sharpGrid(src, sw, sh, q, 6, 8, tile); }
    }
    const s = V.quadSize(q);
    let W = Math.max(8, Math.round(s.w)), H = Math.max(8, Math.round(s.h));
    const cap = o.maxArea || MAX_AREA; // the page must still fit one canvas to be encoded
    if (W * H > cap) { const f = Math.sqrt(cap / (W * H)); W = Math.floor(W * f); H = Math.floor(H * f); }
    let px = warp(src, sw, sh, q, W, H, geom);
    enhance(px, W, H, o.filter || 'clean');
    const r = rotate(px, W, H, o.rotation || 0);
    pages.push({ buf: r.px.buffer, w: r.W, h: r.H, quad: norm(q), fix: geom && geom.info, sharp: { score: g.score, low: g.low, cols: g.cols, rows: g.rows, vals: g.vals } });
    transfer.push(r.px.buffer);
  });
  postMessage({ type: 'result', id: m.id, ok, score, need, detected, pages, sw, sh }, transfer);
}

/* ---------- helpers ---------- */
function downWhite(src, sw, k, dw, dh) {
  const out = new Uint8Array(dw * dh), st = Math.max(1, Math.floor(k / 3));
  for (let y = 0; y < dh; y++) for (let x = 0; x < dw; x++) {
    let r = 0, g = 0, b = 0, n = 0;
    for (let yy = 0; yy < k; yy += st) {
      let i = ((y * k + yy) * sw + x * k) * 4;
      for (let xx = 0; xx < k; xx += st, i += 4 * st) { r += src[i]; g += src[i + 1]; b += src[i + 2]; n++; }
    }
    out[y * dw + x] = Math.min(r, g, b) / n;
  }
  return out;
}

/** Find the gutter (darkest column near the middle) and split a spread into two page quads. */
function splitSpread(src, sw, sh, q, rtl) {
  const map = V.quadMap(q), N = 161, M = 50, col = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const u = 0.3 + 0.4 * i / (N - 1); let s = 0;
    for (let j = 0; j < M; j++) {
      const p = map(u, 0.1 + 0.8 * j / (M - 1));
      const x = Math.min(sw - 1, Math.max(0, p[0] | 0)), y = Math.min(sh - 1, Math.max(0, p[1] | 0)), k = (y * sw + x) * 4;
      s += src[k] * 77 + src[k + 1] * 150 + src[k + 2] * 29;
    }
    col[i] = s / M / 256;
  }
  let bi = (N - 1) / 2, bv = Infinity; const sm = new Float32Array(N);
  for (let i = 2; i < N - 2; i++) { sm[i] = (col[i - 2] + col[i - 1] + col[i] + col[i + 1] + col[i + 2]) / 5; if (sm[i] < bv) { bv = sm[i]; bi = i; } }
  const sorted = Array.from(sm.subarray(2, N - 2)).sort((a, b) => a - b), med = sorted[sorted.length >> 1];
  const g = bv < med * 0.96 ? 0.3 + 0.4 * bi / (N - 1) : 0.5;
  const P = (u, v) => { const p = map(u, v); return { x: p[0], y: p[1] }; };
  const left = [P(0, 0), P(g, 0), P(g, 1), P(0, 1)], right = [P(g, 0), P(1, 0), P(1, 1), P(g, 1)];
  return rtl ? [right, left] : [left, right];
}

/** Perspective warp with Catmull-Rom bicubic sampling (keeps fine detail; bilinear would soften). */
function warp(src, sw, sh, quad, W, H, geom) {
  const G = geom && (geom.theta || geom.dy || geom.mg) ? geom : null;
  const PW = G ? G.PW : 0, PH = G ? G.PH : 0, cs = G ? Math.cos(G.theta) : 1, sn = G ? Math.sin(G.theta) : 0;
  const dyF = G && G.dy, mg = G && G.mg;
  const out = new Uint8ClampedArray(W * H * 4), c = V.homography(quad), sw4 = sw * 4;
  const c0 = c[0], c1 = c[1], c2 = c[2], c3 = c[3], c4 = c[4], c5 = c[5], c6 = c[6], c7 = c[7];
  const xm = sw - 1, ym = sh - 1;
  for (let y = 0, o = 0; y < H; y++) {
    const v = (y + 0.5) / H;
    for (let x = 0; x < W; x++, o += 4) {
      let u = (x + 0.5) / W, vv = v;
      if (G) { // final page -> straightened margins -> flattened lines -> deskew -> flat page
        let px = u * PW, py = v * PH;
        if (mg) { const r = py < 0 ? 0 : py >= PH ? PH - 1 : py | 0; px = mg.xl[r] + (px - mg.XL) * mg.s[r]; }
        if (dyF) {
          let gx = px / PW * (dyF.gw - 1), gy = py / PH * (dyF.gh - 1);
          gx = gx < 0 ? 0 : gx > dyF.gw - 1.001 ? dyF.gw - 1.001 : gx; gy = gy < 0 ? 0 : gy > dyF.gh - 1.001 ? dyF.gh - 1.001 : gy;
          const i0 = gx | 0, j0 = gy | 0, fx2 = gx - i0, fy2 = gy - j0, k = j0 * dyF.gw + i0, D = dyF.dy;
          py += (D[k] * (1 - fx2) + D[k + 1] * fx2) * (1 - fy2) + (D[k + dyF.gw] * (1 - fx2) + D[k + dyF.gw + 1] * fx2) * fy2;
        }
        if (G.theta) { const dx = px - PW / 2, dy = py - PH / 2; px = PW / 2 + dx * cs - dy * sn; py = PH / 2 + dx * sn + dy * cs; }
        u = px / PW; vv = py / PH;
        u = u < 0 ? 0 : u > 1 ? 1 : u; vv = vv < 0 ? 0 : vv > 1 ? 1 : vv;
      }
      const den = c6 * u + c7 * vv + 1;
      const sx = (c0 * u + c1 * vv + c2) / den - 0.5, sy = (c3 * u + c4 * vv + c5) / den - 0.5;
      const ix = Math.floor(sx), iy = Math.floor(sy), fx = sx - ix, fy = sy - iy;
      const wx0 = ((-0.5 * fx + 1) * fx - 0.5) * fx, wx1 = (1.5 * fx - 2.5) * fx * fx + 1, wx2 = ((-1.5 * fx + 2) * fx + 0.5) * fx, wx3 = (0.5 * fx - 0.5) * fx * fx;
      const wy0 = ((-0.5 * fy + 1) * fy - 0.5) * fy, wy1 = (1.5 * fy - 2.5) * fy * fy + 1, wy2 = ((-1.5 * fy + 2) * fy + 0.5) * fy, wy3 = (0.5 * fy - 0.5) * fy * fy;
      let r, g, b;
      if (ix >= 1 && iy >= 1 && ix < sw - 2 && iy < sh - 2) {
        let p = ((iy - 1) * sw + ix - 1) * 4;
        r = wy0 * (wx0 * src[p] + wx1 * src[p + 4] + wx2 * src[p + 8] + wx3 * src[p + 12]);
        g = wy0 * (wx0 * src[p + 1] + wx1 * src[p + 5] + wx2 * src[p + 9] + wx3 * src[p + 13]);
        b = wy0 * (wx0 * src[p + 2] + wx1 * src[p + 6] + wx2 * src[p + 10] + wx3 * src[p + 14]);
        p += sw4;
        r += wy1 * (wx0 * src[p] + wx1 * src[p + 4] + wx2 * src[p + 8] + wx3 * src[p + 12]);
        g += wy1 * (wx0 * src[p + 1] + wx1 * src[p + 5] + wx2 * src[p + 9] + wx3 * src[p + 13]);
        b += wy1 * (wx0 * src[p + 2] + wx1 * src[p + 6] + wx2 * src[p + 10] + wx3 * src[p + 14]);
        p += sw4;
        r += wy2 * (wx0 * src[p] + wx1 * src[p + 4] + wx2 * src[p + 8] + wx3 * src[p + 12]);
        g += wy2 * (wx0 * src[p + 1] + wx1 * src[p + 5] + wx2 * src[p + 9] + wx3 * src[p + 13]);
        b += wy2 * (wx0 * src[p + 2] + wx1 * src[p + 6] + wx2 * src[p + 10] + wx3 * src[p + 14]);
        p += sw4;
        r += wy3 * (wx0 * src[p] + wx1 * src[p + 4] + wx2 * src[p + 8] + wx3 * src[p + 12]);
        g += wy3 * (wx0 * src[p + 1] + wx1 * src[p + 5] + wx2 * src[p + 9] + wx3 * src[p + 13]);
        b += wy3 * (wx0 * src[p + 2] + wx1 * src[p + 6] + wx2 * src[p + 10] + wx3 * src[p + 14]);
      } else { // border: clamp coordinates
        r = g = b = 0;
        for (let j = 0; j < 4; j++) {
          const yy = Math.min(ym, Math.max(0, iy - 1 + j)), wy = j === 0 ? wy0 : j === 1 ? wy1 : j === 2 ? wy2 : wy3;
          for (let i = 0; i < 4; i++) {
            const xx = Math.min(xm, Math.max(0, ix - 1 + i)), w = wy * (i === 0 ? wx0 : i === 1 ? wx1 : i === 2 ? wx2 : wx3), p = (yy * sw + xx) * 4;
            r += w * src[p]; g += w * src[p + 1]; b += w * src[p + 2];
          }
        }
      }
      out[o] = r; out[o + 1] = g; out[o + 2] = b; out[o + 3] = 255;
    }
  }
  return out;
}

/** Clean-up: estimate the paper/illumination surface, divide it out (removes shadows, gutter
    darkening and paper tint), then stretch tones. Pixels are never thresholded to 1-bit. */
function enhance(px, W, H, filter) {
  if (filter === 'original') return;
  const cell = Math.max(16, Math.round(Math.max(W, H) / 56));
  const gw = Math.ceil(W / cell), gh = Math.ceil(H / cell), gn = gw * gh;
  const bg = [new Float32Array(gn), new Float32Array(gn), new Float32Array(gn)], lum = new Float32Array(gn);
  const hist = new Uint32Array(256);
  for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
    const x0 = gx * cell, x1 = Math.min(W, x0 + cell), y0 = gy * cell, y1 = Math.min(H, y0 + cell);
    hist.fill(0); let n = 0;
    for (let y = y0; y < y1; y += 2) for (let x = x0, i = (y * W + x0) * 4; x < x1; x += 2, i += 8) { hist[(px[i] * 77 + px[i + 1] * 150 + px[i + 2] * 29) >> 8]++; n++; }
    let acc = 0, p = 255;
    for (; p > 0; p--) { acc += hist[p]; if (acc >= n * 0.25) break; }
    let r = 0, g = 0, b = 0, c = 0;
    for (let y = y0; y < y1; y += 2) for (let x = x0, i = (y * W + x0) * 4; x < x1; x += 2, i += 8) {
      if (((px[i] * 77 + px[i + 1] * 150 + px[i + 2] * 29) >> 8) >= p) { r += px[i]; g += px[i + 1]; b += px[i + 2]; c++; }
    }
    c = c || 1; const j = gy * gw + gx;
    bg[0][j] = r / c; bg[1][j] = g / c; bg[2][j] = b / c;
    lum[j] = (bg[0][j] * 77 + bg[1][j] * 150 + bg[2][j] * 29) / 256;
  }
  // cells that are clearly not paper (photos, big dark figures) inherit illumination from neighbours
  const sorted = Array.from(lum).sort((a, b) => a - b), G = sorted[Math.floor(sorted.length * 0.7)] || 255;
  const valid = new Uint8Array(gn); let left = 0;
  for (let j = 0; j < gn; j++) { valid[j] = lum[j] >= 0.6 * G ? 1 : 0; if (!valid[j]) left++; }
  for (let pass = 0; left && pass < gw + gh; pass++) {
    const upd = [];
    for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
      const j = gy * gw + gx; if (valid[j]) continue;
      let r = 0, g = 0, b = 0, c = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const x = gx + dx, y = gy + dy; if (x < 0 || y < 0 || x >= gw || y >= gh) continue;
        const k = y * gw + x; if (valid[k]) { r += bg[0][k]; g += bg[1][k]; b += bg[2][k]; c++; }
      }
      if (c) upd.push(j, r / c, g / c, b / c);
    }
    if (!upd.length) break;
    for (let i = 0; i < upd.length; i += 4) { const j = upd[i]; bg[0][j] = upd[i + 1]; bg[1][j] = upd[i + 2]; bg[2][j] = upd[i + 3]; valid[j] = 1; left--; }
  }
  for (let ch = 0; ch < 3; ch++) { // light 3×3 smoothing
    const s = bg[ch], d = new Float32Array(gn);
    for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
      let a = 0, c = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const x = gx + dx, y = gy + dy; if (x < 0 || y < 0 || x >= gw || y >= gh) continue;
        a += s[y * gw + x]; c++;
      }
      d[gy * gw + gx] = Math.max(8, a / c);
    }
    bg[ch] = d;
  }

  const [lo, hi] = filter === 'bw' ? [0.35, 0.75] : [0.05, 0.93];
  const lut = new Uint8Array(512);
  for (let k = 0; k < 512; k++) lut[k] = Math.round(255 * Math.min(1, Math.max(0, (k / 255 - lo) / (hi - lo))));
  const xi = new Int32Array(W), xf = new Float32Array(W);
  for (let x = 0; x < W; x++) {
    let gx = (x + 0.5) / cell - 0.5; gx = Math.min(gw - 1, Math.max(0, gx));
    const i0 = Math.min(Math.max(0, gw - 2), Math.floor(gx)); xi[x] = i0; xf[x] = gw > 1 ? gx - i0 : 0;
  }
  const rowR = new Float32Array(gw + 1), rowG = new Float32Array(gw + 1), rowB = new Float32Array(gw + 1);
  const gray = filter !== 'clean';
  for (let y = 0, i = 0; y < H; y++) {
    let gy = (y + 0.5) / cell - 0.5; gy = Math.min(gh - 1, Math.max(0, gy));
    const j0 = Math.min(Math.max(0, gh - 2), Math.floor(gy)), fy = gh > 1 ? gy - j0 : 0, j1 = gh > 1 ? j0 + 1 : j0;
    for (let x = 0; x < gw; x++) {
      const a = j0 * gw + x, b = j1 * gw + x;
      rowR[x] = bg[0][a] + (bg[0][b] - bg[0][a]) * fy; rowG[x] = bg[1][a] + (bg[1][b] - bg[1][a]) * fy; rowB[x] = bg[2][a] + (bg[2][b] - bg[2][a]) * fy;
    }
    rowR[gw] = rowR[gw - 1]; rowG[gw] = rowG[gw - 1]; rowB[gw] = rowB[gw - 1];
    for (let x = 0; x < W; x++, i += 4) {
      const a = xi[x], f = xf[x];
      let kr = (px[i] * 255 / (rowR[a] + (rowR[a + 1] - rowR[a]) * f)) | 0;
      let kg = (px[i + 1] * 255 / (rowG[a] + (rowG[a + 1] - rowG[a]) * f)) | 0;
      let kb = (px[i + 2] * 255 / (rowB[a] + (rowB[a + 1] - rowB[a]) * f)) | 0;
      if (kr > 511) kr = 511; if (kg > 511) kg = 511; if (kb > 511) kb = 511;
      if (gray) { const l = lut[(kr * 77 + kg * 150 + kb * 29) >> 8]; px[i] = l; px[i + 1] = l; px[i + 2] = l; }
      else { px[i] = lut[kr]; px[i + 1] = lut[kg]; px[i + 2] = lut[kb]; }
    }
  }
}

function rotate(px, W, H, rot) {
  rot = ((rot % 360) + 360) % 360;
  if (!rot) return { px, W, H };
  const s = new Uint32Array(px.buffer, px.byteOffset, W * H), d = new Uint32Array(W * H);
  let w2 = W, h2 = H;
  if (rot === 180) { for (let i = 0, n = W * H; i < n; i++) d[n - 1 - i] = s[i]; }
  else {
    w2 = H; h2 = W;
    if (rot === 90) { for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) d[x * w2 + (H - 1 - y)] = s[y * W + x]; }
    else { for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) d[(W - 1 - x) * w2 + y] = s[y * W + x]; }
  }
  return { px: new Uint8ClampedArray(d.buffer), W: w2, H: h2 };
}

/* =====================================================================
   PAGE GEOMETRY CLEAN-UP — sideways rotation, deskew, dewarp, margins.
   All analysis runs on a small gray preview of the flattened page; the
   result is a chain of coordinate maps that warp() applies in its single
   full-resolution bicubic pass (so pixels are only ever resampled once).
   ===================================================================== */
function previewGray(src, sw, sh, quad, PW, PH) {
  const out = new Uint8Array(PW * PH), c = V.homography(quad);
  for (let y = 0, o = 0; y < PH; y++) for (let x = 0; x < PW; x++, o++) {
    const u = (x + 0.5) / PW, v = (y + 0.5) / PH, d = c[6] * u + c[7] * v + 1;
    const X = Math.min(sw - 1, Math.max(0, ((c[0] * u + c[1] * v + c[2]) / d) | 0)), Y = Math.min(sh - 1, Math.max(0, ((c[3] * u + c[4] * v + c[5]) / d) | 0)), k = (Y * sw + X) * 4;
    out[o] = (src[k] * 77 + src[k + 1] * 150 + src[k + 2] * 29) >> 8;
  }
  // 3x3 box blur: stands in for area-averaging and calms sensor noise
  const b = new Uint8Array(PW * PH);
  for (let y = 1; y < PH - 1; y++) for (let x = 1, o = y * PW + 1; x < PW - 1; x++, o++)
    b[o] = (out[o - PW - 1] + out[o - PW] + out[o - PW + 1] + out[o - 1] + out[o] + out[o + 1] + out[o + PW - 1] + out[o + PW] + out[o + PW + 1]) / 9;
  return b;
}
/** Adaptive mean threshold (31 px window, offset 15): 1 = ink. */
function binarize(g, W, H) {
  const I = new Uint32Array((W + 1) * (H + 1)), out = new Uint8Array(W * H), r = 15;
  for (let y = 0; y < H; y++) { let s = 0; for (let x = 0; x < W; x++) { s += g[y * W + x]; I[(y + 1) * (W + 1) + x + 1] = I[y * (W + 1) + x + 1] + s; } }
  for (let y = 0; y < H; y++) {
    const y0 = Math.max(0, y - r), y1 = Math.min(H, y + r + 1);
    for (let x = 0; x < W; x++) {
      const x0 = Math.max(0, x - r), x1 = Math.min(W, x + r + 1);
      const sum = I[y1 * (W + 1) + x1] - I[y0 * (W + 1) + x1] - I[y1 * (W + 1) + x0] + I[y0 * (W + 1) + x0];
      if (g[y * W + x] * ((y1 - y0) * (x1 - x0)) < sum - 15 * (y1 - y0) * (x1 - x0)) out[y * W + x] = 1;
    }
  }
  // ignore a thin frame: page edges and leftover background are not text
  const m = Math.round(W * 0.012);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (x < m || y < m || x >= W - m || y >= H - m) out[y * W + x] = 0;
  return out;
}
function inkRatio(b) { let n = 0; for (let i = 0; i < b.length; i++) n += b[i]; return n / b.length; }
/** True when text lines run vertically (page photographed sideways). */
function isSideways(bin, W, H) {
  const r = new Float64Array(H), c = new Float64Array(W);
  for (let y = 0, o = 0; y < H; y++) for (let x = 0; x < W; x++, o++) if (bin[o]) { r[y]++; c[x]++; }
  let sR = 0, sC = 0;
  for (let y = 1; y < H; y++) { const d = (r[y] - r[y - 1]) / W; sR += d * d; }
  for (let x = 1; x < W; x++) { const d = (c[x] - c[x - 1]) / H; sC += d * d; }
  return sC / W > 3 * (sR / H);
}
/** Projection-profile skew search, in degrees (text lines follow y = x·tan(angle)). */
function skewAngle(bin, W, H) {
  const pts = []; let n = 0;
  for (let i = 0; i < bin.length; i++) n += bin[i];
  const stride = Math.max(1, Math.floor(n / 60000));
  for (let y = 0, o = 0, k = 0; y < H; y++) for (let x = 0; x < W; x++, o++) if (bin[o] && (k++ % stride) === 0) pts.push(x, y);
  const bins = new Float32Array(H + 2 * W + 4);
  const score = (a) => {
    const t = a * Math.PI / 180, cs = Math.cos(t), sn = Math.sin(t); bins.fill(0);
    for (let i = 0; i < pts.length; i += 2) { const v = pts[i + 1] * cs - pts[i] * sn + W, b = v | 0, f = v - b; bins[b] += 1 - f; bins[b + 1] += f; }
    let s = 0; for (let i = 1; i < bins.length; i++) { const d = bins[i] - bins[i - 1]; s += d * d; } return s;
  };
  const s0 = score(0); let best = 0, bs = s0;
  for (let a = -8; a <= 8; a += 0.5) { if (!a) continue; const v = score(a); if (v > bs) { bs = v; best = a; } }
  let fine = best;
  for (let a = best - 0.5; a <= best + 0.5; a += 0.025) { const v = score(a); if (v > bs) { bs = v; fine = a; } }
  if (bs < s0 * 1.4) return 0; // no clear winner (curved lines, pictures): leave it to the dewarp step
  return Math.abs(fine) < 0.04 ? 0 : fine;
}
function bil(g, W, H, x, y) {
  if (x < 0 || y < 0 || x > W - 1 || y > H - 1) return 255;
  const i = Math.min(W - 2, x | 0), j = Math.min(H - 2, y | 0), fx = x - i, fy = y - j, k = j * W + i;
  return (g[k] * (1 - fx) + g[k + 1] * fx) * (1 - fy) + (g[k + W] * (1 - fx) + g[k + W + 1] * fx) * fy;
}
function polyfit(xs, ys, deg) {
  const n = deg + 1, A = Array.from({ length: n }, () => new Float64Array(n + 1));
  for (let i = 0; i < xs.length; i++) { const p = [1]; for (let k = 1; k < n; k++) p.push(p[k - 1] * xs[i]); for (let r = 0; r < n; r++) { for (let c = 0; c < n; c++) A[r][c] += p[r] * p[c]; A[r][n] += p[r] * ys[i]; } }
  for (let r = 0; r < n; r++) A[r][r] += 1e-6;
  for (let c = 0; c < n; c++) {
    let piv = c; for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[piv][c])) piv = r;
    [A[c], A[piv]] = [A[piv], A[c]]; const d = A[c][c] || 1e-12; for (let k = c; k <= n; k++) A[c][k] /= d;
    for (let r = 0; r < n; r++) if (r !== c) { const f = A[r][c]; for (let k = c; k <= n; k++) A[r][k] -= f * A[c][k]; }
  }
  const co = A.map(r => r[n]);
  return (x) => { let v = 0, p = 1; for (const c of co) { v += c * p; p *= x; } return v; };
}
const med = (a) => { const s = a.slice().sort((x, y) => x - y); return s[s.length >> 1]; };
const pct = (a, p) => { const s = a.slice().sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
/** Smear ink horizontally by k px and label the blobs: one blob ≈ one text line. */
function lineBlobs(bin, W, H, k) {
  const dil = new Uint8Array(W * H), h = k >> 1, pre = new Int32Array(W + 1);
  for (let y = 0; y < H; y++) {
    const o = y * W; for (let x = 0; x < W; x++) pre[x + 1] = pre[x] + bin[o + x];
    for (let x = 0; x < W; x++) if (pre[Math.min(W, x + h + 1)] - pre[Math.max(0, x - h)]) dil[o + x] = 1;
  }
  const label = new Int32Array(W * H), stack = new Int32Array(W * H), rects = []; let cur = 0;
  for (let s = 0; s < W * H; s++) {
    if (!dil[s] || label[s]) continue;
    cur++; let sp = 0, x0 = W, x1 = 0, y0 = H, y1 = 0; stack[sp++] = s; label[s] = cur;
    while (sp) {
      const p = stack[--sp], x = p % W, y = (p / W) | 0;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (x > 0 && dil[p - 1] && !label[p - 1]) { label[p - 1] = cur; stack[sp++] = p - 1; }
      if (x < W - 1 && dil[p + 1] && !label[p + 1]) { label[p + 1] = cur; stack[sp++] = p + 1; }
      if (y > 0 && dil[p - W] && !label[p - W]) { label[p - W] = cur; stack[sp++] = p - W; }
      if (y < H - 1 && dil[p + W] && !label[p + W]) { label[p + W] = cur; stack[sp++] = p + W; }
    }
    rects.push({ id: cur, x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 });
  }
  return { label, rects };
}
/** Curved text lines -> vertical shift field (preview px) on a 48×64 grid, or null if the page is flat. */
function dewarpField(bin, W, H) {
  const { label, rects: all } = lineBlobs(bin, W, H, Math.round(W / 45));
  const rects = all.filter(r => r.w > W * 0.3 && r.h > 4);
  if (rects.length < 5) return null;
  // stroke thickness per column, not the blob's bounding box: a curved line has a tall box but a thin stroke
  const lines = [], step = Math.max(4, Math.round(W / 150)), cols = [], thick = [];
  for (const r of rects) {
    const c = [];
    for (let x = r.x + 2; x < r.x + r.w - 2; x += step) {
      let top = -1, bot = -1;
      for (let y = r.y; y < r.y + r.h; y++) if (label[y * W + x] === r.id) { if (top < 0) top = y; bot = y; }
      if (top >= 0) { c.push(x, top, bot); thick.push(bot - top); }
    }
    cols.push(c);
  }
  if (thick.length < 60) return null;
  const mh = med(thick);
  for (const c of cols) {
    const xs = [], ys = [];
    for (let i = 0; i < c.length; i += 3) { const t = c[i + 2] - c[i + 1]; if (t > mh * 0.5 && t < mh * 1.8) { xs.push(c[i] / W * 2 - 1); ys.push((c[i + 1] + c[i + 2]) / 2); } }
    if (xs.length < 12) continue;
    const fn = polyfit(xs, ys, 3), x0 = xs[0], x1 = xs[xs.length - 1]; let mean = 0; const N = 24;
    for (let j = 0; j <= N; j++) mean += fn(x0 + (x1 - x0) * j / N); mean /= N + 1;
    let dev = 0; for (let j = 0; j <= 20; j++) dev = Math.max(dev, Math.abs(fn(x0 + (x1 - x0) * j / 20) - mean));
    if (mean < H * 0.03 || mean > H * 0.97) continue;
    lines.push({ fn, x0, x1, y0: mean, dev });
  }
  if (lines.length < 5) return null;
  const p70 = pct(lines.map(L => L.dev), 0.7);
  if (p70 < Math.max(2, mh * 0.12)) return null; // flat enough already
  for (let q = lines.length - 1; q >= 0; q--) if (lines[q].dev > p70 * 2.5) lines.splice(q, 1);
  if (lines.length < 5) return null;
  lines.sort((a, b) => a.y0 - b.y0);
  const gw = 48, gh = 64, dy = new Float32Array(gw * gh); let mx = 0;
  for (let gx = 0; gx < gw; gx++) {
    const xn = gx / (gw - 1) * 2 - 1, ds = lines.map(L => ({ y: L.y0, d: L.fn(Math.max(L.x0, Math.min(L.x1, xn))) - L.y0 }));
    for (let gy = 0; gy < gh; gy++) {
      const y = gy / (gh - 1) * H; let d;
      if (y <= ds[0].y) d = ds[0].d; else if (y >= ds[ds.length - 1].y) d = ds[ds.length - 1].d;
      else { let j = 1; while (ds[j].y < y) j++; const a = ds[j - 1], b = ds[j], t = (y - a.y) / ((b.y - a.y) || 1); d = a.d + (b.d - a.d) * t; }
      dy[gy * gw + gx] = d; mx = Math.max(mx, Math.abs(d));
    }
  }
  if (mx > H * 0.08) return null; // implausible: leave the page alone
  const sm = new Float32Array(dy.length);
  for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
    let a = 0, n = 0;
    for (let yy = Math.max(0, gy - 2); yy <= Math.min(gh - 1, gy + 2); yy++) for (let xx = Math.max(0, gx - 1); xx <= Math.min(gw - 1, gx + 1); xx++) { a += dy[yy * gw + xx]; n++; }
    sm[gy * gw + gx] = a / n;
  }
  return { dy: sm, gw, gh, max: mx };
}
/** Bowed / slanted text-block margins -> per-row left and right edge, or null if already straight. */
function marginField(bin, W, H) {
  let rs = lineBlobs(bin, W, H, Math.round(W / 60)).rects.filter(r => r.w > W * 0.35 && r.h > 4);
  if (rs.length < 8) return null;
  const mh = med(rs.map(r => r.h)); rs = rs.filter(r => r.h < mh * 1.8 && r.y > H * 0.04 && r.y + r.h < H * 0.96);
  if (rs.length < 8) return null;
  const yn = (y) => y / H * 2 - 1;
  const fitEdge = (pts, side) => { // short or indented lines may only pull the edge inward, so trim one-sided
    let P = pts.slice(), fn = null; const tol = mh * 0.6;
    for (let it = 0; it < 4; it++) {
      if (P.length < 6) return null; fn = polyfit(P.map(p => yn(p[0])), P.map(p => p[1]), 2);
      const keep = P.filter(p => { const d = p[1] - fn(yn(p[0])); return side === 'lo' ? d < tol : d > -tol; });
      if (keep.length === P.length) break; P = keep;
    }
    return P.length >= 6 ? fn : null;
  };
  const L = fitEdge(rs.map(r => [r.y + r.h / 2, r.x]), 'lo'), R = fitEdge(rs.map(r => [r.y + r.h / 2, r.x + r.w]), 'hi');
  if (!L || !R) return null;
  const y0 = Math.min(...rs.map(r => r.y)), y1 = Math.max(...rs.map(r => r.y + r.h)), xs = [];
  for (let j = 0; j <= 20; j++) { const y = y0 + (y1 - y0) * j / 20; xs.push([L(yn(y)), R(yn(y))]); }
  const XL = med(xs.map(a => a[0])), XR = med(xs.map(a => a[1]));
  const dev = Math.max(...xs.map(a => Math.max(Math.abs(a[0] - XL), Math.abs(a[1] - XR))));
  if (dev < Math.max(3, mh * 0.25)) return null;
  if (xs.some(a => a[1] - a[0] < (XR - XL) * 0.7 || a[1] - a[0] > (XR - XL) * 1.4)) return null;
  const xl = new Float32Array(H), s = new Float32Array(H);
  for (let y = 0; y < H; y++) { const yc = Math.max(y0, Math.min(y1, y)), a = L(yn(yc)), b = R(yn(yc)); xl[y] = a; s[y] = (b - a) / (XR - XL); }
  return { xl, s, XL, XR, max: dev };
}
function analyze(src, sw, sh, quad, mayRotate) {
  const none = { quad, geom: null };
  const size = (q) => { const z = V.quadSize(q), PW = Math.round(Math.min(1000, z.w)); return [PW, Math.round(PW * z.h / z.w)]; };
  let [PW, PH] = size(quad);
  if (PW < 300 || PH < 300) return none;
  let g = previewGray(src, sw, sh, quad, PW, PH), b = binarize(g, PW, PH);
  const ink = inkRatio(b); if (ink < 0.005 || ink > 0.4) return none; // blank page or a photograph
  const info = [];
  if (mayRotate && isSideways(b, PW, PH)) {
    quad = [quad[3], quad[0], quad[1], quad[2]]; [PW, PH] = size(quad); info.push('rotated 90°');
    g = previewGray(src, sw, sh, quad, PW, PH); b = binarize(g, PW, PH);
  }
  const geom = { PW, PH, theta: 0, dy: null, mg: null, info: '' };
  const resample = (fn) => { const o = new Uint8Array(PW * PH), p = [0, 0]; for (let y = 0, i = 0; y < PH; y++) for (let x = 0; x < PW; x++, i++) { fn(x, y, p); o[i] = bil(g, PW, PH, p[0], p[1]); } g = o; b = binarize(g, PW, PH); };
  const deg = skewAngle(b, PW, PH);
  if (deg) {
    const t = geom.theta = deg * Math.PI / 180, cs = Math.cos(t), sn = Math.sin(t), cx = PW / 2, cy = PH / 2;
    resample((x, y, p) => { const dx = x - cx, dy = y - cy; p[0] = cx + dx * cs - dy * sn; p[1] = cy + dx * sn + dy * cs; });
    info.push('deskewed ' + Math.abs(deg).toFixed(1) + '°');
  }
  const F = dewarpField(b, PW, PH);
  if (F) {
    geom.dy = F;
    const g0 = g, apply = () => { g = g0; resample((x, y, p) => { const gx = Math.min(F.gw - 1.001, x / PW * (F.gw - 1)), gy = Math.min(F.gh - 1.001, y / PH * (F.gh - 1)), i = gx | 0, j = gy | 0, fx = gx - i, fy = gy - j, k = j * F.gw + i;
      p[0] = x; p[1] = y + (F.dy[k] * (1 - fx) + F.dy[k + 1] * fx) * (1 - fy) + (F.dy[k + F.gw] * (1 - fx) + F.dy[k + F.gw + 1] * fx) * fy; }); };
    apply();
    const F2 = dewarpField(b, PW, PH); // second pass picks up what the first cubic fit missed
    if (F2) { for (let i = 0; i < F.dy.length; i++) F.dy[i] += F2.dy[i]; apply(); }
    info.push('lines flattened');
  }
  const M = marginField(b, PW, PH);
  if (M) { geom.mg = M; info.push('margins straightened'); }
  geom.info = info.join(', ');
  return { quad, geom };
}
