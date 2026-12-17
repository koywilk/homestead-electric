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

// v806 (Koy 2026-12-15 on a call: "Any GC request with a date or note with a date, I guess, should show on the calendar",
// and "even though there's no foreman or whatever assigned, it should show on the calendar, and maybe it flags that
// there's nobody assigned to it yet"): one-day markers, like a return trip, for
//   · every GC request with a wants-us date (Ready or Not ready), on any job or quote card and on Upcoming board rows;
//   · every note that starts with a date: a Job Note's title or line, or a Notes-and-log note / Talked to GC entry.
// Notes carry no date field of their own, so a note counts only when its text STARTS with a date (12/28, 12/28/26,
// 2026-12-28); a month/day with no year is the next one on or after 60 days ago. Markers before this week's Monday are
// left off (no passed list for them). Display only.
const isFm = (f) => !!String(f || "").trim() && !/^unassigned$/i.test(String(f || "").trim());
const markStrip = (t) => String(t || "").replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
function noteDate(text, now = new Date()) {
  const t = markStrip(text);
  let m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?![\d])/);
  let y, mo, d;
  if (m) { y = +m[1]; mo = +m[2]; d = +m[3]; }
  else {
    m = t.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{4}|\d{2}))?(?![\d\/])/);
    if (!m) return null;
    mo = +m[1]; d = +m[2];
    if (m[3]) y = m[3].length === 2 ? 2000 + +m[3] : +m[3];
    else { y = now.getFullYear(); if (new Date(y, mo - 1, d, 12) < addDays(now, -60)) y += 1; }
  }
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const x = new Date(y, mo - 1, d, 12);
  return x.getMonth() === mo - 1 ? x : null;
}
const ymdDate = (v) => { const m = String(v || "").match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? new Date(+m[1], +m[2] - 1, +m[3], 12) : null; };
const rowTitleOf = (name) => String(name || "").trim().replace(/^#?\s*\d{3,6}\s*[-–:]?\s*/, "") || String(name || "").trim();
const rowNoOf = (name) => { const m = String(name || "").trim().match(/^#?\s*(\d{3,6})\b/); return m ? m[1] : ""; };
// jobs: the calendar's jobs (quote cards included) · upcoming: settings/upcoming_jobs.items · notesOf(j): the job's Job Notes.
// v807 (Koy 2026-12-15: "Why does red line walks not show on the calendar?", then "Yeah, I want that built and also QCs
// that are scheduled to to on there too"): two more marker kinds.
//   walk: a redline walk with a date: the walk box on a job or Upcoming row (redlineWalk.date), an open walk on Job Prep /
//         Change Orders (the redlineWalks list, status Walk Scheduled, its statusDate else walkDate; linked to its job by
//         jobId, else shown under its own name), and any note or log line that says "redline walk" with a date anywhere
//         in it ("Redline walk 12/10", "Redline walk scheduled 12/10").
//   qc:   a QC walk set to Scheduled with a date (qcStatusDate for rough, finishQcStatusDate for finish).
const WALK_RE = /red\s*-?\s*line\s+walk/i;
function anyDateIn(text, now = new Date()) {
  const t = markStrip(text);
  const m = t.match(/(?:^|[^\d\/])(\d{4}-\d{1,2}-\d{1,2}|\d{1,2}\/\d{1,2}(?:\/(?:\d{4}|\d{2}))?)(?![\d\/])/);
  return m ? noteDate(m[1], now) : null;
}
const anyDay = (v, now) => ymdDate(v) || noteDate(v, now);
function markerRows({ jobs = [], upcoming = [], walks = [], notesOf = null, now = new Date() } = {}) {
  const out = [];
  const add = (row, kind, day, text, extra = {}) => { if (day) out.push({ ...row, key: `m${kind}:${row.key}:${ymd(day)}:${out.length}`, kind: "mark", markKind: kind, markDay: day, markText: String(text || "").slice(0, 200), ...extra }); };
  // A note: a redline walk when it says so with a date anywhere; otherwise a dated note when it starts with a date.
  const noteOrWalk = (row, text, shown) => { if (WALK_RE.test(markStrip(text))) { const d = anyDateIn(text, now); if (d) { add(row, "walk", d, shown || text); return; } } add(row, "note", noteDate(text, now), shown || text); };
  const logNotes = (rec, row) => (Array.isArray(rec && rec.gcLog) ? rec.gcLog : []).filter(e => e && !e.archived).forEach(e => {
    if (e.kind === "note" || e.kind === "contact") noteOrWalk(row, e.text);
    else if (WALK_RE.test(markStrip(e.text))) { const d = anyDateIn(e.text, now); if (d) add(row, "walk", d, e.text); }   // "Redline walk scheduled 12/10"
  });
  const walkBox = (rec, row) => { const w = rec && rec.redlineWalk; if (w && typeof w === "object" && w.date) add(row, "walk", anyDay(w.date, now), "Redline walk"); };
  const byId = {};
  (jobs || []).forEach(j => {
    if (!j || j.archived || j.deleted) return;
    const no = String(j.simproNo || "").replace(/^#/, "").trim() || String(j.simproQuoteNo || "").replace(/^#/, "").trim();
    const row = { key: "j" + j.id, src: "job", j, no, name: String(j.name || "").trim(), foreman: isFm(j.foreman) ? String(j.foreman).trim() : "", isQuote: j.type === "quote", gcRequest: j.gcRequest || null };
    const g = j.gcRequest;
    if (g && g.wantsOn) add(row, "gc", ymdDate(g.wantsOn), g.what, { gcReady: g.ready === "not_ready" ? "not_ready" : "ready" });
    byId[j.id] = row;
    logNotes(j, row);
    walkBox(j, row);
    if (j.qcStatus === "scheduled" && j.qcStatusDate) add(row, "qc", anyDay(j.qcStatusDate, now), "Rough QC walk");
    if (j.finishQcStatus === "scheduled" && j.finishQcStatusDate) add(row, "qc", anyDay(j.finishQcStatusDate, now), "Finish QC walk");
    const notes = notesOf ? notesOf(j) : (Array.isArray(j.jobNotes) ? j.jobNotes : []);
    (notes || []).forEach(n => {
      if (!n || n.deleted || n.archived) return;
      if (WALK_RE.test(markStrip(n.title)) && anyDateIn(n.title, now)) { noteOrWalk(row, n.title); return; }
      const td = noteDate(n.title, now);
      if (td) { add(row, "note", td, n.title); return; }
      (Array.isArray(n.lines) ? n.lines : []).forEach(l => { if (l && !l.deleted && !l.promoted) noteOrWalk(row, l.text, `${n.title ? markStrip(n.title) + ": " : ""}${markStrip(l.text)}`); });
    });
  });
  (upcoming || []).forEach(u => {
    if (!u || u.archived || (u.unlikely && u.unlikely.at)) return;
    const row = { key: "u" + u.id, src: "board", u, j: null, no: rowNoOf(u.name), name: rowTitleOf(u.name), gc: String(u.customer || ""), foreman: isFm(u.foreman) ? String(u.foreman).trim() : "", isQuote: true, gcRequest: u.gcRequest || null };
    const g = u.gcRequest;
    if (g && g.wantsOn) add(row, "gc", ymdDate(g.wantsOn), g.what, { gcReady: g.ready === "not_ready" ? "not_ready" : "ready" });
    logNotes(u, row);
    walkBox(u, row);
  });
  // The Job Prep / Change Orders walks (their own list). Only Walk Scheduled ones: the rest already happened.
  (walks || []).forEach(w => {
    if (!w || w.deleted || w.status !== "scheduled") return;
    const day = anyDay(w.statusDate, now) || anyDay(w.walkDate, now);
    if (!day) return;
    const own = String(w.address || w.clientName || "").trim() || "Redline walk";
    const row = (w.jobId && byId[w.jobId]) || { key: "w" + w.id, src: "walk", j: null, u: null, no: "", name: own, foreman: "", isQuote: false, gcRequest: null };
    add(row, "walk", day, ["Redline walk", w.walkedBy ? `with ${String(w.walkedBy).trim()}` : "", row.src === "walk" ? "" : own !== "Redline walk" ? own : ""].filter(Boolean).join(" · "), { nobodyOk: true });
  });
  return out;
}

// input: { rows, phaseHours, bookings, now, weeks, startWk, isHoliday }
function buildStartCal(input) {
  const { rows = [], phaseHours = {}, bookings = {}, now = new Date(), weeks = 6, startWk = 0, isHoliday = null } = input || {};
  const mon0 = addDays(mondayOf(now), 7 * startWk), end = addDays(mon0, 7 * weeks);
  const todayIso = ymd(now);
  const items = [], passed = [], noDate = [], tripsNoDate = [], marks = [];
  (rows || []).forEach(r => {
    if (!r) return;
    if (r.kind === "mark") { marks.push(r); return; }
    if (r.onHold) return;
    if (r.kind === "rt") {
      if (!r.start || r.byOnly) { tripsNoDate.push(r); return; }
      // A trip keeps its own day; one set on a Fri/Sat/Sun sits on the next Monday, marked so (the grid is Mon–Thu).
      const d0 = day0(r.start), off = !isMonThu(d0), days = off ? workdays(d0, 1, isHoliday) : [d0];
      if (!days.length) return;
      const b = (r.no && bookings && bookings[r.no] && bookings[r.no][ymd(d0)]) || null;
      const who = b && Array.isArray(b.who) && b.who.length ? b.who.slice() : r.foreman ? [r.foreman] : [];
      const it = { key: r.key, row: r, no: r.no || "", name: r.name || "", phase: "Return trip" + (r.tripNo ? " " + r.tripNo : ""), inProgress: false, gc: null,
        start: days[0], end: days[0], days, n: 1, hours: null, hoursSrc: "return trip", state: "trip", who, booked: !!b, assigned: !!r.foreman,
        tripDate: d0, offDay: off, scope: r.scope || "", confirmed: true, isQuote: false, isTrip: true, nobody: !b && !r.foreman };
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
      start: days[0], end: days[days.length - 1], days, n, hours: h.hours, hoursSrc: h.src, state, who: bk.who, confirmed: !!r.confirmed, isQuote: !!r.isQuote,
      nobody: !bk.booked && !isFm(r.foreman) && !(r.j && isFm(r.j.foreman)) };
    if (ymd(it.end) < todayIso) { passed.push(it); return; }
    items.push(it);
  });
  // v806: markers (GC request dates, dated notes), one day each; a GC request date already on the same job's bar that day
  // shows as the bar's GC badge, not twice. Before this week's Monday they are left off.
  const weekStart = mondayOf(now), seen = new Set();
  marks.forEach(r => {
    const d0 = day0(r.markDay);
    if (d0 < weekStart || d0 >= end) return;   // outside the weeks shown: not counted as "more after these weeks"
    const off = !isMonThu(d0), days = off ? workdays(d0, 1, isHoliday) : [d0];
    if (!days.length) return;
    const id = r.j ? "j" + r.j.id : r.u ? "u" + r.u.id : r.key;
    if (r.markKind === "gc" && items.some(it => it.row && ((it.row.j && r.j && it.row.j.id === r.j.id) || (it.row.u && r.u && it.row.u.id === r.u.id)) && it.days.some(x => ymd(x) === ymd(days[0])))) return;
    const dk = `${id}:${r.markKind}:${ymd(days[0])}:${r.markKind === "walk" || r.markKind === "qc" ? "" : r.markText}`;   // v807: one walk / QC a day per job
    if (seen.has(dk)) return; seen.add(dk);
    const state = r.markKind === "gc" ? (r.gcReady === "not_ready" ? "gcno" : "gcmark") : r.markKind === "walk" ? "walk" : r.markKind === "qc" ? "qc" : "note";
    items.push({ key: r.key, row: r, no: r.no || "", name: r.name || "", phase: r.markKind === "gc" ? (r.gcReady === "not_ready" ? "GC request, not ready" : "GC request") : r.markKind === "walk" ? "Redline walk" : r.markKind === "qc" ? r.markText : "Note",
      inProgress: false, gc: null, start: days[0], end: days[0], days, n: 1, hours: null, hoursSrc: r.markKind === "gc" ? "GC request date" : r.markKind === "walk" ? "redline walk date" : r.markKind === "qc" ? "QC walk date" : "date at the start of a note",
      state, who: [], booked: false, confirmed: false, isQuote: !!r.isQuote, isMark: true, markKind: r.markKind, markText: r.markText, markDate: d0, offDay: off, nobody: !r.nobodyOk && !isFm(r.foreman) });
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

// v809 (Koy 2026-12-15: "dont like how koplin for example doesnt show that it has two return trips needing to be
// scheudled on the jobs tab pages"): open return trips that still need scheduling: not signed off, not Complete, and
// missing a date or a person (the Weekly Scramble's own rule: a trip is scheduled only with Scheduled + a date + who).
function tripsToSchedule(j) {
  return (Array.isArray(j && j.returnTrips) ? j.returnTrips : []).filter(t => {
    if (!t || t.signedOff || t.rtStatus === "complete") return false;
    const date = t.rtStatusDate || t.scheduledDate || t.date || "";
    const scheduled = t.rtStatus === "scheduled" && !!date;
    return !(scheduled && isFm(t.assignedTo));
  }).length;
}

// v811 (Koy 2026-12-16: "the jobs tab in the dashboard section needs a return trips/quick jobs spot where it shows any
// open return trip that's not scheduled yet and quick job, etc."): the small work still waiting on a spot on the
// calendar, from every live job (done jobs carry most return trips):
//   rt:    an open return trip (not signed off, not Complete) that is not scheduled (Scheduled + a date + a person,
//          tripsToSchedule's rule), or whose scheduled date passed while it is still open ("leave it open" trips stay here);
//   quick: a quick job (not a temp ped) not started: Needs to be scheduled, Scheduled with no date or nobody, or past its date;
//   ped:   a temp ped not completed: no status / Ready to schedule, Scheduled with no date, or past its date.
// Each row says what is missing (why) and whether its date passed (late). Display only; nothing is written.
function toScheduleRows(jobs, now = new Date()) {
  const t0 = day0(now), out = [];
  const nm = (j) => String((j && j.name) || "").trim();
  const noOf = (j) => String((j && j.simproNo) || "").replace(/^#/, "").trim() || rowNoOf(nm(j));
  const md = (d) => `${d.getMonth() + 1}/${d.getDate()}`;
  const lateBy = (d) => Math.round((t0 - day0(d)) / 86400000);
  (Array.isArray(jobs) ? jobs : []).forEach(j => {
    if (!j || j.archived || j.deleted || j.type === "quote") return;
    const base = { j, no: noOf(j), name: rowTitleOf(nm(j)) || nm(j), jobForeman: isFm(j.foreman) ? String(j.foreman).trim() : "" };
    (Array.isArray(j.returnTrips) ? j.returnTrips : []).forEach((t, i) => {
      if (!t || t.signedOff || t.rtStatus === "complete") return;
      const raw = t.rtStatusDate || t.scheduledDate || t.date || "";
      const day = anyDay(raw, now), who = isFm(t.assignedTo) ? String(t.assignedTo).trim() : "";
      const set = t.rtStatus === "scheduled" && !!day, late = !!day && day0(day) < t0 && (set || t.rtStatus === "needs");
      if (set && who && !late) return;
      const cap = (x) => x.charAt(0).toUpperCase() + x.slice(1), nobody = who ? "" : "nobody on it";
      const why = cap([set ? `${late ? "was set for" : "set for"} ${md(day)}${late ? ", not done" : ""}` : t.rtStatus === "needs" && day ? `schedule by ${md(day)}${late ? " passed" : ""}` : "no date", nobody].filter(Boolean).join(", "));
      out.push({ ...base, key: `rt:${j.id}:${t.id || i}`, kind: "rt", rt: t, tripNo: Number(t.number) || i + 1, who,
        scope: markStrip(t.scope).slice(0, 140), material: markStrip(t.material).slice(0, 120), day: day || null, late, lateDays: late ? lateBy(day) : 0, why });
    });
    if (j.tempPed) {
      const st = String(j.tempPedStatus || "");
      if (st === "completed" || j.tempPedSignedOff) return;
      const day = st === "scheduled" ? anyDay(j.tempPedScheduledDate, now) : null, late = !!day && day0(day) < t0;
      if (st === "scheduled" && day && !late) return;
      out.push({ ...base, key: `ped:${j.id}`, kind: "ped", who: base.jobForeman, pedNo: String(j.tempPedNumber || ""), day, late, lateDays: late ? lateBy(day) : 0,
        why: late ? `Was set for ${md(day)}, not done` : st === "scheduled" ? "Scheduled, no date" : "Ready to schedule" });
      return;
    }
    if (j.quickJob) {
      const st = String(j.quickJobStatus || "new");
      if (["inprogress", "complete", "invoice"].includes(st) || j.signedOff) return;
      const day = st === "scheduled" ? anyDay(j.quickJobDate, now) : null, late = !!day && day0(day) < t0, who = base.jobForeman;
      if (st === "scheduled" && day && !late && who) return;
      out.push({ ...base, key: `q:${j.id}`, kind: "quick", who, qType: String(j.quickJobType || ""), day, late, lateDays: late ? lateBy(day) : 0,
        why: late ? `Was set for ${md(day)}, not started` : st === "scheduled" ? [!day && "No date", !who && "nobody on it"].filter(Boolean).join(", ").replace(/^n/, "N") : "Needs to be scheduled" });
    }
  });
  // Date passed first (longest late on top), then the rest by job number.
  const n = (r) => { const x = parseInt(r.no, 10); return isFinite(x) ? x : 9e9; };
  out.sort((a, b) => (b.late - a.late) || (b.lateDays - a.lateDays) || (n(a) - n(b)) || ((a.tripNo || 0) - (b.tripNo || 0)));
  return out;
}

module.exports = { tripsToSchedule, toScheduleRows, HOURS_PER_DAY, daysFor, workdays, hoursOf, bookedOn, buildStartCal, inProgressRows, markerRows, noteDate, anyDateIn, ymd, mondayOf, addDays };
