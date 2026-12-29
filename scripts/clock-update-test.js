// scripts/clock-update-test.js — src/clockUpdate.js, the "No daily update today" pop-up at Stop (v819).
// Run: node scripts/clock-update-test.js (in prebuild).
"use strict";
const assert = require("assert");
const CU = require("../src/clockUpdate.js");
let n = 0;
const t = (name, fn) => { try { fn(); n++; } catch (e) { console.error("FAIL " + name); throw e; } };

const today = "2026-12-13";
const job = (extra) => ({ id: "j1", simproNo: "1443", name: "Koplin Residence - Mapleton", roughUpdates: [], finishUpdates: [], ...extra });
const block = { kind: "job", jobNo: "1443", jobName: "Koplin Residence - Mapleton", ccName: "Rough In" };

t("Denver day", () => {
  assert.strictEqual(CU.denverDay(new Date("2026-12-14T05:30:00Z")), "2026-12-13");   // 10:30 PM in Denver
  assert.strictEqual(CU.datedDay("12/3/2026"), "2026-12-03");
  assert.strictEqual(CU.datedDay("2026-12-3"), "2026-12-03");
  assert.strictEqual(CU.datedDay("Dec 3"), "");
});
t("an update saved or dated today counts, rough or finish", () => {
  assert.ok(!CU.hasUpdateToday(job(), today));
  assert.ok(CU.hasUpdateToday(job({ roughUpdates: [{ date: "2026-12-13", text: "x" }] }), today));
  assert.ok(CU.hasUpdateToday(job({ finishUpdates: [{ date: "12/13/2026", text: "x" }] }), today));
  assert.ok(CU.hasUpdateToday(job({ roughUpdates: [{ date: "2026-12-12", createdAt: "2026-12-13T20:00:00Z" }] }), today));
  assert.ok(!CU.hasUpdateToday(job({ roughUpdates: [{ date: "2026-12-12", createdAt: "2026-12-13T03:00:00Z" }] }), today));   // 8 PM on the 12th in Denver
  assert.ok(!CU.hasUpdateToday(job({ roughUpdates: [null, { text: "no date" }] }), today));
});
t("leads, jr. foremen and foremen get it; crew don't", () => {
  ["lead", "jrforeman", "foreman"].forEach(title => assert.ok(CU.shouldPrompt({ title, block, job: job(), today }), title));
  ["crew", "admin", "", undefined].forEach(title => assert.ok(!CU.shouldPrompt({ title, block, job: job(), today }), String(title)));
});
t("not for activities, a job with an update, a commercial job or a job not in the app", () => {
  assert.ok(!CU.shouldPrompt({ title: "foreman", block: { kind: "activity", activity: "Shop" }, job: job(), today }));
  assert.ok(!CU.shouldPrompt({ title: "foreman", block, job: job({ roughUpdates: [{ date: today }] }), today }));
  assert.ok(!CU.shouldPrompt({ title: "foreman", block, job: job({ division: "commercial" }), today }));
  assert.ok(!CU.shouldPrompt({ title: "foreman", block, job: null, today }));
});
t("finds the app's job by number, never a quote or a deleted job", () => {
  const jobs = [{ id: "q", type: "quote", simproNo: "1443" }, { id: "d", deleted: true, simproNo: "1443" }, job()];
  assert.strictEqual(CU.findJob(jobs, "1443").id, "j1");
  assert.strictEqual(CU.findJob(jobs, " 1443 ").id, "j1");
  assert.strictEqual(CU.findJob(jobs, "9999"), null);
  assert.strictEqual(CU.findJob(jobs, ""), null);
});
t("rough or finish from the cost center, then the job", () => {
  assert.strictEqual(CU.phaseFor({ ccName: "Base Finish" }, job()), "finish");
  assert.strictEqual(CU.phaseFor({ ccName: "Trim Out" }, job()), "finish");
  assert.strictEqual(CU.phaseFor({ ccName: "Rough In" }, job({ finishStage: "40" })), "rough");
  assert.strictEqual(CU.phaseFor({ ccName: "CO #3 Pool lights" }, job({ finishStage: "40" })), "finish");
  assert.strictEqual(CU.phaseFor({ ccName: "CO #3 Pool lights" }, job()), "rough");
});
console.log(`clock-update-test: ${n} checks passed`);
