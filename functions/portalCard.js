// v789 — the portal link's preview card WITH the builder's logo
// (Koy 2026-12-11: "also can we put the companys logo on that preview text as
// well? like homestead x Robisons logo"). gcPortalCardImage draws a 1200x630
// PNG: assets/og-card-base.png (blue, white Homestead logo, "×", the
// "Plans · Questions · Updates" line, all pre-drawn so no fonts are needed on
// the server) with the link's own logo set in the right-hand box.
//
// v790: the logo is drawn in see-through white like the longhorn (whiteMask).
// Any failure → null, and the caller sends the plain Homestead card instead.
const path = require("path");

const BASE = path.join(__dirname, "assets", "og-card-base.png");
const BOX = { x0: 660, y0: 120, x1: 1120, y1: 420 };   // keep in step with the base image
const PAD = 30;
const MAX_LOGO_BYTES = 3 * 1024 * 1024;
const SITE = "https://homestead-electric.vercel.app";

// The logo's address to fetch: an https URL as stored, or a bundled asset path
// ("/gc-logo-robison.png") on the site. Anything else → "".
function logoFetchUrl(logoUrl) {
  const s = String(logoUrl || "").trim();
  if (/^https:\/\//i.test(s)) return s;
  if (/^\/[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(s)) return SITE + s;
  return "";
}

// v790 (Koy 2026-12-11: "make all of the logos like a see-through white logo,
// like the Homestead one is, so it's matching"): every logo is drawn as a
// white shape on the blue, the way the longhorn is. Pure, for the gate: takes
// raw RGBA pixels, returns new RGBA pixels, all white, with only the alpha
// carrying the logo.
//  - A logo with a see-through background keeps its own shape (its alpha).
//  - A logo on a solid background (a JPEG, a white box): the background colour
//    is read from the four corners and becomes see-through; everything that
//    differs from it becomes white, with soft edges.
function whiteMask(rgba, width, height) {
  const n = width * height;
  let clear = 0;
  for (let i = 0; i < n; i++) if (rgba[i * 4 + 3] < 16) clear++;
  const out = new Uint8Array(n * 4);
  if (n && clear / n >= 0.02) {
    for (let i = 0; i < n; i++) { out[i * 4] = out[i * 4 + 1] = out[i * 4 + 2] = 255; out[i * 4 + 3] = rgba[i * 4 + 3]; }
    return out;
  }
  // the background: the average of a small patch in each corner
  const k = Math.max(1, Math.min(4, Math.floor(Math.min(width, height) / 10)));
  let r = 0, g = 0, b = 0, c = 0;
  [[0, 0], [width - k, 0], [0, height - k], [width - k, height - k]].forEach(([x0, y0]) => {
    for (let y = y0; y < y0 + k; y++) for (let x = x0; x < x0 + k; x++) {
      const i = (y * width + x) * 4; r += rgba[i]; g += rgba[i + 1]; b += rgba[i + 2]; c++;
    }
  });
  r /= c; g /= c; b /= c;
  for (let i = 0; i < n; i++) {
    const dr = rgba[i * 4] - r, dg = rgba[i * 4 + 1] - g, db = rgba[i * 4 + 2] - b;
    const d = Math.sqrt(dr * dr + dg * dg + db * db) / 441.7;
    const a = Math.max(0, Math.min(1, (d - 0.08) / 0.22));
    out[i * 4] = out[i * 4 + 1] = out[i * 4 + 2] = 255;
    out[i * 4 + 3] = Math.round(a * 255);
  }
  return out;
}

async function drawCard(logoBuf) {
  const sharp = require("sharp");
  const boxW = BOX.x1 - BOX.x0, boxH = BOX.y1 - BOX.y0;
  const src = await sharp(logoBuf, { limitInputPixels: 40e6 })
    .rotate()
    .resize({ width: 1400, height: 1400, fit: "inside", withoutEnlargement: true })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const w = src.info.width, h = src.info.height;
  const white = whiteMask(src.data, w, h);
  const logo = await sharp(Buffer.from(white), { raw: { width: w, height: h, channels: 4 } })
    .trim({ threshold: 1 })
    .resize({ width: boxW - 2 * PAD, height: boxH - 2 * PAD, fit: "inside" })
    .png()
    .toBuffer({ resolveWithObject: true });
  const lw = logo.info.width, lh = logo.info.height;
  return sharp(BASE).composite([{ input: logo.data, left: BOX.x0 + Math.round((boxW - lw) / 2), top: BOX.y0 + Math.round((boxH - lh) / 2) }])
    .png({ compressionLevel: 9 }).toBuffer();
}

// Fetch + draw. Returns a PNG buffer or null (no logo, too big, not an image,
// slow server …).
async function cardFor(logoUrl) {
  const url = logoFetchUrl(logoUrl);
  if (!url) return null;
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 6000);
    let r;
    try { r = await fetch(url, { signal: ctl.signal, redirect: "follow" }); } finally { clearTimeout(timer); }
    if (!r || !r.ok) return null;
    const len = Number(r.headers.get("content-length") || 0);
    if (len > MAX_LOGO_BYTES) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    if (!buf.length || buf.length > MAX_LOGO_BYTES) return null;
    return await drawCard(buf);
  } catch (e) {
    return null;
  }
}

module.exports = { logoFetchUrl, whiteMask, drawCard, cardFor, BOX };
