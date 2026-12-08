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
if (bad) { console.error(`\n${bad} FAILED`); process.exit(1); }
console.log("\nstart-cal-test: all passed");
