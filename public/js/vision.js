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

  /* ---- line-based page finder ------------------------------------------------
     A book page is rarely a clean bright blob: the facing page is just as white,
     and desks, hands and other pages touch it. What a page always has is four
     long, straight borders around the middle of the frame. So: build an "edge
     evidence" map, then walk outward from the centre on each side and take the
     first long straight line. The gutter counts as a border (thin dark line).   */
  function morph1(src, w, h, r, isMax, vertical) { // 1-D max/min filter along one axis
    const dst = new Uint8Array(w * h), L = vertical ? h : w, N = vertical ? w : h, sa = vertical ? w : 1, sc = vertical ? 1 : w;
    for (let c = 0; c < N; c++) for (let t = 0; t < L; t++) {
      const a = t - r < 0 ? 0 : t - r, b = t + r >= L ? L - 1 : t + r; let m = src[c * sc + a * sa];
      if (isMax) { for (let k = a + 1; k <= b; k++) { const v = src[c * sc + k * sa]; if (v > m) m = v; } }
      else { for (let k = a + 1; k <= b; k++) { const v = src[c * sc + k * sa]; if (v < m) m = v; } }
      dst[c * sc + t * sa] = m;
    }
    return dst;
  }
  /** Edge evidence for borders running along `vertical` lines (or horizontal ones). */
  function evidence(closed, src, w, h, vertical, gain, useValley) {
    const E = new Uint8Array(w * h), sc = vertical ? 1 : w, N = vertical ? w : h, L = vertical ? h : w, sa = vertical ? w : 1;
    let V = null;
    if (useValley) { const r = Math.max(3, Math.round(Math.max(w, h) / 50)); V = morph1(morph1(src, w, h, r, true, vertical), w, h, r, false, vertical); }
    for (let t = 0; t < L; t++) for (let c = 3; c < N - 3; c++) {
      const i = c * sc + t * sa;
      let e = Math.abs(closed[i + sc] - closed[i - sc]) + 0.5 * Math.abs(closed[i + 2 * sc] - closed[i - 2 * sc]);
      if (V) { const side = Math.min(V[i - 3 * sc], V[i + 3 * sc]), v = (side - V[i]) * 1.6; if (v > e) e = v; } // thin dark line: gutter, page-edge shadow
      e *= gain; E[i] = e > 255 ? 255 : e;
    }
    return E;
  }
  /** For every across-position: the best straight line through it (small tilt allowed), scored by its longest supported run. */
  function scanLines(E, w, h, vertical, thr, t0, t1) {
    const sc = vertical ? 1 : w, sa = vertical ? w : 1, N = vertical ? w : h, L = vertical ? h : w, mid = (t0 + t1) / 2;
    const run = new Float32Array(N), kk = new Float32Array(N), score = new Float32Array(N), ra = new Float32Array(N), rb = new Float32Array(N);
    const nk = Math.max(4, Math.round(L / 16)), step = 2;
    for (let c0 = 3; c0 < N - 3; c0++) {
      let bRun = 0, bK = 0, bScore = 0, bA = 0, bB = 0;
      for (let q = -nk; q <= nk; q++) {
        const k = 0.28 * q / nk;
        let cur = 0, sum = 0, gaps = 0, start = t0, best = 0, bestSum = 0, bs = 0, be = 0;
        for (let t = t0; t < t1; t += step) {
          const c = Math.round(c0 + k * (t - mid)); let e = 0;
          if (c >= 1 && c < N - 1) { const i = c * sc + t * sa; e = E[i]; if (E[i - sc] > e) e = E[i - sc]; if (E[i + sc] > e) e = E[i + sc]; }
          if (e >= thr) { if (!cur) start = t; cur += step; sum += e; gaps = 0; if (cur > best) { best = cur; bestSum = sum; bs = start; be = t; } }
          else if (cur && ++gaps > 3) { cur = 0; sum = 0; }
        }
        const s = best * Math.min(60, bestSum / (best / step || 1));
        if (s > bScore) { bScore = s; bRun = best; bK = k; bA = bs; bB = be; }
      }
      run[c0] = bRun; kk[c0] = bK; score[c0] = bScore; ra[c0] = bA; rb[c0] = bB;
    }
    return { run, k: kk, score, a: ra, b: rb, mid };
  }
  /** Walk from `from` towards `to` and return the first line whose run is long enough (best of its close neighbours). */
  function pickLine(S, from, to, needRun) {
    const dir = to > from ? 1 : -1;
    for (let c = from; c !== to; c += dir) {
      if (S.run[c] < needRun) continue;
      let best = c;
      for (let j = 1; j <= 5; j++) { const d = c + j * dir; if (d === to || d < 0 || d >= S.run.length) break; if (S.score[d] > S.score[best]) best = d; }
      return { c: best, k: S.k[best], a: S.a[best], b: S.b[best], mid: S.mid };
    }
    return null;
  }
  /** Sub-pixel refit of a picked line to the evidence ridge. Returns a point+direction line. */
  function refineLine(E, w, h, vertical, ln, thr) {
    const sc = vertical ? 1 : w, sa = vertical ? w : 1, N = vertical ? w : h, pts = [];
    for (let t = ln.a; t <= ln.b; t += 2) {
      const c = Math.round(ln.c + ln.k * (t - ln.mid)); let sw = 0, sx = 0;
      for (let d = -3; d <= 3; d++) { const cc = c + d; if (cc < 0 || cc >= N) continue; const e = E[cc * sc + t * sa]; if (e >= thr * 0.6) { sw += e; sx += e * cc; } }
      if (sw) { const cc = sx / sw + 0.5; pts.push(vertical ? { x: cc, y: t + 0.5 } : { x: t + 0.5, y: cc }); }
    }
    const base = vertical ? { x: ln.c + 0.5, y: ln.mid, dx: ln.k, dy: 1 } : { x: ln.mid, y: ln.c + 0.5, dx: 1, dy: ln.k };
    if (pts.length < 8) return base;
    let L = fitLine(pts); const kept = pts.filter(p => lineDist(L, p) <= 1.5);
    if (kept.length >= 8) L = fitLine(kept);
    return L;
  }

  /** Returns { quad: [TL,TR,BR,BL] in px | null, hint: ''|'none'|'small', sides: found count }.
      mode 'single': the page under the frame centre (gutter is a border). 'spread': both pages (gutter ignored). */
  function detectQuad(white, w, h, mode) {
    const n = w * h, r = Math.max(2, Math.round(Math.max(w, h) / 64));
    const a = new Uint8Array(n), closed = new Uint8Array(n);
    morph(white, a, w, h, r, true); morph(a, closed, w, h, r, false); // text removed, page outline kept
    const hist = new Uint32Array(256); for (let i = 0; i < n; i += 3) hist[closed[i]]++;
    let lo = 0, hi = 255, acc = 0; const tot = Math.ceil(n / 3);
    for (let i = 0; i < 256; i++) { acc += hist[i]; if (acc >= tot * 0.03) { lo = i; break; } }
    acc = 0; for (let i = 255; i >= 0; i--) { acc += hist[i]; if (acc >= tot * 0.03) { hi = i; break; } }
    if (hi - lo < 25) return { quad: null, hint: 'none', sides: 0 };
    const gain = 200 / (hi - lo), spread = mode === 'spread', thr = spread ? 26 : 13;
    const cx = w >> 1, cy = h >> 1;

    const Ev = evidence(closed, white, w, h, true, gain, !spread);
    const Sv = scanLines(Ev, w, h, true, thr, 2, h - 2);
    const minX = Math.round(w * 0.07), needV = h * 0.38;
    const left = pickLine(Sv, cx - minX, 2, needV), right = pickLine(Sv, cx + minX, w - 3, needV);
    const xl = left ? Math.max(0, left.c) : 0, xr = right ? Math.min(w - 1, right.c) : w - 1;

    const Eh = evidence(closed, white, w, h, false, gain, !spread);
    const Sh = scanLines(Eh, w, h, false, thr, Math.max(2, xl + 3), Math.min(w - 2, xr - 3));
    const minY = Math.round(h * 0.07), needH = (xr - xl) * 0.42;
    const top = pickLine(Sh, cy - minY, 2, needH), bottom = pickLine(Sh, cy + minY, h - 3, needH);

    const sides = (left ? 1 : 0) + (right ? 1 : 0) + (top ? 1 : 0) + (bottom ? 1 : 0);
    if (sides < 2 || (!left && !right) || (!top && !bottom)) return { quad: null, hint: 'none', sides };
    const LL = left ? refineLine(Ev, w, h, true, left, thr) : { x: 0, y: 0, dx: 0, dy: 1 };
    const LR = right ? refineLine(Ev, w, h, true, right, thr) : { x: w, y: 0, dx: 0, dy: 1 };
    const LT = top ? refineLine(Eh, w, h, false, top, thr) : { x: 0, y: 0, dx: 1, dy: 0 };
    const LB = bottom ? refineLine(Eh, w, h, false, bottom, thr) : { x: 0, y: h, dx: 1, dy: 0 };
    let q = [intersect(LL, LT), intersect(LR, LT), intersect(LR, LB), intersect(LL, LB)];
    if (q.some(p => !p)) return { quad: null, hint: 'none', sides };
    q = q.map(p => ({ x: Math.min(w, Math.max(0, p.x)), y: Math.min(h, Math.max(0, p.y)) }));

    const qa = polyArea(q);
    if (qa < 0.12 * n) return { quad: null, hint: 'small', sides };
    for (let i = 0; i < 4; i++) {
      const p = q[i], a1 = q[(i + 3) % 4], b1 = q[(i + 1) % 4];
      const ang = Math.abs(Math.atan2(cross(p, a1, b1), (a1.x - p.x) * (b1.x - p.x) + (a1.y - p.y) * (b1.y - p.y))) * 180 / Math.PI;
      if (ang < 55 || ang > 125) return { quad: null, hint: 'none', sides };
    }
    const mx = (q[0].x + q[1].x + q[2].x + q[3].x) / 4, my = (q[0].y + q[1].y + q[2].y + q[3].y) / 4;
    q = q.map(p => ({ x: p.x + (mx - p.x) * 0.006, y: p.y + (my - p.y) * 0.006 })); // tiny inset: no border sliver in the crop
    return { quad: q, hint: '', sides };
  }

  root.Vision = { acutance, tileGray, sharpGrid, homography, quadMap, quadSize, detectQuad, percentile };
})(typeof self !== 'undefined' ? self : this);
