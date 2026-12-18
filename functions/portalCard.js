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
//  - A logo on a solid background (a JPEG, a white box), even a box pasted
//    inside a see-through picture (v791: Aspen Lane's green leaf showed on a
//    white square): the box's edge colour becomes see-through; everything that
//    differs from it becomes white, with soft edges.
function whiteMask(rgba, width, height) {
  const n = width * height;
  let clear = 0;
  for (let i = 0; i < n; i++) if (rgba[i * 4 + 3] < 16) clear++;
  const out = new Uint8Array(n * 4);
  // The box to look for a background in: the whole picture, or, on a
  // see-through canvas, the part that isn't see-through (a logo pasted on a
  // white or colored box inside a transparent picture).
  let x0 = 0, y0 = 0, x1 = width - 1, y1 = height - 1;
  if (n && clear / n >= 0.02) {
    x0 = width; y0 = height; x1 = -1; y1 = -1;
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (rgba[(y * width + x) * 4 + 3] >= 16) {
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
  }
  // Read the box's edge. If most of it is solid and one colour, that colour is
  // a background to take out; otherwise the logo already sits on see-through.
  let r = 0, g = 0, b = 0, c = 0, edge = 0;
  const edgePx = [];
  if (x1 >= x0 && y1 >= y0) {
    const stepX = Math.max(1, Math.floor((x1 - x0) / 60)), stepY = Math.max(1, Math.floor((y1 - y0) / 60));
    for (let x = x0; x <= x1; x += stepX) { edgePx.push((y0 * width + x) * 4, (y1 * width + x) * 4); }
    for (let y = y0; y <= y1; y += stepY) { edgePx.push((y * width + x0) * 4, (y * width + x1) * 4); }
  }
  edgePx.forEach((i) => { edge++; if (rgba[i + 3] >= 200) { r += rgba[i]; g += rgba[i + 1]; b += rgba[i + 2]; c++; } });
  let solidBg = false;
  if (c && c / edge >= 0.6) {
    r /= c; g /= c; b /= c;
    let near = 0;
    edgePx.forEach((i) => { if (rgba[i + 3] >= 200) { const d = Math.abs(rgba[i] - r) + Math.abs(rgba[i + 1] - g) + Math.abs(rgba[i + 2] - b); if (d < 60) near++; } });
    // a box only when its edge is nearly all solid, and something inside it
    // differs from the edge colour (else the "box" is the logo itself)
    let differ = 0, area = 0;
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const i = (y * width + x) * 4; area++;
      if (rgba[i + 3] >= 128 && Math.abs(rgba[i] - r) + Math.abs(rgba[i + 1] - g) + Math.abs(rgba[i + 2] - b) >= 90) differ++;
    }
    solidBg = near / c >= 0.8 && c / edge >= 0.9 && differ / area >= 0.01;
  }
  // A round or rounded plate on a see-through picture (an app icon, a
  // favicon): the opaque pixels along the see-through edge are all one colour,
  // the plate fills most of its box, and a good part inside differs from it.
  if (!solidBg && n && clear / n >= 0.02 && x1 >= x0) {
    let br = 0, bg2 = 0, bb = 0, bc = 0, opaqueIn = 0;
    const bnd = [];
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const i = (y * width + x) * 4;
      if (rgba[i + 3] < 200) continue;
      opaqueIn++;
      const nb = [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]].some(([xx, yy]) => xx < 0 || yy < 0 || xx >= width || yy >= height || rgba[(yy * width + xx) * 4 + 3] < 16);
      if (nb) { bnd.push(i); br += rgba[i]; bg2 += rgba[i + 1]; bb += rgba[i + 2]; bc++; }
    }
    const area2 = (x1 - x0 + 1) * (y1 - y0 + 1);
    if (bc >= 8 && opaqueIn / area2 >= 0.75) {
      br /= bc; bg2 /= bc; bb /= bc;
      let near2 = 0; bnd.forEach((i) => { if (Math.abs(rgba[i] - br) + Math.abs(rgba[i + 1] - bg2) + Math.abs(rgba[i + 2] - bb) < 60) near2++; });
      let differ2 = 0;
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        const i = (y * width + x) * 4;
        if (rgba[i + 3] >= 128 && Math.abs(rgba[i] - br) + Math.abs(rgba[i + 1] - bg2) + Math.abs(rgba[i + 2] - bb) >= 90) differ2++;
      }
      if (near2 / bc >= 0.85 && differ2 / area2 >= 0.06) { solidBg = true; r = br; g = bg2; b = bb; }
    }
  }
  // v810 (Koy 2026-12-15: "fix Rakks logo on the live link text preview"):
  // Rakk Construction's logo runs off the sides of its white box, so only part
  // of the edge is white, no background was found and the whole picture drew
  // as a solid white square. A picture with no see-through part and no
  // background found: the edge's most common colour is the background when it
  // holds at least a third of the edge and enough inside differs from it.
  // Before this, such a picture always came out as a white block.
  if (!solidBg && n && clear / n < 0.02 && edge) {
    const buckets = new Map();
    edgePx.forEach((i) => {
      if (rgba[i + 3] < 200) return;
      const k = (rgba[i] >> 5) * 64 + (rgba[i + 1] >> 5) * 8 + (rgba[i + 2] >> 5);
      const e = buckets.get(k) || { r: 0, g: 0, b: 0, c: 0 };
      e.r += rgba[i]; e.g += rgba[i + 1]; e.b += rgba[i + 2]; e.c++; buckets.set(k, e);
    });
    let top = null;
    buckets.forEach((e) => { if (!top || e.c > top.c) top = e; });
    if (top) {
      const mr = top.r / top.c, mg = top.g / top.c, mb = top.b / top.c;
      let near3 = 0;
      edgePx.forEach((i) => { if (rgba[i + 3] >= 200 && Math.abs(rgba[i] - mr) + Math.abs(rgba[i + 1] - mg) + Math.abs(rgba[i + 2] - mb) < 60) near3++; });
      let differ3 = 0;
      for (let i = 0; i < n; i++) if (rgba[i * 4 + 3] >= 128 && Math.abs(rgba[i * 4] - mr) + Math.abs(rgba[i * 4 + 1] - mg) + Math.abs(rgba[i * 4 + 2] - mb) >= 90) differ3++;
      if (near3 / edge >= 0.35 && differ3 / n >= 0.02 && differ3 / n <= 0.9) { solidBg = true; r = mr; g = mg; b = mb; }
    }
  }
  let alpha = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let a = rgba[i * 4 + 3] / 255;
    if (solidBg) {
      const dr = rgba[i * 4] - r, dg = rgba[i * 4 + 1] - g, db = rgba[i * 4 + 2] - b;
      const d = Math.sqrt(dr * dr + dg * dg + db * db) / 441.7;
      a *= Math.max(0, Math.min(1, (d - 0.08) / 0.22));
    }
    alpha[i] = a;
  }
  // v815: a plate left over once the background is gone (Mark Wintzer's
  // black circle on a light square) is taken out too, so only the logo inside
  // it stays.
  const inner = innerPlate(rgba, width, height, alpha);
  if (inner) alpha = inner;
  for (let i = 0; i < n; i++) {
    out[i * 4] = out[i * 4 + 1] = out[i * 4 + 2] = 255;
    out[i * 4 + 3] = Math.round(alpha[i] * 255);
  }
  return out;
}

// v815 (Koy 2026-12-18: "fix mark wintzer companys logo on the text preview",
// then "it was good now its a white circle again"): Mark Wintzer's logo is a
// white mark on a black circle, and the circle sits on a light square or on
// see-through, depending on which copy their image server hands out. The
// checks above sat right at their limits for it, so the same logo came out as
// the mark one time and a plain white disc the next. Here: once the outer
// background is gone, if what is left is a filled plate (it fills most of its
// box, its rim is one colour, and something inside differs), the plate colour
// is taken out as well and only what is inside it stays. Pure, for the gate:
// takes the pixels and the alpha found so far (0..1), returns new alpha or null.
function innerPlate(rgba, width, height, alpha) {
  const n = width * height;
  if (!n) return null;
  const solid = (i) => alpha[i] >= 0.5;
  let x0 = width, y0 = height, x1 = -1, y1 = -1, count = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (solid(y * width + x)) {
    count++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  if (x1 < x0 || y1 < y0) return null;
  const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
  if (bw < 24 || bh < 24 || count / (bw * bh) < 0.6) return null;   // a thin logo, not a plate
  // The rim, read a few pixels in from the shape's edge (skips soft edges).
  const k = Math.max(2, Math.round(Math.min(bw, bh) / 150));
  const out1 = (x, y) => x < 0 || y < 0 || x >= width || y >= height || !solid(y * width + x);
  const buckets = new Map();
  let rim = 0;
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    const i = y * width + x;
    if (!solid(i)) continue;
    if (!(out1(x - k, y) || out1(x + k, y) || out1(x, y - k) || out1(x, y + k))) continue;
    if (out1(x - 1, y) || out1(x + 1, y) || out1(x, y - 1) || out1(x, y + 1)) continue;   // the very edge pixel
    rim++;
    const p = i * 4, key = (rgba[p] >> 5) * 64 + (rgba[p + 1] >> 5) * 8 + (rgba[p + 2] >> 5);
    const e = buckets.get(key) || { r: 0, g: 0, b: 0, c: 0 };
    e.r += rgba[p]; e.g += rgba[p + 1]; e.b += rgba[p + 2]; e.c++; buckets.set(key, e);
  }
  let top = null;
  buckets.forEach((e) => { if (!top || e.c > top.c) top = e; });
  if (!top || rim < 16 || top.c / rim < 0.75) return null;
  const pr = top.r / top.c, pg = top.g / top.c, pb = top.b / top.c;
  // Each row's span of plate-coloured pixels, pulled in by k so the soft rim
  // never draws as a ring.
  const near = (p) => Math.abs(rgba[p] - pr) + Math.abs(rgba[p + 1] - pg) + Math.abs(rgba[p + 2] - pb) < 60;
  const spanL = new Int32Array(height).fill(-1), spanR = new Int32Array(height).fill(-1);
  let plateCount = 0;
  for (let y = y0; y <= y1; y++) {
    let l = -1, rr = -1;
    for (let x = x0; x <= x1; x++) {
      const i = y * width + x;
      if (alpha[i] >= 0.5 && near(i * 4)) { if (l < 0) l = x; rr = x; plateCount++; }
    }
    if (l >= 0 && rr - l > 2 * k) { spanL[y] = l + k; spanR[y] = rr - k; }
  }
  // Something inside must differ from the plate (a mark, words), else the
  // "plate" is the logo itself.
  let differ = 0, inside = 0;
  for (let y = y0; y <= y1; y++) {
    if (spanL[y] < 0) continue;
    for (let x = spanL[y]; x <= spanR[y]; x++) {
      const p = (y * width + x) * 4;
      inside++;
      if (rgba[p + 3] >= 128 && Math.abs(rgba[p] - pr) + Math.abs(rgba[p + 1] - pg) + Math.abs(rgba[p + 2] - pb) >= 90) differ++;
    }
  }
  if (!inside || plateCount / (bw * bh) < 0.4 || differ / inside < 0.02 || differ / inside > 0.6) return null;
  const res = new Float32Array(n);
  for (let y = 0; y < height; y++) {
    if (spanL[y] < 0) continue;
    for (let x = spanL[y]; x <= spanR[y]; x++) {
      const i = y * width + x, p = i * 4;
      const dr = rgba[p] - pr, dg = rgba[p + 1] - pg, db = rgba[p + 2] - pb;
      const d = Math.sqrt(dr * dr + dg * dg + db * db) / 441.7;
      res[i] = (rgba[p + 3] / 255) * Math.max(0, Math.min(1, (d - 0.08) / 0.22));
    }
  }
  return res;
}

// v815: a white logo that is just a filled shape (a disc, a block) carries
// no mark at all; Koy saw Mark Wintzer's as a blank white circle. Such a result
// counts as a failed try, so the next try or the plain Homestead card is used
// instead. Pure, for the gate: white RGBA from whiteMask → true when the solid
// part fills most of its own box.
function isPlainShape(white, width, height) {
  let x0 = width, y0 = height, x1 = -1, y1 = -1, solid = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (white[(y * width + x) * 4 + 3] >= 128) {
    solid++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  if (x1 < x0) return true;   // nothing left at all
  return solid / ((x1 - x0 + 1) * (y1 - y0 + 1)) >= 0.7;
}

// A .ico holds several pictures; modern ones are PNGs inside. Take the biggest
// PNG; a .ico with only old bitmap pictures → null (the plain card). Pure.
function pngFromIco(buf) {
  if (!buf || buf.length < 22 || buf.readUInt16LE(0) !== 0 || buf.readUInt16LE(2) !== 1) return buf;
  const count = buf.readUInt16LE(4);
  let best = null, bestSize = -1;
  for (let k = 0; k < count && 6 + 16 * (k + 1) <= buf.length; k++) {
    const e = 6 + 16 * k;
    const w = buf[e] || 256, size = buf.readUInt32LE(e + 8), off = buf.readUInt32LE(e + 12);
    if (off + size > buf.length || size < 8) continue;
    const isPng = buf[off] === 0x89 && buf[off + 1] === 0x50 && buf[off + 2] === 0x4e && buf[off + 3] === 0x47;
    if (isPng && w > bestSize) { best = buf.subarray(off, off + size); bestSize = w; }
  }
  return best;
}

// The logo as a trimmed white shape (PNG buffer + size), ready to place.
async function whiteLogo(logoBuf) {
  const sharp = require("sharp");
  logoBuf = pngFromIco(logoBuf);
  if (!logoBuf) throw new Error("ico without png");
  const src = await sharp(logoBuf, { limitInputPixels: 40e6 })
    .rotate()
    .resize({ width: 1400, height: 1400, fit: "inside", withoutEnlargement: true })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const w = src.info.width, h = src.info.height;
  const white = whiteMask(src.data, w, h);
  if (isPlainShape(white, w, h)) throw new Error("logo drew as a plain white shape");
  return sharp(Buffer.from(white), { raw: { width: w, height: h, channels: 4 } })
    .trim({ threshold: 1 }).png().toBuffer({ resolveWithObject: true });
}

// Fit a white logo into a box (a small icon grows at most 3 times, so it stays crisp).
async function fitLogo(trimmed, boxW, boxH) {
  const sharp = require("sharp");
  const grow = Math.max(3, 140 / Math.max(1, trimmed.info.height));
  const maxW = Math.min(boxW, Math.round(trimmed.info.width * grow)), maxH = Math.min(boxH, Math.round(trimmed.info.height * grow));
  return sharp(trimmed.data).resize({ width: maxW, height: maxH, fit: "inside", kernel: "lanczos3" }).png().toBuffer({ resolveWithObject: true });
}

async function drawCard(logoBuf) {
  const sharp = require("sharp");
  const boxW = BOX.x1 - BOX.x0, boxH = BOX.y1 - BOX.y0;
  const logo = await fitLogo(await whiteLogo(logoBuf), boxW - 2 * PAD, boxH - 2 * PAD);
  const lw = logo.info.width, lh = logo.info.height;
  return sharp(BASE).composite([{ input: logo.data, left: BOX.x0 + Math.round((boxW - lw) / 2), top: BOX.y0 + Math.round((boxH - lh) / 2) }])
    .png({ compressionLevel: 9 }).toBuffer();
}

// v794 (Koy 2026-12-11: "I would absolutely love if we could make their logo,
// when they download it onto their home screen from Safari, be the Homestead
// and their logo too"): the portal's home screen icon. A square in the link
// card's blue, our white longhorn on top, a thin line, their logo in white
// under it. Everything sits inside the middle 80%, so a phone's rounded or
// circle mask never cuts it.
const LONGHORN = path.join(__dirname, "assets", "hs-longhorn-white.png");
const ICON_SIZES = [180, 192, 512];
async function drawIcon(logoBuf, size) {
  const sharp = require("sharp");
  const S = ICON_SIZES.includes(Number(size)) ? Number(size) : 512;
  const W = 1024;   // drawn at 1024, then scaled down
  const bg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#162C68"/><stop offset="1" stop-color="#2D57D6"/></linearGradient></defs><rect width="1024" height="1024" fill="url(#g)"/><rect x="392" y="566" width="240" height="6" rx="3" fill="#FFFFFF" fill-opacity="0.55"/></svg>');
  const horn = await sharp(LONGHORN).trim({ threshold: 1 }).resize({ width: 700, height: 400, fit: "inside" }).png().toBuffer({ resolveWithObject: true });
  const logo = await fitLogo(await whiteLogo(logoBuf), 620, 250);
  const hornTop = 140 + Math.round((400 - horn.info.height) / 2);
  const logoTop = 620 + Math.round((250 - logo.info.height) / 2);
  const big = await sharp(bg).composite([
    { input: horn.data, left: Math.round((W - horn.info.width) / 2), top: hornTop },
    { input: logo.data, left: Math.round((W - logo.info.width) / 2), top: logoTop },
  ]).png().toBuffer();
  return sharp(big).resize(S, S, { kernel: "lanczos3" }).flatten({ background: "#162C68" }).png({ compressionLevel: 9 }).toBuffer();
}

// v794 (Koy 2026-12-11: "The Aspen Lane text preview ... doesn't have their
// logo in it, just Homestead"): aspenlanehomes.com turned the server's plain
// request away, so its card fell back to Homestead only. Two changes:
//  1. ask the way a browser does (User-Agent + Accept image/*), which most
//     site firewalls let through;
//  2. if the logo still can't be fetched or drawn, use the site's own icon
//     from Google's public icon service (the same address Jorgenson Builders'
//     logo already uses), so the card still carries the builder's mark.
// Pure, for the gate: the addresses to try, in order.
function logoCandidates(logoUrl) {
  const first = logoFetchUrl(logoUrl);
  if (!first) return [];
  const out = [first];
  if (/^https:\/\//i.test(String(logoUrl || "").trim())) {
    let host = "";
    try { host = new URL(first).hostname.toLowerCase(); } catch (e) { host = ""; }
    // Not for shared image hosts (their favicon is the host's, not the builder's),
    // not for Google's own icon service, and not for our own site.
    const shared = /(^|\.)(squarespace-cdn\.com|showit\.co|filesafe\.space|accelerator\.net|googleusercontent\.com|cloudfront\.net|amazonaws\.com|wixstatic\.com|google\.com|vercel\.app)$/;
    if (host && !shared.test(host)) {
      const site = host.replace(/^www\./, "");
      out.push("https://www.google.com/s2/favicons?domain=" + encodeURIComponent(site) + "&sz=256");
    }
  }
  return out;
}

const FETCH_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
  "Accept": "image/avif,image/webp,image/png,image/svg+xml,image/*;q=0.8,*/*;q=0.5",
};

async function fetchLogo(url) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 6000);
  let r;
  try { r = await fetch(url, { signal: ctl.signal, redirect: "follow", headers: FETCH_HEADERS }); } finally { clearTimeout(timer); }
  if (!r || !r.ok) throw new Error("logo fetch " + (r ? r.status : "no answer"));
  const len = Number(r.headers.get("content-length") || 0);
  if (len > MAX_LOGO_BYTES) throw new Error("logo too big");
  const buf = Buffer.from(await r.arrayBuffer());
  if (!buf.length || buf.length > MAX_LOGO_BYTES) throw new Error("logo empty or too big");
  return buf;
}

// Fetch + draw. Returns a PNG buffer or null (no logo, too big, not an image,
// slow server …). Each failed try is logged so a missing logo can be traced.
async function cardFor(logoUrl) {
  const tries = logoCandidates(logoUrl);
  for (const url of tries) {
    try {
      return await drawCard(await fetchLogo(url));
    } catch (e) {
      console.warn("portalCard: logo try failed", url.slice(0, 160), e && e.message);
    }
  }
  return null;
}

// Fetch + draw the home screen icon, same tries as the card. PNG or null.
async function iconFor(logoUrl, size) {
  for (const url of logoCandidates(logoUrl)) {
    try {
      return await drawIcon(await fetchLogo(url), size);
    } catch (e) {
      console.warn("portalCard: icon logo try failed", url.slice(0, 160), e && e.message);
    }
  }
  return null;
}

module.exports = { logoFetchUrl, logoCandidates, whiteMask, innerPlate, isPlainShape, pngFromIco, drawCard, cardFor, drawIcon, iconFor, ICON_SIZES, BOX };
