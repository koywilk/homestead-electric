// poTrack.js — order tracking on a supplier PO card (v762, 2026-12-09).
//
// WHY THIS EXISTS
// ---------------
// Koy (2026-12-08, after Justin said in the Weekly Scramble that he keeps checking
// by hand whether lights have shipped): "I think a 'shipped' or an 'ordered' with
// an ETA date on POs would be good, like 'ordered on this day, waiting for it.'
// Maybe a spot to put the tracking number or something."
//
// No second place to track the same thing: the card already has
//   o.date        — Date Ordered (the send fills it; Simpro's DateIssued for pulled POs)
//   o.pickupDate  — labeled ETA on a supplier card once it's sent and shipped (v778; Pick Up Date before that) (Simpro's DueDate and the CED
//                   pickup date already land here)
//   o.ordered     — the Order sent tick
// New on the card:
//   o.shipped / o.shippedBy / o.shippedAt — the Shipped tick (same literal as the others)
//   o.tracking                            — the tracking number, free text
//
// Pure, CommonJS, no requires: App.js imports it, scripts/po-track-test.js drives it,
// functions/duetWrites/materials.js keeps its own copy of the field list.
"use strict";

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// "12/15/2026" or "2026-12-15" → { y, m, d } (m 1-12), else null.
function parseDate(s) {
  const t = String(s == null ? "" : s).trim();
  let m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) return valid(+m[3], +m[1], +m[2]);
  m = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return valid(+m[1], +m[2], +m[3]);
  return null;
}
function valid(y, m, d) {
  if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31 && y > 2000)) return null;
  return { y, m, d };
}
const dayNo = (p) => Math.round(Date.UTC(p.y, p.m - 1, p.d) / 86400000);

// "12/15/2026" → "Dec 15" (adds the year only when it isn't today's year).
function shortDate(s, today) {
  const p = parseDate(s); if (!p) return "";
  const t = parseDate(today);
  return `${MON[p.m - 1]} ${p.d}${t && t.y !== p.y ? `, ${p.y}` : ""}`;
}

// Is the ETA before today? (An ETA of today isn't late yet.)
function isLate(eta, today) {
  const e = parseDate(eta), t = parseDate(today);
  return !!(e && t && dayNo(e) < dayNo(t));
}

// The card's tracking line, or null when there's nothing to track:
// Shop cards, cards that are done (picked up / delivered to shop), and cards not
// yet ordered or shipped. Partial cards keep their own "waiting on" line, so the
// caller decides whether to show this one for them.
//   → { label, variant: "inprogress" | "needs", late, stage: "ordered" | "shipped" }
function trackStatus(o, today) {
  if (!o || o.source === "Shop") return null;
  if (o.pickedUp || o.deliveredToShop) return null;
  if (!o.ordered && !o.shipped) return null;
  if (!showsEta(o)) {
    const on = shortDate(o.date, today) || shortDate(o.orderedAt, today);
    return { stage: "ordered", late: false, variant: "inprogress", label: `Ordered${on ? ` ${on}` : ""}` };
  }
  const eta = shortDate(o.pickupDate, today);
  const late = !!eta && isLate(o.pickupDate, today);
  const etaBit = eta ? (late ? `Late · ETA was ${eta}` : `ETA ${eta}`) : "";
  return { stage: "shipped", late, variant: late ? "needs" : "inprogress",
    label: late ? etaBit : `Shipped${etaBit ? ` · ${etaBit}` : ""}` };
}

// v778 (Koy 2026-12-09: "it should only show if the order was sent and it has to be brought in aka shipped"):
// the ETA shows only on a supplier card whose order was sent AND that ships in. Before that the same date box
// (pickupDate) reads Pick Up Date, as it did before v762, and the tag gives no ETA and is never Late.
const showsEta = (o) => !!(o && o.source !== "Shop" && o.ordered && o.shipped);

// Tracking number → { carrier, url } for UPS / FedEx / USPS, or a pasted https link;
// null for anything else (the number still shows as plain text).
function trackingLink(raw) {
  const t = String(raw == null ? "" : raw).trim();
  if (!t) return null;
  if (/^https:\/\/[^\s<>"']+$/i.test(t)) return { carrier: "Link", url: t };
  const n = t.replace(/[\s-]/g, "").toUpperCase();
  if (/^1Z[0-9A-Z]{16}$/.test(n)) return { carrier: "UPS", url: `https://www.ups.com/track?tracknum=${n}` };
  if (/^(9[1-5]\d{18,20}|(EA|EC|CP|RA|LZ)\d{9}US)$/.test(n)) return { carrier: "USPS", url: `https://tools.usps.com/go/TrackConfirmAction?tLabels=${n}` };
  if (/^(\d{12}|\d{15})$/.test(n)) return { carrier: "FedEx", url: `https://www.fedex.com/fedextrack/?trknbr=${n}` };
  return null;
}

// Clean what someone typed into the Tracking # box (one line, 80 characters).
const cleanTracking = (raw) => String(raw == null ? "" : raw).replace(/\s+/g, " ").trim().slice(0, 80);

module.exports = { parseDate, shortDate, isLate, showsEta, trackStatus, trackingLink, cleanTracking };
