// Plan-intake matching rules — run: node scripts/planintake-match-test.js (in the prebuild chain)
// Made-up jobs, shaped like the 27 plans that were stuck on 2026-12-30.
"use strict";
const assert = require("assert");
const M = require("../functions/planIntake/match.js");
const cand = {
  jobs: [
    { number: "8001", name: "Lee Residence - Holladay", address: "5010 South Birch Lane, Holladay", hasFolder: true },
    { number: "8002", name: "Concrete Floor Boxes - Lee Residence", address: "5010 South Birch Lane, Holladay" },
    { number: "8003", name: "Overhead Temp Power", address: "5010 South Birch Lane, Holladay" },
    { number: "8004", name: "Red Mesa Lot 10", address: "", hasFolder: true },
    { number: "8005", name: "Red Mesa Lot 10 - Temp Power Pedestal", address: "" },
    { number: "8006", name: "Moss Residence - Alpine", address: "1700 East Elk Lane, Alpine", hasFolder: true },
    { number: "8007", name: "Finch", address: "1200 West Tuono Place, Lehi", hasFolder: true },
    { number: "8008", name: "Heat Tape Install", address: "" },
  ],
  quotes: [
    { number: "9001", name: "ADA Bathroom - Midway", site: "801 E Barn Lane", address: "801 East Barn Lane, Midway" },
    { number: "9002", name: "Storage Shed - Midway", site: "801 E Barn Lane", address: "801 East Barn Lane, Midway" },
    { number: "9003", name: "Rivera Residence", site: "Rivera Residence", address: "3800 Fox Trail, Park City" },
    { number: "2700", name: "Lee Residence - Holladay", site: "Lee Residence", address: "" },
  ],
  appQuotes: [{ number: "9003", name: "Rivera Residence", address: "" }],
  converted: { 2700: "8001", 2370: "8004" },
};
const on = (filename, subject = "", d = {}, opt) => M.leadsFor({ filename, subject, decision: d }, cand, opt);
const keys = (l) => l.map(x => x.key);
const one = (l) => { const v = M.verdict(l); return v.result === "one" ? v.picks[0].key : v.result; };

assert.strictEqual(one(on("Lee - Final set - 2026-10-09.pdf")), "#8001", "a three-letter name finds its job");
assert.deepStrictEqual(keys(on("Lee - Final set.pdf")), ["#8001", "#8003", "#8002"].filter(k => keys(on("Lee - Final set.pdf")).includes(k)), "main job first, its floor boxes and temp power after");
assert.ok(on("Lee - Final set.pdf").find(l => l.key === "#8002").side, "and marked as side work");
assert.strictEqual(one(on("Lee floor boxes layout.pdf")), "several", "a floor box drawing: the floor box job is a real choice again");
assert.ok(!keys(on("Lee set.pdf")).includes("Q2700"), "a quote that became a job is only that job");
assert.strictEqual(one(on("Birch Hollow Set.pdf", "", { reason: "Title block: Lee Home, 5010 South Birch Ln, Holladay" })), "#8001", "the address in the title block wins over the file's name");
assert.strictEqual(one(on("TRIM-431.pdf", "Re: Quote 2370 – Red Mesa Lot 10 – Homestead Electric")), "#8004", "an old quote number leads to its job");
assert.match(on("TRIM-431.pdf", "Re: Quote 2370")[0].why, /Quote #2370 became #8004/);
const two = M.verdict(on("Barn New Layout.pdf", "801 East Barn Lane"));
assert.deepStrictEqual([two.result, two.picks.map(l => l.key).sort()], ["several", ["Q9001", "Q9002"]], "two quotes at one address: both named, neither picked");
assert.strictEqual(on("RIVERA_50PERCENT.pdf").length, 1, "one quote listed twice (Simpro and the app's card) is one lead");
assert.strictEqual(one(on("Panel Layout.pdf", "Re: Coordination", {}, { threadTo: ["#8006"] })), "#8006", "where the rest of the email thread went");
for (const [f, s] of [["Remodel Plans 10-30-2026.pdf", "Fwd: New Project - Karson Condo Remodel"], ["11.25.2026 - MARSH.pdf", "Bids on two plans - attached"], ["Basement-Electrical-rev2.pdf", "Provo Basement Finish Electrical Quote (~1,100 sq ft)"], ["20250818_145WP_Plans.pdf", ""]])
  assert.deepStrictEqual(on(f, s), [], `${f}: dates and shared words point nowhere`);

// One look per lead, and the Routine's own last guess is not a lead.
const it = { type: "email_pdf", inboxFileId: "f", filename: "Heat cable.pdf", decision: { bestGuess: "#8008" } };
assert.strictEqual(M.leadsFor(it, cand)[0].how, "guess");
assert.deepStrictEqual(M.newLeads(it, M.leadsFor(it, cand)), []);
const lee = { type: "email_pdf", inboxFileId: "f", filename: "Lee set.pdf" }, L = M.leadsFor(lee, cand);
assert.ok(M.newLeads(lee, L).length);
assert.deepStrictEqual(M.newLeads({ ...lee, leadsTried: L.map(l => l.key) }, L), [], "tried leads don't come back");
assert.deepStrictEqual(M.newLeads({ ...lee, leadLooks: M.MAX_LEAD_LOOKS }, L), [], "and there is a ceiling");
assert.deepStrictEqual(M.newLeads({ ...lee, waitingFor: { number: "8001" } }, L), [], "a plan waiting for its folder is already decided");
assert.deepStrictEqual(M.newLeads({ ...lee, inboxFileId: "" }, L), [], "no file, nothing to file");

// Sitting on the wrong job?
assert.strictEqual(M.wrongPlace("FINCH - CD 01.pdf", "#8006", cand).key, "#8007");
for (const [f, own] of [["Moss Full Set.pdf", "#8006"], ["Lighting Schedule.pdf", "#8006"], ["Design Package.pdf", "#8006"], ["Moss and Finch.pdf", "#8006"], ["Lee cabinets.pdf", "#8002"], ["FINCH - CD 01.pdf", "#8007"], ["FINCH.pdf", "#1"]])
  assert.strictEqual(M.wrongPlace(f, own, cand), null, `${f} on ${own} is left alone`);

const cats = { "PL02713 LEE SPECS.pdf": "appliance", "Moss Appliance Package.pdf": "appliance", "Sub-Zero Wolf quote.pdf": "appliance", "Lee Home Cabinetry Plans V1.pdf": "cabinet", "MWC Moss (12-14-26).pdf": "cabinet", "Lighting Specs.pdf": "specs", "Lighting Schedule.pdf": "specs",
  "TRIM-431TW_spec.pdf": "specs", "Moss Design Package.pdf": "design", "Post Redline Walk.pdf": "redlines", "Lee - Final set.pdf": "plans", "": "plans" };
for (const [f, c] of Object.entries(cats)) assert.strictEqual(M.guessCategory(f), c, f);
// The app's copy of the category rule (App.js planCatGuess) has to say the same.
const app = require("fs").readFileSync(require("path").join(__dirname, "../src/App.js"), "utf8").match(/const planCatGuess = (\(name\) => \{[\s\S]*?\n\});/);
const planCatGuess = eval(`(${app[1]})`);
for (const f of Object.keys(cats)) assert.strictEqual(planCatGuess(f), cats[f], `App.js: ${f}`);
console.log("planintake-match-test: leads, side work, looks, wrong job, categories passed");
