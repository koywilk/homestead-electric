// 2026-12-17, functions only (Koy, 1331 Becker's 261 MB design package: "How about you just make it so you can
// use the split tool? I've told you so many times I want you to be able to do everything in FieldInk."):
// cut one big PDF into parts under a size, in page order, the way FieldInk's Split makes new plans
// from a set's pages. Pure engine (pdf-lib only): the duetSplit function reads the file from Drive,
// calls planParts / buildParts, and saves each part beside the original. Never edits or deletes it.
// pdf-lib is required on first use: the app's gate tests load functions/index.js before functions/ has its packages.
const pdfLib = () => require("pdf-lib");

const MB = 1024 * 1024;
const MIN_PART_MB = 10, MAX_PART_MB = 140, DEFAULT_PART_MB = 100;   // pins and page pictures take 400 MB since connector v0.56.0; 100 MB parts keep every tool fast

function partLimitMB(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(MIN_PART_MB, Math.min(MAX_PART_MB, Math.round(n))) : DEFAULT_PART_MB;
}

async function loadPdf(bytes) {
  return pdfLib().PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
}

async function savePages(src, idx) {
  const out = await pdfLib().PDFDocument.create();
  const pages = await out.copyPages(src, idx);
  pages.forEach((p) => out.addPage(p));
  return out.save({ useObjectStreams: true });
}

// Each page's own size (saved alone), then pages grouped in order so each group stays under the limit.
// A page bigger than the limit on its own gets a part to itself (flagged).
async function planParts(src, limitMB) {
  const limit = partLimitMB(limitMB) * MB;
  const n = src.getPageCount();
  const sizes = [];
  for (let i = 0; i < n; i++) sizes.push((await savePages(src, [i])).byteLength);   // eslint-disable-line no-await-in-loop
  const parts = [];
  let cur = [], sum = 0;
  for (let i = 0; i < n; i++) {
    if (cur.length && sum + sizes[i] > limit * 0.95) { parts.push(cur); cur = []; sum = 0; }
    cur.push(i); sum += sizes[i];
  }
  if (cur.length) parts.push(cur);
  return parts.map((idx) => ({ first: idx[0] + 1, last: idx[idx.length - 1] + 1, pages: idx.length, estMB: Math.round((idx.reduce((s, i) => s + sizes[i], 0) / MB) * 10) / 10, overLimit: idx.length === 1 && sizes[idx[0]] > limit }));
}

function nameFor(fileName, i, of, p) {
  const stem = String(fileName || "plan").replace(/\.pdf$/i, "").trim() || "plan";
  return `${stem} - part ${i + 1} of ${of} (pages ${p.first}-${p.last}).pdf`;
}

async function buildPart(src, p) {
  const idx = [];
  for (let k = p.first - 1; k < p.last; k++) idx.push(k);
  return savePages(src, idx);
}

module.exports = { loadPdf, planParts, buildPart, nameFor, partLimitMB, MIN_PART_MB, MAX_PART_MB, DEFAULT_PART_MB };
