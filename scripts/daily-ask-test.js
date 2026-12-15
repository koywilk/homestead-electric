// scripts/daily-ask-test.js — Request update (src/dailyAsk.js). Runs in prebuild.
"use strict";
const assert = require("assert");
const A = require("../src/dailyAsk.js");
const N = require("../src/needShape.js");
let n = 0; const ok = (name, fn) => { fn(); n++; };

const now = new Date(2026, 11, 15, 14, 20);           // Dec 15, 2:20 PM local
const today = "2026-12-15";
const job = { id: "1787332775860", simproNo: "1443", name: "Koplin Residence - Mapleton", foreman: "Daegan Smith", lead: "Louis Hoffman",
  roughUpdates: [{ id: "a", date: "2026-12-12", text: "Pulled wire", addedBy: "Daegan Smith", createdAt: new Date(2026, 11, 12, 16).toISOString() }], finishUpdates: [] };

ok("ymd + date forms", () => { assert.strictEqual(A.ymdOf(now), today); assert.strictEqual(A.normYmd("12/5/2026"), "2026-12-05"); assert.strictEqual(A.normYmd("2026-12-05"), "2026-12-05"); assert.strictEqual(A.normYmd("x"), ""); });
ok("shows on every live job (v808); daily pick knows about today's update", () => {
  assert.strictEqual(A.showAsk(job), true); assert.strictEqual(A.postedToday(job, now), false);
  const j = { ...job, finishUpdates: [{ id: "b", date: today, text: "Trim out", addedBy: "Louis Hoffman", createdAt: new Date(2026, 11, 15, 9).toISOString() }] };
  assert.strictEqual(A.showAsk(j), true); assert.strictEqual(A.postedToday(j, now), true);
});
ok("old M/D/YYYY entry dated today counts", () => assert.strictEqual(A.postedOn({ roughUpdates: [{ date: "12/15/2026", text: "x" }] }, today), true));
ok("blank and deleted updates don't count", () => assert.strictEqual(A.postedOn({ roughUpdates: [{ date: today, text: " " }, { date: today, text: "x", deleted: true }] }, today), false));
ok("archived, quote, nobody -> hidden", () => {
  assert.strictEqual(A.showAsk({ ...job, archived: true }, now), false);
  assert.strictEqual(A.showAsk({ ...job, type: "quote" }, now), false);
  assert.strictEqual(A.showAsk({ ...job, foreman: "Unassigned", lead: "" }, now), false);
});
ok("people: foreman + lead, missing lead greyed, same person once", () => {
  assert.deepStrictEqual(A.peopleFor(job).map(p => [p.role, p.name]), [["foreman", "Daegan Smith"], ["lead", "Louis Hoffman"]]);
  assert.deepStrictEqual(A.peopleFor({ foreman: "Daegan Smith" }).map(p => p.name), ["Daegan Smith", ""]);
  assert.deepStrictEqual(A.peopleFor({ foreman: "Daegan Smith", lead: "daegan smith" }).map(p => p.name), ["Daegan Smith", ""]);
  assert.deepStrictEqual(A.peopleFor({ foreman: "Unassigned", lead: "Louis Hoffman" }).map(p => p.name), ["", "Louis Hoffman"]);
});
ok("the task: NeedShape.buildNeed + dailyAsk stamp, due today, job on it", () => {
  const iso = now.toISOString();
  const need = A.buildAsk(N.buildNeed, job, A.peopleFor(job)[0], "Koy Wilkinson", iso, now);
  assert.strictEqual(need.id, "need_dailyask_1787332775860_2026-12-15_foreman");
  assert.strictEqual(need.text, "Post a daily update on #1443 Koplin Residence - Mapleton");
  assert.strictEqual(need.kind, "task"); assert.strictEqual(need.status, "open");
  assert.strictEqual(need.assignedTo, "Daegan Smith"); assert.strictEqual(need.assignedBy, "Koy Wilkinson");
  assert.strictEqual(need.dueDate, today); assert.strictEqual(need.dueBucket, "tomorrow");
  assert.strictEqual(need.jobId, job.id); assert.strictEqual(need.jobName, job.name);
  assert.deepStrictEqual(need.dailyAsk, { jobId: job.id, role: "foreman", askedAt: iso, askedBy: "Koy Wilkinson", kind: "daily" });
  const keys = Object.keys(N.buildNeed({ kind: "task" }, "x", iso)).concat("dailyAsk").sort();
  assert.deepStrictEqual(Object.keys(need).sort(), keys);   // nothing but the app's task shape + the stamp
  assert.strictEqual(A.buildAsk(N.buildNeed, job, A.peopleFor(job)[1], "Koy", iso, now).id, "need_dailyask_1787332775860_2026-12-15_lead");
});
ok("closes on an update after the ask, not before", () => {
  const iso = now.toISOString();
  const need = A.buildAsk(N.buildNeed, job, A.peopleFor(job)[0], "Koy", iso, now);
  assert.deepStrictEqual(A.closeList([need], [job]), []);
  const after = { id: "c", date: today, text: "Hung devices", addedBy: "Daegan Smith", createdAt: new Date(2026, 11, 15, 15).toISOString() };
  const j2 = { ...job, roughUpdates: [after, ...job.roughUpdates] };
  const out = A.closeList([need], [j2]);
  assert.strictEqual(out.length, 1); assert.strictEqual(out[0].update.addedBy, "Daegan Smith");
  const before = { id: "d", date: today, text: "Morning", addedBy: "x", createdAt: new Date(2026, 11, 15, 8).toISOString() };
  assert.deepStrictEqual(A.closeList([need], [{ ...job, roughUpdates: [before] }]), []);
  assert.deepStrictEqual(A.closeList([{ ...need, status: "done" }], [j2]), []);
  assert.deepStrictEqual(A.closeList([need], []), []);
  assert.strictEqual(A.closeList([need], [{ ...job, roughUpdates: [{ date: "2026-12-16", text: "next day, no stamp" }] }]).length, 1);
});
ok("today's asks newest first, other jobs and voided left out", () => {
  const a = { id: 1, dailyAsk: { jobId: "J", askedAt: new Date(2026, 11, 15, 9).toISOString() } };
  const b = { id: 2, dailyAsk: { jobId: "J", askedAt: new Date(2026, 11, 15, 13).toISOString() } };
  const c = { id: 3, dailyAsk: { jobId: "K", askedAt: b.dailyAsk.askedAt } };
  const d = { id: 4, voided: true, dailyAsk: { jobId: "J", askedAt: b.dailyAsk.askedAt } };
  const e = { id: 5, dailyAsk: { jobId: "J", askedAt: new Date(2026, 11, 14, 9).toISOString() } };
  assert.deepStrictEqual(A.asksToday([a, b, c, d, e, { id: 6 }], "J", now).map(x => x.id), [2, 1]);
});
ok("GC ask: text, id, stamp; other ask: their words, hashed id, blank refused", () => {
  const iso = now.toISOString(), fm = A.peopleFor(job)[0];
  const g = A.buildAsk(N.buildNeed, job, fm, "Koy Wilkinson", iso, now, "gc");
  assert.strictEqual(g.text, "Get a status update from the GC on #1443 Koplin Residence - Mapleton");
  assert.strictEqual(g.id, "need_dailyask_1787332775860_2026-12-15_foreman_gc");
  assert.strictEqual(g.dailyAsk.kind, "gc"); assert.strictEqual(A.forText(g), "for a GC status update");
  const o = A.buildAsk(N.buildNeed, job, fm, "Koy", iso, now, "other", "  Send photos   of the panel ");
  assert.strictEqual(o.text, "Send photos of the panel (#1443 Koplin Residence - Mapleton)");
  assert.strictEqual(o.dailyAsk.other, "Send photos of the panel"); assert.strictEqual(A.forText(o), "for: Send photos of the panel");
  assert.ok(/^need_dailyask_1787332775860_2026-12-15_foreman_other_[0-9a-z]+$/.test(o.id));
  assert.strictEqual(A.buildAsk(N.buildNeed, job, fm, "Koy", iso, now, "other", "send photos of the PANEL").id, o.id);   // same ask, one doc
  assert.notStrictEqual(A.buildAsk(N.buildNeed, job, fm, "Koy", iso, now, "other", "Call the inspector").id, o.id);
  assert.strictEqual(A.buildAsk(N.buildNeed, job, fm, "Koy", iso, now, "other", "   "), null);
  assert.strictEqual(A.kindOf({ dailyAsk: { jobId: "x" } }), "daily");   // pre-v808 docs read as daily
  assert.strictEqual(A.forText({ dailyAsk: {} }), "for a daily update");
});
ok("GC ask closes on a status update or GC note after the ask, not the asker's own, not change/snooze/archived", () => {
  const iso = now.toISOString();
  const g = A.buildAsk(N.buildNeed, job, A.peopleFor(job)[0], "Koy Wilkinson", iso, now, "gc");
  const later = new Date(2026, 11, 15, 15).toISOString(), earlier = new Date(2026, 11, 15, 9).toISOString();
  const close = (patch) => A.closeList([g], [{ ...job, ...patch }]);
  assert.deepStrictEqual(close({}), []);
  assert.strictEqual(close({ statusUpdate: "Framing done", statusUpdateBy: "Daegan Smith", statusUpdateAt: later })[0].update.addedBy, "Daegan Smith");
  assert.deepStrictEqual(close({ statusUpdate: "Framing done", statusUpdateBy: "Daegan Smith", statusUpdateAt: earlier }), []);
  assert.deepStrictEqual(close({ statusUpdate: "Called them", statusUpdateBy: "Koy", statusUpdateAt: later }), []);   // the asker himself
  assert.deepStrictEqual(close({ statusUpdate: "", statusUpdateBy: "Daegan Smith", statusUpdateAt: later }), []);
  ["note", "contact", "request", "check"].forEach(kind =>
    assert.strictEqual(close({ gcLog: [{ id: "1", kind, at: later, by: "Louis Hoffman", text: "x" }] }).length, 1, kind));
  ["change", "snooze"].forEach(kind => assert.deepStrictEqual(close({ gcLog: [{ id: "1", kind, at: later, by: "Louis Hoffman", text: "x" }] }), [], kind));
  assert.deepStrictEqual(close({ gcLog: [{ id: "1", kind: "note", at: later, by: "Louis Hoffman", text: "x", archived: true }] }), []);
  assert.deepStrictEqual(close({ roughUpdates: [{ date: today, text: "daily", addedBy: "Daegan Smith", createdAt: later }] }), []);   // a daily update doesn't answer a GC ask
});
ok("something else never closes on its own; daily ignores GC notes", () => {
  const iso = now.toISOString(), later = new Date(2026, 11, 15, 15).toISOString();
  const o = A.buildAsk(N.buildNeed, job, A.peopleFor(job)[0], "Koy", iso, now, "other", "Send photos");
  const d = A.buildAsk(N.buildNeed, job, A.peopleFor(job)[0], "Koy", iso, now, "daily");
  const busy = { ...job, statusUpdate: "x", statusUpdateBy: "Daegan Smith", statusUpdateAt: later, gcLog: [{ id: "1", kind: "note", at: later, by: "Daegan Smith", text: "x" }],
    roughUpdates: [{ date: today, text: "daily", addedBy: "Daegan Smith", createdAt: later }] };
  assert.deepStrictEqual(A.closeList([o], [busy]), []);
  assert.deepStrictEqual(A.closeList([d], [{ ...busy, roughUpdates: [] }]), []);
  assert.strictEqual(A.closeList([d], [busy]).length, 1);
});
console.log(`daily-ask-test: ${n} checks passed`);
