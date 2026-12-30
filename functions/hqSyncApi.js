// hqSyncApi.js — sends clock in / out hours into Josh's HQ (SW v819, Koy 2026-12-16: "Yes, use Keegan").
// Pure logic and Josh's rules: functions/hqSync.js; tests: scripts/hq-sync-test.js.
//
// The key Josh texted lives ONLY in the HQ_SYNC_KEY secret (firebase functions:secrets:set HQ_SYNC_KEY
// --project homestead-electric); it is read here from process.env and never sent to the app or logged.
// The switch is clockTestConfig/main.hq.mode: "off" (default, nothing goes), "test" (the office sends one
// person-day by hand from the Clock-in test card), "on" (each stopped job goes on its own, nightly catch-up).
// What was sent lives on the day doc as `hq` (server-only, like the rest of clockTestDays).
// index.js wires it: require("./hqSyncApi.js")({ functions, db, requireAdmin, getUsers, gcAdminAccessOf }).
"use strict";
const CT = require("./clockTest.js");
const HQ = require("./hqSync.js");

module.exports = function hqSyncApi(deps) {
  const { functions, db, requireAdmin, getUsers, gcAdminAccessOf } = deps;
  const TZ = CT.TZ;
  const cfgRef = () => db.collection("clockTestConfig").doc("main");
  const dayRef = (uid, day) => db.collection("clockTestDays").doc(CT.docId(uid, day));
  const isOffice = (user) => user.id === "koy" || gcAdminAccessOf(user) === "admin";
  const cfg = async () => { const s = await cfgRef().get(); return s.exists ? s.data() : null; };
  const fail = (code, msg) => new functions.https.HttpsError(code, msg);
  const RUN = { timeoutSeconds: 120, memory: "256MB", secrets: ["HQ_SYNC_KEY"] };

  // One call to HQ. Throws a plain-language Error; the key never appears in it.
  async function hq(method, path, body) {
    const key = String(process.env.HQ_SYNC_KEY || "").trim();
    if (!key) throw new Error("The HQ key isn't on the server yet.");
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 25000);
    try {
      const r = await fetch(HQ.HQ_BASE + path, { method, signal: ac.signal,
        headers: { Authorization: `Bearer ${key}`, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined });
      const text = await r.text();
      let data = null; try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
      if (r.status === 401 || r.status === 403) throw new Error("HQ turned the key away. Ask Josh whether it's still on.");
      return { ok: r.ok, status: r.status, data, text: text.slice(0, 300) };
    } catch (e) {
      if (e && e.name === "AbortError") throw new Error("HQ didn't answer in time.");
      throw e;
    } finally { clearTimeout(t); }
  }
  async function hqJobs() {
    const r = await hq("GET", "jobs");
    if (!r.ok) throw new Error(`HQ wouldn't list its jobs (${r.status}).`);
    return HQ.jobsMap(r.data);
  }

  // Plan and (unless preview) send one person-day. Writes the result onto the day doc's `hq` field.
  async function sendDay(uid, day, { by, preview, jobs, removeAll }) {
    if (!HQ.canSend(uid)) return { ok: false, err: "Only Keegan's hours can go to HQ for now." };   // v826 hard limit
    const conf = await cfg();
    // v826: every note starts "TEST: " in Test and On (the one test day), with no claim about Simpro.
    const notePrefix = HQ.TEST_NOTE;
    const staffId = String(HQ.staffMapOf(conf)[uid] || "");
    const s = await dayRef(uid, day).get();
    if (!s.exists) return { ok: false, err: "No clock-in that day." };
    const doc = s.data();
    const prev = doc.hq || null;
    const plan = HQ.planDay(doc, { uid, staffId, jobs: removeAll ? new Map() : (jobs || await hqJobs()), prevSent: (prev && prev.sent) || [], notePrefix, removeAll: !!removeAll });
    if (preview) return { ok: true, preview: true, lines: plan.lines, held: plan.held, deletes: plan.deletes.length, staffId };
    const batch = plan.entries.concat(plan.deletes);
    const ids = batch.map(e => e.external_id);
    let results = new Map();
    for (let i = 0; i < batch.length; i += HQ.BATCH) {
      const part = batch.slice(i, i + HQ.BATCH);
      let r;
      try { r = await hq("POST", "time-entries", { entries: part }); }
      catch (e) { part.forEach(x => results.set(x.external_id, { ok: false, error: e.message, locked: false })); continue; }
      const got = HQ.readResults(r.data, part.map(x => x.external_id), r.ok);
      if (!r.ok) got.forEach((v, k) => { if (!v.error || v.ok) got.set(k, { ok: false, error: `HQ answered ${r.status}${r.text ? `: ${r.text.slice(0, 120)}` : ""}`, locked: false }); });
      got.forEach((v, k) => results.set(k, v));
    }
    const rec = HQ.hqAfter(prev, plan, results, new Date().toISOString(), by);
    await dayRef(uid, day).set({ hq: rec }, { merge: true });
    functions.logger.info("[hq] sent", { uid, day, entries: plan.entries.length, deletes: plan.deletes.length, held: plan.held.length, failed: rec.failed, locked: rec.locked, ids: ids.length });
    return { ok: true, hq: rec };
  }

  // The office's HQ panel on the Clock-in test card.
  const hqAdmin = functions.runWith(RUN).https.onCall(async (data) => {
    const user = await requireAdmin(data);
    if (!isOffice(user)) throw fail("permission-denied", "HQ sending is for the office.");
    const action = String((data && data.action) || "status");
    const nowIso = new Date().toISOString();
    const by = String(user.name || "");
    if (action === "setMode") {
      const mode = String(data.mode || "");
      if (!HQ.MODES.includes(mode)) return { ok: false, err: "Pick Off, Test or On." };
      await cfgRef().set({ hq: { mode, modeAt: nowIso, modeBy: by } }, { merge: true });
    }
    if (action === "setStaff") {
      const uid = String(data.person || ""), staffId = String(data.staffId || "").slice(0, 80);
      if (!CT.okUid(uid)) throw fail("invalid-argument", "Bad person.");
      if (!HQ.canSend(uid)) return { ok: false, err: "Only Keegan's hours can go to HQ for now." };   // v826
      await cfgRef().set({ hq: { staff: { [uid]: staffId } } }, { merge: true });
    }
    if (action === "preview" || action === "send" || action === "remove") {
      const uid = String(data.person || ""), day = String(data.day || "");
      if (!CT.okUid(uid) || !CT.isDay(day)) throw fail("invalid-argument", "Bad person or day.");
      const conf = await cfg();
      if (action !== "preview" && HQ.modeOf(conf) === "off") return { ok: false, err: "HQ sending is Off. Switch it to Test first." };
      // remove: take back everything this app put in HQ for that day (after Josh has checked the test day).
      try { return await sendDay(uid, day, { by, preview: action === "preview", removeAll: action === "remove" }); }
      catch (e) { return { ok: false, err: e.message || "Couldn't reach HQ." }; }
    }
    // status: mode, key check (GET me), and each tester's HQ person
    const conf = await cfg();
    const users = await getUsers();
    const map = HQ.staffMapOf(conf);
    let me = { ok: false, text: "" }, staff = [];
    try {
      const r = await hq("GET", "me");
      me = { ok: r.ok, text: r.ok ? "Key works." : `HQ answered ${r.status}.`,
        canSend: !!(r.data && (r.data.can_send_hours === true || (Array.isArray(r.data.scopes) && r.data.scopes.some(x => /time|hours/i.test(String(x)))))) };
      const sr = await hq("GET", "staff");
      if (sr.ok) staff = HQ.staffList(sr.data);
    } catch (e) { me = { ok: false, text: e.message }; }
    const people = CT.testersOf(conf).map(uid => {
      const u = users.find(x => x && x.id === uid) || {};
      const staffId = String(map[uid] || "");
      const chosen = staff.find(s => s.id === staffId);
      const suggest = staffId ? null : HQ.matchStaff({ name: u.name, email: u.email }, staff);
      return { uid, name: u.name || uid, staffId, staffName: chosen ? chosen.name : "", suggest: suggest ? { id: suggest.id, name: suggest.name } : null };
    });
    return { ok: true, mode: HQ.modeOf(conf), me, people, staff: staff.map(s => ({ id: s.id, name: s.name })).slice(0, 400) };
  });

  // On: a day that changes (a job stopped, a time fixed, a block or the day deleted) goes again.
  const hqOnClockDay = functions.runWith(RUN).firestore.document("clockTestDays/{id}").onWrite(async (change) => {
    const after = change.after.exists ? change.after.data() : null;
    const before = change.before.exists ? change.before.data() : null;
    if (!after || !after.uid || !CT.isDay(after.day)) return null;
    if (HQ.blocksKey(before) === HQ.blocksKey(after)) return null;   // only the hq field (or clock on/off) moved
    const conf = await cfg();
    if (HQ.modeOf(conf) !== "on" || !CT.isTester(conf, after.uid)) return null;
    if (!HQ.canSend(after.uid) || !HQ.autoDayOk(after.day)) return null;   // v826: Keegan only, Jan 5, 2027 only
    try { await sendDay(after.uid, after.day, { by: "Auto" }); }
    catch (e) { functions.logger.warn("[hq] auto send failed", { uid: after.uid, day: after.day, err: e.message }); }
    return null;
  });

  // On: every night at 9 PM, anything that failed, was held and is now fixed, or never went, goes again.
  const hqSyncNightly = functions.runWith({ ...RUN, timeoutSeconds: 300 }).pubsub.schedule("0 21 * * *").timeZone(TZ).onRun(async () => {
    const conf = await cfg();
    if (HQ.modeOf(conf) !== "on") return null;
    let jobs;
    try { jobs = await hqJobs(); } catch (e) { functions.logger.warn("[hq] nightly: jobs", e.message); return null; }
    const today = CT.denverDay(new Date());
    for (const uid of CT.testersOf(conf).filter(HQ.canSend)) {   // v826: Keegan only
      for (let i = 0; i < 14; i++) {
        const day = CT.addDays(today, -i);
        if (!HQ.autoDayOk(day)) continue;   // v826: Jan 5, 2027 only
        const s = await dayRef(uid, day).get();
        if (!s.exists) continue;
        const doc = s.data();
        const hqRec = doc.hq || null;
        const plan = HQ.planDay(doc, { uid, staffId: String(HQ.staffMapOf(conf)[uid] || ""), jobs, prevSent: (hqRec && hqRec.sent) || [], notePrefix: HQ.TEST_NOTE });
        if (hqRec && hqRec.hash === HQ.hashOf(plan) && !hqRec.failed) continue;
        if (!hqRec && !plan.entries.length && !plan.held.length) continue;
        try { await sendDay(uid, day, { by: "Nightly", jobs }); } catch (e) { functions.logger.warn("[hq] nightly send", { uid, day, err: e.message }); }
      }
    }
    return null;
  });

  return { hqAdmin, hqOnClockDay, hqSyncNightly };
};
