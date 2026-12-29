// hqReadApi.js — the hqRead callable: HQ's job costs, POs, invoices and crew schedule next to Simpro's
// (SW v820, Koy 2026-12-28). Read-only on both sides. Nothing in the app switches to HQ: Job Costs, Margin Watch,
// finish plan starts, PO pickups, the crew schedule and every routine keep reading Simpro (Josh: "Until we switch,
// SimPro is the source of truth").
//
// Cost numbers stay with owners and admins (Koy's rule): the server checks the caller's live PIN and refuses anyone
// but Koy or admin access (managers / foremen included), and nothing read from HQ is ever written to Firestore, so
// no client can read it from the database (rules also lock the reserved hqReads collection). The key is the same
// HQ_SYNC_KEY secret as the clock sync; it never reaches the app or a log.
// Pure logic: functions/hqRead.js (scripts/hq-read-test.js).
// index.js wires it: require("./hqReadApi.js")({ functions, db, requireAdmin, gcAdminAccessOf, simproReqWithRetry }).
"use strict";
const R = require("./hqRead.js");
const CT = require("./clockTest.js");
const HQ_BASE = "https://homestead-platform.vercel.app/api/sync/v1/";
const MAX_PAGES = 5;

module.exports = function hqReadApi(deps) {
  const { functions, db, requireAdmin, gcAdminAccessOf, simproReqWithRetry } = deps;
  const fail = (code, msg) => new functions.https.HttpsError(code, msg);

  async function get(path) {
    const key = String(process.env.HQ_SYNC_KEY || "").trim();
    if (!key) throw new Error("The HQ key isn't on the server yet.");
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 25000);
    try {
      const url = path.startsWith(HQ_BASE) ? path : HQ_BASE + path;
      const r = await fetch(url, { method: "GET", signal: ac.signal, headers: { Authorization: `Bearer ${key}`, Accept: "application/json" } });
      const text = await r.text();
      let data = null; try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
      if (r.status === 401 || r.status === 403) throw new Error("HQ turned the key away for this list. Ask Josh whether it's open to the key.");
      return { ok: r.ok, status: r.status, data };
    } catch (e) {
      if (e && e.name === "AbortError") throw new Error("HQ didn't answer in time.");
      throw e;
    } finally { clearTimeout(t); }
  }
  // One HQ list, following a "next" link only when it points back at HQ's own sync address.
  async function list(name, query, reader) {
    const pages = [];
    let path = name + (query ? `?${query}` : ""), more = false;
    for (let p = 0; p < MAX_PAGES && path; p++) {
      const r = await get(path);
      if (!r.ok) return { ok: false, status: r.status, err: `HQ answered ${r.status} for ${name}.` };
      const x = reader(r.data);
      pages.push(x);
      const nx = typeof x.next === "string" ? x.next : "";
      path = nx.startsWith(HQ_BASE) ? nx : "";
      if (nx && !path) more = true;               // a cursor we don't know how to send yet: say so, don't guess
      if (path && p === MAX_PAGES - 1) more = true;
    }
    return { ok: true, pages, more };
  }
  const flat = (res, k) => res.ok ? res.pages.flatMap(p => p[k] || []) : [];

  // Simpro side, all read-only: last night's Job Costs rows, live cost centers (claimed %), POs, schedule.
  async function simproSide(no, from, to) {
    const st = await db.collection("phaseCostsState").doc(no).get();
    const stateCcs = st.exists ? (st.data().ccs || []) : [];
    const live = [];
    const sr = await simproReqWithRetry("GET", `/jobs/${no}/sections/?pageSize=250&columns=ID,Name`);
    if (sr.ok && Array.isArray(sr.data)) {
      for (const s of sr.data.slice(0, 20)) {
        const cr = await simproReqWithRetry("GET", `/jobs/${no}/sections/${s.ID}/costCenters/?pageSize=250`);
        (Array.isArray(cr.data) ? cr.data : []).forEach(c => live.push({ id: c.ID, name: String(c.Name || ""), sectionName: String(s.Name || ""),
          claimedPct: c.Claimed && c.Claimed.ToDate && c.Claimed.ToDate.Percent != null ? Number(c.Claimed.ToDate.Percent) : null }));
      }
    }
    const pr = await simproReqWithRetry("GET", `/vendorOrders/?AssignedTo.Job=${encodeURIComponent(no)}&orderby=-ID&pageSize=250&columns=ID,Stage,Status,Vendor,DateIssued`);
    const pos = (pr.ok && Array.isArray(pr.data) ? pr.data : []).map(p => ({ id: String(p.ID), stage: String(p.Stage || ""), status: String((p.Status && p.Status.Name) || ""),
      vendor: String((p.Vendor && p.Vendor.Name) || ""), date: String(p.DateIssued || "").slice(0, 10) }));
    let sched = [];
    for (let page = 1; page <= 8; page++) {
      const r = await simproReqWithRetry("GET", `/schedules/?pageSize=250&Date=between(${from},${to})&page=${page}`);
      if (!r.ok || !Array.isArray(r.data)) break;
      sched = sched.concat(r.data);
      if (r.data.length < 250) break;
    }
    return { ccs: R.simproCcs(stateCcs, live), pulledAt: st.exists ? st.data().at || "" : "", pos, schedule: R.simproScheduleFor(sched, no) };
  }

  const hqRead = functions.runWith({ timeoutSeconds: 120, memory: "256MB", secrets: ["HQ_SYNC_KEY"] }).https.onCall(async (data) => {
    const user = await requireAdmin(data);
    if (!R.canSeeCosts(user, gcAdminAccessOf)) throw fail("permission-denied", "HQ's cost numbers are for owners and admins.");
    const action = String((data && data.action) || "check");
    if (action === "check") {
      // Which lists answer, how many rows, and the field names HQ uses. Names and counts only, no values.
      const out = {};
      for (const [k, name] of Object.entries(R.LISTS)) {
        const reader = { costs: R.jobCostsOf, pos: R.posOf, invoices: R.invoicesOf, schedule: R.scheduleOf }[k];
        try {
          const r = await list(name, "", reader);
          out[k] = r.ok ? { ok: true, rows: r.pages.reduce((t, p) => t + p.count, 0), pages: r.pages.length, more: r.more, wrapper: r.pages[0] ? r.pages[0].wrapper : "",
            keys: r.pages[0] ? r.pages[0].keys : [], notTaken: k === "costs" && r.pages[0] ? r.pages[0].dropped : [] } : { ok: false, err: r.err };
        } catch (e) { out[k] = { ok: false, err: e.message }; }
      }
      return { ok: true, at: new Date().toISOString(), lists: out };
    }
    if (action !== "job") throw fail("invalid-argument", "Unknown action.");
    const no = String((data && data.jobNo) || "").trim();
    if (!/^\d{1,8}$/.test(no)) throw fail("invalid-argument", "Pick a job number.");
    const today = CT.denverDay(new Date());
    const from = CT.isDay(data && data.from) ? data.from : CT.addDays(today, -7);
    const to = CT.isDay(data && data.to) ? data.to : CT.addDays(today, 13);
    const q = `job_number=${no}`;
    const safe = async (fn) => { try { return await fn(); } catch (e) { return { ok: false, err: e.message }; } };
    const [costs, pos, inv, sch, simpro] = await Promise.all([
      safe(() => list(R.LISTS.costs, q, R.jobCostsOf)), safe(() => list(R.LISTS.pos, q, R.posOf)), safe(() => list(R.LISTS.invoices, q, R.invoicesOf)),
      safe(() => list(R.LISTS.schedule, `from=${from}&to=${to}`, R.scheduleOf)), simproSide(no, from, to),
    ]);
    // HQ may ignore the filter: keep only this job's rows either way.
    const hqCcs = costs.ok ? costs.pages.flatMap(p => (p.byJob.get(no) || { ccs: [] }).ccs) : [];
    const hqPos = flat(pos, "list").filter(x => x.jobNo === no);
    const hqInv = flat(inv, "list").filter(x => x.jobNo === no);
    const hqSch = flat(sch, "list").filter(x => x.jobNo === no && x.date >= from && x.date <= to);
    const status = (r, n) => r.ok ? { ok: true, rows: n, more: !!r.more } : { ok: false, err: r.err };
    return { ok: true, jobNo: no, from, to, at: new Date().toISOString(), simproPulledAt: simpro.pulledAt,
      hq: { costs: status(costs, hqCcs.length), pos: status(pos, hqPos.length), invoices: status(inv, hqInv.length), schedule: status(sch, hqSch.length) },
      costs: R.compareCosts(simpro.ccs, hqCcs), pos: R.comparePos(simpro.pos, hqPos), invoices: hqInv, schedule: R.compareSchedule(simpro.schedule, hqSch),
      notSent: R.NOT_SENT };
  });

  return { hqRead };
};
