#!/usr/bin/env node
/* jobs-backup-test.js — gate for the localStorage quota fix (v720, 2026-12-03).
 *
 * Why: `hejobs_backup` filled the browser's ~5 MB localStorage until Firestore's
 * own write hit the quota and the SDK crashed for the whole tab (Koy's Chrome,
 * 2026-12-03). src/jobsBackup.js now keeps only jobs with an unsynced edit and
 * caps the size. This proves, on the real code:
 *   - a job with an unsynced edit is NEVER dropped by a prune,
 *   - synced jobs are dropped,
 *   - an unreadable pending queue means "do not prune",
 *   - the size cap holds and drops unprotected jobs first,
 *   - App.js no longer writes the full job list and prunes before Firestore starts.
 */
"use strict";
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const B = require("../src/jobsBackup.js");

let n = 0, failed = 0;
const check = (label, fn) => { try { fn(); n++; console.log("  ok  " + label); } catch (e) { failed++; console.error("  FAIL " + label + "\n       " + (e && e.message)); } };

// A localStorage stand-in with a real character quota.
const mkStore = (quota) => {
  const m = new Map();
  const used = () => { let t = 0; m.forEach((v, k) => { t += k.length + v.length; }); return t; };
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => {
      v = String(v);
      const next = used() - (m.has(k) ? k.length + m.get(k).length : 0) + k.length + v.length;
      if (quota && next > quota) { const e = new Error("exceeded the quota"); e.name = "QuotaExceededError"; throw e; }
      m.set(k, v);
    },
    removeItem: (k) => { m.delete(k); },
    key: (i) => Array.from(m.keys())[i],
    get length() { return m.size; },
    used,
  };
};
const job = (id, chars) => ({ id, name: "Job " + id, blob: "x".repeat(chars || 10) });
const pend = (st, slots) => st.setItem(B.PENDING_KEY, JSON.stringify(slots));
const ids = (st) => JSON.parse(st.getItem(B.KEY) || "[]").map((j) => j.id);

check("pendingJobIds reads every tab's slot, skips empty patches", () => {
  const st = mkStore();
  pend(st, { tab_a: { at: 1, patches: { j1: { roughPunch: [] }, j9: {} } }, tab_b: { at: 2, patches: { j2: { notes: "x" } } } });
  assert.deepStrictEqual(B.pendingJobIds(st), { j1: true, j2: true });
});
check("pendingJobIds: no queue = nothing pending; corrupt queue = unknown (null)", () => {
  const st = mkStore();
  assert.deepStrictEqual(B.pendingJobIds(st), {});
  st.setItem(B.PENDING_KEY, "{not json");
  assert.strictEqual(B.pendingJobIds(st), null);
});
check("prune drops synced jobs and keeps every job with an unsynced edit", () => {
  const st = mkStore();
  st.setItem(B.KEY, JSON.stringify([job("j1"), job("j2"), job("j3"), job("j4")]));
  pend(st, { tab_a: { at: 1, patches: { j2: { notes: "offline edit" } } } });
  B.prune(st, { j4: true });           // j4 = this tab's in-flight save
  assert.deepStrictEqual(ids(st), ["j2", "j4"]);
});
check("prune leaves the kept job's full copy byte-for-byte", () => {
  const st = mkStore();
  const mine = { id: "j2", name: "Miller", roughPunch: [{ id: "p1", text: "fix box", done: false }], nested: { a: [1, 2, 3] } };
  st.setItem(B.KEY, JSON.stringify([job("j1"), mine]));
  pend(st, { t: { at: 1, patches: { j2: { roughPunch: mine.roughPunch } } } });
  B.prune(st);
  assert.deepStrictEqual(JSON.parse(st.getItem(B.KEY)), [mine]);
});
check("prune with nothing pending removes the key entirely", () => {
  const st = mkStore();
  st.setItem(B.KEY, JSON.stringify([job("j1"), job("j2")]));
  assert.strictEqual(B.prune(st), 0);
  assert.strictEqual(st.getItem(B.KEY), null);
});
check("prune does NOTHING when the pending queue is unreadable", () => {
  const st = mkStore();
  const before = JSON.stringify([job("j1"), job("j2")]);
  st.setItem(B.KEY, before);
  st.setItem(B.PENDING_KEY, "{not json");
  assert.strictEqual(B.prune(st), -1);
  assert.strictEqual(st.getItem(B.KEY), before);
});
check("prune works on a FULL box (shrinking never needs free space)", () => {
  const st = mkStore();
  st.setItem(B.KEY, JSON.stringify([job("j1", 4000), job("j2", 4000), job("j3", 50)]));
  pend(st, { t: { at: 1, patches: { j3: { notes: "x" } } } });
  const full = mkStore(st.used());      // quota = exactly what is stored now
  full.setItem(B.KEY, st.getItem(B.KEY)); full.setItem(B.PENDING_KEY, st.getItem(B.PENDING_KEY));
  B.prune(full);
  assert.deepStrictEqual(ids(full), ["j3"]);
});
check("upsert replaces the same job, appends a new one (old behaviour)", () => {
  const st = mkStore();
  B.upsert(st, job("j1")); B.upsert(st, job("j2")); B.upsert(st, { id: "j1", name: "edited" });
  assert.deepStrictEqual(ids(st), ["j2", "j1"]);
  assert.strictEqual(JSON.parse(st.getItem(B.KEY))[1].name, "edited");
});
check("upsert holds the size cap; drops unprotected jobs before pending ones", () => {
  const st = mkStore();
  const big = Math.floor(B.MAX_CHARS / 3);
  pend(st, { t: { at: 1, patches: { old_pending: { notes: "x" } } } });
  B.upsert(st, job("old_pending", big));
  B.upsert(st, job("old_synced", big));
  B.upsert(st, job("new", big));        // 3 x 1/3 + overhead > cap
  assert.ok(st.getItem(B.KEY).length <= B.MAX_CHARS, "over the cap");
  assert.deepStrictEqual(ids(st), ["old_pending", "new"]);
});
check("upsert of a job that alone exceeds the cap stores nothing stale", () => {
  const st = mkStore();
  B.upsert(st, { id: "huge", v: 1 });
  assert.strictEqual(B.upsert(st, { id: "huge", v: 2, blob: "x".repeat(B.MAX_CHARS + 10) }), false);
  assert.deepStrictEqual(ids(st), []);  // the old v1 copy must not be left behind
});
check("upsert never throws on a full box", () => {
  const st = mkStore(200);
  assert.strictEqual(B.upsert(st, job("j1", 5000)), false);
});
check("remove drops one job", () => {
  const st = mkStore();
  B.upsert(st, job("j1")); B.upsert(st, job("j2")); B.remove(st, "j1");
  assert.deepStrictEqual(ids(st), ["j2"]);
});
check("isFirestoreFatal matches the two real console errors from 2026-12-03 and nothing ordinary", () => {
  assert.ok(B.isFirestoreFatal("Uncaught Error: FIRESTORE (10.14.1) INTERNAL ASSERTION FAILED: Unexpected state"));
  assert.ok(B.isFirestoreFatal("Failed to execute 'setItem' on 'Storage': Setting the value of 'firestore_targets_firestore/[DEFAULT]/homestead-electric/_668' exceeded the quota.", "QuotaExceededError"));
  assert.ok(!B.isFirestoreFatal("Failed to execute 'setItem' on 'Storage': Setting the value of 'he_taDraft_x' exceeded the quota.", "QuotaExceededError"));
  assert.ok(!B.isFirestoreFatal("Missing or insufficient permissions."));
  assert.ok(!B.isFirestoreFatal("ResizeObserver loop limit exceeded"));
  assert.ok(!B.isFirestoreFatal(undefined));
});

// ── App.js wiring ──
const app = fs.readFileSync(path.join(__dirname, "..", "src", "App.js"), "utf8");
check("App.js no longer writes the full job list to the backup", () => {
  assert.ok(!/setItem\(\s*['"]hejobs_backup['"]/.test(app), "a direct hejobs_backup setItem is back — use JobsBackup.upsert");
});
check("App.js prunes the backup BEFORE Firestore starts", () => {
  const a = app.indexOf("JobsBackup.prune(localStorage);"), b = app.indexOf("initializeFirestore(firebaseApp");
  assert.ok(a > 0 && b > 0 && a < b);
});
check("both save paths and the delete path go through the helper", () => {
  assert.strictEqual((app.match(/JobsBackup\.upsert\(localStorage, job\)/g) || []).length, 2);
  assert.strictEqual((app.match(/JobsBackup\.remove\(localStorage, jobId\)/g) || []).length, 1);
});
check("a dead Firestore client mirrors the unsynced queue and shows the bar", () => {
  assert.ok(app.includes('addEventListener("he-fs-fatal", onFatal)'));
  assert.ok(app.includes("heOnFirestoreFatal("));
});

console.log(failed ? `\njobs-backup-test: ${failed} FAILED` : `\njobs-backup-test: ${n} checks passed`);
process.exit(failed ? 1 : 0);
