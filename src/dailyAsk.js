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
// (closeList, run by the app). Pure, CommonJS, no requires (like needShape.js);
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
function taskText(job) { return `Post a daily update on ${jobLabel(job)}`; }
// One doc per job, day and role: a second tap the same day re-saves the same
// task (no second push) instead of making a duplicate.
function askId(jobId, role, ymd) { return `need_dailyask_${String(jobId).replace(/[^A-Za-z0-9_-]/g, "")}_${ymd}_${role === "lead" ? "lead" : "foreman"}`; }

// The needs doc. `buildNeed` is NeedShape.buildNeed (passed in so this file has
// no requires). Due today; the job rides on it so My Day shows and opens it.
function buildAsk(buildNeed, job, person, me, nowIso, now) {
  const today = ymdOf(now || nowIso);
  const id = askId(job.id, person.role, today);
  const need = buildNeed({ kind: "task", text: taskText(job), dueDate: today, assignedTo: person.name,
    job: { id: job.id, name: job.name, foreman: job.foreman || "" } }, me, nowIso, id, now);
  need.dailyAsk = { jobId: job.id, role: person.role, askedAt: nowIso, askedBy: me };
  return need;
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
// Show "Request update"? A live job with someone to ask and no update today.
function showAsk(job, now) {
  if (!job || job.archived || job.deleted || job.isQuote || job.type === "quote") return false;
  if (!peopleFor(job).some(p => p.name)) return false;
  return !postedOn(job, ymdOf(now || new Date()));
}
// Open asks whose job now has an update posted after the ask: [{ need, update }].
function closeList(needs, jobs) {
  const byId = new Map((jobs || []).filter(Boolean).map(j => [j.id, j]));
  const out = [];
  (needs || []).forEach(n => {
    if (!n || !n.dailyAsk || n.status !== "open") return;
    const job = byId.get(n.dailyAsk.jobId); if (!job) return;
    const u = postedSince(job, n.dailyAsk.askedAt);
    if (u) out.push({ need: n, update: u });
  });
  return out;
}

module.exports = { ymdOf, normYmd, postedOn, postedSince, peopleFor, jobLabel, taskText, askId, buildAsk, asksFor, asksToday, showAsk, closeList };
