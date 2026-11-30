// Tape Light ← FieldInk (v690). Runs the CURRENT helper bodies from src/App.js
// (between the "ccloads TAPE LIGHT" markers) so it never tests a stale copy.
// Rows below are real Sandlin (Still Branch, Tuhaye) bridge loads, 2026-11-29.
// The office-safety rules this guards:
//   - nothing is created on its own (Add / Add all only)
//   - sync names ONLY loadName / length / driverSize / fieldSnap — never
//     driverLoc, trackLense, driverOrdered, driverInstalled
//   - a removed load tags its card, never deletes it
//   - matched by fieldLoadId, so a renamed card stays linked
// Runs in `prebuild`, so a regression fails the build (and the pre-push hook).
const fs = require("fs");
const vm = require("vm");
const path = require("path");

const src = fs.readFileSync(path.join(__dirname, "..", "src", "App.js"), "utf8");
const START = "// ── ccloads TAPE LIGHT (v690)";
const END = "// ── end ccloads TAPE LIGHT";
const a = src.indexOf(START), b = src.indexOf(END);
if (a === -1 || b === -1 || b < a) { console.error("tapelight-sync-test: markers not found in src/App.js"); process.exit(1); }
const ctx = {};
vm.createContext(ctx);
vm.runInContext(src.slice(a, b) + "\nthis.h = { ccTapeDriver, ccIsTapeLoad, ccTapeName, ccTapeLength, ccTapeLoads, ccTapeAddRows, ccTapeSyncPlan, ccTapeInboxRows };", ctx);
const { ccTapeDriver, ccIsTapeLoad, ccTapeName, ccTapeLength, ccTapeLoads, ccTapeAddRows, ccTapeSyncPlan, ccTapeInboxRows } = ctx.h;

let fails = 0, n = 0;
const eq = (name, got, want) => {
  n++;
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g !== w) { fails++; console.error(`  FAIL ${name}\n    got  ${g}\n    want ${w}`); }
};

// ── real Sandlin rows ───────────────────────────────────────────────────────
const L = (id, o) => ({ id, method: "tape", control: "tape", fieldUpdatedAt: 1795994327707, removedAt: null, ...o });
const inbox = {
  "5a215p400a6j250o1q4k0f0f__tape_1_main_to_base_stairs": L("5a215p400a6j250o1q4k0f0f__tape_1_main_to_base_stairs",
    { loadId: null, room: "Main to base stairs", name: "Tape light · 50 ft", tapeFt: 50, tapeRuns: 1, fixtures: [{ key: "t", name: "Tape light", n: 1 }] }),
  cg_mwwwsbvqj19: L("cg_mwwwsbvqj19", { loadId: "045-B", room: "PANTRY", name: "Tape light", tapeFt: 16, tapeRuns: 2,
    fixtures: [{ key: "a", name: "Tape light", n: 1 }, { key: "b", name: "Toe kick tape", n: 1 }] }),
  cg_mwwx27l65z3: L("cg_mwwx27l65z3", { loadId: "040-A", room: "STAIRS", name: "Handrail Tape", tapeFt: 23, tapeRuns: 1,
    fixtures: [{ key: "c", name: "Stair Hand Rail Tape - Need Specs", n: 1 }] }),
  cg_mwx8q4g6mzv: L("cg_mwx8q4g6mzv", { loadId: "050-A", room: "Kitchen/Dining", name: "Shelving tape + Toe kick tape", tapeFt: 45, tapeRuns: 4,
    fixtures: [{ key: "d", name: "Toe kick tape", n: 3 }, { key: "e", name: "Shelving tape", n: 1 }] }),
  cg_mwx8q7agr1q: L("cg_mwx8q7agr1q", { loadId: "051-A", room: "POWDER", name: "Toe kick tape", tapeFt: 3, tapeRuns: 1,
    fixtures: [{ key: "f", name: "Toe kick tape", n: 1 }] }),
  // not tape: a can load must never show up on the Tape Light tab
  cg_cans: { id: "cg_cans", method: "panel", control: "panel", room: "Kitchen", name: "Cans", fixtures: [{ name: "4in can", n: 6 }] },
};

// ── driver rule matches the card's own calcDriver ───────────────────────────
eq("16 ft → 40W", ccTapeDriver("16"), "40W");
eq("50 ft → 96W", ccTapeDriver("50"), "96W");
eq("3 ft → 20W", ccTapeDriver("3"), "20W");
eq("200 ft → 288W+", ccTapeDriver("200"), "288W+");
eq("blank → blank", ccTapeDriver(""), "");
// The tab's calcDriver must stay the same rule (1.5 W/ft, same sizes).
const tl = src.slice(src.indexOf("function TapeLightSection("));
eq("TapeLightSection still sizes at 1.5 W/ft", /ft \* 1\.5/.test(tl.slice(0, 2000)), true);
eq("TapeLightSection driver sizes unchanged", /DRIVER_OPTS = \[20,40,60,96,192,288\]/.test(tl.slice(0, 2000)), true);

// ── which loads, and names ──────────────────────────────────────────────────
eq("tape load counts", ccIsTapeLoad(inbox.cg_mwwwsbvqj19), true);
eq("can load does not", ccIsTapeLoad(inbox.cg_cans), false);
eq("mixed load with tape runs counts", ccIsTapeLoad({ method: "panel", tapeRuns: 2 }), true);
eq("generic name → fixture types", ccTapeName(inbox.cg_mwwwsbvqj19), "PANTRY – Tape light + Toe kick tape");
eq("specific name kept", ccTapeName(inbox.cg_mwwx27l65z3), "STAIRS – Handrail Tape");
eq("loose row drops ' · 50 ft'", ccTapeName(inbox["5a215p400a6j250o1q4k0f0f__tape_1_main_to_base_stairs"]), "Main to base stairs – Tape light");
eq("mixed load names only its tape fixtures", ccTapeName({ room: "Kitchen", name: "Tape light", fixtures: [{ name: "4in can" }, { name: "Toe kick tape" }] }), "Kitchen – Toe kick tape");
eq("room not doubled", ccTapeName({ room: "Office", name: "Office shelf tape" }), "Office shelf tape");
eq("no scale → blank length", ccTapeLength({ tapeFt: null }), "");
eq("feet as text", ccTapeLength({ tapeFt: 16 }), "16");
eq("5 tape loads, cans left out", ccTapeLoads(inbox).length, 5);

// ── Add / Add all ───────────────────────────────────────────────────────────
let k = 0; const mk = () => "card" + (++k);
const all = ccTapeAddRows(inbox, [], mk);
eq("Add all makes 5 cards", all.length, 5);
const pantry = all.find(r => r.fieldLoadId === "cg_mwwwsbvqj19");
eq("Pantry card", { loadName: pantry.loadName, length: pantry.length, driverSize: pantry.driverSize, driverLoc: pantry.driverLoc, trackLense: pantry.trackLense, driverOrdered: pantry.driverOrdered, driverInstalled: pantry.driverInstalled, origin: pantry.origin, fieldSnap: pantry.fieldSnap },
  { loadName: "PANTRY – Tape light + Toe kick tape", length: "16", driverSize: "40W", driverLoc: "", trackLense: "", driverOrdered: false, driverInstalled: false, origin: "fieldink", fieldSnap: { loadName: "PANTRY – Tape light + Toe kick tape", length: "16" } });
eq("Add all twice adds nothing", ccTapeAddRows(inbox, all, mk).length, 0);
eq("Add one", ccTapeAddRows(inbox, [], mk, ["cg_mwx8q7agr1q"]).map(r => r.loadName), ["POWDER – Toe kick tape"]);
eq("removed load is never added", ccTapeAddRows({ x: L("x", { room: "A", name: "Tape light", tapeFt: 5, removedAt: 123 }) }, [], mk).length, 0);

// ── office fields are the office's ──────────────────────────────────────────
const office = all.map(r => r.fieldLoadId === "cg_mwwwsbvqj19" ? { ...r, driverLoc: "Pantry cabinet", trackLense: "Flange", driverOrdered: true, driverInstalled: true } : r);
const moved = { ...inbox, cg_mwwwsbvqj19: { ...inbox.cg_mwwwsbvqj19, tapeFt: 18 } };
const p1 = ccTapeSyncPlan(office, moved);
eq("crew changes 16 → 18: one quiet follow", p1.auto.length + "/" + p1.manual.length, "1/0");
eq("follow patch names only length + driver + snap", Object.keys(p1.auto[0].patch).sort(), ["driverSize", "fieldSnap", "length"]);
eq("follow values", [p1.auto[0].patch.length, p1.auto[0].patch.driverSize], ["18", "40W"]);
const OFFICE_KEYS = ["driverLoc", "trackLense", "driverOrdered", "driverInstalled", "id"];
const everyPatch = [...p1.auto, ...p1.manual].map(e => e.patch);
eq("no sync patch ever names an office field", everyPatch.some(p => OFFICE_KEYS.some(x => x in p)), false);

// ── office typed a length → FieldInk moving on asks, never overwrites ───────
const typed = office.map(r => r.fieldLoadId === "cg_mwwwsbvqj19" ? { ...r, length: "20" } : r);
eq("office edit, FieldInk unchanged → office stands", ccTapeSyncPlan(typed, inbox).auto.length + ccTapeSyncPlan(typed, inbox).manual.length, 0);
const p2 = ccTapeSyncPlan(typed, moved);
eq("office edit + FieldInk moved → Update, not auto", p2.auto.length + "/" + p2.manual.length, "0/1");
eq("Update offers 20 → 18", p2.manual[0].changes, [{ key: "length", from: "20", to: "18" }]);
eq("Update patch names no office field", OFFICE_KEYS.some(x => x in p2.manual[0].patch), false);

// ── rename the card: still linked, office name stands ──────────────────────
const renamed = all.map(r => r.fieldLoadId === "cg_mwx8q7agr1q" ? { ...r, loadName: "Powder toe kick (left)" } : r);
eq("renamed card is still carded", ccTapeInboxRows(inbox, renamed).find(x => x.id === "cg_mwx8q7agr1q").state, "carded");
eq("renamed card is not pulled back", ccTapeSyncPlan(renamed, inbox).auto.length, 0);

// ── blank FieldInk length never blanks a card ───────────────────────────────
const noScale = { ...inbox, cg_mwwwsbvqj19: { ...inbox.cg_mwwwsbvqj19, tapeFt: null } };
eq("no-scale publish leaves length alone", ccTapeSyncPlan(all, noScale).auto.length, 0);

// ── gone from plan: tag only ────────────────────────────────────────────────
const gone = { ...inbox, cg_mwx8q7agr1q: { ...inbox.cg_mwx8q7agr1q, removedAt: 1795999999999 } };
eq("removed load with a card shows gone", ccTapeInboxRows(gone, all).find(x => x.id === "cg_mwx8q7agr1q").state, "gone");
eq("removed load never changes its card", ccTapeSyncPlan(all, gone).auto.concat(ccTapeSyncPlan(all, gone).manual).some(e => e.id === all.find(r => r.fieldLoadId === "cg_mwx8q7agr1q").id), false);
eq("removed load with no card is hidden", ccTapeInboxRows(gone, []).some(x => x.id === "cg_mwx8q7agr1q"), false);

// ── inbox states ────────────────────────────────────────────────────────────
eq("fresh job: all new", ccTapeInboxRows(inbox, []).map(x => x.state), ["new", "new", "new", "new", "new"]);
eq("loose row flagged", ccTapeInboxRows(inbox, []).find(x => x.id.includes("__tape_")).loose, true);
eq("hand-typed cards are untouched", ccTapeSyncPlan([{ id: "h1", loadName: "Kitchen UC", length: "", driverLoc: "Pantry" }], inbox).auto.length, 0);

if (fails) { console.error(`tapelight-sync-test: ${fails}/${n} FAILED`); process.exit(1); }
console.log(`tapelight-sync-test: ${n}/${n} passed`);
