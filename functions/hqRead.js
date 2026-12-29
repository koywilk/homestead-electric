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
  const nextOf = () => pick(raw, ["next", "next_cursor", "nextCursor", "next_page", "pagination.next", "meta.next"]) || null;
  for (const k of keys) if (raw && Array.isArray(raw[k])) return { rows: raw[k], wrapper: k, next: nextOf() };
  // v822: one row sent bare under the wrapper ({ at, data: { ... } }) is a list of one, not nothing.
  for (const k of keys) if (raw && raw[k] && typeof raw[k] === "object" && !Array.isArray(raw[k]) && Object.keys(raw[k]).length) return { rows: [raw[k]], wrapper: k, next: nextOf(), single: true };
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
// v821: a row may name its job by number, or only by HQ's own job id. ids = Map(HQ job id → job number), built from
// the job-costs rows (which carry both job_id and job_number), so a row with only a job id still finds its job.
const JOB_ID_KEYS = ["job_id", "jobId", "job.id", "job_uuid"];
const jobIdOf = (o) => str(pick(o, JOB_ID_KEYS));
const jobNoOf = (o, ids) => {
  const v = str(pick(o, ["job_number", "jobNumber", "job_no", "jobNo", "job.number", "job.job_number", "job.job_no", "simpro_job_number", "job_id"]));
  if (/^\d{1,8}$/.test(v)) return v;
  const id = jobIdOf(o);
  return id && ids && ids.get(id) ? ids.get(id) : "";
};
// Money and hours fields we never take from HQ, whatever it sends (Josh: HQ doesn't send them; Simpro stays the truth).
// v821: HQ's job-costs rows carry estimate.margin, estimate.cost and estimate.labor; none of them is taken (cost and
// margin stay Simpro's, on the Job Costs page).
const NEVER = /labou?r_?cost|margin|profit|labou?r_?(spent|actual)|^estimate\.(cost|labou?r)$/i;
// HQ's own words when it refuses a call (a 400 says what it wants), trimmed, never more than one short line.
function errText(data) {
  const v = data && typeof data === "object" ? pick(data, ["error.message", "message", "error", "detail", "errors.0.message", "errors.0"]) : data;
  const s = (typeof v === "string" ? v : v != null ? JSON.stringify(v) : "").replace(/[\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim();
  return s.length > 160 ? s.slice(0, 157) + "…" : s;
}
// Top-level names of HQ's answer object (wrapper, paging keys), names only.
const topKeysOf = (raw) => raw && typeof raw === "object" && !Array.isArray(raw) ? Object.keys(raw).sort().slice(0, 30) : [];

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
// v821, first real read (Dec 29): HQ's job-costs sends ONE ROW PER JOB, no cost centers: actual.hours,
// actual.materials, estimate.hours, estimate.materials, sell, invoiced, invoiced_pct, hours_used_pct, hours_over,
// materials_over, job_id, job_number, name, site, stage, foreman (plus estimate.cost / estimate.labor /
// estimate.margin, never taken). So HQ is compared as job totals against Simpro's job totals.
function jobTotalOf(r) {
  if (!r || typeof r !== "object") return null;
  return {
    hrsEst: num(pick(r, ["estimate.hours", "estimated_hours", "bid_hours", "hours.estimated"])),
    hrsUsed: num(pick(r, ["actual.hours", "actual_hours", "hours_used", "hours.actual"])),
    matEst: num(pick(r, ["estimate.materials", "estimate.material", "estimated_material", "material_estimate"])),
    matAct: num(pick(r, ["actual.materials", "actual.material", "actual_material", "material_actual"])),
    sell: num(pick(r, ["sell", "sell_price", "contract_value"])),
    invoicedPct: num(pick(r, ["invoiced_pct", "invoiced_percent", "percent_invoiced"])),
    invoicedEstimate: true,   // Josh: "Some of the invoiced percentages are still estimates"
    stage: str(pick(r, ["stage", "status"])),
    laborCost: NOT_SENT, margin: NOT_SENT,
  };
}
function jobCostsOf(raw) {
  const { rows, wrapper, next } = listOf(raw, ["job_costs", "jobCosts", "jobs", "data", "items", "results"]);
  const byJob = new Map(), ids = new Map(), stages = {};
  rows.forEach(r => {
    if (!r || typeof r !== "object") return;
    const no = jobNoOf(r);
    if (!no) return;
    const id = jobIdOf(r);
    if (id && id !== no) ids.set(id, no);
    const ccList = pick(r, ["cost_centers", "costCenters", "cost_centres", "lines"]);
    const g = byJob.get(no) || { jobNo: no, jobId: id, name: str(pick(r, ["job_name", "name", "job.name"])), ccs: [], total: null };
    if (Array.isArray(ccList)) ccList.forEach(c => { const x = ccOf(c); if (x) g.ccs.push(x); });
    else if (pick(r, ["cost_center_id", "job_cost_center_id", "cost_center_name"]) !== undefined) { const x = ccOf(r); if (x) g.ccs.push(x); }   // one row per cost center
    if (!g.total) g.total = jobTotalOf(r);
    const st = str(pick(r, ["stage", "status"])) || "(none)";
    stages[st] = (stages[st] || 0) + 1;
    byJob.set(no, g);
  });
  return { byJob, ids, stages, count: rows.length, wrapper, next, keys: keysOf(rows), dropped: keysOf(rows).filter(k => NEVER.test(k)) };
}

// ── purchase-orders ────────────────────────────────────────────────────────
function posOf(raw, ids) {
  const { rows, wrapper, next } = listOf(raw, ["purchase_orders", "purchaseOrders", "pos", "data", "items", "results"]);
  const list = rows.map(r => r && typeof r === "object" ? {
    id: str(pick(r, ["id"])), number: str(pick(r, ["number", "po_number", "reference", "simpro_po_id", "simpro_id"])),
    jobNo: jobNoOf(r, ids), jobId: jobIdOf(r), vendor: str(pick(r, ["vendor", "vendor_name", "supplier", "supplier_name", "vendor.name", "supplier.name"])),
    status: str(pick(r, ["status", "stage", "state"])), date: str(pick(r, ["date_issued", "issued_at", "date", "created_at"])).slice(0, 10),
    // v822: before tax first, to match Simpro's Totals.ExTax (the 1107 read showed HQ's subtotal).
    total: num(pick(r, ["subtotal", "sub_total", "total_ex_tax", "total", "amount"])), costCenterId: str(pick(r, ["cost_center_id", "job_cost_center_id", "job_cost_centre_id"])),
    costCenterName: str(pick(r, ["cost_center_name", "cost_center.name"])),
  } : null).filter(Boolean);
  return { list, count: rows.length, wrapper, next, keys: keysOf(rows) };
}

// ── invoices ───────────────────────────────────────────────────────────────
// v823 (1107, Dec 29): HQ answers invoices as ONE object, { at, data: { hq, simpro: [...] } }: simpro[] is HQ's copy of
// Simpro's invoices (balance, date_issued, due_date, gone_from_simpro, job_numbers, paid, simpro_id, status, total_ex,
// total_inc, type) and hq its own (shape not seen yet: a list, or an object holding one). Both are read as rows, each
// marked with where it came from; an invoice can name several jobs (job_numbers).
function invoiceRows(raw) {
  const body = raw && typeof raw === "object" && !Array.isArray(raw) && raw.data && typeof raw.data === "object" && !Array.isArray(raw.data) ? raw.data : raw;
  if (body && typeof body === "object" && !Array.isArray(body) && (Array.isArray(body.simpro) || body.hq !== undefined)) {
    const hqPart = Array.isArray(body.hq) ? body.hq : body.hq && typeof body.hq === "object" ? listOf(body.hq, ["invoices", "data", "items", "results"]).rows : [];
    return { rows: [...(Array.isArray(body.simpro) ? body.simpro : []).map(r => ({ r, from: "simpro" })), ...hqPart.map(r => ({ r, from: "hq" }))],
      wrapper: raw && raw.data === body ? "data.{hq,simpro}" : "{hq,simpro}", next: null, split: { simpro: Array.isArray(body.simpro) ? body.simpro.length : 0, hq: hqPart.length } };
  }
  const l = listOf(raw, ["invoices", "data", "items", "results"]);
  return { rows: l.rows.map(r => ({ r, from: "" })), wrapper: l.wrapper, next: l.next, split: null };
}
function jobNosOf(r, ids) {
  const many = pick(r, ["job_numbers", "jobNumbers", "jobs"]);
  const out = Array.isArray(many) ? many.map(v => str(v && typeof v === "object" ? pick(v, ["job_number", "number", "id"]) : v)).filter(v => /^\d{1,8}$/.test(v)) : [];
  const one = jobNoOf(r, ids);
  return [...new Set(one ? [one, ...out] : out)];
}
function invoicesOf(raw, ids) {
  const { rows, wrapper, next, split } = invoiceRows(raw);
  const list = rows.map(({ r, from }) => {
    if (!r || typeof r !== "object") return null;
    const jobNos = jobNosOf(r, ids);
    return {
      id: str(pick(r, ["id", "simpro_id"])), number: str(pick(r, ["number", "invoice_number", "reference", "simpro_id", "simpro_invoice_id"])),
      jobNo: jobNos[0] || "", jobNos, jobId: jobIdOf(r), from, type: str(pick(r, ["type"])).slice(0, 30),
      status: str(pick(r, ["status", "state", "stage"])), date: str(pick(r, ["date_issued", "date", "issued_at", "created_at"])).slice(0, 10),
      due: str(pick(r, ["due_date"])).slice(0, 10),
      total: num(pick(r, ["total_ex", "total_ex_tax", "subtotal", "total", "amount"])), totalInc: num(pick(r, ["total_inc", "total_inc_tax"])),
      paid: num(pick(r, ["paid"])), balance: num(pick(r, ["balance"])), goneFromSimpro: pick(r, ["gone_from_simpro"]) === true,
      percent: num(pick(r, ["percent", "invoiced_percent", "percent_invoiced", "claimed_percent"])), percentEstimate: true,
    };
  }).filter(Boolean);
  return { list, count: rows.length, wrapper, next, split, keys: keysOf(rows.map(x => x.r)) };
}

// ── schedule ───────────────────────────────────────────────────────────────
function scheduleOf(raw, ids) {
  const { rows, wrapper, next } = listOf(raw, ["schedule", "schedules", "blocks", "entries", "data", "items", "results"]);
  const list = rows.map(r => r && typeof r === "object" ? {
    date: str(pick(r, ["date", "work_date", "day", "starts_on"])).slice(0, 10),
    // v821: Kweller (Dec 29) came back with no name on HQ's two shifts; the person may sit under an id only, named
    // through GET staff (staffNameOf in the API), or under one of these.
    staffId: str(pick(r, ["staff_id", "staff.id", "staffId", "employee_id", "employee.id", "user_id", "worker_id", "person_id"])),
    staffName: str(pick(r, ["staff_name", "staff.name", "staff.full_name", "staffName", "employee_name", "employee.name", "full_name", "worker_name", "person.name", "user.name"])),
    jobNo: jobNoOf(r, ids), jobId: jobIdOf(r), costCenterId: str(pick(r, ["job_cost_centre_id", "job_cost_center_id", "cost_center_id", "cost_centre_id"])),
    // v822: HQ's schedule rows carry activity / source; a row with no job is an activity (shop, PTO ...), not a job day.
    activity: str(pick(r, ["activity", "activity.name", "activity_name"])).slice(0, 60), source: str(pick(r, ["source"])).slice(0, 30),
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
const FIELDS = [["hrsEst", "Bid hours"], ["hrsUsed", "Hours used"], ["matEst", "Bid material"], ["matAct", "Material spent"], ["sell", "Sell"], ["invoicedPct", "Invoiced %"]];
function diffsOf(s, h) {
  return FIELDS.filter(([k]) => gap(k, s[k], h[k])).map(([, label]) => label);
}
// POs matched by number (Simpro PO id), else listed alone.
function comparePos(simproPos, hqPos) {
  const left = (hqPos || []).slice();
  const rows = (simproPos || []).map(s => {
    const i = left.findIndex(h => h.number && String(h.number).replace(/\D/g, "") === String(s.id));
    const h = i >= 0 ? left.splice(i, 1)[0] : null;
    // v822: amounts too. Simpro's is before tax (Totals.ExTax); HQ's total / subtotal is taken as the same. A missing
    // side is never a difference.
    const amountDiffers = !!h && gap("matAct", s.total, h.total);
    return { number: String(s.id), simpro: s, hq: h, match: h ? "both" : "simpro-only", amountDiffers };
  });
  return rows.concat(left.map(h => ({ number: h.number || h.id, simpro: null, hq: h, match: "hq-only" })));
}
// v821: job totals. Simpro's are the sums of its own cost centers (the Job Costs pull); its invoiced % is the
// sell-weighted claimed % of the cost centers that have a sell. Any part with nothing to add stays null, never 0.
function simproTotals(ccs) {
  const sum = (k) => { const v = (ccs || []).map(c => c[k]).filter(x => x != null && Number.isFinite(Number(x))); return v.length ? v.reduce((t, x) => t + Number(x), 0) : null; };
  const w = (ccs || []).filter(c => c.sell != null && Number(c.sell) > 0 && c.invoicedPct != null);
  const ws = w.reduce((t, c) => t + Number(c.sell), 0);
  return { hrsEst: sum("hrsEst"), hrsUsed: sum("hrsUsed"), matEst: sum("matEst"), matAct: sum("matAct"), sell: sum("sell"),
    invoicedPct: ws > 0 ? w.reduce((t, c) => t + Number(c.sell) * Number(c.invoicedPct), 0) / ws : null };
}
const TOTAL_ROWS = [["hrsEst", "Bid hours"], ["hrsUsed", "Hours used"], ["matEst", "Bid material"], ["matAct", "Material spent"], ["sell", "Sell"], ["invoicedPct", "Invoiced %"]];
// v823 (1107, Dec 29: "4 differ" where three were 0.1 hour or $1 apart): rounding-size gaps don't count. HQ rounds
// hours to a tenth and dollars to the dollar, so a gap counts only past a quarter hour, $1.50 or half a percent.
const TOL = { hrsEst: 0.25, hrsUsed: 0.25, matEst: 1.5, matAct: 1.5, sell: 1.5, invoicedPct: 0.5 };
const gap = (k, s, h) => s != null && h != null && Math.abs(Number(s) - Number(h)) > (TOL[k] != null ? TOL[k] : 1.5);
function compareTotals(simpro, hq) {
  return TOTAL_ROWS.map(([k, label]) => {
    const s = simpro ? simpro[k] : null, h = hq ? hq[k] : null;
    const differs = gap(k, s, h);
    return { key: k, label, simpro: s, hq: h, differs };
  });
}
// v821: what a list sent against what is kept for this job, so an empty table never hides rows HQ did send.
function rowsForJob(list, jobNo) {
  const all = list || [];
  const on = (x) => x.jobNo === jobNo || (Array.isArray(x.jobNos) && x.jobNos.includes(jobNo));
  return { kept: all.filter(on), sent: all.length, noJob: all.filter(x => !x.jobNo).length };
}
// Schedule rows for one job, matched by day + person name. v821: HQ may send a shift with no person we can read
// (Kweller, Dec 29: two Dec 28 shifts, no name). Such a shift pairs with an unmatched Simpro shift on the same day
// with the exact same start and end, and says so (match "time"); it never takes a guessed name.
function compareSchedule(simproRows, hqRows) {
  const key = (r) => `${r.date}|${norm(r.staffName)}`;
  const left = (hqRows || []).slice();
  const rows = (simproRows || []).map(s => {
    const i = left.findIndex(h => h.staffName && key(h) === key(s));
    const h = i >= 0 ? left.splice(i, 1)[0] : null;
    return { date: s.date, staffName: s.staffName, simpro: s, hq: h, match: h ? "both" : "simpro-only", diff: h ? (h.start !== s.start || h.end !== s.end) : false };
  });
  rows.forEach(r => {
    if (r.hq) return;
    const i = left.findIndex(h => !h.staffName && h.date === r.date && h.start && h.start === r.simpro.start && h.end === r.simpro.end);
    if (i >= 0) { r.hq = left.splice(i, 1)[0]; r.match = "time"; }
  });
  return rows.concat(left.map(h => ({ date: h.date, staffName: h.staffName, simpro: null, hq: h, match: "hq-only", diff: false })))
    .sort((a, b) => (a.date + a.staffName).localeCompare(b.date + b.staffName));
}
// v822: schedule rows with no job, counted by what they are (activity, else source), for the check.
function activitiesOf(list) {
  const out = {};
  (list || []).filter(x => !x.jobNo).forEach(x => { const k = x.activity || (x.source ? `(${x.source})` : "(not named)"); out[k] = (out[k] || 0) + 1; });
  return out;
}
// GET staff → Map(staff id → name), for naming HQ shifts that carry only an id.
function staffNames(raw) {
  const { rows } = listOf(raw, ["staff", "data", "items", "results"]);
  const m = new Map();
  // v822 (1107, Dec 29: shifts carry staff_id, and none got a name): every id-like field of a staff row points at its
  // name, so whichever one the schedule uses lands; the API reports how many shift ids it found here.
  rows.forEach(s => {
    if (!s || typeof s !== "object") return;
    const nm = str(pick(s, ["name", "full_name", "fullName", "display_name", "displayName", "preferred_name"])) ||
      [str(pick(s, ["given_name", "first_name", "firstName", "first"])), str(pick(s, ["family_name", "last_name", "lastName", "last"]))].filter(Boolean).join(" ");
    if (!nm) return;
    ["staff_id", "id", "staffId", "user_id", "employee_id", "simpro_id", "simpro_staff_id", "external_id"].forEach(k => { const v = str(pick(s, [k])); if (v && !m.has(v)) m.set(v, nm); });
  });
  return m;
}
// What GET staff sent, names only (for the check): rows, field names, wrapper.
function staffShape(raw) {
  const { rows, wrapper } = listOf(raw, ["staff", "data", "items", "results"]);
  return { rows: rows.length, wrapper, keys: keysOf(rows) };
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

module.exports = { LISTS, NOT_SENT, num, pick, listOf, keysOf, topKeysOf, errText, jobNoOf, jobIdOf, NEVER, ccOf, jobTotalOf, jobCostsOf, posOf, invoicesOf, scheduleOf, hhmmOf,
  simproCcs, simproTotals, compareTotals, rowsForJob, compareCosts, diffsOf, comparePos, compareSchedule, staffNames, staffShape, activitiesOf, simproScheduleFor, canSeeCosts };
