// poLines.js — per-line ticks on a PO card's item list.
//
// WHY THIS EXISTS (v715, 2026-12-02)
// -----------------------------------
// Two checklists tick a PO's item lines one by one:
//   • the Shop pick list          → o.foundLines   (line found in the shop)
//   • partial pickup (new, v715)  → o.waitingLines (line still waiting at the supplier)
// Both save a map { <key>: true }.
//
// Until v715 the key was the line's text alone (lineKey). A PO often lists the
// same line more than once — Oak Hill 5 PO 7288 has "-118ft 10-2 cut" three
// times, one per cut — so ticking one copy ticked all three, and ticking a second
// copy un-ticked them all. Now each line's key is its text PLUS which copy it is:
//   "118ft 10-2 cut#1", "118ft 10-2 cut#2", "118ft 10-2 cut#3".
//
// Old saved ticks keep working: a plain key with no "#n" (saved before v715)
// still counts as ticking every copy of that text, exactly as it did. The first
// tap on one of those copies splits the plain key into one key per copy, then
// flips only the one tapped.
//
// The text normalization is lineKey's, unchanged (lowercase, spaces collapsed).
// Changing it would orphan every tick already saved.
//
// Pure, CommonJS, no requires: App.js imports it, scripts/po-lines-test.js drives it.
"use strict";

// Same rule as App.js lineKey (kept identical on purpose — see above).
const baseKey = (s) => String(s || "").toLowerCase().replace(/\s+/g, " ").trim();

// lines: string[] (from htmlToLines) → [{ text, base, key }] in order.
function lineSlots(lines) {
  const seen = {};
  return (lines || []).map((text) => {
    const base = baseKey(text);
    seen[base] = (seen[base] || 0) + 1;
    return { text, base, key: base + "#" + seen[base] };
  });
}

// Is this slot ticked in map? A pre-v715 plain key ticks every copy of its text.
function isTicked(map, slot) {
  const m = map || {};
  return !!(m[slot.key] || m[slot.base]);
}

// Flip slot #idx. Returns a NEW map (never mutates map).
function toggleSlot(map, slots, idx) {
  const slot = slots[idx];
  if (!slot) return { ...(map || {}) };
  const next = { ...(map || {}) };
  if (next[slot.base]) {
    // Split an old plain key into one key per copy, so only the tapped copy changes.
    delete next[slot.base];
    slots.forEach((s) => { if (s.base === slot.base) next[s.key] = true; });
  }
  if (next[slot.key]) delete next[slot.key]; else next[slot.key] = true;
  return next;
}

// The lines that are ticked, in item-list order.
function tickedLines(map, slots) {
  return (slots || []).filter((s) => isTicked(map, s)).map((s) => s.text);
}

// Partial pickup (v715, supplier cards only): some lines came, some are still
// at the supplier. Open until Picked up or Delivered to shop closes it — every
// existing "open = not picked up" check already counts it as open.
//   o.partial / partialBy / partialAt  — the tick and its stamp
//   o.waitingLines                     — { <slot key>: true } lines still waiting
//   o.waitingNote                      — optional text (back-order date, etc.)
const isPartialPO = (o) => !!(o && o.partial && !o.pickedUp && !o.deliveredToShop);

module.exports = { baseKey, lineSlots, isTicked, toggleSlot, tickedLines, isPartialPO };
