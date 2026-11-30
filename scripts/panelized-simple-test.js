#!/usr/bin/env node
/* panelized-simple-test.js — plSimpleModel (the Panelized Lighting simple screen,
 * v692) must count PANEL loads only. Extracts the shipped code verbatim from
 * src/App.js (house pattern: scripts/panel-fill-test.js). Fixture is shaped like
 * Sandlin #1482's ccloads doc on 2026-11-30: 84 panel + 16 tape with a load
 * number, 5 switched, 1 loose tape run with no load number. The screen said
 * "106 imported / 101 need a module"; the right answer is 100. */
"use strict";
const fs = require("fs"), vm = require("vm"), path = require("path"), assert = require("assert");
const src = fs.readFileSync(path.join(__dirname, "..", "src", "App.js"), "utf8");
function extractFrom(marker) {
  const start = src.indexOf(marker); if (start < 0) throw new Error(`extract: "${marker}" not found`);
  let i = src.indexOf("{", start), depth = 0, quote = null;
  for (; i < src.length; i++) {
    const c = src[i], d = src[i + 1];
    if (quote) { if (c === "\\") { i++; continue; } if (c === quote) quote = null; continue; }
    if (c === "/" && d === "/") { i = src.indexOf("\n", i); continue; }
    if (c === '"' || c === "'" || c === "`") { quote = c; continue; }
    if (c === "{") depth++;
    if (c === "}") { depth--; if (depth === 0) { i++; break; } }
  }
  return src.slice(start, i) + ";";
}
const line = (marker) => { const a = src.indexOf(marker); if (a < 0) throw new Error(`line: "${marker}" not found`); return src.slice(a, src.indexOf("\n", a)); };
const H = vm.runInContext([
  line("const CC_LOAD_METHODS = "), extractFrom("function ccLoadMethod("), extractFrom("function ccLoadDest("),
  extractFrom("const LUTRON_MODULES = "), line("const LUTRON_TYPE_ALIASES = "), extractFrom("function lutronNormalizeType("), extractFrom("function lutronModType("),
  extractFrom("function plSimpleModel("), "({ plSimpleModel })",
].join("\n"), vm.createContext({}));
let n = 0; const ok = (c, msg) => { assert.ok(c, msg); n++; }; const eq = (a, b, msg) => { assert.strictEqual(a, b, msg); n++; };

// ── Sandlin-shaped fixture ──
const inbox = {}, loads = [];
const add = (id, row, onList = true, extra = {}) => { inbox[id] = { id, ...row }; if (onList) loads.push({ id: "L" + id, name: `${row.room} ${row.name}`, room: row.room, fieldLoadId: id, ...extra }); };
for (let i = 1; i <= 84; i++) add("p" + i, { loadId: String(i).padStart(3, "0") + "-A", name: "Cans", room: "Room " + i, method: "panel", control: "panel" });
for (let i = 1; i <= 16; i++) add("t" + i, { loadId: String(100 + i) + "-A", name: "Niche tape", room: "Bath " + i, method: "tape", control: "tape", tapeFt: 10 });
["018-A", "020-A", "020-B", "020-C", "020-D"].forEach((num, i) => { inbox["s" + i] = { id: "s" + i, loadId: num, name: "Light", room: i ? "W.I.C." : "MECH", method: "switch", control: "switched" }; });
inbox["x__tape_1_main_to_base_stairs"] = { id: "x__tape_1_main_to_base_stairs", loadId: null, name: "Tape light · 50 ft", room: "Main to base stairs", method: "tape", control: "tape" };

let m = H.plSimpleModel([], loads, inbox);
eq(m.n, 100, "Sandlin: 100 panel loads (84 panel + 16 tape with a number)");
eq(m.pulled, 0, "nothing pulled yet"); eq(m.toPull, 100, "100 still to pull");
eq(m.notOnModule.length, 100, "no panels built: all 100 are not on a module");
eq(m.fix.length, 1, "the loose stair tape is the only Fix on the plan row");
eq(m.fix[0].room, "Main to base stairs", "fix row carries its room");
eq(m.waiting, 0, "nothing waiting: every numbered panel load is on the list");
ok(!JSON.stringify(m).includes("W.I.C.") && !JSON.stringify(m).includes("MECH"), "no switched load appears anywhere in the model");
eq(m.notOnModule[0].num, "001-A", "rows sort by load number");

// The same loose tape imported onto the Loads list (older import) still is not a load.
m = H.plSimpleModel([], [...loads, { id: "Lx", name: "Main to base stairs Tape light · 50 ft", room: "Main to base stairs", fieldLoadId: "x__tape_1_main_to_base_stairs" }], inbox);
eq(m.n, 100, "loose tape on the list is not counted"); eq(m.fix.length, 1, "and shows once, not twice");

// A switched load that an old import put on the Loads list never shows or counts.
m = H.plSimpleModel([], [...loads, { id: "Ls", name: "MECH Light", room: "MECH", fieldLoadId: "s0", pulled: true }], inbox);
eq(m.n, 100, "switched row on the list is not counted"); eq(m.pulled, 0, "and its pulled tick is not counted");

// Tiles add up with real assignment + pulled ticks. One panel, a 4-zone dimmer and a 4-zone relay.
const panels = [{ id: "pnl1", label: "LCP 1", slots: 8, modules: [{ id: "m1", num: "1", type: "LQSE-4A5-120-D" }, { id: "m2", num: "2", type: "LQSE-4S8-120-D" }] }];
const withWork = loads.map((l, i) => ({ ...l,
  assign: i < 4 ? { panelId: "pnl1", moduleId: "m1", zone: i + 1 } : i < 6 ? { panelId: "pnl1", moduleId: "m2", zone: i - 3 } : i === 6 ? { panelId: "pnl1", moduleId: null, zone: null } : null,
  pulled: i < 3 || i === 50 }));
m = H.plSimpleModel(panels, withWork, inbox);
eq(m.n, 100, "still 100"); eq(m.pulled, 4, "4 pulled"); eq(m.pulled + m.toPull, m.n, "Pulled + Still to pull = N");
eq(m.notOnModule.length, 94, "94 not on a module (93 unassigned + 1 parked on the panel)");
eq(m.notOnModule.filter(r => r.parkedOn === "LCP 1").length, 1, "the parked load says which panel it is on");
eq(m.modules.length, 2, "one card per module");
eq(m.modules.reduce((s, x) => s + x.used, 0) + m.notOnModule.length, m.n, "on a module + not on a module = N");
eq(m.modules[0].kind, "dimming", "module kind"); eq(m.modules[0].used, 4, "4 of 4 zones"); eq(m.modules[0].pulled, 3, "3 of 4 pulled");
eq(m.modules[1].used, 2, "relay: 2 of 4 zones"); eq(m.modules[1].slots.length, 4, "relay lists all 4 zones");
ok(m.modules[1].slots[2].row === null && m.modules[1].slots[2].zone === 3, "zone 3 is open");

// A loose tape run the builder seated on a zone holds that zone: never "open", never counted.
const loose = { id: "Lx", name: "Main to base stairs Tape light · 50 ft", room: "Main to base stairs", fieldLoadId: "x__tape_1_main_to_base_stairs", assign: { panelId: "pnl1", moduleId: "m2", zone: 3 } };
m = H.plSimpleModel(panels, [...withWork, loose], inbox);
eq(m.n, 100, "seated loose tape still not counted"); eq(m.modules[1].used, 2, "relay still counts 2 loads");
ok(m.modules[1].slots[2].row === null && m.modules[1].slots[2].taken && /Tape light/.test(m.modules[1].slots[2].taken.fixName), "zone 3 reads as held by the fix row, not open");
ok(m.modules[1].slots[3].row === null && !m.modules[1].slots[3].taken, "zone 4 is the open one");
// A switched row seated on a zone holds it too, with no name shown.
m = H.plSimpleModel(panels, [...withWork, { id: "Ls", name: "MECH Light", room: "MECH", fieldLoadId: "s0", assign: { panelId: "pnl1", moduleId: "m2", zone: 4 } }], inbox);
ok(m.modules[1].slots[3].taken && m.modules[1].slots[3].taken.fixName === "" && !JSON.stringify(m).includes("MECH"), "switched row holds zone 4 and is not named");
// Two loads on one zone: both still listed.
m = H.plSimpleModel(panels, withWork.map((l, i) => i === 10 ? { ...l, assign: { panelId: "pnl1", moduleId: "m1", zone: 1 } } : l), inbox);
eq(m.modules[0].slots.filter(sl => sl.row).length, 5, "a doubled-up zone lists both loads"); eq(m.modules.reduce((t, x) => t + x.used, 0) + m.notOnModule.length, m.n, "and the tiles still add up");

// Not on the list yet: a numbered panel load waits; dismissed / removed / switched ones do not.
const inbox2 = { ...inbox, w1: { id: "w1", loadId: "200-A", name: "Cans", room: "Loft", method: "panel" }, w2: { id: "w2", loadId: "201-A", name: "Cans", room: "Loft", method: "panel", office: { dismissed: true } }, w3: { id: "w3", loadId: "202-A", name: "Cans", room: "Loft", method: "panel", removedAt: 1 } };
m = H.plSimpleModel([], loads, inbox2);
eq(m.waiting, 1, "one numbered panel load on the plan is not on the list yet"); eq(m.n, 100, "waiting loads are not counted until brought in");

// Hand-typed rows (no bridge row) are panel loads with no number; blank-name rows are ignored; bridge not loaded yet = still counted.
m = H.plSimpleModel([], [{ id: "a", name: "Entry Cans", room: "Entry" }, { id: "b", name: "  " }, null, { id: "c", name: "Hall Cans", fieldLoadId: "gone" }], {});
eq(m.n, 2, "typed row + row whose bridge row is not loaded both count"); eq(m.notOnModule[0].num, "", "no number shown");
eq(H.plSimpleModel(null, null, null).n, 0, "empty job: 0 and no crash");

// Legacy: an old FieldInk with no `method` — control 'panel' is a panel load, anything else is not placeable.
m = H.plSimpleModel([], [{ id: "o1", name: "Old Cans", fieldLoadId: "o1" }, { id: "o2", name: "Old Switch", fieldLoadId: "o2" }], { o1: { id: "o1", loadId: "9-A", control: "panel" }, o2: { id: "o2", loadId: "9-B", control: "switched" } });
eq(m.notOnModule.find(r => r.id === "o1").num, "9-A", "legacy control:'panel' keeps its number");
eq(m.n, 1, "legacy control:'switched' with no method is not a panel load");
console.log(`  ok  panelized-simple-test: ${n} checks`);
