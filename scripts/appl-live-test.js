// Appliance Loads live "in CC" check (Koy 2026-12-02, 1481 Tuhaye Lot 10): a Home
// Run named word for word as the appliance's Location + Item counts as In CC at
// once, without the weekly sheet run or a "Yes, same" tap. Helpers are extracted
// LIVE from src/App.js (same balanced-slice approach as scripts/gen-pull-test.js).
// Run: node scripts/appl-live-test.js  (exit 0 = all pass; wired into prebuild).
"use strict";
const fs = require("fs"), path = require("path"), assert = require("assert");
const src = fs.readFileSync(path.join(__dirname, "..", "src", "App.js"), "utf8");
function extract(name) {
  const start = src.indexOf(`const ${name} = `);
  if (start < 0) throw new Error(`could not find ${name} in src/App.js`);
  let depth = 0, inStr = null, inRe = false;
  for (let i = start; i < src.length; i++) {
    const c = src[i];
    if (inStr) { if (c === "\\") { i++; continue; } if (c === inStr) inStr = null; continue; }
    if (inRe) { if (c === "\\") { i++; continue; } if (c === "/") inRe = false; continue; }
    if (c === "/" && /[(,=!&|?:]\s*$/.test(src.slice(Math.max(start, i - 3), i))) { inRe = true; continue; }
    if (c === "'" || c === '"' || c === "`") { inStr = c; continue; }
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (c === ";" && depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`unterminated ${name}`);
}
const code = ["applRowKey", "applHRList", "applNameKey", "applExactHRs", "applLiveRows"].map(extract).join("\n");
const { applLiveRows } = new Function(code + "\nreturn { applLiveRows };")();

let n = 0;
const test = (name, fn) => { fn(); n++; console.log("ok -", name); };
// Rows as fetchApplSheetRows returns them (copied from Master, 1481 Tuhaye Lot 10, Dec 2).
const R = (loc, item, qty, inCC) => ({ no: "1481", label: "1481 Tuhaye Lot 10", loc, item, model: "", qty: String(qty || 1), inCC: inCC || "not in cc yet", cc: "" });
const rows = [
  R("Kitchen", "30in column refrigerator, panel ready"),
  R("Kitchen", "Column freezer w/ ice maker, panel ready"),
  R("Kitchen", "48in dual-fuel range, 6 burners + infrared griddle"),
  R("Pantry", "24in dishwasher, panel ready"),
  R("Kitchen", "24in dishwasher, panel ready"),
  R("Kitchen + Pantry", "Garbage disposal 3/4 HP w/ cord", 2),
  R("Living Room", "Gas fireplace, single sided, 48in"),   // never imported
  R("Basement Bar", "15in nugget ice machine, undercounter, panel ready"),
];
// Home Run names exactly as "Import appliances to Home Runs" writes them: `${loc} ${item}`, "(u of n)" for qty 2+.
let id = 0; const hr = (name) => ({ id: "hr" + (++id), name });
const job = { simproNo: "1481", homeRuns: {
  main: [hr("Kitchen 30in column refrigerator, panel ready"), hr("Kitchen Column freezer w/ ice maker, panel ready"),
    hr("Kitchen 48in dual-fuel range, 6 burners + infrared griddle"), hr("Pantry 24in dishwasher, panel ready"),
    hr("Kitchen 24in dishwasher, panel ready"), hr("Kitchen + Pantry Garbage disposal 3/4 HP w/ cord (1 of 2)"),
    hr("Kitchen + Pantry Garbage disposal 3/4 HP w/ cord (2 of 2)"), hr("Kitchen lights")],
  basement: [hr("basement bar 15in nugget ice machine undercounter panel ready")],
  upper: [] } };
const live = applLiveRows(rows, (no) => (no === "1481" ? job : null));
const by = (item, loc) => live.find((r) => r.item === item && (!loc || r.loc === loc));

test("an imported, word-for-word name counts as In CC now", () => {
  const r = by("30in column refrigerator, panel ready");
  assert.equal(r.inCC, "yes"); assert.equal(r.cc, "Kitchen 30in column refrigerator, panel ready"); assert.ok(r.nameMatch);
  assert.equal(by("48in dual-fuel range, 6 burners + infrared griddle").inCC, "yes");
});
test("same item in two rooms: each matches its own room's Home Run only", () => {
  assert.equal(by("24in dishwasher, panel ready", "Pantry").cc, "Pantry 24in dishwasher, panel ready");
  assert.equal(by("24in dishwasher, panel ready", "Kitchen").cc, "Kitchen 24in dishwasher, panel ready");
});
test("qty 2 matches both numbered runs, written the way the sheet writes two runs", () => {
  assert.equal(by("Garbage disposal 3/4 HP w/ cord").cc, "Kitchen + Pantry Garbage disposal 3/4 HP w/ cord (1 of 2) / Kitchen + Pantry Garbage disposal 3/4 HP w/ cord (2 of 2)");
});
test("case and punctuation do not matter; extra or missing words do", () => {
  assert.equal(by("15in nugget ice machine, undercounter, panel ready").inCC, "yes");
  assert.equal(by("Gas fireplace, single sided, 48in").inCC, "not in cc yet");
});
test("a Home Run linked by hand to another appliance is never claimed twice", () => {
  const j2 = { ...job, applLinks: { other: { id: "hr1", name: "Kitchen 30in column refrigerator, panel ready" } } };
  const r = applLiveRows([rows[0]], () => j2)[0];
  assert.equal(r.inCC, "not in cc yet");
});
test("a hand link still counts, a sheet Yes is left alone, and no CC job changes nothing", () => {
  const key = ["1481", "Living Room", "Gas fireplace, single sided, 48in", ""].join("|").toLowerCase();
  const j3 = { ...job, applLinks: { [key]: { id: "hr8", name: "Kitchen lights" } } };
  assert.equal(applLiveRows([rows[6]], () => j3)[0].inCC, "yes");
  const yes = { ...rows[6], inCC: "yes", cc: "LR fireplace" };
  assert.equal(applLiveRows([yes], () => job)[0], yes);
  assert.equal(applLiveRows([rows[0]], () => null)[0], rows[0]);
});
console.log(`\n${n} appliance live-match checks passed`);

// ── Import duplicate guard (v705) ─────────────────────────────────────────────
const imp = new Function(["applUnitKey", "applHRNameKeys", "applImportKeep"].map(extract).join("\n") + "\nreturn { applUnitKey, applImportKeep };")();
const it2 = (name) => ({ name, fk: "main", job: "1481" });
const hrNow = { main: [{ id: "a", name: "Living Room Gas fireplace, single sided, 48in" }, { id: "b", name: "Kitchen + Pantry Garbage disposal 3/4 HP w/ cord (1 of 2)" }],
  basement: [], upper: [], extraFloors: [{ key: "x1", label: "Garage" }], x1: [{ id: "c", name: "Master Closet · Washer (Master Closet washer/dryer)" }] };
test("a second Import never adds an appliance the job's Home Runs already has", () => {
  const kept = imp.applImportKeep([it2("Living Room Gas fireplace, single sided, 48in"), it2("Master Bedroom Gas fireplace, 48in")], hrNow);
  assert.deepEqual(kept.map((p) => p.name), ["Master Bedroom Gas fireplace, 48in"]);
});
test("case, punctuation, spacing and ' · ' do not make a second copy; extra-floor runs count", () => {
  assert.equal(imp.applImportKeep([it2("living room  gas fireplace single sided 48in")], hrNow).length, 0);
  assert.equal(imp.applImportKeep([it2("Master Closet Washer (Master Closet washer/dryer)")], hrNow).length, 0);
});
test("qty 2: only the missing numbered unit is added, and one import never adds the same name twice", () => {
  const kept = imp.applImportKeep([it2("Kitchen + Pantry Garbage disposal 3/4 HP w/ cord (1 of 2)"), it2("Kitchen + Pantry Garbage disposal 3/4 HP w/ cord (2 of 2)"),
    it2("Covered Deck Built-in BBQ grill"), it2("Covered Deck Built-in BBQ grill")], hrNow);
  assert.deepEqual(kept.map((p) => p.name), ["Kitchen + Pantry Garbage disposal 3/4 HP w/ cord (2 of 2)", "Covered Deck Built-in BBQ grill"]);
  assert.notEqual(imp.applUnitKey("X (1 of 2)"), imp.applUnitKey("X (2 of 2)"));
});
const meta = new Function(["applUnitKey", "applImportMeta"].map(extract).join("\n") + "\nreturn { applImportMeta };")().applImportMeta;
test("Import remembers what it added and what was left unticked; ticking one back takes it off the left-out list", () => {
  const m1 = meta({}, [it2("Living Room Gas fireplace, single sided, 48in")], { leftOut: ["master bedroom gas fireplace 48in"], ticked: ["living room gas fireplace single sided 48in"] });
  assert.deepEqual(m1.applImported, { "living room gas fireplace single sided 48in": 1 });
  assert.deepEqual(m1.applSkip, { "master bedroom gas fireplace 48in": 1 });
  const m2 = meta(m1, [], { leftOut: [], ticked: ["master bedroom gas fireplace 48in"] });
  assert.deepEqual(m2.applSkip, {}); assert.deepEqual(m2.applImported, m1.applImported, "the memory of what was imported is kept");
});
console.log(`${n} checks in all`);
