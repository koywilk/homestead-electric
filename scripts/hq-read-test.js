// hq-read-test.js — gate for functions/hqRead.js (HQ job costs / POs / invoices / schedule next to Simpro, SW v820).
"use strict";
const assert = require("assert");
const R = require("../functions/hqRead.js");
let n = 0;
const ok = (c, m) => { assert.ok(c, m); n++; };
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); n++; };

// Job costs: wrapped list, cost centers nested, labor cost and margin sent anyway → never taken.
const jc = R.jobCostsOf({ job_costs: [{ job_number: 1481, name: "Tuhaye Lot 10", cost_centers: [
  { id: "hq-1", simpro_id: 19498, name: "Base Rough In", estimated_hours: "120", actual_hours: 98.5, estimated_material: "$4,200.00", sell: 18000, invoiced_percent: "60%", labor_cost: 5000, margin: 0.31 },
  { id: "hq-2", name: "Base Finish", estimated_hours: 60 }] }], next: null });
const cc = jc.byJob.get("1481").ccs;
eq(cc.length, 2, "two cost centers");
eq([cc[0].hrsEst, cc[0].hrsUsed, cc[0].matEst, cc[0].sell, cc[0].invoicedPct], [120, 98.5, 4200, 18000, 60], "numbers read from strings and numbers");
eq([cc[0].laborCost, cc[0].margin], [R.NOT_SENT, R.NOT_SENT], "labor cost and margin are never taken from HQ");
ok(cc[0].invoicedEstimate === true, "every HQ invoiced % is an estimate");
eq(cc[1].matAct, null, "a missing number stays missing, never 0");
ok(jc.dropped.includes("cost_centers[].labor_cost") && jc.dropped.includes("cost_centers[].margin"), "dropped field names are reported");
ok(jc.keys.includes("cost_centers[].invoiced_percent"), "field names reported for the first read");
// One row per cost center, bare list.
const flat = R.jobCostsOf([{ job_number: "1481", cost_center_id: "hq-9", cost_center_name: "Generator", bid_hours: 8 }]);
eq(flat.byJob.get("1481").ccs[0].hrsEst, 8, "flat rows grouped by job");
eq(R.jobCostsOf({ weird: true }).count, 0, "unknown shape reads as nothing, no error");

// Compare with Simpro: Simpro id first, then name; diffs listed.
const simpro = R.simproCcs([{ s: "Base", cc: "Base Rough In", hrsEst: 120, hrsUsed: 100, matEst: 4200, matAct: 3000, sell: 18000 }, { s: "Base", cc: "Base Finish", hrsEst: 60 }],
  [{ id: 19498, name: "Base Rough In", sectionName: "Base", claimedPct: 100 }, { id: 19499, name: "Base Finish", sectionName: "Base", claimedPct: 0 }, { id: 19500, name: "Dimmers", sectionName: "CO 1", claimedPct: 0 }]);
eq(simpro.map(x => [x.name, x.simproId, x.invoicedPct]), [["Base Rough In", "19498", 100], ["Base Finish", "19499", 0], ["Dimmers", "19500", 0]], "Simpro rows + live claimed %");
const cmp = R.compareCosts(simpro, cc);
eq(cmp.map(r => [r.name, r.match]), [["Base Rough In", "both"], ["Base Finish", "both"], ["Dimmers", "simpro-only"]], "matched by id, then name");
eq(cmp[0].diffs, ["Hours used", "Invoiced %"], "differences named");

// POs and invoices.
const pos = R.posOf({ purchase_orders: [{ id: "p1", number: "PO-4471", job_number: 1481, vendor_name: "CED", status: "Received", total: 812.4 }, { id: "p2", number: "5000", job_number: 1500 }] });
eq(pos.list.length, 2, "PO rows");
const pc = R.comparePos([{ id: "4471", vendor: "CED" }, { id: "4480" }], pos.list.filter(p => p.jobNo === "1481"));
eq(pc.map(r => [r.number, r.match]), [["4471", "both"], ["4480", "simpro-only"]], "POs matched by number");
const inv = R.invoicesOf([{ invoice_number: "INV-22", job_number: 1481, total: "9000", percent: 50 }]);
ok(inv.list[0].percentEstimate === true && inv.list[0].total === 9000, "invoice read, percent marked estimate");

// Schedule.
const hs = R.scheduleOf({ schedule: [{ date: "2026-12-30", staff_name: "Keegan Wilkinson", job_number: 1481, starts_at: "2026-12-30T07:00:00-07:00", ends_at: "17:00" }] });
eq([hs.list[0].start, hs.list[0].end], ["07:00", "17:00"], "times read from ISO or HH:MM");
const ss = R.simproScheduleFor([{ Type: "job", Date: "2026-12-30", Reference: "1481-19498", Staff: { Name: "Keegan Wilkinson" }, Blocks: [{ StartTime: "07:00", EndTime: "17:00" }] },
  { Type: "job", Date: "2026-12-30", Reference: "1500-1", Staff: { Name: "X" }, Blocks: [{ StartTime: "07:00", EndTime: "17:00" }] }], "1481");
const sc = R.compareSchedule(ss, hs.list);
eq(sc.map(r => [r.staffName, r.match, r.diff]), [["Keegan Wilkinson", "both", false]], "schedule matched by day + name");

// Who can see it.
const acc = (u) => u.access || "limited";
ok(R.canSeeCosts({ id: "koy" }, acc) && R.canSeeCosts({ id: "u_j", access: "admin" }, acc), "Koy and admins");
ok(!R.canSeeCosts({ id: "u_k", access: "manager" }, acc) && !R.canSeeCosts({ id: "u_c", access: "limited" }, acc) && !R.canSeeCosts({ id: "u_j", access: "admin", active: false }, acc), "never managers, crew or turned-off admins");
eq(R.listOf({ data: [1], next: "https://x" }, ["data"]).next, "https://x", "next link read");

console.log(`hq-read-test: ${n} checks passed`);
