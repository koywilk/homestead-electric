// jobsBackup.js — keeps the `hejobs_backup` localStorage copy small.
//
// WHY THIS EXISTS (v720, 2026-12-03)
// -----------------------------------
// localStorage holds about 5 MB per site (about 2.5 million characters on an
// iPhone). `hejobs_backup` was written as a FULL copy of every job on every
// snapshot, and one job at a time on every save. The full copy stopped fitting
// long ago (159 jobs are ~28 MB in Firestore's own cache), so that write failed
// silently — but the one-job-at-a-time writes kept succeeding and filled the box
// to the brim. Firestore's multi-tab manager keeps its own small notes in the
// same box; when ITS write hit the quota the SDK crashed ("INTERNAL ASSERTION
// FAILED: Unexpected state") and the tab silently stopped syncing (Koy's Chrome,
// 2026-12-03). A full box also makes the `he_pending_patches` mirror fail, which
// is the offline-edit protection itself.
//
// WHAT THE BACKUP IS STILL FOR
// ----------------------------
// One thing only: the full local copy of a job whose edit has NOT reached the
// server yet, so the edit is on screen after a restart while the durable patch
// queue (`he_pending_patches`) replays it. Firestore's IndexedDB cache already
// holds every synced job, so a synced job needs no second copy here.
//
// So: the backup keeps ONLY jobs with an unsynced edit, and never more than
// MAX_CHARS. Every function here is pure or takes the storage object as an
// argument, so scripts/jobs-backup-test.js runs the real code.
"use strict";

const KEY = "hejobs_backup";
const PENDING_KEY = "he_pending_patches";
// 1,000,000 characters = 2 MB of the ~5 MB box (strings are stored 2 bytes per
// character). Leaves room for Firestore's notes and the pending-patch mirror
// even on an iPhone.
const MAX_CHARS = 1000000;

// Job ids that have a durable unsynced patch in ANY tab's slot.
// Returns null when the queue cannot be read — callers must then NOT prune
// (unknown is not the same as "nothing pending").
function pendingJobIds(storage) {
  let raw;
  try { raw = storage.getItem(PENDING_KEY); } catch (e) { return null; }
  if (!raw) return {};
  let all;
  try { all = JSON.parse(raw); } catch (e) { return null; }
  if (!all || typeof all !== "object") return null;
  const ids = {};
  Object.keys(all).forEach((tab) => {
    const patches = (all[tab] && all[tab].patches) || {};
    Object.keys(patches).forEach((jid) => {
      if (patches[jid] && Object.keys(patches[jid]).length > 0) ids[jid] = true;
    });
  });
  return ids;
}

// Pure. Returns the list to store.
//   keepIds     — when given, drop every job not in it (synced jobs).
//   priorityIds — when over the size cap, these are dropped LAST.
//   mustKeepId  — never dropped for size (the job being saved right now).
// Over the cap, the oldest entries go first (saves append, so oldest = first).
function pruneList(list, opts) {
  const o = opts || {};
  const max = o.maxChars || MAX_CHARS;
  const pri = o.priorityIds || {};
  let out = (Array.isArray(list) ? list : []).filter((j) => j && j.id);
  if (o.keepIds) out = out.filter((j) => o.keepIds[j.id] || j.id === o.mustKeepId);
  const size = (arr) => JSON.stringify(arr).length;
  while (out.length > 0 && size(out) > max) {
    let i = out.findIndex((j) => j.id !== o.mustKeepId && !pri[j.id]);
    if (i < 0) i = out.findIndex((j) => j.id !== o.mustKeepId);
    if (i < 0) break;                 // only the must-keep job is left
    out = out.slice(0, i).concat(out.slice(i + 1));
  }
  return out;
}

function readList(storage) {
  try {
    const p = JSON.parse(storage.getItem(KEY) || "[]");
    return Array.isArray(p) ? p : [];
  } catch (e) { return []; }
}

function writeList(storage, list) {
  try {
    if (!list.length) { storage.removeItem(KEY); return true; }
    const s = JSON.stringify(list);
    if (s.length > MAX_CHARS) return false;   // one job alone is over the cap: leave the box as it is
    storage.setItem(KEY, s);
    return true;
  } catch (e) { return false; }
}

// Drop every job that has no unsynced edit. `extraKeepIds` = this tab's own
// in-flight job ids (save timers + in-memory queue). Does nothing when the
// pending queue cannot be read. Returns how many jobs are left, or -1 if skipped.
function prune(storage, extraKeepIds) {
  try {
    if (storage.getItem(KEY) == null) return 0;
    const pending = pendingJobIds(storage);
    if (pending === null) return -1;
    const keep = Object.assign({}, pending, extraKeepIds || {});
    const cur = readList(storage);
    const next = pruneList(cur, { keepIds: keep, priorityIds: keep });
    if (next.length === cur.length && cur.length > 0 && JSON.stringify(cur).length <= MAX_CHARS) return cur.length;
    writeList(storage, next);
    return next.length;
  } catch (e) { return -1; }
}

// Save path: put this job's full local copy in the backup. Same as the old
// `cur.filter(j => j.id !== job.id).concat(job)`, plus the size cap.
function upsert(storage, job) {
  try {
    if (!job || !job.id) return false;
    const cur = readList(storage).filter((j) => j && j.id !== job.id).concat(job);
    const next = pruneList(cur, { priorityIds: pendingJobIds(storage) || {}, mustKeepId: job.id });
    if (writeList(storage, next)) return true;
    // Could not store this job (it alone is over the cap, or the box is full).
    // Never leave an OLDER copy of it behind: a stale seed is worse than none.
    writeList(storage, next.filter((j) => j.id !== job.id));
    return false;
  } catch (e) { return false; }
}

function remove(storage, jobId) {
  try {
    if (storage.getItem(KEY) == null) return;
    writeList(storage, readList(storage).filter((j) => j && j.id !== jobId));
  } catch (e) {}
}

// Total characters stored, and the biggest keys — for the startup warning.
function usage(storage) {
  const rows = [];
  let total = 0;
  try {
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      const n = (k || "").length + ((storage.getItem(k) || "").length);
      total += n;
      rows.push([k, n]);
    }
  } catch (e) {}
  rows.sort((a, b) => b[1] - a[1]);
  return { total, top: rows.slice(0, 5) };
}

// True for the two errors that mean the Firestore client in this tab is dead:
// the SDK's own fatal assertion, or a quota failure on one of ITS storage keys.
function isFirestoreFatal(message, name) {
  const m = String(message || "");
  if (/FIRESTORE[^\n]*INTERNAL ASSERTION FAILED/i.test(m)) return true;
  if ((name === "QuotaExceededError" || /QuotaExceededError|exceeded the quota/i.test(m)) && /firestore_/.test(m)) return true;
  return false;
}

module.exports = { KEY, PENDING_KEY, MAX_CHARS, pendingJobIds, pruneList, prune, upsert, remove, usage, isFirestoreFatal };
