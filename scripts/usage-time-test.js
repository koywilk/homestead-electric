// usage-time-test.js — app time (SW v787): the device tally (src/usageTime.js) and the
// server's batch check and merge (functions/usageTime.js).
"use strict";
const T = require("../src/usageTime.js");
const S = require("../functions/usageTime.js");
let fails = 0;
const ok = (c, m) => { if (!c) { fails++; console.error("FAIL " + m); } else console.log("ok   " + m); };

// ── device tally ──
const t0 = Date.parse("2026-12-10T15:00:00Z");   // 8:00 AM Denver
let st = T.createTally();
T.tallyShow(st, t0);
T.tallyStep(st, t0 + 15000, t0, "My Day");                    // touched at t0: all 15 s open + touch
let day = st.pend["2026-12-10"];
ok(day && day.p["My Day"][0] === 15000 && day.p["My Day"][1] === 15000, "15 s open and touched");
T.tallyStep(st, t0 + 15000 + 15000, t0, "My Day");
ok(day.p["My Day"][0] === 30000 && day.p["My Day"][1] === 30000, "still within 2 minutes of the last tap");
// 3 minutes untouched: only the first 2 minutes after the tap count as touch
for (let i = 3; i <= 12; i++) T.tallyStep(st, t0 + i * 15000, t0, "My Day");
ok(day.p["My Day"][0] === 180000, "3 minutes open");
ok(day.p["My Day"][1] === 120000, "touch stops 2 minutes after the last tap");
// a long sleep counts at most 30 s
T.tallyStep(st, t0 + 180000 + 3600000, t0, "My Day");
ok(day.p["My Day"][0] === 210000, "an hour-long gap counts only 30 s");
// place change and session
T.tallyStep(st, t0 + 180000 + 3600000 + 15000, t0 + 3780000, "1291 Ashcraft › Finish");
ok(day.p["1291 Ashcraft › Finish"][0] === 15000, "a job tab gets its own place");
const sids = Object.keys(day.s);
ok(sids.length === 1 && day.s[sids[0]][2] === 225000, "one sitting with its running total");
T.tallyHide(st, t0 + 3795000 + 15000, t0 + 3780000, "1291 Ashcraft › Finish");
ok(st.sess === null, "hidden closes the sitting");
T.tallyShow(st, t0 + 4000000); T.tallyStep(st, t0 + 4015000, 0, "Home");
ok(Object.keys(st.pend["2026-12-10"].s).length === 2, "showing again starts a new sitting");
ok(st.pend["2026-12-10"].p.Home[1] === 0, "no tap, no touch");
// take / restore
const b = T.tallyTake(st);
ok(b && b.days["2026-12-10"] && Object.keys(st.pend["2026-12-10"].p).length === 0, "take empties the places");
ok(Object.keys(st.pend["2026-12-10"].s).length === 1, "the running sitting stays for the next batch");
T.tallyRestore(st, b);
ok(st.pend["2026-12-10"].p["My Day"][0] === 210000, "a failed send puts it back");
ok(T.cleanPlace("a.b/c[d]") === "a b c d", "place names are safe map keys");
// day boundary: time counts on the Denver day it happened
let st2 = T.createTally();
const late = Date.parse("2026-12-11T06:59:50Z");   // 11:59:50 PM Denver Dec 10
T.tallyShow(st2, late); T.tallyStep(st2, late + 15000, late, "Home");
ok(st2.pend["2026-12-10"] && st2.pend["2026-12-11"] && st2.pend["2026-12-11"].p.Home, "after midnight Denver counts on the next day");
// trim
let st3 = T.createTally();
["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"].forEach(y => { st3.pend[y] = { p: { Home: [1, 0] }, s: {} }; });
T.tallyTrim(st3);
ok(!st3.pend["2026-12-01"] && Object.keys(st3.pend).length === 3, "keeps 3 unsent days");

// ── server ──
const now = Date.parse("2026-12-10T20:00:00Z");
const c = S.checkBatch({ days: { "2026-12-10": { p: { "My Day": [60000, 30000], "x": [5, 9], "bad": "no" }, s: { s0abc123: [now - 60000, now, 60000, 30000], "bad id": [1, 2, 3, 4] } },
  "2020-01-01": { p: { Home: [1000, 0] }, s: {} } } }, now);
ok(c.ok && !c.days["2020-01-01"], "an old day is dropped");
ok(c.days["2026-12-10"].p.x[1] === 5, "touch can't exceed open");
ok(!c.days["2026-12-10"].s["bad id"] && c.days["2026-12-10"].s.s0abc123.o === 60000, "bad session ids dropped");
ok(S.checkBatch({ days: {} }, now).error, "empty batch refused");
ok(S.checkBatch({ days: { "2026-12-10": { p: { Home: [1e12, 0] } } } }, now).days["2026-12-10"].p.Home[0] === 86400000, "a day can't hold more than 24 h");
const m = S.mergesFor(c.days, { uid: "louis_hoffman", name: "Louis Hoffman" }, "cc", "2026-12-10T20:00:00Z", (n) => ({ inc: n }));
ok(m.length === 1 && m[0].id === "2026-12-10_louis_hoffman", "one doc per person per day");
ok(m[0].doc.apps.cc.o.inc === 60005 && m[0].doc.places["cc|My Day"].t.inc === 30000, "open and touch added up");
ok(m[0].doc.sessions.s0abc123.app === "cc" && m[0].doc.sessions.s0abc123.o === 60000, "sessions keep their latest totals");
let threw = false; try { S.mergesFor(c.days, { uid: "x" }, "zz", "", n => n); } catch (e) { threw = true; }
ok(threw, "unknown app refused");
const shaped = S.shapeDay({ uid: "louis_hoffman", name: "Louis Hoffman", ymd: "2026-12-10", apps: { cc: { o: 60000, t: 30000 } },
  places: { "cc|My Day": { o: 60000, t: 30000 }, "fi|1291 plan": { o: 1000, t: 0 } }, sessions: { b: { app: "fi", s: 5, e: 6, o: 1, t: 0 }, a: { app: "cc", s: 1, e: 2, o: 1, t: 1 } } });
ok(shaped.apps.fi.o === 0 && shaped.places[0].place === "My Day" && shaped.sessions[0].app === "cc", "admin rows: places by time, sessions in order");
ok(S.rangeOk("2026-12-01", "2026-12-31") && !S.rangeOk("2026-11-01", "2026-12-31") && !S.rangeOk("2026-12-05", "2026-12-01"), "up to a month per read");
ok(S.cutoffYmd(Date.parse("2026-12-10T12:00:00Z")) === "2026-09-11", "keeps 90 days");
const users = [{ id: "a", name: "Louis Hoffman" }, { id: "b", name: "Justin Cloward" }, { id: "c", name: "Justin Cloward" }, { id: "d", name: "Gone", active: false }];
ok(S.matchUser(users, " louis  hoffman ").id === "a", "FieldInk name matched to the Team list");
ok(S.matchUser(users, "Justin Cloward") === null && S.matchUser(users, "Gone") === null, "two matches or an inactive person: no match");

if (fails) { console.error(`usage-time-test: ${fails} failed`); process.exit(1); }
console.log("usage-time-test: all passed");
