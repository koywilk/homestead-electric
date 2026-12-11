// usageTimeApi.js — app time (SW v787, Koy 2026-12-10): "Just track what the usage of the
// Fieldink and Command Center apps is. Admins only see it."
//   usageSync          (callable)  Command Center batches, the sender's own live PIN (requireMember).
//   usageSyncFieldInk  (HTTP POST) FieldInk batches, the device's own field-ink sign-in token.
//   usageAdmin         (callable)  the dashboard's read, admin PIN and admin access only.
//   usageTimePrune     (daily)     drops days older than 90.
// Writes only usage_time/<ymd>_<uid> (server-only: the rules' catch-all deny). Nothing else is
// read or written but the Team list and, for FieldInk, the device's own crewdevices / crewroster
// rows on field-ink (read WITH the device's token, never written). Pure half: ./usageTime.js.
"use strict";
const UT = require("./usageTime.js");

module.exports = function usageTimeApi(deps) {
  const { functions, db, admin, requireMember, requireAdmin, getUsers, gcAdminAccessOf, TZ, FIELDINK_REST_KEY, decodeDoc } = deps;
  const coll = () => db.collection("usage_time");
  const inc = (n) => admin.firestore.FieldValue.increment(n);
  const fail = (code, msg) => new functions.https.HttpsError(code, msg);

  async function write(days, who, app) {
    const nowIso = new Date().toISOString();
    const merges = UT.mergesFor(days, who, app, nowIso, inc);
    const batch = db.batch();
    merges.forEach(m => batch.set(coll().doc(m.id), m.doc, { merge: true }));
    await batch.commit();
    return merges.length;
  }

  const usageSync = functions.https.onCall(async (data) => {
    const user = await requireMember(data);
    if (gcAdminAccessOf(user) === "contractor") return { ok: true, skipped: true };
    const c = UT.checkBatch(data && data.batch, Date.now());
    if (c.error) return { ok: true, skipped: true };
    const n = await write(c.days, { uid: user.id || user.name, name: user.name }, "cc");
    return { ok: true, days: n };
  });

  const usageAdmin = functions.https.onCall(async (data) => {
    const user = await requireAdmin(data);
    if (!(user.id === "koy" || gcAdminAccessOf(user) === "admin")) throw fail("permission-denied", "Admins only.");
    const from = String((data && data.from) || ""), to = String((data && data.to) || "");
    if (!UT.rangeOk(from, to)) throw fail("invalid-argument", "Pick up to a month.");
    const snap = await coll().where("ymd", ">=", from).where("ymd", "<=", to).get();
    const users = await getUsers();
    const roster = users.filter(u => u && u.active !== false && gcAdminAccessOf(u) !== "contractor")
      .map(u => ({ uid: UT.uidKey(u.id || u.name), name: String(u.name || "").trim(), title: String(u.title || ""), foremanId: String(u.foremanId || "") }));
    return { ok: true, from, to, keepDays: UT.KEEP_DAYS, roster, days: snap.docs.map(d => UT.shapeDay(d.data())) };
  });

  // Body (text/plain JSON): { idToken, name, batch }. The token is checked by reading the
  // device's own crewdevices row on field-ink WITH it: a forged or expired token is refused
  // there. A /crew phone (bound to a roster row) is that person; an editor iPad is the name
  // on its FieldInk profile (matched to the Team list when exactly one name fits).
  const usageSyncFieldInk = functions.https.onRequest(async (req, res) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.set("Access-Control-Allow-Headers", "Content-Type");
    res.set("Access-Control-Max-Age", "3600");
    res.set("Cache-Control", "no-store");
    if (req.method === "OPTIONS") { res.status(204).send(""); return; }
    if (req.method !== "POST") { res.status(405).json({ ok: false }); return; }
    try {
      let body = req.body;
      if (typeof body === "string" || Buffer.isBuffer(body)) { try { body = JSON.parse(String(body)); } catch (e) { body = null; } }
      if ((!body || typeof body !== "object") && req.rawBody && req.rawBody.length < 200000) { try { body = JSON.parse(req.rawBody.toString("utf8")); } catch (e) { body = null; } }
      if (!body || typeof body !== "object") { res.status(400).json({ ok: false }); return; }
      const idToken = typeof body.idToken === "string" ? body.idToken : "";
      if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(idToken) || idToken.length > 4000) { res.status(200).json({ ok: false, why: "not signed in" }); return; }
      const uid = require("./fieldinkNotice.js").tokenUid(idToken);
      if (!uid) { res.status(200).json({ ok: false, why: "not signed in" }); return; }
      const c = UT.checkBatch(body.batch, Date.now());
      if (c.error) { res.status(200).json({ ok: true, skipped: true }); return; }
      const base = "https://firestore.googleapis.com/v1/projects/field-ink/databases/(default)/documents/";
      const getFi = async (path) => {
        const r = await fetch(base + path + "?key=" + FIELDINK_REST_KEY, { headers: { accept: "application/json", authorization: "Bearer " + idToken }, signal: AbortSignal.timeout(8000) });
        if (r.status === 404) return null;
        if (!r.ok) { const e = new Error("status " + r.status); e.status = r.status; throw e; }
        return decodeDoc(await r.json());
      };
      let device, row;
      try {
        device = await getFi("crewdevices/" + encodeURIComponent(uid));
        row = device && device.crewId ? await getFi("crewroster/" + encodeURIComponent(String(device.crewId))) : null;
      } catch (e) {
        const st = e && e.status;
        res.status(200).json({ ok: false, why: st === 401 || st === 403 ? "not signed in" : "try again later" }); return;
      }
      const users = await getUsers();
      let who = null;
      if (device && device.crewId) {
        const u = users.find(x => x && x.id === String(device.crewId));
        if (u && u.active !== false) who = { uid: u.id, name: u.name };
        else if (row && row.active === true) who = { uid: String(device.crewId), name: UT.cleanName(row.name || device.crewName) };
      } else {
        const name = UT.cleanName(body.name);
        if (name) {
          const u = UT.matchUser(users, name);
          who = u ? { uid: u.id || u.name, name: u.name, claimed: true } : { uid: "fi_" + UT.uidKey(name.toLowerCase().replace(/\s+/g, "_")), name, claimed: true };
        }
      }
      if (!who || !who.uid) { res.status(200).json({ ok: true, skipped: true }); return; }
      const u = users.find(x => x && x.id === who.uid);
      if (u && gcAdminAccessOf(u) === "contractor") { res.status(200).json({ ok: true, skipped: true }); return; }
      const n = await write(c.days, who, "fi");
      res.status(200).json({ ok: true, days: n });
    } catch (e) {
      functions.logger.error("[usageSyncFieldInk]", e && e.message);
      res.status(500).json({ ok: false });
    }
  });

  const usageTimePrune = functions.runWith({ timeoutSeconds: 300 })
    .pubsub.schedule("10 3 * * *").timeZone(TZ)
    .onRun(async () => {
      const cutoff = UT.cutoffYmd(Date.now());
      let total = 0;
      for (let round = 0; round < 20; round++) {
        const snap = await coll().where("ymd", "<", cutoff).limit(400).get();
        if (snap.empty) break;
        const b = db.batch();
        snap.docs.forEach(d => b.delete(d.ref));
        await b.commit();
        total += snap.size;
        if (snap.size < 400) break;
      }
      functions.logger.info("[usageTimePrune]", { cutoff, deleted: total });
      return null;
    });

  return { usageSync, usageAdmin, usageSyncFieldInk, usageTimePrune };
};
