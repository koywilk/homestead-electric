// quote-cards-test.js — functions/quoteCards.js (quote cards from Simpro) and the Robison rows on Upcoming
// (functions/upcomingPull.js + src/upcomingModel.js). SW v804, Koy 2026-12-15. Fixtures shaped like the Simpro reads of 2026-12-15.
"use strict";
const Q = require("../functions/quoteCards.js");
const U = require("../functions/upcomingPull.js");
const M = require("../src/upcomingModel.js");
const JS = require("../functions/jobShape.js");
let fails = 0;
const ok = (c, m) => { if (!c) { fails++; console.error("FAIL " + m); } else console.log("ok   " + m); };
const bg = (v) => [{ CustomField: { Name: "Business Group" }, Value: v }];
const raw = (id, name, o = {}) => ({ ID: id, Name: name, Status: { ID: o.st || 77, Name: "Quote: Follow Up" }, Customer: { ID: o.cid || 78, CompanyName: o.gc || "Robison Build Co" }, Site: { ID: 7000 + id }, JobNo: o.jobNo || null, IsClosed: false, IsVariation: !!o.co, CustomFields: bg(o.bg === undefined ? "Residential" : o.bg) });

// shapeQuote
const s3272 = Q.shapeQuote(raw(3272, "Jones Residence - Alpine"));
ok(s3272.id === "3272" && s3272.customer === "Robison Build Co" && s3272.status === "Follow Up" && !s3272.co && !s3272.commercial, "shape: 3272 Jones Residence - Alpine");
ok(Q.shapeQuote(raw(3494, "Bidet Outlet", { st: 395, co: true })).co, "shape: change order quote flagged");
ok(Q.shapeQuote(raw(3506, "Castro Tire Plaza", { bg: "Commercial" })).commercial && Q.shapeQuote(raw(1, "x", { bg: "Multifamily" })).commercial, "shape: Commercial and Multifamily are commercial");
ok(!Q.shapeQuote(raw(3141, "Skyridge Lot 179", { bg: null })).commercial, "shape: blank business group counts as residential");

// planNewCards
const quotes = [raw(3272, "Jones Residence - Alpine"), raw(3494, "Bidet Outlet", { st: 395, co: true }), raw(3506, "Castro Tire Plaza", { bg: "Commercial" }),
  raw(3508, "Latu Residence"), raw(3461, "Jones Residence - Mapleton"), raw(3433, "Hales Residence - Highland"), raw(3442, "Mott Residence - Alpine"), raw(2691, "Peterson Residence - Midway", { jobNo: 1456 }), raw(3100, "Becker Residence")].map(Q.shapeQuote);
const appJobs = [
  { id: "a1", type: "quote", name: "Latu Residence", quoteNumber: "Q-001" },                     // old card, links by name
  { id: "a2", type: "quote", name: "Hales Residence - Highland", simproQuoteNo: "3433" },        // already linked
  { id: "a3", type: "", name: "Peterson Residence - Midway", simproNo: "1456" },                  // quote already a job
  { id: "a4", type: "", name: "Becker Residence", simproNo: "1331" },                             // job with the same name on the board
  { id: "a5", type: "quote", name: "Mott Residence - Alpine", deleted: true, simproQuoteNo: "" },
];
const plan = Q.planNewCards({ quotes, appJobs, made: { 3461: "gone1" } });
const ids = plan.create.map(q => q.id).sort();
ok(JSON.stringify(ids) === JSON.stringify(["3272", "3442"]), "create: 3272 Jones Alpine and 3442 Mott only (got " + ids + ")");
ok(plan.link.length === 1 && plan.link[0].jobId === "a1" && plan.link[0].quoteId === "3508", "link: old Q-001 card 'Latu Residence' gets quote 3508, no second card");
ok(plan.skipped["change order quote"] === 1 && plan.skipped.commercial === 1, "skip: change order and commercial quotes");
ok(plan.skipped["card already made"] === 1, "skip: a card made before (and deleted since) never comes back");
ok(plan.skipped["card already has this quote #"] === 1 && plan.skipped["already a job"] === 1 && plan.skipped["a job with this name is on the board"] === 1, "skip: linked card, converted quote, same-name job");
const withComm = Q.planNewCards({ quotes, appJobs, made: { 3461: "x" }, commercial: true });
ok(withComm.create.some(q => q.id === "3506"), "commercial on: commercial quotes get cards");
const two = Q.planNewCards({ quotes: [raw(1, "Smith Residence"), raw(2, "Smith Residence")].map(Q.shapeQuote), appJobs: [{ id: "x", type: "quote", name: "Smith Residence" }] });
ok(two.link.length === 0 && two.create.length === 2, "two quotes with one name: no guess, both get cards");

// newCard
let n = 1765800000000; const uid = () => String(++n);
const card = Q.newCard(JS, uid, { ...s3272, address: "123 Main St, Alpine" }, "2026-12-15T16:00:00.000Z");
ok(card.type === "quote" && card.simproQuoteNo === "3272" && card.quoteNumber === "" && card.name === "Jones Residence - Alpine" && card.gc === "Robison Build Co" && card.foreman === "Unassigned" && card.address === "123 Main St, Alpine", "new card: quote 3272 with Simpro name, GC, address");
ok(card.id && !card.simproNo && !("division" in card), "new card: own id, no Simpro job #, residential");
const blank = JS.blankJob(() => "1");
ok(card.roughStatus === blank.roughStatus && card.finishStatus === blank.finishStatus, "new card: rough / finish status are the blank job's defaults (nothing set)");

// planConversions
const cards = [{ id: "c1", type: "quote", simproQuoteNo: "3205" }, { id: "c2", type: "quote", simproQuoteNo: "2691" }, { id: "c3", type: "quote", simproQuoteNo: "3272" }];
const conv = Q.planConversions({ cards, info: { 3205: { jobNo: "1490" }, 2691: { jobNo: "1456" } }, appJobs });
ok(conv.length === 2 && conv.find(c => c.jobId === "c1").action === "convert" && conv.find(c => c.jobId === "c1").jobNo === "1490", "convert: quote 3205 became job 1490, the card turns into job 1490");
ok(conv.find(c => c.jobId === "c2").action === "archive", "convert: job 1456 already on the board, the quote card is archived (reversible), not a duplicate");

// Robison on Upcoming
ok(U.ALWAYS_CUSTOMERS[78] === "Robison Build Co", "Robison Build Co is customer 78");
ok(U.alwaysQuoteOk(raw(3272, "Jones Residence - Alpine")) && !U.alwaysQuoteOk(raw(3494, "Bidet", { st: 395, co: true })) && !U.alwaysQuoteOk(raw(2196, "RUMA Med Spa", { bg: "Commercial" })), "Robison: open quotes yes, change orders and commercial no");
(async () => {
  const calls = [];
  const get = async (path) => {
    calls.push(path);
    if (path.startsWith("/quotes/?Status.ID=428")) return [{ ID: 3244, Name: "Bird Sports Court Addition - Highland", Status: { ID: 428, Name: "Quote: Won - Verbal" }, Customer: { CompanyName: "Robison Build Co" }, IsClosed: false }];
    if (path.startsWith("/quotes/?Customer.ID=78")) return [raw(3244, "Bird Sports Court Addition - Highland", { st: 428 }), { ...raw(3272, "Jones Residence - Alpine"), Total: { ExTax: 1000 }, DateModified: "2026-12-12T00:11:17-07:00" }, raw(3494, "Bidet", { st: 395, co: true }), raw(2196, "RUMA Med Spa", { bg: "Commercial" })];
    if (path.startsWith("/schedules/")) return [];
    return null;
  };
  const pull = await U.runUpcomingPull({ get, upcomingItems: [], appJobs: [], now: new Date(2026, 11, 15, 9, 0) });
  ok(pull.quotes["3272"] && pull.quotes["3272"].always === "Robison Build Co" && pull.quotes["3272"].kind === "out", "pull: 3272 kept at its Simpro status, marked Robison");
  ok(pull.quotes["3244"].kind === "verbal" && !pull.quotes["3494"] && !pull.quotes["2196"], "pull: verbal stays verbal; CO and commercial left out");
  ok(pull.counts.always === 2, "pull: counts.always");
  ok(!calls.some(p => /PUT|POST|PATCH/.test(p)), "pull: reads only");
  const up = M.buildUpcoming({ upcoming: [], jobs: [], pull, now: new Date(2026, 11, 15, 9, 0) });
  const r = up.rows.find(x => x.no === "3272");
  ok(r && r.kind === "sure" && r.isQuote && r.gc === "Robison Build Co" && r.name === "Jones Residence - Alpine", "list: 3272 Jones Residence - Alpine shows as All their work");
  ok(up.rows.find(x => x.no === "3244").kind === "verbal", "list: Bird still Verbal win");
  const vf = M.FILTERS ? M.FILTERS.find(f => f[0] === "verbal") : null;
  ok(!vf || vf[2](r), "Verbal win chip includes Robison rows");
  // a Robison quote on the board reads All their work too
  const up2 = M.buildUpcoming({ upcoming: [{ id: "u1", name: "#3272 - Jones Residence" }], jobs: [], pull: { ...pull, board: { u1: { kind: "quote", no: "3272" } }, boardNos: ["3272"] }, now: new Date(2026, 11, 15, 9, 0) });
  ok(up2.rows.filter(x => x.no === "3272").length === 1 && up2.rows.find(x => x.no === "3272").kind === "sure", "board row 3272: once, All their work");
  // a Robison quote with a job in the app doesn't show twice
  const up3 = M.buildUpcoming({ upcoming: [], jobs: [{ id: "j", name: "Jones", simproNo: "3272", roughStatus: "" }], pull, now: new Date(2026, 11, 15, 9, 0) });
  ok(!up3.rows.some(x => x.src === "simpro" && x.no === "3272"), "no Simpro row when the app has that number");
  console.log(fails ? `\n${fails} FAILED` : "\nall quote-cards checks passed");
  process.exit(fails ? 1 : 0);
})();
