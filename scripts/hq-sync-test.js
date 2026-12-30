// hq-sync-test.js — gate for functions/hqSync.js (clock hours into Josh's HQ, SW v819). Pure logic, no network.
"use strict";
const assert = require("assert");
const HQ = require("../functions/hqSync.js");
let n = 0;
const ok = (c, m) => { assert.ok(c, m); n++; };
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); n++; };

// Denver is UTC-7 in December.
const day = "2026-12-14";
const iso = (hh, mm, d = day) => new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10), hh + 7, mm)).toISOString();

const staff = HQ.staffList({ staff: [{ staff_id: "s1", name: "Keegan Wilkinson", email: "keegan@x.com" }, { staff_id: "s2", name: "Austin Smith" }, { staff_id: "s3", name: "Austin Jones" }] });
eq(staff.length, 3, "staff list read from a wrapped answer");
eq(HQ.matchStaff({ name: "keegan  wilkinson" }, staff).id, "s1", "match by name");
eq(HQ.matchStaff({ name: "Someone", email: "KEEGAN@x.com" }, staff).id, "s1", "match by email first");
eq(HQ.matchStaff({ name: "Austin" }, staff), null, "a first name alone that fits two is not guessed");
// v823: HQ's real staff rows (Dec 29): id, given_name, family_name, position, role, crew_lead_id; no name or email.
const real = HQ.staffList({ at: "x", data: [{ id: "st_9", given_name: "Keegan", family_name: "Wilkinson", position: "Foreman", role: "field", crew_lead_id: null }, { id: "st_10", given_name: "Austin", family_name: "Schut" }] });
eq(real.map(s => [s.id, s.name]), [["st_9", "Keegan Wilkinson"], ["st_10", "Austin Schut"]], "given_name + family_name read as the name");
eq(HQ.matchStaff({ name: "Keegan Wilkinson" }, real).id, "st_9", "Keegan matches by name on HQ's real rows");

const jobs = HQ.jobsMap([{ job_number: 1484, name: "Lot 1", cost_centers: [{ id: "hq-a", name: "Rough In", simpro_id: 901 }, { id: "hq-b", name: "Finish" }] },
  { job_number: "1500", cost_centers: [{ id: "hq-c", name: "Base Rough In" }, { id: "hq-d", name: "Base Rough In" }] }]);
ok(jobs.has("1484") && jobs.has("1500"), "jobs map keyed by job number");
eq(HQ.matchCc(jobs.get("1484"), { jobNo: "1484", ccId: 901, ccName: "whatever" }).cc.id, "hq-a", "cost center by Simpro id");
eq(HQ.matchCc(jobs.get("1484"), { jobNo: "1484", ccId: 0, ccName: "finish" }).cc.id, "hq-b", "cost center by name");
ok(/more than one/.test(HQ.matchCc(jobs.get("1500"), { jobNo: "1500", ccName: "Base Rough In" }).why), "two same-named cost centers are not guessed");

// Lunch splits a block in two; times are Denver 24-hour.
const lunch = { id: "b1", kind: "job", jobNo: "1484", jobName: "Lot 1", ccId: 901, ccName: "Rough In", start: iso(7, 0), end: iso(15, 30), pauses: [{ start: iso(12, 0), end: iso(12, 30) }], note: "Wired kitchen" };
const p = HQ.piecesOf(lunch);
eq(p.map(x => [x.starts_at, x.ends_at]), [["07:00", "12:00"], ["12:30", "15:30"]], "lunch makes two pieces");
// Past midnight → two entries on two days.
const late = { id: "b9", kind: "job", jobNo: "1484", ccId: 901, ccName: "Rough In", start: iso(22, 0), end: iso(1, 0, "2026-12-15"), pauses: [] };
const q = HQ.piecesOf(late);
eq(q.map(x => [x.day, x.starts_at, x.ends_at]), [["2026-12-14", "22:00", "23:59"], ["2026-12-15", "00:00", "01:00"]], "past midnight splits by day");
eq(HQ.piecesOf({ ...lunch, end: "" }), [], "a running block has no pieces");

const doc = { day, blocks: [lunch,
  { id: "b2", kind: "activity", activity: "Shop", start: iso(15, 30), end: iso(16, 0), pauses: [] },
  { id: "b3", kind: "job", jobNo: "9999", ccId: 5, ccName: "Rough In", start: iso(16, 0), end: iso(16, 30), pauses: [] },
  { id: "b4", kind: "job", jobNo: "1484", ccId: 0, ccName: "", start: iso(16, 30), end: iso(17, 0), pauses: [] },
  { id: "b5", kind: "job", jobNo: "1484", ccId: 901, ccName: "Rough In", start: iso(17, 0), end: "", pauses: [] }] };
const plan = HQ.planDay(doc, { uid: "u_k", staffId: "s1", jobs, prevSent: ["cc-u_k-2026-12-14-b1-1", "cc-u_k-2026-12-14-old-1"] });
eq(plan.entries.length, 2, "only the matched job block goes, as two lunch pieces");
eq(plan.entries[0], { external_id: "cc-u_k-2026-12-14-b1-1", job_number: 1484, job_cost_center_id: "hq-a", staff_id: "s1", work_date: day, starts_at: "07:00", ends_at: "12:00", multiplier: 1, notes: "Wired kitchen" }, "entry shape Josh asked for, multiplier 1");
eq(plan.held.map(h => h.blockId), ["b2", "b3", "b4"], "activity, closed job and no cost center are held, the running one is skipped");
eq(plan.deletes, [{ external_id: "cc-u_k-2026-12-14-old-1", deleted: true }], "a piece that's gone is sent as deleted");
const noStaff = HQ.planDay(doc, { uid: "u_k", staffId: "", jobs, prevSent: [] });
eq(noStaff.entries.length, 0, "no HQ person = nothing goes");
eq(HQ.hashOf(plan), HQ.hashOf(HQ.planDay(doc, { uid: "u_k", staffId: "s1", jobs, prevSent: ["cc-u_k-2026-12-14-b1-1", "cc-u_k-2026-12-14-old-1"] })), "same day, same hash");

// Results: one ok, one locked, one failed, the delete ok.
const res = HQ.readResults({ results: [
  { external_id: "cc-u_k-2026-12-14-b1-1", status: "updated" },
  { external_id: "cc-u_k-2026-12-14-b1-2", status: "error", error: "Day already sent to SimPro" },
  { external_id: "cc-u_k-2026-12-14-old-1", ok: true }] }, ["cc-u_k-2026-12-14-b1-1", "cc-u_k-2026-12-14-b1-2", "cc-u_k-2026-12-14-old-1"], true);
ok(res.get("cc-u_k-2026-12-14-b1-1").ok, "updated counts as ok");
ok(res.get("cc-u_k-2026-12-14-b1-2").locked, "sent-to-Simpro answer reads as locked");
const hq = HQ.hqAfter({ sent: ["cc-u_k-2026-12-14-b1-1", "cc-u_k-2026-12-14-old-1"] }, plan, res, "2026-12-17T00:00:00Z", "Koy");
eq(hq.sent.sort(), ["cc-u_k-2026-12-14-b1-1", "cc-u_k-2026-12-14-b1-2"], "sent list: ok + locked in, deleted out");
eq([hq.failed, hq.locked, hq.heldCount], [0, 1, 3], "counts");
eq(HQ.markOf(hq), "Locked", "office mark");
const failed = HQ.readResults({ results: [{ external_id: "x", ok: false, error: "Unknown job" }] }, ["x", "y"], true);
ok(!failed.get("x").ok && !failed.get("x").locked && !failed.get("y").ok, "a failure and a missing answer both read as not sent");
const tplan = HQ.planDay(doc, { uid: "u_k", staffId: "s1", jobs, prevSent: [], notePrefix: HQ.TEST_NOTE });
ok(tplan.entries.every(e => e.notes.startsWith("TEST: ")), "test sends start the note with TEST:");
ok(tplan.entries.every(e => !/simpro/i.test(e.notes)), "test notes say nothing about Simpro");
const rm = HQ.planDay(doc, { uid: "u_k", staffId: "s1", jobs: new Map(), prevSent: ["a", "b"], removeAll: true });
eq([rm.entries.length, rm.deletes.map(d => d.external_id)], [0, ["a", "b"]], "remove takes back everything sent for the day");
eq(HQ.modeOf({ hq: { mode: "test" } }), "test", "mode read");
eq(HQ.modeOf(null), "off", "off by default");

// v826: Keegan only, fixed in code; On sends by itself for Jan 5, 2027 only.
eq(HQ.HQ_SENDERS, ["u_1773780761778"], "only Keegan is on the senders list");
ok(HQ.canSend("u_1773780761778") && !HQ.canSend("u_someone") && !HQ.canSend("") && !HQ.canSend(null), "anyone else can't send");
ok(HQ.autoDayOk("2027-01-05") && !HQ.autoDayOk("2027-01-06") && !HQ.autoDayOk("2027-01-04") && !HQ.autoDayOk("2026-12-28") && !HQ.autoDayOk("") && !HQ.autoDayOk(null), "auto sends cover Jan 5, 2027 only");
console.log(`hq-sync-test: ${n} checks passed`);
