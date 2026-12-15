// upcomingModel.js — the dashboard's Upcoming view, its pure half (SW v722, Koy 2026-12-03).
//
// Koy on the call (relayed): "we need to be able to see the entire upcoming without having to scroll to
// the right" · "we need to be able to add jobs to the upcoming. That will sync over to the main app." ·
// biggest roughs / finishes not started with hours left and contract size beside them (sorted closest start first, Dec 4) · who's running
// each and whether that crew is booked elsewhere ("The book should just go strictly off of what's scheduled
// in Simpro") · contractor requests: "the gc asked and the not ready or ready need to go hand in hand ...
// also should be able to assign a date they requested us" · "everything needs to be dated" · quote status
// (verbal win / signed / out; converted to a job or lost drop to a fold) · signed jobs and quotes with a
// foreman show under that foreman on the jobs board · a date stays Estimated until it is confirmed ·
// "I really love how easy it is to look at right now".
//
// Sources: settings/upcoming_jobs.items (the Upcoming board), the app's live jobs, and
// settings/upcomingSimpro (functions/upcomingPull.js, read-only on Simpro, nightly + Pull now).
// GC request + log live ON the record itself (a job, or an Upcoming board row), so the dashboard and the
// main app read and write the same thing:
//   gcRequest: { askedAt, by, what, wantsOn: "YYYY-MM-DD", ready: "ready"|"not_ready", pushback }
//   gcLog:     [{ id, at, by, kind: "request"|"note"|"contact"|"change", text, src: "dashboard"|"app" }]
//
// Pure, CommonJS, no React, no Firebase. scripts/upcoming-model-test.js drives this exact file.
"use strict";

const LOG_CAP = 80;
const STARTED = ["inprogress", "complete", "invoice"];
// The statuses the Upcoming panel offers (work not started yet, plus In Progress to start it).
// Values and labels are the job card's own (ROUGH_STATUSES / FINISH_STATUSES).
const UP_STATUSES = [
  ["waiting_date", "Awaiting Start Date"], ["date_confirmed", "Start Date Set"], ["scheduled", "Scheduled"],
  ["waiting", "On Hold"], ["inprogress", "In Progress"],
];
const statusLabel = (v) => (UP_STATUSES.find(x => x[0] === v) || [null, v ? String(v) : "No status set"])[1];

const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z ]+/g, " ").replace(/\s+/g, " ").trim();
// "Keegan Wilkinson" = "keegan wilkinson" = "Keegan W." (first name + last initial).
function sameName(a, b) {
  const x = norm(a), y = norm(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const xs = x.split(" "), ys = y.split(" ");
  if (xs[0] !== ys[0]) return false;
  if (xs.length === 1 || ys.length === 1) return false;
  return xs[xs.length - 1][0] === ys[ys.length - 1][0];
}

function rowNo(name) { const m = String(name || "").trim().match(/^#?\s*(\d{3,6})\b/); return m ? m[1] : ""; }
function rowTitle(name) { return String(name || "").trim().replace(/^#?\s*\d{3,6}\s*[-–:]?\s*/, "") || String(name || "").trim(); }

// ── Quote outcomes (v727, Koy's Build list item 3, Dec 4–5: "will it convert correctly in the app from the upcoming as a
// quote to a real job and like get the job number" · "I don't want ... duplicates") ─────────────────────────────────
// Simpro (read 12/4): a quote that became a job has JobNo set (status "Quote - Convert to Job", or archived with JobNo,
// e.g. quote 2691 → job 1456). An archived quote with no job is lost ONLY for Koy's five reasons: Lost to Competitor (1),
// Response Time (4), Winning Contractor Unknown (5), Customer Changed Mind (6), No award / project stalled (17).
// User Error, Superseded by revision, Quote Cancelled and a blank reason are not a loss: the row stays on Upcoming with
// what Simpro says, so nothing drops off quietly.
const LOST_REASON_IDS = [1, 4, 5, 6, 17];
const LOST_REASON_RE = /lost to competitor|response time|winning contractor unknown|customer changed mind|no award|project stalled/i;
function isLossReason(r) {
  if (!r) return false;
  if (r.id != null && LOST_REASON_IDS.includes(Number(r.id))) return true;
  return LOST_REASON_RE.test(String(r.name || ""));
}
// One pulled quote → { out: "converted", jobNo, jobName } | { out: "lost", reason } | { out: "closed", reason } | null.
// Before the pull reads JobNo / ArchiveReason (functions deploy), a quote it matched to a job by name still converts;
// an old "lost" with no reason read yet is not called lost (it shows as archived instead).
function quoteOutcome(q) {
  if (!q) return null;
  const jobNo = String(q.jobNo || (q.converted && q.converted.id) || "").trim();
  if (jobNo) return { out: "converted", jobNo, jobName: String((q.converted && q.converted.name) || q.jobName || "").trim() };
  const r = q.archive || null;
  if (q.kind === "archived" || r || q.lost) {
    if (isLossReason(r)) return { out: "lost", reason: String(r.name || "") };
    return { out: "closed", reason: r && r.name ? String(r.name) : "no reason given" };
  }
  return null;
}
// Job numbers that came from a quote on the Upcoming board (board quotes Simpro converted, plus the closed list). The
// Simpro inbox hides these: the quote's own row links it to the job, so the inbox never offers it a second time.
function linkedJobNos({ upcoming = [], pull = null, closed = [] } = {}) {
  const out = new Set(), P = pull || {}, Q = P.quotes || {}, B = P.board || {};
  (upcoming || []).filter(u => u && !u.archived).forEach(u => {
    const b = B[u.id];
    const o = quoteOutcome(b && b.kind === "quote" ? Q[b.no] : null);
    if (o && o.out === "converted") out.add(o.jobNo);
  });
  (closed || []).forEach(c => { if (c && c.jobNo) out.add(String(c.jobNo)); });
  return out;
}
// What linking a converted Upcoming quote does. appJob = the app job already carrying that Simpro job number (the inbox
// may have made it): fill only what it is missing, never overwrite. No app job: the new job's fields (the caller lays
// them over blankJob()). Either way the board row's notes go into the job's log, dated.
function linkPlan({ u, jobNo, jobName = "", quoteNo = "", appJob = null, now = new Date(), by = "" }) {
  const no = String(jobNo || "").replace(/^#/, "").trim();
  const nowIso = now.toISOString();
  const name = String(jobName || "").trim() || rowTitle(u && u.name);
  const fm = String((u && u.foreman) || "").trim();
  const log = Array.isArray(u && u.gcLog) ? u.gcLog.slice() : [];
  const note = String((u && u.notes) || "").trim();
  const qn = String(quoteNo || rowNo(u && u.name) || "");
  const extra = [];
  if (note) extra.push({ id: "uq" + no + "n", at: nowIso, by, kind: "note", text: `From Upcoming: ${note}`, src: "dashboard" });
  extra.push({ id: "uq" + no + "c", at: nowIso, by, kind: "change", text: `Quote #${qn} became job #${no} in Simpro; linked from Upcoming`, src: "dashboard" });
  if (!appJob) {
    const f = { name, simproNo: no, simproQuoteNo: qn, address: String((u && u.address) || ""), gc: String((u && u.customer) || ""),
      foreman: fm || "Unassigned", _fromUpcomingQuote: qn, gcLog: [...log, ...extra].slice(-LOG_CAP) };
    if (u && u.projectedStart) f.roughProjectedStart = u.projectedStart;
    if (u && u.startConfirmed && u.projectedStart) f.roughStartConfirmed = true;
    if (u && Array.isArray(u.photos) && u.photos.length) f.photos = u.photos;
    if (u && u.gcRequest) f.gcRequest = u.gcRequest;
    if (walkOf(u)) f.redlineWalk = u.redlineWalk;   // v779
    return { create: f, patch: null };
  }
  const j = appJob, patch = {};
  const blank = (v) => !String(v || "").trim() || /^unassigned$/i.test(String(v).trim());
  if (fm && blank(j.foreman)) patch.foreman = fm;
  if (u.projectedStart && blank(j.roughProjectedStart)) { patch.roughProjectedStart = u.projectedStart; if (u.startConfirmed) patch.roughStartConfirmed = true; }
  if (u.customer && blank(j.gc)) patch.gc = u.customer;
  if (u.address && blank(j.address)) patch.address = u.address;
  if (qn && blank(j.simproQuoteNo)) patch.simproQuoteNo = qn;
  if (u.gcRequest && !j.gcRequest) patch.gcRequest = u.gcRequest;
  if (walkOf(u) && !walkOf(j)) patch.redlineWalk = u.redlineWalk;   // v779
  if (Array.isArray(u.photos) && u.photos.length) {
    const have = new Set((Array.isArray(j.photos) ? j.photos : []).map(p => p && (p.url || p.id)));
    const add = u.photos.filter(p => p && !have.has(p.url || p.id));
    if (add.length) patch.photos = [...(Array.isArray(j.photos) ? j.photos : []), ...add];
  }
  const jl = Array.isArray(j.gcLog) ? j.gcLog : [], ids = new Set(jl.map(e => e && e.id));
  const add = [...log, ...extra].filter(e => e && !ids.has(e.id));
  if (add.length) patch.gcLog = [...jl, ...add].sort((a, b) => String(a.at || "").localeCompare(String(b.at || ""))).slice(-LOG_CAP);
  return { create: null, patch };
}
// The closed-list record (settings/upcoming_jobs.closed): what the row was, what it became, when, who.
function closedEntry({ u, out, quoteNo = "", jobNo = "", jobName = "", reason = "", now = new Date(), by = "" }) {
  return { id: String((u && u.id) || ""), quoteNo: String(quoteNo || rowNo(u && u.name) || ""), name: rowTitle(u && u.name), gc: String((u && u.customer) || ""),
    out, jobNo: String(jobNo || ""), jobName: String(jobName || ""), reason: String(reason || ""), at: now.toISOString(), by: String(by || ""),
    row: { foreman: String((u && u.foreman) || ""), projectedStart: String((u && u.projectedStart) || ""), notes: String((u && u.notes) || "") } };
}
const jobNo = (j) => String((j && j.simproNo) || "").replace(/^#/, "").trim();

// Dates: "12/1/2026", "2026-12-01", ISO strings → local Date (date only). Bad input → null.
function toDate(v) {
  if (!v) return null;
  if (v instanceof Date) return isNaN(v) ? null : new Date(v.getFullYear(), v.getMonth(), v.getDate());
  const s = String(v).trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return new Date(+m[1], +m[2] - 1, +m[3]);
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (m) { const y = +m[3] < 100 ? 2000 + +m[3] : +m[3]; return new Date(y, +m[1] - 1, +m[2]); }
  return null;
}
const ymd = (d) => d ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}` : "";
const mdy = (d) => d ? `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()}` : "";
const short = (d) => d ? `${d.getMonth() + 1}/${d.getDate()}` : "";

// Contract size: dollars for admins, a band in Foreman view.
function sizeBand(total) {
  if (total == null || !isFinite(total)) return "";
  return total >= 250000 ? "XL" : total >= 100000 ? "L" : total >= 50000 ? "M" : "S";
}

// Which phase a job is waiting on: rough not started → rough; rough done and finish not started →
// finish; anything else (rough under way, finish under way or done) → null (not upcoming).
function phaseOf(j) {
  if (!j) return null;
  const rs = String(j.roughStatus || ""), fs = String(j.finishStatus || "");
  if (STARTED.includes(fs)) return null;
  if (rs === "complete" || rs === "invoice") return "finish";
  if (rs === "inprogress") return null;
  return "rough";
}
// A job's start for a phase: the projected start, estimated unless confirmed (the box, or a status that
// means confirmed). Koy 2026-12-03: "it should just go in as a potential one until it's confirmed".
function startOf(j, ph) {
  if (!j || !ph) return { date: null, confirmed: false };
  const st = j[ph + "Status"], date = toDate(j[ph + "ProjectedStart"]) || (["date_confirmed", "scheduled"].includes(st) ? toDate(j[ph + "StatusDate"]) : null);
  return { date, confirmed: !!(j[ph + "StartConfirmed"] || st === "date_confirmed" || st === "scheduled") };
}

// The job card's own status change (App.js rough / finish status select), for the statuses the panel offers.
function statusPatch(j, ph, v) {
  const P = (k) => ph + k, cur = j || {};
  const hasDate = ["date_confirmed", "scheduled", "inprogress"].includes(v);
  const p = {
    [P("Status")]: v, [P("OnHold")]: v === "waiting", [P("Scheduled")]: v === "scheduled",
    [P("StartConfirmed")]: v === "date_confirmed" ? true : (["scheduled", "inprogress", "waiting"].includes(v) ? !!cur[P("StartConfirmed")] : false),
    [P("StatusDate")]: hasDate ? (cur[P("StatusDate")] || "") : "",
  };
  if (v === "scheduled") p[P("DepositDismissed")] = false;
  return p;
}
// A start date + the confirmed box (odStartPatch's rule): saving a date never confirms it on its own.
function startPatch(j, ph, { date = "", confirmed = false } = {}) {
  const st = ph + "Status", cf = ph + "StartConfirmed", ps = ph + "ProjectedStart";
  const p = {}, d = toDate(date);
  p[ps] = d ? mdy(d) : "";
  if (confirmed) { p[cf] = true; if (!["scheduled", "inprogress"].includes(j && j[st])) p[st] = "date_confirmed"; }
  else { p[cf] = false; if (["date_confirmed", "scheduled"].includes(j && j[st])) p[st] = "waiting_date"; else if (d && !(j && j[st])) p[st] = "waiting_date"; }
  return p;
}
// Same for an Upcoming board row (projectedStart / startConfirmed).
function rowStartPatch({ date = "", confirmed = false } = {}) {
  const d = toDate(date);
  return { projectedStart: d ? mdy(d) : "", startConfirmed: !!(confirmed && d) };
}

// ── GC request + log ──────────────────────────────────────────────────────────
let _n = 0;
const entryId = (now) => `g${now.getTime().toString(36)}${(++_n).toString(36)}`;
function logEntry({ kind, text, by, src, now = new Date() }) {
  return { id: entryId(now), at: now.toISOString(), by: String(by || "").trim(), kind, text: String(text || "").trim().slice(0, 600), src: src === "app" ? "app" : "dashboard" };
}
const capLog = (a) => (a.length > LOG_CAP ? a.slice(a.length - LOG_CAP) : a);
// One step (Koy: "you click gc asked, then say what they want, and then you can click ready or not ready
// and what to push back on ... should be able to assign a date they requested us"). Returns the patch or
// { error } when a required part is missing.
function requestPatch(rec, { what, wantsOn, ready, pushback = "", by, src, now = new Date() }) {
  const w = String(what || "").trim(), d = toDate(wantsOn);
  if (!w) return { error: "Say what they want." };
  if (!d) return { error: "Pick the date they want us." };
  if (ready !== "ready" && ready !== "not_ready") return { error: "Pick Ready or Not ready." };
  const pb = ready === "not_ready" ? String(pushback || "").trim() : "";
  if (ready === "not_ready" && !pb) return { error: "Say what we're pushing back on." };
  const gcRequest = { askedAt: now.toISOString(), by: String(by || "").trim(), what: w.slice(0, 300), wantsOn: ymd(d), ready, pushback: pb.slice(0, 400) };
  const text = `${w}, wants us ${short(d)} · ${ready === "ready" ? "Ready" : "Not ready, pushing back: " + pb}`;
  return { gcRequest, gcLog: capLog([...(Array.isArray(rec && rec.gcLog) ? rec.gcLog : []), logEntry({ kind: "request", text, by, src, now })]) };
}
// Flip ready / not ready on the current request (with what we push back on).
function readyPatch(rec, { ready, pushback = "", by, src, now = new Date() }) {
  const cur = rec && rec.gcRequest;
  if (!cur) return { error: "No GC request yet." };
  if (ready !== "ready" && ready !== "not_ready") return { error: "Pick Ready or Not ready." };
  const pb = ready === "not_ready" ? String(pushback || "").trim() : "";
  if (ready === "not_ready" && !pb) return { error: "Say what we're pushing back on." };
  const gcRequest = { ...cur, ready, pushback: pb };
  return { gcRequest, gcLog: capLog([...(rec.gcLog || []), logEntry({ kind: "request", text: ready === "ready" ? "Now ready" : "Not ready, pushing back: " + pb, by, src, now })]) };
}
// v779 (Koy 2026-12-09: "How do I clear the 'not ready' status, and how do I just make it easy to clear that status or
// change it?"). Clear takes the current request off the job or board row (it stays in the log, dated).
function clearRequestPatch(rec, { by, src, now = new Date() }) {
  const cur = rec && rec.gcRequest;
  if (!cur) return { error: "No GC request to clear." };
  const text = `GC request cleared${cur.what ? ` (was: ${String(cur.what).slice(0, 120)}${cur.ready === "not_ready" ? ", not ready" : ""})` : ""}`;
  return { gcRequest: null, gcLog: capLog([...(Array.isArray(rec.gcLog) ? rec.gcLog : []), logEntry({ kind: "change", text, by, src, now })]) };
}
function notePatch(rec, { kind = "note", text, by, src, now = new Date() }) {
  const t = String(text || "").trim();
  if (!t) return { error: "Write the note first." };
  return { gcLog: capLog([...(Array.isArray(rec && rec.gcLog) ? rec.gcLog : []), logEntry({ kind: kind === "contact" ? "contact" : "note", text: t, by, src, now })]) };
}
// v727 round 4 (Koy, Dec 4: "there's been no update from like the GC or we haven't checked for an update from the GC
// ... Then it should flag it. We can either clear it and say we don't need to check right now, or we can check and get
// an update"). The two buttons on the 4-week flag: "check" = Checked with GC, "snooze" = Not needed right now. Both
// are dated log entries, and both restart the 4 weeks.
// v727 (Koy, Dec 5: "make it so i can archive a gc note or job note etc"): archive / unarchive one log entry. It stays
// on the record (archived, archivedAt, archivedBy) and drops out of the list, the 4-week clock and the week's notes;
// Unarchive puts it back. The panel is the same on the dashboard and the job card, so it hides in both.
function archivePatch(rec, { id, archived = true, by = "", now = new Date() }) {
  const log = Array.isArray(rec && rec.gcLog) ? rec.gcLog : [];
  if (!id || !log.some(e => e && e.id === id)) return { error: "That entry isn't on this record any more." };
  return { gcLog: log.map(e => e && e.id === id ? (archived ? { ...e, archived: true, archivedAt: now.toISOString(), archivedBy: String(by || "").trim() } : (({ archived: _a, archivedAt: _b, archivedBy: _c, ...rest }) => rest)(e)) : e) };
}
const liveLog = (rec) => (Array.isArray(rec && rec.gcLog) ? rec.gcLog : []).filter(e => e && !e.archived);
const GC_CHECK_TEXT = { check: "Checked with GC", snooze: "Not needed right now" };
function gcCheckPatch(rec, { kind, text = "", by, src, now = new Date() }) {
  if (kind !== "check" && kind !== "snooze") return { error: "Pick Checked with GC or Not needed right now." };
  const t = String(text || "").trim();
  return { gcLog: capLog([...(Array.isArray(rec && rec.gcLog) ? rec.gcLog : []), logEntry({ kind, text: t ? `${GC_CHECK_TEXT[kind]}: ${t}` : GC_CHECK_TEXT[kind], by, src, now })]) };
}
// v732 (Koy, Dec 6: "I feel like the most recent note or contact with GC should be the job status ... Or at least the
// option to set as the job status" · "im meaning the status update on the job cards" · "Build it"): a job's status update
// (statusUpdate / statusUpdateBy / statusUpdateAt, with the card's statusUpdateHistory) follows the newest GC note, GC
// contact or GC request logged on it, and any note in the log can be set as the status by hand. A status typed on the
// card stays until the next one of those. Nothing else changes: no stage, rough / finish status or Simpro field.
const STATUS_KINDS = ["note", "contact", "request"];
const STATUS_LEAD = { contact: "Talked to GC: ", request: "GC request: " };
function statusText(e) {
  const t = e && e.at ? new Date(e.at) : null, d = t && !isNaN(t.getTime()) ? t : null;   // local day, not the UTC one
  return `${d ? short(d) + " · " : ""}${STATUS_LEAD[e && e.kind] || ""}${String((e && e.text) || "").trim()}`.slice(0, 600);
}
function statusFromEntry(rec, e, { by = "", now = new Date() } = {}) {
  if (!e || !String(e.text || "").trim()) return { error: "That entry has no text." };
  const text = statusText(e), at = now.toISOString(), who = String(by || e.by || "").trim();
  const hist = Array.isArray(rec && rec.statusUpdateHistory) ? rec.statusUpdateHistory : [];
  // statusUpdateAuto marks this text as filled from the log, so onJobUpdate sends no Status Update push for it (Koy, Dec 6:
  // "Typed only"). A status typed later differs from it, so that one pushes as before.
  return { statusUpdate: text, statusUpdateBy: who, statusUpdateAt: at, statusUpdateAuto: text, statusUpdateHistory: [...hist.slice(-49), { text, by: who, at }] };
}
// The log patch plus the status, when the entry it just added is a GC note, contact or request. Jobs only.
function withGcStatus(rec, patch, { by = "", now = new Date() } = {}) {
  const log = patch && Array.isArray(patch.gcLog) ? patch.gcLog : null, e = log && log[log.length - 1];
  if (!e || !STATUS_KINDS.includes(e.kind)) return patch;
  const s = statusFromEntry(rec, e, { by, now });
  return s.error ? patch : { ...patch, ...s };
}
const isStatusOf = (rec, e) => !!(rec && e && rec.statusUpdate && String(rec.statusUpdate).trim() === statusText(e));
// A change made from the panel (status, date, foreman) also lands in the log, dated, so both places show it.
// v806 (Koy 2026-12-15: "make it so i can change a quote to something saying probably not getting the job or something to
// remove it off of the calendar"): an Upcoming board quote marked Probably not getting it. App only: nothing goes to
// Simpro. The row stays on the board, leaves the Upcoming list and the start calendars, and sits under "Probably not
// getting it" until Back on clears the mark. Both are logged.
const UNLIKELY_TEXT = "Probably not getting it";
function unlikelyPatch(rec, { on = true, by = "", src, now = new Date() } = {}) {
  const cur = !!(rec && rec.unlikely && rec.unlikely.at);
  if (on && cur) return { error: "It's already marked." };
  if (!on && !cur) return { error: "It isn't marked." };
  return { unlikely: on ? { at: now.toISOString(), by: String(by || "").trim() } : null,
    ...changeEntry(rec, { text: on ? `Marked ${UNLIKELY_TEXT.toLowerCase()}` : "Back on the Upcoming list", by, src, now }) };
}
const isUnlikely = (rec) => !!(rec && rec.unlikely && rec.unlikely.at);
function changeEntry(rec, { text, by, src, now = new Date() }) {
  return { gcLog: capLog([...(Array.isArray(rec && rec.gcLog) ? rec.gcLog : []), logEntry({ kind: "change", text, by, src, now })]) };
}
// v779 (Koy 2026-12-09: "on the jobs tab of dashboard and probably the job card i fell like redline walk scheduled
// needs to be an option, and the date of the walk can be put in"). Its own field on the job or the Upcoming board row,
// never a rough / finish status or stage (those copy to Simpro each morning; this doesn't):
//   redlineWalk: { date: "YYYY-MM-DD", by, at } · null / absent = no walk scheduled.
function walkOf(rec) {
  const w = rec && rec.redlineWalk;
  const date = w && typeof w === "object" ? toDate(w.date) : null;
  return date ? { date, by: String(w.by || "").trim(), at: String(w.at || "") } : null;
}
function walkPatch(rec, { date, by, src, now = new Date() }) {
  const d = toDate(date);
  if (!d) return { error: "Pick the walk date." };
  const redlineWalk = { date: ymd(d), by: String(by || "").trim(), at: now.toISOString() };
  return { redlineWalk, ...changeEntry(rec, { text: `Redline walk scheduled ${short(d)}`, by, src, now }) };
}
function walkClearPatch(rec, { by, src, now = new Date() }) {
  return { redlineWalk: null, ...changeEntry(rec, { text: "Redline walk taken off", by, src, now }) };
}
// v738 (Koy 2026-12-07: "i think we need the status up date easily visible from this page"): the row's status
// update. A job or board row's own statusUpdate (the job card's status note, which the panel's status entries also
// write) with its date and who; a board row with none falls back to its "where it stands" notes and last follow-up.
const plainText = (t) => String(t || "").replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
function statusOf(rec, { board = false } = {}) {
  if (!rec) return null;
  const t = plainText(rec.statusUpdate);
  if (t) return { text: t.slice(0, 220), at: toDate(String(rec.statusUpdateAt || "").slice(0, 10)), by: String(rec.statusUpdateBy || "").trim(), src: "status" };
  const n = board ? plainText(rec.notes) : "";
  if (n) return { text: n.slice(0, 220), at: toDate(rec.lastFollowUp), by: "", src: "notes" };
  return null;
}
// Last touched: the newest log entry, else the board row's last follow-up.
function lastTouched(rec) {
  const log = liveLog(rec);
  const newest = log.reduce((m, e) => (e && e.at && (!m || e.at >= m.at) ? e : m), null);
  let out = newest ? { date: toDate(newest.at.slice(0, 10)), what: newest.kind === "request" ? "GC request" : newest.kind === "contact" ? "Talked to GC" : newest.kind === "change" ? "Changed" : GC_CHECK_TEXT[newest.kind] || "Note" } : null;
  // v727: a job's own daily updates count as an update too (the crew's Rough / Finish updates on the job card).
  ["roughUpdates", "finishUpdates"].forEach(k => (Array.isArray(rec && rec[k]) ? rec[k] : []).forEach(u => {
    const d = u && toDate(String(u.createdAt || u.date || "").slice(0, 10) || u.date);
    if (d && (!out || !out.date || d > out.date)) out = { date: d, what: "Daily update" };
  }));
  if (out) return out;
  const fu = toDate(rec && rec.lastFollowUp);
  return fu ? { date: fu, what: "Follow-up" } : { date: null, what: "" };
}
// The 4-week flag's clock (v727 round 4): the newest GC touch only. Talked to GC, a GC request, Checked with GC or
// Not needed right now on the record, or the board row's last follow-up. Daily updates and office notes don't count.
const GC_TOUCH_KINDS = ["contact", "request", "check", "snooze"];
function gcTouched(rec) {
  const log = liveLog(rec).filter(e => e.at && GC_TOUCH_KINDS.includes(e.kind));
  const newest = log.reduce((m, e) => (!m || e.at >= m.at ? e : m), null);
  let out = newest ? { date: toDate(String(newest.at).slice(0, 10)), what: newest.kind === "request" ? "GC request" : newest.kind === "contact" ? "Talked to GC" : GC_CHECK_TEXT[newest.kind] } : null;
  const asked = rec && rec.gcRequest && toDate(String(rec.gcRequest.askedAt || "").slice(0, 10));
  if (asked && (!out || !out.date || asked > out.date)) out = { date: asked, what: "GC request" };
  const fu = toDate(rec && rec.lastFollowUp);
  if (fu && (!out || !out.date || fu > out.date)) out = { date: fu, what: "Follow-up" };
  return out || { date: null, what: "" };
}
// v727 (Friday strategy meeting, Dec 4): flag a job with no GC update or check in 4 weeks (or none ever).
const STALE_DAYS = 28;
function staleDays(last, now) {
  if (!last || !last.date) return null;
  const t = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((t - last.date) / 864e5);
}

// Simpro bookings (settings/upcomingSimpro.booked, person → [{ d, job }], today + 14 days), Koy 2026-12-03: "The book
// should just go strictly off of what's scheduled in Simpro". Two parts (v723, Koy 2026-12-04, "These say not in
// simpro when they all are booked in Simpro"): who Simpro has on THIS job and when (any person, so a return trip booked
// for Joel and Braden shows), then how many other days the foreman is booked elsewhere. Before the first pull there
// is no data, and the line says so instead of "Nothing booked".
const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const firstName = (n) => String(n || "").trim().split(/\s+/)[0] || "";
function bookedText(booked, person, ownNo, pulled = true) {
  if (!pulled) return "Simpro not read yet";
  const own = String(ownNo || "").replace(/^#/, "").trim();
  const parts = [];
  if (own) {
    const days = new Set(), who = [];
    Object.entries(booked || {}).forEach(([name, list]) => (list || []).forEach(x => {
      if (x && x.d && String(x.job || "") === own) { days.add(x.d); if (!who.includes(name)) who.push(name); }
    }));
    if (days.size) {
      const ds = [...days].sort().map(toDate).filter(Boolean);
      const first = ds[0], more = ds.length > 1 ? ` +${ds.length - 1} ${ds.length === 2 ? "day" : "days"}` : "";
      const names = who.slice(0, 3).map(firstName).join(", ") + (who.length > 3 ? ` +${who.length - 3}` : "");
      parts.push(`Booked in Simpro ${DOW[first.getDay()]} ${short(first)}${more} · ${names}`);
    }
  }
  if (person) {
    const key = Object.keys(booked || {}).find(k => sameName(k, person));
    const days = key ? (booked[key] || []).filter(x => x && x.d && String(x.job || "") !== own) : [];
    const uniq = [...new Set(days.map(x => x.d))].sort();
    if (uniq.length) {
      const f = toDate(uniq[0]);
      parts.push(`${firstName(person)} elsewhere ${uniq.length} ${uniq.length === 1 ? "day" : "days"} next 2 weeks · next ${DOW[f.getDay()]} ${short(f)}`);
    }
  }
  return parts.length ? parts.join(" · ") : "Nothing booked in Simpro next 2 weeks";
}

// ── The list ──────────────────────────────────────────────────────────────────
// upcoming: settings/upcoming_jobs.items · jobs: the app's live residential jobs · pull: settings/upcomingSimpro.
function buildUpcoming({ upcoming = [], jobs = [], allJobs = null, pull = null, closed = [], now = new Date() }) {
  const P = pull || {}, Q = P.quotes || {}, SJ = P.jobs || {}, BOARD = P.board || {};
  const rows = [], done = [], toLink = [], unlikely = [];
  const appByNo = {};
  [...(jobs || []), ...(allJobs || [])].forEach(j => { const n = jobNo(j); if (n && !appByNo[n] && j && !j.archived && !j.deleted && j.type !== "quote") appByNo[n] = j; });
  const appNos = new Set((jobs || []).map(jobNo).filter(Boolean));
  const boardNos = new Set();
  (upcoming || []).filter(u => u && !u.archived).forEach(u => {
    const no = rowNo(u.name), b = BOARD[u.id] || null;
    if (no) boardNos.add(no);
    // v806: marked Probably not getting it: off the list and the calendars, kept for Back on (newest first below).
    if (isUnlikely(u)) { unlikely.push({ key: "u" + u.id, u, no, name: rowTitle(u.name), gc: String(u.customer || ""), at: u.unlikely.at, by: String(u.unlikely.by || "") }); return; }
    if (no && appNos.has(no) && (!b || b.kind === "job")) return;   // the job is already in the app; its own row shows below
    const q = b && b.kind === "quote" ? Q[b.no] : null, sj = b && b.kind === "job" ? SJ[b.no] : null;
    // v723 (Koy, Dec 4: quotes "dont seem to have the correct status such as won verbally"): before the first
    // Simpro read nothing is known, so a row says so instead of "Quote out"; after a read, a row whose number Simpro
    // doesn't have (or a row with no number) says it wasn't found. Verbal win / Quote out come only from Simpro.
    // v760: a number added after the last pull (not in its boardNos) hasn't been read yet, so it says so, not "Not found".
    const read = !!(pull && pull.board) && !(no && Array.isArray(P.boardNos) && !P.boardNos.map(String).includes(no));
    let kind = b && b.kind === "job" ? "signed" : q ? q.kind : !read ? "unread" : "nomatch";
    let convertedJob = null, archNote = "";
    const oc = quoteOutcome(q);
    if (oc && oc.out === "converted") {
      // The quote became a job in Simpro (JobNo). One tap links it: into the app job that already has that number (the
      // inbox may have made it; filled in, never a second job), else a new job with the number.
      convertedJob = SJ[oc.jobNo] || { id: oc.jobNo, name: oc.jobName };
      const appJob = appByNo[oc.jobNo] || null;
      toLink.push({ key: "tl" + u.id, u, out: "converted", quoteNo: q.id, jobNo: oc.jobNo, jobName: convertedJob.name || oc.jobName || "", appJob, name: rowTitle(u.name), gc: u.customer || q.gc || "" });
      if (appJob) return;                           // the app job's own row shows below: no duplicate
      kind = "signed";                              // real upcoming work until it is linked
    } else if (oc && oc.out === "lost") {
      toLink.push({ key: "tl" + u.id, u, out: "lost", quoteNo: q.id, reason: oc.reason, name: rowTitle(u.name), gc: u.customer || q.gc || "" });
      return;                                       // lost: only in the "from Simpro" list until it's moved to closed
    } else if (oc && oc.out === "closed") {
      archNote = `Archived in Simpro: ${oc.reason}`;
    }
    if (kind === "archived") kind = "out";
    if (kind === "out" && q && q.always && !archNote) kind = "sure";   // v804: Robison's open quotes read like a verbal win
    const rec = convertedJob && convertedJob.hrsEst != null ? convertedJob : sj;
    const hrs = rec ? (rec.hrsEst != null ? Math.round((rec.hrsEst - (rec.hrsUsed || 0)) * 10) / 10 : null) : q ? q.hrs : null;
    const total = rec ? rec.total : q ? q.total : null;
    const start = toDate(u.projectedStart);
    rows.push({
      key: "u" + u.id, src: "board", isQuote: kind !== "signed", u, j: null, no: convertedJob ? String(convertedJob.id) : no, fromQuote: convertedJob ? no : "",
      // v760: a row typed as just a number ("#2609", Cox) takes its name from Simpro once it's read.
      name: convertedJob && convertedJob.name ? convertedJob.name : (/^#?\s*\d{3,6}\s*$/.test(String(u.name || "").trim()) && ((q && q.name) || (sj && sj.name))) || rowTitle(u.name), gc: u.customer || (q && q.gc) || "",
      kind, simproStatus: archNote || (q ? q.status : sj ? sj.status : ""), archNote, convert: convertedJob ? { jobNo: String(convertedJob.id), jobName: convertedJob.name || "", quoteNo: no } : null, phase: "rough", statusVal: "", start, confirmed: !!(u.startConfirmed && start),
      hrsLeft: hrs, total: total == null ? null : total, foreman: String(u.foreman || "").trim(), notes: u.notes || "",
      gcRequest: u.gcRequest || null, gcLog: Array.isArray(u.gcLog) ? u.gcLog : [], last: lastTouched(u), gcLast: gcTouched(u), status: statusOf(u, { board: true }), walk: walkOf(u),
    });
  });
  (jobs || []).forEach(j => {
    if (!j || j.archived || j.deleted || j.type === "quote" || j.tempPed || j.quickJob) return;
    const ph = phaseOf(j);
    if (!ph) return;
    const no = jobNo(j), sj = SJ[no] || null, s = startOf(j, ph);
    rows.push({
      key: "j" + j.id, src: "job", u: null, j, no, fromQuote: "", name: String(j.name || "").trim(), gc: String(j.gc || "").trim(),
      kind: "signed", simproStatus: sj ? sj.status : "", phase: ph, statusVal: String(j[ph + "Status"] || ""), start: s.date, confirmed: s.confirmed,
      // v727 (Friday strategy meeting, Dec 4): a phase already On hold has started; it reads "Started, on hold", never past due.
      onHold: String(j[ph + "Status"] || "") === "waiting" || !!j[ph + "OnHold"],
      hrsLeft: sj && sj.hrsEst != null ? Math.round((sj.hrsEst - (sj.hrsUsed || 0)) * 10) / 10 : null, total: sj ? sj.total : null,
      foreman: String(j.foreman || "").trim().replace(/^Unassigned$/i, ""), notes: "",
      gcRequest: j.gcRequest || null, gcLog: Array.isArray(j.gcLog) ? j.gcLog : [], last: lastTouched(j), gcLast: gcTouched(j), status: statusOf(j), walk: walkOf(j),
    });
  });
  // Quick jobs not started yet, and every open return trip (Koy 2026-12-04: "i dont see any return trips ... those
  // need to be here too for visibility of needing schedule" · "also quick jobs need to be in here too if they are in
  // the app"). Return trips come from every live job (done jobs carry most of them): no date, a date coming up, or a
  // date that passed while the trip is still open. Open = not signed off and not Complete.
  const strip = (t) => String(t || "").replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
  const seenQ = new Set();
  (allJobs || jobs || []).forEach(j => {
    if (!j || j.archived || j.deleted || j.type === "quote") return;
    const no = jobNo(j), sj = SJ[no] || null;
    if (j.quickJob && !j.tempPed && !seenQ.has(j.id) && !["inprogress", "complete", "invoice"].includes(String(j.quickJobStatus || ""))) {
      seenQ.add(j.id);
      const st = toDate(j.quickJobDate);
      rows.push({
        key: "q" + j.id, src: "quick", u: null, j, no, fromQuote: "", name: String(j.name || "").trim(), gc: String(j.gc || "").trim(),
        kind: "quick", simproStatus: sj ? sj.status : "", phase: "quick", statusVal: String(j.quickJobStatus || ""), start: st, confirmed: !!(st && j.quickJobStatus === "scheduled"),
        hrsLeft: sj && sj.hrsEst != null ? Math.round((sj.hrsEst - (sj.hrsUsed || 0)) * 10) / 10 : null, total: sj ? sj.total : null,
        foreman: String(j.foreman || "").trim().replace(/^Unassigned$/i, ""), notes: "", gcRequest: j.gcRequest || null, gcLog: Array.isArray(j.gcLog) ? j.gcLog : [], last: lastTouched(j), gcLast: gcTouched(j), status: statusOf(j), walk: walkOf(j),
      });
    }
    (Array.isArray(j.returnTrips) ? j.returnTrips : []).forEach((rt, i) => {
      if (!rt || rt.signedOff || rt.rtStatus === "complete") return;
      const dated = toDate(rt.scheduledDate || rt.date || (rt.rtStatus === "scheduled" ? rt.rtStatusDate : ""));
      const by = dated ? null : toDate(rt.rtStatusDate);
      rows.push({
        key: "rt" + j.id + ":" + (rt.id || i), src: "rt", u: null, j, rt, no, fromQuote: "", name: String(j.name || "").trim(), gc: String(j.gc || "").trim(),
        kind: "rt", simproStatus: "", phase: "rt", statusVal: String(rt.rtStatus || ""), start: dated || by, byOnly: !dated && !!by, confirmed: !!dated,
        scope: strip(rt.scope).slice(0, 140), hrsLeft: null, total: null,
        // v738: a trip shows who is on the trip itself ("Nobody assigned" when blank), not the job's foreman.
        foreman: String(rt.assignedTo || "").trim().replace(/^Unassigned$/i, ""), tripNo: Number(rt.number) || i + 1, jobForeman: String(j.foreman || "").trim().replace(/^Unassigned$/i, ""), material: strip(rt.material).slice(0, 120),
        notes: "", gcRequest: null, gcLog: [], last: { date: null, what: "" }, status: null,
      });
    });
  });
  // v727 (Friday strategy meeting, Dec 4): every Simpro quote marked Won - Verbal is on the list, not only the board's.
  // One on neither the board nor the app gets its own row (Add to Upcoming on it); its last update is the quote's last
  // change in Simpro.
  // v804 (Koy, Dec 15: "Pretty much any Robinson job should be on the upcoming. We get all of their work."): every open
  // quote of a builder the pull marks `always` (Robison Build Co) joins too, like a verbal win, as kind "sure".
  Object.values(Q).filter(q => q && (q.kind === "verbal" || q.always) && !boardNos.has(q.id) && !appNos.has(q.id)).forEach(q => {
    const md = toDate(q.modified);
    rows.push({
      key: "sq" + q.id, src: "simpro", isQuote: true, u: null, j: null, q, no: String(q.id), fromQuote: "", name: String(q.name || "").trim(), gc: q.gc || "",
      kind: q.kind === "verbal" ? "verbal" : "sure", always: q.always || "", simproStatus: q.status || "", phase: "rough", statusVal: "", start: null, confirmed: false,
      hrsLeft: q.hrs == null ? null : q.hrs, total: q.total == null ? null : q.total, foreman: "", notes: "",
      gcRequest: null, gcLog: [], last: md ? { date: md, what: "Simpro quote" } : { date: null, what: "" },
    });
  });
  rows.forEach(r => {
    r.over = r.hrsLeft != null && r.hrsLeft < 0;
    r.onHold = !!r.onHold;
    r.passed = !r.onHold && !!(r.start && r.start < new Date(now.getFullYear(), now.getMonth(), now.getDate()));
    r.quiet = r.kind === "rt" ? null : staleDays(r.gcLast || r.last, now);
    r.stale = r.kind !== "rt" && (r.quiet == null || r.quiet >= STALE_DAYS);
    r.booked = bookedText(P.booked, r.foreman, r.no, !!(pull && pull.booked));
    r.wantsOn = r.gcRequest ? toDate(r.gcRequest.wantsOn) : null;
  });
  // Closest start first (Koy 2026-12-04: "I want them sorted by date, with the closest up"); passed dates sit on
  // top, rows with no start date after the dated ones; ties go biggest hours left first.
  const hrsKey = (r) => r.hrsLeft == null ? -1e9 : r.hrsLeft < 0 ? -1 : r.hrsLeft;
  rows.sort((a, b) => {
    const x = a.start ? a.start.getTime() : 9e15, y = b.start ? b.start.getTime() : 9e15;
    return x - y || hrsKey(b) - hrsKey(a) || String(a.name).localeCompare(String(b.name));
  });
  // Verbal wins in Simpro that are on neither the board nor the app.
  const verbalOff = Object.values(Q).filter(q => q && q.kind === "verbal" && !boardNos.has(q.id) && !appNos.has(q.id))
    .sort((a, b) => (b.hrs || 0) - (a.hrs || 0));
  // The closed list (settings/upcoming_jobs.closed): quotes that became jobs or were lost, newest first.
  (Array.isArray(closed) ? closed : []).filter(c => c && c.out).forEach(c => done.push({ key: "c" + (c.id || c.quoteNo) + (c.at || ""), quoteNo: c.quoteNo, name: c.name, gc: c.gc, out: c.out,
    job: c.jobNo ? { id: c.jobNo, name: c.jobName || "" } : null, reason: c.reason || "", at: c.at || "", by: c.by || "" }));
  done.sort((a, b) => String(b.at || "").localeCompare(String(a.at || "")));
  unlikely.sort((a, b) => String(b.at || "").localeCompare(String(a.at || "")));
  return { rows, done, toLink, unlikely, verbalOff, pulledAt: P.at || "", errors: Array.isArray(P.errors) ? P.errors : [] };
}

const FILTERS = [
  ["all", "All", () => true],
  ["finish", "Finish coming", r => r.phase === "finish"],
  ["rough", "Rough coming", r => r.phase === "rough"],
  ["quotes", "Quotes", r => !!r.isQuote],
  ["verbal", "Verbal win", r => r.kind === "verbal" || r.kind === "sure"],
  ["gcreq", "Contractor request", r => !!r.gcRequest],   // v727 round 2
  ["notready", "GC not ready", r => !!(r.gcRequest && r.gcRequest.ready === "not_ready")],
  ["walk", "Redline walk", r => !!r.walk],   // v779
  ["nofm", "No foreman", r => !r.foreman && r.kind !== "rt"],   // v738: a trip with nobody on it says so on its row
  ["rt", "Return trips", r => r.kind === "rt"],
  ["quick", "Quick jobs", r => r.kind === "quick"],
  ["stale", "No GC check 4+ wks", r => !!r.stale],
  ["hold", "On hold", r => !!r.onHold],
];

// Hours lined up per foreman ("Upcoming by foreman"), weeks at 4 people × 40 hrs.
function hoursByForeman(rows) {
  const by = {};
  (rows || []).forEach(r => { const k = r.foreman || ""; by[k] = (by[k] || 0) + Math.max(0, r.hrsLeft || 0); });
  return Object.entries(by).map(([name, hrs]) => ({ name, hrs: Math.round(hrs), weeks: Math.round(hrs / 160) })).sort((a, b) => b.hrs - a.hrs);
}

// The jobs board: a crew's board rows with a foreman on that crew. Signed → "Upcoming · signed",
// quotes → "Pending sign". Jobs already in the app are on the board already.
function crewUpcoming(rows, people) {
  const mine = (rows || []).filter(r => r.src === "board" && r.foreman && (people || []).some(p => sameName(p, r.foreman)));
  return { signed: mine.filter(r => r.kind === "signed"), pending: mine.filter(r => r.kind !== "signed") };
}

module.exports = {
  UP_STATUSES, statusLabel, sameName, rowNo, rowTitle, toDate, ymd, mdy, short, sizeBand, phaseOf, startOf,
  statusPatch, startPatch, rowStartPatch, logEntry, requestPatch, readyPatch, notePatch, changeEntry, STATUS_KINDS, statusText, statusFromEntry, withGcStatus, isStatusOf, lastTouched, statusOf, gcCheckPatch, gcTouched, GC_CHECK_TEXT, archivePatch, liveLog, clearRequestPatch, walkOf, walkPatch, walkClearPatch,
  bookedText, buildUpcoming, UNLIKELY_TEXT, unlikelyPatch, isUnlikely, FILTERS, LOST_REASON_IDS, isLossReason, quoteOutcome, linkedJobNos, linkPlan, closedEntry, hoursByForeman, crewUpcoming, LOG_CAP, STALE_DAYS, staleDays,
};
