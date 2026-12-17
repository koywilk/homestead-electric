#!/usr/bin/env node
// start-cal-test.js — src/startCal.js (SW v727): days = hours ÷ 40 Mon–Thu rounded up, colors, lanes.
"use strict";
const S = require("../src/startCal.js");
let bad = 0;
const ok = (c, m) => { console.log((c ? "ok   " : "FAIL ") + m); if (!c) bad++; };
const D = (y, m, d) => new Date(y, m - 1, d, 12);
ok(S.daysFor(200) === 5 && S.daysFor(230) === 6 && S.daysFor(40) === 1 && S.daysFor(null) === 1, "200 h = 5 days, 230 h = 6 (rounded up), no hours = 1");
const wd = S.workdays(D(2026, 12, 7), 5);
ok(wd.length === 5 && S.ymd(wd[4]) === "2026-12-14", "5 workdays from Mon 12/7 skip Fri–Sun: ends Mon 12/14");
ok(S.ymd(S.workdays(D(2026, 12, 11), 1)[0]) === "2026-12-14", "a Friday start moves to Monday");
ok(S.workdays(D(2026, 12, 21), 4, iso => iso === "2026-12-24").map(S.ymd).join() === "2026-12-21,2026-12-22,2026-12-23,2026-12-28", "a holiday is skipped");
const rows = [
  { key: "a", src: "job", no: "2978", name: "Perkes", phase: "rough", start: D(2026, 12, 7), confirmed: true, hrsLeft: 900 },
  { key: "b", src: "job", no: "1438", name: "Miller", phase: "finish", start: D(2026, 12, 8), confirmed: true, hrsLeft: 80 },
  { key: "c", src: "board", no: "2901", name: "Chaudry", phase: "rough", start: D(2026, 12, 14), confirmed: false, hrsLeft: 200 },
  { key: "d", src: "job", no: "1260", name: "Colton", phase: "finish", start: D(2026, 11, 16), confirmed: true, onHold: true },
  { key: "e", src: "rt", kind: "rt", no: "998", name: "Forth", start: D(2026, 12, 8) },
  { key: "f", src: "board", no: "3205", name: "Farnsworth", start: null },
];
const C = S.buildStartCal({ rows, phaseHours: { "2978": { r: [0, 240] } }, bookings: { "2978": { "2026-12-07": { who: ["Keegan"] } } }, now: D(2026, 12, 4), weeks: 3, startWk: 1 });
const by = (k) => C.items.find(i => i.key === k);
ok(by("a").state === "booked" && by("a").n === 6 && by("a").hoursSrc === "rough hours", "Perkes: confirmed + booked = blue, 240 rough hours = 6 days (phase split beats whole job)");
ok(by("b").state === "unbooked" && by("b").n === 2, "Miller: confirmed, nobody booked = red, 80 h = 2 days");
ok(by("c").state === "est" && by("c").n === 5, "Chaudry: estimated = gray, 200 h = 5 days");
ok(!by("d"), "on hold stays off");
ok(by("e") && by("e").state === "trip" && by("e").n === 1 && S.ymd(by("e").start) === "2026-12-08" && !by("e").booked, "v738: a dated return trip is a one-day bar on its day");
{
  const T = S.buildStartCal({ rows: [
    { key: "t1", src: "rt", kind: "rt", no: "1399", name: "Nielsen", start: D(2026, 12, 2), foreman: "" },
    { key: "t2", src: "rt", kind: "rt", no: "959", name: "Stratton", start: null },
    { key: "t3", src: "rt", kind: "rt", no: "713", name: "Wagstaff", start: D(2026, 12, 10), byOnly: true },
    { key: "t4", src: "rt", kind: "rt", no: "1438", name: "Miller", start: D(2026, 12, 12), tripNo: 2, foreman: "Keegan" },
    { key: "t5", src: "rt", kind: "rt", no: "1321", name: "Micek", start: D(2026, 12, 9), foreman: "Daegan" },
  ], bookings: { "1321": { "2026-12-09": { who: ["Daegan", "Austin"] } } }, now: D(2026, 12, 7), weeks: 2 });
  const t = (k) => T.items.find(i => i.key === k);
  ok(T.passed.some(i => i.key === "t1") && !t("t1"), "a trip whose date passed goes to the passed list");
  ok(T.tripsNoDate.length === 2 && T.noDate.length === 0, "undated and schedule-by trips are counted apart from jobs");
  ok(t("t4") && S.ymd(t("t4").start) === "2026-12-14" && t("t4").offDay && S.ymd(t("t4").tripDate) === "2026-12-12" && t("t4").phase === "Return trip 2", "a Saturday trip sits on Monday, marked, keeping its own date");
  ok(t("t5").booked && t("t5").who.join() === "Daegan,Austin", "booked in Simpro that day: who is on it");
}
ok(C.noDate.length === 1, "no start date counted");
ok(C.weeks[0].segs.length === 3 && C.weeks[0].segs.some(s => s.it.key === "e") && C.weeks[0].segs.find(s => s.it.key === "a").more, "week 1: two job bars and the Forth return trip, Perkes runs into next week");
ok(C.weeks[1].segs.find(s => s.it.key === "a").cont, "week 2: Perkes continues");
const lanesOk = C.weeks.every(w => w.lanes.every(l => l.every((x, i) => l.every((y, j) => i === j || x.b < y.a || x.a > y.b))));
ok(lanesOk, "no two bars overlap in one lane");
// round 2: in-progress phases from today for their hours left; contractor requests carried
{
  const ip = S.inProgressRows([{ id: "j1", simproNo: "889", name: "Rose", roughStatus: "complete", finishStatus: "inprogress", gcRequest: { what: "Trim", wantsOn: "2026-12-10", ready: "not_ready", pushback: "Paint not done" } },
    { id: "j2", simproNo: "1224", name: "Jimenez", roughStatus: "inprogress" }, { id: "j3", simproNo: "1", name: "Done", roughStatus: "complete", finishStatus: "complete" }]);
  ok(ip.length === 2 && ip[0].phase === "finish" && ip[1].phase === "rough" && ip.every(r => r.inProgress && r.confirmed), "in progress: Rose finish, Jimenez rough; done jobs left off");
  const C2 = S.buildStartCal({ rows: ip, phaseHours: { "889": { f: [40, 200] }, "1224": { r: [300, 250] } }, bookings: { "889": { "2026-12-08": { who: ["Louis"] } } }, now: D(2026, 12, 7), weeks: 2 });
  const rose = C2.items.find(i => i.no === "889"), jim = C2.items.find(i => i.no === "1224");
  ok(rose && rose.n === 4 && S.ymd(rose.start) === "2026-12-07" && rose.state === "ipbooked", "Rose: 160 h left from today = 4 days, booked = blue");
  ok(rose.gc && rose.gc.ready === "not_ready" && rose.gc.pushback === "Paint not done", "the contractor request rides on the bar");
  ok(jim && jim.n === 1 && jim.hoursSrc === "bid hours used up" && jim.state === "ipunbooked", "Jimenez: bid hours used up shows 1 day, nobody booked = red");
}
{
  const C3 = S.buildStartCal({ rows: [{ key: "q", src: "board", no: "3205", name: "Farnsworth", start: D(2026, 12, 8), confirmed: false, isQuote: true, hrsLeft: 80 }], now: D(2026, 12, 4), weeks: 2, startWk: 1 });
  ok(C3.items[0].state === "quote", "an estimated quote is its own color, not the signed-job gray");
}
{ // v806: GC request dates and dated notes as one-day markers; Nobody assigned
  const now = D(2026, 12, 15);
  ok(S.ymd(S.noteDate("12/28 flush outlets", now)) === "2026-12-28" && S.ymd(S.noteDate("1/5 start", now)) === "2027-01-05" && S.ymd(S.noteDate("2026-12-30 x", now)) === "2026-12-30" && S.noteDate("Called 12/28", now) === null && S.noteDate("13/40 x", now) === null, "v806: a note's date only when the text starts with one");
  const jobs = [
    { id: "jones", name: "Jones Residence - Alpine", type: "quote", simproQuoteNo: "3272", foreman: "Unassigned", gcRequest: { wantsOn: "2026-12-28", what: "flush floor outlets", ready: "ready" } },
    { id: "mangum", name: "Mangum Residence", simproNo: "920", foreman: "Daegan Smith", gcRequest: { wantsOn: "2026-12-17", what: "radiant heat", ready: "not_ready", pushback: "x" },
      jobNotes: [{ id: "n1", title: "Walk", lines: [{ id: "l1", text: "12/22 meet the homeowner" }, { id: "l2", text: "no date here" }] }], gcLog: [{ id: "g1", kind: "note", text: "12/16 call Adam" }, { id: "g2", kind: "note", text: "12/18 archived", archived: true }] },
    { id: "old", name: "Old", foreman: "Keegan", gcRequest: { wantsOn: "2026-11-01", what: "x", ready: "ready" } },
  ];
  const up = [{ id: "b1", name: "#2701 - Smith Residence", customer: "Robison", gcRequest: { wantsOn: "2026-12-21", what: "rough", ready: "ready" } }, { id: "b2", name: "#2702 - Gone", unlikely: { at: "x" }, gcRequest: { wantsOn: "2026-12-21", what: "rough", ready: "ready" } }];
  const C = S.buildStartCal({ rows: S.markerRows({ jobs, upcoming: up, now }), now, weeks: 6 });
  const f = (name, kind) => C.items.filter(i => i.isMark && i.name === name && (!kind || i.markKind === kind));
  ok(f("Jones Residence - Alpine", "gc").length === 1 && S.ymd(f("Jones Residence - Alpine", "gc")[0].start) === "2026-12-28" && f("Jones Residence - Alpine")[0].nobody && f("Jones Residence - Alpine")[0].state === "gcmark", "v806: Jones (a quote card, no foreman) shows on 12/28, Nobody assigned");
  ok(f("Mangum Residence", "gc")[0].state === "gcno" && !f("Mangum Residence", "gc")[0].nobody, "v806: a Not ready request shows too, red, with its foreman");
  ok(f("Mangum Residence", "note").map(i => S.ymd(i.start)).sort().join() === "2026-12-16,2026-12-22", "v806: dated Job Note line and log note; undated and archived left off");
  ok(f("Smith Residence", "gc").length === 1 && f("Smith Residence", "gc")[0].row.u.id === "b1" && !f("Gone").length, "v806: Upcoming board rows too; Probably not getting it stays off");
  ok(!f("Old").length && C.later === 0, "v806: a marker before this week is left off and not counted as later");
  const C2 = S.buildStartCal({ rows: [{ key: "jmangum", src: "job", j: jobs[1], no: "920", name: "Mangum Residence", phase: "finish", start: D(2026, 12, 17), confirmed: true, foreman: "Daegan Smith", gcRequest: jobs[1].gcRequest }, ...S.markerRows({ jobs: [jobs[1]], now })], now, weeks: 2 });
  ok(!C2.items.some(i => i.isMark && i.markKind === "gc"), "v806: a GC date already on the job's own bar is the bar's badge, not a second marker");
  const C3 = S.buildStartCal({ rows: [{ key: "q", src: "board", no: "3205", name: "Farnsworth", start: D(2026, 12, 17), confirmed: false, isQuote: true, foreman: "" }], now, weeks: 2 });
  ok(C3.items[0].nobody === true, "v806: a bar with no foreman and nobody booked says Nobody assigned");
}
{ // v807: redline walks and scheduled QC walks
  const now = D(2026, 12, 15);
  ok(S.ymd(S.anyDateIn("Redline walk 12/18 with Brady", now)) === "2026-12-18" && S.anyDateIn("Redline walk soon", now) === null, "v807: a date anywhere in a walk note");
  const jobs = [
    { id: "a", name: "Koplin", foreman: "Daegan", redlineWalk: { date: "2026-12-17", by: "Koy" }, gcLog: [{ id: "x", kind: "change", text: "Redline walk scheduled 12/17" }],
      qcStatus: "scheduled", qcStatusDate: "2026-12-16", finishQcStatus: "scheduled", finishQcStatusDate: "" },
    { id: "b", name: "Shaikh", foreman: "", jobNotes: [{ id: "n", title: "Plan", lines: [{ id: "l", text: "Redline walk 12/22 at 9" }] }], finishQcStatus: "passed", finishQcStatusDate: "2026-12-16" },
  ];
  const walks = [{ id: "w1", jobId: "b", status: "scheduled", statusDate: "2026-12-22", walkDate: "2026-12-01" }, { id: "w2", jobId: "", address: "Lot 14 Skyridge", status: "scheduled", statusDate: "12/21/2026" }, { id: "w3", jobId: "a", status: "co_owed", statusDate: "2026-12-18" }];
  const up = [{ id: "u1", name: "#2701 - Smith", redlineWalk: { date: "2026-12-23" } }];
  const C = S.buildStartCal({ rows: S.markerRows({ jobs, upcoming: up, walks, now }), now, weeks: 3 });
  const m = (kind) => C.items.filter(i => i.isMark && i.markKind === kind).map(i => `${i.name}@${S.ymd(i.start)}`).sort().join(", ");
  ok(m("walk") === "Koplin@2026-12-17, Lot 14 Skyridge@2026-12-21, Shaikh@2026-12-22, Smith@2026-12-23", "v807: walk box, log line, note and walk list, one a day per job; a CO-owed walk left off");
  ok(m("qc") === "Koplin@2026-12-16", "v807: only a QC set to Scheduled with a date");
  const sk = C.items.find(i => i.name === "Lot 14 Skyridge");
  ok(sk && sk.state === "walk" && !sk.row.j && !sk.nobody && C.items.find(i => i.name === "Shaikh" && i.markKind === "walk").row.j.id === "b", "v807: a walk with no job keeps its own name; a linked one opens its job");
}
{ // v809: trips to schedule (1443 Koplin's shape: two open trips, no date, nobody)
  const kop = { returnTrips: [{ scope: "QC Fail — return trip needed", rtStatus: "needs_schedule" }, { scope: "Failed 4-way inspection items", rtStatus: "" }] };
  ok(S.tripsToSchedule(kop) === 2, "v809: Koplin's two open trips need scheduling");
  ok(S.tripsToSchedule({ returnTrips: [{ rtStatus: "scheduled", rtStatusDate: "2026-12-18", assignedTo: "Louis" }, { rtStatus: "scheduled", rtStatusDate: "2026-12-18" }, { signedOff: true }, { rtStatus: "complete" }, null] }) === 1 && S.tripsToSchedule(null) === 0,
    "v809: scheduled with a date and a person is done; no person still counts; signed off and complete don't");
}
{ // v814: the Jobs tab's "Trips & quick jobs to schedule" list
  const now = D(2026, 12, 16);
  const jobs = [
    { id: "a", name: "Koplin Residence - Mapleton", simproNo: "1443", foreman: "Daegan", returnTrips: [
      { id: "t1", number: 1, scope: "<p>QC Fail</p>", rtStatus: "needs" },
      { id: "t2", number: 2, scope: "4-way items", rtStatus: "scheduled", rtStatusDate: "2026-12-18", assignedTo: "Louis" },
      { id: "t3", number: 3, scope: "Fixtures", rtStatus: "scheduled", rtStatusDate: "2026-12-10", assignedTo: "Louis" },
      { id: "t4", number: 4, scope: "Done", rtStatus: "complete" },
      { id: "t5", number: 5, scope: "Signed", signedOff: true },
      { id: "t6", number: 6, scope: "No crew", rtStatus: "scheduled", rtStatusDate: "2026-12-20", assignedTo: "Unassigned" },
      { id: "t7", number: 7, scope: "Target", rtStatus: "needs", rtStatusDate: "2026-12-12" }] },
    { id: "b", name: "2001 Smith Quick", quickJob: true, quickJobStatus: "new", foreman: "Unassigned" },
    { id: "c", name: "Late quick", simproNo: "2002", quickJob: true, quickJobStatus: "scheduled", quickJobDate: "2026-12-11", foreman: "Keegan" },
    { id: "d", name: "Set quick", simproNo: "2003", quickJob: true, quickJobStatus: "scheduled", quickJobDate: "2026-12-19", foreman: "Keegan" },
    { id: "e", name: "Going quick", simproNo: "2004", quickJob: true, quickJobStatus: "inprogress" },
    { id: "f", name: "Ped A", simproNo: "2005", tempPed: true, tempPedStatus: "ready" },
    { id: "g", name: "Ped B", simproNo: "2006", tempPed: true, tempPedStatus: "scheduled", tempPedScheduledDate: "2026-12-22" },
    { id: "h", name: "Ped C", simproNo: "2007", tempPed: true, tempPedStatus: "completed" },
    { id: "i", name: "Gone", simproNo: "2008", archived: true, returnTrips: [{ rtStatus: "needs" }] },
  ];
  const R = S.toScheduleRows(jobs, now), k = (x) => R.find(r => r.key === x);
  ok(R.map(r => r.key).join() === "rt:a:t3,q:c,rt:a:t7,rt:a:t1,rt:a:t6,q:b,ped:f", "v814: passed dates first (longest late on top), then by job #; scheduled, started, done, completed and archived left off");
  ok(k("rt:a:t1").why === "No date, nobody on it" && k("rt:a:t1").scope === "QC Fail" && k("rt:a:t1").no === "1443" && k("rt:a:t1").tripNo === 1, "v814: an unscheduled trip says what's missing, scope without markup");
  ok(k("rt:a:t3").late && k("rt:a:t3").why === "Was set for 12/10, not done" && k("rt:a:t3").lateDays === 6, "v814: a trip past its date, not done, stays on the list");
  ok(k("rt:a:t6").why === "Set for 12/20, nobody on it" && !k("rt:a:t6").late, "v814: Unassigned is nobody");
  ok(k("rt:a:t7").late && k("rt:a:t7").why === "Schedule by 12/12 passed, nobody on it", "v814: a schedule-by date that passed");
  ok(k("q:b").why === "Needs to be scheduled" && k("q:b").no === "2001" && k("q:b").name === "Smith Quick" && k("q:c").why === "Was set for 12/11, not started", "v814: quick jobs: needs a date, or past its date");
  ok(k("ped:f").why === "Ready to schedule" && !k("ped:g"), "v814: temp peds: ready to schedule shows, a dated one doesn't");
  ok(S.tripsToSchedule({ returnTrips: [{ rtStatus: "scheduled", rtStatusDate: "2026-12-18", assignedTo: "Unassigned" }] }) === 1, "v814: tripsToSchedule counts Unassigned as nobody");
}
if (bad) { console.error(`\n${bad} FAILED`); process.exit(1); }
console.log("\nstart-cal-test: all passed");
