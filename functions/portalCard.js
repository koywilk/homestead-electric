// v789 — the portal link's preview card WITH the builder's logo
// (Koy 2026-12-11: "also can we put the companys logo on that preview text as
// well? like homestead x Robisons logo"). gcPortalCardImage draws a 1200x630
// PNG: assets/og-card-base.png (blue, white Homestead logo, "×", the
// "Plans · Questions · Updates" line, all pre-drawn so no fonts are needed on
// the server) with the link's own logo set in the right-hand box.
//
// A logo is drawn as it is, never recolored: a dark logo on a see-through
// background gets a white rounded panel behind it (it would vanish on blue);
// a light one (Robison's cream script) sits straight on the blue; a logo with
// its own solid background is placed as it is. Any failure → null, and the
// caller sends the plain Homestead card instead.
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

// How to draw a logo, from its raw RGBA pixels: "panel" (dark on see-through,
// white panel behind), "plain" (light on see-through, straight on blue) or
// "solid" (no see-through area, its own background). Pure, for the gate.
function logoStyleFor(rgba, channels) {
  const ch = channels || 4;
  let seen = 0, clear = 0, lumSum = 0, wSum = 0;
  for (let i = 0; i + ch - 1 < rgba.length; i += ch) {
    seen++;
    const a = ch === 4 ? rgba[i + 3] : 255;
    if (a < 16) { clear++; continue; }
    const lum = (0.2126 * rgba[i] + 0.7152 * rgba[i + 1] + 0.0722 * rgba[i + 2]) / 255;
    lumSum += lum * a; wSum += a;
  }
  if (!seen || !wSum) return "panel";
  if (clear / seen < 0.02) return "solid";
  return lumSum / wSum > 0.62 ? "plain" : "panel";
}

async function drawCard(logoBuf) {
  const sharp = require("sharp");
  const boxW = BOX.x1 - BOX.x0, boxH = BOX.y1 - BOX.y0;
  const logo = await sharp(logoBuf, { limitInputPixels: 40e6 })
    .rotate()
    .resize({ width: boxW - 2 * PAD, height: boxH - 2 * PAD, fit: "inside", withoutEnlargement: false })
    .ensureAlpha()
    .png()
    .toBuffer({ resolveWithObject: true });
  const raw = await sharp(logo.data).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const style = logoStyleFor(raw.data, raw.info.channels);
  const lw = logo.info.width, lh = logo.info.height;
  const layers = [];
  if (style === "panel") {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + boxW + '" height="' + boxH + '"><rect width="' + boxW + '" height="' + boxH + '" rx="28" ry="28" fill="#ffffff"/></svg>';
    layers.push({ input: Buffer.from(svg), left: BOX.x0, top: BOX.y0 });
  }
  layers.push({ input: logo.data, left: BOX.x0 + Math.round((boxW - lw) / 2), top: BOX.y0 + Math.round((boxH - lh) / 2) });
  return sharp(BASE).composite(layers).png({ compressionLevel: 9 }).toBuffer();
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

module.exports = { logoFetchUrl, logoStyleFor, drawCard, cardFor, BOX };
