#!/usr/bin/env node
// punch-levels-test (v708): take an empty standard level off a job's punch lists.
// Runs the SHIPPED src/punchLevels.js on jobs shaped like the live ones on
// 2026-12-02 (1482 Still Branch - Sandlin and 1481 Tuhaye Lot 10: FieldInk rooms
// on Main Level and Basement, nothing on Upper Level) and checks:
//   - an empty Upper Level can come off; a level with a room (even an empty one),
//     an item, a photo or a question on ANY list (Rough, Finish, QC, questions) can't,
//   - a job always keeps one level, junk in punchLevelsOff is ignored,
//   - Add back takes it off the list; the patches touch only punchLevelsOff,
//   - App.js wires it through ONE u() patch built from jobRef.current, on all
//     three PunchSection mounts, and skips a removed level.
// Exit 1 on any failure. Runs in prebuild.
"use strict";
const fs = require("fs");
const path = require("path");
const L = require("../src/punchLevels.js");

let n = 0, bad = 0;
const ok = (c, msg) => { n++; if (!c) { bad++; console.error("  FAIL " + msg); } };

const room = (name, items) => ({ id: name, name, items: items || [] });
const floor = (rooms, extra) => ({ general: [], hotcheck: [], rooms: rooms || [], ...(extra || {}) });
const sandlin = () => ({
  id: "1795757887071",
  roughPunch: { upper: floor(), main: floor([room("DECK"), room("ENTRY")]), basement: floor([room("BUNK")]) },
  finishPunch: { upper: floor(), main: floor([room("DECK")]), basement: floor([room("BUNK")]) },
  qcPunch: { upper: [], main: [], basement: [] },
  roughQuestions: { upper: [], main: [], basement: [{ id: "q1" }] },
  finishQuestions: { upper: [], main: [], basement: [] },
});

// Empty Upper Level comes off; Main / Basement (rooms, a question) can't.
let j = sandlin();
ok(L.levelIsEmpty(j, "upper"), "Sandlin upper is empty");
ok(L.removeBlockReason(j, "upper") === "", "upper can be removed");
ok(JSON.stringify(L.removeLevelPatch(j, "upper")) === JSON.stringify({ punchLevelsOff: ["upper"] }), "patch is only punchLevelsOff");
ok(L.removeLevelPatch(j, "main") === null, "main has rooms: refused");
ok(/3 rooms/.test(L.removeBlockReason(j, "main")) && /Main Level/.test(L.removeBlockReason(j, "main")), "main reason names the rooms");
ok(/1 question/.test(L.removeBlockReason(j, "basement")), "a question on basement blocks it");

// An empty room on Finish only still blocks; an item on QC (old array shape) blocks; a photo blocks.
j = sandlin(); j.finishPunch.upper = floor([room("Loft")]);
ok(L.removeLevelPatch(j, "upper") === null, "an empty room on Finish blocks");
j = sandlin(); j.qcPunch.upper = [{ id: "x", text: "old" }];
ok(L.removeLevelPatch(j, "upper") === null, "a legacy QC item blocks");
j = sandlin(); j.roughPunch.upper = floor([], { photos: [{ id: "p" }] });
ok(L.removeLevelPatch(j, "upper") === null, "a floor photo blocks");
j = sandlin(); j.finishPunch.upper = floor([room("Loft", [{ id: "i", done: true }])]);
ok(/1 item, 1 room/.test(L.removeBlockReason(j, "upper")), "a done item still counts");

// Missing trees (a brand-new job) are empty; extras keys are never touched.
ok(L.levelIsEmpty({}, "upper") && L.removeBlockReason({}, "upper") === "", "a job with no punch trees");
ok(L.removeLevelPatch(sandlin(), "extra_garage_1") === null, "extras keys are not standard levels");

// Already off, keep-one, junk, restore.
j = { ...sandlin(), punchLevelsOff: ["upper"] };
ok(L.isLevelOff(j, "upper") && L.removeLevelPatch(j, "upper") === null, "already off: refused");
ok(JSON.stringify(L.restoreLevelPatch(j, "upper")) === JSON.stringify({ punchLevelsOff: [] }), "restore takes it off the list");
ok(L.restoreLevelPatch(j, "main") === null, "restore of a level that isn't off: null");
j = { punchLevelsOff: ["upper", "basement"] };
ok(/at least one level/.test(L.removeBlockReason(j, "main")), "the last level stays");
ok(JSON.stringify(L.levelsOff({ punchLevelsOff: ["upper", "upper", "attic", 7] })) === JSON.stringify(["upper"]), "junk and repeats dropped");
ok(L.levelsOff({ punchLevelsOff: ["upper", "main", "basement"] }).length === 0, "all three off (a bad write) shows all three");
ok(L.levelsOff({ punchLevelsOff: "upper" }).length === 0, "a non-array is ignored");

// The patch never carries the trees.
j = sandlin();
const before = JSON.stringify(j);
L.removeLevelPatch(j, "upper"); L.restoreLevelPatch(j, "upper"); L.levelContent(j, "main");
ok(JSON.stringify(j) === before, "the job object is never mutated");

// App.js wiring.
const app = fs.readFileSync(path.join(__dirname, "..", "src", "App.js"), "utf8");
ok(app.includes('import PunchLevels from "./punchLevels";'), "App imports punchLevels");
ok((app.match(/levels=\{punchLevels\}/g) || []).length === 3, "all three PunchSection mounts pass levels");
ok(app.includes("const patch = PunchLevels.removeLevelPatch(prev, k);") && app.includes("const prev = jobRef.current;"), "remove re-checks against jobRef.current at tap time");
ok(app.includes("PunchLevels.restoreLevelPatch(jobRef.current, k)"), "restore reads jobRef.current");
ok(app.includes("levels && levels.off.includes(fk) ? null : ("), "a removed level is skipped");
ok(app.includes("{levels && levels.canRemove(fk) && ("), "Remove shows only when the level can come off");
ok(!/punchLevelsOff/.test(app.replace(/\/\/[^\n]*/g, "")) || !/u\(\{\s*punchLevelsOff/.test(app), "no hand-built punchLevelsOff write in App.js");

console.log(`punch-levels-test: ${n - bad}/${n} passed`);
if (bad) process.exit(1);
