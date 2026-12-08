// startCal.js — the dashboard's start calendar (SW v727, Friday strategy meeting, Koy 2026-12-04).
//
// Every job on its confirmed or estimated start day, as a skinny bar with its number and name. A phase spans
// its hours ÷ 40 (4 people × 10 h) in workdays, Mon–Thu only, rounded up (230 h = 6 days). Colors:
//   booked   = start confirmed and the job is booked in Simpro (blue)
//   unbooked = start confirmed, nobody booked in Simpro (red)
//   est      = estimated date (gray)
//   quote    = a quote, estimated date (light sky)          ┐ v727 round 3: each status
//   ipbooked = in progress, booked in Simpro (teal)          │ its own color
//   ipunbooked = in progress, nobody booked (magenta)        ┘
// No auto-schedule: only real dates. Rows come from upcomingModel.buildUpcoming (board rows, Simpro verbal
// quotes, the app's not-started phases, quick jobs); on-hold phases are left off. v738 (Koy 2026-12-07: "return
// trips need to be visible with all the other jobs ... like a little job"): a return trip with a date is a one-day
// bar on that day (state trip); one with no date, or only a schedule-by date, is counted in tripsNoDate.
//
// Pure, CommonJS, no requires. App.js imports it; scripts/start-cal-test.js drives this exact file.
"use strict";

const HOURS_PER_DAY = 40;   // 4 people × 10 h
const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const day0 = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12);
const addDays = (d, n) => { const x = day0(d); x.setDate(x.getDate() + n); return x; };
const mondayOf = (d) => { const x = day0(d); x.setDate(x.getDate() - ((x.getDay() + 6) % 7)); return x; };
const isMonThu = (d) => d.getDay() >= 1 && d.getDay() <= 4;

function daysFor(hours) {
  const h = Number(hours);
  if (!(h > 0)) return 1;
  return Math.max(1, Math.ceil(h / HOURS_PER_DAY));
}
// The workdays a phase covers from its start (a Fri/Sat/Sun start moves to the next Monday; holidays skipped).
function workdays(start, n, isHoliday) {
  const out = [];
  let d = day0(start);
  for (let g = 0; out.length < n && g < 400; g++) {
    if (isMonThu(d) && !(isHoliday && isHoliday(ymd(d)))) out.push(d);
    d = addDays(d, 1);
  }
  return out;
}

// Hours for a row: the app's phase split (settings/phaseHours: { no: { r: [used, est], f: [...] } }) for a job's
// phase, else the row's hours left (a quote's or board row's whole-job estimate).
function hoursOf(r, phaseHours) {
  const ph = r.src === "job" && r.no && phaseHours && phaseHours[r.no] ? phaseHours[r.no][r.phase === "finish" ? "f" : "r"] : null;
  if (Array.isArray(ph) && Number(ph[1]) > 0) {
    const left = Number(ph[1]) - (Number(ph[0]) || 0);
    return { hours: Math.round(Math.max(left, 0) * 10) / 10 || Number(ph[1]), src: r.phase === "finish" ? "finish hours" : "rough hours" };
  }
  if (r.hrsLeft != null && r.hrsLeft > 0) return { hours: Math.round(r.hrsLeft * 10) / 10, src: "whole job hours" };
  return { hours: null, src: "no hours" };
}

// bookings: scrambleCal.bookingsByNo(schedules) → { no: { "YYYY-MM-DD": { who: [...] } } }
function bookedOn(bookings, no, fromIso) {
  const b = (no && bookings && bookings[no]) || null;
  if (!b) return { booked: false, who: [], first: "" };
  const days = Object.keys(b).filter(iso => iso >= fromIso).sort();
  const who = [];
  days.forEach(iso => (b[iso].who || []).forEach(w => { if (!who.includes(w)) who.push(w); }));
  return { booked: days.length > 0, who, first: days[0] || "" };
}

// v727 round 2 (Koy, Dec 4: "The calendar needs to show all jobs, even the in-progress jobs"): a phase under way runs
// from today for its hours left, laid out the same way. It counts as confirmed (blue when Simpro has the job booked,
// red when nobody is). A phase whose bid hours are used up shows 1 day, marked so.
function inProgressRows(jobs, { effRS, effFS, division = "resi" } = {}) {
  const out = [];
  (jobs || []).forEach(j => {
    if (!j || j.archived || j.deleted || j.type === "quote" || j.tempPed || j.quickJob) return;
    if ((j.division === "commercial") !== (division === "commercial")) return;   // v727: commercial's Forecast shows its own
    const rs = String(effRS ? effRS(j) : j.roughStatus || ""), fs = String(effFS ? effFS(j) : j.finishStatus || "");
    const no = String(j.simproNo || "").replace(/^#/, "").trim();
    const row = (ph) => out.push({ key: "ip" + j.id + ph.charAt(0), src: "job", inProgress: true, j, no, name: String(j.name || "").trim(), phase: ph,
      start: new Date(), confirmed: true, hrsLeft: null, gcRequest: j.gcRequest || null, kind: "signed" });
    if (fs === "inprogress") row("finish");
    else if (rs === "inprogress" && !["inprogress", "complete", "invoice"].includes(fs)) row("rough");
  });
  return out;
}

// input: { rows, phaseHours, bookings, now, weeks, startWk, isHoliday }
function buildStartCal(input) {
  const { rows = [], phaseHours = {}, bookings = {}, now = new Date(), weeks = 6, startWk = 0, isHoliday = null } = input || {};
  const mon0 = addDays(mondayOf(now), 7 * startWk), end = addDays(mon0, 7 * weeks);
  const todayIso = ymd(now);
  const items = [], passed = [], noDate = [], tripsNoDate = [];
  (rows || []).forEach(r => {
    if (!r || r.onHold) return;
    if (r.kind === "rt") {
      if (!r.start || r.byOnly) { tripsNoDate.push(r); return; }
      // A trip keeps its own day; one set on a Fri/Sat/Sun sits on the next Monday, marked so (the grid is Mon–Thu).
      const d0 = day0(r.start), off = !isMonThu(d0), days = off ? workdays(d0, 1, isHoliday) : [d0];
      if (!days.length) return;
      const b = (r.no && bookings && bookings[r.no] && bookings[r.no][ymd(d0)]) || null;
      const who = b && Array.isArray(b.who) && b.who.length ? b.who.slice() : r.foreman ? [r.foreman] : [];
      const it = { key: r.key, row: r, no: r.no || "", name: r.name || "", phase: "Return trip" + (r.tripNo ? " " + r.tripNo : ""), inProgress: false, gc: null,
        start: days[0], end: days[0], days, n: 1, hours: null, hoursSrc: "return trip", state: "trip", who, booked: !!b, assigned: !!r.foreman,
        tripDate: d0, offDay: off, scope: r.scope || "", confirmed: true, isQuote: false, isTrip: true };
      if (ymd(d0) < todayIso) { passed.push(it); return; }
      items.push(it);
      return;
    }
    if (!r.start) { noDate.push(r); return; }
    const h = hoursOf(r, phaseHours), used = r.inProgress && h.src !== "no hours" && phaseHours[r.no] && (() => { const p = phaseHours[r.no][r.phase === "finish" ? "f" : "r"]; return Array.isArray(p) && Number(p[0]) >= Number(p[1]); })();
    if (used) { h.hours = null; h.src = "bid hours used up"; }
    const n = daysFor(h.hours);
    const days = workdays(r.inProgress ? now : r.start, n, isHoliday);
    if (!days.length) return;
    const bk = bookedOn(bookings, r.no, r.inProgress || ymd(addDays(r.start, -7)) < todayIso ? todayIso : ymd(addDays(r.start, -7)));
    // v727 round 3 (Koy, Dec 4: "none of the colors should be the same"): every status its own color. In progress and
    // quotes are their own states, not borrowed from booked / estimated.
    const state = r.inProgress ? (bk.booked ? "ipbooked" : "ipunbooked") : !r.confirmed ? (r.isQuote ? "quote" : "est") : bk.booked ? "booked" : "unbooked";
    const g = r.gcRequest && r.gcRequest.wantsOn ? r.gcRequest : null;
    const it = { key: r.key, row: r, no: r.no || "", name: r.name || "", phase: (r.kind === "quick" ? "Quick job" : r.phase === "finish" ? "Finish" : "Rough") + (r.inProgress ? " in progress" : ""), inProgress: !!r.inProgress,
      gc: g ? { what: String(g.what || ""), wantsOn: g.wantsOn, ready: g.ready === "not_ready" ? "not_ready" : "ready", pushback: String(g.pushback || "") } : null,
      start: days[0], end: days[days.length - 1], days, n, hours: h.hours, hoursSrc: h.src, state, who: bk.who, confirmed: !!r.confirmed, isQuote: !!r.isQuote };
    if (ymd(it.end) < todayIso) { passed.push(it); return; }
    items.push(it);
  });
  items.sort((a, b) => a.start - b.start || b.n - a.n || String(a.name).localeCompare(String(b.name)));
  // Weeks: four Mon–Thu columns; each bar's piece in that week sits in the first lane it fits.
  const W = [];
  for (let w = 0; w < weeks; w++) {
    const mon = addDays(mon0, 7 * w), cols = [0, 1, 2, 3].map(i => addDays(mon, i)), lanes = [];
    const iso = cols.map(ymd);
    items.forEach(it => {
      const idx = it.days.map(d => iso.indexOf(ymd(d))).filter(i => i >= 0);
      if (!idx.length) return;
      const a = Math.min(...idx), b = Math.max(...idx);
      const seg = { it, a, b, cont: ymd(it.days[0]) < iso[0], more: ymd(it.days[it.days.length - 1]) > iso[3] };
      let l = 0;
      while (lanes[l] && lanes[l].some(x => !(b < x.a || a > x.b))) l++;
      (lanes[l] = lanes[l] || []).push(seg);
      seg.lane = l;
    });
    W.push({ mon, cols, lanes, segs: lanes.flat() });
  }
  const shown = items.filter(it => it.start < end);
  return { weeks: W, items: shown, later: items.length - shown.length, passed, noDate, tripsNoDate, from: mon0, to: addDays(end, -1) };
}

module.exports = { HOURS_PER_DAY, daysFor, workdays, hoursOf, bookedOn, buildStartCal, inProgressRows, ymd, mondayOf, addDays };
