"use strict";
// gcRequest.js — Duet saves a job's GC request (Koy 2026-12-15, asks-of-me: "the Mangum radiant floor heat should be a
// GC request with a date ASAP ... put a GC request with an ASAP date for Ashcraft with the punch list", then "I already
// have asked you to make sure that you can do everything through the connectors"). PURE planner.
//
// The same write the job card's and the dashboard's "GC request" box makes (App.js UpPanel saveRequest): the panel's
// own UpModel.requestPatch (functions/upcomingModel.js is a byte copy of src/upcomingModel.js, kept by
// scripts/job-notes-sync.js) → data.gcRequest {askedAt, by, what, wantsOn YYYY-MM-DD, ready, pushback} replacing the
// current one, plus one dated "request" line on data.gcLog; then UpModel.withGcStatus, so the request also becomes the
// job's status update (statusUpdate / By / At / statusUpdateAuto / statusUpdateHistory) exactly as on a job card, and
// onJobUpdate sends no Status Update push for it (statusUpdateAuto equals it). Never a stage, a rough / finish status,
// a start date or anything that goes to Simpro or a GC email.
//
// ASAP: the app's box has no ASAP; it always takes the date the GC wants us. wantsOn "asap" saves today's date
// (Mountain) and adds " (ASAP)" to what they want, so the card reads "<what> (ASAP), wants us <today>".
// The status update's day is Mountain time (the phones' local day), not the server's UTC day.
const UM = require("../upcomingModel.js");
const { ME, cleanText } = require("./needs.js");
const { jobGate } = require("./jobItems.js");

const refuse = (why) => ({ refused: why });
const isYmd = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || "")) && !isNaN(new Date(s + "T00:00:00"));
const FIELDS = ["gcRequest", "gcLog", "statusUpdate", "statusUpdateBy", "statusUpdateAt", "statusUpdateAuto", "statusUpdateHistory"];
// What the answer shows of a request (no `by`: the connector returns no person fields from a write answer).
const view = (r) => ({ what: String(r.what || ""), wantsOn: String(r.wantsOn || ""), ready: String(r.ready || ""), pushback: String(r.pushback || ""), askedAt: String(r.askedAt || "") });
const sameReq = (a, b) => !!a && !!b && String(a.what || "") === String(b.what || "") && String(a.wantsOn || "") === String(b.wantsOn || "") && String(a.ready || "") === String(b.ready || "") && String(a.pushback || "") === String(b.pushback || "");

// args: { what, wantsOn: "YYYY-MM-DD" | "asap", ready: "ready" | "not_ready", pushback? }
function planAddGcRequest(args, ctx) {
  const a = args || {};
  const g = jobGate(ctx.job); if (g) return g;
  const d = ctx.job.data;
  for (const k of ["what", "pushback"]) if (a[k] != null && typeof a[k] !== "string" && typeof a[k] !== "number") return refuse(`${k} must be text.`);
  let what = cleanText(a.what).replace(/\s+/g, " ");
  if (!what) return refuse("Say what the GC wants (what). Nothing was written.");
  const w = String(a.wantsOn == null ? "" : a.wantsOn).trim();
  const asap = /^asap$/i.test(w);
  if (!asap && !isYmd(w)) return refuse("wantsOn must be the date they want us, YYYY-MM-DD, or \"asap\". Nothing was written.");
  const wantsOn = asap ? ctx.todayYmd : w;
  if (asap && !/\basap\b/i.test(what)) what = `${what.slice(0, 293)} (ASAP)`;
  const ready = String(a.ready || "");
  if (ready !== "ready" && ready !== "not_ready") return refuse("ready must be ready or not_ready (the box's Ready / Not ready). Nothing was written.");
  const pushback = ready === "not_ready" ? cleanText(a.pushback).replace(/\s+/g, " ") : "";
  if (ready === "not_ready" && !pushback) return refuse("Not ready needs what we're pushing back on (pushback). Nothing was written.");
  const cur = d.gcRequest && typeof d.gcRequest === "object" ? d.gcRequest : null;
  const want = { what: what.slice(0, 300), wantsOn, ready, pushback: pushback.slice(0, 400) };
  if (sameReq(cur, want)) return { noop: true, result: { gcRequest: view(cur) } };
  const now = new Date(ctx.nowIso);
  const r0 = UM.requestPatch(d, { what, wantsOn, ready, pushback, by: ME, src: "app", now });
  if (r0.error) return refuse(`${r0.error} Nothing was written.`);
  // withGcStatus, with the entry's day read as Mountain: noon UTC of today's Mountain date is that same date in any
  // US zone, so statusText reads the day the phones would (the entry itself keeps its real time).
  const entry = r0.gcLog[r0.gcLog.length - 1];
  const s = UM.statusFromEntry(d, { ...entry, at: `${ctx.todayYmd}T12:00:00.000Z` }, { by: ME, now });
  if (s.error) return refuse(`${s.error} Nothing was written.`);
  const fields = { ...r0, ...s };
  const before = {}, after = {};
  FIELDS.forEach(k => { before[k] = d[k] === undefined ? null : d[k]; after[k] = fields[k] === undefined ? null : fields[k]; });
  return {
    fields, before, after, itemId: entry.id,
    result: {
      gcRequest: view(fields.gcRequest), logLine: entry.text, statusUpdate: fields.statusUpdate, asap,
      replaces: cur ? view(cur) : null,
      pushTo: [],
    },
  };
}

module.exports = { FIELDS, planAddGcRequest };
