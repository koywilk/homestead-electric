// hqSync.js — clock in / out hours into Josh's HQ (SW v819, Koy 2026-12-16).
//
// Josh (email "Connecting your timeclock to HQ", 2026-12-15): POST time-entries to
// https://homestead-platform.vercel.app/api/sync/v1/ with "Authorization: Bearer <key>"; external_id is our
// own id (resending it updates), always send the cost center id, multiplier 1 (HQ does overtime over 40),
// 24-hour Mountain time, a shift past midnight goes as two entries, remove with {external_id, deleted:true},
// and once the office sends a day on to Simpro HQ refuses changes. "Can we start with one person for one
// day?" Koy 2026-12-16: "Yes, use Keegan".
//
// Pure logic, no Firestore or network, so scripts/hq-sync-test.js runs it in node. functions/hqSyncApi.js
// does the calls. The key is the HQ_SYNC_KEY secret on the server, never in the app.
"use strict";
const CT = require("./clockTest.js");

const HQ_BASE = "https://homestead-platform.vercel.app/api/sync/v1/";
const MODES = ["off", "test", "on"];   // off: nothing goes; test: the office sends one person-day by hand; on: sends on its own
// v826: the only people whose hours may go to HQ, fixed in code (Koy 2026-12-30: "Keegan will be the only one
// using it because nobody else knows about it yet"; Josh wants nobody else on yet). The tester list and the HQ
// match are office settings; this list isn't, so adding someone takes a code change and a deploy.
const HQ_SENDERS = ["u_1773780761778"];   // Keegan Wilkinson
const canSend = (uid) => HQ_SENDERS.includes(String(uid || ""));
// v826: On sends by itself for ONE day only, Jan 5, 2027 (Denver), the test day (Josh: one person, one day, checked
// before anyone else is turned on). A fix or delete on that day later still goes; no other day goes on its own.
// The office can still Preview + Send a day by hand.
const AUTO_DAY = "2027-01-05";
const autoDayOk = (day) => day === AUTO_DAY;
const BATCH = 500;                       // Josh: up to 500 entries a call
// Every note starts "TEST: " (Test and On) so HQ's office can tell a test day. v826 (Koy 2026-12-30: Josh wants the
// tester "to not clock in on Simpro ... just to test it through HQ"), so the note says nothing about Simpro.
const TEST_NOTE = "TEST: ";
const HELD_ACTIVITY = "Shop, Store run, Training and Meeting have no job number, so they wait until Josh says where they go.";

const modeOf = (cfg) => { const m = cfg && cfg.hq && cfg.hq.mode; return MODES.includes(m) ? m : "off"; };
const staffMapOf = (cfg) => (cfg && cfg.hq && cfg.hq.staff && typeof cfg.hq.staff === "object" ? cfg.hq.staff : {});
const norm = (s) => String(s == null ? "" : s).toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
const str = (v) => (v == null ? "" : String(v).trim());
// HQ's lists may come bare or wrapped ({ staff: [...] }, { data: [...] }); read either.
function listOf(raw, keys) {
  if (Array.isArray(raw)) return raw;
  for (const k of keys) if (raw && Array.isArray(raw[k])) return raw[k];
  return [];
}

// GET staff → [{ id, name, email }]
function staffList(raw) {
  return listOf(raw, ["staff", "data", "items", "results"]).map(s => {
    if (!s || typeof s !== "object") return null;
    const id = str(s.staff_id || s.id || s.staffId);
    // v823: HQ's real staff rows (Dec 29 read) are id, given_name, family_name, position, role, crew_lead_id; no
    // name or email. Without given_name / family_name every HQ person read blank and no one could match.
    const name = str(s.name || s.full_name || s.display_name || [s.given_name || s.first_name, s.family_name || s.last_name].filter(Boolean).join(" "));
    return id ? { id, name, email: str(s.email).toLowerCase() } : null;
  }).filter(Boolean);
}
// One Team member → HQ person. Email first, then the exact name, then a unique first-and-last match.
function matchStaff(person, staff) {
  const email = str(person && person.email).toLowerCase();
  if (email) { const m = staff.filter(s => s.email && s.email === email); if (m.length === 1) return { ...m[0], how: "email" }; }
  const n = norm(person && person.name);
  if (!n) return null;
  const exact = staff.filter(s => norm(s.name) === n);
  if (exact.length === 1) return { ...exact[0], how: "name" };
  const w = n.split(" "), first = w[0], last = w[w.length - 1];
  const loose = staff.filter(s => { const v = norm(s.name).split(" "); return v[0] === first && v[v.length - 1] === last; });
  return loose.length === 1 ? { ...loose[0], how: "name" } : null;
}

// GET jobs → Map("1484" → { name, ccs: [{ id, name, ids: Set<string> }] }). `ids` holds every id-like value on
// the cost center (HQ's own id and any Simpro id it carries), so a Simpro cost center id matches either way.
function jobsMap(raw) {
  const out = new Map();
  listOf(raw, ["jobs", "data", "items", "results"]).forEach(j => {
    if (!j || typeof j !== "object") return;
    const no = str(j.job_number || j.number || j.jobNo || j.simpro_job_number || j.job_no);
    if (!/^\d{1,8}$/.test(no)) return;
    const ccs = listOf(j.cost_centers || j.costCenters || j.cost_centres || [], ["cost_centers", "data"]).map(c => {
      if (!c || typeof c !== "object") return null;
      const id = str(c.id || c.cost_center_id || c.job_cost_center_id);
      if (!id) return null;
      const ids = new Set([id, str(c.simpro_id), str(c.simpro_cost_center_id), str(c.simproId), str(c.cost_center_id), str(c.job_cost_center_id)].filter(Boolean));
      return { id, name: str(c.name || c.cost_center_name || c.title), ids };
    }).filter(Boolean);
    out.set(no, { name: str(j.name || j.job_name), ccs });
  });
  return out;
}
// The block's cost center on that HQ job: by the Simpro id it was picked with, else by name (one match only).
function matchCc(job, block) {
  const want = Number(block.ccId) || 0;
  if (want) { const m = job.ccs.filter(c => c.ids.has(String(want))); if (m.length === 1) return { cc: m[0], how: "id" }; }
  const n = norm(block.ccName);
  if (n) {
    const m = job.ccs.filter(c => norm(c.name) === n);
    if (m.length === 1) return { cc: m[0], how: "name" };
    if (m.length > 1) return { why: `#${block.jobNo} has more than one "${block.ccName}" in HQ. Pick the right one in Simpro and fix the cost center here.` };
  }
  return { why: `"${block.ccName || "No cost center"}" isn't on #${block.jobNo} in HQ.` };
}

const MIN = 60000;
const roundMin = (t) => Math.round(t / MIN) * MIN;
// A stopped block → its worked pieces in Denver time: lunch taken out, split at midnight.
// [{ n, day, starts_at, ends_at, minutes }]
function piecesOf(block) {
  if (!block || !block.end) return [];
  const out = [];
  CT.workedSpans(block, Date.parse(block.end)).forEach(([a0, z0]) => {
    let a = roundMin(a0); const z = roundMin(z0);
    while (z - a >= MIN) {
      const day = CT.denverDay(new Date(a));
      const midnight = Date.parse(CT.denverIso(CT.addDays(day, 1), "00:00"));
      const end = Math.min(z, midnight);
      const starts = CT.denverHHMM(new Date(a).toISOString());
      // A piece cut at midnight ends 23:59 (HQ's times are one day's clock; the next piece starts 00:00).
      const ends = end === midnight ? "23:59" : CT.denverHHMM(new Date(end).toISOString());
      if (end - a >= MIN) out.push({ n: out.length + 1, day, starts_at: starts, ends_at: ends, minutes: Math.round((end - a) / MIN) });
      a = end;
    }
  });
  return out;
}

const extId = (uid, day, blockId, n) => `cc-${uid}-${day}-${blockId}-${n}`;
const blockLabel = (b) => (b.kind === "activity" ? b.activity : `#${b.jobNo}${b.jobName ? ` ${b.jobName}` : ""} · ${b.ccName || "no cost center"}`);

// One person-day → what goes to HQ.
// ctx: { uid, staffId, jobs: jobsMap(...), prevSent: [external_id], notePrefix?, removeAll? }
// → { entries, deletes, held: [{ blockId, label, why }], lines: [{ id, label, day, starts_at, ends_at }] }
function planDay(doc, ctx) {
  const uid = ctx.uid, day = (doc && doc.day) || "";
  const entries = [], held = [], lines = [];
  (ctx.removeAll ? [] : (doc && doc.blocks || [])).forEach(b => {
    if (!b || !b.id || !b.end) return;                       // a running job goes once it's stopped
    const label = blockLabel(b);
    if (b.kind === "activity") { held.push({ blockId: b.id, label, why: HELD_ACTIVITY }); return; }
    if (!ctx.staffId) { held.push({ blockId: b.id, label, why: "This person isn't matched to anyone in HQ yet." }); return; }
    if (!(Number(b.ccId) || 0) && !str(b.ccName)) { held.push({ blockId: b.id, label, why: "No cost center. Fix it here and it goes." }); return; }
    const job = ctx.jobs.get(String(b.jobNo));
    if (!job) { held.push({ blockId: b.id, label, why: `#${b.jobNo} isn't an open job in HQ.` }); return; }
    const m = matchCc(job, b);
    if (!m.cc) { held.push({ blockId: b.id, label, why: m.why }); return; }
    piecesOf(b).forEach(p => {
      const id = extId(uid, day, b.id, p.n);
      entries.push({ external_id: id, job_number: Number(b.jobNo), job_cost_center_id: m.cc.id, staff_id: String(ctx.staffId),
        work_date: p.day, starts_at: p.starts_at, ends_at: p.ends_at, multiplier: 1, notes: ((ctx.notePrefix || "") + (str(b.note) || str(b.ccName))).slice(0, 300) });
      lines.push({ id, label, day: p.day, starts_at: p.starts_at, ends_at: p.ends_at, minutes: p.minutes });
    });
  });
  const now = new Set(entries.map(e => e.external_id));
  const deletes = (ctx.prevSent || []).filter(id => typeof id === "string" && !now.has(id)).map(id => ({ external_id: id, deleted: true }));
  return { entries, deletes, held, lines };
}

// A short fingerprint of what a plan would send, so an unchanged day isn't sent twice.
function hashOf(plan) {
  const s = JSON.stringify([plan.entries, plan.deletes.map(d => d.external_id)]);
  let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}
// The blocks a day holds, for "did anything change" (the hq field itself is left out).
function blocksKey(doc) {
  return JSON.stringify((doc && doc.blocks || []).map(b => [b.id, b.kind, b.jobNo, b.ccId, b.ccName, b.activity, b.start, b.end, b.pauses, b.note]));
}

const LOCK_RE = /simpro|locked|already sent|can.?t be changed|cannot be changed/i;
// POST answer → Map(external_id → { ok, error, locked }). Josh: "The answer gives a result for each entry".
function readResults(resp, sentIds, httpOk) {
  const out = new Map();
  const list = listOf(resp, ["results", "entries", "data"]);
  list.forEach(r => {
    if (!r || typeof r !== "object") return;
    const id = str(r.external_id || r.id);
    if (!id) return;
    const err = str(r.error || r.message || r.reason || (Array.isArray(r.errors) ? r.errors.join("; ") : ""));
    const okFlag = r.ok === true || r.success === true || ["ok", "created", "updated", "deleted", "unchanged"].includes(str(r.status).toLowerCase());
    const bad = r.ok === false || r.success === false || ["error", "failed", "rejected", "locked"].includes(str(r.status).toLowerCase());
    const ok = !bad && (okFlag || (!err && httpOk));
    out.set(id, { ok, error: ok ? "" : (err || "HQ didn't take it."), locked: !ok && (str(r.status).toLowerCase() === "locked" || LOCK_RE.test(err)) });
  });
  sentIds.forEach(id => { if (!out.has(id)) out.set(id, httpOk && !list.length ? { ok: true, error: "", locked: false } : { ok: false, error: "HQ gave no answer for this one.", locked: false }); });
  return out;
}

// The day's hq record after a send. `sent` = ids HQ holds now (added ok, or locked there; deletes that failed stay).
function hqAfter(prev, plan, results, nowIso, by) {
  const prevSent = (prev && Array.isArray(prev.sent)) ? prev.sent : [];
  const sent = new Set(prevSent);
  plan.deletes.forEach(d => { const r = results.get(d.external_id); if (r && (r.ok || /not found|no such/i.test(r.error))) sent.delete(d.external_id); });
  plan.entries.forEach(e => { const r = results.get(e.external_id); if (r && (r.ok || r.locked)) sent.add(e.external_id); });
  const rows = plan.lines.map(l => { const r = results.get(l.id) || { ok: false, error: "Not sent." }; return { ...l, ok: !!r.ok, error: r.error || "", locked: !!r.locked }; })
    .concat(plan.deletes.map(d => { const r = results.get(d.external_id) || { ok: false, error: "Not sent." }; return { id: d.external_id, label: "Removed", deleted: true, ok: !!r.ok, error: r.error || "", locked: !!r.locked }; }));
  return { at: nowIso, by: by || "", sent: [...sent], rows, held: plan.held, hash: hashOf(plan),
    failed: rows.filter(r => !r.ok && !r.locked).length, locked: rows.filter(r => r.locked).length, heldCount: plan.held.length };
}

// One word for the office grid. "" = nothing sent yet.
function markOf(hq) {
  if (!hq) return "";
  if (hq.failed) return "Failed";
  if (hq.locked) return "Locked";
  if (hq.heldCount) return "Held";
  return "Sent";
}

module.exports = { HQ_SENDERS, canSend, AUTO_DAY, autoDayOk, HQ_BASE, MODES, BATCH, HELD_ACTIVITY, TEST_NOTE, modeOf, staffMapOf, staffList, matchStaff, jobsMap, matchCc, piecesOf, extId,
  planDay, hashOf, blocksKey, readResults, hqAfter, markOf };
