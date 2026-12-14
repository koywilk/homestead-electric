// v802 — portal requests land on their job by themselves. Run: node scripts/gc-auto-apply-test.js
// Guards functions/gcAutoApply.js (pure), gcNotify.quietAuto and the gc_inbox
// copy's landed fields. Exit 0 = all pass.
"use strict";
const GA = require("../functions/gcAutoApply.js");
const GN = require("../functions/gcNotify.js");
const GP = require("../functions/gcPortal.js");

let failures = 0;
function t(name, cond, detail) {
  if (cond) console.log("  ok  " + name);
  else { failures++; console.error("  FAIL " + name + (detail ? " — " + detail : "")); }
}
const ctx = { nowIso: "2026-12-14T18:00:00.000Z", todayYmd: "2026-12-14" };
const clone = (x) => JSON.parse(JSON.stringify(x));
const apply = (job, fields) => ({ ...job, ...clone(fields) });
// Fields a portal request must NEVER write (Koy's rule: no stage, no rough / finish status).
const NEVER = ["roughStage", "finishStage", "roughStatus", "finishStatus", "stage", "status", "finishStartConfirmed", "matterportStatus", "qcStatus", "simproNo", "archived"];
const neverTouched = (p) => !Object.keys(p.fields || {}).some((k) => NEVER.includes(k));

const JOB = {
  name: "Cougar Moon", simproNo: "1402",
  roughStatus: "complete", roughStage: "100%", finishStatus: "inprogress", finishStage: "40%",
  finishProjectedStart: "", matterportStatusDate: "",
  roughQuestions: { upper: [], main: [{ id: "q1", question: "Fan in master?", answer: "", done: false }], basement: [] },
  finishQuestions: { upper: [], main: [], basement: [] },
  roughPunch: { main: { rooms: [], general: [], hotcheck: [] } },
  finishPunch: { main: { rooms: [], general: [{ id: "5", text: "old", done: false }], hotcheck: [] } },
  returnTrips: [{ id: "rt1", scope: "Trim garage", signedOff: false, rtStatus: "needs", rtScheduled: false }],
  planFiles: [], gcAsks: [{ id: "a1", text: "Cabinet plans", status: "open" }],
  roughInspectionResult: "", roughInspectionAttempts: [], roughInspectionItems: [],
};
const ATT = "https://firebasestorage.googleapis.com/v0/b/homestead-electric.firebasestorage.app/o/gc_uploads%2Fp1%2Fplan.pdf?alt=media&token=x";

// ── answer ──
let p = GA.planLand(JOB, { type: "answer", itemId: "q1", text: "Yes, 52 inch", by: "Terrance", gcLabel: "Robison" }, ctx);
t("answer lands on its question", p.land && p.fields.roughQuestions.main[0].answer === "Yes, 52 inch" && p.fields.roughQuestions.main[0].done === true && p.fields.roughQuestions.main[0].answeredVia === "gc");
t("answer keeps the other floors", Array.isArray(p.fields.roughQuestions.upper) && Array.isArray(p.fields.roughQuestions.basement));
t("answer never touches stage/status", neverTouched(p));
let j2 = apply(JOB, p.fields);
let u = GA.planUndo(j2, p.undo);
t("answer undo puts the question back open", !u.refused && u.fields.roughQuestions.main[0].answer === "" && u.fields.roughQuestions.main[0].done === false);
const edited = clone(j2); edited.roughQuestions.main[0].answer = "Crew changed it"; edited.roughQuestions.main[0].answeredVia = "crew";
t("answer undo refuses once the crew changed it", !!GA.planUndo(edited, p.undo).refused);
t("answer to a missing question waits", GA.planLand(JOB, { type: "answer", itemId: "zz", text: "x" }, ctx).land === false);

// ── punch ──
p = GA.planLand(JOB, { type: "punch", text: "Outlet behind fridge", by: "Terrance", gcLabel: "Robison" }, ctx);
t("item goes to finish punch once rough is done", p.land && p.fields.finishPunch.main.general.length === 2 && p.fields.finishPunch.main.general[1].fromGC === true);
t("item keeps the existing punch", p.fields.finishPunch.main.general[0].id === "5");
t("item never touches stage/status", neverTouched(p));
j2 = apply(JOB, p.fields);
u = GA.planUndo(j2, p.undo);
t("item undo takes only that item off", !u.refused && u.fields.finishPunch.main.general.length === 1 && u.fields.finishPunch.main.general[0].id === "5");
const ticked = clone(j2); ticked.finishPunch.main.general[1].done = true;
t("item undo refuses once it's checked off", !!GA.planUndo(ticked, p.undo).refused);
const doneJob = { ...JOB, finishStatus: "complete", finishStage: "100%" };
p = GA.planLand(doneJob, { type: "punch", text: "Chirping smoke detector" }, ctx);
t("past finish: a new return trip, not scheduled", p.land && p.fields.returnTrips.length === 2 && p.fields.returnTrips[1].rtScheduled === false && p.fields.returnTrips[1].needsSchedule === true && p.fields.returnTrips[1].rtStatus === "needs");
j2 = apply(doneJob, p.fields);
u = GA.planUndo(j2, p.undo);
t("new trip undo removes it while untouched", !u.refused && u.fields.returnTrips.length === 1);
const sched = clone(j2); sched.returnTrips[1].rtScheduled = true;
t("new trip undo refuses once scheduled", !!GA.planUndo(sched, p.undo).refused);

// ── dates ──
p = GA.planLand(JOB, { type: "date", itemId: "finish_start", dateIso: "2027-01-05", date: "Jan 5" }, ctx);
t("finish start lands when the job has none", p.land && p.fields.finishProjectedStart === "1/5/2027" && Object.keys(p.fields).length === 1);
t("date never touches stage/status", neverTouched(p));
u = GA.planUndo(apply(JOB, p.fields), p.undo);
t("date undo puts the blank back", !u.refused && u.fields.finishProjectedStart === "");
const hasDate = { ...JOB, finishProjectedStart: "1/2/2027" };
p = GA.planLand(hasDate, { type: "date", itemId: "finish_start", dateIso: "2027-01-05" }, ctx);
t("a job that already has another date: the GC's date wins (Koy 2026-12-14)", GA.REPLACE_EXISTING_DATES === true && p.land === true && p.fields.finishProjectedStart === "1/5/2027" && /was 1\/2\/2027/.test(p.summary));
t("replaceDates false still waits", GA.planLand(hasDate, { type: "date", itemId: "finish_start", dateIso: "2027-01-05" }, { ...ctx, replaceDates: false }).land === false);
p = GA.planLand(hasDate, { type: "date", itemId: "finish_start", dateIso: "2027-01-05" }, { ...ctx, replaceDates: true });
t("replaceDates: replaces and undo restores the old date", p.land && p.fields.finishProjectedStart === "1/5/2027" && GA.planUndo(apply(hasDate, p.fields), p.undo).fields.finishProjectedStart === "1/2/2027");
p = GA.planLand(JOB, { type: "date", itemId: "rt1", dateIso: "2026-12-18", timeNote: "AM", by: "Terrance" }, ctx);
t("return trip date: requested only, never scheduled", p.land && p.fields.returnTrips[0].gcRequestedDate === "12/18/2026" && p.fields.returnTrips[0].rtScheduled === false && !p.fields.returnTrips[0].scheduledDate);
u = GA.planUndo(apply(JOB, p.fields), p.undo);
t("return trip date undo clears it", !u.refused && !u.fields.returnTrips[0].gcRequestedDate && !("gcTimeNote" in u.fields.returnTrips[0]));
t("unreadable date waits", GA.planLand(JOB, { type: "date", itemId: "finish_start", date: "next week" }, ctx).land === false);
t("M/D with no year rolls to next year when past", GA.reqToMDY({ date: "1/3" }, "2026-12-14") === "1/3/2027" && GA.reqToMDY({ date: "12/20" }, "2026-12-14") === "12/20/2026");

// ── inspection ──
p = GA.planLand(JOB, { type: "inspection", inspWhich: "rough", inspResult: "fail", inspItems: ["GFCI missing", "Bond water heater"], by: "Terrance" }, ctx);
t("fail: result, one attempt marked no GC email, 2 items", p.land && p.fields.roughInspectionResult === "fail" && p.fields.roughInspectionAttempts.length === 1 && p.fields.roughInspectionAttempts[0].noGcEmail === true && p.fields.roughInspectionItems.length === 2);
t("fail never touches stage/status", neverTouched(p));
j2 = apply(JOB, p.fields);
u = GA.planUndo(j2, p.undo);
t("fail undo clears result, attempt and items", !u.refused && u.fields.roughInspectionResult === "" && u.fields.roughInspectionAttempts.length === 0 && u.fields.roughInspectionItems.length === 0);
const again = GA.planLand(j2, { type: "inspection", inspWhich: "rough", inspResult: "fail", inspItems: ["GFCI missing", "Label panel"] }, ctx);
t("fail again: no second attempt, only the new item", again.land && !again.fields.roughInspectionAttempts && again.fields.roughInspectionItems.length === 3);
p = GA.planLand(JOB, { type: "inspection", inspWhich: "final", inspResult: "pass" }, ctx);
t("pass: result + attempt", p.land && p.fields.finalInspectionResult === "pass" && p.fields.finalInspectionAttempts.length === 1);
t("pass on a passed job: nothing to write", GA.planLand({ ...JOB, finalInspectionResult: "pass" }, { type: "inspection", inspWhich: "final", inspResult: "pass" }, ctx).fields && Object.keys(GA.planLand({ ...JOB, finalInspectionResult: "pass" }, { type: "inspection", inspWhich: "final", inspResult: "pass" }, ctx).fields).length === 0);
p = GA.planLand(JOB, { type: "inspection", inspWhich: "rough", inspResult: "scheduled", dateIso: "2026-12-20" }, ctx);
t("scheduled: target date only", p.land && p.fields.fourWayTargetDate === "12/20/2026" && Object.keys(p.fields).length === 1);

// ── upload ──
p = GA.planLand(JOB, { type: "upload", itemId: "a1", attachments: [{ name: "plan.pdf", url: ATT, size: 900 }], by: "Penny", gcLabel: "CopperHAUS" }, ctx);
t("upload: file on Plans + ask answered", p.land && p.fields.planFiles.length === 1 && p.fields.planFiles[0].storagePath === "gc_uploads/p1/plan.pdf" && p.fields.gcAsks[0].status === "answered");
u = GA.planUndo(apply(JOB, p.fields), p.undo);
t("upload undo: file off, ask open again", !u.refused && u.fields.planFiles.length === 0 && u.fields.gcAsks[0].status === "open");
const evil = "https://firebasestorage.googleapis.com/v0/b/homestead-electric.firebasestorage.app/o/gc_uploads%2F..%2F..%2Fjobs%2Fx.pdf?alt=media";
p = GA.planLand(JOB, { type: "upload", attachments: [{ name: "x.pdf", url: evil }] }, ctx);
t("upload: a traversal path keeps no storagePath", p.land && p.fields.planFiles[0].storagePath === "");

// ── nothing to write / quotes / guards ──
p = GA.planLand(JOB, { type: "thread", text: "Hi" }, ctx);
t("message: lands with nothing to write", p.land && Object.keys(p.fields).length === 0 && p.undo.length === 0);
p = GA.planLand(null, { type: "markup", text: "Added 3 marks" }, ctx);
t("markup: lands with nothing to write", p.land && Object.keys(p.fields).length === 0);
p = GA.planLand(null, { type: "upload", jobId: "q2443", quoteNo: "2443", attachments: [{ name: "a.pdf", url: ATT }] }, ctx);
t("upload on a quote: nothing written, waits for the job", p.land && p.waitsForJob === true && Object.keys(p.fields).length === 0);
t("a carried quote request is a job request", GA.isQuoteReq({ jobId: "1796", quoteNo: "2443", carriedAt: "x" }) === false && GA.isQuoteReq({ jobId: "q2443" }) === true);
t("archived job: waits", GA.planLand({ ...JOB, archived: true }, { type: "punch", text: "x" }, ctx).land === false);
t("contact (roster) never lands", GA.planLand(JOB, { type: "contact" }, ctx).land === false);
t("nothing landed: undo refuses", !!GA.planUndo(JOB, []).refused);

// ── no email echo + crew copy ──
t("quietAuto: the landing write only", GN.quietAuto({ w: "a" }, { gc_auto: "gcauto-1", tab: "gcauto-1", w: "b" }) === true
  && GN.quietAuto({ w: "b" }, { gc_auto: "gcauto-1", tab: "phone-tab", w: "c" }) === false
  && GN.quietAuto({ w: "a" }, { tab: "x", w: "b" }) === false);
const inbox = GP.gcInboxDocFrom("r1", { type: "punch", jobId: "1", status: "applied", auto: { landedAt: ctx.nowIso, summary: "Added to the finish punch list", undo: [{ k: "punch" }] }, token: "SECRET", portalId: "P" });
t("crew copy: landedAt, summary, canUndo", inbox.landedAt === ctx.nowIso && inbox.autoSummary === "Added to the finish punch list" && inbox.canUndo === true);
t("crew copy: no undo material, no token", !("auto" in inbox) && !("undo" in inbox) && !("token" in inbox) && !JSON.stringify(inbox).includes("SECRET"));
const undone = GP.gcInboxDocFrom("r1", { type: "punch", jobId: "1", status: "new", auto: { landedAt: ctx.nowIso, undo: [{ k: "punch" }], undoneAt: "x", undoneBy: "Koy" } });
t("crew copy after Undo: waiting, no Undo", undone.status === "new" && undone.canUndo === false && undone.autoUndoneBy === "Koy");
t("crew copy of a carried request drops quoteNo", GP.gcInboxDocFrom("r2", { type: "upload", jobId: "1796", quoteNo: "2443", carriedAt: "x" }).quoteNo === "");

if (failures) { console.error("\ngc-auto-apply-test: " + failures + " failure(s)"); process.exit(1); }
console.log("\ngc-auto-apply-test: all passed");
