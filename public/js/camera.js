// book2scan camera: opens the rear camera at the highest resolution the browser exposes
// and surfaces every control the device reports (zoom, torch, focus, exposure, …).

export const DEMO = new URLSearchParams(location.search).has('demo');
const WARP = new URLSearchParams(location.search).get('demo') === 'warp'; // skewed text + curved page, to exercise deskew/dewarp

const NUMERIC = [
  ['zoom', 'Zoom'], ['exposureCompensation', 'Exposure'], ['focusDistance', 'Focus distance'],
  ['colorTemperature', 'White balance (K)'], ['iso', 'ISO'], ['exposureTime', 'Shutter time'],
  ['brightness', 'Brightness'], ['contrast', 'Contrast'], ['saturation', 'Saturation'], ['sharpness', 'Sharpening'],
];
const MODES = [['focusMode', 'Focus'], ['exposureMode', 'Exposure mode'], ['whiteBalanceMode', 'White balance']];

export class Camera {
  constructor(video) { this.video = video; this.stream = null; this.track = null; this.demo = null; }

  async start(deviceId) {
    this.stop();
    if (DEMO) { this.demo = makeDemo(); this.stream = this.demo.stream; }
    else {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('Camera access needs HTTPS. Open the app from its https:// address in Safari.');
      const size = { width: { ideal: 4096 }, height: { ideal: 3072 } };
      const tryGet = (v) => navigator.mediaDevices.getUserMedia({ audio: false, video: v });
      try {
        this.stream = await tryGet(deviceId ? { deviceId: { exact: deviceId }, ...size } : { facingMode: { ideal: 'environment' }, ...size });
      } catch (e) {
        if (e.name === 'NotAllowedError' || e.name === 'SecurityError') throw new Error('Camera permission was denied. Allow camera access for this site in Settings → Safari → Camera.');
        this.stream = await tryGet({ facingMode: { ideal: 'environment' } }); // unknown device id / constraints
      }
    }
    this.track = this.stream.getVideoTracks()[0];
    // Push to the largest frame the camera reports.
    try {
      const c = this.track.getCapabilities?.(), s = this.track.getSettings();
      if (c?.width?.max && c?.height?.max && c.width.max * c.height.max > (s.width || 0) * (s.height || 0)) {
        await this.track.applyConstraints({ width: { ideal: c.width.max }, height: { ideal: c.height.max } });
      }
    } catch { /* keep what we got */ }
    try { if (this.caps().focusMode?.includes('continuous')) await this.set('focusMode', 'continuous'); } catch { /* optional */ }
    const v = this.video;
    v.srcObject = this.stream;
    await v.play().catch(() => {});
    if (!v.videoWidth) await new Promise(r => { v.addEventListener('loadedmetadata', r, { once: true }); setTimeout(r, 3000); });
  }

  stop() {
    this.demo?.stop(); this.demo = null;
    this.stream?.getTracks().forEach(t => t.stop());
    this.stream = this.track = null;
    this.video.srcObject = null;
  }

  get active() { return !!this.track && this.track.readyState === 'live'; }
  caps() { try { return this.track?.getCapabilities?.() || {}; } catch { return {}; } }
  settings() { try { return this.track?.getSettings?.() || {}; } catch { return {}; } }
  set(prop, value) { return this.track.applyConstraints({ advanced: [{ [prop]: value }] }); }

  /** Controls this device actually supports, ready for building UI. */
  controls() {
    const c = this.caps(), s = this.settings(), out = [];
    if (c.torch) out.push({ kind: 'toggle', prop: 'torch', label: 'Torch', value: !!s.torch });
    for (const [prop, label] of MODES) if (Array.isArray(c[prop]) && c[prop].length > 1) out.push({ kind: 'mode', prop, label, options: c[prop], value: s[prop] });
    for (const [prop, label] of NUMERIC) {
      const r = c[prop];
      if (r && typeof r.min === 'number' && r.max > r.min) out.push({ kind: 'range', prop, label, min: r.min, max: r.max, step: r.step || (r.max - r.min) / 100, value: s[prop] ?? r.min });
    }
    return out;
  }

  /** Tap-to-focus at normalised (x,y), where the device supports it. */
  async focusAt(x, y) {
    const c = this.caps(), adv = {};
    if ('pointsOfInterest' in c) adv.pointsOfInterest = [{ x, y }];
    if (c.focusMode?.includes('single-shot')) adv.focusMode = 'single-shot';
    else if (c.focusMode?.includes('continuous')) adv.focusMode = 'continuous';
    if (!Object.keys(adv).length) return false;
    try { await this.track.applyConstraints({ advanced: [adv] }); return true; } catch { return false; }
  }

  static async devices() {
    try { return (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput' && d.deviceId); }
    catch { return []; }
  }
}

/* ---------------------------------------------------------------------------
   ?demo — a simulated camera (a book page on a desk that drifts, turns pages and
   goes out of focus) so the full scan loop can be exercised without a camera.
   --------------------------------------------------------------------------- */
function makeDemo() {
  const W = 2560, H = 1440, c = document.createElement('canvas'); c.width = W; c.height = H;
  const x = c.getContext('2d'), page = document.createElement('canvas'); page.width = 900; page.height = 1240;
  const words = 'the quick brown fox jumps over a lazy dog while seven wizards quietly judge packed boxes of liquor and vexed nymphs'.split(' ');
  let pageNo = 0, t0 = performance.now();
  const drawPage = () => {
    const p = page.getContext('2d'); pageNo++;
    const g = p.createLinearGradient(0, 0, 900, 0); g.addColorStop(0, '#cfc8b8'); g.addColorStop(0.12, '#efe9da'); g.addColorStop(1, '#f4efe2');
    p.fillStyle = g; p.fillRect(0, 0, 900, 1240);
    p.save(); if (WARP) { p.translate(450, 620); p.rotate(0.03); p.translate(-450, -620); }
    p.fillStyle = '#1c1b19'; p.font = 'bold 34px Georgia'; p.fillText('Chapter ' + pageNo, 90, 120);
    p.font = '19px Georgia';
    let seed = pageNo * 7919; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let ly = 180; ly < 1120; ly += 30) { let line = ''; while (line.length < 74) line += words[(rnd() * words.length) | 0] + ' '; p.fillText(line.slice(0, 76), 90, ly); }
    p.font = '16px Georgia'; p.fillText(String(pageNo), 440, 1180); p.restore();
  };
  drawPage();
  const frame = () => {
    const t = (performance.now() - t0) / 1000, cyc = t % 9;
    x.filter = 'none'; x.setTransform(1, 0, 0, 1, 0, 0);
    x.fillStyle = '#3a2a1e'; x.fillRect(0, 0, W, H);
    x.fillStyle = '#33241a'; for (let i = 0; i < 12; i++) x.fillRect(0, i * 130 + 20, W, 6);
    if (cyc < 0.05 && t > 1 && frame.last !== Math.floor(t / 9)) { frame.last = Math.floor(t / 9); drawPage(); }
    const blur = cyc < 2 ? (2 - cyc) * 2.5 : 0;            // "refocus" after each page turn
    const jit = cyc < 1 ? 14 : 0.6;                         // hand movement
    x.translate(W / 2 + Math.sin(t * 5) * jit, H / 2 + Math.cos(t * 4) * jit);
    x.transform(1, 0.03, -0.05, 1, 0, 0); x.rotate(0.06 + Math.sin(t / 3) * 0.004);
    if (blur > 0.2) x.filter = `blur(${blur.toFixed(1)}px)`;
    if (WARP) { for (let sx = 0; sx < 900; sx += 2) x.drawImage(page, sx, 0, 2, 1240, sx - 450, -620 + Math.round(22 * Math.sin(Math.PI * sx / 900) ** 2 * (sx < 450 ? 1 : 0.2)), 2, 1240); }
    else x.drawImage(page, -450, -620);
    x.filter = 'none';
    if (cyc < 0.8) { x.setTransform(1, 0, 0, 1, 0, 0); x.fillStyle = '#c9a383'; x.fillRect(W * (1 - cyc / 0.8) - 300, 200, 700, 1000); } // the "hand"
  };
  frame(); const timer = setInterval(frame, 40);
  return { stream: c.captureStream(25), stop: () => clearInterval(timer) };
}
