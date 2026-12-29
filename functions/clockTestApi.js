// clockTestApi.js — the clockMine / clockAdmin callables for the clock in / out TEST (SW v747, Koy 2026-12-08).
// Koy: "the clock in and out should be tested by a couple of people before it's available ...
// Let's use Keegan as a test dummy." Testers come from clockTestConfig/main.testers (default:
// Keegan). Days and weeks are server-only (rules); clockMine checks the tester's own live PIN,
// clockAdmin the office's. Simpro is only READ here (this week's schedule, a job's cost centers);
// nothing is written to Simpro. Pure logic: functions/clockTest.js; tests: scripts/clock-test-test.js.
// index.js wires it: require("./clockTestApi.js")({ functions, db, requireMember, requireAdmin, getUsers, simproReqWithRetry, gcAdminAccessOf }).
"use strict";
const CT = require("./clockTest.js");
const HQ = require("./hqSync.js");   // v819: each day's HQ mark for the office grid

module.exports = function clockTestApi(deps) {
  const { functions, db, requireMember, requireAdmin, getUsers, simproReqWithRetry, gcAdminAccessOf } = deps;
  const cfgRef = () => db.collection("clockTestConfig").doc("main");
  const dayRef = (uid, day) => db.collection("clockTestDays").doc(CT.docId(uid, day));
  const weekRef = (uid, monday) => db.collection("clockTestWeeks").doc(CT.weekId(uid, monday));
  const isOffice = (user) => user.id === "koy" || gcAdminAccessOf(user) === "admin";
  const cfg = async () => { const s = await cfgRef().get(); return s.exists ? s.data() : null; };
  const fail = (code, msg) => new functions.https.HttpsError(code, msg);

  // Simpro's schedule rows for a date range (read-only), paged like getSimproSchedule.
  async function schedule(from, to) {
    let rows = [];
    for (let page = 1; page <= 8; page++) {
      const r = await simproReqWithRetry("GET", `/schedules/?pageSize=250&Date=between(${from},${to})&page=${page}`);
      if (!r.ok) throw new Error(`Simpro ${r.status}`);
      const got = Array.isArray(r.data) ? r.data : [];
      rows = rows.concat(got);
      if (got.length < 250) break;
    }
    return rows.filter(s => s && s.Date >= from && s.Date <= to);
  }
  // A job's open cost centers from Simpro (read-only).
  async function ccsOf(jobNo) {
    const no = String(jobNo || "").trim();
    if (!/^\d{1,8}$/.test(no)) throw fail("invalid-argument", "Bad job number.");
    const sr = await simproReqWithRetry("GET", `/jobs/${no}/sections/?pageSize=250&columns=ID,Name,DisplayOrder`);
    if (!sr.ok) return { ok: false, err: `Couldn't read job #${no}'s cost centers from Simpro.` };
    const sections = Array.isArray(sr.data) ? sr.data : [];
    for (const s of sections.slice(0, 20)) {
      const cr = await simproReqWithRetry("GET", `/jobs/${no}/sections/${s.ID}/costCenters/?pageSize=250`);
      s.ccs = Array.isArray(cr.data) ? cr.data : [];
    }
    return { ok: true, jobNo: no, costCenters: CT.openCostCenters(sections) };
  }
  async function week(uid, monday, nowIso) {
    const days = CT.weekDays(monday);
    const snaps = await Promise.all(days.map(d => dayRef(uid, d).get()));
    const byDay = {};
    snaps.forEach((s, i) => { if (s.exists) byDay[days[i]] = s.data(); });
    const ws = await weekRef(uid, monday).get();
    return { byDay, week: CT.weekSummary(monday, byDay, nowIso, ws.exists ? ws.data() : null) };
  }

  const clockMine = functions.https.onCall(async (data) => {
    const user = await requireMember(data);
    const uid = String(user.id || "");
    if (!CT.okUid(uid)) throw fail("failed-precondition", "Your Team record has no id. Ask Koy.");
    const conf = await cfg();
    if (!CT.isTester(conf, uid)) return { ok: true, tester: false };
    const action = String((data && data.action) || "get");
    const nowIso = new Date().toISOString();
    const today = CT.denverDay(new Date());
    const monday = CT.mondayOf(today);
    if (action === "costCenters") return ccsOf(data && data.jobNo);
    if (action === "sendWeek") {
      await weekRef(uid, monday).set({ uid, name: String(user.name || ""), monday, sentAt: nowIso, approvedAt: "", approvedBy: "" }, { merge: true });
      const w = await week(uid, monday, nowIso);
      return { ok: true, tester: true, week: w.week };
    }
    if (action !== "get") {
      const ref = dayRef(uid, today);
      let out = null;
      await db.runTransaction(async (tx) => {
        const s = await tx.get(ref);
        const cur = s.exists ? s.data() : CT.blankDay(uid, user.name, today);
        const r = CT.apply(cur, action, data, nowIso, () => "b" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6));
        if (r.refused) { out = { ok: false, err: r.refused === "gaps" ? "" : r.refused, gaps: r.gaps || null, today: CT.summary(cur, nowIso) }; return; }
        tx.set(ref, { ...r.doc, updatedAt: nowIso });
        out = { ok: true, today: CT.summary(r.doc, nowIso) };
      });
      return { tester: true, ...out };
    }
    // get: today, this week, and what Simpro has him booked on
    const [ds, w] = await Promise.all([dayRef(uid, today).get(), week(uid, monday, nowIso)]);
    let booked = null, bookedHours = null;
    try {
      const rows = await schedule(monday, CT.addDays(monday, 6));
      booked = CT.bookedFor(rows, user.name, today);
      bookedHours = CT.bookedHours(rows, user.name);
    } catch (e) { functions.logger.warn("[clockMine] schedule read failed", e.message); }
    const todaySum = CT.summary(ds.exists ? ds.data() : null, nowIso);
    const lock = CT.lockOf(conf);   // v819: the clock-in lock (off until the office turns it on)
    return { ok: true, tester: true, todayDay: today, today: todaySum, week: w.week, booked, bookedHours, activities: CT.ACTIVITIES,
      lock, lockNow: CT.lockActive(lock, { state: todaySum.state, bookedToday: !!(booked && booked.length), nowIso }) };
  });

  // The office's view: every tester's week, the tester list, and Approve (Koy: "justin approves").
  const clockAdmin = functions.https.onCall(async (data) => {
    const user = await requireAdmin(data);
    if (!isOffice(user)) throw fail("permission-denied", "The clock-in test is for the office.");
    const nowIso = new Date().toISOString();
    const action = String((data && data.action) || "list");
    const today = CT.denverDay(new Date());
    const monday = CT.isDay(data && data.monday) ? CT.mondayOf(data.monday) : CT.mondayOf(today);
    const users = await getUsers();
    if (action === "costCenters") return ccsOf(data && data.jobNo);
    if (["setClock", "editBlock", "deleteBlock", "clearDay"].includes(action)) {
      const uid = String((data && data.person) || "");   // not data.uid: that is the caller (memberCallable)
      const day = String((data && data.day) || "");
      if (!CT.okUid(uid) || !CT.isDay(day)) throw fail("invalid-argument", "Bad person or day.");
      const ref = dayRef(uid, day);
      let err = "";
      await db.runTransaction(async (tx) => {
        const s = await tx.get(ref);
        if (!s.exists) { err = "No clock-in that day."; return; }
        const r = CT.applyOffice(s.data(), action, data, nowIso, { name: String(user.name || "") });
        if (r.refused) { err = r.refused; return; }
        tx.set(ref, { ...r.doc, updatedAt: nowIso });
      });
      if (err) return { ok: false, err };
    }
    if (action === "setTesters") {
      const want = Array.isArray(data.testers) ? data.testers.map(String) : [];
      const ok = want.filter(id => CT.okUid(id) && users.some(u => u && u.id === id && u.active !== false));
      if (!ok.length) return { ok: false, err: "Keep at least one tester." };
      await cfgRef().set({ testers: ok.slice(0, 20), updatedAt: nowIso, updatedBy: String(user.name || "") }, { merge: true });
    }
    if (action === "setLock") {   // v819: the clock-in lock's settings (Koy 2026-12-13)
      const l = (data && data.lock) || {};
      const next = CT.lockOf({ lock: { on: l.on === true, days: l.days, bookedDays: l.bookedDays, from: l.from, to: l.to } });
      if (!(next.from < next.to)) return { ok: false, err: "The lock has to start before it ends." };
      await cfgRef().set({ lock: next, updatedAt: nowIso, updatedBy: String(user.name || "") }, { merge: true });
    }
    if (action === "approve") {
      const uid = String(data.person || "");   // not data.uid: that is the caller (memberCallable)
      if (!CT.okUid(uid)) throw fail("invalid-argument", "Bad person.");
      await weekRef(uid, monday).set({ uid, monday, approvedAt: nowIso, approvedBy: String(user.name || "") }, { merge: true });
    }
    const conf = await cfg();
    const testers = CT.testersOf(conf);
    // v819: this week's Simpro bookings, read once, for "Booked, no clock in" and booked hours (read-only)
    let rows = null;
    try { rows = await schedule(monday, CT.addDays(monday, 6)); } catch (e) { functions.logger.warn("[clockAdmin] schedule read failed", e.message); }
    const people = await Promise.all(testers.map(async (uid) => {
      const w = await week(uid, monday, nowIso);
      const u = users.find(x => x && x.id === uid);
      const name = (u && u.name) || uid;
      const booked = rows ? CT.bookedHours(rows, name) : {};
      return { uid, name, title: (u && u.title) || "", week: w.week, bookedHours: rows ? booked : null,
        days: CT.weekDays(monday).map(d => { const sum = { ...CT.summary(w.byDay[d] || null, nowIso), day: d }; const hq = (w.byDay[d] || {}).hq || null; return { ...sum, booked: booked[d] || 0, flags: CT.dayFlags(sum, { booked: booked[d] || 0, today, nowIso }), hq: hq ? { mark: HQ.markOf(hq), at: hq.at || "", by: hq.by || "", rows: (hq.rows || []).slice(0, 60), held: (hq.held || []).slice(0, 30) } : null }; }) };
    }));
    return { ok: true, monday, today, testers, people, lock: CT.lockOf(conf), bookedRead: !!rows,
      team: users.filter(u => u && u.active !== false && u.id && u.name).map(u => ({ id: u.id, name: u.name, title: u.title || "" })) };
  });

  return { clockMine, clockAdmin, _schedule: schedule };
};
