// scripts/clock-test-test.js — the clock in / out test (v747): functions/clockTest.js.
// Run: node scripts/clock-test-test.js (in prebuild).
"use strict";
const assert = require("assert");
const CT = require("../functions/clockTest.js");

let n = 0;
const t = (name, fn) => { fn(); n++; };
let ids = 0; const newId = () => "b" + (++ids);
const at = (hhmm) => `2026-12-08T${hhmm}:00.000Z`;   // UTC; only differences matter here
const run = (doc, steps) => steps.reduce((d, [time, action, args]) => { const r = CT.apply(d, action, args, at(time), newId); assert.ok(!r.refused, `${action} at ${time}: ${r.refused}`); return r.doc; }, doc);
const job = { jobNo: "1443", jobName: "Koplin Residence - Mapleton", ccId: 11, ccSectionId: 2, ccName: "Rough In" };

t("days and weeks", () => {
  assert.strictEqual(CT.mondayOf("2026-12-08"), "2026-12-07");
  assert.strictEqual(CT.mondayOf("2026-12-07"), "2026-12-07");
  assert.strictEqual(CT.mondayOf("2026-12-13"), "2026-12-07");
  assert.deepStrictEqual(CT.weekDays("2026-12-07").slice(-1), ["2026-12-13"]);
  assert.strictEqual(CT.addDays("2026-12-31", 1), "2027-01-01");
  assert.strictEqual(CT.denverDay(new Date("2026-12-08T06:30:00Z")), "2026-12-07");   // 11:30 PM in Denver
});

t("testers: Keegan by default, config replaces it", () => {
  assert.ok(CT.isTester(null, "u_1773780761778"));
  assert.ok(!CT.isTester(null, "koy"));
  assert.ok(CT.isTester({ testers: ["koy"] }, "koy"));
  assert.ok(!CT.isTester({ testers: ["koy"] }, "u_1773780761778"));
});

t("clock on, start, lunch pause, back to work, stop, clock off", () => {
  const d = run(CT.blankDay("u1", "Keegan Wilkinson", "2026-12-08"), [
    ["14:00", "clockOn"], ["14:02", "start", job], ["19:00", "pause"], ["19:30", "resume"], ["22:00", "stop", { note: "Pulled home runs" }], ["22:00", "clockOff"]]);
  const s = CT.summary(d, at("23:00"));
  assert.strictEqual(s.state, "done");
  assert.strictEqual(s.blocks.length, 1);
  assert.strictEqual(s.blocks[0].minutes, 8 * 60 - 2 - 30);    // 7h 28m
  assert.strictEqual(s.lunchMinutes, 30);
  assert.strictEqual(s.workedMinutes, 448);
  assert.strictEqual(s.clockedMinutes, 8 * 60 - 30);
  assert.deepStrictEqual(s.gaps, []);                             // 2 minutes is under the gap line
  assert.strictEqual(d.blocks[0].note, "Pulled home runs");
});

t("running and paused states", () => {
  let d = run(CT.blankDay("u1", "K", "2026-12-08"), [["14:00", "clockOn"]]);
  assert.strictEqual(CT.summary(d, at("14:01")).state, "on");
  d = run(d, [["14:05", "start", job]]);
  assert.strictEqual(CT.summary(d, at("15:05")).state, "working");
  assert.strictEqual(CT.summary(d, at("15:05")).workedMinutes, 60);
  d = run(d, [["15:05", "pause"]]);
  const s = CT.summary(d, at("15:35"));
  assert.strictEqual(s.state, "paused");
  assert.strictEqual(s.workedMinutes, 60);                         // paused time doesn't count
});

t("refusals", () => {
  const blank = CT.blankDay("u1", "K", "2026-12-08");
  assert.ok(CT.apply(blank, "start", job, at("14:00"), newId).refused);           // clock on first
  const on = run(blank, [["14:00", "clockOn"]]);
  assert.ok(CT.apply(on, "clockOn", {}, at("14:01"), newId).refused);
  assert.ok(CT.apply(on, "start", { jobNo: "1443" }, at("14:01"), newId).refused); // no cost center
  assert.ok(CT.apply(on, "start", { activity: "Nap" }, at("14:01"), newId).refused);
  const w = run(on, [["14:01", "start", job]]);
  assert.ok(CT.apply(w, "start", job, at("14:02"), newId).refused);               // stop the first one
  assert.ok(CT.apply(w, "resume", {}, at("14:02"), newId).refused);
});

t("clock off asks about gaps; fill or anyway; undo", () => {
  const d = run(CT.blankDay("u1", "K", "2026-12-08"), [["14:00", "clockOn"], ["14:00", "start", job], ["21:00", "stop"], ["21:15", "start", { activity: "Shop" }], ["23:00", "stop"]]);
  const ask = CT.apply(d, "clockOff", {}, at("23:04"), newId);
  assert.strictEqual(ask.refused, "gaps");
  assert.strictEqual(ask.gaps.length, 1);                            // 21:00-21:15; the 4 minutes at the end are under the line
  assert.strictEqual(ask.gaps[0].minutes, 15);
  const filled = CT.apply(d, "clockOff", { fill: { activity: "Shop" } }, at("23:04"), newId).doc;
  assert.strictEqual(filled.blocks.length, 3);
  assert.ok(filled.blocks[1].filled);
  assert.deepStrictEqual(CT.summary(filled, at("23:30")).gaps, []);
  const anyway = CT.apply(d, "clockOff", { anyway: true }, at("23:04"), newId).doc;
  assert.strictEqual(anyway.blocks.length, 2);
  assert.ok(anyway.clockOff);
  const undone = CT.apply(anyway, "undoClockOff", {}, at("23:10"), newId).doc;
  assert.strictEqual(undone.clockOff, "");
});

t("clock off stops a running job first", () => {
  const d = run(CT.blankDay("u1", "K", "2026-12-08"), [["14:00", "clockOn"], ["14:00", "start", job], ["15:00", "pause"], ["23:00", "clockOff"]]);
  assert.ok(d.blocks[0].end);
  assert.ok(d.blocks[0].pauses.every(p => p.end));
});

t("week total and time past 40", () => {
  const mk = (mins) => { const d = CT.blankDay("u1", "K", "x"); d.clockOn = at("14:00"); d.clockOff = at("23:59"); d.blocks = [{ id: "a", kind: "job", start: at("14:00"), end: new Date(Date.parse(at("14:00")) + mins * 60000).toISOString(), pauses: [] }]; return d; };
  const w = CT.weekSummary("2026-12-07", { "2026-12-07": mk(600), "2026-12-08": mk(576), "2026-12-09": mk(630), "2026-12-10": mk(624) }, at("23:59"), { sentAt: "x" });
  assert.strictEqual(w.totalMinutes, 2430);
  assert.strictEqual(w.overtimeMinutes, 30);
  assert.strictEqual(w.sentAt, "x");
  // v812: the week goes in on its own after Sunday 11:59 PM Denver.
  assert.strictEqual(CT.weekSummary("2026-12-07", {}, "2026-12-14T06:58:00Z").closed, false); // Sun 11:58 PM Denver
  assert.strictEqual(CT.weekSummary("2026-12-07", {}, "2026-12-14T07:00:00Z").closed, true);  // Mon 12:00 AM Denver
});

t("today's bookings from Simpro rows, his own only", () => {
  const rows = [
    { Type: "job", Date: "2026-12-08", Reference: "1443-17551", Staff: { Name: "Keegan Wilkinson" }, Blocks: [{ StartTime: "07:00", EndTime: "12:00", Hrs: 5 }, { StartTime: "12:30", EndTime: "15:00", Hrs: 2.5 }] },
    { Type: "job", Date: "2026-12-08", Reference: "1481-200", Staff: { Name: "Keegan Wilkinson" }, Blocks: [{ StartTime: "15:00", EndTime: "17:00", Hrs: 2 }] },
    { Type: "job", Date: "2026-12-08", Reference: "1443-17551", Staff: { Name: "Austin Schut" }, Blocks: [{ StartTime: "07:00", EndTime: "17:00", Hrs: 10 }] },
    { Type: "job", Date: "2026-12-09", Reference: "1443-17551", Staff: { Name: "Keegan Wilkinson" }, Blocks: [{ StartTime: "07:00", EndTime: "17:00", Hrs: 10 }] },
    { Type: "activity", Date: "2026-12-08", Staff: { Name: "Keegan Wilkinson" }, Blocks: [{ StartTime: "06:00", EndTime: "07:00", Hrs: 1 }] },
  ];
  const b = CT.bookedFor(rows, "Keegan Wilkinson", "2026-12-08");
  assert.deepStrictEqual(b.map(x => [x.jobNo, x.start, x.end, x.hours]), [["1443", "07:00", "15:00", 7.5], ["1481", "15:00", "17:00", 2]]);
  const h = CT.bookedHours(rows, "Keegan Wilkinson");
  assert.strictEqual(h["2026-12-08"], 10.5);
  assert.strictEqual(h["2026-12-09"], 10);
});

t("cost center picker leaves out invoiced, permit and service", () => {
  const sections = [{ ID: 1, Name: "Base", ccs: [
    { ID: 10, Name: "Rough In", CostCenter: { Name: "Rough In" }, Claimed: { ToDate: { Percent: 40 } } },
    { ID: 11, Name: "Finish", CostCenter: { Name: "Finish" } },
    { ID: 12, Name: "Permit", CostCenter: { Name: "Permit" } },
    { ID: 13, Name: "Temp Power", CostCenter: { Name: "Residential (Service)" } },
    { ID: 14, Name: "Old Rough", CostCenter: { Name: "Rough In" }, Claimed: { ToDate: { Percent: 100 } } }] },
    { ID: 2, Name: "Change Order #3", ccs: [{ ID: 20, Name: "Change Order #3 - Rough In", CostCenter: { Name: "Change Order" } }] }];
  assert.deepStrictEqual(CT.openCostCenters(sections).map(c => c.id), [10, 11, 20]);
});


t("edits: crew fixes job blocks inside the day, only the office moves clock on / off", () => {
  // Denver day 2026-12-08: 7:00 AM = 14:00Z
  const d = run(CT.blankDay("u1", "Keegan Wilkinson", "2026-12-08"), [["14:00", "clockOn"], ["14:10", "start", job], ["20:00", "stop"], ["20:30", "start", { activity: "Shop" }], ["23:00", "stop"], ["23:30", "clockOff", { anyway: true }]]);
  d.day = "2026-12-08";
  const id = d.blocks[0].id;
  const ok = CT.apply(d, "editBlock", { id, start: "07:00", end: "13:15", ccName: "Change Order #3 - Rough In", ccId: 20, ccSectionId: 2 }, at("23:40"), newId);
  assert.ok(!ok.refused, ok.refused);
  assert.strictEqual(ok.doc.blocks[0].start, "2026-12-08T14:00:00.000Z");
  assert.strictEqual(ok.doc.blocks[0].end, "2026-12-08T20:15:00.000Z");
  assert.strictEqual(ok.doc.blocks[0].ccName, "Change Order #3 - Rough In");
  assert.ok(ok.doc.blocks[0].edited && !ok.doc.blocks[0].edited.office);
  assert.ok(/before your clock on|inside your clock on/.test(CT.apply(d, "editBlock", { id, start: "06:30", end: "13:00" }, at("23:40"), newId).refused));   // before clock on
  assert.ok(/overlaps/.test(CT.apply(d, "editBlock", { id, start: "07:00", end: "14:00" }, at("23:40"), newId).refused));   // runs into Shop at 1:30
  assert.ok(/before the end/.test(CT.apply(d, "editBlock", { id, start: "12:00", end: "09:00" }, at("23:40"), newId).refused));
  assert.ok(CT.apply(d, "setClock", { which: "clockOn", time: "06:00" }, at("23:40"), newId).refused);   // crew can't move clock on
  const who = { name: "Koy Wilkinson" };
  const on = CT.applyOffice(d, "setClock", { which: "clockOn", time: "06:30", why: "Forgot to clock on" }, at("23:40"), who);
  assert.strictEqual(on.doc.clockOn, "2026-12-08T13:30:00.000Z");
  assert.strictEqual(on.doc.log.slice(-1)[0].note, "Forgot to clock on");
  assert.strictEqual(on.doc.officeEdited.by, "Koy Wilkinson");
  assert.ok(CT.applyOffice(d, "setClock", { which: "clockOff", time: "06:00" }, at("23:40"), who).refused);   // off before on
  const off = CT.applyOffice(d, "setClock", { which: "clockOff", time: "" }, at("23:40"), who);
  assert.strictEqual(off.doc.clockOff, "");
  const ob = CT.applyOffice(d, "editBlock", { id, start: "06:00", end: "13:00" }, at("23:40"), who);
  assert.ok(!ob.refused && ob.doc.blocks[0].edited.office);                         // the office can go outside the clock times
  const del = CT.applyOffice(d, "deleteBlock", { id, why: "duplicate" }, at("23:40"), who);
  assert.strictEqual(del.doc.blocks.length, 1);
  assert.strictEqual(CT.summary(on.doc, at("23:50")).log.length, 1);               // only edits with a name show as changes
  assert.strictEqual(CT.denverIso("2026-07-08", "07:30"), "2026-07-08T13:30:00.000Z");   // summer time
});

t("office deletes a whole day; a block can move to another job", () => {
  const d = run(CT.blankDay("u1", "K", "2026-12-08"), [["14:00", "clockOn"], ["14:10", "start", job], ["20:00", "stop"], ["23:30", "clockOff", { anyway: true }]]);
  d.day = "2026-12-08";
  const who = { name: "Koy Wilkinson" };
  const c = CT.applyOffice(d, "clearDay", { why: "tapped by accident" }, at("23:40"), who).doc;
  assert.strictEqual(c.clockOn, ""); assert.strictEqual(c.clockOff, ""); assert.strictEqual(c.blocks.length, 0);
  assert.ok(c.officeEdited.cleared);
  assert.ok(/deleted the day/.test(c.log.slice(-1)[0].what) && c.log.slice(-1)[0].note === "tapped by accident");
  assert.strictEqual(CT.summary(c, at("23:50")).state, "off");
  const id = d.blocks[0].id;
  assert.ok(/cost center/.test(CT.apply(d, "editBlock", { id, jobNo: "1481" }, at("23:40"), newId).refused));
  const mv = CT.apply(d, "editBlock", { id, jobNo: "1481", jobName: "Tuhaye Lot 10", ccName: "Rough In", ccId: 5 }, at("23:40"), newId);
  assert.strictEqual(mv.doc.blocks[0].jobNo, "1481"); assert.strictEqual(mv.doc.blocks[0].jobName, "Tuhaye Lot 10");
});

// v812: 1.5x on the job it lands on, split at hour 40.
t("hours past 40 are 1.5x on the block they fall on, split at the moment of hour 40", () => {
  const blk = (id, s0, e0, extra) => ({ id, kind: "job", jobNo: "1291", jobName: "Ashcraft", ccName: "Base Rough In", start: s0, end: e0, pauses: [], ...(extra || {}) });
  const Z = (d, hm) => `2026-12-${d}T${hm}:00.000Z`;
  const byDay = {
    "2026-12-07": { blocks: [blk("a", Z("07", "13:00"), Z("07", "23:30"), { pauses: [{ start: Z("07", "18:00"), end: Z("07", "18:30") }] })] },   // 10h
    "2026-12-08": { blocks: [blk("b", Z("08", "13:00"), Z("08", "23:00"))] },                                   // 10h
    "2026-12-09": { blocks: [blk("c", Z("09", "13:00"), Z("09", "23:00"))] },                                   // 10h
    "2026-12-10": { blocks: [blk("d", Z("10", "13:00"), Z("10", "17:00")),                                       // 4h → 34h
      blk("e", Z("10", "17:30"), Z("11", "00:30"), { ccName: "CO #21", pauses: [{ start: Z("10", "19:00"), end: Z("10", "19:30") }] })] }   // 6.5h, crosses
  };
  const o = CT.overtimeOf("2026-12-07", byDay, Z("13", "12:00"));
  assert.strictEqual(o.regularMinutes, 2400);
  assert.strictEqual(o.overtimeMinutes, 30);
  assert.deepStrictEqual([o.split.a.ot, o.split.d.ot], [0, 0]);
  assert.deepStrictEqual([o.split.e.reg, o.split.e.ot], [360, 30]);
  assert.strictEqual(o.split.e.crossAt, Z("11", "00:00"));                // 6h worked after a 30m lunch → 17:30 + 6h + 30m
  assert.strictEqual(o.crossDay, "2026-12-10");
  const co = o.byJob.find(g => g.ccName === "CO #21");
  assert.deepStrictEqual([co.reg, co.ot], [360, 30]);
  const base = o.byJob.find(g => g.ccName === "Base Rough In");
  assert.deepStrictEqual([base.reg, base.ot], [2040, 0]);
  const under = CT.overtimeOf("2026-12-07", { "2026-12-07": byDay["2026-12-07"] }, Z("13", "12:00"));
  assert.strictEqual(under.overtimeMinutes, 0); assert.strictEqual(under.crossAt, "");
  const w = CT.weekSummary("2026-12-07", byDay, Z("13", "12:00"), null);
  assert.strictEqual(w.overtimeMinutes, 30); assert.strictEqual(w.regularMinutes, 2400); assert.ok(w.split.e);
});

t("office week flags", () => {
  const today = "2026-12-10", nowIso = "2026-12-10T20:00:00.000Z";
  const f = (sum, booked) => CT.dayFlags({ gaps: [], looks: [], ...sum }, { booked, today, nowIso }).map(x => x.k);
  assert.deepStrictEqual(f({ day: "2026-12-08" }, 10), ["missed"]);
  assert.deepStrictEqual(f({ day: "2026-12-08" }, 0), []);
  assert.deepStrictEqual(f({ day: "2026-12-08", clockOn: "2026-12-08T13:50:00.000Z" }, 10), ["open"]);        // 6:50 AM, never off
  assert.deepStrictEqual(f({ day: "2026-12-10", clockOn: "2026-12-10T14:24:00.000Z" }, 10), ["late"]);        // 7:24 AM, today
  assert.deepStrictEqual(f({ day: "2026-12-09", clockOn: "2026-12-09T13:50:00.000Z", clockOff: "2026-12-10T00:00:00.000Z", gaps: [{ minutes: 18 }], officeEdited: { by: "Koy" }, looks: ["x"] }, 10), ["gap", "edited", "look"]);
  assert.ok(f({ day: "2026-12-10" }, 10).includes("missed"));                                                // past 7:15 today
  assert.ok(!CT.dayFlags({ day: "2026-12-10", gaps: [] }, { booked: 10, today, nowIso: "2026-12-10T13:00:00.000Z" }).length);   // 6:00 AM today: not yet
});

t("the clock-in lock: off until turned on; 6:30 to 6 on work days or booked days; never once clocked on", () => {
  assert.strictEqual(CT.lockOf(null).on, false);
  assert.deepStrictEqual(CT.lockOf(null).days, [1, 2, 3, 4]);
  const L = CT.lockOf({ lock: { on: true } });
  const thu = (hm) => `2026-12-10T${hm}:00.000Z`;   // Thursday; Denver = UTC − 7
  assert.ok(CT.lockActive(L, { state: "off", bookedToday: false, nowIso: thu("13:30") }));       // 6:30 AM
  assert.ok(!CT.lockActive(L, { state: "off", bookedToday: false, nowIso: thu("13:29") }));      // 6:29 AM
  assert.ok(!CT.lockActive(L, { state: "off", bookedToday: false, nowIso: "2026-12-11T01:00:00.000Z" }));   // 6:00 PM
  assert.ok(!CT.lockActive(L, { state: "on", bookedToday: false, nowIso: thu("15:00") }));
  assert.ok(!CT.lockActive(L, { state: "done", bookedToday: false, nowIso: thu("15:00") }));
  const fri = "2026-12-11T15:00:00.000Z";
  assert.ok(!CT.lockActive(L, { state: "off", bookedToday: false, nowIso: fri }));
  assert.ok(CT.lockActive(L, { state: "off", bookedToday: true, nowIso: fri }));
  assert.ok(!CT.lockActive(CT.lockOf({ lock: { on: true, bookedDays: false } }), { state: "off", bookedToday: true, nowIso: fri }));
  assert.ok(!CT.lockActive(CT.lockOf({ lock: { on: false } }), { state: "off", bookedToday: true, nowIso: thu("15:00") }));
  assert.strictEqual(CT.lockOf({ lock: { from: "25:00", days: [9, 5, 5] } }).from, "06:30");
  assert.deepStrictEqual(CT.lockOf({ lock: { days: [9, 5, 5] } }).days, [5]);
  const looked = CT.apply(CT.blankDay("u1", "K", "2026-12-10"), "look", {}, thu("14:00"), newId);
  assert.strictEqual(looked.doc.looks.length, 1); assert.strictEqual(looked.doc.clockOn, "");
  assert.strictEqual(CT.summary(looked.doc, thu("14:01")).looks.length, 1);
});

// The callables, start to finish, with a fake Firestore, fake Simpro and fake PIN checks.
async function apiChecks() {
  const store = new Map();
  const ref = (col, id) => ({ key: `${col}/${id}`,
    get: async () => ({ exists: store.has(`${col}/${id}`), data: () => JSON.parse(JSON.stringify(store.get(`${col}/${id}`))) }),
    set: async (v, o) => { store.set(`${col}/${id}`, o && o.merge ? { ...(store.get(`${col}/${id}`) || {}), ...v } : v); } });
  const db = { collection: (col) => ({ doc: (id) => ref(col, id) }),
    runTransaction: async (fn) => fn({ get: (r) => r.get(), set: (r, v) => r.set(v) }) };
  class HttpsError extends Error { constructor(code, msg) { super(msg); this.code = code; } }
  const functions = { https: { onCall: (f) => f, HttpsError }, logger: { warn() {} } };
  const users = [{ id: "u_1773780761778", name: "Keegan Wilkinson", access: "manager" }, { id: "koy", name: "Koy Wilkinson", role: "admin" }, { id: "austin_schut", name: "Austin Schut", access: "standard" }];
  const who = (d) => users.find(u => u.id === d.uid || u.name === d.by);
  const simproCalls = [];
  const simproReqWithRetry = async (method, path) => {
    simproCalls.push(method + " " + path);
    if (/^\/schedules\//.test(path)) return { ok: true, data: [{ Type: "job", Date: CT.denverDay(new Date()), Reference: "1443-10", Staff: { Name: "Keegan Wilkinson" }, Blocks: [{ StartTime: "07:00", EndTime: "17:00", Hrs: 10 }] }] };
    if (/sections\/\?/.test(path)) return { ok: true, data: [{ ID: 1, Name: "Base" }] };
    if (/costCenters/.test(path)) return { ok: true, data: [{ ID: 10, Name: "Rough In", CostCenter: { Name: "Rough In" } }] };
    return { ok: false, status: 404 };
  };
  const api = require("../functions/clockTestApi.js")({ functions, db, requireMember: async (d) => who(d), requireAdmin: async (d) => who(d), getUsers: async () => users,
    simproReqWithRetry, gcAdminAccessOf: (u) => u.access || (u.role === "admin" ? "admin" : "limited") });
  const K = { uid: "u_1773780761778" };
  assert.deepStrictEqual(await api.clockMine({ uid: "austin_schut", action: "get" }), { ok: true, tester: false });
  const g = await api.clockMine({ ...K, action: "get" });
  assert.ok(g.tester && g.today.state === "off");
  assert.strictEqual(g.booked.length, 1);
  assert.strictEqual(g.booked[0].jobNo, "1443");
  assert.ok((await api.clockMine({ ...K, action: "clockOn" })).ok);
  const cc = await api.clockMine({ ...K, action: "costCenters", jobNo: "1443" });
  assert.deepStrictEqual(cc.costCenters.map(c => c.name), ["Rough In"]);
  const st = await api.clockMine({ ...K, action: "start", jobNo: "1443", jobName: "Koplin", ccId: 10, ccSectionId: 1, ccName: "Rough In" });
  assert.ok(st.ok && st.today.state === "working");
  assert.ok((await api.clockMine({ ...K, action: "pause" })).today.state === "paused");
  const twice = await api.clockMine({ ...K, action: "clockOn" });
  assert.ok(!twice.ok && /already/.test(twice.err));
  assert.ok((await api.clockMine({ ...K, action: "sendWeek" })).week.sentAt);
  await assert.rejects(() => api.clockAdmin({ uid: "u_1773780761778", action: "list" }), /office/);   // Keegan is a manager, not office
  const a = await api.clockAdmin({ uid: "koy", action: "list" });
  assert.strictEqual(a.people.length, 1);
  assert.strictEqual(a.people[0].name, "Keegan Wilkinson");
  assert.ok(a.people[0].days.some(d => d.clockOn));
  assert.strictEqual(g.lock.on, false); assert.strictEqual(g.lockNow, false);               // v812: lock off until the office turns it on
  assert.ok(a.people[0].days.every(d => d.day && Array.isArray(d.flags)) && a.bookedRead);
  assert.ok(!(await api.clockAdmin({ uid: "koy", action: "setLock", lock: { on: true, from: "18:00", to: "06:30" } })).ok);
  const lk = await api.clockAdmin({ uid: "koy", action: "setLock", lock: { on: true, days: [1, 2, 3, 4], bookedDays: true, from: "06:30", to: "18:00" } });
  assert.ok(lk.ok && lk.lock.on);
  assert.ok((await api.clockMine({ ...K, action: "get" })).lock.on);
  await assert.rejects(() => api.clockAdmin({ uid: "u_1773780761778", action: "setLock", lock: { on: false } }), /office/);
  const ap = await api.clockAdmin({ uid: "koy", action: "approve", person: "u_1773780761778" });
  assert.ok(ap.ok && ap.people[0].week.approvedBy === "Koy Wilkinson");
  const add = await api.clockAdmin({ uid: "koy", action: "setTesters", testers: ["u_1773780761778", "austin_schut", "nobody"] });
  assert.deepStrictEqual(add.testers, ["u_1773780761778", "austin_schut"]);
  assert.ok((await api.clockMine({ uid: "austin_schut", action: "get" })).tester);
  const day = CT.denverDay(new Date());
  const fixed = await api.clockAdmin({ uid: "koy", action: "setClock", person: "u_1773780761778", day, which: "clockOn", time: "06:45", why: "test" });
  assert.ok(fixed.ok, fixed.err);
  assert.ok(fixed.people[0].days.find(x => x.day === day).officeEdited);
  assert.ok(!(await api.clockAdmin({ uid: "koy", action: "setClock", person: "u_1773780761778", day: "2026-01-01", which: "clockOn", time: "07:00" })).ok);   // no day there
  await assert.rejects(() => api.clockAdmin({ uid: "u_1773780761778", action: "setClock", person: "u_1773780761778", day, which: "clockOn", time: "05:00" }), /office/);
  const cleared = await api.clockAdmin({ uid: "koy", action: "clearDay", person: "u_1773780761778", day, why: "accident" });
  assert.ok(cleared.ok && cleared.people[0].days.find(x => x.day === day).officeEdited.cleared);
  const ccs = await api.clockAdmin({ uid: "koy", action: "costCenters", jobNo: "1443" });
  assert.strictEqual(ccs.costCenters.length, 1);
  assert.ok(simproCalls.every(c => c.startsWith("GET ")), "Simpro is only read");
  n++;
}
apiChecks().then(() => console.log(`clock-test-test: ${n} checks passed`), (e) => { console.error(e); process.exit(1); });
