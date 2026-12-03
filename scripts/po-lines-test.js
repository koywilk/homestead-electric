#!/usr/bin/env node
/* po-lines-test.js — gate for per-line PO ticks (v715, 2026-12-02).
 *
 * Why: the Shop pick list keyed each tick by the line's text, so a PO that
 * lists the same line twice ("-118ft 10-2 cut" ×3 on Oak Hill 5 PO 7288)
 * ticked every copy at once. src/poLines.js keys by text + copy number; this
 * proves the twins are independent, ticks saved before v715 still read the
 * same, and the first tap on an old tick splits it without losing the others.
 */
"use strict";
const assert = require("assert");
const P = require("../src/poLines.js");

let n = 0;
const check = (label, fn) => { try { fn(); n++; console.log("  ok  " + label); } catch (e) { console.error("  FAIL " + label + "\n       " + (e && e.message)); process.exit(1); } };

// Real lines from Oak Hill 5 PO 7288 (after htmlToLines strips the leading "-").
const L = ["54ft 6/3 cut", "118ft 10-2 cut", "118ft 10-2 cut", "118ft  10-2 CUT", "100ft 6/3 cut"];
const S = P.lineSlots(L);

check("baseKey matches App.js lineKey (lowercase, spaces collapsed)", () => {
  assert.strictEqual(P.baseKey("  118ft  10-2 CUT "), "118ft 10-2 cut");
});
check("twins get their own copy number", () => {
  assert.deepStrictEqual(S.map(s => s.key), ["54ft 6/3 cut#1", "118ft 10-2 cut#1", "118ft 10-2 cut#2", "118ft 10-2 cut#3", "100ft 6/3 cut#1"]);
});
check("ticking one twin ticks only that twin", () => {
  const m = P.toggleSlot({}, S, 2);
  assert.deepStrictEqual(S.map(s => P.isTicked(m, s)), [false, false, true, false, false]);
});
check("ticking a second twin keeps the first (the old bug un-ticked it)", () => {
  const m = P.toggleSlot(P.toggleSlot({}, S, 1), S, 2);
  assert.deepStrictEqual(S.map(s => P.isTicked(m, s)), [false, true, true, false, false]);
});
check("toggle twice = back to unticked, and never mutates the input", () => {
  const m0 = {}; const m1 = P.toggleSlot(m0, S, 0); const m2 = P.toggleSlot(m1, S, 0);
  assert.deepStrictEqual(m0, {}); assert.strictEqual(P.isTicked(m2, S[0]), false);
});
check("a tick saved before v715 (plain text key) still ticks every copy on read", () => {
  const old = { "118ft 10-2 cut": true };
  assert.deepStrictEqual(S.map(s => P.isTicked(old, s)), [false, true, true, true, false]);
});
check("first tap on an old tick splits it: only the tapped copy un-ticks", () => {
  const old = { "118ft 10-2 cut": true, "54ft 6/3 cut": true };
  const m = P.toggleSlot(old, S, 3);
  assert.deepStrictEqual(S.map(s => P.isTicked(m, s)), [true, true, true, false, false]);
  assert.strictEqual(m["118ft 10-2 cut"], undefined, "plain key removed after split");
  assert.strictEqual(m["54ft 6/3 cut"], true, "other old keys untouched");
});
check("tickedLines returns the ticked lines in list order", () => {
  const m = P.toggleSlot(P.toggleSlot({}, S, 4), S, 1);
  assert.deepStrictEqual(P.tickedLines(m, S), ["118ft 10-2 cut", "100ft 6/3 cut"]);
});
check("empty / missing inputs are safe", () => {
  assert.deepStrictEqual(P.lineSlots(undefined), []);
  assert.deepStrictEqual(P.tickedLines(undefined, undefined), []);
  assert.deepStrictEqual(P.toggleSlot(undefined, [], 0), {});
});

check("isPartialPO: open until Picked up or Delivered to shop closes it", () => {
  assert.strictEqual(P.isPartialPO({ partial: true, ordered: true }), true);
  assert.strictEqual(P.isPartialPO({ partial: true, pickedUp: true }), false);
  assert.strictEqual(P.isPartialPO({ partial: true, deliveredToShop: true }), false);
  assert.strictEqual(P.isPartialPO({ ordered: true }), false);
  assert.strictEqual(P.isPartialPO(null), false);
});
// Tripwire: App.js must use this module for both checklists, never a text-only key again.
check("App.js: shop + partial checklists both go through PoLines", () => {
  const app = require("fs").readFileSync(require("path").join(__dirname, "../src/App.js"), "utf8");
  assert.ok(/import PoLines from "\.\/poLines"/.test(app), "App.js imports ./poLines");
  assert.ok(!/const lineKey\s*=/.test(app), "the text-only lineKey must not come back");
  assert.ok(/foundLines: PoLines\.toggleSlot\(/.test(app), "shop checklist toggles through PoLines");
  assert.ok(/waitingLines: PoLines\.toggleSlot\(/.test(app), "partial picker toggles through PoLines");
});

console.log(`po-lines-test: ${n} checks passed`);
