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
  const { functions, db, requireAdmin, gcAdminAccessOf, simproReqWithRetry, tokenOk } = deps;
  const DUET_SECRET = deps.duetSecret || "DUET_WRITE_TOKEN";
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
      let data = null; try { data = text ? JSON.parse(text) : null; } catch (e) { data = text ? text.slice(0, 300) : null; }
      if (r.status === 401 || r.status === 403) throw new Error("HQ turned the key away for this list. Ask Josh whether it's open to the key.");
      return { ok: r.ok, status: r.status, data };
    } catch (e) {
      if (e && e.name === "AbortError") throw new Error("HQ didn't answer in time.");
      throw e;
    } finally { clearTimeout(t); }
  }
  // One HQ list, following a "next" link only when it points back at HQ's own sync address.
  // v821: a refusal keeps HQ's own words (a 400 says what it wants) and the query we sent; never reads as empty.
  async function list(name, query, reader) {
    const pages = [];
    let path = name + (query ? `?${query}` : ""), more = false, top = [];
    for (let p = 0; p < MAX_PAGES && path; p++) {
      const r = await get(path);
      if (!r.ok) {
        const why = R.errText(r.data);
        return { ok: false, status: r.status, query, err: `HQ answered ${r.status} for ${name}${query ? ` (${query})` : ""}${why ? `: ${why}` : "."}` };
      }
      if (p === 0) top = R.topKeysOf(r.data);
      const x = reader(r.data);
      pages.push(x);
      const nx = typeof x.next === "string" ? x.next : "";
      path = nx.startsWith(HQ_BASE) ? nx : "";
      if (nx && !path) more = true;               // a cursor we don't know how to send yet: say so, don't guess
      if (path && p === MAX_PAGES - 1) more = true;
    }
    return { ok: true, pages, more, query, top };
  }
  const flat = (res, k) => res.ok ? res.pages.flatMap(p => p[k] || []) : [];
  // v822: GET staff once, with its shape, so a shift's staff_id can be named and the check can say how many landed.
  async function staffRead() {
    const r = await get("staff");
    if (!r.ok) return { ok: false, err: `HQ answered ${r.status} for staff${R.errText(r.data) ? `: ${R.errText(r.data)}` : "."}`, names: new Map() };
    return { ok: true, names: R.staffNames(r.data), ...R.staffShape(r.data) };
  }
  const idsLanded = (list, names) => { const ids = [...new Set((list || []).map(x => x.staffId).filter(Boolean))]; return { shiftIds: ids.length, found: ids.filter(i => names.has(i)).length }; };
  const sum = (res) => res.ok ? res.pages.reduce((t, p) => t + p.count, 0) : 0;
  const keysOfRes = (res) => res.ok && res.pages[0] ? res.pages[0].keys : [];
  // v821, first real read (Dec 29): plain GET purchase-orders, invoices and schedule each answered 400, while
  // purchase-orders?job_number=1304 answered with 24 POs and schedule?from=&to= answered too. So a list that refuses
  // the plain call is asked again with a job (and dates for the schedule), and the card says which query worked.
  const queriesFor = (k, jobNo, from, to) => {
    const j = jobNo ? `job_number=${jobNo}` : "";
    if (k === "schedule") return ["", `from=${from}&to=${to}`, j ? `${j}&from=${from}&to=${to}` : ""].filter((q, i) => i === 0 || q);
    return ["", j].filter((q, i) => i === 0 || q);
  };
  async function firstThatAnswers(name, queries, reader) {
    const tried = [];
    for (const q of queries) {
      const r = await list(name, q, reader);
      if (r.ok) return { ...r, tried };
      tried.push(r.err);
      if (r.status !== 400 && r.status !== 422) return { ...r, tried };
    }
    return { ok: false, err: tried[tried.length - 1] || `HQ didn't answer for ${name}.`, tried };
  }

  // Simpro side, all read-only: the Job Costs pull's rows, live cost centers (claimed %), POs, schedule.
  async function simproSide(no, from, to) {
    const st = await db.collection("phaseCostsState").doc(no).get();
    const stateCcs = st.exists ? (st.data().ccs || []) : [];
    const meta = st.exists ? (st.data().meta || {}) : {};
    const live = [];
    const sr = await simproReqWithRetry("GET", `/jobs/${no}/sections/?pageSize=250&columns=ID,Name`);
    if (sr.ok && Array.isArray(sr.data)) {
      for (const s of sr.data.slice(0, 20)) {
        const cr = await simproReqWithRetry("GET", `/jobs/${no}/sections/${s.ID}/costCenters/?pageSize=250`);
        (Array.isArray(cr.data) ? cr.data : []).forEach(c => live.push({ id: c.ID, name: String(c.Name || ""), sectionName: String(s.Name || ""),
          claimedPct: c.Claimed && c.Claimed.ToDate && c.Claimed.ToDate.Percent != null ? Number(c.Claimed.ToDate.Percent) : null }));
      }
    }
    const pr = await simproReqWithRetry("GET", `/vendorOrders/?AssignedTo.Job=${encodeURIComponent(no)}&orderby=-ID&pageSize=250&columns=ID,Stage,Status,Vendor,DateIssued,Totals`);
    const pos = (pr.ok && Array.isArray(pr.data) ? pr.data : []).map(p => ({ id: String(p.ID), stage: String(p.Stage || ""), status: String((p.Status && p.Status.Name) || ""),
      vendor: String((p.Vendor && p.Vendor.Name) || ""), date: String(p.DateIssued || "").slice(0, 10),
      total: p.Totals && p.Totals.ExTax != null && Number.isFinite(Number(p.Totals.ExTax)) ? Number(p.Totals.ExTax) : null }));
    let sched = [];
    for (let page = 1; page <= 8; page++) {
      const r = await simproReqWithRetry("GET", `/schedules/?pageSize=250&Date=between(${from},${to})&page=${page}`);
      if (!r.ok || !Array.isArray(r.data)) break;
      sched = sched.concat(r.data);
      if (r.data.length < 250) break;
    }
    const ccs = R.simproCcs(stateCcs, live);
    return { ccs, totals: R.simproTotals(ccs), pulledAt: st.exists ? st.data().at || "" : "", stage: String(meta.stage || ""), pos, schedule: R.simproScheduleFor(sched, no) };
  }

  // v822: the read itself, shared by the app's callable (live PIN + owners and admins) and Duet's door below
  // (duetHqRead: the connector's bearer token; the connector lets only a live admin on its READERS list call it).
  class Bad extends Error { constructor(msg) { super(msg); this.bad = true; } }
  async function readHq(data) {
    const action = String((data && data.action) || "check");
    const today = CT.denverDay(new Date());
    const from = CT.isDay(data && data.from) ? data.from : CT.addDays(today, -7);
    const to = CT.isDay(data && data.to) ? data.to : CT.addDays(today, 13);
    const safe = async (fn) => { try { return await fn(); } catch (e) { return { ok: false, err: e.message }; } };
    if (action === "check") {
      // Which lists answer, with which query, how many rows, and the field names HQ uses. Names and counts only.
      const out = {};
      const costs = await safe(() => list(R.LISTS.costs, "", R.jobCostsOf));
      const costsPage = costs.ok ? costs.pages[0] : null;
      const asked = /^\d{1,8}$/.test(String((data && data.jobNo) || "")) ? String(data.jobNo) : "";
      // A job to ask the other lists about: the one typed, else the first job HQ's job costs listed.
      const sample = asked || (costsPage && costsPage.byJob.size ? [...costsPage.byJob.keys()][0] : "");
      const ids = new Map(); if (costs.ok) costs.pages.forEach(p => p.ids.forEach((v, k) => ids.set(k, v)));
      out.costs = costs.ok ? { ok: true, rows: sum(costs), pages: costs.pages.length, more: costs.more, wrapper: costsPage ? costsPage.wrapper : "", top: costs.top,
        keys: keysOfRes(costs), notTaken: costsPage ? costsPage.dropped : [], stages: costs.pages.reduce((m, p) => { Object.entries(p.stages).forEach(([k, n]) => { m[k] = (m[k] || 0) + n; }); return m; }, {}),
        hasJob: asked ? costs.pages.some(p => p.byJob.has(asked)) : null, asked } : { ok: false, err: costs.err };
      for (const k of ["pos", "invoices", "schedule"]) {
        const reader = { pos: R.posOf, invoices: R.invoicesOf, schedule: R.scheduleOf }[k];
        const r = await safe(() => firstThatAnswers(R.LISTS[k], queriesFor(k, sample, from, to), (raw) => reader(raw, ids)));
        out[k] = r.ok ? { ok: true, rows: sum(r), pages: r.pages.length, more: r.more, wrapper: r.pages[0] ? r.pages[0].wrapper : "", top: r.top, keys: keysOfRes(r),
          query: r.query || "", refused: r.tried || [], noJob: flat(r, "list").filter(x => !x.jobNo).length,
          activities: k === "schedule" ? R.activitiesOf(flat(r, "list")) : undefined, split: r.pages[0] && r.pages[0].split ? r.pages[0].split : undefined, _list: k === "schedule" ? flat(r, "list") : undefined } : { ok: false, err: r.err, refused: r.tried || [] };
      }
      const st = await safe(staffRead);
      const shifts = out.schedule && out.schedule._list ? out.schedule._list : [];
      if (out.schedule) delete out.schedule._list;
      out.staff = st.ok ? { ok: true, rows: st.rows, wrapper: st.wrapper, keys: st.keys, ...idsLanded(shifts, st.names) } : { ok: false, err: st.err };
      return { ok: true, at: new Date().toISOString(), sample, lists: out };
    }
    if (action !== "job") throw new Bad("Unknown action.");
    const no = String((data && data.jobNo) || "").trim();
    if (!/^\d{1,8}$/.test(no)) throw new Bad("Pick a job number.");
    const q = `job_number=${no}`;
    // Job costs first: its rows carry job_id next to job_number, which lets a PO, invoice or shift that names
    // only HQ's job id find this job. v822 (1107, Dec 29: the list check found #1107, Compare found no row): HQ
    // answers job-costs?job_number=N with nothing, so job costs are read whole, the way the list check reads them
    // (one page of every job), and this job is picked out by its job_number.
    const costs = await safe(() => list(R.LISTS.costs, "", R.jobCostsOf));
    const ids = new Map(); if (costs.ok) costs.pages.forEach(p => p.ids.forEach((v, k) => ids.set(k, v)));
    const [pos, inv, sch, staff, simpro] = await Promise.all([
      safe(() => firstThatAnswers(R.LISTS.pos, [q], (raw) => R.posOf(raw, ids))),
      safe(() => firstThatAnswers(R.LISTS.invoices, [q], (raw) => R.invoicesOf(raw, ids))),
      safe(() => firstThatAnswers(R.LISTS.schedule, [`${q}&from=${from}&to=${to}`, `from=${from}&to=${to}`], (raw) => R.scheduleOf(raw, ids))),
      safe(staffRead),
      simproSide(no, from, to),
    ]);
    const names = staff && staff.names instanceof Map ? staff.names : new Map();
    const g = costs.ok ? costs.pages.map(p => p.byJob.get(no)).find(Boolean) : null;
    const hqCcs = g ? g.ccs : [];
    const posR = R.rowsForJob(flat(pos, "list"), no);
    const invR = R.rowsForJob(flat(inv, "list"), no);
    // v822: HQ's shift rows say source "simpro"; if HQ's staff_id is Simpro's own staff id, Simpro's schedule for the
    // same days names it (ids only, never a guess from times).
    const simproIds = new Map(); (simpro.schedule || []).forEach(r => { if (r.staffId && r.staffName) simproIds.set(String(r.staffId), r.staffName); });
    const schAll = flat(sch, "list").map(x => {
      if (x.staffName || !x.staffId) return x;
      if (names.get(x.staffId)) return { ...x, staffName: names.get(x.staffId), namedBy: "staff" };
      if (simproIds.get(x.staffId)) return { ...x, staffName: simproIds.get(x.staffId), namedBy: "simpro id" };
      return x;
    });
    const schR = R.rowsForJob(schAll.filter(x => x.date >= from && x.date <= to), no);
    const st = (r, x, extra) => r.ok ? { ok: true, rows: x, more: !!r.more, query: r.query || "", keys: keysOfRes(r), ...extra } : { ok: false, err: r.err };
    return { ok: true, jobNo: no, from, to, at: new Date().toISOString(), simproPulledAt: simpro.pulledAt, simproStage: simpro.stage,
      hq: { costs: st(costs, g ? 1 : 0, { sent: sum(costs), ccs: hqCcs.length }), pos: st(pos, posR.kept.length, { sent: posR.sent, noJob: posR.noJob }),
        invoices: st(inv, invR.kept.length, { sent: invR.sent, noJob: invR.noJob, split: inv.ok && inv.pages[0] ? inv.pages[0].split : null }),
        schedule: st(sch, schR.kept.length, { sent: schR.sent, noJob: schR.noJob, activities: R.activitiesOf(schAll), staff: staff && staff.ok ? { rows: staff.rows, keys: staff.keys, ...idsLanded(schR.kept, names), bySimproId: schR.kept.filter(x => x.namedBy === "simpro id").length } : { err: (staff && staff.err) || "HQ's staff list didn't answer." } }) },
      totals: R.compareTotals(simpro.totals, g ? g.total : null), hqStage: g && g.total ? g.total.stage : "",
      costs: hqCcs.length ? R.compareCosts(simpro.ccs, hqCcs) : simpro.ccs.map(s => ({ name: s.name, section: s.section, simpro: s, hq: null, match: "simpro", diffs: [] })),
      ccsFromHq: hqCcs.length > 0,
      pos: R.comparePos(simpro.pos, posR.kept), invoices: invR.kept, schedule: R.compareSchedule(simpro.schedule, schR.kept),
      notSent: R.NOT_SENT };
  }

  const hqRead = functions.runWith({ timeoutSeconds: 120, memory: "256MB", secrets: ["HQ_SYNC_KEY"] }).https.onCall(async (data) => {
    const user = await requireAdmin(data);
    if (!R.canSeeCosts(user, gcAdminAccessOf)) throw fail("permission-denied", "HQ's cost numbers are for owners and admins.");
    try { return await readHq(data); } catch (e) { if (e && e.bad) throw fail("invalid-argument", e.message); throw e; }
  });

  // v822 (Koy, 2026-12-29, asked to check job 1107 himself: "you check"): the same read for Claude Duet, so the HQ
  // check doesn't need his PIN. Read only: two actions, hq.check and hq.job, nothing else; GETs to HQ and Simpro,
  // nothing saved, nothing sent. The key stays in HQ_SYNC_KEY on this server and is never in an answer or a log.
  // The bearer token is Duet's own (DUET_WRITE_TOKEN, the same check as duetApi / duetSplit); the connector gives
  // this tool only to a live Command Center admin on its READERS list (isReportAdmin), as it does whole reports.
  const duetHqRead = tokenOk ? functions
    .runWith({ timeoutSeconds: 120, memory: "256MB", secrets: [DUET_SECRET, "HQ_SYNC_KEY"], invoker: "public" })
    .https.onRequest(async (req, res) => {
      if (!tokenOk(req)) { res.status(401).json({ ok: false, error: "unauthorized" }); return; }
      if (req.method !== "POST") { res.status(405).json({ ok: false, error: "POST only" }); return; }
      const b = req.body || {}, a = b.args || {};
      const action = b.action === "hq.check" ? "check" : b.action === "hq.job" ? "job" : "";
      if (!action) { res.status(400).json({ ok: false, refused: "Unknown action. The actions are hq.check and hq.job." }); return; }
      const jobNo = String(a.jobNo || "").trim();
      if (jobNo && !/^\d{1,8}$/.test(jobNo)) { res.status(400).json({ ok: false, refused: "A job number is digits only." }); return; }
      if (action === "job" && !jobNo) { res.status(400).json({ ok: false, refused: "Give the job number." }); return; }
      try {
        const out = await readHq({ action, jobNo: jobNo || undefined, from: a.from, to: a.to });
        functions.logger.info("duetHqRead", { action, jobNo, by: String(b.by || "").slice(0, 80) });
        res.status(200).json(out);
      } catch (e) {
        if (e && e.bad) { res.status(400).json({ ok: false, refused: e.message }); return; }
        functions.logger.error("[duetHqRead] failed", { action, jobNo, error: e && e.message });
        res.status(502).json({ ok: false, error: `Couldn't read HQ: ${(e && e.message) || "unknown"}.` });
      }
    }) : null;

  return { hqRead, duetHqRead };
};
