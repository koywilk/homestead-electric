// hqRead.js — read HQ's job costs, POs, invoices and crew schedule next to Simpro's (SW v820, Koy 2026-12-28).
//
// Josh, 2026-12-28 (email): "Your HQ key can now read job costs, POs and invoices ... GET job-costs, GET
// purchase-orders and GET invoices. The crew schedule was already open to it with GET schedule. All of it is
// read-only." "Please keep two things on SimPro for now. HQ doesn't send actual labor cost or margin. Some of the
// invoiced percentages are still estimates, so don't start finish plans from HQ's numbers yet." 2026-12-23:
// "Until we switch, SimPro is the source of truth." Koy, 2026-12-28: "let's get everything built that we need to".
//
// So this is a side-by-side check only: nothing in the app switches to HQ. Labor cost and margin are never read
// from HQ (shown as "Not sent by HQ", never 0) and every HQ invoiced percentage is marked as an estimate.
// Josh's mail gives no field names, filters or paging for these lists, so every reader below takes several
// likely names, never invents a value it didn't find, and reports the field names it saw (keysOf) so the first
// real read can confirm them. Pure logic; functions/hqReadApi.js does the calls; tests scripts/hq-read-test.js.
"use strict";

const LISTS = { costs: "job-costs", pos: "purchase-orders", invoices: "invoices", schedule: "schedule" };
const NOT_SENT = "Not sent by HQ";

const str = (v) => (v == null ? "" : String(v).trim());
const norm = (s) => str(s).toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
// A number HQ really sent, or null. Never 0 for "missing".
function num(v) {
  if (v == null || v === "") return null;
  if (typeof v === "object") return num(v.amount != null ? v.amount : v.value != null ? v.value : v.ex_tax != null ? v.ex_tax : null);
  const n = Number(String(v).replace(/[$,%\s]/g, ""));
  return Number.isFinite(n) ? n : null;
}
// First of several possible field names that is present.
function pick(o, names) {
  for (const k of names) {
    const parts = k.split(".");
    let v = o;
    for (const p of parts) v = v != null && typeof v === "object" ? v[p] : undefined;
    if (v !== undefined && v !== null && v !== "") return v;
  }
  return undefined;
}
// HQ's lists may come bare or wrapped; read either. → { rows, wrapper, next }
function listOf(raw, keys) {
  if (Array.isArray(raw)) return { rows: raw, wrapper: "", next: null };
  for (const k of keys) if (raw && Array.isArray(raw[k])) return { rows: raw[k], wrapper: k, next: pick(raw, ["next", "next_cursor", "nextCursor", "next_page", "pagination.next", "meta.next"]) || null };
  return { rows: [], wrapper: "", next: null };
}
// Field names seen across rows (two levels), for "what the first real read must confirm". Names only, no values.
function keysOf(rows) {
  const seen = new Set();
  (rows || []).slice(0, 50).forEach(r => {
    if (!r || typeof r !== "object") return;
    Object.keys(r).forEach(k => {
      seen.add(k);
      const v = r[k];
      if (v && typeof v === "object" && !Array.isArray(v)) Object.keys(v).forEach(k2 => seen.add(`${k}.${k2}`));
      if (Array.isArray(v) && v[0] && typeof v[0] === "object") Object.keys(v[0]).forEach(k2 => seen.add(`${k}[].${k2}`));
    });
  });
  return [...seen].sort().slice(0, 120);
}
const jobNoOf = (o) => { const v = str(pick(o, ["job_number", "jobNumber", "job_no", "jobNo", "job.number", "job.job_number", "simpro_job_number", "job_id"])); return /^\d{1,8}$/.test(v) ? v : ""; };
// Money and hours fields we never take from HQ, whatever it sends (Josh: HQ doesn't send them; Simpro stays the truth).
const NEVER = /labou?r_?cost|margin|profit|labou?r_?(spent|actual)/i;

// ── job-costs ──────────────────────────────────────────────────────────────
function ccOf(c) {
  if (!c || typeof c !== "object") return null;
  const id = str(pick(c, ["id", "cost_center_id", "job_cost_center_id"]));
  const simproId = str(pick(c, ["simpro_id", "simpro_cost_center_id", "simproId", "external_id"]));
  const name = str(pick(c, ["name", "cost_center_name", "title", "cost_center.name"]));
  const pct = num(pick(c, ["invoiced_percent", "invoiced_pct", "percent_invoiced", "invoiced_percentage", "invoiced.percent", "claimed_percent"]));
  return {
    id, simproId, name, section: str(pick(c, ["section", "section_name", "section.name"])),
    hrsEst: num(pick(c, ["estimated_hours", "bid_hours", "hours_estimated", "budget_hours", "hours.estimated", "hours.bid"])),
    hrsUsed: num(pick(c, ["actual_hours", "hours_used", "hours_actual", "used_hours", "hours.actual", "hours.used"])),
    matEst: num(pick(c, ["estimated_material", "material_estimate", "bid_material", "material_budget", "material.estimated", "material.bid"])),
    matAct: num(pick(c, ["actual_material", "material_actual", "material_cost", "material.actual"])),
    sell: num(pick(c, ["sell", "sell_price", "price", "contract_value", "total", "amount"])),
    invoicedPct: pct,
    // Josh: "Some of the invoiced percentages are still estimates" — every HQ percent is treated as one.
    invoicedEstimate: true,
    invoicedFinal: pick(c, ["invoiced_is_estimate", "invoiced_estimated", "is_estimate"]) === false,
    laborCost: NOT_SENT, margin: NOT_SENT,
  };
}
function jobCostsOf(raw) {
  const { rows, wrapper, next } = listOf(raw, ["job_costs", "jobCosts", "jobs", "data", "items", "results"]);
  const byJob = new Map();
  rows.forEach(r => {
    if (!r || typeof r !== "object") return;
    const no = jobNoOf(r);
    if (!no) return;
    const ccList = pick(r, ["cost_centers", "costCenters", "cost_centres", "lines"]);
    const g = byJob.get(no) || { jobNo: no, name: str(pick(r, ["job_name", "name", "job.name"])), ccs: [] };
    if (Array.isArray(ccList)) ccList.forEach(c => { const x = ccOf(c); if (x) g.ccs.push(x); });
    else { const x = ccOf(r); if (x && (x.id || x.name)) g.ccs.push(x); }   // one row per cost center
    byJob.set(no, g);
  });
  return { byJob, count: rows.length, wrapper, next, keys: keysOf(rows), dropped: keysOf(rows).filter(k => NEVER.test(k)) };
}

// ── purchase-orders ────────────────────────────────────────────────────────
function posOf(raw) {
  const { rows, wrapper, next } = listOf(raw, ["purchase_orders", "purchaseOrders", "pos", "data", "items", "results"]);
  const list = rows.map(r => r && typeof r === "object" ? {
    id: str(pick(r, ["id"])), number: str(pick(r, ["number", "po_number", "reference", "simpro_po_id", "simpro_id"])),
    jobNo: jobNoOf(r), vendor: str(pick(r, ["vendor", "vendor_name", "supplier", "supplier_name", "vendor.name", "supplier.name"])),
    status: str(pick(r, ["status", "stage", "state"])), date: str(pick(r, ["date_issued", "issued_at", "date", "created_at"])).slice(0, 10),
    total: num(pick(r, ["total", "total_ex_tax", "amount", "subtotal"])), costCenterId: str(pick(r, ["cost_center_id", "job_cost_center_id"])),
    costCenterName: str(pick(r, ["cost_center_name", "cost_center.name"])),
  } : null).filter(Boolean);
  return { list, count: rows.length, wrapper, next, keys: keysOf(rows) };
}

// ── invoices ───────────────────────────────────────────────────────────────
function invoicesOf(raw) {
  const { rows, wrapper, next } = listOf(raw, ["invoices", "data", "items", "results"]);
  const list = rows.map(r => r && typeof r === "object" ? {
    id: str(pick(r, ["id"])), number: str(pick(r, ["number", "invoice_number", "reference", "simpro_invoice_id"])),
    jobNo: jobNoOf(r), status: str(pick(r, ["status", "state", "stage"])), date: str(pick(r, ["date", "date_issued", "issued_at", "created_at"])).slice(0, 10),
    total: num(pick(r, ["total", "total_ex_tax", "amount", "subtotal"])),
    percent: num(pick(r, ["percent", "invoiced_percent", "percent_invoiced", "claimed_percent"])), percentEstimate: true,
  } : null).filter(Boolean);
  return { list, count: rows.length, wrapper, next, keys: keysOf(rows) };
}

// ── schedule ───────────────────────────────────────────────────────────────
function scheduleOf(raw) {
  const { rows, wrapper, next } = listOf(raw, ["schedule", "schedules", "blocks", "entries", "data", "items", "results"]);
  const list = rows.map(r => r && typeof r === "object" ? {
    date: str(pick(r, ["date", "work_date", "day", "starts_on"])).slice(0, 10),
    staffId: str(pick(r, ["staff_id", "staff.id", "employee_id"])), staffName: str(pick(r, ["staff_name", "staff.name", "employee_name", "name"])),
    jobNo: jobNoOf(r), costCenterId: str(pick(r, ["cost_center_id", "job_cost_center_id"])),
    start: hhmmOf(pick(r, ["starts_at", "start_time", "start"])), end: hhmmOf(pick(r, ["ends_at", "end_time", "end"])),
  } : null).filter(Boolean);
  return { list, count: rows.length, wrapper, next, keys: keysOf(rows) };
}
// "07:00:00" or "2026-12-30T07:00:00-07:00" or "07:00" → "07:00"
function hhmmOf(v) { const m = /(\d{1,2}):(\d{2})/.exec(str(v)); return m ? `${m[1].padStart(2, "0")}:${m[2]}` : ""; }

// ── Simpro side (what the app already reads) ───────────────────────────────
// phaseCostsState/<no>.ccs rows (nightly Job Costs pull) + live cost centers (id, name, claimed %).
function simproCcs(stateCcs, liveCcs) {
  const out = [];
  const live = (liveCcs || []).map(c => ({ ...c, key: norm(c.name) }));
  (stateCcs || []).forEach(c => {
    const l = live.find(x => x.key === norm(c.cc) && (!c.s || !x.sectionName || norm(x.sectionName) === norm(c.s))) || live.find(x => x.key === norm(c.cc));
    out.push({ simproId: l ? String(l.id) : "", name: c.cc, section: c.s || (l && l.sectionName) || "", hrsEst: c.hrsEst, hrsUsed: c.hrsUsed, matEst: c.matEst, matAct: c.matAct,
      labEst: c.labEst, labAct: c.labAct, sell: c.sell, invoicedPct: l ? l.claimedPct : null });
    if (l) l.used = true;
  });
  live.filter(l => !l.used).forEach(l => out.push({ simproId: String(l.id), name: l.name, section: l.sectionName || "", hrsEst: null, hrsUsed: null, matEst: null, matAct: null, labEst: null, labAct: null, sell: null, invoicedPct: l.claimedPct }));
  return out;
}

// One job's cost centers side by side: matched by Simpro id first, then name. → rows for the office page.
function compareCosts(simpro, hq) {
  const rows = [];
  const left = (hq || []).slice();
  (simpro || []).forEach(s => {
    let i = s.simproId ? left.findIndex(h => h.simproId === s.simproId || h.id === s.simproId) : -1;
    if (i < 0) i = left.findIndex(h => norm(h.name) === norm(s.name) && (!h.section || !s.section || norm(h.section) === norm(s.section)));
    if (i < 0) i = left.findIndex(h => norm(h.name) === norm(s.name));
    const h = i >= 0 ? left.splice(i, 1)[0] : null;
    rows.push({ name: s.name, section: s.section, simpro: s, hq: h, match: h ? "both" : "simpro-only", diffs: h ? diffsOf(s, h) : [] });
  });
  left.forEach(h => rows.push({ name: h.name, section: h.section, simpro: null, hq: h, match: "hq-only", diffs: [] }));
  return rows;
}
const FIELDS = [["hrsEst", "Bid hours", 0.05], ["hrsUsed", "Hours used", 0.05], ["matEst", "Bid material", 0.5], ["matAct", "Material spent", 0.5], ["sell", "Sell", 0.5]];
function diffsOf(s, h) {
  const out = [];
  FIELDS.forEach(([k, label, tol]) => { if (h[k] != null && s[k] != null && Math.abs(Number(h[k]) - Number(s[k])) > tol) out.push(label); });
  if (h.invoicedPct != null && s.invoicedPct != null && Math.abs(h.invoicedPct - s.invoicedPct) > 0.5) out.push("Invoiced %");
  return out;
}
// POs matched by number (Simpro PO id), else listed alone.
function comparePos(simproPos, hqPos) {
  const left = (hqPos || []).slice();
  const rows = (simproPos || []).map(s => {
    const i = left.findIndex(h => h.number && String(h.number).replace(/\D/g, "") === String(s.id));
    const h = i >= 0 ? left.splice(i, 1)[0] : null;
    return { number: String(s.id), simpro: s, hq: h, match: h ? "both" : "simpro-only" };
  });
  return rows.concat(left.map(h => ({ number: h.number || h.id, simpro: null, hq: h, match: "hq-only" })));
}
// Schedule rows for one job, matched by day + person name.
function compareSchedule(simproRows, hqRows) {
  const key = (r) => `${r.date}|${norm(r.staffName)}`;
  const left = (hqRows || []).slice();
  const rows = (simproRows || []).map(s => {
    const i = left.findIndex(h => key(h) === key(s));
    const h = i >= 0 ? left.splice(i, 1)[0] : null;
    return { date: s.date, staffName: s.staffName, simpro: s, hq: h, match: h ? "both" : "simpro-only", diff: h ? (h.start !== s.start || h.end !== s.end) : false };
  });
  return rows.concat(left.map(h => ({ date: h.date, staffName: h.staffName, simpro: null, hq: h, match: "hq-only", diff: false })))
    .sort((a, b) => (a.date + a.staffName).localeCompare(b.date + b.staffName));
}
// Simpro /schedules/ rows → the same shape, for one job.
function simproScheduleFor(rows, jobNo) {
  const out = [];
  (rows || []).forEach(e => {
    if (!e || String(e.Type || "").toLowerCase() !== "job") return;
    const ref = String(e.Reference || "");
    const pid = e.Project && e.Project.ProjectID != null ? String(e.Project.ProjectID) : ref.split("-")[0];
    if (pid !== String(jobNo)) return;
    (e.Blocks || []).forEach(b => { if (b && b.StartTime && b.EndTime) out.push({ date: String(e.Date || "").slice(0, 10), staffName: str(e.Staff && e.Staff.Name), staffId: str(e.Staff && e.Staff.ID), jobNo: String(jobNo), costCenterId: ref.split("-")[1] || "", start: hhmmOf(b.StartTime), end: hhmmOf(b.EndTime) }); });
  });
  return out;
}

// Who may see any of this: Koy or admin access. Managers (foremen) never: it carries cost numbers.
const canSeeCosts = (user, accessOf) => !!user && user.active !== false && (user.id === "koy" || accessOf(user) === "admin");

module.exports = { LISTS, NOT_SENT, num, pick, listOf, keysOf, jobNoOf, NEVER, ccOf, jobCostsOf, posOf, invoicesOf, scheduleOf, hhmmOf,
  simproCcs, compareCosts, diffsOf, comparePos, compareSchedule, simproScheduleFor, canSeeCosts };
