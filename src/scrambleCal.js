// scrambleCal.js — the Weekly Scramble calendar (SW v651, Koy 2026-11-17).
//
// Koy: "we want like a calendar view with upcoming jobs and any jobs that are in progress
// ... scheduled out through their hours that they have left of so we can kind of see how busy
// we are", "Simpro will be the source of truth with schedule", "on the right ... what needs to
// be on the calendar and we can put it on there and see what it looks like. And then we can
// schedule from there", "make the estimated or confirmed start dates visible, and flag anything
// needing scheduling on a date but not yet", "needs to be clear if its a return trip, rough, or
// finish". Preview approved first (claude.ai/artifact/DF9rkRQuTGGdFkXXk77AL6), then "lets send it".
//
// Pure, CommonJS, no requires: App.js imports it and scripts/scramble-cal-test.js drives the
// exact file that ships. Nothing here touches Firestore or Simpro. It turns what the dashboard
// already holds (jobs, Upcoming, the nightly Job Costs rough / finish hours in settings/phaseHours,
// the Simpro schedule for the view) plus the meeting's kept plans into calendar items.
//
// One item = one block of work: a job's current phase (Rough-in or Finish), one open return trip,
// an Upcoming row, or a Simpro booking that has no phase (a service call).
//   booked  Simpro schedule days for it (solid on the calendar)
//   auto    when Simpro has it booked ahead: the hours left, laid out after the last booked day
//   plan    a kept plan (meetings/scramble__prefs.cal[key]), shared with everyone in the meeting
// Hours are at 4-10s: Monday to Thursday, 10 h a day (Friday is optional overtime, not planned).
// Plans saved: { s: "YYYY-MM-DD", hours, crew, staff: [{ id, name }], by, at }.
"use strict";

const HPD = 10;
const DAY = 86400000;
const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseYmd = (s) => { const m = /^(\d{4})-(\d\d)-(\d\d)$/.exec(String(s || "").slice(0, 10)); return m ? new Date(+m[1], +m[2] - 1, +m[3], 12) : null; };
// "11/16/2026", "11/16/26", "2026-11-16" → Date at noon, else null
function anyDate(s) {
  const t = String(s || "").trim(); if (!t) return null;
  const iso = parseYmd(t); if (iso) return iso;
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec(t);
  if (!m) return null;
  const y = +m[3] < 100 ? 2000 + +m[3] : +m[3];
  const d = new Date(y, +m[1] - 1, +m[2], 12);
  return isNaN(d.getTime()) ? null : d;
}
const anyIso = (s) => { const d = anyDate(s); return d ? ymd(d) : ""; };
const addDays = (iso, n) => { const d = parseYmd(iso); d.setDate(d.getDate() + n); return ymd(d); };
const dowOf = (iso) => (parseYmd(iso).getDay() + 6) % 7;        // Mon 0 … Sun 6
// Company holidays, no crew work (v656): New Year's Day, Memorial Day, July 4, Labor Day, Thanksgiving,
// Christmas Day; one on a Sunday is taken the Monday after.
function holidaysOf(y) {
  const iso = (m, d) => ymd(new Date(y, m, d, 12));
  const nth = (m, dow, n) => { const d = new Date(y, m, 1, 12); while (d.getDay() !== dow) d.setDate(d.getDate() + 1); d.setDate(d.getDate() + 7 * (n - 1)); return ymd(d); };
  const last = (m, dow) => { const d = new Date(y, m + 1, 0, 12); while (d.getDay() !== dow) d.setDate(d.getDate() - 1); return ymd(d); };
  const fixed = [iso(0, 1), iso(6, 4), iso(11, 25)].map(x => new Date(x + "T12:00").getDay() === 0 ? addDays(x, 1) : x);
  return new Set([...fixed, last(4, 1), nth(8, 1, 1), nth(10, 4, 4)]);
}
const HOL = {};
// Company holidays (Koy 2026-11-19: "make sure that holidays don't get booked on Thanksgiving, Christmas, New Year's
// Eve, and Memorial Day. I think there's a couple more that I don't remember"). The calendar passes the list kept in
// the meeting prefs (admins edit it); without one, the built-in rule above stands. The default list keeps the days the
// rule already had (New Year's Day, July 4, Labor Day) beside Koy's four.
const DEFAULT_HOLIDAYS = [
  { date: "2026-11-26", name: "Thanksgiving" }, { date: "2026-12-25", name: "Christmas" }, { date: "2026-12-31", name: "New Year's Eve" },
  { date: "2027-01-01", name: "New Year's Day" }, { date: "2027-05-31", name: "Memorial Day" }, { date: "2027-07-05", name: "Independence Day (observed)" },
  { date: "2027-09-06", name: "Labor Day" }];
let CUSTOM = null;   // iso → name, when a list is given
function setHolidays(list) {
  if (!Array.isArray(list)) { CUSTOM = null; return; }
  CUSTOM = {}; list.forEach(h => { const d = h && anyIso(h.date); if (d) CUSTOM[d] = String((h && h.name) || "Holiday").slice(0, 40); });
}
const isHoliday = (iso) => { if (CUSTOM) return !!CUSTOM[iso]; const y = +String(iso).slice(0, 4); if (!HOL[y]) HOL[y] = holidaysOf(y); return HOL[y].has(iso); };
const holidayName = (iso) => CUSTOM ? CUSTOM[iso] || "" : isHoliday(iso) ? "Holiday" : "";
const isWork = (iso) => dowOf(iso) <= 3 && !isHoliday(iso);   // Mon–Thu, not a holiday
function nextWork(iso) { let d = iso; for (let i = 0; i < 10 && !isWork(d); i++) d = addDays(d, 1); return d; }
const workAfter = (iso) => nextWork(addDays(iso, 1));
// v663 (Koy 2026-11-21: "Fridays can either be requested or put by hand, and they're 1.5 if they're over 40 hours a
// week"): a block a person puts on a Friday starts that Friday; the auto-schedule never picks one, and the days after
// it are ordinary workdays. A Friday that is a holiday still rolls on.
const isFri = (iso) => dowOf(iso) === 4 && !isHoliday(iso);
const startOf = (iso) => isFri(iso) ? iso : nextWork(iso);
const mondayOf = (d) => { const x = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12); x.setDate(x.getDate() - ((x.getDay() + 6) % 7)); return ymd(x); };
const DOW = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const md = (iso) => { const d = parseYmd(iso); return `${d.getMonth() + 1}/${d.getDate()}`; };
const short = (iso) => `${DOW[dowOf(iso)]} ${md(iso)}`;
const safeKey = (s) => String(s || "").replace(/[^A-Za-z0-9_]/g, "_").slice(0, 80) || "x";
// v682 (Grok's review, 2026-11-24: two people named James both printed as "James"): when two different active crew
// people share a first name, every name prints with a last initial ("James C.", "James L."). setDupFirsts() is told who is
// on the Crew Board each time the calendar is built; with nobody told, names print as before. board.find() reads
// "James C." back to the right person, and refuses to guess when a bare "James" fits two.
let DUP_FIRSTS = new Set();
const firstOf = (n) => { const p = String(n || "").trim().split(/\s+/), f = p[0] || "";
  return p.length > 1 && DUP_FIRSTS.has(f.toLowerCase()) ? f + " " + p[p.length - 1].charAt(0).toUpperCase() + "." : f; };
function setDupFirsts(users) {
  const by = {};
  (users || []).forEach(u => { if (!u || u.active === false || String(u.access || "").toLowerCase() === "contractor") return;
    const nm = String(u.name || "").trim().replace(/\s+/g, " "); if (!nm) return;
    const f = nm.split(" ")[0].toLowerCase(); (by[f] = by[f] || new Set()).add(nm.toLowerCase()); });
  DUP_FIRSTS = new Set(Object.keys(by).filter(f => by[f].size > 1));
}
const r1 = (n) => Math.round((Number(n) || 0) * 10) / 10;

// A block's days with clock times: each day starts at 7:00 plus the hours its people already had that day (auto
// blocks carry those in `times`), or at the time someone set on the first day (`t`, "HH:MM").
const DAY0 = 7;
const clock = (h) => { const m = Math.round(h * 60), hh = Math.floor(m / 60), mm = m % 60, ap = hh >= 12 ? "PM" : "AM"; return `${((hh + 11) % 12) + 1}:${String(mm).padStart(2, "0")} ${ap}`; };
const hhmmOf = (h) => { const m = Math.round(h * 60); return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`; };
const hoursOf = (t) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(t || "")); return m ? +m[1] + +m[2] / 60 : null; };
function slotsOf(plan) {
  if (!plan) return [];
  const t0 = hoursOf(plan.t), win = winOf(plan), pd = plan.pd || {};
  return planDays(plan).map((d, i) => {
    const ow = winOf(pd[d.date]);
    const from = ow ? ow[0] : win ? win[0] : i === 0 && t0 != null ? t0 : DAY0 + ((plan.times && plan.times[d.date]) || 0);
    return { date: d.date, hours: d.hours, from, to: from + d.hours, start: hhmmOf(from), label: `${clock(from)}–${clock(from + d.hours)}`, ...(d.staff ? { staff: d.staff, crew: d.crew } : {}), ...(d.none ? { none: true } : {}),
      ...(d.pw ? { pw: d.pw, crewH: d.crewH } : {}) };
  });
}

// The view: `weeks` weeks of Mon–Fri starting the Monday of `start`.
function viewDays(startIso, weeks) {
  const out = [];
  for (let w = 0; w < weeks; w++) for (let i = 0; i < 5; i++) { const iso = addDays(startIso, w * 7 + i); out.push({ iso, dow: i, fri: i === 4 }); }
  return out;
}

// Lay `hours` for `crew` people out on workdays from `startIso`: [{ iso, part }] where part is the
// share of a 10 h day (the last day can be partial). Stops at `endIso` and says how much is left.
function span(startIso, hours, crew, endIso) {
  const per = Math.max(1, Number(crew) || 1) * HPD;
  let days = Math.max(0, Number(hours) || 0) / per, d = nextWork(startIso);
  const used = [];
  for (let guard = 0; days > 1e-6 && guard < 400; guard++) {
    if (endIso && d > endIso) break;
    const part = Math.min(1, days); used.push({ iso: d, part: Math.round(part * 100) / 100 }); days -= part; d = workAfter(d);
  }
  return { used, days: Math.round((Number(hours) || 0) / per * 100) / 100, leftDays: Math.max(0, Math.round(days * 100) / 100), cut: days > 1e-6 };
}
// Workdays covered from startIso up to and including endIso (whole days).
function workdaysBetween(startIso, endIso) { let n = 0, d = nextWork(startIso); for (let g = 0; d <= endIso && g < 400; g++) { n++; d = workAfter(d); } return n; }
// The person-days a plan books: per day, hours for each person (the last day can be short).
// v661 (Koy 2026-11-20: "just let me select a start time and a finish time"): a plan with both `t` and `e` ("HH:MM")
// runs that window every day; its days follow from the hours (a trip's hours are the window times its people).
// Saved as a list (pdl: [{ d, n: [names], t, e }]) so a save replaces it whole.
// v678 (Koy 2026-11-21: "People should be able to be on the same job without having to be there all day ... why they
// can't be on the same block with different times"): a day can give each person their own start and finish. Saved as
// w: [{ n, t, e }] beside the day's people; the day's own t / e is then the span (earliest start to latest finish), so a
// build that doesn't know w reads everyone on for the whole span, which only ever blocks more, never less. In memory
// it is pd[day].pw = { name: { t, e } } (only people on that day, only valid windows).
const pwOf = (w, names) => { if (!Array.isArray(w) || !w.length) return null; const on = names ? new Set(names) : null, o = {};
  w.slice(0, 12).forEach(x => { const n = String((x && x.n) || "").slice(0, 60), a = hoursOf(x && x.t), b = hoursOf(x && x.e);
    if (n && a != null && b != null && b - a >= 0.25 && (!on || on.has(n))) o[n] = { t: x.t, e: x.e }; });
  return Object.keys(o).length ? o : null; };
const pdOf = (l) => { if (!Array.isArray(l) || !l.length) return null; const o = {};
  l.slice(0, 60).forEach(x => { const d = anyIso(x && x.d); if (!d) return; const e = {}; if (Array.isArray(x.n) && x.n.length) e.staff = x.n.slice(0, 12).map(n => ({ name: String(n || "").slice(0, 60) })).filter(y => y.name);
    if (hoursOf(x.t) != null && hoursOf(x.e) != null) { e.t = x.t; e.e = x.e; } if (x.x) e.skip = true; if (x.z) e.none = true;
    const pw = e.staff && pwOf(x.w, e.staff.map(y => y.name)); if (pw) e.pw = pw;
    if (e.staff || e.t || e.skip || e.none) o[d] = e; });
  return Object.keys(o).length ? o : null; };
// A saved plan (meetings/scramble__prefs.cal[key]) as the calendar holds it.
const planOf = (p) => ({ s: startOf(p.s), hours: Number(p.hours), crew: Math.max(1, Number(p.crew) || 1), staff: Array.isArray(p.staff) ? p.staff : [], by: p.by || "", at: p.at || "", ...(hoursOf(p.t) != null ? { t: p.t } : {}), ...(hoursOf(p.t) != null && hoursOf(p.e) != null ? { e: p.e } : {}), ...(pdOf(p.pdl) ? { pd: pdOf(p.pdl) } : {}) });
// One day's people with their own windows, normalised: { t, e, pw } where t / e is the span and pw is null when everyone
// shares one time. people: [{ name, t, e }].
function dayWindows(people) {
  const l = (people || []).filter(p => p && p.name && hoursOf(p.t) != null && hoursOf(p.e) != null);
  if (!l.length) return null;
  const a = Math.min(...l.map(p => hoursOf(p.t))), b = Math.max(...l.map(p => hoursOf(p.e)));
  const same = l.every(p => p.t === l[0].t && p.e === l[0].e);
  return { t: hhmmOf(a), e: hhmmOf(b), pw: same ? null : Object.fromEntries(l.map(p => [p.name, { t: p.t, e: p.e }])) };
}
// pd[day].pw as the saved list (w), for the screen's save and the server's.
const wOf = (pw) => pw ? Object.entries(pw).slice(0, 12).map(([n, x]) => ({ n, t: x.t, e: x.e })) : null;
// v678: the first stretch of `me` ([from, to]) that none of `others` covers, at least 15 minutes, or null when someone is
// always there. Any unit (hours or minutes); `min` is the shortest gap that counts (default a quarter hour).
function aloneGap(me, others, min) {
  const m = min == null ? 0.25 : min, iv = (others || []).filter(x => x && x[1] > me[0] && x[0] < me[1]).map(x => [Math.max(me[0], x[0]), Math.min(me[1], x[1])]).sort((a, b) => a[0] - b[0]);
  let at = me[0];
  for (const [a, z] of iv) { if (a - at >= m - 1e-6) return [at, a]; at = Math.max(at, z); if (at >= me[1]) return null; }
  return me[1] - at >= m - 1e-6 ? [at, me[1]] : null;
}
// A person's own clock window on a slot: [from, to] in hours.
const ownWin = (d, name) => (d && d.pw && d.pw[name]) || (d ? [d.from, d.to] : null);
const winOf = (plan) => { const a = hoursOf(plan && plan.t), b = hoursOf(plan && plan.e); return a != null && b != null && b - a >= 0.25 ? [a, b] : null; };
// v661 (Koy 2026-11-20: "I need it to show who's scheduled there that day that I clicked it and then let me have a time:
// full day, half day, or ... custom times"): `pd` is one day's own people and/or window ({ iso: { staff, t, e } });
// the job's hours run on through its other days as before.
function planDays(plan) {
  if (!plan || !plan.s) return [];
  const win = winOf(plan), pd = plan.pd || {};
  if (win || Object.keys(pd).length) {
    const crew = Math.max(1, Number(plan.crew) || 1), t0 = hoursOf(plan.t);
    let left = Math.max(0, Number(plan.hours) || 0), d = startOf(plan.s); const out = [];   // crew-hours
    for (let g = 0; left > 1e-6 && g < 120; g++) {
      if (pd[d] && pd[d].skip) { d = workAfter(d); continue; }   // v662: a day nobody on it is free (a forecast tail)
      const o = pd[d] || {}, st = Array.isArray(o.staff) && o.staff.length ? o.staff : null, cd = st ? st.length : crew, ow = winOf(o);
      const per = ow ? ow[1] - ow[0] : win ? win[1] - win[0] : Math.max(0.25, HPD - (plan.times && plan.times[d] || (g === 0 && t0 != null ? Math.max(0, t0 - DAY0) : 0)));
      // v678: a day where people have their own times takes each person's own hours, as set
      const pw = st && ow && o.pw ? Object.fromEntries(st.map(x => x && o.pw[x.name] ? [x.name, [hoursOf(o.pw[x.name].t), hoursOf(o.pw[x.name].e)]] : null).filter(Boolean)) : null;
      if (pw && Object.keys(pw).length) {
        const crewH = st.reduce((a, x) => a + (pw[x.name] ? pw[x.name][1] - pw[x.name][0] : per), 0);
        out.push({ date: d, hours: Math.round(per * 4) / 4, staff: st, crew: cd, pw, crewH: Math.round(crewH * 4) / 4 }); left -= crewH; d = workAfter(d); continue;
      }
      const h = Math.min(per, left / cd);
      // v663 (Koy 2026-11-19: "remove everybody from a job, and it just turns red"): a day marked none keeps its place and hours, with nobody on it
      out.push({ date: d, hours: Math.round(h * 4) / 4, ...(o.none && !st ? { staff: [], crew: 0, none: true } : st ? { staff: st, crew: cd } : {}) }); left -= h * cd; d = workAfter(d);
    }
    return out.filter(x => x.hours > 0); }
  const crew = Math.max(1, Number(plan.crew) || 1);
  let left = Math.max(0, Number(plan.hours) || 0) / crew, d = startOf(plan.s);
  const out = [];
  // a day that starts late (after a trip, or a start time someone set) ends at 5:00 like the rest; the hours carry on
  const t0 = hoursOf(plan.t), off = (date, i) => (plan.times && plan.times[date]) || (i === 0 && t0 != null ? Math.max(0, t0 - DAY0) : 0);
  for (let g = 0; left > 1e-6 && g < 120; g++) { const h = Math.min(Math.max(0.25, HPD - off(d, g)), left); out.push({ date: d, hours: Math.round(h * 4) / 4 }); left -= h; d = workAfter(d); }
  return out.filter(x => x.hours > 0);
}

// Simpro schedule rows → { "<job no>": { iso: { who: [first names], hrs } } }. Days with under 2 crew
// hours on a job (time-clock blips) are left off. Two people with the same first name get an initial.
function bookingsByNo(schedules, floor) {
  const min = floor == null ? 2 : floor;   // v663: a return trip can be a half-hour visit; trips read with a lower floor
  const rows = (schedules || []).filter(s => s && s.Type === "job" && s.Reference && s.Date);
  const firsts = {};
  rows.forEach(s => { const n = (s.Staff && s.Staff.Name) || ""; const f = firstOf(n); (firsts[f] = firsts[f] || new Set()).add(n); });
  const label = (n) => { const f = firstOf(n); if ((firsts[f] || new Set()).size < 2) return f; const p = String(n).trim().split(/\s+/); return f + " " + (p[p.length - 1] || "").charAt(0) + "."; };
  const out = {};
  rows.forEach(s => {
    const no = String(s.Reference).split("-")[0], iso = String(s.Date).slice(0, 10);
    const hrs = (s.Blocks || []).reduce((a, b) => a + (Number(b && b.Hrs) || 0), 0) || Number(s.TotalHours) || 0;
    const day = ((out[no] = out[no] || {})[iso] = out[no][iso] || { who: [], hrs: 0, names: [], win: {} });
    const fullN = (s.Staff && s.Staff.Name) || "";
    // v663: the day's real clock window (earliest start to latest end), so a clash check doesn't assume 7:00
    (s.Blocks || []).forEach(b => { const a = hoursOf(String((b && b.StartTime) || "").slice(0, 5)), z = hoursOf(String((b && b.EndTime) || "").slice(0, 5));
      if (a != null && z != null && z > a) { day.from = day.from == null ? a : Math.min(day.from, a); day.to = day.to == null ? z : Math.max(day.to, z);
        if (fullN) (day.win[fullN] = day.win[fullN] || []).push([a, z]); } });   // v663: each person's own times, so two half days on two jobs aren't read as a double-book
    const full = (s.Staff && s.Staff.Name) || "", w = label(full);
    if (w && !day.who.includes(w)) { day.who.push(w); day.names.push(full); }
    day.hrs += hrs;
  });
  Object.keys(out).forEach(no => Object.keys(out[no]).forEach(iso => { if (out[no][iso].hrs < min) delete out[no][iso]; else out[no][iso].hrs = r1(out[no][iso].hrs); }));
  return out;
}

// A phase's Materials cards: ordered when any card was ordered / picked up / delivered.
function poState(cards) {
  const list = (Array.isArray(cards) ? cards : []).filter(Boolean);
  if (!list.length) return "none";
  return list.some(c => c.ordered || c.pickedUp || c.deliveredToShop) ? "ordered" : "notOrdered";
}
const tripIso = (t) => anyIso((t && (t.rtStatusDate || t.scheduledDate || t.date)) || "");
const tripOpen = (t) => t && !t.signedOff && t.rtStatus !== "complete";
// A trip's time, from its est. time ("time", carried from a change order or typed on the trip): "3", "3 hrs",
// "2.5 hours", "30 min", "half day", "1 day", "2 days". Hours per person; "" when it doesn't say.
function tripHours(v) {
  const t = String(v == null ? "" : v).toLowerCase().trim(); if (!t) return 0;
  if (/half/.test(t)) return HPD / 2;
  // v682: "1 hr 30 min", "1 hour 30 minutes", "1h30m" read as an hour and a half (they used to read as 1 hour)
  const hm = /(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hour|hours)(?![a-z])\D*?(\d+)\s*(?:m|min|mins|minute|minutes)(?![a-z])/.exec(t);
  if (hm && !/day/.test(t)) return Math.min(HPD, Math.round((parseFloat(hm[1]) + parseFloat(hm[2]) / 60) * 4) / 4);
  const n = parseFloat((t.match(/\d+(\.\d+)?/) || [])[0]);
  if (/day/.test(t)) return (n > 0 ? n : 1) * HPD;
  if (!(n > 0)) return /full|all/.test(t) ? HPD : 0;
  if (/min/.test(t) && !/h(ou)?r/.test(t)) return Math.max(0.25, Math.round(n / 60 * 4) / 4);
  return Math.round(n * 4) / 4;
}
const TRIP_DEFAULT_H = 4;   // a trip with no time on it: half a day, held so someone sets it
const plain = (s) => String(s || "").replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
// An Upcoming row's number: "#1331 - Becker Residence" → "1331"
const upNo = (u) => { const m = /#\s*(\d{2,6})/.exec(String((u && u.name) || "")); return m ? m[1] : ""; };
const upName = (u) => String((u && u.name) || "").replace(/^\s*#\s*\d+\s*[-–:]?\s*/, "").trim() || String((u && u.name) || "");

const DONE = ["complete", "invoice"];
const LIVE = ["inprogress", "scheduled", "date_confirmed", "waiting_date", "waiting"];
const KIND_TAG = { rough: "Rough-in", finish: "Finish", service: "Booked" };

// ── v656: the auto-schedule (Josh's rules, plan approved Nov 18; Koy Nov 19) ─────────────────────────────
// Crews come from the Crew Board (settings/users: title, foremanId, active), as Koy keeps it. A foreman's crew
// is the foreman plus every active person whose foremanId is that foreman. A jr foreman, lead or crew member
// runs with their foreman's crew. Unassigned people are never scheduled (Koy: "unassigned members should not
// be scheudled"). Inactive people are left off.
const lc = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
// Title as the Crew Board reads it (App.js crewBoardTitle): admins are never on a crew.
const isComU = (u) => String((u && u.division) || "").toLowerCase() === "commercial";
const boardTitle = (u) => u.title || (["admin", "justin", "jeromy"].includes(u.role) ? "admin" : ["foreman", "lead", "crew"].includes(u.role) ? u.role : "crew");
function crewBoard(users) {
  // v677 (Koy 2026-11-20: "Leave Paul off the calendar and anybody that's not assigned to a team off the calendar as
  // well"): someone with contractor access isn't crew, whatever their title, so they are never on the board: not in
  // the open names, not scheduled, not bookable from here. People with no foreman were already left off.
  const act = (users || []).filter(u => u && String(u.name || "").trim() && u.active !== false && String(u.access || "").toLowerCase() !== "contractor");
  // v694 fix 4a (Koy 2026-11-20: "Got to remember that Zane and Braden are mainly commercial"; Abe and Jose too): the
  // Crew Board marks a person Commercial (division: "commercial" on their team row). A commercial person, or a crew
  // whose foreman is commercial, is left off the residential crews: never scheduled here, never counted open or under
  // 10 hours. Nobody is marked by guesswork; Koy sets each person on the Crew Board.
  const isCom = isComU;
  const crews = {};
  act.forEach(u => { if (boardTitle(u) === "foreman" && !isCom(u)) crews[u.id] = { id: u.id, foreman: u.name, people: [u.name], title: { [u.name]: "foreman" } }; });
  act.forEach(u => { const t = boardTitle(u); if (t !== "foreman" && t !== "admin" && !isCom(u) && u.foremanId && crews[u.foremanId]) { crews[u.foremanId].people.push(u.name); crews[u.foremanId].title[u.name] = t; } });
  // "Daegan Smith", "Daegan", "Louis H." → the one active person it can only mean
  const find = (name) => {
    const n = lc(name).replace(/\./g, ""); if (!n) return null;
    const exact = act.filter(u => lc(u.name) === n); if (exact.length === 1) return exact[0];
    const [f, l] = n.split(" ");
    const m = act.filter(u => { const p = lc(u.name).split(" "); return p[0] === f && (!l || (p.length > 1 && p[p.length - 1].startsWith(l))); });
    if (m.length === 1) return m[0];
    // v663: the other way round too. Simpro's "Daegan Smith" is the Crew Board's "Daegan" when only one person there goes by that first name alone
    const one = l ? act.filter(u => lc(u.name) === f) : [];
    return one.length === 1 ? one[0] : null;
  };
  const crewOfUser = (u) => !u || isCom(u) ? null : boardTitle(u) === "foreman" ? crews[u.id] || null : boardTitle(u) === "admin" ? null : (u.foremanId && crews[u.foremanId]) || null;
  // Set pairs (Koy 2026-11-19: "we need to know which junior foreman is with which apprentice, which lead is with
  // which apprentice ... so that we can schedule by that instead of guessing at who the pairs are"), then "I need to be
  // able to pair anybody with anybody". A pair counts when both point at each other, any role, any crew; a one-sided
  // pointer is ignored, never guessed. Someone Unassigned keeps their pair on the board but is never scheduled.
  const byId = {}; act.forEach(u => { byId[u.id] = u; });
  const pairs = {};
  act.forEach(u => { const o = u.pairId && byId[u.pairId]; if (o && o.pairId === u.id && o.id !== u.id && boardTitle(u) !== "admin" && boardTitle(o) !== "admin") pairs[u.name] = o.name; });
  // v697 (Koy 2026-12-01, the two Jameses: "James's set pair is Trever" didn't say which James): the name a message uses.
  // A first name alone, unless someone else active on the board shares it, then the full name.
  const short = (name) => { const n = String(name || "").trim().replace(/\s+/g, " "), f = n.split(" ")[0] || "", fl = f.toLowerCase();
    return act.filter(u => lc(u.name).split(" ")[0] === fl).length > 1 ? n : f; };
  return { crews, find, crewOf: (name) => crewOfUser(find(name)), crewOfUser, pairs, partnerOf: (name) => pairs[name] || "", short };
}

// Lays forecast blocks for what isn't booked: rough-in first, then finish, at 10 h days Mon–Thu, never over a
// Simpro booking, a kept plan or another auto block for the same person. Kept plans (placed or moved by hand) are
// never touched. Anything it shouldn't decide alone goes to Needs you: a held block (placed, hatched, not booked
// until someone keeps it) or no block with the reason. Returns the Needs you list.
function autoPlan(items, { board, schedules, plans, todayIso, end, offByDay = {}, whatIf = false }) {
  // Hours each person already has each day (Koy 2026-11-19: "none of them have time assignments. tuhaye hollow RT
  // monday wont take all day"): a short trip leaves the rest of the day for another job.
  const used = {};                                   // person (lower case) → { iso: hours }
  // v663: a person is one person whatever a source calls them. Simpro's "Daegan Smith" and the Crew Board's "Daegan"
  // share one key, so a Simpro booking always blocks the Crew Board person (it used to be kept under the Simpro name).
  const keyMemo = {};
  const keyOf = (name) => { const raw = lc(name); if (keyMemo[raw] == null) { const u = board.find(name); keyMemo[raw] = u ? lc(u.name) : raw; } return keyMemo[raw]; };
  const usedOn = (name, iso) => ((used[keyOf(name)] || {})[iso]) || 0;
  const mark = (name, iso, h) => { const k = keyOf(name); const m = used[k] = used[k] || {}; m[iso] = Math.min(HPD, (m[iso] || 0) + (h == null ? HPD : h)); };
  Object.entries(offByDay).forEach(([iso, names]) => names.forEach(n => mark(n, iso)));   // nobody is booked on a day off
  const free = (names, iso, need) => names.every(n => usedOn(n, iso) + (need == null ? HPD : need) <= HPD + 1e-6);
  const PH_NEED = HPD / 2;   // a job can start a person's day after a trip of up to half a day
  // v663: hours here are counted from 7:00 on, so a Simpro booking that starts later in the day (a 1:00 PM trip,
  // an afternoon off) holds that person's whole day, the same rule v661 gave late-start plans. Nothing is laid
  // "after" hours that are really in the afternoon.
  const perDay = {}, lateDay = {};
  (schedules || []).forEach(s => { if (!s || !s.Date || !s.Staff || !s.Staff.Name) return;
    const k = s.Staff.Name + "|" + String(s.Date).slice(0, 10);
    perDay[k] = (perDay[k] || 0) + ((s.Blocks || []).reduce((a, b) => a + (Number(b && b.Hrs) || 0), 0) || Number(s.TotalHours) || 0);
    (s.Blocks || []).forEach(b => { const st = hoursOf(String((b && b.StartTime) || "").slice(0, 5)); if (st != null && st > DAY0 + 0.25) lateDay[k] = true; }); });
  Object.keys(perDay).forEach(k => { const [n, iso] = k.split("|"); mark(n, iso, lateDay[k] ? HPD : Math.max(0.25, perDay[k])); });
  const crewNames = (it) => { const c = board.crewOf(it.foreman) || board.crewOf(it.jlead); return c ? c.people : []; };
  // what is already planned holds its people
  const hold = (it, f, who) => {
    // a block set to start after 7:00 holds the person's whole day, so nothing auto lands under it (v661: no double booking)
    const late = (hoursOf(f.t) || DAY0) > DAY0 + 1e-6;
    // v678: each person by their own window that day, when they have one
    slotsOf(f).forEach(d => { if (d.date <= end) (d.staff ? d.staff.map(x => x && x.name).filter(Boolean) : who).forEach(n => { const w = ownWin(d, n);
      mark(n, d.date, late || w[0] > DAY0 + 1e-6 && (it.plan || f.src === "duet") ? HPD : w[1] - w[0]); }); });
  };
  items.forEach(it => { if (!it.plan) return; const names = (it.plan.staff || []).map(x => x && x.name).filter(Boolean); hold(it, it.plan, names); });   // v663: a plan with no names has nobody on it (shown red), so it holds nobody
  // v662: the forecast tail after Simpro's last booked day (its people are the last booked day's crew) is checked day
  // by day like any other block (Koy 2026-11-20: "If they're scheduled somewhere else, that time is blocked off. Can't
  // even happen"): someone off, or with over half the day already taken, comes off that day; a day starts after what its
  // people already have; a day with nobody left (or one crew member alone) is skipped and the hours run on.
  const titleOf = (n) => { const c = board.crewOf(n); const u = board.find(n); return (c && u && c.title && c.title[u.name]) || ""; };
  // v670: a block Duet proposed holds its people too, so the auto-schedule lays its own guesses around it
  items.forEach(it => { if (it.plan || !it.auto || it.auto.src !== "duet") return; hold(it, it.auto, (it.auto.staff || []).map(x => x && x.name).filter(Boolean)); it.onCal = true; it.inList = false; });
  // v694 (auto-scheduler fixes, Koy 2026-12-01): one block laid out day by day. Each day it has the people on it who are
  // free that day (someone off or booked is off that day only, and the hours run on). A day with nobody, or with one crew
  // member alone, is skipped. A foreman, jr foreman or lead alone only goes when their set pair is off that day (Koy:
  // "a lead, junior foreman or foreman can be alone only when their set pair is off that day"); otherwise the day is
  // skipped and flagged for Koy's call. skip(name, day) leaves someone off a day for another reason (fix 3).
  const LEADS = ["foreman", "jrforeman", "lead"];
  const canonN = (n) => { const u = board.find(n); return u ? u.name : n; };
  const pairOffOn = (n, d) => { const q = board.partnerOf(canonN(n)); return !!q && (offByDay[d] || []).includes(q); };
  const layRun = (it, f, who, skip, solo, cap) => {
    const pd = {}, times = {}, lone = {}, ms = []; let left = Math.max(0, Number(f.hours) || 0), d = nextWork(f.s);
    const markR = (n, iso, h) => { const k = keyOf(n), was = (used[k] || {})[iso] || 0; mark(n, iso, h); ms.push([n, iso, ((used[k] || {})[iso] || 0) - was]); };
    for (let g = 0; left > 1e-6 && g < 120 && d <= end; g++, d = workAfter(d)) {
      let on = who.filter(n => usedOn(n, d) <= PH_NEED + 1e-6 && !(skip && skip(n, d)));
      // v694 fix 7: at most `cap` on a day, never cutting a set pair in two at the edge
      if (cap && on.length > cap) { const all = on; on = all.slice(0, cap); const lastP = on[on.length - 1], q = board.partnerOf(canonN(lastP));
        if (on.length > 2 && q && !on.map(canonN).includes(q) && all.map(canonN).includes(q)) on = on.slice(0, -1); }
      if (!on.length || (on.length === 1 && !(LEADS.includes(titleOf(on[0])) && (solo || pairOffOn(on[0], d))))) {
        if (on.length === 1 && LEADS.includes(titleOf(on[0]))) { const k = firstOf(on[0]); (lone[k] = lone[k] || []).push(md(d)); }
        pd[d] = { skip: true }; continue; }
      if (on.length !== who.length) pd[d] = { staff: on.map(name => ({ name })) };
      const st = Math.min(HPD - 0.25, Math.max(0, ...on.map(n => usedOn(n, d)))); if (st > 0) times[d] = st;
      const h = Math.min(HPD - st, left / on.length); on.forEach(n => markR(n, d, st > 0 ? HPD : h)); left -= h * on.length;
    }
    if (Object.keys(pd).length) f.pd = pd; if (Object.keys(times).length) f.times = times;
    Object.defineProperty(f, "_m", { value: ms, enumerable: false, configurable: true, writable: true });   // what it marked, so a push can lay it again
    Object.entries(lone).forEach(([n, ds]) => it.flags.push(`${n} would be alone on it ${ds.slice(0, 3).join(", ")}${ds.length > 3 ? ` and ${ds.length - 3} more days` : ""}, so ${ds.length > 1 ? "those days are" : "that day is"} skipped: needs Koy's call`));
  };
  // v694 fix 4b: the forecast tail brings each person's set pair when the pair is on a crew (as a return trip does), so a
  // set pair stays together and a lead isn't sent alone while their pair sits open.
  const withPairs = (who) => { const out = who.slice(), have = new Set(who.map(canonN));
    who.forEach(n => { const q = board.partnerOf(canonN(n)); if (q && board.crewOf(q) && !have.has(q)) { have.add(q); out.push(q); } }); return out; };
  items.filter(it => it.auto && !it.plan && it.auto.src !== "duet").sort((a, b) => (a.push ? 0 : 1) - (b.push ? 0 : 1) || (a.auto.s < b.auto.s ? -1 : a.auto.s > b.auto.s ? 1 : 0)).forEach(it => {
    const f = it.auto, names = (f.staff || []).map(x => x && x.name).filter(Boolean);
    const lastDay = it.booked.length ? it.booked[it.booked.length - 1] : null;
    const who0 = names.length ? names : ((lastDay && lastDay.names) || []);
    // v663: someone Unassigned (or an admin) on the Crew Board is never forecast, even when Simpro had them on the last
    // booked day; a name the Crew Board doesn't know stays, flagged. The tail's head count is its own people, not the
    // biggest day Simpro ever had, so the block, the hours and Book all mean the same people.
    const who1 = who0.filter(n => { const u = board.find(n); if (u && !board.crewOfUser(u)) { it.flags.push(`${firstOf(n)} is ${isComU(u) ? "commercial" : "unassigned"} on the Crew Board, so left off the forecast`); return false; }
      if (!u) it.flags.push(`${n} is booked in Simpro but isn't on the Crew Board`); return true; });
    if (!who1.length) { it.auto = null; return; }
    const who = withPairs(who1);
    if (!names.length || who.length !== names.length) { f.staff = who.map(name => ({ name })); f.crew = who.length; }
    layRun(it, f, who);
    if (it.endedPlan) { it.onCal = true; it.inList = false; }
  });
  const first = workAfter(todayIso);
  const fit = (names, from, nDays, last) => {
    for (let s = nextWork(from), g = 0; s <= last && g < 120; s = workAfter(s), g++) {
      let d = s, ok = true;
      for (let i = 0; i < nDays && d <= end; i++, d = workAfter(d)) if (!free(names, d, PH_NEED)) { ok = false; break; }
      if (ok) return s;
    }
    return "";
  };
  const take = (names, s, hours, crew) => planDays({ s, hours, crew }).forEach(d => { if (d.date <= end) names.forEach(n => mark(n, d.date, d.hours)); });
  const needs = [];
  // v663 (rule: "a job with nobody on it stays on its day in red"): a job the auto-schedule can't staff keeps a red
  // marker on the day it was meant for (its start date, or the next workday for work under way).
  const redOn = (it, iso) => { const d = nextWork(iso && iso > todayIso ? iso : todayIso); if (d <= end) it.redDay = d; };
  const need = (it, why) => { it.need = why; it.inList = false; needs.push({ key: it.key, why, held: false });
    redOn(it, (it.start && it.start.iso) || ""); };
  const place = (it, names, s, hours, held, label) => {
    // each day starts when the last of its people is free (7:00 plus what they already have that day)
    const times = {}; let left = hours / Math.max(1, names.length);
    for (let d = nextWork(s), g = 0; left > 1e-6 && g < 120; d = workAfter(d), g++) {
      const st = Math.min(HPD - 0.25, Math.max(0, ...names.map(n => usedOn(n, d))));
      if (st > 0) times[d] = st; left -= Math.min(HPD - st, left);
    }
    it.auto = { s, hours, crew: names.length, staff: names.map(name => ({ name })), team: label, src: "auto", held: held || "", times };
    // v663: a day that starts late sits in the afternoon, so it holds its people's whole day; nothing else is laid "after" it on top
    planDays(it.auto).forEach(d => { if (d.date <= end) names.forEach(n => mark(n, d.date, times[d.date] ? HPD : d.hours)); });
    it.onCal = true; it.inList = false;
    if (held) needs.push({ key: it.key, why: held, held: true });
  };
  const label = (c) => c ? firstOf(c.foreman) + "'s crew" : "";
  // v694 fix 2: a rough-in or finish is laid day by day for the team it got (layRun), not as one fixed run the whole team
  // must be free for, so one day off weeks out no longer drops someone from the whole job.
  const placeRun = (it, names, s, hours, held, lab, skip, solo) => {
    const f = { s, hours, crew: names.length, staff: names.map(name => ({ name })), team: lab, src: "auto", held: held || "" };
    layRun(it, f, names, skip, solo); if (!f.times) f.times = {};
    it.auto = f; it.onCal = true; it.inList = false;
    if (held) needs.push({ key: it.key, why: held, held: true });
  };

  // v671 (Koy 2026-11-18 plan, open until now): an Upcoming job (not a job in the app yet) is a candidate once its start
  // is CONFIRMED, so a promised start is never just a row on a list. With a foreman and bid hours it is placed; without,
  // it goes to Needs you and sits red on its day.
  const isCand = (it) => !it.plan && !it.auto && !it.off && (!it.upcoming || !!(it.start && it.start.iso && (whatIf || it.start.conf))) && it.kind !== "service";
  const sIso = (it) => (it.start && it.start.iso) || "";
  const trips = items.filter(it => isCand(it) && it.kind === "trip" && !it.booked.length);
  const phases = items.filter(it => isCand(it) && (it.kind === "rough" || it.kind === "finish") && !it.bookedAhead && !it.hold
    && it.start && (it.start.started || (sIso(it) && sIso(it) <= end)));   // v663 (Koy: "estimated starts as well, and we can take them off. That way, it doesn't get missed")
  const ord = (a, b) => (a.push ? 0 : 1) - (b.push ? 0 : 1) || (a.start.started ? 0 : 1) - (b.start.started ? 0 : 1) || (sIso(a) < sIso(b) ? -1 : sIso(a) > sIso(b) ? 1 : 0) || String(a.no).localeCompare(String(b.no), undefined, { numeric: true });
  const fixed = trips.filter(t => t.start && !t.start.by), byTrips = trips.filter(t => !t.start || t.start.by);

  // Return trips: on their date, in a pair. Koy 2026-11-19: "They don't get sent by themselves anywhere: sometimes leads,
  // sometimes junior foreman, sometimes foreman, but for the most part we travel in at least pairs of two." So a trip is
  // its person (or, with none set, someone who can lead it from the job's foreman's crew: the job's own foreman / lead
  // first, then a lead, jr foreman, the foreman) plus one more from that crew, crew members first. A lead, jr foreman or
  // foreman may go alone only when no second person is free, held; a crew member never goes alone. One with no date or a
  // schedule-by date goes on the first open day (before that date) a pair is free.
  const doTrip = (it) => {
    const s = it.start, th = Math.min(HPD, it.tripH || TRIP_DEFAULT_H); let c, lead0 = [], noCrew = false;
    if (it.who) {
      const u = board.find(it.who);
      if (!u) return need(it, `${it.who} isn't on the Crew Board`);
      c = board.crewOfUser(u);
      if (!c) return need(it, `${firstOf(u.name)} is ${isComU(u) ? "commercial" : "unassigned"} on the Crew Board`);
      lead0 = [u.name];
    } else {
      c = board.crewOf(it.foreman) || board.crewOf(it.jlead);
      if (!c) return need(it, it.foreman ? `No crew on the trip, and ${it.foreman} has no crew on the Crew Board` : "No date or crew set in Command Center");
      noCrew = true;
    }
    const tt = c.title || {}, canLead = (p) => ["foreman", "jrforeman", "lead"].includes(tt[p]);
    const runner = [board.find(it.foreman), board.find(it.jlead)].filter(Boolean).map(x => x.name).filter(x => c.people.includes(x));
    const leadRank = (p) => runner.includes(p) && tt[p] !== "foreman" ? 0 : tt[p] === "lead" ? 1 : tt[p] === "jrforeman" ? 2 : tt[p] === "foreman" ? 3 : 9;
    const leaders = lead0.length ? lead0 : c.people.filter(canLead).sort((x, y) => leadRank(x) - leadRank(y));
    const mate = (first) => board.partnerOf(first);   // their set pair goes first, from any crew, never someone Unassigned
    const mates = (first) => [...(mate(first) && !c.people.includes(mate(first)) && board.crewOf(mate(first)) ? [mate(first)] : []), ...c.people].filter(p => p !== first).sort((x, y) => (x === mate(first) ? -1 : 0) - (y === mate(first) ? -1 : 0) || (tt[x] === "crew" ? 0 : tt[x] === "lead" ? 1 : 2) - (tt[y] === "crew" ? 0 : tt[y] === "lead" ? 1 : 2));
    // who goes on day d: a pair if there is one; else a lone leader (held); else nobody
    // v663 (Koy 2026-11-20: "there are teams scheduled together that aren't teams ... within the crew board they are pairs
    // as well"): a set pair goes together. Someone whose pair is free goes with that person and nobody else. Someone with no
    // set pair, or whose pair is off or already booked that day, goes with another person in the same spot. Nobody is
    // taken away from a pair that could go together, just to fill a seat.
    const okMate = (p) => { const q = board.partnerOf(p); return q && board.crewOf(q) ? q : ""; };
    const crewFor = (d) => {
      for (const l of leaders) { if (!free([l], d, th)) continue; const q = okMate(l);
        if (q && free([q], d, th)) return { names: [l, q] };
        const m = mates(l).find(p => p !== q && free([p], d, th) && !(okMate(p) && free([okMate(p)], d, th))); if (m) return { names: [l, m] }; }
      if (!lead0.length) { const fr = c.people.filter(p => free([p], d, th));
        const pr = fr.find(p => okMate(p) && free([okMate(p)], d, th)); if (pr) return { names: [pr, okMate(pr)] };
        const two = fr.filter(p => !(okMate(p) && free([okMate(p)], d, th))); if (two.length >= 2) return { names: two.slice(0, 2) }; }
      const solo = leaders.find(l => free([l], d, th) && canLead(l));
      return solo ? { names: [solo], solo: true } : null;
    };
    if (s && !s.by && !isWork(s.iso)) return need(it, `Set for ${short(s.iso)}, ${isHoliday(s.iso) ? "a holiday" : "Fridays are volunteer only"}`);
    // v696 (Koy 2026-12-01: "Why is it scheduled if it's on hold?"): a trip with no date and nobody on it isn't laid on a
    // day and takes nobody's time. It waits under Needs you until someone picks a day or a person.
    if (!s && noCrew) { need(it, "No date or crew set in Command Center. Pick a day or a person"); delete it.redDay; return; }
    const notes = [];
    if (!s) notes.push("No date set in Command Center, so it's on the first open day");
    else if (noCrew) notes.push("No crew set in Command Center");
    const go = (d, r, pre) => {
      // v674 (Koy 2026-11-20: "Sometimes people are going to be alone because their help is out of town, so Louis alone
      // in Mangum should be fine"): a leader alone because their set pair is off that day is placed, not held.
      const pairOff = r.solo && okMate(r.names[0]) && (offByDay[d] || []).includes(okMate(r.names[0]));
      if (pairOff) it.flags.push(`${firstOf(r.names[0])} goes alone ${md(d)}: ${firstOf(okMate(r.names[0]))} is off`);
      const why = [...(pre ? [pre] : []), ...(r.solo && !pairOff ? [`Only ${firstOf(r.names[0])} free that day, no second person`] : []), ...notes].join(". ");
      return place(it, r.names, d, th * r.names.length, why, firstOf(r.names[0]) + (r.names[1] ? " + " + firstOf(r.names[1]) : ""));
    };
    const alone = lead0.length && !canLead(lead0[0]) ? `${firstOf(lead0[0])} is crew and can't go alone, and no one on ${label(c)} is free with them` : "";
    // v694 fix 5 (Koy: return trips past their date and not done must show and get done): a missed trip is treated like
    // one due today. It goes on the first day its person (and a partner) is free, held so it stays under Needs you.
    if (s && !s.by && s.iso < todayIso) {
      let soloAt = null;
      for (let d = nextWork(first), g = 0; d <= end && g < 120; d = workAfter(d), g++) {
        const r = crewFor(d); if (!r) continue;
        if (!r.solo) return go(d, r, `Was set for ${md(s.iso)}, not done. Moved to ${short(d)}`); if (!soloAt) soloAt = { d, r };
      }
      if (soloAt) return go(soloAt.d, soloAt.r, `Was set for ${md(s.iso)}, not done. Moved to ${short(soloAt.d)}`);
      return need(it, `Was set for ${md(s.iso)}, not done. ${alone || `No pair free through ${md(end)}`}. Pick a new date`);
    }
    if (!s || s.by) {
      const last = s ? (s.iso < end ? s.iso : end) : end;
      let soloAt = null;
      for (let d = nextWork(first), g = 0; d <= last && g < 120; d = workAfter(d), g++) {
        const r = crewFor(d); if (!r) continue;
        if (!r.solo) return go(d, r); if (!soloAt) soloAt = { d, r };
      }
      if (soloAt) return go(soloAt.d, soloAt.r);
      if (s) {   // nobody free by its date: the first open day after it, held, so it's still on the calendar
        for (let d = workAfter(last), g = 0; d <= end && g < 120; d = workAfter(d), g++) {
          const r = crewFor(d); if (r) return go(d, r, `Wanted by ${md(s.iso)}, but no pair from the crew is free until ${md(d)}`);
        }
      }
      return need(it, alone || (s ? `No pair free before ${md(s.iso)}` : `No one on ${label(c)} free through ${md(end)}`));
    }
    if (s.iso > end) return;
    const r = crewFor(s.iso);
    if (!r) return need(it, alone || `${lead0.length ? firstOf(lead0[0]) + " or a partner" : "No pair from " + label(c)} free ${short(s.iso)}`);
    go(s.iso, r);
  };
  // Crews (Koy 2026-11-19): "keep the crews at least four on a job if we can. But if there are two jobs going at
  // the same time for a foreman, then the junior foreman is first up to take the job that the foreman's not on."
  // A job gets one head (its own foreman / lead on the board if free, else the crew's foreman, else a jr foreman)
  // and up to 4 people, the other heads kept back for the crew's other jobs. When another of the crew's jobs
  // wants the same days, this one leaves room for it (the second job's head plus one); a job that can't get 4
  // goes on with fewer, held under Needs you. A crew under 4 people goes out whole.
  const crewKey = (it) => { const c = board.crewOf(it.foreman) || board.crewOf(it.jlead); return c ? c.id : ""; };
  const doneKeys = new Set();
  const fromOf = (it) => it.after && it.after > first ? it.after : it.start.started || !sIso(it) || sIso(it) < first ? first : nextWork(sIso(it));
  // v682 (Koy 2026-11-24: "if all these jobs started on their estimated start date, this is what it would look like"): the
  // what-if view lays an Upcoming job out on its estimated start too, not only a confirmed one. One with no foreman gets
  // the least-booked crew that does residential work (the next four weeks, hours per person), marked as a guess. Only
  // when buildCalendar is asked for whatIf; the normal calendar never runs this.
  const resiCrewIds = new Set();
  if (whatIf) items.forEach(x => { if (x.upcoming) return; const c0 = board.crewOf(x.foreman) || board.crewOf(x.jlead); if (c0) resiCrewIds.add(c0.id); });
  const provisionalCrew = () => {
    let best = null;
    Object.values(board.crews).filter(c0 => resiCrewIds.has(c0.id) && c0.people.length >= 2).forEach(c0 => {
      let h = 0; for (let d = nextWork(first), g = 0; g < 20 && d <= end; d = workAfter(d), g++) c0.people.forEach(p => { h += usedOn(p, d); });
      const load = h / c0.people.length;
      if (!best || load < best.load - 1e-6 || (Math.abs(load - best.load) < 1e-6 && c0.people.length > best.c.people.length)) best = { c: c0, load };
    });
    return best ? best.c : null;
  };
  let skipFor = () => null;   // v694 fix 3 sets it before the estimated starts are laid
  const doPhase = (it) => {
    doneKeys.add(it.key);
    if (whatIf && it.upcoming) {
      it.whatIf = true;
      if (!(board.crewOf(it.foreman) || board.crewOf(it.jlead))) { const pc = provisionalCrew();
        if (pc) { it.foreman = pc.foreman; it.provisional = true; it.flags.push(`What-if crew: no foreman on this job yet, so ${firstOf(pc.foreman)}'s crew, the least booked, is used`); } }
    }
    if (it.done100) return need(it, `${it.tag} is at 100% with nothing left open. Mark it Complete on the job`);
    if (it.over && !it.leftBy) return need(it, "Over bid. Set the hours by hand");
    // v694 fix 6 (Koy: a start date shouldn't go unscheduled for missing data): with no Job Costs hours (1331 Becker
    // Residence: the nightly Job Costs run reads only Simpro's In Progress and Complete jobs, and Becker is still Pending
    // there), the hours come from the Upcoming list's Simpro hours when there are some (set in buildCalendar), else a
    // 4-day block for the crew. Either way it is held: "Hours guessed from ...".
    let guessed = it.leftBy === "upcoming" ? "Hours guessed from the Upcoming list" : "";
    if (it.left == null) { const c0 = board.crewOf(it.foreman) || board.crewOf(it.jlead);
      if (!c0) return need(it, "No hours in Job Costs. Set the hours by hand");
      it.left = Math.min(4, c0.people.length) * HPD * 4; it.leftBy = "guess"; guessed = "Hours guessed: no hours in Job Costs, so a 4-day block for the crew"; }
    if (!(it.left > 0)) return;
    const c = board.crewOf(it.foreman) || board.crewOf(it.jlead);
    if (!c) return need(it, it.foreman ? (isComU(board.find(it.foreman)) ? `${it.foreman} is commercial on the Crew Board` : `${it.foreman} has no crew on the Crew Board`) : "No foreman set on the job");
    const pool = c.people, tt = c.title || {};
    const isHead = (p) => tt[p] === "foreman" || tt[p] === "jrforeman";
    const runner = [board.find(it.foreman), board.find(it.jlead)].filter(Boolean).map(u => u.name).find(x => pool.includes(x)) || "";
    const headRank = (p) => p === runner ? 0 : tt[p] === "foreman" ? 1 : tt[p] === "jrforeman" ? 2 : 3;
    const rest = (p) => tt[p] === "lead" ? 0 : 1;
    const want = Math.min(4, pool.length);
    if (want === 1 && !["foreman", "jrforeman", "lead"].includes(tt[pool[0]])) return need(it, `${label(c)} is one crew member, who can't go alone`);
    const from = fromOf(it);
    // v694 fix 2 (Koy: at least 4 when possible, set pairs stay together, the foreman runs his job): at each start day the
    // team is built from who is free that first week (up to 4 workdays) and taken when it has 2 or more. It no longer
    // drops to fewer people to make the whole run fit: that let one day off weeks out (Daegan's 12/21 on 1482 Sandlin)
    // drop the foreman from the whole job and send his pair out with someone else. The days are laid one by one (placeRun).
    const wk = Math.min(4, Math.max(1, Math.ceil(it.left / (want * HPD) - 1e-9)));
    const skip = skipFor(it), okOn = (p, d) => free([p], d, PH_NEED) && !(skip && skip(p, d));
    let at = "", names = [];
    for (let s = nextWork(from), g = 0; s <= end && g < 120 && !at; s = workAfter(s), g++) {
      const days = []; for (let d = s, i = 0; i < wk && d <= end; i++, d = workAfter(d)) days.push(d);
      const avail = pool.filter(p => days.every(d => okOn(p, d)));
      const heads = avail.filter(p => isHead(p) || p === runner).sort((x, y) => headRank(x) - headRank(y));
      if (!heads.length && pool.some(isHead)) continue;
      // v663: set pairs stay whole. mateOf: a name = their set pair is free these days, so the two go together (from any
      // crew); "" = no set pair, or the pair is off / booked these days, so they go as one. A pair that could go
      // together is never split to fill a seat.
      const mateOf = (p) => { const q = board.partnerOf(p); if (!q || !board.crewOf(q)) return ""; return (pool.includes(q) ? avail.includes(q) : days.every(d => okOn(q, d))) ? q : ""; };
      const head = heads[0] || avail[0]; if (!head) continue;
      // another of this crew's jobs (not placed yet) that wants these days keeps its head plus one
      const other = phases.some(o => o !== it && !doneKeys.has(o.key) && crewKey(o) === c.id && fromOf(o) <= days[days.length - 1]);
      // v694: 3 free is enough to keep the second job's head back, so a jr foreman can still take a second job
      const spareHead = other && avail.length >= 3 ? heads.find(p => p !== head) : "";
      const cap = other && spareHead ? Math.max(2, Math.min(want, avail.length - 2)) : want;
      // Whole set pairs go together: the head brings their pair, then pairs, then people with no pair; the spare
      // head's pair stays back with them. A pair is split only when one of the two isn't free.
      const lim = Math.min(want, cap), keep = new Set([spareHead, spareHead && board.partnerOf(spareHead)].filter(Boolean));
      const team = [head]; const used = new Set([head]);
      const pt = mateOf(head);
      if (pt && !keep.has(pt) && team.length < lim) { team.push(pt); used.add(pt); }
      const units = []; const seen = new Set(used);
      [...avail.filter(p => !isHead(p) && p !== runner).sort((x, y) => rest(x) - rest(y)), ...avail.filter(p => isHead(p) || p === runner)].forEach(p => {
        if (seen.has(p) || keep.has(p)) return; seen.add(p);
        const q = mateOf(p);
        if (q) { if (!seen.has(q) && !keep.has(q)) { seen.add(q); units.push([p, q]); } } else units.push([p]); });
      units.forEach(u => { if (team.length + u.length <= lim && !u.some(p => team.includes(p))) u.forEach(p => team.push(p)); });
      if (team.length >= Math.min(2, want)) { at = s; names = team; }
    }
    if (!at) return need(it, `${label(c)} is booked through ${md(end)}`);
    if (it.leftBy === "guess") { it.left = names.length * HPD * 4; it.defHours = it.left; }   // v694 fix 6: 4 days for the team it got
    // 4 is the goal, not a minimum (Koy 2026-11-19: "sometimes, if not most times, it's going to be 2 people on a
    // job. We want 4 but sometimes it's just 2. That's fine"): a job with 2 or 3 is placed, not held.
    const po = it.start.started ? "" : it.po === "none" ? `${it.tag} starts with no material PO` : it.po === "notOrdered" ? `${it.tag} material card not ordered yet` : "";
    // v663: a confirmed start the crew can't make is a call for a person, not a quiet slide to a later day. The block is
    // laid on the first clear run, held (not bookable until someone clears it), and the promised day keeps a red marker.
    const promised = !it.start.started && it.start.conf && sIso(it) ? nextWork(sIso(it) < first ? first : sIso(it)) : "";
    const late = promised && at > promised ? `Confirmed start ${md(sIso(it))}, but ${label(c)} isn't free until ${md(at)}` : "";
    if (late) redOn(it, promised);
    // nobody works alone: one person on a rough-in or finish is held, like a lone leader on a trip
    const solo = names.length === 1 ? `Only ${firstOf(names[0])} on it, no second person` : "";
    // v694 fix 3: an estimated start is always a held guess, so nothing is booked from it until a person keeps it
    const guess = !it.start.started && !it.start.conf ? `Estimated start${sIso(it) ? " " + md(sIso(it)) : ""}: a guess` : "";
    placeRun(it, names, at, it.left, [guess, guessed, late, solo, po].filter(Boolean).join(". "), label(c), skip, !!solo);
  };
  // A confirmed start date is a promise to the builder, so those go first, on their date; then work already under
  // way; then the rest, rough-in first (rough-in ahead of finish on the same day throughout).
  const conf = (x) => !x.start.started && x.start.conf;
  const firm = (x) => x.start.started || conf(x);
  const kindRank = (x) => x.kind === "rough" ? 0 : 1;
  fixed.forEach(doTrip);
  phases.filter(conf).sort((a, b) => ord(a, b) || kindRank(a) - kindRank(b)).forEach(doPhase);
  byTrips.forEach(doTrip);   // return trips are short and owed; they go ahead of open-ended work
  phases.filter(x => x.start.started).sort((a, b) => ord(a, b) || kindRank(a) - kindRank(b)).forEach(doPhase);
  // v694 fix 7 (Koy: "Spare crews to 889 Rose first"): a job someone pushed ("Push until {date}" in the Scramble, saved in
  // meetings/scramble__prefs.push) goes first in its group above, and once the firm work is laid, open people from any
  // residential crew are added to it, up to 4 a day, until its date: before any estimated start takes them. Set pairs
  // come together or not at all.
  items.filter(x => x.push && x.auto && !x.plan && x.auto.src !== "duet" && x.auto._m).forEach(x => {
    const f = x.auto, team = (f.staff || []).map(y => y && y.name).filter(Boolean); if (!team.length || team.length >= 4) return;
    f._m.forEach(([n, iso, h]) => { const k = keyOf(n); if (used[k] && used[k][iso] != null) used[k][iso] = Math.max(0, used[k][iso] - h); });
    const have = new Set(team.map(canonN)), seen = new Set(), units = [];   // whole set pairs first, then people with no pair
    Object.values(board.crews).forEach(c0 => c0.people.forEach(p => { if (have.has(p) || seen.has(p)) return; seen.add(p);
      const q = board.partnerOf(p); if (q && board.crewOf(q) && !have.has(q) && !seen.has(q)) { seen.add(q); units.push([p, q]); } else units.push([p]); }));
    const cands = [...units.filter(u => u.length === 2), ...units.filter(u => u.length === 1)].flat();
    const help = new Set(cands); delete f.pd; delete f.times;
    layRun(x, f, team.concat(cands), (n, d) => help.has(n) && d > x.push, false, 4);
    const added = [...new Set(Object.values(f.pd || {}).flatMap(o => (o.staff || []).map(y => y && y.name)).filter(n => help.has(n)))];
    if (added.length) x.flags.push(`Pushed until ${md(x.push)}: ${added.map(firstOf).join(", ")} added from other work`);
  });
  // v694 fix 3 (Koy: "An estimated start is a guess. Don't let it take people from work that's confirmed or in
  // progress"): an estimated start never takes someone who is on a firm job (in progress, confirmed, or booked in Simpro)
  // of the same crew in the same week, even when that firm job's block ends early in the week.
  const firmWk = {};
  items.forEach(x => {
    if (!(x.kind === "rough" || x.kind === "finish") || x.done100 || !((x.start && (x.start.started || x.start.conf)) || x.bookedAhead)) return;
    const ck = crewKey(x); if (!ck) return;
    const add = (n, d) => { if (!n || d < todayIso || d > end) return; const w = (firmWk[ck] = firmWk[ck] || {}), k = canonN(n); (w[k] = w[k] || new Set()).add(mondayOf(parseYmd(d))); };
    const f = x.plan || x.auto, nm0 = f ? (f.staff || []).map(y => y && y.name).filter(Boolean) : [];
    if (f) slotsOf(f).forEach(d => (d.staff ? d.staff.map(y => y && y.name) : nm0).forEach(n => add(n, d.date)));
    x.booked.forEach(b => (b.names || []).forEach(n => add(n, b.iso)));
  });
  skipFor = (it) => it.start && !it.start.started && !it.start.conf ? ((p, d) => { const w = firmWk[crewKey(it)], k = canonN(p); return !!(w && w[k] && w[k].has(mondayOf(parseYmd(d)))); }) : null;
  phases.filter(x => !firm(x) && x.kind === "rough").sort(ord).forEach(doPhase);   // rough-in first
  phases.filter(x => !firm(x) && x.kind === "finish").sort(ord).forEach(doPhase);
  return needs;
}

// Everything the calendar and the list show.
//   input: { jobs, upcoming, schedules, phaseHours ({ no: { r: [used, est], f: [...] } }),
//            upHours ({ no: { est, used } }), plans ({ key: plan }), today (Date), weeks, effRS, effFS }
function buildCalendar(input) {
  const { jobs = [], upcoming = [], schedules = [], phaseHours = {}, upHours = {}, plans = {}, proposals = {}, push = {}, today = new Date(), weeks = 5, effRS, effFS, users = null, timeOff = [], openPunch = null, whatIf = false } = input || {};
  setHolidays(input && "holidays" in input ? input.holidays : null);
  setDupFirsts(users);
  const todayIso = ymd(today), start = mondayOf(today);
  const days = viewDays(start, weeks), end = days[days.length - 1].iso;
  const book = bookingsByNo(schedules), bookAny = bookingsByNo(schedules, 0.25);
  const items = [], byNoJob = {};
  const usedDays = {};                       // no → Set of iso already given to a trip
  const mk = (o) => {
    const it = Object.assign({ booked: [], flags: [], start: null, hold: false, est: null, used: null, left: null, over: false, po: null, plan: null, auto: null, defCrew: 2 }, o);
    items.push(it); return it;
  };

  // v660 (Koy 2026-11-20: "Would be really awesome if QC's that need to be scheduled show up here too ... Any scheduling
  // things would be awesome to show here"): other field work that needs a date, as list items of their own ("task").
  // One that needs a date is on Not on the calendar yet under its type, to drag onto a day (a calendar plan; the
  // job's own field is not written). One already set in Command Center shows on its day ("cc"), and isn't moved here.
  // The auto-schedule never places these.
  const task = (j, no, sub, o) => mk(Object.assign({ key: "x_" + sub + "_" + safeKey(j.id) + (o.id ? "_" + safeKey(o.id) : ""), kind: "task", sub, no, name: j.name || "", jobId: j.id,
    foreman: String(j.foreman || "").trim(), jlead: String(j.lead || "").trim() }, o));
  const ccSpan = (a, b) => { const out = []; for (let d = nextWork(a), g = 0; d <= (b && b > a ? b : a) && g < 30; d = workAfter(d), g++) out.push(d); return out.length ? out : [a]; };
  const tasksOf = (j, no, jb) => {
    // QC walks (rough and final): "needs" = needs a date; "scheduled" with its date = set in Command Center.
    [["qcStatus", "qcStatusDate", "Rough QC walk", "rqc"], ["finishQcStatus", "finishQcStatusDate", "Final QC walk", "fqc"]].forEach(([k, kd, tag, sub]) => {
      const st = j[k], d = anyIso(j[kd]);
      if (st === "needs") task(j, no, sub, { tag, group: "qcwalk", defCrew: 1, defHours: 2, ...(d ? { flags: ["Needed by " + md(d)] } : {}) });
      else if (st === "scheduled" && d && d >= todayIso) task(j, no, sub, { tag, group: "qcwalk", ccDays: [d] });
    });
    // Inspections with a target date ahead and no pass yet (a failed one booked again counts): a marker on the day (the inspector comes; no crew).
    [["fourWayTargetDate", "roughInspectionResult", "Rough inspection", "rin"], ["finalInspectionTargetDate", "finalInspectionResult", "Final inspection", "fin"]].forEach(([kd, kr, tag, sub]) => {
      const d = anyIso(j[kd]); if (d && d >= todayIso && j[kr] !== "pass") task(j, no, sub, { tag, group: "insp", ccDays: [d] });
    });
    // Matterport scan: needs (with its needs-by date), or scheduled.
    const ms = j.matterportStatus, msd = anyIso(j.matterportStatusDate), hasScan = !!(j.matterportLink || (Array.isArray(j.matterportLinks) && j.matterportLinks.length));
    if (!j.matterportDismissed && !hasScan) {
      if (ms === "needs") task(j, no, "mp", { tag: "Matterport scan", group: "scan", defCrew: 1, defHours: 2, ...(msd ? { flags: ["Needed by " + md(msd)] } : {}) });
      else if (ms === "scheduled" && msd && msd >= todayIso) task(j, no, "mp", { tag: "Matterport scan", group: "scan", ccDays: [msd] });
    }
    // Approved change orders not made into a return trip yet (a converted one is already a trip on the calendar).
    const conv = new Set((j.returnTrips || []).map(t => t && t.fromCOId).filter(Boolean));
    (Array.isArray(j.changeOrders) ? j.changeOrders : []).forEach((co, i) => {
      if (!co || conv.has(co.id) || co.convertedToTrip || co.tripId) return;
      const id = co.id || "co" + i, h = tripHours(co.time), d = anyIso(co.coStatusDate);
      const tag = "Change order" + (co.number ? " #" + co.number : ""), scope = plain(co.task || co.description || co.title).slice(0, 140);
      if (co.coStatus === "approved") task(j, no, "co", { id, tag, group: "co", scope, defCrew: 2, tripH: h, defHours: 2 * (h || TRIP_DEFAULT_H) });
      else if (co.coStatus === "scheduled" && d && d >= todayIso && !jb[d]) task(j, no, "co", { id, tag, group: "co", scope, ccDays: [d] });
    });
  };

  jobs.forEach(j => {
    if (!j || j.archived) return;
    const no = String(j.simproNo || "").trim();
    const jb = (no && book[no]) || {}, jbT = (no && bookAny[no]) || {};   // jbT: short bookings too, for a trip's own day
    // Temp ped installs are their own job documents: "" or ready = needs a date; scheduled with its date.
    if (j.tempPed) {
      const st = j.tempPedStatus || "", d = anyIso(j.tempPedScheduledDate);
      if (st === "" || st === "ready") task(j, no, "tp", { tag: "Temp ped install", group: "quick", defCrew: 2, defHours: 4 });
      else if (st === "scheduled" && d && d >= todayIso && !jb[d]) task(j, no, "tp", { tag: "Temp ped install", group: "quick", ccDays: [d] });
      return;
    }
    if (no) byNoJob[no] = j;
    // Return trips: their own items. A scheduled trip takes the Simpro booking on its date.
    (j.returnTrips || []).forEach((t, i) => {
      const iso = tripIso(t), n = Number(t.number) || i + 1;
      // A trip already done that Simpro booked on its date keeps that day as the trip's, so the booking doesn't land on
      // the job's rough-in or finish and start a forecast there (Koy 2026-11-19: "why is kweller finish there? it has no
      // confirmed start date or anything" — its trip #6 was done today, and today's booking went to the finish).
      if (!tripOpen(t)) {
        if (iso && (jb[iso] || jbT[iso])) { const d = mk({ key: "t_" + safeKey(j.id + "_" + (t.id || i)), kind: "trip", tag: "Return trip #" + n, tripNo: n, no, name: j.name || "", jobId: j.id, done: true, start: { iso, conf: true } });
          d.booked.push({ iso, ...(jb[iso] || jbT[iso]) }); (usedDays[no] = usedDays[no] || new Set()).add(iso); }
        return;
      }
      const it = mk({ key: "t_" + safeKey(j.id + "_" + (t.id || i)), kind: "trip", tag: "Return trip #" + n, tripNo: n, no, name: j.name || "", jobId: j.id, tripId: t.id ? String(t.id) : "",
        // v663 (Koy: "Always book to the relevant cost centers"): a trip from a failed rough inspection, or on a job whose
        // rough-in isn't complete, is Rough In work; anything else is Finish.
        cc: /warrant/i.test(String(t.scope || "") + " " + String(t.task || "")) ? "warranty" : t.fromFailedRough ? "rough" : (t.fromFailedFinal || t.scope === "Failed final inspection items") ? "finish" : DONE.includes(effRS ? effRS(j) : j.roughStatus || "") ? "finish" : "rough", calBooked: t.calBooked ? { date: t.calBooked.date || "" } : null,
        jobDone: !!(j.signedOff || (j.quickJob && DONE.includes(j.quickJobStatus || "")) || DONE.includes(effFS ? effFS(j) : j.finishStatus || "")), who: String(t.assignedTo || "").trim(), material: plain(t.material).slice(0, 140), foreman: String(j.foreman || "").trim(), jlead: String(j.lead || "").trim(), scope: plain(t.scope || t.task).slice(0, 140), defCrew: 2, tripH: tripHours(t.time), defHours: 2 * (tripHours(t.time) || TRIP_DEFAULT_H),
        start: iso ? { iso, conf: t.rtStatus === "scheduled", by: t.rtStatus === "needs" } : null,
        cause: t.fromFailedFinal || t.scope === "Failed final inspection items" ? "final" : t.fromFailedRough ? "roughfail" : t.fromCOId ? "co"
          : (t.fromQCFail || /^QC (Fail|Items)/.test(String(t.scope || ""))) ? "qc" : /warrant/i.test(String(t.scope || "") + " " + String(t.task || "")) ? "warranty" : "" });
      if (iso && t.rtStatus === "scheduled" && (jb[iso] || jbT[iso])) { it.booked.push({ iso, ...(jb[iso] || jbT[iso]) }); (usedDays[no] = usedDays[no] || new Set()).add(iso); }
    });
    if (!j.quickJob) tasksOf(j, no, jb);
    // Quick jobs (service call, panel upgrade, temp ped pickup): new = needs a date; scheduled or in progress shows on
    // its days unless Simpro already has it booked (then it's the "Quick job" booking).
    if (j.quickJob) {
      const st = j.quickJobStatus || "new", d = anyIso(j.quickJobDate), e = anyIso(j.quickJobEndDate);
      if (DONE.includes(st) || j.signedOff) return;
      const QT = { service: "Service call", panel: "Panel upgrade", tempped: "Temp ped pickup" }, tag = QT[j.quickJobType] || "Quick job";
      if (st === "new") task(j, no, "qj", { tag, group: "quick", defCrew: 2, defHours: 8 });
      else if (d && !Object.keys(jb).length) { const ds = ccSpan(d, e).filter(x => x >= todayIso); if (ds.length) task(j, no, "qj", { tag, group: "quick", ccDays: ds }); }
      return;
    }
    const rs = effRS ? effRS(j) : j.roughStatus || "", fs = effFS ? effFS(j) : j.finishStatus || "";
    if (DONE.includes(fs)) return;
    // v663: a rough-in still in progress is the job's phase even when its finish already has a date (the finish used to
    // take over and the rough-in vanished from the calendar)
    const ph = rs === "inprogress" && fs !== "inprogress" ? "rough" : (LIVE.includes(fs) || DONE.includes(rs)) ? "finish" : "rough";
    const st = ph === "finish" ? fs : rs;
    const hrs = (no && phaseHours[no] && phaseHours[no][ph === "finish" ? "f" : "r"]) || null;
    const hasBook = Object.keys(jb).length > 0;
    const pre = ph === "finish" ? "finish" : "rough";
    // v663: a confirmed start with no Job Costs hours yet still shows (it goes to Needs you for its hours)
    if (!hasBook && !hrs && !LIVE.includes(st) && !(j[pre + "StartConfirmed"] && anyIso(j[pre + "ProjectedStart"]))) return;
    const psIso = anyIso(j[pre + "ProjectedStart"]), sdIso = anyIso(j[pre + "StatusDate"]);
    const sIso = psIso || (["date_confirmed", "scheduled", "inprogress"].includes(st) ? sdIso : "");
    const it = mk({ key: "j_" + safeKey(j.id) + "_" + ph.charAt(0), kind: ph, tag: KIND_TAG[ph], no, name: j.name || "", jobId: j.id, status: st, stage: parseFloat(j[pre + "Stage"]) || 0,
      foreman: String(j.foreman || "").trim(), jlead: String(j.lead || "").trim(),
      hold: st === "waiting", onHold: !!j[pre + "OnHold"], po: poState(ph === "finish" ? j.finishMaterials : j.roughMaterials),
      start: sIso ? { iso: sIso, conf: !!j[pre + "StartConfirmed"] || st === "date_confirmed", started: st === "inprogress" } : (st === "inprogress" ? { iso: "", started: true } : null) });
    if (hrs) { it.used = r1(hrs[0]); it.est = r1(hrs[1]); it.over = it.est > 0 && it.used >= it.est; }
    // v672 (Koy 2026-11-20, Vista Meadows: "it is done"): a phase still marked In Progress at 100% with nothing left
    // open (no punch, no failed-inspection items) stops holding people. It stays visible as a call for a person (mark it
    // Complete), with no crew or hours forecast. openPunch(job, phase) is passed in by the screen and by the server
    // read, the same count both ways; without it the rule is off.
    if (st === "inprogress" && it.stage >= 100 && typeof openPunch === "function" && openPunch(j, ph) === 0) it.done100 = true;
    if (ph === "rough" && LIVE.includes(fs) && fs !== "waiting") { const fd = anyIso(j.finishProjectedStart) || anyIso(j.finishStatusDate); if (fd) it.flags.push(`Finish is set for ${md(fd)}; it goes on the calendar when rough-in is complete`); }
    it._ph = true;
  });

  // Simpro days not taken by a trip go to the job's phase item, or to a "Booked" item when it has none.
  Object.keys(book).forEach(no => {
    const isos = Object.keys(book[no]).filter(iso => !(usedDays[no] && usedDays[no].has(iso))).sort();
    if (!isos.length) return;
    const j = byNoJob[no];
    let it = j ? items.find(x => x._ph && x.jobId === j.id) : null;
    if (!it) it = items.find(x => x.key === "s_" + safeKey(no)) || mk({ key: "s_" + safeKey(no), kind: "service", tag: j && j.quickJob ? "Quick job" : "Booked", no, name: (j && j.name) || "Job #" + no, jobId: j ? j.id : "" });
    isos.forEach(iso => it.booked.push({ iso, ...book[no][iso] }));
  });

  // Upcoming rows that aren't jobs in the app yet (a row whose number is already a job is that job).
  upcoming.forEach(u => {
    if (!u) return;
    const no = upNo(u); if (no && byNoJob[no]) return;
    const sIso = anyIso(u.projectedStart || u.startDate);
    const h = (no && upHours[no]) || null;
    const it = mk({ key: "u_" + safeKey(u.id || u.name), kind: "rough", tag: "Rough-in", upcoming: true, no, name: upName(u), upId: u.id,
      foreman: String(u.foreman || "").trim(),   // v671: so an Upcoming job with a confirmed start can be placed with its foreman's crew
      start: sIso ? { iso: sIso, conf: !!u.startConfirmed } : null });
    if (h && h.est) { it.est = r1(h.est); it.used = r1(h.used || 0); it.wholeJob = true; }
  });

  // v656: a copied block (Copy to other days) is its own plan, keyed "<item key>~<day>"; it shows as a copy of
  // its job, with no flags or hours of its own.
  Object.keys(plans || {}).forEach(k => {
    const i = k.indexOf("~"); if (i < 1 || !plans[k]) return;
    const base = items.find(x => x.key === k.slice(0, i)); if (!base) return;
    mk({ key: k, kind: base.kind, tag: base.tag, tripNo: base.tripNo, no: base.no, name: base.name, jobId: base.jobId, upcoming: base.upcoming,
      foreman: base.foreman, jlead: base.jlead, who: base.who, copyOf: base.key, defCrew: base.defCrew, defHours: HPD, ...(base.cc ? { cc: base.cc } : {}) });
  });

  // Hours left, the auto tail after a booking, kept plans, flags.
  items.forEach(it => {
    it.booked.sort((a, b) => a.iso < b.iso ? -1 : 1);
    // v696 (Koy 2026-12-01: "D32 Payne is still not on the calendar tomorrow"): a rough-in or finish Simpro has had crew on
    // this week (up to today) is work under way, whatever the job's status says. 535 D32 Payne's finish was booked every
    // day with Colby and Treycen while the job still said Waiting on date, so it got no forecast and its ended block hid it.
    // It now counts as in progress on the calendar (nothing on the job changes) and says why.
    if ((it.kind === "rough" || it.kind === "finish") && !it.upcoming && !it.hold && !(it.start && it.start.started) && it.booked.some(b => b.iso <= todayIso)) {
      it.start = { ...(it.start || { iso: "" }), started: true, bySimpro: true };
      it.flags.push(`Booked in Simpro this week, so it's treated as under way (the job's ${it.tag} isn't marked In Progress)`);
    }
    it.crewBooked = it.booked.reduce((m, b) => Math.max(m, b.who.length), 0);
    if (it.crewBooked) it.defCrew = it.crewBooked;
    const ahead = it.booked.filter(b => b.iso >= todayIso);
    it.bookedAhead = ahead.length > 0;
    if (it.est != null) {
      // v663: used hours come from last night's Job Costs run, so today's booked hours are still to come too
      const futureHrs = ahead.reduce((a, b) => a + b.hrs, 0);
      it.left = Math.max(0, r1(it.est - it.used - futureHrs));
    }
    // v661 (Koy 2026-11-20: "why is Ashcraft not showing up on the finishes? Same with Rose. Those are both actively
    // going right now"): a phase in progress keeps going until it's marked complete. When Job Costs has no hours left
    // (used up or over bid), the rest comes from its stage instead: (100 − stage)% of the bid hours, or a week for the
    // crew Simpro has on it when there are no bid hours. It's placed like any job in progress, not held.
    if ((it.kind === "rough" || it.kind === "finish") && it.start && it.start.started && !(it.left > 0)) {
      const pct = Math.min(99, Math.max(0, it.stage || 0));
      if (it.est > 0) { it.left = Math.max(HPD, r1(it.est * (100 - pct) / 100)); it.leftBy = "stage"; }
      else { it.left = Math.max(1, it.crewBooked || 4) * HPD * 4; it.leftBy = "week"; }
    }
    // v694 fix 6: a job phase with no Job Costs hours takes the Upcoming list's Simpro hours for its number, when there are some
    if ((it.kind === "rough" || it.kind === "finish") && !it.upcoming && it.left == null && it.no && upHours[it.no] && Number(upHours[it.no].est) > 0) {
      it.left = Math.max(HPD, r1(Number(upHours[it.no].est) - (Number(upHours[it.no].used) || 0))); it.leftBy = "upcoming"; }
    if (it.defHours == null) it.defHours = it.left > 0 ? it.left : HPD;
    // v677 (Koy 2026-11-20, Chapman's heater trip: "I marked it as complete. It's still showing on the forecast next
    // week"): a trip that is done has no plan. A finished trip is kept only so today's Simpro booking shows as its own;
    // a block someone placed for it earlier (here: Monday, with nobody on it) used to hang on and draw next week.
    // v694 fix 7: a job pushed until a date (meetings/scramble__prefs.push[key] = { until, by, at }) while that date is ahead
    const pu = !it.copyOf && (it.kind === "rough" || it.kind === "finish") && push && push[it.key], puIso = pu && anyIso(pu.until);
    if (puIso && puIso >= todayIso) it.push = puIso;
    const p = !it.done && plans && plans[it.key];
    // v656: { off: true } = taken off the calendar by hand (Koy: "if I don't want a job scheduled, I just delete it
    // off there"): no block, the auto-schedule leaves it alone, it stays on the list as needing scheduling.
    if (p && p.off) it.off = { by: p.by || "", at: p.at || "", why: String(p.why || "").slice(0, 60), note: String(p.note || "").slice(0, 200) };
    else if (p && p.s && Number(p.hours) > 0) it.plan = planOf(p);
    // v694 fix 1 (Koy's rule: a job in progress stays on the calendar until it's marked Complete): a placed block whose
    // days have all passed no longer hides live work (in progress, a confirmed start, or a trip still open). This week
    // 535 D32 Payne, 920 Mangum and 1277 Pierce Residence each had a block from 11/24-25 and dropped off the calendar
    // and off the list. The saved plan stays in the meeting prefs; only the view sets it aside, the way Duet's proposals
    // are set aside once all their days are past. Its people carry on as the forecast from the next workday, the same
    // way Simpro's last booked crew carries a tail.
    if (it.plan && !it.copyOf) {
      const pds = planDays(it.plan), last = pds.length ? pds[pds.length - 1].date : "";
      const live = it.kind === "trip" ? !it.done : (it.kind === "rough" || it.kind === "finish") && !!(it.start && (it.start.started || it.start.conf));
      if (live && last && last < todayIso) {
        const ppl = [...new Set([...(it.plan.staff || []).map(x => x && x.name), ...pds.flatMap(d => (d.staff || []).map(x => x && x.name))].filter(Boolean))];
        it.endedPlan = { last, staff: ppl }; it.plan = null; it.flags.push(`Placed block ended ${md(last)}; back on the forecast`);
      }
    }
    // v670 (Duet's suggest door, Koy 2026-11-20): a block Duet proposed (meetings/scramble__prefs.duet[key], checked by
    // the server before it was saved) takes the place of the auto-schedule's own guess for this job or trip. It sits at
    // the forecast level: a plan a person placed, or taking the job off the calendar, always wins, and it is ignored
    // once all its days are past.
    const dp = !it.done && !it.plan && !it.off && proposals && proposals[it.key];
    if (dp && dp.s && Number(dp.hours) > 0 && pdOf(dp.pdl)) {
      const f = { s: startOf(dp.s), hours: Number(dp.hours), crew: Math.max(1, Number(dp.crew) || 1), staff: Array.isArray(dp.staff) ? dp.staff : [], pd: pdOf(dp.pdl), src: "duet", why: String(dp.why || "").slice(0, 200), id: String(dp.id || ""), at: dp.at || "" };
      if (planDays(f).some(d => d.date >= todayIso)) it.auto = f;
    }
    if (it.auto && it.auto.src === "duet") { /* Duet's proposal stands in for the forecast */ }
    else if (!it.plan && !it.off && !it.done100 && it.bookedAhead && it.left > 0 && it.kind !== "trip" && (it.kind === "service" || (it.start && (it.start.started || it.start.conf)))) {
      it.auto = { s: workAfter(it.booked[it.booked.length - 1].iso), hours: it.left, crew: Math.max(1, it.crewBooked) };
    }
    else if (!it.plan && !it.off && !it.done100 && it.endedPlan && it.endedPlan.staff.length && it.left > 0 && it.kind !== "trip") {
      it.auto = { s: workAfter(todayIso), hours: it.left, crew: it.endedPlan.staff.length, staff: it.endedPlan.staff.map(name => ({ name })) };
    }
    const bookedFrom = (iso) => it.booked.some(b => b.iso >= iso);
    if (it.kind === "trip" && !it.done) {
      const s = it.start;
      // v663 (Koy 2026-11-21: "It should still schedule the return trip, but should flag for me to send a PO")
      if (!it.material) it.flags.push("No material on the trip: send a PO");
      if (!s) it.flags.push(it.who ? "Not scheduled, no date" : "Not scheduled, no date or crew");
      else if (s.by) it.flags.push(`Needs scheduling by ${md(s.iso)}`);
      else {
        if (!it.who) it.flags.push("No crew assigned in Command Center");
        if (s.iso < todayIso && !bookedFrom(s.iso)) it.flags.push(`Was set for ${md(s.iso)}, not done`);
        else if (s.iso >= todayIso && s.iso <= end && !bookedFrom(s.iso)) it.flags.push(`Set for ${short(s.iso)}, not booked in Simpro`);
      }
    } else if (it.kind !== "service" && it.start && it.start.iso && !it.start.started && !it.hold && it.start.iso <= end) {
      const s = it.start.iso;
      if (!bookedFrom(s)) it.flags.push(s < todayIso ? `Start date ${md(s)} has passed, not booked` : `Starts ${short(s)}, not booked`);
      if (!it.upcoming) {
        if (it.po === "none") it.flags.push(`${it.tag} starts with no material PO`);
        else if (it.po === "notOrdered") it.flags.push(`${it.tag} material card not ordered yet`);
      }
    }
    // v663 (Koy 2026-11-21: "If it's scheduled in Simpro, no material ordered, that's when I get flagged"): anything
    // Simpro has booked from today on with no material behind it, whatever its start date says.
    if (it.bookedAhead && !it.done) {
      const d0 = md(ahead[0].iso);
      if ((it.kind === "rough" || it.kind === "finish") && !(it.start && it.start.started) && (it.po === "none" || it.po === "notOrdered")) { const m = `Booked in Simpro ${d0}, ${it.po === "none" ? "no material PO" : "material not ordered yet"}`; it.flags = it.flags.filter(f => !/material (PO|card)/.test(f)); it.flags.push(m); }
      else if (it.kind === "trip" && !it.material) { it.flags = it.flags.filter(f => !/^No material on the trip/.test(f)); it.flags.push(`Booked in Simpro ${d0}, no material on the trip: send a PO`); }
    }
    it.onCal = it.booked.length > 0 || !!it.plan;
    // On the right-hand list: anything with nothing booked from today on and no kept plan.
    if (it.kind === "task" && it.ccDays && !it.plan) { it.onCal = true; it.inList = false; delete it._ph; return; }
    it.inList = !it.done && !it.plan && !it.copyOf && (it.off ? !it.bookedAhead : !it.bookedAhead && (it.kind === "trip" || it.upcoming || it.left == null || it.left > 0 || it.over || it.flags.length > 0)
      && !(it.kind === "service"));
    delete it._ph;
  });

  // v694 fix 1: a placed block on live work whose hours run past its last day gets the hours left as a forecast after it,
  // with the block's own people (its own item, key "<key>_more", so it can be kept, moved or removed like any block).
  items.slice().forEach(it => {
    if (!it.plan || it.copyOf || it.off || it.done100 || !(it.kind === "rough" || it.kind === "finish") || !(it.start && (it.start.started || it.start.conf)) || !(it.left > 0)) return;
    const pds = planDays(it.plan), last = pds.length ? pds[pds.length - 1].date : ""; if (!last || last < todayIso) return;
    const ahead = pds.filter(d => d.date >= todayIso && !it.booked.some(b => b.iso === d.date));
    const planH = ahead.reduce((a, d) => a + (d.crewH != null ? d.crewH : d.hours * (d.staff ? d.staff.length : it.plan.crew)), 0);
    const more = r1(it.left - planH); if (!(more >= 1)) return;
    const key = it.key + "_more", p2 = plans && plans[key];
    const ppl = [...new Set([...(it.plan.staff || []).map(x => x && x.name), ...((pds[pds.length - 1].staff) || []).map(x => x && x.name)].filter(Boolean))];
    const t = mk({ key, kind: it.kind, tag: it.tag, no: it.no, name: it.name, jobId: it.jobId, status: it.status, stage: it.stage, foreman: it.foreman, jlead: it.jlead, po: it.po, start: it.start,
      est: it.est, used: it.used, left: more, defHours: more, defCrew: Math.max(1, ppl.length || 2), tailOf: it.key, after: workAfter(last), ...(it.leftBy ? { leftBy: it.leftBy } : {}),
      flags: [`${Math.round(more)} h left after the placed block ends ${md(last)}`] });
    if (p2 && p2.off) t.off = { by: p2.by || "", at: p2.at || "", why: String(p2.why || "").slice(0, 60), note: String(p2.note || "").slice(0, 200) };
    else if (p2 && p2.s && Number(p2.hours) > 0) t.plan = planOf(p2);
    else if (ppl.length) t.auto = { s: t.after, hours: more, crew: ppl.length, staff: ppl.map(name => ({ name })) };
    t.onCal = !!(t.plan || t.auto); t.inList = !!t.off; t.bookedAhead = false;
  });

  // v656: the auto-schedule (Josh's rules) when the Crew Board is given.
  // Time off (settings/crewPTO, approved): who's off each day, by their Crew Board name when it can be told.
  const board0 = users ? crewBoard(users) : null, offByDay = {};
  (timeOff || []).forEach(p => {
    const a = p && anyIso(p.start); if (!a || !p.name) return; const b = anyIso(p.end) || a;
    const lo = a <= b ? a : b, hi = a <= b ? b : a, who = (board0 && board0.find(p.name) || { name: String(p.name).trim() }).name;
    for (let d = lo < todayIso ? todayIso : lo, g = 0; d <= hi && d <= end && g < 400; d = addDays(d, 1), g++) { const l = offByDay[d] = offByDay[d] || []; if (!l.includes(who)) l.push(who); }
  });
  // v674 (Duet's review, 2026-11-20: "Treycen shows as open, but Simpro has him on leave"): Simpro's own leave and
  // activities (anything that isn't a job) count too. Most of the workday gone (8 of the 10 hours) is a day off, the
  // same as approved time off: never scheduled, listed under Off. Less than that is busy for those hours only.
  const simOther = {};
  (schedules || []).forEach(s => { if (!s || s.Type === "job" || !s.Date || !s.Staff || !s.Staff.Name) return; const iso = String(s.Date).slice(0, 10); if (iso < todayIso || iso > end) return;
    const who = (board0 && board0.find(s.Staff.Name) || { name: String(s.Staff.Name).trim() }).name;
    (s.Blocks || []).forEach(b => { const a = hoursOf(String((b && b.StartTime) || "").slice(0, 5)), z = hoursOf(String((b && b.EndTime) || "").slice(0, 5));
      if (a != null && z != null && z > a) { const d = simOther[iso] = simOther[iso] || {}; (d[who] = d[who] || []).push([a, z, String(s.Type || "activity")]); } }); });
  Object.keys(simOther).forEach(iso => Object.keys(simOther[iso]).forEach(who => {
    const iv = simOther[iso][who].map(x => [Math.max(DAY0, x[0]), Math.min(DAY0 + HPD, x[1])]).filter(x => x[1] > x[0]).sort((a, b) => a[0] - b[0]); let t = 0, at = -1;
    iv.forEach(([a, z]) => { if (z <= at) return; t += z - Math.max(a, at); at = z; });
    if (t >= HPD - 2) { const l = offByDay[iso] = offByDay[iso] || []; if (!l.includes(who)) l.push(who); simOther[iso][who].off = true; } }));
  const needs = users ? autoPlan(items, { board: board0, schedules, plans, todayIso, end, offByDay, whatIf: !!whatIf }) : [];
  // A plan someone kept, or a Simpro booking, on a day a person on it is off, or on a holiday: flagged, never moved.
  items.forEach(it => {
    // a kept plan, or a forecast tail after Simpro's last booked day (its people are the last day's crew)
    const f = it.plan || (it.auto && it.auto.src !== "auto" ? it.auto : null); const seen = new Set();
    const ppl = f ? ((f.staff || []).length ? f.staff : ((it.booked[it.booked.length - 1] || {}).names || []).map(name => ({ name }))) : [];
    if (f) planDays(f).forEach(d => (d.staff || ppl).forEach(x => { const n = x && x.name; if (n && (offByDay[d.date] || []).includes((board0 && board0.find(n) || { name: n }).name) && !seen.has(n + d.date)) { seen.add(n + d.date); it.flags.push(`${firstOf(n)} is off ${md(d.date)}`); } }));
    if (it.done100 && !it.need) it.flags.push(`${it.tag} is at 100% with nothing left open. Mark it Complete on the job`);
    // v675 (Duet's review 2026-11-20: "Jacob alone ... while 8 people sit open", "Nobody on it: Maddox, Chapman"): a block
    // a person placed is never moved by the auto-schedule, so its problems used to sit silently on the calendar. They
    // are calls for a person like any other, so they go under Needs you: a day with nobody on it, or one person alone.
    // A foreman, jr foreman or lead whose set pair is off that day is fine alone (Koy 2026-11-20), and isn't listed.
    if (it.plan && board0 && !it.done) {
      const names0 = (it.plan.staff || []).map(x => x && x.name).filter(Boolean), probs = [];
      slotsOf(it.plan).forEach(d => { if (d.date < todayIso || d.date > end || it.booked.some(b => b.iso === d.date)) return;
        const offD = offByDay[d.date] || [], ppl = (d.staff ? d.staff.map(x => x && x.name).filter(Boolean) : names0).map(n => ({ n: (board0.find(n) || { name: n }).name, w: ownWin(d, n) })).filter(p => !offD.includes(p.n));
        if (d.none || !ppl.length) { probs.push(`nobody on it ${md(d.date)}`); return; }
        // v678 (Koy: a crew member or apprentice is never alone, at any time of the day): with people on their own times,
        // anyone left with nobody else on the job for part of their time is alone then. Simpro's own people on this job that day count as company.
        const sim = (schedules || []).filter(x => x && x.Type === "job" && String(x.Reference || "").split("-")[0] === String(it.no) && String(x.Date || "").slice(0, 10) === d.date)
          .flatMap(x => (x.Blocks || []).map(b => [hoursOf(String((b && b.StartTime) || "").slice(0, 5)), hoursOf(String((b && b.EndTime) || "").slice(0, 5))])).filter(x => x[0] != null && x[1] != null);
        const anySim = (schedules || []).some(x => x && x.Type === "job" && String(x.Reference || "").split("-")[0] === String(it.no) && String(x.Date || "").slice(0, 10) === d.date);
        ppl.forEach(p => {
          const gap = aloneGap(p.w, [...ppl.filter(q => q !== p).map(q => q.w), ...sim]); if (!gap) return;
          if (anySim && !sim.length) return;   // Simpro has people on it that day with no clock times: not judged
          const c = board0.crewOf(p.n), t = (c && c.title && c.title[p.n]) || "", leader = ["foreman", "jrforeman", "lead"].includes(t), mate = board0.partnerOf(p.n);
          if (leader && mate && offD.includes(mate)) return;
          const whole = gap[0] <= p.w[0] + 1e-6 && gap[1] >= p.w[1] - 1e-6, when = whole ? md(d.date) : `${md(d.date)} ${clock(gap[0])}–${clock(gap[1])}`;
          probs.push(leader ? `${firstOf(p.n)} is alone on it ${when}` : `${firstOf(p.n)} is alone on it ${when}, and a crew member or apprentice never goes alone`); }); });
      if (probs.length) { it.planNeed = probs.slice(0, 3).join("; ") + (probs.length > 3 ? `; and ${probs.length - 3} more` : ""); needs.push({ key: it.key, why: it.planNeed.charAt(0).toUpperCase() + it.planNeed.slice(1), held: true, placed: true }); }
    }
    // v671 (Koy's rule 5: a return trip's block should be the trip's own crew): the trip names someone, and nobody on
    // the block is that person or on their crew.
    if (f && it.kind === "trip" && !it.done && it.who && board0) { const w = board0.find(it.who), wc = w && board0.crewOfUser(w), on = (f.staff || []).map(x => x && x.name).filter(Boolean);
      if (wc && on.length && !on.some(n => wc.people.includes((board0.find(n) || { name: n }).name))) it.flags.push(`The trip is assigned to ${firstOf(w.name)}, but the block has ${on.map(firstOf).join(", ")}`); }
    it.booked.forEach(b => { if (isHoliday(b.iso)) it.flags.push(`Booked in Simpro on ${holidayName(b.iso) || "a holiday"} (${md(b.iso)})`);
      (b.names || []).forEach(n => { const nm = (board0 && board0.find(n) || { name: n }).name; if ((offByDay[b.iso] || []).includes(nm)) it.flags.push(`${firstOf(n)} is booked ${md(b.iso)} but off that day`); }); });
  });

  const rank = (it) => it.flags.length ? 0 : it.kind === "trip" ? 1 : it.upcoming ? 5 : it.over ? 4 : it.kind === "rough" ? 2 : 3;
  const sIso = (it) => (it.start && it.start.iso) || "9999";
  const list = items.filter(it => it.inList).sort((a, b) => rank(a) - rank(b) || (sIso(a) < sIso(b) ? -1 : sIso(a) > sIso(b) ? 1 : 0) || String(a.no).localeCompare(String(b.no), undefined, { numeric: true }));
  const firstIso = (it) => it.booked.length ? it.booked[0].iso : it.plan ? it.plan.s : "9999";
  const cal = items.filter(it => it.onCal).sort((a, b) => (a.booked.length ? 0 : 1) - (b.booked.length ? 0 : 1) || (firstIso(a) < firstIso(b) ? -1 : 1));
  const holidays = {}; days.forEach(d => { if (isHoliday(d.iso)) holidays[d.iso] = holidayName(d.iso) || "Holiday"; });
  return { start, end, today: todayIso, days, items, cal, list, needs, offByDay, simOther, holidays, whatIf: !!whatIf,
    counts: { flagged: list.filter(x => x.flags.length).length + cal.filter(x => x.flags.length).length, list: list.length, cal: cal.length, needs: needs.length } };
}

// Koy 2026-11-19: "if that could be separated into what they are (rough ends, finishes, return trips, failed
// finals, etc.)". Every list item gets one of these; lists show them in this order, each with a count, empty ones hidden.
// v660: "Waiting" first (Koy 2026-11-20: "if I remove a job maybe I could be able to put a reason why ... Then just keep
// track of it like that as waiting on something"), then QC walks, quick jobs and scans that need a date.
const GROUPS = [["wait", "Waiting"], ["rough", "Rough-ins"], ["finish", "Finishes"], ["final", "Failed finals"], ["roughfail", "Failed rough inspections"],
  ["co", "Change orders"], ["qc", "QC walk fixes"], ["warranty", "Warranty"], ["trip", "Return trips"], ["qcwalk", "QC walks"], ["quick", "Quick jobs and temp peds"],
  ["scan", "Matterport scans"], ["insp", "Inspections"], ["other", "Other"]];
const groupOf = (it) => !it ? "other" : it.off && it.off.why ? "wait" : it.kind === "task" ? (it.group || "other") : it.kind === "trip" ? (it.cause || "trip") : it.kind === "rough" || it.kind === "finish" ? it.kind : "other";
function groupBy(list, itemOf) {
  const by = {}; (list || []).forEach(x => { const g = groupOf(itemOf ? itemOf(x) : x); (by[g] = by[g] || []).push(x); });
  return GROUPS.map(([k, label]) => ({ k, label, items: by[k] || [] })).filter(g => g.items.length);
}
// ── What the screen shows (v668) ─────────────────────────────────────────────
// Pure, so the calendar screen and the calendar read for Duet (functions/scrambleRead.js) draw from the same rules:
// which blocks are on each day, who is busy when, who is open or under 10 hours, and why a job is there.
const fcOf = (it) => it.plan || it.auto;
// The blocks on each day: { iso: [chip] }. A chip is { it, style: booked|cc|kept|auto|held|open, names, who, from, to, ... }.
function chipsOf(V, board) {
  const out = {};
  const fmOf = (names) => [...new Set(names.map(n => { const c = board.crewOf(n); return c ? firstOf(c.foreman) : ""; }).filter(Boolean))];
  const push = (iso, c) => { (out[iso] = out[iso] || []).push(c); };
  // v665 (Koy 2026-11-20, Webb drawn three times: "tf is webb there 3 times"): Simpro wins. Each person's Simpro times per
  // day, so a plan or forecast never shows someone at a time Simpro has them, and never draws a day Simpro already has for it.
  const canon = (n) => { const u = board.find(n); return u ? u.name : n; }, sim = {};
  V.items.forEach(it => it.booked.forEach(b => (b.names || []).forEach(n => { const k = canon(n), w = (b.win && b.win[n] && b.win[n].length) ? b.win[n] : [[b.from != null ? b.from : DAY0, b.to != null ? b.to : DAY0 + HPD]];
    ((sim[k] = sim[k] || {})[b.iso] = sim[k][b.iso] || []).push(...w); })));
  V.items.forEach(it => {
    it.booked.forEach(b => push(b.iso, { it, style: "booked", n: b.who.length, who: b.who, names: b.names || [], win: b.win || null, fm: fmOf(b.names || []), hrs: b.hrs, from: b.from != null ? b.from : DAY0, to: b.to != null ? b.to : DAY0 + Math.min(HPD, (b.hrs || HPD) / Math.max(1, b.who.length)) }));
    // v663: a job the auto-schedule couldn't staff (or a confirmed start it had to hold) stays on its day, in red
    if (it.redDay && it.redDay <= V.end && !(fcOf(it) && slotsOf(fcOf(it)).some(d => d.date === it.redDay))) push(it.redDay, { it, style: "open", n: 0, who: [], names: [], fm: it.foreman ? fmOf([it.foreman]) : [], hrs: 0 });
    const f = fcOf(it);
    if (!f) { (it.ccDays || []).forEach(iso => { if (iso <= V.end) push(iso, { it, style: "cc", n: 0, who: [], names: [], fm: it.foreman ? fmOf([it.foreman]) : [], hrs: 0 }); }); return; }
    const names = (f.staff || []).map(s => s && s.name).filter(Boolean);
    // v663: only an auto forecast borrows the last booked day's people; a saved plan shows exactly who is on it
    const nm = names.length ? names : it.plan ? [] : ((it.booked[it.booked.length - 1] || {}).names || []);
    const style = it.plan ? "kept" : f.src === "duet" ? "duet" : f.src === "auto" && f.held ? "held" : "auto";
    slotsOf(f).forEach(d => { if (d.date > V.end) return; const offD = (V.offByDay && V.offByDay[d.date]) || [];
      if (it.booked.some(b => b.iso === d.date)) return;   // Simpro already has this job or trip that day: its booking is the block
      const inSim = (n) => { const w = ownWin(d, n); return ((sim[canon(n)] || {})[d.date] || []).some(([a, z]) => w[0] < z - 1e-6 && a < w[1] - 1e-6); };
      // v663 (Koy: "it shouldn't even be possible"): time off wins. Someone off that day is never shown on a forecast or plan that day.
      const isOff = (n) => { const u = board.find(n); return offD.includes(u ? u.name : n); };
      const rawD = d.staff ? d.staff.map(x => x && x.name).filter(Boolean) : nm, nmD = rawD.filter(n => !isOff(n) && !inSim(n)), offLeft = rawD.filter(isOff).map(firstOf), simLeft = rawD.filter(n => !isOff(n) && inSim(n)).map(firstOf);
      if (d.none || (it.plan && !nmD.length)) { push(d.date, { it, style: "open", none: true, offLeft, simLeft, n: 0, who: [], names: [], fm: it.foreman ? fmOf([it.foreman]) : [], hrs: 0, time: d.label, from: d.from, to: d.to }); return; }
      // v678: people on their own times carry them on the chip (win), so busy times, clashes and the 10-hour count use them
      const win = d.pw ? Object.fromEntries(nmD.map(n => [n, [ownWin(d, n)]])) : null;
      const hrs = d.pw ? nmD.reduce((a, n) => { const w = ownWin(d, n); return a + (w[1] - w[0]); }, 0) : d.hours * f.crew;
      push(d.date, { it, style, n: d.crew || f.crew, who: nmD.map(firstOf), names: nmD, offLeft, simLeft, fm: fmOf(nmD), hrs: Math.round(hrs * 10) / 10, team: f.team || "", time: d.label, from: d.from, to: d.to, ...(win ? { win } : {}) }); });
  });
  const ord = { booked: 0, cc: 1, kept: 2, duet: 3, auto: 3, held: 4, open: 5 }, kord = { rough: 0, finish: 1, trip: 2, service: 3, task: 4 };
  Object.values(out).forEach(l => l.sort((a, b) => (a.from || 7) - (b.from || 7) || ord[a.style] - ord[b.style] || kord[a.it.kind] - kord[b.it.kind] || String(a.it.no).localeCompare(String(b.it.no), undefined, { numeric: true })));
  return out;
}
// One person's own clock times on a chip: Simpro's times for them on a booked day, else the chip's window.
const winsOf = (c, n) => (c.win && c.win[n] && c.win[n].length) ? c.win[n] : [[c.from, c.to]];
// Each person's busy times per day, from every block: { name: { iso: [{ from, to, booked, soft, key, base, label }] } }.
// soft = an auto forecast (a guess; it never blocks a hand pick).
function busyOf(chips, board, V) {
  const out = {};
  // v674: part of a day on leave or at an activity in Simpro is busy for those hours (a whole day is already Off)
  Object.entries((V && V.simOther) || {}).forEach(([iso, by]) => Object.entries(by).forEach(([who, l]) => { if (l.off) return;
    l.forEach(([a, z, type]) => ((out[who] = out[who] || {})[iso] = out[who][iso] || []).push({ from: a, to: z, booked: true, soft: false, key: "simpro-other", base: "simpro-other", label: `${/leave/i.test(type) ? "leave" : "an activity"} in Simpro ${clock(a)}–${clock(z)}` })); }));
  Object.entries(chips).forEach(([iso, l]) => l.forEach(c => {
    if (c.from == null || c.to == null) return;
    (c.names || []).forEach(n => { const u = board.find(n), k = u ? u.name : n; winsOf(c, n).forEach(([wf, wt]) => ((out[k] = out[k] || {})[iso] = out[k][iso] || []).push({ from: wf, to: wt, booked: c.style === "booked", soft: c.style === "auto" || c.style === "held" || c.style === "duet", key: c.it.key, base: c.it.copyOf || c.it.key, label: `${c.it.no ? "#" + c.it.no : c.it.name} ${c.win && c.style !== "booked" ? `${clock(wf)}–${clock(wt)}` : c.time || "all day"}` })); });
  }));
  return out;
}
// A day's crew count: everyone on a crew who isn't off (all), how many are on something (on), who is on nothing (open),
// who is off (out), and (v665, Koy: "everyone needs to be scheduled 10 hours a day") who is on something but under 10
// hours, with their hours (short; Simpro, plans and forecasts, overlaps counted once; not on Fridays).
function dayCounts(iso, chips, busy, board, V, crewF) {
  const only = crewF && crewF !== "All" ? crewF : "";
  const on = new Set(); (chips[iso] || []).forEach(c => (c.names || []).forEach(n => { const u = board.find(n); on.add(u ? u.name : n); }));
  const off = new Set((V.offByDay && V.offByDay[iso]) || []);
  let all = 0, n = 0; const open = [], out = [], short = [];
  const hrsOf = (p) => { const iv = (((busy[p] || {})[iso]) || []).map(b => [b.from, b.to]).sort((a, b) => a[0] - b[0]); let t = 0, end = -1;
    iv.forEach(([a, z]) => { if (z <= end) return; t += z - Math.max(a, end); end = z; }); return Math.round(t * 4) / 4; };
  Object.values(board.crews).sort((a, b) => a.foreman.localeCompare(b.foreman)).forEach(c => { if (only && firstOf(c.foreman) !== only) return;
    c.people.forEach(p => { if (off.has(p)) { out.push(p); return; } all++; if (on.has(p)) { n++; const h = hrsOf(p); if (!isFri(iso) && h > 0 && h < HPD - 1e-6) short.push({ n: p, h }); } else open.push(p); }); });
  return { on: n, all, open, out, short };
}
// v663 (Koy 2026-11-19: "why is vista meadows even showing ... can there be a small reason why its there?"): one line on why a block is on the calendar.
// v682 (Grok's review, 2026-11-24: "hours left looks equally sure whether it came from bid hours, stage percent or a guess"):
// where an item's hours came from. bid = bid minus hours used; stage = the bid hours used up, so (100 - stage)% of the bid;
// week = no bid hours at all, so a week for the crew Simpro has on it (a guess); whole-job = an upcoming job's whole bid;
// v694: upcoming = no Job Costs row, so the Upcoming list's Simpro hours; guess = neither, so a 4-day block for the crew;
// trip = the time typed on the trip; default = no time on the trip, so TRIP_DEFAULT_H hours each (a guess).
function leftSrc(it) {
  if (!it) return "";
  if (it.kind === "trip") return it.tripH ? "trip" : "default";
  if (it.left == null) return "";
  return it.leftBy === "stage" ? "stage" : it.leftBy === "week" ? "week" : it.leftBy === "upcoming" ? "upcoming" : it.leftBy === "guess" ? "guess" : it.wholeJob ? "whole-job" : "bid";
}
function whyOf(it) {
  if (it.kind === "rough" || it.kind === "finish") { const ph = it.kind === "rough" ? "Rough-in" : "Finish", st = it.start || {};
    const a = st.started ? `${ph} is marked In Progress on the job${it.stage ? ` (${Math.round(it.stage)}%)` : ""}, so it stays until it's marked Complete` : st.conf && st.iso ? `${ph} has a confirmed start ${md(st.iso)}` : st.iso ? `${ph} has an estimated start ${md(st.iso)}` : it.booked.length ? "Booked in Simpro" : "";
    const src = leftSrc(it);
    const h = src === "stage" ? `about ${Math.round(it.left)} h left: ${100 - Math.min(99, Math.round(it.stage || 0))}% of the ${Math.round(it.est)} h bid, since the hours used have run out`
      : src === "week" ? "no bid hours, so a week is planned (a guess)"
      : src === "guess" ? "no hours in Job Costs, so a 4-day block for the crew is planned (a guess)"
      : src === "upcoming" ? `no hours in Job Costs, so ${Math.round(it.left)} h from the Upcoming list (a guess)`
      : it.left > 0 && it.est != null ? `${Math.round(it.left)} h left of the ${Math.round(it.est)} h ${src === "whole-job" ? "whole-job " : ""}bid` : it.over ? "past its bid hours" : "";
    // v671: where the material stands, so a start with nothing ordered stands out
    const m = it.po === "ordered" ? "material ordered" : it.po === "notOrdered" ? "material card not ordered yet" : it.po === "none" ? "no material card" : "";
    return [a, h, m].filter(Boolean).join(" · "); }
  if (it.kind === "trip") return it.done ? "Done; kept so its Simpro booking shows" : [it.booked.length ? "Booked in Simpro" : "Open return trip on the job", it.who ? `assigned to ${firstOf(it.who)}` : "nobody assigned on the trip", it.material ? "material on the trip" : "no material on the trip",
    it.done ? "" : it.tripH ? `${it.tripH} h each (the time set on the trip)` : `${TRIP_DEFAULT_H} h each (a guess: no time on the trip)`].filter(Boolean).join(" · ");
  return "";
}
// v683 (Koy 2026-11-24: "when I click on Wednesday it shows Trevor at Ashcraft ... when I unticked Keegan and Austin on Jimenez it
// didn't move them to open"): which day a job's box is about. Tapping a day the job is booked in Simpro, but that is not one of
// its planned days, used to open the box on the plan's FIRST day (a different day, with other people on it), and unticking
// someone there changed that other day. Now the box is about the day tapped: a planned day gives its slot; a Simpro-booked day
// gives { kind: "booked" } (shown as Simpro has it, never editable here); anything else falls back to the first planned day.
function boxDay(plan, booked, selDay) {
  const sl = slotsOf(plan), hit = sl.find(x => x.date === selDay);
  if (hit) return { day: hit.date, kind: "plan" };
  const b = (booked || []).find(x => x && x.iso === selDay);
  if (b) return { day: selDay, kind: "booked", booked: b };
  return sl.length ? { day: sl[0].date, kind: "plan" } : { day: "", kind: "" };
}
// v682: crew hours with nothing on them from `from` to `to` (Monday to Thursday workdays): everyone open is 10 hours, and
// someone under 10 hours is the rest. The same counts the screen's day headers use, so the what-if view and the live one
// can be set side by side. users: the Team list.
function idleHours(V, users, from, to) {
  const board = crewBoard(users || []), chips = chipsOf(V, board), busy = busyOf(chips, board, V); let h = 0, days = 0;
  for (let d = from, g = 0; d <= to && g < 400; d = addDays(d, 1), g++) {
    if (dowOf(d) > 3 || !isWork(d)) continue;
    const k = dayCounts(d, chips, busy, board, V, "All");
    h += k.open.length * HPD + k.short.reduce((a, x) => a + Math.max(0, HPD - (Number(x.h) || 0)), 0); days++;
  }
  return { hours: Math.round(h), days };
}
// v682 (Grok's review, 2026-11-24: "give Duet a tool that explains why a job isn't placed and what would have to change"):
// one item, in plain words: where it stands, why, and what a person could change. Reads only what the calendar already
// worked out (V from buildCalendar); it re-derives nothing, so it can't disagree with the screen. The "toChange" lines
// name only things a person does: it never suggests changing a job's stage or status.
const CHANGE_FOR = [
  [/100% with nothing open/, "Mark the phase Complete on the job. If there is still work, add it as an open punch item."],
  [/Over bid/, "Place it on a day by hand with the hours it really needs."],
  [/No hours in Job Costs/, "Place it by hand with hours, or get its hours into Job Costs."],
  [/has no crew on the Crew Board|isn't on the Crew Board|unassigned on the Crew Board/, "Put the person (or the job's foreman) on a Crew Board crew, or place it by hand."],
  [/commercial on the Crew Board/, "They are marked Commercial on the Crew Board, so the residential calendar leaves them off. Set them back to Residential there, or place it by hand."],
  [/No foreman set/, "Set a foreman on the job."],
  [/is booked through/, "No crew can take it in the planned weeks. Move other work, place it by hand with people from another crew, or set a later start."],
  [/Was set for .*not done/, "Pick a new date on the return trip."],
  [/Fridays are volunteer only|a holiday/, "Pick a workday (Monday to Thursday) for it."],
  [/No pair|isn't free|Wanted by|free through|or a partner/, "Add a second person, free up a pair on that day, or place it by hand."],
  [/can't go alone|one crew member|crew and can't go alone/, "Give them a partner, or place it by hand with someone who can go with them."]];
function explainItem(it, V) {
  const lab = `${it.no ? "#" + it.no + " " : ""}${it.name || ""}`.trim(), what = it.tag || it.kind, f = it.plan || it.auto;
  const days = (p) => p ? slotsOf(p).slice(0, 10).map(d => `${short(d.date)} ${d.label}${d.none ? " (nobody on it)" : d.staff ? " · " + d.staff.map(x => firstOf(x && x.name)).filter(Boolean).join(", ") : ""}`) : [];
  const out = (state, headline, because, toChange, where) => ({ job: lab, what, key: it.key, state, headline, ...(where && where.length ? { where } : {}), because: because.filter(Boolean),
    toChange: (toChange || []).filter(Boolean), ...(it.flags && it.flags.length ? { flags: it.flags } : {}), ...(leftSrc(it) ? { hoursLeft: it.left, hoursFrom: leftSrc(it) } : {}) });
  const by = (x) => x && x.by ? ` by ${firstOf(x.by)}` : "";
  if (it.done) return out("done", `${what} is done.`, ["The return trip is complete. It is kept only so today's Simpro booking, if any, shows as its own."], []);
  if (it.copyOf) return out("copy", `This is a copy of another block's day.`, ["A copy placed by hand on one day."], ["Remove the copy from its job box. The job's other days stay."]);
  if (it.off) return out("off-calendar", `${what} was taken off the calendar${by(it.off)}.`, [it.off.why ? `Reason given: ${it.off.why}.` : "No reason was given.", it.off.note ? `Note: ${it.off.note}` : "", "The auto-schedule leaves it alone until a person puts it back."],
    ["Tap Restore on the list, or place it on a day by hand."]);
  if (it.plan) return out(f.staff && f.staff.length ? "plan" : "plan-nobody", f.staff && f.staff.length ? `${what} is placed by a person.` : `${what} is placed, but nobody is on it.`,
    [`A person placed it${by(it.plan)}. The auto-schedule never moves or replaces a placed block.`, !(f.staff && f.staff.length) ? "It stays on its day in red until someone is added." : ""],
    [f.staff && f.staff.length ? "Only a person can move or change it (Back to auto hands it back)." : "Add someone to the day, or move it."], days(it.plan));
  if (it.auto && it.auto.src === "duet") return out("duet-suggestion", `${what} has a suggestion from Duet, not a plan.`, [`Duet's reason: ${it.auto.why || "none given"}.`, "A suggestion books nothing and never replaces a placed block."],
    ["A person keeps it (it becomes a plan), changes it, or removes it."], days(it.auto));
  if (it.bookedAhead) return out("booked-in-simpro", `${what} is booked in Simpro.`, [`Simpro has it on ${it.booked.filter(b => b.iso >= V.today).slice(0, 8).map(b => short(b.iso)).join(", ")}. The calendar shows Simpro as it is and never moves it.`,
    it.auto ? "Any hours left after the last booked day are forecast after it." : ""], ["Change booked days in Simpro."], it.auto ? days(it.auto) : []);
  if (it.auto) return out(it.auto.held ? "placed-held" : "placed", it.auto.held ? `${what} is laid out by the auto-schedule but held for a person's call.` : `${what} is laid out by the auto-schedule.`,
    [it.auto.team ? `Crew: ${it.auto.team}.` : "", it.auto.held ? `Held because: ${it.auto.held}.` : "It is a forecast, so it gives way to Simpro bookings, time off and placed blocks, and is laid out again each time the calendar loads."],
    it.auto.held ? ["Tap Clear hold to keep it as it is, or change the day, time or people."] : ["Change it to make it a plan the auto-schedule won't move."], days(it.auto));
  if (it.need) { const hit = CHANGE_FOR.find(c => c[0].test(it.need));
    return out("needs-you", `${what} could not be placed.`, [it.need, it.redDay ? `It shows in red on ${short(it.redDay)}.` : ""], [hit ? hit[1] : "Place it on a day by hand."]); }
  // nothing placed and nothing to say: it was never a candidate. The tests below are the auto-schedule's own.
  const st = it.start || null, why = [], fix = [];
  if (it.kind === "service") { why.push("It is a Simpro booking with no phase behind it, so the calendar only shows it as booked."); }
  else if (it.kind === "task") { why.push("It is a date from Command Center (a QC walk, inspection, scan or quick job). The auto-schedule doesn't place these."); fix.push("Set its date on the job."); }
  else if (it.hold) { why.push("The phase is marked Waiting, and the auto-schedule skips waiting work."); fix.push("When it is ready, a person changes its status on the job (the calendar never changes a status)."); }
  else if (it.upcoming && !(st && st.conf && st.iso)) { why.push("It is an upcoming job, and those are only placed once the start date is confirmed."); fix.push("Confirm its start date, or place it by hand."); }
  else if (it.kind === "trip" && it.booked && it.booked.length) { why.push("The trip already has Simpro days."); }
  else if ((it.kind === "rough" || it.kind === "finish") && !st) { why.push("It has no start date and is not In Progress, so the auto-schedule has no day to start from."); fix.push("Set an estimated or confirmed start date on the job, or place it by hand."); }
  else if ((it.kind === "rough" || it.kind === "finish") && st && !st.started && st.iso && st.iso > V.end) { why.push(`Its start date (${md(st.iso)}) is after the ${md(V.end)} the calendar plans to.`); fix.push("Nothing needed until it comes into range, or place it by hand."); }
  else if (it.left != null && !(it.left > 0)) { why.push("No hours are left on it, so there is nothing to place."); }
  else why.push("It isn't a candidate for the auto-schedule and no other reason was recorded.");
  return out("not-placed", `${what} is not on the calendar.`, why, fix.length ? fix : ["Place it on a day by hand if it should go on."]);
}
// Every open block for one Simpro job number (optionally one phase: rough, finish or trip), each explained.
function explainJob(V, no, phase) {
  const n = String(no || "").trim();
  return (V.items || []).filter(it => String(it.no || "") === n && !it.copyOf && (!phase || it.kind === phase)).slice(0, 12).map(it => explainItem(it, V));
}
// The calendar as plain data for a date range (v668, the read door for Duet): per workday the blocks, the open people,
// the people under 10 hours and who is off; the Needs you list; and one line per job on why it is there. Built from the
// same chipsOf / busyOf / dayCounts the screen uses, so it says what the screen says. No money, no contact details.
const KIND_WORDS = { booked: "simpro", kept: "plan", duet: "duet-proposal", auto: "forecast", held: "forecast-held", open: "nobody-on-it", cc: "command-center-date" };
function viewOf(V, users, opts) {
  const o = opts || {}, board = crewBoard(users || []), chips = chipsOf(V, board), busy = busyOf(chips, board, V);
  const from = o.from && o.from > V.today ? o.from : V.today, to = o.to && o.to < V.end ? o.to : V.end;
  const days = [], seen = new Set();
  for (let d = from, g = 0; d <= to && g < 200; d = addDays(d, 1), g++) {
    if (dowOf(d) > 4) continue;   // Monday to Friday
    const k = dayCounts(d, chips, busy, board, V, "All");
    // v682: a company holiday has no crew work, so nobody is "open" or "under 10 hours" on it (the screen already hides the
    // counts that day; Duet's read listed the whole crew as open on Thanksgiving, which read as 160 idle hours)
    const hol = isHoliday(d);
    days.push({ date: d, friday: isFri(d), ...(hol ? { companyHoliday: true } : {}), crewNotOff: hol ? 0 : k.all, onSomething: k.on, open: hol ? [] : k.open, under10h: hol ? [] : k.short.map(x => ({ name: x.n, hours: x.h })), off: k.out,
      blocks: (chips[d] || []).map(c => { seen.add(c.it.key); const f = fcOf(c.it);
        return { kind: KIND_WORDS[c.style] || c.style, key: c.it.key, jobNo: String(c.it.no || ""), job: String(c.it.name || ""), what: String(c.it.tag || ""), people: c.names || [],
          ...(c.time ? { time: c.time } : {}), ...(c.from != null && c.to != null ? { from: hhmmOf(c.from), to: hhmmOf(c.to) } : {}), ...(c.hrs ? { crewHours: c.hrs } : {}),
          // v678: when people on the block have their own times, each person's start and finish
          ...(c.win && (c.names || []).some(n => winsOf(c, n).some(([a, z]) => Math.abs(a - c.from) > 1e-6 || Math.abs(z - c.to) > 1e-6))
            ? { peopleTimes: (c.names || []).flatMap(n => winsOf(c, n).map(([a, z]) => ({ person: n, from: hhmmOf(a), to: hhmmOf(z) }))) } : {}),
          ...(c.team ? { team: c.team } : {}), ...(c.style === "held" && f && f.held ? { heldBecause: f.held } : {}), ...(c.style === "duet" && f ? { reason: f.why || "", proposalId: f.id || "" } : {}), ...(c.style === "kept" && c.it.plan && c.it.plan.by ? { placedBy: c.it.plan.by } : {}),
          ...(c.offLeft && c.offLeft.length ? { leftOffBecauseOff: c.offLeft } : {}), ...(c.simLeft && c.simLeft.length ? { leftOffBecauseInSimpro: c.simLeft } : {}) }; }) });
  }
  const line = (it) => ({ key: it.key, jobNo: String(it.no || ""), job: String(it.name || ""), what: String(it.tag || ""), ...(whyOf(it) ? { why: whyOf(it) } : {}),
    ...(it.left != null ? { hoursLeft: it.left } : {}), ...(leftSrc(it) ? { hoursFrom: leftSrc(it) } : {}), ...(it.est != null ? { bidHours: it.est, usedHours: it.used } : {}),
    ...(it.start && it.start.iso ? { start: it.start.iso, startIs: it.start.started ? "in progress" : it.start.conf ? "confirmed" : it.start.by ? "schedule by" : "estimated" } : it.start && it.start.started ? { startIs: "in progress" } : {}),
    ...(it.foreman ? { foreman: it.foreman } : {}), ...((it.flags || []).length ? { flags: it.flags } : {}) });
  const byKey = {}; V.items.forEach(it => { byKey[it.key] = it; });
  return { today: V.today, from, to, days,
    needsYou: (V.needs || []).filter(n => byKey[n.key]).map(n => ({ ...line(byKey[n.key]), reason: n.why, placed: !!n.held })),
    onCalendar: V.items.filter(it => seen.has(it.key)).map(line),
    notOnCalendar: (V.list || []).slice(0, 300).map(it => ({ key: it.key, jobNo: String(it.no || ""), job: String(it.name || ""), what: String(it.tag || ""), ...(it.off ? { removed: true, ...(it.off.why ? { waitingOn: it.off.why } : {}) } : {}), ...((it.flags || []).length ? { flags: it.flags } : {}) })) };
}

// ── Crew Lineup (v697) ────────────────────────────────────────────────────────
// Koy 2026-12-01: "the auto scheduler is kind of ass ... maybe just a list of all the jobs coming up or scheduled, with
// who would be running them. It also would show who'd be running them but they're booked on another job so we can kind
// of see where we are going to be stretched out. Short crews, maybe you need to adapt and move things around if we can".
// One row per job phase or trip over the next workdays: who runs it (the job's foreman), who leads it day to day, who is
// on it each day (Simpro bookings, blocks a person placed, Duet's proposals; never the auto-schedule's guesses), and
// flags for where we're stretched. Plus who's open each day, each foreman's jobs going at once, everything waiting or on
// hold (so nothing open vanishes), what's coming up, and a few suggested moves. Pure: the screen and the server read use it.
// chips: chipsOf(V, board) with the auto-schedule's guesses (styles auto / held) already taken out by the caller.
const LU_RANK = { foreman: 0, jrforeman: 1, lead: 2, crew: 3 };
const LU_SHOWN = { booked: 0, kept: 1, duet: 2, open: 3, cc: 4 };
function lineupOf(V, board, chips, opts) {
  const o = opts || {}, today = V.today, nDays = Math.max(1, Math.min(20, Number(o.workdays) || 8)), skips = o.skips || {};
  // from today, or from the next workday once the day is over (o.late: the screen passes true after 5 PM)
  const days = []; for (let d = o.late ? workAfter(today) : nextWork(today), g = 0; days.length < nDays && g < 60; d = workAfter(d), g++) days.push(d);
  const last = days[days.length - 1];
  // a Friday with something booked or placed on it shows too (optional overtime)
  for (let d = today; d <= last; d = addDays(d, 1)) if (isFri(d) && (chips[d] || []).some(c => LU_SHOWN[c.style] != null && c.style !== "cc")) days.push(d);
  days.sort();
  const canon = (n) => { const u = board.find(n); return u ? u.name : String(n || "").trim(); };
  const titleOf = (n) => { const c = board.crewOf(n), u = board.find(n); return (c && u && c.title && c.title[u.name]) || ""; };
  const resi = (n) => { const u = board.find(n); return !!(u && board.crewOfUser(u)); };
  const fn = (n) => firstOf(canon(n));
  const offOn = (d) => (V.offByDay && V.offByDay[d]) || [];
  const leftOf = (it) => it.left != null && !it.done100 ? Math.max(0, Math.round(it.left)) : null;
  const live = (it) => !it.done && !it.off && !it.upcoming && (it.kind === "rough" || it.kind === "finish" || it.kind === "trip" || it.kind === "service" || it.kind === "task");
  // cells: item key → iso → { style, names, from, to, hrs }
  const cells = {}, onDay = {};   // onDay[iso][person] = [{ key, from, to }]
  days.forEach(d => (chips[d] || []).forEach(c => {
    if (LU_SHOWN[c.style] == null) return;
    const k = c.it.key, cur = ((cells[k] = cells[k] || {})[d]) || { style: c.style, names: [], from: c.from, to: c.to, hrs: 0, cc: false };
    if (LU_SHOWN[c.style] < LU_SHOWN[cur.style]) cur.style = c.style;
    if (c.style === "cc") cur.cc = cur.cc || c.it.tag || true;
    (c.names || []).forEach(n => { const m = canon(n); if (!cur.names.includes(m)) cur.names.push(m);
      const w = winsOf(c, n); ((onDay[d] = onDay[d] || {})[m] = onDay[d][m] || []).push(...w.map(([a, z]) => ({ key: k, from: a, to: z }))); });
    if (c.from != null) cur.from = cur.from == null ? c.from : Math.min(cur.from, c.from);
    if (c.to != null) cur.to = cur.to == null ? c.to : Math.max(cur.to, c.to);
    cur.hrs += Number(c.hrs) || 0; cells[k][d] = cur;
  }));
  const byKey = {}; V.items.forEach(it => { byKey[it.key] = it; });
  const firstDay = days[0];
  // a job shows when something is on it in the window, or it's under way with hours left, or it's an open trip due by the end
  const want = (it) => {
    if (!live(it)) return false;
    const has = cells[it.key] && Object.values(cells[it.key]).some(c => c.style !== "cc");
    if (has) return true;
    if (it.kind === "task" || it.kind === "service") return false;
    if (it.kind === "trip") return !!(it.start && it.start.iso && it.start.iso <= last && (it.start.conf || it.start.by)) && !it.hold;
    return !!(it.start && it.start.started) && !it.hold && !it.onHold && (leftOf(it) == null || leftOf(it) > 0);
  };
  const rows = [];
  V.items.filter(want).forEach(it => {
    const cs = cells[it.key] || {}, worked = days.filter(d => cs[d] && cs[d].style !== "cc" && cs[d].names.length);
    const names = [...new Set(worked.flatMap(d => cs[d].names))];
    // commercial-only work (no residential person on it and a commercial or no foreman) stays off the residential lineup
    if (names.length && !names.some(resi) && !(it.foreman && resi(it.foreman))) return;
    const fm = it.foreman && it.foreman !== "Unassigned" ? canon(it.foreman) : "";
    const ranked = names.filter(resi).sort((a, b) => (LU_RANK[titleOf(a)] ?? 9) - (LU_RANK[titleOf(b)] ?? 9));
    const lead = names.includes(fm) ? fm : (it.jlead && names.includes(canon(it.jlead)) ? canon(it.jlead) : ranked[0] || "");
    const left = leftOf(it), flags = [], tags = new Set();
    const cellOut = {};
    days.forEach(d => { const c = cs[d]; if (!c) return;
      const full = c.from == null || (c.from <= DAY0 + 1e-6 && c.to >= DAY0 + HPD - 1e-6);
      cellOut[d] = { style: c.style, names: c.names.slice(), who: c.names.map(fn), n: c.names.length, ...(c.cc && !c.names.length && c.style === "cc" ? { note: typeof c.cc === "string" ? c.cc : "Date set" } : {}),
        ...(!full && c.from != null ? { time: `${clock(c.from)}–${clock(c.to)}` } : {}) }; });
    // nobody on it on a day it's on the calendar
    const none = days.filter(d => cs[d] && cs[d].style === "open");
    if (none.length) { flags.push({ k: "gap", t: `Nobody on it ${none.slice(0, 2).map(short).join(", ")}${none.length > 2 ? ` and ${none.length - 2} more` : ""}` }); tags.add("gap"); }
    // hours left with nothing on it after its last day in the window
    if (it.kind !== "trip" && left != null && left > 8) {
      const lastW = worked[worked.length - 1], cover = worked.reduce((a, d) => a + (cs[d].hrs || 0), 0);
      if (!lastW) { flags.push({ k: "gap", t: `Nothing on it the next ${days.length} workdays, ${left} h left` }); tags.add("gap"); }
      else if (lastW < last && left - cover > 8) { flags.push({ k: "gap", t: `Nothing after ${short(lastW)}, about ${Math.round(left - cover)} h left` }); tags.add("gap"); }
    }
    if (it.kind === "trip" && !worked.length) { const si = it.start && it.start.iso; flags.push({ k: "gap", t: !si ? "No date, nobody on it" : it.start.by ? `Wanted by ${md(si)}, not on a day yet` : `Set for ${md(si)}, nobody on it` }); tags.add("gap"); }
    // short crew: under 4 on a job with more than about a week of hours; one person alone unless a leader whose pair is off
    const big = left != null && left >= 40;
    worked.forEach(d => { const ppl = cs[d].names.filter(n => !offOn(d).includes(n));
      if (ppl.length === 1) { const p = ppl[0], t = titleOf(p), mate = board.partnerOf(p);
        if (!(["foreman", "jrforeman", "lead"].includes(t) && mate && offOn(d).includes(mate))) { flags.push({ k: "short", t: `${fn(p)} alone ${short(d)}` }); tags.add("short"); } } });
    const minN = worked.length ? Math.min(...worked.map(d => cs[d].names.length)) : 0;
    if (big && minN >= 2 && minN < 4) { flags.push({ k: "short", t: `${minN} of 4 on ${left} h` }); tags.add("short"); }
    // people the Crew Board doesn't schedule
    const odd = names.filter(n => !resi(n)).map(n => { const u = board.find(n); return !u ? `${n} isn't on the Crew Board` : isComU(u) ? "" : `${fn(n)} is Unassigned on the Crew Board`; }).filter(Boolean);
    odd.forEach(t => flags.push({ k: "board", t }));
    // material, warranty
    (it.flags || []).filter(f => /\bPO\b/.test(f)).slice(0, 1).forEach(t => flags.push({ k: "po", t }));
    if (it.po === "none" && (it.kind === "rough" || it.kind === "finish")) { if (!flags.some(f => f.k === "po")) flags.push({ k: "po", t: "No material PO" }); }
    if (it.kind === "trip" && (it.cc === "warranty" || it.jobDone)) flags.push({ k: "warranty", t: it.jobDone ? "The job is done: its time goes on a Warranty cost center, so check Simpro has an open one" : "Warranty: needs an open Warranty cost center in Simpro" });
    if (it.over) flags.push({ k: "over", t: "Over its bid hours" });
    const status = it.kind === "trip" ? (it.start && it.start.iso ? (it.start.by ? `Wanted by ${md(it.start.iso)}` : `Set for ${md(it.start.iso)}`) : "No date") + (it.who ? ` · assigned to ${fn(it.who)}` : "")
      : it.kind === "task" ? (it.tag || "") : it.start && it.start.started ? "In progress" : it.start && it.start.iso ? `${it.start.conf ? "Starts" : "Estimated start"} ${md(it.start.iso)}` : "";
    rows.push({ key: it.key, no: String(it.no || ""), name: String(it.name || ""), what: String(it.tag || ""), kind: it.kind, foreman: fm, lead, left, status,
      cells: cellOut, flags, tags: [...tags], jobId: it.jobId || "" });
  });
  // the same person on two jobs at the same time
  days.forEach(d => Object.entries(onDay[d] || {}).forEach(([p, l]) => {
    for (let i = 0; i < l.length; i++) for (let j = i + 1; j < l.length; j++) { const a = l[i], b = l[j];
      if (a.key === b.key || !(a.from < b.to - 1e-6 && b.from < a.to - 1e-6)) continue;
      [[a, b], [b, a]].forEach(([x, y]) => { const r = rows.find(q => q.key === x.key), other = byKey[y.key];
        if (r && other) { const t = `${fn(p)} also on #${other.no || other.name} ${short(d)}`; if (!r.flags.some(f => f.t === t)) r.flags.push({ k: "double", t }); r.tags.includes("double") || r.tags.push("double"); } }); }
  }));
  // a set pair working different jobs the same day
  const splits = [];
  days.forEach(d => { const seen = new Set(); Object.keys(onDay[d] || {}).forEach(p => { const q = board.partnerOf(p); if (!q || seen.has(p) || !(onDay[d] || {})[q]) return; seen.add(p); seen.add(q);
    const kp = new Set(onDay[d][p].map(x => x.key)), kq = new Set(onDay[d][q].map(x => x.key));
    if ([...kp].some(k => kq.has(k))) return;
    splits.push({ iso: d, a: p, b: q, aKeys: [...kp], bKeys: [...kq] });
    [...kp, ...kq].forEach(k => { const r = rows.find(x => x.key === k); if (!r) return; const t = `${fn(p)} and ${fn(q)} (set pair) split ${short(d)}`; if (!r.flags.some(f => f.t === t)) r.flags.push({ k: "pair", t }); r.tags.includes("pair") || r.tags.push("pair"); }); }); });
  // each foreman's jobs going the same day, and where they are
  const runners = Object.values(board.crews).map(c => {
    const mine = rows.filter(r => r.foreman === c.foreman && r.kind !== "task");
    const busyDays = days.filter(d => mine.filter(r => r.cells[d] && r.cells[d].style !== "cc" && r.cells[d].n).length > 1);
    const jobs = mine.map(r => ({ key: r.key, no: r.no, name: r.name, what: r.what, lead: r.lead, on: days.filter(d => r.cells[d] && r.cells[d].names.includes(c.foreman)), worked: days.filter(d => r.cells[d] && r.cells[d].n) }));
    busyDays.forEach(d => mine.forEach(r => { if (r.cells[d] && r.cells[d].n && !r.cells[d].names.includes(c.foreman)) r.tags.includes("str") || r.tags.push("str"); }));
    return { foreman: c.foreman, jobs, stretched: busyDays };
  }).filter(r => r.jobs.length).sort((a, b) => b.jobs.length - a.jobs.length);
  // who's open each day (residential crews), with part days
  const open = {};
  days.forEach(d => { const out = [];
    Object.values(board.crews).forEach(c => c.people.forEach(p => { if (offOn(d).includes(p)) return;
      const l = ((onDay[d] || {})[p] || []).slice().sort((a, b) => a.from - b.from);
      if (!l.length) { out.push({ name: p, from: DAY0 }); return; }
      const endAt = Math.max(...l.map(x => x.to)); if (endAt <= DAY0 + HPD - 2 + 1e-6) out.push({ name: p, from: endAt }); }));
    open[d] = out; });
  // waiting / on hold: everything open that isn't on a day, with why, since when and next start, so nothing vanishes
  const onRow = new Set(rows.map(r => r.key)), needBy = {}; (V.needs || []).forEach(n => { needBy[n.key] = n.why; });
  const soonIso = addDays(today, 7);
  const waiting = V.items.filter(it => !it.done && !it.upcoming && (it.kind === "rough" || it.kind === "finish" || it.kind === "trip") && !onRow.has(it.key) && !it.done100).map(it => {
    const pastEmpty = it.plan && slotsOf(it.plan).length && slotsOf(it.plan).every(s => s.date < today) && !(it.plan.staff || []).length;
    const why = it.off ? (it.off.why ? `Taken off: ${it.off.why}` : "Taken off the calendar") : it.onHold ? "On hold" : it.hold ? "Waiting" : pastEmpty ? "Its placed block was empty and has passed"
      : needBy[it.key] ? needBy[it.key] : it.kind === "trip" ? (it.start ? "" : "No date set") : it.start && it.start.started ? "In progress, nothing on it" : "";
    if (!why) return null;
    const next = it.start && it.start.iso ? it.start.iso : "";
    return { key: it.key, no: String(it.no || ""), name: String(it.name || ""), what: String(it.tag || ""), why, since: it.off && it.off.at ? anyIso(it.off.at) : "", next, soon: !!(next && next <= soonIso), left: leftOf(it), jobId: it.jobId || "" };
  }).filter(Boolean).sort((a, b) => (b.soon ? 1 : 0) - (a.soon ? 1 : 0) || (a.next || "9999").localeCompare(b.next || "9999"));
  // coming up: phases and Upcoming jobs with a start ahead and nothing on them yet
  const inWait = new Set(waiting.map(w => w.key)), horizon = addDays(today, 42);
  const coming = V.items.filter(it => (it.kind === "rough" || it.kind === "finish") && !it.done && !onRow.has(it.key) && !inWait.has(it.key) && it.start && it.start.iso && !it.start.started && it.start.iso <= horizon)
    .map(it => ({ key: it.key, no: String(it.no || ""), name: String(it.name || ""), what: String(it.tag || ""), iso: it.start.iso, how: it.upcoming ? "Upcoming list" : it.start.conf ? "Confirmed" : "Estimated", foreman: it.foreman || "", left: leftOf(it) }))
    .sort((a, b) => a.iso.localeCompare(b.iso));
  // suggested moves: an open set pair from the job's own crew onto an in-progress job that has nobody, nothing, or under 4 that day
  const moves = [], used = {};
  const freeFrom = (p, d) => { if (offOn(d).includes(p)) return null; const l = (onDay[d] || {})[p] || []; if (!l.length) return DAY0; const e = Math.max(...l.map(x => x.to)); return e <= 12 + 1e-6 ? e : null; };
  const unitsOf = (c, d) => { const out = [], seen = new Set();
    c.people.forEach(p => { if (seen.has(p) || (used[d] || new Set()).has(p)) return; const q = board.partnerOf(p);
      const fp = freeFrom(p, d); if (fp == null) return;
      if (q && board.crewOf(q)) { if (seen.has(q) || (used[d] || new Set()).has(q)) return; const fq = freeFrom(q, d); if (fq == null) return; seen.add(p); seen.add(q); out.push({ ppl: [p, q], from: Math.max(fp, fq) }); }
    }); return out.sort((a, b) => a.from - b.from); };
  const prio = (r) => r.tags.includes("gap") ? 0 : r.tags.includes("short") ? 1 : 2;
  rows.filter(r => (r.kind === "rough" || r.kind === "finish") && r.left != null && r.left > 8 && r.foreman)
    .sort((a, b) => prio(a) - prio(b) || (b.left || 0) - (a.left || 0)).forEach(r => {
      if (moves.length >= 6) return;
      const it = byKey[r.key], crew = board.crewOf(r.foreman); if (!crew || !it) return;
      let leftH = r.left - Object.values(cells[r.key] || {}).reduce((a, c) => a + (c.hrs || 0), 0), cur = null;
      const flush = () => { if (cur && cur.days.length) { const id = safeKey(r.key + "_" + cur.ppl.join("_") + "_" + cur.days[0].iso);
        if (!skips[id]) { moves.push({ id, key: r.key, no: r.no, name: r.name, what: r.what, people: cur.ppl, days: cur.days, why: cur.why });
          cur.days.forEach(x => cur.ppl.forEach(p => (used[x.iso] = used[x.iso] || new Set()).add(p))); } } cur = null; };
      days.filter(d => d >= firstDay && !isFri(d)).forEach(d => {
        if (leftH <= 4) { flush(); return; }
        const c = cells[r.key] && cells[r.key][d];
        if (c && c.style === "booked") { flush(); return; }
        const n = c ? c.names.length : 0; if (n >= 4) { flush(); return; }
        const u = unitsOf(crew, d).find(x => !cur || x.ppl.join() === cur.ppl.join()) || null;
        if (!u || (cur && u.ppl.join() !== cur.ppl.join())) { flush(); if (!u) return; }
        if (!cur) cur = { ppl: u.ppl, days: [], why: `${r.left} h left${c && c.style === "open" ? ", nobody on it " + short(d) : !c ? ", nothing on it " + short(d) : `, only ${n} on it ${short(d)}`}. ${u.ppl.map(fn).join(" and ")} ${u.from > DAY0 + 1e-6 ? "are free from " + clock(u.from) : "are open"}.` };
        cur.days.push({ iso: d, from: u.from }); leftH -= (DAY0 + HPD - u.from) * 2;
      }); flush();
    });
  const counts = { jobs: rows.length, gaps: rows.filter(r => r.tags.includes("gap")).length, short: rows.filter(r => r.tags.includes("short")).length,
    stretched: runners.filter(r => r.stretched.length).length, waitingSoon: waiting.filter(w => w.soon).length, moves: moves.length };
  return { days, rows, open, runners, waiting, coming, moves, splits, counts };
}

// ── What a block was, in a few words of data (v673, the learning loop) ───────
// One row per day: the day, who, and the clock time. Used to record what Duet suggested next to what a person ended up
// with, and what a block was before and after a hand edit. Small on purpose (14 days, names only).
function planSummary(plan) {
  if (!plan) return null;
  if (plan.off) return { off: true, ...(plan.why ? { why: String(plan.why).slice(0, 60) } : {}) };
  const names = (plan.staff || []).map(x => x && x.name).filter(Boolean);
  return slotsOf(plan).slice(0, 14).map(d => { const n = (d.staff ? d.staff.map(x => x && x.name).filter(Boolean) : names).slice(0, 12);
    // v678: people on their own times, so a summary (and its diff) shows who comes and goes when
    const w = d.pw ? n.filter(x => d.pw[x]).map(x => ({ n: x, t: hhmmOf(d.pw[x][0]), e: hhmmOf(d.pw[x][1]) })) : [];
    return { d: d.date, n, t: d.start, e: hhmmOf(d.to), ...(w.length ? { w } : {}), ...(d.none ? { none: true } : {}) }; });
}
// What changed between two summaries, in words, so a reader (Duet, or a person) sees the point at once.
function planDiff(was, now) {
  const A = Array.isArray(was) ? was : [], B = Array.isArray(now) ? now : [], out = [];
  if (now && now.off) return ["taken off the calendar" + (now.why ? ` (${now.why})` : "")];
  if (now && now.backToAuto) return ["handed back to the auto-schedule"];
  const da = A.map(x => x.d), db = B.map(x => x.d);
  if (da.join() !== db.join()) out.push(`days ${da.length ? da.join(", ") : "none"} → ${db.length ? db.join(", ") : "none"}`);
  const ppl = (l) => [...new Set(l.flatMap(x => x.n || []))].sort(), pa = ppl(A), pb = ppl(B);
  const gone = pa.filter(n => !pb.includes(n)), came = pb.filter(n => !pa.includes(n));
  if (gone.length) out.push(`took off ${gone.map(firstOf).join(", ")}`);
  // v678: someone put on for only part of the day says when
  const partOf = (n) => { const x = B.find(y => (y.w || []).some(z => z.n === n && (z.t !== y.t || z.e !== y.e))), z = x && x.w.find(y => y.n === n); return z ? ` ${z.t}-${z.e}` : ""; };
  if (came.length) out.push(`put on ${came.map(n => firstOf(n) + partOf(n)).join(", ")}`);
  const ta = A[0] ? `${A[0].t}-${A[0].e}` : "", tb = B[0] ? `${B[0].t}-${B[0].e}` : "";
  if (ta && tb && ta !== tb) out.push(`time ${ta} → ${tb}`);
  // v678: one person's own time changed (or set), by day
  const own = (l) => { const o = {}; l.forEach(x => (x.n || []).forEach(n => { const w = (x.w || []).find(y => y.n === n); o[x.d + "|" + n] = w ? `${w.t}-${w.e}` : `${x.t}-${x.e}`; })); return o; };
  const oa = own(A), ob = own(B), moved = [];
  Object.keys(ob).forEach(k => { if (oa[k] && oa[k] !== ob[k] && !(ta !== tb && ob[k] === tb)) { const [d, n] = k.split("|"); moved.push(`${firstOf(n)} ${d} ${oa[k]} → ${ob[k]}`); } });
  if (moved.length) out.push(...moved.slice(0, 4), ...(moved.length > 4 ? [`and ${moved.length - 4} more time changes`] : []));
  return out.length ? out : ["no change to who, when or how long"];
}

module.exports = { lineupOf, pwOf, dayWindows, wOf, ownWin, aloneGap, planSummary, planDiff, chipsOf, winsOf, busyOf, dayCounts, whyOf, viewOf, fcOf, isFri, startOf, HPD, ymd, parseYmd, anyDate, anyIso, addDays, dowOf, isHoliday, isWork, nextWork, workAfter, mondayOf, viewDays, span, workdaysBetween, planDays,
  DAY0, winOf, pdOf, hhmmOf, md, short, safeKey, firstOf, bookingsByNo, poState, tripIso, upNo, upName, boxDay, idleHours, leftSrc, explainItem, explainJob, setDupFirsts, crewBoard, autoPlan, buildCalendar, slotsOf, clock, hoursOf, tripHours, TRIP_DEFAULT_H, setHolidays, holidayName, DEFAULT_HOLIDAYS, GROUPS, groupOf, groupBy };
