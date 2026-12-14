"use strict";
// v802 (Koy 2026-12-14): "any info or anything submitted by the GC or designers
// should just go straight to the job, and we can move it from there if we want
// to. But I don't want to be having to go through and do this all and approve
// it all manually."
//
// PURE planner for a portal request landing on its job by itself. It writes
// exactly what the app's Apply / Accept button wrote (src/App.js _gcPlanApply,
// _gcApplyDatePatch, _gcApplyInspection, _gcApplyUpload): answers on their
// question, items on the rough / finish punch (or a new return trip past
// finish), dates on the date field, inspections on the inspection fields, files
// on Plans. NEVER a stage, a rough / finish status, a phase status, a trip's
// scheduled flags, or anything in Simpro.
//
// planLand(job, req, ctx) → { land:false, reason } | { land:true, fields, summary, undo:[steps] }
//   fields = top-level job.data fields to write ({} for a request with nothing
//   to put on the job, like a message).
// planUndo(job, undo) → { refused } | { fields, summary }
//   Takes back exactly what landed, item by item, and refuses when someone has
//   changed that item since (then it's fixed on the job by hand).
//
// No Firestore here: functions/index.js does the transaction; scripts/
// gc-auto-apply-test.js drives these with fixtures.

const ZONES = ["upper", "main", "basement"];
const QFIELDS = ["roughQuestions", "finishQuestions"];
// Koy, 2026-12-14: "GC's word should always trump our date, I think." A date the
// job already has is replaced; the old one is kept in the undo, so Undo puts it back.
const REPLACE_EXISTING_DATES = true;

const arr = (v) => (Array.isArray(v) ? v : []);
const str = (v) => String(v == null ? "" : v);
const same = (a, b) => JSON.stringify(a == null ? null : a) === JSON.stringify(b == null ? null : b);

// "M/D/YYYY" in Denver for a request's date (the app's _gcReqToMDY).
function reqToMDY(r, todayYmd) {
  const iso = str(r && r.dateIso).trim();
  let m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) {
    const y = +m[1], mo = +m[2], d = +m[3];
    const dt = new Date(Date.UTC(y, mo - 1, d));
    if (dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d) return mo + "/" + d + "/" + y;
  }
  m = str(r && r.date).match(/(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?/);
  if (!m) return "";
  const mo = +m[1], d = +m[2]; let y = m[3] ? +m[3] : 0; if (y && y < 100) y += 2000;
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return "";
  const t = str(todayYmd).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!y) {
    y = t ? +t[1] : new Date().getUTCFullYear();
    if (t && (mo < +t[2] || (mo === +t[2] && d < +t[3]))) y += 1;
  }
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return "";
  return mo + "/" + d + "/" + y;
}
const ymdToMDY = (ymd) => { const m = str(ymd).match(/^(\d{4})-(\d{2})-(\d{2})$/); return m ? (+m[2]) + "/" + (+m[3]) + "/" + m[1] : ""; };

// The app's id for a new item: a fresh number that isn't taken on the list.
function newId(nowMs, taken) {
  const t = new Set(arr(taken).map(String));
  let id = Math.floor(Number(nowMs) || Date.now());
  while (t.has(String(id))) id += 1;
  return String(id);
}

// Contractor attachments → the app's photo shape (_gcPhotosOf, same path guard).
function photosOf(r, nowMs) {
  let n = 0;
  return arr(r && r.attachments).filter((a) => a && typeof a.url === "string" && /^https:\/\//.test(a.url)).map((a) => {
    const m = str(a.url).match(/\/o\/([^?]+)/);
    const nm = str(a.name) || "file";
    let raw = "";
    try { raw = m ? decodeURIComponent(m[1]) : ""; } catch (e) { raw = ""; }
    const safePath = (/^gc_uploads\/[^/]/.test(raw) && raw.split("/").every((seg) => seg !== ".." && seg !== ".")) ? raw : "";
    n += 1;
    return { id: "gc" + Math.floor(Number(nowMs) || 0) + "_" + n, name: nm, url: a.url, storagePath: safePath,
      type: /\.jpe?g$/i.test(nm) ? "image/jpeg" : /\.png$/i.test(nm) ? "image/png" : /\.pdf$/i.test(nm) ? "application/pdf" : "",
      ...(Number(a.size) > 0 ? { size: Number(a.size) } : {}) };
  });
}

function whoOf(r) {
  const by = str(r && r.by).trim(), lb = str(r && r.gcLabel).trim();
  return by ? (lb ? by + " · " + lb : by) : (lb || "Contractor");
}

// Where a contractor-added item belongs (_gcPunchDestination).
function punchDestination(j) {
  const roughDone = j.roughStatus === "complete" || j.roughStage === "100%";
  const finishDone = j.finishStatus === "complete" || j.finishStage === "100%";
  if (j.quickJob) return roughDone ? "rt" : "rough";
  if (roughDone && finishDone) return "rt";
  if (roughDone) return "finish";
  return "rough";
}

// A request still on a quote that isn't signed yet. Once gcCarryQuoteRequests moves it onto its job
// (carriedAt / fromQuote), it is a job request even though it keeps its quoteNo.
const isQuoteReq = (r) => /^q\d{1,9}$/.test(str(r && r.jobId)) || (/^\d{1,9}$/.test(str(r && r.quoteNo)) && !(r && (r.carriedAt || r.fromQuote)));
const NO_WRITE = { thread: "Message is on the job's GC Requests tab", file: "File link is on the job's GC Requests tab", rsvp: "Reply is on the job's GC Requests tab", markup: "Their marks are on the live plan" };

// One date field: lands when empty (or already that date); when the job has
// another date it waits for Accept unless REPLACE_EXISTING_DATES.
function dateField(job, field, mdy, label, opts) {
  const cur = str(job[field]).trim();
  if (cur === mdy) return { land: true, fields: {}, summary: label + " already " + mdy, undo: [] };
  const replace = opts && typeof opts.replaceDates === "boolean" ? opts.replaceDates : REPLACE_EXISTING_DATES;
  if (cur && !replace) return { land: false, reason: "The job already has " + label.toLowerCase() + " " + cur + ". Accept to change it to " + mdy + "." };
  return { land: true, fields: { [field]: mdy }, summary: label + " set to " + mdy + (cur ? " (was " + cur + ")" : ""), undo: [{ k: "field", field, prev: cur, value: mdy }] };
}

function planDate(job, r, ctx) {
  const mdy = reqToMDY(r, ctx.todayYmd);
  if (!mdy) return { land: false, reason: "Couldn't read a date from \"" + str(r.date) + "\". Set it on the job by hand." };
  const id = str(r.itemId);
  const note = str(r.timeNote).trim();
  if (id === "finish_start") return dateField(job, "finishProjectedStart", mdy, "Finish projected start", ctx);
  if (id === "matterport") return dateField(job, "matterportStatusDate", mdy, "Matterport date", ctx);
  const trips = arr(job.returnTrips);
  const idx = trips.findIndex((t) => t && str(t.id) === id);
  if (idx < 0) return { land: false, reason: "That return trip is no longer on the job." };
  const t = trips[idx];
  if (t.signedOff || t.rtStatus === "complete") return { land: false, reason: "That return trip was already completed" + (t.signedOffDate ? " on " + t.signedOffDate : "") + "." };
  const prev = { gcRequestedDate: t.gcRequestedDate || "", gcRequestedAt: t.gcRequestedAt || "", gcRequestedBy: t.gcRequestedBy || "", gcTimeNote: t.gcTimeNote || "" };
  const next = trips.slice();
  next[idx] = { ...t, gcRequestedDate: mdy, gcRequestedAt: ctx.nowIso, gcRequestedBy: whoOf(r), ...(note ? { gcTimeNote: note } : {}) };
  return { land: true, fields: { returnTrips: next }, summary: "Requested date " + mdy + " added to the return trip (not scheduled yet)" + (note ? " · " + note : ""),
    undo: [{ k: "rtDate", tripId: str(t.id), prev, value: mdy }] };
}

function planInspection(job, r, ctx) {
  const W = r.inspWhich === "final" ? "final" : r.inspWhich === "rough" ? "rough" : "";
  if (!W) return { land: false, reason: "No inspection is named on this." };
  const name = W === "final" ? "Final inspection" : "Rough (4-way) inspection";
  const R = W + "InspectionResult";
  const A = W + "InspectionAttempts";
  const I = W + "InspectionItems";
  const T = W === "final" ? "finalInspectionTargetDate" : "fourWayTargetDate";
  const REP = W + "InspectionReports";
  const photos = photosOf(r, Date.parse(ctx.nowIso));
  const withReports = (fields, undo) => {
    if (!photos.length) return { fields, undo };
    return { fields: { ...fields, [REP]: arr(job[REP]).concat(photos) }, undo: undo.concat([{ k: "listAdd", field: REP, ids: photos.map((p) => p.id) }]) };
  };
  if (r.inspResult === "scheduled") {
    const mdy = reqToMDY(r, ctx.todayYmd);
    if (!mdy) return { land: false, reason: "Couldn't read a date from \"" + str(r.date) + "\". Set it on the job by hand." };
    const d = dateField(job, T, mdy, name + " date", ctx);
    if (!d.land) return d;
    const w = withReports(d.fields, d.undo);
    return { land: true, fields: w.fields, summary: d.summary, undo: w.undo };
  }
  if (r.inspResult === "pass" || r.inspResult === "fail") {
    const res = r.inspResult;
    const have = arr(job[I]);
    let items = have, addedIds = [];
    if (res === "fail") {
      const seen = new Set(have.filter((x) => x && !x.done).map((x) => str(x.text).trim().toLowerCase()));
      const taken = have.map((x) => x && x.id);
      const add = [];
      arr(r.inspItems).map((t) => str(t).trim()).filter(Boolean).forEach((t) => {
        if (seen.has(t.toLowerCase())) return;
        seen.add(t.toLowerCase());
        const id = newId(Date.parse(ctx.nowIso), taken.concat(add.map((x) => x.id)));
        add.push({ id, text: t, done: false, fromGC: true, addedBy: whoOf(r) });
      });
      items = have.concat(add); addedIds = add.map((x) => x.id);
    }
    const fields = {}, undo = [];
    if (addedIds.length) { fields[I] = items; undo.push({ k: "listAdd", field: I, ids: addedIds }); }
    let summary;
    if (job[R] === res) {
      summary = name + " already reads " + (res === "pass" ? "passed" : "failed") + (res === "fail" ? "; " + addedIds.length + " new failed item" + (addedIds.length === 1 ? "" : "s") : "");
    } else {
      const attId = newId(Date.parse(ctx.nowIso), arr(job[A]).map((x) => x && x.id));
      const att = { id: attId, date: ymdToMDY(ctx.todayYmd), result: res, items: items.map((x) => ({ text: str(x && x.text) })), by: whoOf(r), fromGC: true, ...(res === "fail" ? { noGcEmail: true } : {}) };
      const list = arr(job[A]);
      fields[R] = res;
      fields[A] = list.concat([att]);
      undo.push({ k: "field", field: R, prev: str(job[R]), value: res });
      undo.push({ k: "listAdd", field: A, ids: [attId] });
      summary = name + " marked " + (res === "pass" ? "passed" : "failed") + (res === "fail" ? ", " + addedIds.length + " failed item" + (addedIds.length === 1 ? "" : "s") + " added" : "");
    }
    const w = withReports(fields, undo);
    return { land: true, fields: w.fields, summary: summary + (photos.length ? ", their files added to the report" : ""), undo: w.undo };
  }
  return { land: false, reason: "Couldn't read this inspection report." };
}

function planUpload(job, r, ctx) {
  const photos = photosOf(r, Date.parse(ctx.nowIso));
  if (!photos.length) return { land: false, reason: "No files came through on this." };
  const sizes = new Map(arr(r.attachments).map((a) => [str(a && a.url), Number(a && a.size) || 0]));
  const plans = arr(job.planFiles);
  const have = new Set(plans.map((f) => str(f && f.url)));
  const taken = plans.map((f) => f && f.id);
  const add = [];
  photos.filter((p) => !have.has(str(p.url))).forEach((p) => {
    const id = newId(Date.parse(ctx.nowIso), taken.concat(add.map((x) => x.id)));
    add.push({ id, name: p.name, url: p.url, storagePath: p.storagePath, type: p.type || "application/octet-stream", size: sizes.get(str(p.url)) || 0, uploadedAt: ctx.nowIso, fromGC: true, addedBy: whoOf(r) });
  });
  const fields = {}, undo = [];
  if (add.length) { fields.planFiles = plans.concat(add); undo.push({ k: "listAdd", field: "planFiles", ids: add.map((x) => x.id) }); }
  const asks = arr(job.gcAsks);
  const ai = r.itemId ? asks.findIndex((a) => a && str(a.id) === str(r.itemId)) : -1;
  if (ai >= 0 && asks[ai].status !== "answered") {
    const next = asks.slice();
    next[ai] = { ...asks[ai], status: "answered", answeredAt: ctx.nowIso, answeredBy: whoOf(r) };
    fields.gcAsks = next;
    undo.push({ k: "ask", askId: str(asks[ai].id), prev: { status: asks[ai].status || "", answeredAt: asks[ai].answeredAt || "", answeredBy: asks[ai].answeredBy || "" } });
  }
  const summary = (add.length ? add.length + " file" + (add.length === 1 ? "" : "s") + " added to Plans" : "Files already on Plans") + (fields.gcAsks ? ", your ask marked answered" : "");
  return { land: true, fields, summary, undo };
}

function planAnswer(job, r, ctx) {
  if (!r.itemId) return { land: false, reason: "No question is attached to this answer." };
  const photos = photosOf(r, Date.parse(ctx.nowIso));
  const answer = str(r.text) || (photos.length ? "(answered with attached photo)" : "");
  for (const f of QFIELDS) {
    const qs = job[f];
    if (!qs || typeof qs !== "object") continue;
    for (const z of ZONES) {
      const list = arr(qs[z]);
      const i = list.findIndex((q) => q && str(q.id) === str(r.itemId));
      if (i < 0) continue;
      const q = list[i];
      const nextList = list.slice();
      nextList[i] = { ...q, answer, done: true, answeredVia: "gc", answeredBy: whoOf(r), answeredAt: ctx.nowIso,
        ...(photos.length ? { photos: arr(q.photos).concat(photos) } : {}) };
      const prev = { answer: q.answer == null ? "" : q.answer, done: !!q.done, answeredVia: q.answeredVia || "", answeredBy: q.answeredBy || "", answeredAt: q.answeredAt || "" };
      return { land: true, fields: { [f]: { ...qs, [z]: nextList } },
        summary: "Question marked answered" + (prev.answer && prev.answer !== answer ? " (replaced the answer that was there)" : ""),
        undo: [{ k: "answer", field: f, zone: z, qId: str(q.id), prev, value: answer, photoIds: photos.map((p) => p.id) }] };
    }
  }
  return { land: false, reason: "Couldn't find that question on the job. It may have changed since they answered." };
}

function planPunch(job, r, ctx) {
  const photos = photosOf(r, Date.parse(ctx.nowIso));
  if (!(str(r.text).trim() || photos.length)) return { land: false, reason: "Nothing to add." };
  const dest = punchDestination(job);
  const nowMs = Date.parse(ctx.nowIso);
  const addedAt = ctx.todayYmd;
  if (dest === "rt") {
    const trips = arr(job.returnTrips);
    const tripId = newId(nowMs, trips.map((t) => t && t.id));
    const item = { id: newId(nowMs + 1, [tripId]), text: str(r.text) || "(see attached photo)", done: false, fromGC: true, addedBy: whoOf(r), addedAt, addedAtTs: ctx.nowIso, ...(photos.length ? { photos } : {}) };
    const rt = { id: tripId, date: "", scope: (str(r.text) || ("Item from " + (str(r.gcLabel) || "contractor"))).slice(0, 300), material: "",
      punch: [item], photos: [], assignedTo: "", signedOff: false, signedOffBy: "", signedOffDate: "",
      needsSchedule: true, needsScheduleDate: "", rtScheduled: false, scheduledDate: "", rtStatus: "needs",
      fromGC: true, addedBy: whoOf(r), addedAt, addedAtTs: ctx.nowIso };
    return { land: true, fields: { returnTrips: trips.concat([rt]) }, summary: "Return trip made (needs scheduling)", undo: [{ k: "newTrip", tripId, itemId: item.id }] };
  }
  const key = dest === "finish" ? "finishPunch" : "roughPunch";
  const rp = job[key] && typeof job[key] === "object" ? { ...job[key] } : {};
  const main = rp.main && typeof rp.main === "object" ? { ...rp.main } : { rooms: [], general: [], hotcheck: [] };
  const general = arr(main.general);
  const item = { id: newId(nowMs, general.map((x) => x && x.id)), text: str(r.text) || "(see attached photo)", done: false, fromGC: true, addedBy: whoOf(r), addedAt, addedAtTs: ctx.nowIso, ...(photos.length ? { photos } : {}) };
  main.general = general.concat([item]);
  rp.main = main;
  return { land: true, fields: { [key]: rp }, summary: "Added to the " + dest + " punch list", undo: [{ k: "punch", field: key, itemId: item.id }] };
}

// ctx: { nowIso, todayYmd ("YYYY-MM-DD" Denver), replaceDates? }
function planLand(job, req, ctx) {
  const r = req || {};
  const type = str(r.type);
  if (NO_WRITE[type]) return { land: true, fields: {}, summary: NO_WRITE[type], undo: [] };
  if (isQuoteReq(r)) {
    return { land: true, fields: {}, summary: type === "upload" ? "Files are in Drive. They go on the job's Plans once the quote is signed." : "On the quote. It moves to the job once the quote is signed.", undo: [], waitsForJob: type === "upload" };
  }
  if (["answer", "punch", "date", "inspection", "upload"].indexOf(type) === -1) return { land: false, reason: "This kind of request isn't put on a job by itself." };
  if (!job || typeof job !== "object") return { land: false, reason: "The job isn't in Command Center." };
  if (job.archived || job.deleted) return { land: false, reason: "The job is archived." };
  if (type === "date") return planDate(job, r, ctx);
  if (type === "inspection") return planInspection(job, r, ctx);
  if (type === "upload") return planUpload(job, r, ctx);
  if (type === "answer") return planAnswer(job, r, ctx);
  return planPunch(job, r, ctx);
}

// ── Undo ─────────────────────────────────────────────────────────────────────
const CHANGED = "Someone changed it on the job since, so it was left alone. Fix it on the job by hand.";
function planUndo(job, undo) {
  const steps = arr(undo);
  if (!steps.length) return { refused: "Nothing was put on the job for this, so there's nothing to take back." };
  if (!job || typeof job !== "object") return { refused: "The job isn't in Command Center." };
  const work = {};
  const get = (f) => (Object.prototype.hasOwnProperty.call(work, f) ? work[f] : job[f]);
  const notes = [];
  for (const s of steps) {
    if (s.k === "field") {
      if (str(get(s.field)) !== str(s.value)) return { refused: CHANGED };
      work[s.field] = s.prev || "";
    } else if (s.k === "listAdd") {
      const ids = new Set(arr(s.ids).map(String));
      const cur = arr(get(s.field));
      const next = cur.filter((x) => !(x && ids.has(str(x.id))));
      if (cur.length - next.length !== ids.size) notes.push(s.field);
      work[s.field] = next;
    } else if (s.k === "rtDate") {
      const trips = arr(get("returnTrips"));
      const i = trips.findIndex((t) => t && str(t.id) === str(s.tripId));
      if (i < 0 || str(trips[i].gcRequestedDate) !== str(s.value)) return { refused: CHANGED };
      const next = trips.slice();
      const t = { ...trips[i] };
      ["gcRequestedDate", "gcRequestedAt", "gcRequestedBy", "gcTimeNote"].forEach((k) => { if (s.prev && s.prev[k]) t[k] = s.prev[k]; else delete t[k]; });
      next[i] = t;
      work.returnTrips = next;
    } else if (s.k === "newTrip") {
      const trips = arr(get("returnTrips"));
      const i = trips.findIndex((t) => t && str(t.id) === str(s.tripId));
      if (i < 0) { notes.push("returnTrips"); continue; }
      const t = trips[i];
      const punch = arr(t.punch);
      const untouched = !t.signedOff && !t.rtScheduled && !str(t.scheduledDate) && !str(t.assignedTo) && punch.length <= 1 && punch.every((p) => p && str(p.id) === str(s.itemId) && !p.done);
      if (!untouched) return { refused: "That return trip has been worked on since, so it was left on the job. Remove it there if it shouldn't be." };
      work.returnTrips = trips.filter((_, j) => j !== i);
    } else if (s.k === "punch") {
      const rp = get(s.field);
      const main = rp && rp.main;
      const general = arr(main && main.general);
      const i = general.findIndex((x) => x && str(x.id) === str(s.itemId));
      if (i < 0) { notes.push(s.field); continue; }
      if (general[i].done) return { refused: "That punch item was checked off since, so it was left on the job." };
      work[s.field] = { ...rp, main: { ...main, general: general.filter((_, j) => j !== i) } };
    } else if (s.k === "answer") {
      const qs = get(s.field);
      const list = arr(qs && qs[s.zone]);
      const i = list.findIndex((q) => q && str(q.id) === str(s.qId));
      if (i < 0 || str(list[i].answer) !== str(s.value) || list[i].answeredVia !== "gc") return { refused: CHANGED };
      const pids = new Set(arr(s.photoIds).map(String));
      const q = { ...list[i], answer: s.prev.answer, done: !!s.prev.done, answeredVia: s.prev.answeredVia, answeredBy: s.prev.answeredBy, answeredAt: s.prev.answeredAt };
      if (Array.isArray(list[i].photos)) q.photos = list[i].photos.filter((p) => !(p && pids.has(str(p.id))));
      const nextList = list.slice(); nextList[i] = q;
      work[s.field] = { ...qs, [s.zone]: nextList };
    } else if (s.k === "ask") {
      const asks = arr(get("gcAsks"));
      const i = asks.findIndex((a) => a && str(a.id) === str(s.askId));
      if (i < 0) continue;
      const next = asks.slice();
      next[i] = { ...asks[i], status: s.prev.status || "open", answeredAt: s.prev.answeredAt || "", answeredBy: s.prev.answeredBy || "" };
      work.gcAsks = next;
    } else return { refused: "Couldn't read what landed on the job. Fix it there by hand." };
  }
  // Fields that end up as they already are need no write.
  const fields = {};
  Object.keys(work).forEach((f) => { if (!same(work[f], job[f])) fields[f] = work[f]; });
  return { fields, gone: notes };
}

module.exports = { planLand, planUndo, reqToMDY, punchDestination, isQuoteReq, REPLACE_EXISTING_DATES, NO_WRITE };
