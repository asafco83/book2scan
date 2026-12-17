// Minimal PDF writer: embeds the page JPEGs byte-for-byte (no recompression).
// Built as a Blob of Blobs, so a 300-page book is never held in memory at once.

/** pages: [{ blob (JPEG), w, h }] → Blob(application/pdf) */
export function buildPdf(title, pages) {
  const parts = [], offsets = [];
  let pos = 0;
  const push = (p) => {
    if (typeof p === 'string') { for (let i = 0; i < p.length; i++) if (p.charCodeAt(i) > 126) throw new Error('non-ascii in pdf'); pos += p.length; }
    else pos += p.size ?? p.byteLength;
    parts.push(p);
  };
  const obj = (n, body) => { offsets[n] = pos; push(`${n} 0 obj\n${body}\nendobj\n`); };

  push('%PDF-1.4\n');
  push(new Uint8Array([0x25, 0xE2, 0xE3, 0xCF, 0xD3, 0x0A]));

  const n = pages.length, kids = pages.map((_, i) => `${4 + i * 3} 0 R`).join(' ');
  obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  obj(2, `<< /Type /Pages /Count ${n} /Kids [${kids}] >>`);
  let hex = 'FEFF';
  for (let i = 0; i < title.length; i++) hex += title.charCodeAt(i).toString(16).padStart(4, '0').toUpperCase();
  obj(3, `<< /Title <${hex}> /Producer (book2scan) >>`);

  pages.forEach((p, i) => {
    const base = 4 + i * 3, k = 720 / Math.max(p.w, p.h); // long side = 10 in
    const pw = (p.w * k).toFixed(2), ph = (p.h * k).toFixed(2);
    const content = `q ${pw} 0 0 ${ph} 0 0 cm /Im0 Do Q`;
    obj(base, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pw} ${ph}] /Resources << /XObject << /Im0 ${base + 2} 0 R >> >> /Contents ${base + 1} 0 R >>`);
    obj(base + 1, `<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    offsets[base + 2] = pos;
    push(`${base + 2} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${p.w} /Height ${p.h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${p.blob.size} >>\nstream\n`);
    push(p.blob);
    push('\nendstream\nendobj\n');
  });

  const count = 4 + n * 3, xref = pos;
  let x = `xref\n0 ${count}\n0000000000 65535 f \n`;
  for (let i = 1; i < count; i++) x += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  push(x);
  push(`trailer\n<< /Size ${count} /Root 1 0 R /Info 3 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return new Blob(parts, { type: 'application/pdf' });
}
