// dailyAsk.js — "Request update" on the dashboard (Koy, 2026-12-15, voice):
// "we've been having a issue with daily job updates not being completed ...
// a button I can press that'll send them a push that they need to do this and
// then maybe add it to their My Day", "I want the option to be able to push it
// to either the foreman or the lead", "a request update when there hasn't been
// a daily update added yet".
//
// The ask is an ordinary My Day task (a `needs` doc built by NeedShape.buildNeed)
// assigned to the job's foreman or lead, plus a `dailyAsk` stamp. Creating it
// fires onNeedWrite's existing "Task assigned to you" push, so no server change.
// It closes itself once anyone posts a daily update on that job after the ask
// (closeList, run by the app).
//
// v808 (Koy 2026-12-15: "the nudge for update doesnt need to alwasy be for daily
// updagte, i wanted one for get status update from gc and stuff"): the button
// shows on every live job, and after the person comes "what for":
//   daily  Post a daily update on #N Name; closes on a daily update after the ask.
//   gc     Get a status update from the GC on #N Name; closes when someone other
//          than the asker sets the job's status update or adds a GC note, GC
//          request, Talked to GC or Checked with GC after the ask.
//   other  their own words; closes only when they mark it done on My Day.
// Docs from before v808 have no `kind` and read as daily. Pure, CommonJS, no requires (like needShape.js);
// scripts/daily-ask-test.js drives this exact file.
"use strict";

function pad(n) { return String(n).padStart(2, "0"); }
// Local calendar day, YYYY-MM-DD (the same way DailyUpdates stamps `date`).
function ymdOf(d) {
  const t = d instanceof Date ? d : new Date(d);
  if (isNaN(t)) return "";
  return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`;
}
// An update's `date` is YYYY-MM-DD (the app) or M/D/YYYY (older entries).
function normYmd(s) {
  const v = String(s || "").trim();
  let m = v.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${pad(m[2])}-${pad(m[3])}`;
  m = v.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) return `${m[3]}-${pad(m[1])}-${pad(m[2])}`;
  return "";
}
function updatesOf(job) {
  if (!job) return [];
  return [...(Array.isArray(job.roughUpdates) ? job.roughUpdates : []), ...(Array.isArray(job.finishUpdates) ? job.finishUpdates : [])]
    .filter(u => u && !u.deleted && String(u.text || "").trim());
}
// The day an update counts for: the day it was saved when we know it (so a
// back-dated entry typed today still reads as "posted today"), else its date.
function updateDays(u) {
  const out = [];
  if (u.createdAt) { const d = ymdOf(u.createdAt); if (d) out.push(d); }
  const d2 = normYmd(u.date); if (d2) out.push(d2);
  return out;
}
// Was a daily update posted on this job on `ymd` (default today)?
function postedOn(job, ymd) {
  return updatesOf(job).some(u => updateDays(u).includes(ymd));
}
// The first update saved at or after `iso` (the ask), or null. An update with
// no createdAt counts only when its date is after the ask's day.
function postedSince(job, iso) {
  const at = new Date(iso); if (isNaN(at)) return null;
  const askDay = ymdOf(at);
  const hits = updatesOf(job).filter(u => {
    if (u.createdAt) { const c = new Date(u.createdAt); return !isNaN(c) && c >= at; }
    const d = normYmd(u.date); return !!d && d > askDay;
  });
  return hits.sort((a, b) => String(a.createdAt || a.date).localeCompare(String(b.createdAt || b.date)))[0] || null;
}

function realName(n) { const s = String(n || "").trim(); return s && !/^unassigned$/i.test(s) ? s : ""; }
// Who can be asked: the job's foreman and its lead. A role the job doesn't have
// comes back with name "" so the picker can grey it out.
function peopleFor(job) {
  const fm = realName(job && job.foreman), ld = realName(job && job.lead);
  return [
    { role: "foreman", label: "Foreman", name: fm },
    { role: "lead", label: "Lead", name: ld && ld.toLowerCase() !== fm.toLowerCase() ? ld : "" },
  ];
}
function jobLabel(job) {
  const no = String((job && job.simproNo) || "").replace(/^#/, "").trim();
  return `${no ? "#" + no + " " : ""}${String((job && job.name) || "").trim()}`.trim();
}
const KINDS = ["daily", "gc", "other"];
function kindOf(n) { const k = n && n.dailyAsk && n.dailyAsk.kind; return KINDS.includes(k) ? k : "daily"; }
function cleanOther(t) { return String(t || "").replace(/\s+/g, " ").trim().slice(0, 200); }
function taskText(job, kind, other) {
  if (kind === "gc") return `Get a status update from the GC on ${jobLabel(job)}`;
  if (kind === "other") return `${cleanOther(other)} (${jobLabel(job)})`;
  return `Post a daily update on ${jobLabel(job)}`;
}
// "for a daily update" / "for a GC status update" / "for: <their words>".
function forText(n) {
  const k = kindOf(n);
  return k === "gc" ? "for a GC status update" : k === "other" ? `for: ${cleanOther(n.dailyAsk.other)}` : "for a daily update";
}
// Small stable hash so the same typed ask to the same person the same day is one doc.
function hash(t) { let h = 5381; const s = cleanOther(t).toLowerCase(); for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0; return h.toString(36); }
// One doc per job, day, role and ask: a second tap re-saves the same task (no
// second push) instead of making a duplicate. Daily keeps its pre-v808 id.
function askId(jobId, role, ymd, kind, other) {
  const base = `need_dailyask_${String(jobId).replace(/[^A-Za-z0-9_-]/g, "")}_${ymd}_${role === "lead" ? "lead" : "foreman"}`;
  return kind === "gc" ? base + "_gc" : kind === "other" ? `${base}_other_${hash(other)}` : base;
}

// The needs doc. `buildNeed` is NeedShape.buildNeed (passed in so this file has
// no requires). Due today; the job rides on it so My Day shows and opens it.
// `kind` "daily" (default) | "gc" | "other" (with `other`, their words; blank is refused: null).
function buildAsk(buildNeed, job, person, me, nowIso, now, kind, other) {
  const k = KINDS.includes(kind) ? kind : "daily";
  if (k === "other" && !cleanOther(other)) return null;
  const today = ymdOf(now || nowIso);
  const id = askId(job.id, person.role, today, k, other);
  const need = buildNeed({ kind: "task", text: taskText(job, k, other), dueDate: today, assignedTo: person.name,
    job: { id: job.id, name: job.name, foreman: job.foreman || "" } }, me, nowIso, id, now);
  need.dailyAsk = { jobId: job.id, role: person.role, askedAt: nowIso, askedBy: me, kind: k, ...(k === "other" ? { other: cleanOther(other) } : {}) };
  return need;
}
// A status update or GC entry on the job saved after `iso` by someone other than
// `asker`: { by, at } or null. GC entries that count: request, note, contact
// (Talked to GC), check (Checked with GC); not change lines, Not needed right
// now, or archived entries.
function gcSince(job, iso, asker) {
  const at = new Date(iso); if (!job || isNaN(at)) return null;
  const notAsker = (by) => { const a = String(asker || "").trim().toLowerCase(), b = String(by || "").trim().toLowerCase(); return !a || !b || (a !== b && !a.startsWith(b + " ") && !b.startsWith(a + " ")); };
  const hits = [];
  if (String(job.statusUpdate || "").trim() && job.statusUpdateAt) {
    const t = new Date(job.statusUpdateAt);
    if (!isNaN(t) && t >= at && notAsker(job.statusUpdateBy)) hits.push({ by: String(job.statusUpdateBy || ""), at: t.toISOString() });
  }
  (Array.isArray(job.gcLog) ? job.gcLog : []).forEach(e => {
    if (!e || e.archived || !["request", "note", "contact", "check"].includes(e.kind)) return;
    const t = new Date(e.at);
    if (!isNaN(t) && t >= at && notAsker(e.by)) hits.push({ by: String(e.by || ""), at: t.toISOString() });
  });
  return hits.sort((a, b) => a.at.localeCompare(b.at))[0] || null;
}

// Asks on this job, newest first (any status).
function asksFor(needs, jobId) {
  return (needs || []).filter(n => n && n.dailyAsk && n.dailyAsk.jobId === jobId && !n.voided)
    .sort((a, b) => String(b.dailyAsk.askedAt || "").localeCompare(String(a.dailyAsk.askedAt || "")));
}
// Today's asks on this job, for "Asked Daegan 3:20 PM".
function asksToday(needs, jobId, now) {
  const today = ymdOf(now || new Date());
  return asksFor(needs, jobId).filter(n => ymdOf(n.dailyAsk.askedAt) === today);
}
// Show "Request update"? A live job with someone to ask (v808: every one).
function showAsk(job) {
  if (!job || job.archived || job.deleted || job.isQuote || job.type === "quote") return false;
  return peopleFor(job).some(p => p.name);
}
// Has today's daily update already been posted? (greys out the Daily update pick)
function postedToday(job, now) { return postedOn(job, ymdOf(now || new Date())); }
// Open asks that are now answered: [{ need, update: { addedBy } }]. Daily: a
// daily update after the ask. GC: gcSince. Other: never (they mark it done).
function closeList(needs, jobs) {
  const byId = new Map((jobs || []).filter(Boolean).map(j => [j.id, j]));
  const out = [];
  (needs || []).forEach(n => {
    if (!n || !n.dailyAsk || n.status !== "open") return;
    const job = byId.get(n.dailyAsk.jobId); if (!job) return;
    const k = kindOf(n);
    if (k === "daily") { const u = postedSince(job, n.dailyAsk.askedAt); if (u) out.push({ need: n, update: u }); }
    else if (k === "gc") { const g = gcSince(job, n.dailyAsk.askedAt, n.dailyAsk.askedBy); if (g) out.push({ need: n, update: { addedBy: g.by } }); }
  });
  return out;
}

module.exports = { KINDS, ymdOf, normYmd, postedOn, postedSince, postedToday, gcSince, peopleFor, jobLabel, kindOf, taskText, forText, askId, buildAsk, asksFor, asksToday, showAsk, closeList };
