// clockUpdate.js — the "No daily update today" pop-up when a lead, jr. foreman or foreman stops work
// on a job (SW v811, Koy 2026-12-13): "With clocking in, we need a way to help guys leave a daily
// update, maybe if the lead or foreman is clocking out of one of their jobs, it has a pop up flagging
// no update if there hasn't been one yet."
//
// Pure functions only (no React, no Firestore) so scripts/clock-update-test.js runs them in node.
// "Today" and an update's day follow the same rule as the 4:45 PM dailyUpdateMissing chase
// (functions/index.js): a daily update counts for the Denver day it was saved or the day it's dated.
"use strict";

const TZ = "America/Denver";
const PROMPT_TITLES = ["lead", "jrforeman", "foreman"];   // Team titles that get the pop-up (crew don't)

const clean = (s) => String(s == null ? "" : s).trim();
const pad = (n) => String(n).padStart(2, "0");

// "YYYY-MM-DD" of a moment in Denver.
const denverDay = (when) => {
  const d = when instanceof Date ? when : new Date(when);
  return isNaN(d) ? "" : d.toLocaleDateString("en-CA", { timeZone: TZ });
};

// The day a daily update is dated: "YYYY-MM-DD" or "M/D/YYYY" as typed; anything else → "".
const datedDay = (raw) => {
  const s = clean(raw);
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  if (m) return `${m[1]}-${pad(m[2])}-${pad(m[3])}`;
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  if (m) return `${m[3]}-${pad(m[1])}-${pad(m[2])}`;
  return "";
};

// True when the job has a rough or finish daily update for `today` (saved today, or dated today).
const hasUpdateToday = (job, today) => {
  if (!job || !today) return false;
  const all = [].concat(Array.isArray(job.roughUpdates) ? job.roughUpdates : [], Array.isArray(job.finishUpdates) ? job.finishUpdates : []);
  return all.some(u => u && (datedDay(u.date) === today || (u.createdAt && denverDay(u.createdAt) === today)));
};

const jobNoOf = (j) => clean(j && (j.simproNo || j.number || j.jobNumber));

// The app's job for a Simpro job number (never a quote or a deleted job).
const findJob = (jobs, jobNo) => {
  const n = clean(jobNo);
  if (!n) return null;
  return (jobs || []).find(j => j && j.type !== "quote" && !j.deleted && jobNoOf(j) === n) || null;
};

// Rough or finish: the cost center they were on says it ("Finish", "Trim", "Rough In"); otherwise the
// job's own progress (finish started → finish).
const phaseFor = (block, job) => {
  const cc = clean(block && block.ccName);
  if (/finish|trim/i.test(cc)) return "finish";
  if (/rough/i.test(cc)) return "rough";
  const fStage = parseInt(job && job.finishStage, 10);
  if ((fStage > 0) || clean(job && job.finishStatus)) return "finish";
  return "rough";
};

const isCommercial = (job) => clean(job && job.division).toLowerCase() === "commercial";

// Should stopping this block pop up the ask? title = the person's Team title (lead / jrforeman / foreman).
const shouldPrompt = ({ title, block, job, today }) =>
  PROMPT_TITLES.includes(clean(title)) && !!block && block.kind === "job" && !!job && !isCommercial(job) && !hasUpdateToday(job, today);

module.exports = { TZ, PROMPT_TITLES, denverDay, datedDay, hasUpdateToday, jobNoOf, findJob, phaseFor, isCommercial, shouldPrompt };
