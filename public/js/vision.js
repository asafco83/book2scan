/* book2scan vision core — shared by the page (live preview) and the worker (final capture).
   Classic script: attaches to self.Vision. Pure functions on typed arrays, no DOM. */
(function (root) {
  'use strict';

  /* =====================================================================
     SHARPNESS — edge acutance, measured on native-resolution pixels.
     For every short pixel run that contains a real edge (contrast above a
     threshold) we take  steepest 1-pixel step / total contrast of the run.
     A perfectly sharp edge gives ~1, an edge smeared over N pixels ~1/N.
     The score is the median over all edges, so it does not depend on how
     much text is on the page — only on how crisp the edges are.
     ===================================================================== */
  const WIN = 10, NB = 64, MIN_EDGES = 10;
  const hH = new Uint32Array(NB), hV = new Uint32Array(NB), lh = new Uint32Array(256);

  function medianBin(h, n) {
    let acc = 0; const half = n / 2;
    for (let i = 0; i < NB; i++) { acc += h[i]; if (acc >= half) return (i + 0.5) / NB; }
    return 0;
  }

  /** g: Uint8 gray w*h. Returns 0..1, or -1 when the tile has no usable detail. */
  function acutance(g, w, h) {
    lh.fill(0); let n = 0;
    for (let i = 0; i < w * h; i += 5) { lh[g[i]]++; n++; }
    let lo = 0, hi = 255, acc = 0;
    for (let i = 0; i < 256; i++) { acc += lh[i]; if (acc >= n * 0.02) { lo = i; break; } }
    acc = 0;
    for (let i = 255; i >= 0; i--) { acc += lh[i]; if (acc >= n * 0.02) { hi = i; break; } }
    const T = Math.max(22, 0.4 * (hi - lo));
    hH.fill(0); hV.fill(0); let nH = 0, nV = 0;
    for (let y = 1; y < h; y += 2) {
      const row = y * w;
      for (let x = 0; x + WIN <= w; x += 3) {
        let p = g[row + x], mn = p, mx = p, md = 0;
        for (let k = 1; k < WIN; k++) {
          const q = g[row + x + k], d = q > p ? q - p : p - q;
          if (d > md) md = d;
          if (q < mn) mn = q; else if (q > mx) mx = q;
          p = q;
        }
        const r = mx - mn;
        if (r >= T) { hH[Math.min(NB - 1, (md / r * NB) | 0)]++; nH++; }
      }
    }
    for (let x = 1; x < w; x += 2) {
      for (let y = 0; y + WIN <= h; y += 3) {
        let idx = y * w + x, p = g[idx], mn = p, mx = p, md = 0;
        for (let k = 1; k < WIN; k++) {
          idx += w;
          const q = g[idx], d = q > p ? q - p : p - q;
          if (d > md) md = d;
          if (q < mn) mn = q; else if (q > mx) mx = q;
          p = q;
        }
        const r = mx - mn;
        if (r >= T) { hV[Math.min(NB - 1, (md / r * NB) | 0)]++; nV++; }
      }
    }
    const okH = nH >= MIN_EDGES, okV = nV >= MIN_EDGES;
    if (!okH && !okV) return -1;
    const sH = okH ? medianBin(hH, nH) : -1, sV = okV ? medianBin(hV, nV) : -1;
    if (!okH || nH < nV * 0.15) return sV;
    if (!okV || nV < nH * 0.15) return sH;
    return Math.min(sH, sV); // the weaker direction wins: catches motion blur along one axis
  }

  /** Copy a size×size luma tile centred on (cx,cy) out of an RGBA buffer. Returns actual size. */
  function tileGray(data, sw, sh, cx, cy, size, out) {
    size = Math.min(size, sw, sh);
    let x0 = Math.round(cx - size / 2), y0 = Math.round(cy - size / 2);
    if (x0 < 0) x0 = 0; else if (x0 > sw - size) x0 = sw - size;
    if (y0 < 0) y0 = 0; else if (y0 > sh - size) y0 = sh - size;
    let o = 0;
    for (let y = 0; y < size; y++) {
      let i = ((y0 + y) * sw + x0) * 4;
      for (let x = 0; x < size; x++, i += 4) out[o++] = (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8;
    }
    return size;
  }

  function percentile(sorted, p) {
    if (!sorted.length) return -1;
    return sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(p * (sorted.length - 1))))];
  }

  /** Sharpness on a cols×rows grid of native-resolution tiles inside quad (px coords). */
  function sharpGrid(data, sw, sh, quad, cols, rows, size) {
    const map = quadMap(quad), buf = new Uint8Array(size * size), vals = [], valid = [];
    for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
      const p = map((i + 0.5) / cols, (j + 0.5) / rows);
      const s = tileGray(data, sw, sh, p[0], p[1], size, buf);
      const a = acutance(buf, s, s);
      vals.push(a < 0 ? -1 : Math.round(a * 1000) / 1000);
      if (a >= 0) valid.push(a);
    }
    valid.sort((a, b) => a - b);
    const enough = valid.length >= 3;
    return { cols, rows, vals, score: enough ? percentile(valid, 0.5) : -1, low: enough ? percentile(valid, 0.15) : -1 };
  }

  /* =====================================================================
     HOMOGRAPHY — unit square (u,v) -> quad [TL,TR,BR,BL]
     ===================================================================== */
  function homography(q) {
    const x0 = q[0].x, y0 = q[0].y, x1 = q[1].x, y1 = q[1].y, x2 = q[2].x, y2 = q[2].y, x3 = q[3].x, y3 = q[3].y;
    const dx1 = x1 - x2, dx2 = x3 - x2, sx = x0 - x1 + x2 - x3;
    const dy1 = y1 - y2, dy2 = y3 - y2, sy = y0 - y1 + y2 - y3;
    const den = dx1 * dy2 - dx2 * dy1 || 1e-12;
    const g = (sx * dy2 - dx2 * sy) / den, h = (dx1 * sy - sx * dy1) / den;
    return [x1 - x0 + g * x1, x3 - x0 + h * x3, x0, y1 - y0 + g * y1, y3 - y0 + h * y3, y0, g, h];
  }
  function quadMap(q) {
    const c = homography(q);
    return (u, v) => { const d = c[6] * u + c[7] * v + 1; return [(c[0] * u + c[1] * v + c[2]) / d, (c[3] * u + c[4] * v + c[5]) / d]; };
  }
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  /** Output pixel size that keeps every source pixel (no downscaling). */
  function quadSize(q) {
    return { w: Math.max(dist(q[0], q[1]), dist(q[3], q[2])), h: Math.max(dist(q[0], q[3]), dist(q[1], q[2])) };
  }

  /* =====================================================================
     PAGE DETECTION
     input: "whiteness" image = min(R,G,B) per pixel (paper is bright AND
     unsaturated, so this separates it from wood, cloth, skin…)
     ===================================================================== */
  function morph(src, dst, w, h, r, isMax) {
    const tmp = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        const a = x - r < 0 ? 0 : x - r, b = x + r >= w ? w - 1 : x + r;
        let m = src[row + a];
        if (isMax) { for (let k = a + 1; k <= b; k++) { const v = src[row + k]; if (v > m) m = v; } }
        else { for (let k = a + 1; k <= b; k++) { const v = src[row + k]; if (v < m) m = v; } }
        tmp[row + x] = m;
      }
    }
    for (let y = 0; y < h; y++) {
      const a = y - r < 0 ? 0 : y - r, b = y + r >= h ? h - 1 : y + r;
      for (let x = 0; x < w; x++) {
        let m = tmp[a * w + x];
        if (isMax) { for (let k = a + 1; k <= b; k++) { const v = tmp[k * w + x]; if (v > m) m = v; } }
        else { for (let k = a + 1; k <= b; k++) { const v = tmp[k * w + x]; if (v < m) m = v; } }
        dst[y * w + x] = m;
      }
    }
  }

  function otsu(img) {
    const hist = new Float64Array(256);
    for (let i = 0; i < img.length; i++) hist[img[i]]++;
    const total = img.length; let sum = 0;
    for (let i = 0; i < 256; i++) sum += i * hist[i];
    let sumB = 0, wB = 0, best = 0, thr = 127, m0 = 0, m1 = 0;
    for (let t = 0; t < 256; t++) {
      wB += hist[t]; if (!wB) continue;
      const wF = total - wB; if (!wF) break;
      sumB += t * hist[t];
      const mB = sumB / wB, mF = (sum - sumB) / wF, between = wB * wF * (mB - mF) * (mB - mF);
      if (between > best) { best = between; thr = t; m0 = mB; m1 = mF; }
    }
    return { thr, sep: m1 - m0 };
  }

  function cross(o, a, b) { return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x); }
  function convexHull(pts) {
    pts.sort((a, b) => a.x - b.x || a.y - b.y);
    const n = pts.length; if (n < 4) return pts.slice();
    const H = [];
    for (let i = 0; i < n; i++) { while (H.length >= 2 && cross(H[H.length - 2], H[H.length - 1], pts[i]) <= 0) H.pop(); H.push(pts[i]); }
    const lower = H.length + 1;
    for (let i = n - 2; i >= 0; i--) { while (H.length >= lower && cross(H[H.length - 2], H[H.length - 1], pts[i]) <= 0) H.pop(); H.push(pts[i]); }
    H.pop();
    return H;
  }
  function triArea(a, b, c) { return Math.abs(cross(a, b, c)) / 2; }
  function polyArea(p) { let s = 0; for (let i = 0; i < p.length; i++) { const a = p[i], b = p[(i + 1) % p.length]; s += a.x * b.y - b.x * a.y; } return Math.abs(s) / 2; }

  function maxAreaQuad(hull) {
    hull = hull.slice();
    while (hull.length > 36) { // drop the least significant vertices first
      let bi = 0, ba = Infinity; const n = hull.length;
      for (let i = 0; i < n; i++) { const a = triArea(hull[(i + n - 1) % n], hull[i], hull[(i + 1) % n]); if (a < ba) { ba = a; bi = i; } }
      hull.splice(bi, 1);
    }
    const n = hull.length; if (n < 4) return null;
    let best = -1, bq = null;
    for (let i = 0; i < n - 3; i++) for (let j = i + 1; j < n - 2; j++) for (let k = j + 1; k < n - 1; k++) {
      const a = hull[i], b = hull[j], c = hull[k], t1 = Math.abs(cross(a, b, c));
      for (let l = k + 1; l < n; l++) {
        const ar = t1 + Math.abs(cross(a, c, hull[l]));
        if (ar > best) { best = ar; bq = [a, b, c, hull[l]]; }
      }
    }
    return bq;
  }

  function fitLine(pts) {
    let n = pts.length, mx = 0, my = 0;
    for (const p of pts) { mx += p.x; my += p.y; }
    mx /= n; my /= n;
    let sxx = 0, syy = 0, sxy = 0;
    for (const p of pts) { const dx = p.x - mx, dy = p.y - my; sxx += dx * dx; syy += dy * dy; sxy += dx * dy; }
    const th = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    return { x: mx, y: my, dx: Math.cos(th), dy: Math.sin(th) };
  }
  const lineDist = (L, p) => Math.abs((p.x - L.x) * L.dy - (p.y - L.y) * L.dx);
  function intersect(A, B) {
    const den = A.dx * B.dy - A.dy * B.dx;
    if (Math.abs(den) < 1e-9) return null;
    const t = ((B.x - A.x) * B.dy - (B.y - A.y) * B.dx) / den;
    return { x: A.x + A.dx * t, y: A.y + A.dy * t };
  }

  function orderQuad(q) {
    const cx = (q[0].x + q[1].x + q[2].x + q[3].x) / 4, cy = (q[0].y + q[1].y + q[2].y + q[3].y) / 4;
    const s = q.slice().sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
    let k = 0; for (let i = 1; i < 4; i++) if (s[i].x + s[i].y < s[k].x + s[k].y) k = i;
    return [s[k], s[(k + 1) % 4], s[(k + 2) % 4], s[(k + 3) % 4]]; // TL, TR, BR, BL (clockwise on screen)
  }

  /** Returns { quad: [TL,TR,BR,BL] in px | null, hint: ''|'none'|'edge'|'small' } */
  function detectQuad(white, w, h) {
    const n = w * h, r = Math.max(2, Math.round(Math.max(w, h) / 64));
    const a = new Uint8Array(n), b = new Uint8Array(n);
    morph(white, a, w, h, r, true);   // closing: wipe out text / line art…
    morph(a, b, w, h, r, false);      // …and restore the page outline
    const { thr, sep } = otsu(b);
    if (sep < 28) return { quad: null, hint: 'none' };

    // largest bright connected component
    const label = new Int32Array(n), stack = new Int32Array(n);
    let bestLabel = 0, bestArea = 0, cur = 0;
    for (let s = 0; s < n; s++) {
      if (label[s] || b[s] <= thr) continue;
      cur++; let sp = 0, area = 0; stack[sp++] = s; label[s] = cur;
      while (sp) {
        const p = stack[--sp]; area++;
        const x = p % w;
        if (x > 0 && !label[p - 1] && b[p - 1] > thr) { label[p - 1] = cur; stack[sp++] = p - 1; }
        if (x < w - 1 && !label[p + 1] && b[p + 1] > thr) { label[p + 1] = cur; stack[sp++] = p + 1; }
        if (p >= w && !label[p - w] && b[p - w] > thr) { label[p - w] = cur; stack[sp++] = p - w; }
        if (p < n - w && !label[p + w] && b[p + w] > thr) { label[p + w] = cur; stack[sp++] = p + w; }
      }
      if (area > bestArea) { bestArea = area; bestLabel = cur; }
    }
    if (bestArea < 0.10 * n) return { quad: null, hint: bestArea > 0.02 * n ? 'small' : 'none' };

    // boundary points: extremes per row and per column
    const minX = new Int32Array(h).fill(w), maxX = new Int32Array(h).fill(-1);
    const minY = new Int32Array(w).fill(h), maxY = new Int32Array(w).fill(-1);
    let border = 0;
    for (let y = 0, p = 0; y < h; y++) for (let x = 0; x < w; x++, p++) {
      if (label[p] !== bestLabel) continue;
      if (x < minX[y]) minX[y] = x; if (x > maxX[y]) maxX[y] = x;
      if (y < minY[x]) minY[x] = y; if (y > maxY[x]) maxY[x] = y;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) border++;
    }
    if (border > 0.22 * (2 * w + 2 * h)) return { quad: null, hint: 'edge' };
    const pts = [];
    for (let y = 0; y < h; y++) if (maxX[y] >= 0) { pts.push({ x: minX[y], y: y + 0.5 }); pts.push({ x: maxX[y] + 1, y: y + 0.5 }); }
    for (let x = 0; x < w; x++) if (maxY[x] >= 0) { pts.push({ x: x + 0.5, y: minY[x] }); pts.push({ x: x + 0.5, y: maxY[x] + 1 }); }

    const rough = maxAreaQuad(convexHull(pts.slice()));
    if (!rough) return { quad: null, hint: 'none' };
    let q = orderQuad(rough);

    // refine each side with a trimmed least-squares line through the real boundary
    const lines = [];
    for (let i = 0; i < 4; i++) {
      const A = q[i], B = q[(i + 1) % 4], len = dist(A, B) || 1;
      const ux = (B.x - A.x) / len, uy = (B.y - A.y) / len, tol = Math.max(2, 0.02 * len);
      const seg = { x: A.x, y: A.y, dx: ux, dy: uy };
      let near = [];
      for (const p of pts) {
        const t = ((p.x - A.x) * ux + (p.y - A.y) * uy) / len;
        if (t > 0.1 && t < 0.9 && lineDist(seg, p) <= tol) near.push(p);
      }
      let L = seg;
      if (near.length >= 6) {
        L = fitLine(near);
        const kept = near.filter(p => lineDist(L, p) <= 1.2);
        if (kept.length >= 6) L = fitLine(kept);
      }
      lines.push(L);
    }
    const diag = Math.hypot(w, h), refined = [];
    for (let i = 0; i < 4; i++) {
      const p = intersect(lines[(i + 3) % 4], lines[i]);
      refined.push(p && dist(p, q[i]) < 0.12 * diag ? p : q[i]);
    }
    q = refined;

    // sanity
    const qa = polyArea(q);
    if (qa < 0.10 * n) return { quad: null, hint: 'small' };
    const fill = bestArea / qa;
    if (fill < 0.72 || fill > 1.2) return { quad: null, hint: 'none' };
    for (let i = 0; i < 4; i++) {
      const p = q[i], a1 = q[(i + 3) % 4], b1 = q[(i + 1) % 4];
      const ang = Math.abs(Math.atan2(cross(p, a1, b1), (a1.x - p.x) * (b1.x - p.x) + (a1.y - p.y) * (b1.y - p.y))) * 180 / Math.PI;
      if (ang < 40 || ang > 140) return { quad: null, hint: 'none' };
    }
    // tiny inset so no background sliver survives the crop
    const cx = (q[0].x + q[1].x + q[2].x + q[3].x) / 4, cy = (q[0].y + q[1].y + q[2].y + q[3].y) / 4;
    q = q.map(p => ({ x: Math.min(w, Math.max(0, p.x + (cx - p.x) * 0.004)), y: Math.min(h, Math.max(0, p.y + (cy - p.y) * 0.004)) }));
    return { quad: q, hint: '' };
  }

  root.Vision = { acutance, tileGray, sharpGrid, homography, quadMap, quadSize, detectQuad, percentile };
})(typeof self !== 'undefined' ? self : this);
