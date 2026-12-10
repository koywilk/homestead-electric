#!/usr/bin/env node
/* po-track-test.js — gate for PO order tracking (v762, 2026-12-09).
 *
 * Why: Justin checks by hand whether lights have shipped. A supplier PO card now
 * reads "Ordered Dec 8 · ETA Dec 15", "Shipped · ETA Dec 15" or "Late · ETA was
 * Dec 15", and a tracking number becomes a carrier link. src/poTrack.js holds the
 * rules; this proves the labels, the late rule and the carrier detection.
 */
"use strict";
const assert = require("assert");
const T = require("../src/poTrack.js");

let n = 0;
const check = (label, fn) => { try { fn(); n++; console.log("  ok  " + label); } catch (e) { console.error("  FAIL " + label + "\n       " + (e && e.message)); process.exit(1); } };
const today = "12/9/2026";

check("dates read both ways", () => {
  assert.deepStrictEqual(T.parseDate("12/15/2026"), { y: 2026, m: 12, d: 15 });
  assert.deepStrictEqual(T.parseDate("2026-12-15"), { y: 2026, m: 12, d: 15 });
  assert.strictEqual(T.parseDate(""), null);
  assert.strictEqual(T.parseDate("soon"), null);
  assert.strictEqual(T.shortDate("12/15/2026", today), "Dec 15");
  assert.strictEqual(T.shortDate("1/4/2027", today), "Jan 4, 2027");
});

check("late only after the ETA day", () => {
  assert.strictEqual(T.isLate("12/8/2026", today), true);
  assert.strictEqual(T.isLate("12/9/2026", today), false);
  assert.strictEqual(T.isLate("", today), false);
});

check("nothing to track: shop, done, not ordered", () => {
  assert.strictEqual(T.trackStatus({ source: "Shop", ordered: true }, today), null);
  assert.strictEqual(T.trackStatus({ source: "CED", ordered: true, pickedUp: true }, today), null);
  assert.strictEqual(T.trackStatus({ source: "CED", ordered: true, deliveredToShop: true }, today), null);
  assert.strictEqual(T.trackStatus({ source: "CED", needsOrder: true }, today), null);
});

check("ordered, not shipped: no ETA and never late (v778)", () => {
  const s = T.trackStatus({ source: "CED", ordered: true, date: "12/8/2026", pickupDate: "12/15/2026" }, today);
  assert.strictEqual(s.label, "Ordered Dec 8");
  const old = T.trackStatus({ source: "CED", ordered: true, date: "12/1/2026", pickupDate: "12/5/2026" }, today);
  assert.strictEqual(old.label, "Ordered Dec 1");
  assert.strictEqual(old.late, false);
  assert.strictEqual(s.variant, "inprogress");
  assert.strictEqual(s.stage, "ordered");
});

check("ordered falls back to the tick's date, then to no date", () => {
  assert.strictEqual(T.trackStatus({ source: "CED", ordered: true, orderedAt: "12/7/2026" }, today).label, "Ordered Dec 7");
  assert.strictEqual(T.trackStatus({ source: "CED", ordered: true }, today).label, "Ordered");
});

check("ETA shows only when sent and shipped (v778)", () => {
  assert.strictEqual(T.showsEta({ source: "CED", ordered: true, shipped: true }), true);
  assert.strictEqual(T.showsEta({ source: "CED", ordered: true }), false);
  assert.strictEqual(T.showsEta({ source: "CED", shipped: true }), false);
  assert.strictEqual(T.showsEta({ source: "Shop", ordered: true, shipped: true }), false);
});

check("shipped", () => {
  assert.strictEqual(T.trackStatus({ source: "Other", ordered: true, shipped: true, pickupDate: "12/15/2026" }, today).label, "Shipped · ETA Dec 15");
  assert.strictEqual(T.trackStatus({ source: "Amazon", ordered: true, shipped: true }, today).label, "Shipped");
});

check("late turns orange and says so", () => {
  const s = T.trackStatus({ source: "CED", ordered: true, shipped: true, pickupDate: "12/5/2026" }, today);
  assert.strictEqual(s.label, "Late · ETA was Dec 5");
  assert.strictEqual(s.variant, "needs");
  assert.strictEqual(s.late, true);
  assert.strictEqual(T.trackStatus({ source: "CED", ordered: true, pickupDate: "12/5/2026" }, today).label, "Ordered");
});

check("carrier links", () => {
  assert.strictEqual(T.trackingLink("1Z 999 AA1 01 2345 6784").carrier, "UPS");
  assert.strictEqual(T.trackingLink("1Z999AA10123456784").url, "https://www.ups.com/track?tracknum=1Z999AA10123456784");
  assert.strictEqual(T.trackingLink("9400 1000 0000 0000 0000 00").carrier, "USPS");
  assert.strictEqual(T.trackingLink("123456789012").carrier, "FedEx");
  assert.strictEqual(T.trackingLink("https://track.example.com/abc").carrier, "Link");
  assert.strictEqual(T.trackingLink("http://track.example.com/abc"), null);
  assert.strictEqual(T.trackingLink("javascript:alert(1)"), null);
  assert.strictEqual(T.trackingLink("Will call Thursday"), null);
  assert.strictEqual(T.trackingLink(""), null);
});

check("tracking box cleanup", () => {
  assert.strictEqual(T.cleanTracking("  1Z 999\n AA1 "), "1Z 999 AA1");
  assert.strictEqual(T.cleanTracking("x".repeat(100)).length, 80);
});

console.log(`po-track-test: ${n} checks passed`);
