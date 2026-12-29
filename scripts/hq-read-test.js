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

// v821, the real shape from the first read (Dec 29): one job-costs row per job, nested actual / estimate.
const real = R.jobCostsOf({ job_costs: [{ job_id: "hq-job-77", job_number: 1304, name: "Webb", site: "x", stage: "Invoiced", foreman: "K",
  actual: { hours: 448.2, materials: "19,089" }, estimate: { cost: 1, hours: 395.3, labor: 2, margin: 0.3, materials: 12500 }, sell: 50000, invoiced: 50000, invoiced_pct: 100,
  hours_over: 52.9, hours_used_pct: 113, materials_over: 1 }] });
const wg = real.byJob.get("1304");
eq(wg.ccs.length, 0, "a job row is not turned into a cost center");
eq([wg.total.hrsEst, wg.total.hrsUsed, wg.total.matEst, wg.total.matAct, wg.total.sell, wg.total.invoicedPct], [395.3, 448.2, 12500, 19089, 50000, 100], "job totals read from actual / estimate");
eq([wg.total.laborCost, wg.total.margin], [R.NOT_SENT, R.NOT_SENT], "labor cost and margin still never taken");
ok(["estimate.cost", "estimate.labor", "estimate.margin"].every(k => real.dropped.includes(k)), "estimate.cost, estimate.labor and estimate.margin are not taken");
eq(real.ids.get("hq-job-77"), "1304", "HQ job id → job number");
eq(real.stages, { Invoiced: 1 }, "stages counted");
// A row that names only HQ's job id finds its job through the job-costs rows.
const invById = R.invoicesOf({ invoices: [{ id: "i1", job_id: "hq-job-77", total: 1000 }, { id: "i2", total: 5 }] }, real.ids);
eq(invById.list.map(x => x.jobNo), ["1304", ""], "invoice by job id");
eq(R.rowsForJob(invById.list, "1304"), { kept: [invById.list[0]], sent: 2, noJob: 1 }, "sent, kept and no-job counts so empty never hides rows");
// Simpro job totals: sums, sell-weighted invoiced %; nothing to add stays null.
const st = R.simproTotals([{ hrsEst: 100, hrsUsed: 80, matEst: 1000, matAct: 900, sell: 10000, invoicedPct: 100 }, { hrsEst: 50, hrsUsed: null, sell: 10000, invoicedPct: 0 }, { hrsEst: null, sell: null, invoicedPct: 50 }]);
eq([st.hrsEst, st.hrsUsed, st.matEst, st.sell, st.invoicedPct], [150, 80, 1000, 20000, 50], "Simpro totals");
eq(R.simproTotals([]).hrsEst, null, "no cost centers → null, never 0");
const ct = R.compareTotals(st, { hrsEst: 150, hrsUsed: 98, matEst: 1000, matAct: null, sell: 20000, invoicedPct: 50 });
eq(ct.filter(t => t.differs).map(t => t.label), ["Hours used"], "only real differences flagged; a missing side is never a difference");
eq(R.compareTotals(st, null).every(t => t.hq === null && !t.differs), true, "no HQ row → blanks, no differences");
// Schedule: HQ's shift with no name pairs by exact day + minutes, never takes a guessed name; a named one by name.
const simS = [{ date: "2026-12-28", staffName: "Keegan Wilkinson", start: "06:43", end: "10:05" }, { date: "2026-12-28", staffName: "Austin Schut", start: "06:44", end: "10:03" }];
const hqS = R.scheduleOf({ schedule: [{ date: "2026-12-28", job_number: 1107, starts_at: "06:43", ends_at: "10:05" }, { date: "2026-12-28", job_number: 1107, starts_at: "06:44", ends_at: "10:03" }] }).list;
const byTime = R.compareSchedule(simS, hqS);
eq(byTime.map(r => [r.staffName, r.match]), [["Austin Schut", "time"], ["Keegan Wilkinson", "time"]], "Kweller's two shifts pair by time");
ok(byTime.every(r => !r.hq.staffName), "HQ's shift keeps no guessed name");
eq(R.compareSchedule(simS, [{ date: "2026-12-28", staffName: "", start: "07:00", end: "10:05" }]).filter(r => r.match === "hq-only").length, 1, "different minutes stay one-sided");
const names = R.staffNames({ staff: [{ staff_id: "s9", name: "Keegan Wilkinson" }, { id: "s10", first_name: "Austin", last_name: "Schut" }] });
eq([names.get("s9"), names.get("s10")], ["Keegan Wilkinson", "Austin Schut"], "GET staff → names by id");
eq(R.scheduleOf([{ date: "2026-12-28", staff: { id: "s9" }, job_number: 1107 }]).list[0].staffId, "s9", "nested staff id read");
// HQ's own words on a refusal.
eq(R.errText({ error: { message: "job_number is required" } }), "job_number is required", "400 message kept");
eq(R.errText("x".repeat(400)).length, 158, "long answers trimmed");

// v822, the live 1107 read (Dec 29): wrapper { at, data }, shifts with staff_id only, activity rows, PO amounts.
eq(R.listOf({ at: "x", data: { job_number: 1107 } }, ["data"]).rows.length, 1, "one row sent bare under data is a list of one");
eq(R.jobCostsOf({ at: "x", data: [{ job_id: "j", job_number: 1107, actual: { hours: 1 } }] }).byJob.has("1107"), true, "job costs under { at, data }");
const st2 = R.staffNames({ at: "x", data: [{ id: "uuid-1", staff_id: "S-9", first_name: "Keegan", last_name: "Wilkinson" }, { id: "uuid-2", display_name: "Austin Schut" }] });
eq([st2.get("uuid-1"), st2.get("S-9"), st2.get("uuid-2")], ["Keegan Wilkinson", "Keegan Wilkinson", "Austin Schut"], "every staff id field names the person");
eq(R.staffShape({ at: "x", data: [{ id: "a", name: "A" }] }).rows, 1, "staff shape counted");
const sch2 = R.scheduleOf({ at: "x", data: [{ day: "2026-12-28", staff_id: "S-9", job_number: 1107, job_cost_centre_id: "cc-1", starts_at: "06:43", ends_at: "10:05", activity: "Job", source: "simpro" },
  { day: "2026-12-28", staff_id: "S-9", activity: "Shop", source: "simpro" }, { day: "2026-12-29", staff_id: "S-10" }] }).list;
eq([sch2[0].date, sch2[0].costCenterId, sch2[0].activity], ["2026-12-28", "cc-1", "Job"], "day, British cost centre id and activity read");
eq(R.activitiesOf(sch2), { Shop: 1, "(not named)": 1 }, "rows with no job counted by activity");
const pa = R.comparePos([{ id: "7765", total: 878.28 }, { id: "7764", total: 293.26 }, { id: "7700", total: null }],
  R.posOf({ at: "x", data: [{ number: "7765", job_number: 1107, subtotal: 878.28, total: 943.71 }, { number: "7764", job_number: 1107, subtotal: 300 }, { number: "7700", job_number: 1107, subtotal: 5 }] }).list);
eq(pa.map(r => [r.number, r.amountDiffers]), [["7765", false], ["7764", true], ["7700", false]], "PO amounts: HQ's subtotal against Simpro's before-tax total; a missing side never differs");

// v823, the live v822 read of 1107 (Dec 29): rounding gaps, invoices as { hq, simpro: [...] }, given / family names.
const rt = R.compareTotals({ hrsEst: 888.3, hrsUsed: 1289, matEst: 20001, matAct: 43234, sell: 90001, invoicedPct: 46 }, { hrsEst: 888.2, hrsUsed: 1288.9, matEst: 20000, matAct: 44405, sell: 90000, invoicedPct: 46 });
eq(rt.filter(t => t.differs).map(t => t.label), ["Material spent"], "0.1 hour and $1 gaps don't count; the $1,171 gap does");
eq(R.diffsOf({ hrsEst: 10, sell: 100 }, { hrsEst: 10.1, sell: 101 }), [], "cost center rounding gaps don't count either");
const invR = R.invoicesOf({ at: "x", data: { hq: [{ id: "h1", job_number: 1107, total_ex: 50 }], simpro: [
  { simpro_id: 9001, job_numbers: [1107, 1200], date_issued: "2026-11-02", due_date: "2026-11-30", total_ex: 12000, total_inc: 12870, paid: 12000, balance: 0, status: "Paid", type: "Progress", gone_from_simpro: false },
  { simpro_id: 9002, job_numbers: [1300], total_ex: 5 }] } });
eq(invR.list.length, 3, "Simpro's invoices in HQ and HQ's own both read");
eq(invR.split, { simpro: 2, hq: 1 }, "split counted");
eq([invR.list[0].from, invR.list[0].number, invR.list[0].total, invR.list[0].jobNos], ["simpro", "9001", 12000, ["1107", "1200"]], "an invoice naming two jobs");
eq(R.rowsForJob(invR.list, "1107").kept.map(x => x.number || x.id), ["9001", "h1"], "1107's invoices found through job_numbers");
eq(R.rowsForJob(invR.list, "1200").kept.length, 1, "the same invoice counts for its other job");
eq(R.invoicesOf({ at: "x", data: { hq: { invoices: [{ id: "h2", job_number: 1 }] }, simpro: [] } }).list[0].from, "hq", "HQ's own part as an object holding a list");
eq(R.invoicesOf({ at: "x", data: [] }).list.length, 0, "a plain empty list still reads as empty");
eq(R.staffNames({ at: "x", data: [{ id: "u1", given_name: "Keegan", family_name: "Wilkinson", role: "foreman" }] }).get("u1"), "Keegan Wilkinson", "given_name + family_name");

console.log(`hq-read-test: ${n} checks passed`);
