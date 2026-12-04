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
ok(!by("d") && !by("e"), "on hold and return trips stay off");
ok(C.noDate.length === 1, "no start date counted");
ok(C.weeks[0].segs.length === 2 && C.weeks[0].segs.find(s => s.it.key === "a").more, "week 1: two bars, Perkes runs into next week");
ok(C.weeks[1].segs.find(s => s.it.key === "a").cont, "week 2: Perkes continues");
const lanesOk = C.weeks.every(w => w.lanes.every(l => l.every((x, i) => l.every((y, j) => i === j || x.b < y.a || x.a > y.b))));
ok(lanesOk, "no two bars overlap in one lane");
if (bad) { console.error(`\n${bad} FAILED`); process.exit(1); }
console.log("\nstart-cal-test: all passed");
