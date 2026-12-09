// v771 (Koy 2026-12-09, voice): files on the builder and design portals open
// full screen inside the portal (pinch zoom, Download, an X to close) instead of
// a new browser tab. PDFs are drawn with pdf.js, loaded only when a PDF is
// opened, one page at a time as it scrolls into view, each page turned into a
// JPEG so a 40-sheet plan set doesn't hold 40 big canvases in a phone's memory.
// Same pdfjs-dist line as FieldInk (3.11.174, legacy build for older Safari).

let _lib = null;
async function lib() {
  if (_lib) return _lib;
  const m = await import(/* webpackChunkName: "pdfjs" */ "pdfjs-dist/legacy/build/pdf");
  const L = m && m.getDocument ? m : (m && m.default) || m;
  L.GlobalWorkerOptions.workerSrc = new URL("pdfjs-dist/legacy/build/pdf.worker.min.js", import.meta.url).toString();
  _lib = L;
  return L;
}

// → the pdf.js document (call .destroy() when done).
export async function openPdf(url) {
  const L = await lib();
  return L.getDocument({ url, withCredentials: false, isEvalSupported: false }).promise;
}

// Page n's size at scale 1 (points), for the placeholder before it is drawn.
export async function pageSize(pdf, n) {
  const page = await pdf.getPage(n);
  const vp = page.getViewport({ scale: 1 });
  return { w: vp.width, h: vp.height };
}

// Page n drawn about `targetPx` wide (capped near 12 million pixels, about a
// 4200 × 2800 sheet), as a JPEG object URL. Caller revokes it.
export async function renderPage(pdf, n, targetPx) {
  const page = await pdf.getPage(n);
  const vp1 = page.getViewport({ scale: 1 });
  let scale = Math.max(0.5, targetPx / vp1.width);
  const maxPx = 12000000;
  if (vp1.width * vp1.height * scale * scale > maxPx) scale = Math.sqrt(maxPx / (vp1.width * vp1.height));
  const vp = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.floor(vp.width);
  canvas.height = Math.floor(vp.height);
  const ctx = canvas.getContext("2d", { alpha: false });
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport: vp }).promise;
  const blob = await new Promise((res) => canvas.toBlob(res, "image/jpeg", 0.85));
  canvas.width = 0; canvas.height = 0;   // free the canvas memory now (Safari keeps it otherwise)
  try { page.cleanup(); } catch (e) {}
  return blob ? URL.createObjectURL(blob) : "";
}
