"use strict";
// yearReview.js — Year in Review and Crew stats (SW v719, Koy 2026-12-03).
//
// Koy, from the claude.ai mock-up built on real data: "Add any and all that you can think of. I
// want it to be as jam-packed with information as possible", then "lets give them a way to get back
// into it after they close it" and "i also would love a view of all of the stats and everyone
// ranking in the dashboard, that i can always trakc and view ... literally every trackable
// statistic shown, including for me".
//
// Pure: no Firebase import. functions/index.js reads Simpro time, the jobs and the team, calls
// build(), and writes ONE server-only doc, yearReview/<year>. scripts/year-review-test.js runs this
// exact file. Hours and counts only: no dollar, cost or margin figure is read or written here.
//
// Sources (the mock-up's, checked by hand on 2026-12-03):
//   Simpro schedules  Type job / quote / activity (41 In Office Work, 4 Toolbox Meeting count as
//                     work; 42 Lunch, 7 PTO, 6 Holiday, 2 Sick don't). Reference "<jobNo>-<ccId>".
//   jobs/*            punch trees (after applyPunchTicks) by checkedBy / checkedAt, return trips by
//                     assignedTo + status complete, inspections, change orders, foreman / lead.
//   Simpro jobs/sites job name and the site's city (never the street).

const WORK_ACTIVITIES = new Set(["41", "4"]);
const OFFICE_ACTIVITY = "41";
// Days off (Koy, Dec 4: Daegan's showed PTO only; count Sick / Personal Leave too, holidays stay out).
// A date counts as a day off at 4 hours or more of these between them; hours are kept too.
const OFF_ACTIVITIES = { "7": "pto", "2": "sick" };
const OFF_DAY_HOURS = 4;
const MONTHS = 12;

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const r1 = (n) => Math.round(n * 10) / 10;
const clean = (v) => String(v == null ? "" : v).replace(/\s+/g, " ").trim();
const norm = (s) => clean(s).toLowerCase();

// "4/22/2026", "2026-04-22", "2026-04-22T..." -> "2026-04-22" (or "").
function ymd(s) {
  const t = clean(s);
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(t);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(t);
  if (m) return `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`;
  return "";
}
const inYear = (d, year) => !!d && d.slice(0, 4) === String(year);
function dateOf(d) { const [y, m, dd] = d.split("-").map(Number); return new Date(Date.UTC(y, m - 1, dd)); }
const dow = (d) => dateOf(d).getUTCDay(); // 0 Sun .. 6 Sat
function isoWeekKey(d) {
  const t = dateOf(d); const day = (t.getUTCDay() + 6) % 7; t.setUTCDate(t.getUTCDate() - day + 3);
  const first = new Date(Date.UTC(t.getUTCFullYear(), 0, 4));
  const wk = 1 + Math.round(((t - first) / 86400000 - 3 + ((first.getUTCDay() + 6) % 7)) / 7);
  return { key: `${t.getUTCFullYear()}-${String(wk).padStart(2, "0")}`, monday: new Date(Date.UTC(dateOf(d).getUTCFullYear(), dateOf(d).getUTCMonth(), dateOf(d).getUTCDate() - day)) };
}
const jobNoOf = (ref) => clean(String(ref || "").split("-")[0]);

// Name → team record (exact full name, else a unique first/last-name word match). Same rule as
// nameMatch.js, kept here so this file stays pure and self-contained.
function matcher(users) {
  const live = (users || []).filter(u => u && u.name);
  const cache = {};
  return (name) => {
    const n = norm(name);
    if (!n) return null;
    if (n in cache) return cache[n];
    const exact = live.filter(u => norm(u.name) === n);
    let hit = exact.length ? exact[0] : null;
    if (!hit) {
      const near = live.filter(u => { const un = norm(u.name); return un.startsWith(n + " ") || n.startsWith(un + " "); });
      hit = near.length === 1 ? near[0] : null;
    }
    return (cache[n] = hit);
  };
}

// Who gets a year: active field people and Koy, not contractors, not the office (title admin), with
// time on a job this year. Commercial too (Koy, Dec 3: "I want the commercial guys to get it either way").
function eligible(u) {
  if (!u || !u.id || u.active === false) return false;
  if (String(u.access || "") === "contractor") return false;
  if (u.id === "koy") return true;
  return ["crew", "lead", "jrforeman", "foreman"].includes(String(u.title || ""));
}

// Every punch item on a job (rough / finish / legacy QC trees, any floor key, plus trip punch).
function punchItems(job) {
  const out = [];
  [["roughPunch", "rough"], ["finishPunch", "finish"], ["qcPunch", "qc"]].forEach(([k, phase]) => {
    const ph = job && job[k];
    if (!ph || typeof ph !== "object") return;
    Object.keys(ph).forEach(fk => {
      const fl = ph[fk];
      if (!fl || typeof fl !== "object" || Array.isArray(fl)) return;
      (fl.general || []).forEach(i => i && out.push({ i, phase }));
      (fl.hotcheck || []).forEach(i => i && out.push({ i, phase }));
      (fl.rooms || []).forEach(r => (r && r.items || []).forEach(i => i && out.push({ i, phase })));
    });
  });
  (job && job.returnTrips || []).forEach(rt => (rt && rt.punch || []).forEach(i => i && out.push({ i, phase: "trip" })));
  return out;
}
const photoCount = (x) => Array.isArray(x && x.photos) ? x.photos.length : num(x && x.photos);

function inspections(job, year) {
  // One entry per attempt this year; a job with no attempt log falls back to its result + date.
  const out = [];
  ["rough", "final"].forEach(k => {
    const atts = Array.isArray(job && job[k + "InspectionAttempts"]) ? job[k + "InspectionAttempts"] : [];
    const dated = atts.map(a => ({ result: norm(a && a.result), date: ymd(a && (a.date || a.at || a.loggedAt)) })).filter(a => a.result && inYear(a.date, year));
    if (dated.length) dated.forEach(a => out.push({ kind: k, pass: /pass/.test(a.result), fail: /fail/.test(a.result), date: a.date }));
    else {
      const res = norm(job && job[k + "InspectionResult"]), d = ymd(job && job[k + "InspectionDate"]);
      if (res && inYear(d, year)) out.push({ kind: k, pass: /pass/.test(res), fail: /fail/.test(res), date: d });
    }
  });
  return out;
}

// build({ year, today, users, schedules, jobs, simJobs, cities, jobsClosed })
//   schedules: Simpro rows { Type, Reference, TotalHours, Date, Staff: { ID, Name } }
//   jobs:      job objects (punch ticks already laid over), each with simproNo
//   simJobs:   { <jobNo>: { name, city } }
//   jobsClosed: Simpro count of jobs with a completed date this year (or null)
// Everything else Command Center saves with a name and a date (Koy, Dec 3: "there are more things that
// could be tracked, like daily updates, punch list items assigned to other people"). One count per
// person per key; the labels live in src/YearReview.js (ACT_LABELS).
const ACT_KEYS = ["updates", "statusUpdates", "notes", "notesPromoted", "qAsked", "qAnswered", "qReplies",
  "punchAssigned", "punchAssignedDone", "punchVoided", "tripsRequested", "coSubmitted", "coQuotes", "coPunchDone",
  "inspLogged", "matCards", "matOrdered", "poSent", "matPickedUp", "matDelivered", "tempPeds", "homeRuns", "loadsPulled",
  "tapeOrdered", "tapeInstalled", "lutron", "tasksMade", "tasksGiven", "tasksDone", "meetingAdds", "meetingDone",
  "walks", "ideas", "announcements"];
const arr = (x) => (Array.isArray(x) ? x : []);
const valsOf = (o) => (o && typeof o === "object" && !Array.isArray(o) ? Object.values(o) : []);

function build({ year, today, users, schedules, jobs, simJobs, jobsClosed, needs, meetingItems, walks, suggestions, broadcasts, qThreads }) {
  year = String(year);
  const toDay = String(today || "");
  const team = (users || []).filter(u => u && u.name && u.active !== false);
  const people = team.filter(eligible);
  const byId = Object.fromEntries(people.map(u => [u.id, u]));
  const match = matcher(team);
  const peopleMatch = matcher(people);
  const usersById = Object.fromEntries(team.map(u => [u.id, u]));
  const crewOf = (u) => {
    if (!u) return "";
    if (u.title === "foreman") return u.name;
    const f = u.foremanId && usersById[u.foremanId];
    return f && f.title === "foreman" ? f.name : "";
  };
  const sj = simJobs || {};
  const jobName = (n) => clean((sj[n] && sj[n].name) || "");
  const cityOf = (n) => { const c = clean((sj[n] && sj[n].city) || ""); return c ? c.replace(/\b\w/g, x => x.toUpperCase()).replace(/\B\w+/g, w => w.toLowerCase()) : ""; };

  // ── Simpro time ──
  const P = {};
  for (const u of people) P[u.id] = { off: { pto: {}, sick: {} }, day: {}, jobH: {}, jobDays: {}, month: Array(MONTHS).fill(0), office: 0, quote: 0, toolbox: 0, jobHours: 0, entries: [] };
  const teamMonth = Array(MONTHS).fill(0), teamDow = Array(7).fill(0), teamJob = {}, teamJobPeople = {}, crewDay = {}, teamCity = {};
  let teamHours = 0;
  for (const s of schedules || []) {
    const d = ymd(s && s.Date);
    if (!inYear(d, year) || (toDay && d > toDay)) continue;
    const u = peopleMatch(s && s.Staff && s.Staff.Name);
    if (!u || !P[u.id]) continue;
    const p = P[u.id], h = num(s.TotalHours), t = String(s.Type || ""), ref = String(s.Reference || "");
    if (!(h > 0)) continue;
    if (t === "activity" && OFF_ACTIVITIES[ref]) { const o = p.off[OFF_ACTIVITIES[ref]]; o[d] = (o[d] || 0) + h; continue; }
    const isWork = t === "job" || t === "quote" || (t === "activity" && WORK_ACTIVITIES.has(ref));
    if (!isWork) continue;
    p.day[d] = (p.day[d] || 0) + h;
    p.month[+d.slice(5, 7) - 1] += h;
    if (t === "activity" && ref === OFFICE_ACTIVITY) p.office += h;
    if (t === "activity" && ref === "4") p.toolbox += h;
    if (t === "quote") p.quote += h;
    if (t === "job") {
      const n = jobNoOf(ref);
      if (!n) continue;
      p.jobHours += h; p.jobH[n] = (p.jobH[n] || 0) + h;
      (p.jobDays[n] = p.jobDays[n] || new Set()).add(d);
      p.entries.push({ n, d });
      teamHours += h; teamMonth[+d.slice(5, 7) - 1] += h; teamDow[dow(d)] += h;
      teamJob[n] = (teamJob[n] || 0) + h;
      (teamJobPeople[n] = teamJobPeople[n] || new Set()).add(u.id);
      (crewDay[`${n}|${d}`] = crewDay[`${n}|${d}`] || new Set()).add(u.id);
      const c = cityOf(n); if (c) teamCity[c] = (teamCity[c] || 0) + h;
    }
  }
  const jobDaySet = {};
  for (const id in P) jobDaySet[id] = new Set(P[id].entries.map(e => `${e.n}|${e.d}`));

  // ── Command Center: punch, return trips, inspections, change orders, jobs run ──
  const C = {};
  for (const u of people) C[u.id] = { punch: 0, ph: { rough: 0, finish: 0, qc: 0, trip: 0 }, act: {}, pJob: {}, pMonth: Array(MONTHS).fill(0), pPhotos: 0, added: 0, trips: 0, tripJobs: new Set(), tripPhotos: 0, tripsSigned: 0, ran: new Set(), roughPass: 0, finalPass: 0, inspFail: 0, cosMade: 0, cosOnRun: 0, qOnRun: 0 };
  const teamPunchMonth = Array(MONTHS).fill(0), teamPunchJob = {};
  let teamPunch = 0, teamPunchPhotos = 0, teamTrips = 0, teamCOs = 0;
  const crewInsp = {};
  const jobLabel = {};
  const teamAct = {};
  const act = (key, name, date) => {
    if (!name) return;
    const d = ymd(date);
    if (!inYear(d, year)) return;
    teamAct[key] = (teamAct[key] || 0) + 1;
    const u = match(name);
    if (u && C[u.id]) C[u.id].act[key] = (C[u.id].act[key] || 0) + 1;
  };
  for (const job of jobs || []) {
    if (!job) continue;
    const n = clean(job.simproNo);
    if (n && job.name && !jobLabel[n]) jobLabel[n] = clean(job.name);
    // Daily updates, status updates, notes, questions
    for (const k of ["roughUpdates", "finishUpdates"]) for (const x of arr(job[k])) x && act("updates", x.addedBy, x.createdAt || x.date);
    const hist = arr(job.statusUpdateHistory);
    if (hist.length) for (const x of hist) x && act("statusUpdates", x.by, x.at);
    else act("statusUpdates", job.statusUpdateBy, job.statusUpdateAt);
    for (const nt of arr(job.jobNotes)) {
      if (!nt) continue;
      act("notes", nt.createdBy, nt.createdAt);
      for (const l of arr(nt.lines)) { const pr = l && (l.promoted || l); if (pr) act("notesPromoted", pr.promotedBy, pr.promotedAt); }
    }
    for (const k of ["roughQuestions", "finishQuestions"]) for (const list of valsOf(job[k])) for (const q of arr(list)) {
      if (!q) continue;
      act("qAsked", q.addedBy || q.crewName, q.addedAt);
      if (!["link", "gc"].includes(String(q.answeredVia || ""))) act("qAnswered", q.answeredBy, q.answeredAt);
    }
    // Change orders, return trips, inspections, materials, temp ped, home runs, lighting
    for (const co of arr(job.changeOrders)) {
      if (!co) continue;
      act("coSubmitted", co.submittedBy, co.submittedAt); act("coQuotes", co.quoteAddedBy, co.quoteAddedAt); act("coPunchDone", co.punchDoneBy, co.punchDoneAt);
    }
    for (const rt of arr(job.returnTrips)) rt && act("tripsRequested", rt.requestedBy, rt.createdAt);
    for (const k of ["roughInspectionAttempts", "finalInspectionAttempts"]) for (const a of arr(job[k])) a && act("inspLogged", a.by, a.date);
    for (const k of ["roughMaterials", "finishMaterials"]) for (const m of arr(job[k])) {
      if (!m) continue;
      act("matCards", m.createdBy, m.createdAt); act("matOrdered", m.orderedBy, m.orderedAt); act("poSent", m.poSentBy, m.poSentAt);
      act("matPickedUp", m.pickedUpBy, m.pickedUpAt); act("matDelivered", m.deliveredToShopBy, m.deliveredToShopAt);
    }
    act("tempPeds", job.tempPedReturnedBy, job.tempPedReturnedAt);
    for (const [k, list] of Object.entries(job.homeRuns && typeof job.homeRuns === "object" ? job.homeRuns : {})) {
      if (k === "extraFloors") continue;
      for (const h of arr(list)) if (h && norm(h.status) === "pulled") act("homeRuns", h.statusBy, h.statusAt);
    }
    const pl = job.panelizedLighting || {};
    for (const l of arr(pl.loads).concat(...valsOf(pl.cp4Loads).map(arr))) l && act("loadsPulled", l.pulledBy, l.pulledAt);
    for (const r of arr(pl.lutronRooms)) for (const it of arr(r && r.items)) it && act("lutron", it.addedBy, it.addedAt);
    for (const t of arr(job.tapeLights)) { if (!t) continue; act("tapeOrdered", t.driverOrderedBy, t.driverOrderedAt); act("tapeInstalled", t.driverInstalledBy, t.driverInstalledAt); }
    for (const { i, phase } of punchItems(job)) {
      if (i.assignedTo) { act("punchAssigned", i.assignedTo, i.checkedAt || i.addedAt); if (i.done) act("punchAssignedDone", i.assignedTo, i.checkedAt); }
      act("punchVoided", i.voidedBy, i.voidedAt);
      const added = ymd(i.addedAt);
      if (inYear(added, year)) { const a = match(i.addedBy); if (a && C[a.id]) C[a.id].added += 1; }
      if (!i.done) continue;
      const d = ymd(i.checkedAt);
      if (!inYear(d, year)) continue;
      teamPunch += 1; teamPunchMonth[+d.slice(5, 7) - 1] += 1; teamPunchPhotos += photoCount(i);
      if (n) teamPunchJob[n] = (teamPunchJob[n] || 0) + 1;
      const u = match(i.checkedBy);
      if (!u || !C[u.id]) continue;
      const c = C[u.id];
      c.punch += 1; c.ph[phase] = (c.ph[phase] || 0) + 1; c.pMonth[+d.slice(5, 7) - 1] += 1; c.pPhotos += photoCount(i);
      if (n) c.pJob[n] = (c.pJob[n] || 0) + 1;
    }
    for (const rt of job.returnTrips || []) {
      if (!rt || String(rt.status || "") !== "complete") continue;
      const d = ymd(rt.signedOffDate) || ymd(rt.statusDate);
      if (!inYear(d, year)) continue;
      teamTrips += 1;
      const u = match(rt.assignedTo);
      if (u && C[u.id]) { const c = C[u.id]; c.trips += 1; if (n) c.tripJobs.add(n); c.tripPhotos += photoCount(rt); }
      const s = match(rt.signedOffBy);
      if (s && C[s.id]) C[s.id].tripsSigned += 1;
    }
    const cos = (job.changeOrders || []).filter(co => co && inYear(ymd(co.createdAt || co.date), year));
    teamCOs += cos.length;
    for (const co of cos) { const u = match(co.createdBy); if (u && C[u.id]) C[u.id].cosMade += 1; }
    const insp = inspections(job, year);
    const runners = [match(job.foreman), match(job.lead)].filter(u => u && C[u.id]);
    const worked = n && teamJobPeople[n];
    const qAns = ["roughQuestions", "finishQuestions"].reduce((a, k) => {
      const q = job[k]; if (!q || typeof q !== "object") return a;
      return a + Object.values(q).reduce((b, arr) => b + (Array.isArray(arr) ? arr.filter(x => x && (x.answer || x.answered)).length : 0), 0);
    }, 0);
    const uniq = Array.from(new Set(runners.map(u => u.id)));
    if (worked || insp.length) for (const id of uniq) {
      const c = C[id]; c.ran.add(n || job.id);
      for (const x of insp) { if (x.pass && x.kind === "rough") c.roughPass += 1; if (x.pass && x.kind === "final") c.finalPass += 1; if (x.fail) c.inspFail += 1; }
      c.cosOnRun += cos.length; c.qOnRun += qAns;
    }
    const fr = match(job.foreman); const crew = fr ? crewOf(fr) || (fr.title === "foreman" ? fr.name : "") : "";
    if (crew && insp.length) {
      const ci = crewInsp[crew] = crewInsp[crew] || { roughPass: 0, finalPass: 0, fail: 0 };
      for (const x of insp) { if (x.pass && x.kind === "rough") ci.roughPass += 1; if (x.pass && x.kind === "final") ci.finalPass += 1; if (x.fail) ci.fail += 1; }
    }
  }
  // Tasks, meetings, redline walks, ideas, announcements, question replies (their own collections)
  for (const t of needs || []) {
    if (!t) continue;
    act("tasksMade", t.createdBy, t.createdAt);
    if (t.assignedBy && norm(t.assignedBy) !== norm(t.assignedTo)) act("tasksGiven", t.assignedBy, t.assignedAt || t.createdAt);
    act("tasksDone", t.doneBy, t.doneAt);
  }
  for (const m of meetingItems || []) { if (!m) continue; act("meetingAdds", m.by, m.at); act("meetingDone", m.doneBy, m.doneAt); }
  for (const w of walks || []) w && act("walks", w.walkedBy, w.walkDate || w.createdAt);
  for (const x of suggestions || []) x && act("ideas", x.submittedBy, x.submittedAt);
  for (const b of broadcasts || []) b && act("announcements", b.by, b.at);
  for (const th of qThreads || []) for (const list of valsOf(th && th.questionThreads)) for (const r of arr(list)) r && act("qReplies", r.by, r.at);
  const nameOf = (n) => jobName(n) || jobLabel[n] || "";

  // ── Per person ──
  const out = {};
  for (const u of people) {
    const p = P[u.id], c = C[u.id];
    const days = Object.keys(p.day).sort();
    if (!p.jobHours && !c.punch && !c.trips) continue;
    const offDays = (m) => Object.values(m).filter(h => h >= OFF_DAY_HOURS).length;
    const offH = (m) => Object.values(m).reduce((a, h) => a + h, 0);
    const offAll = {}; for (const k of ["pto", "sick"]) for (const [d, h] of Object.entries(p.off[k])) offAll[d] = (offAll[d] || 0) + h;
    const hours = days.reduce((a, d) => a + p.day[d], 0);
    const weeks = {}; days.forEach(d => { const w = isoWeekKey(d); weeks[w.key] = weeks[w.key] || { h: 0, monday: w.monday }; weeks[w.key].h += p.day[d]; });
    const wk = Object.values(weeks).sort((a, b) => a.monday - b.monday);
    let streak = 0, cur = 0, prev = null;
    for (const w of wk) { cur = prev && (w.monday - prev) === 7 * 86400000 ? cur + 1 : 1; streak = Math.max(streak, cur); prev = w.monday; }
    const big = days.reduce((b, d) => (p.day[d] > b.h ? { date: d, h: p.day[d] } : b), { date: "", h: 0 });
    const topJobs = Object.entries(p.jobH).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([n, h]) => ({ n, name: nameOf(n), h: Math.round(h), d: p.jobDays[n].size }));
    const longest = Object.entries(p.jobDays).sort((a, b) => b[1].size - a[1].size)[0];
    const firstEntry = p.entries.slice().sort((a, b) => a.d.localeCompare(b.d))[0];
    const mates = [];
    for (const o of people) {
      if (o.id === u.id || !jobDaySet[o.id]) continue;
      let shared = new Set();
      for (const k of jobDaySet[u.id]) if (jobDaySet[o.id].has(k)) shared.add(k.split("|")[1]);
      if (shared.size) mates.push({ id: o.id, name: o.name, d: shared.size });
    }
    mates.sort((a, b) => b.d - a.d);
    const cities = {}; Object.entries(p.jobH).forEach(([n, h]) => { const ct = cityOf(n); if (ct) cities[ct] = (cities[ct] || 0) + h; });
    const cityList = Object.entries(cities).sort((a, b) => b[1] - a[1]);
    const pTop = Object.entries(c.pJob).sort((a, b) => b[1] - a[1])[0];
    let solo = 0; for (const e of p.entries) { const k = `${e.n}|${e.d}`; if (crewDay[k] && crewDay[k].size === 1) solo += 1; }
    out[u.id] = {
      id: u.id, name: u.name, first: clean(u.name).split(" ")[0], title: u.title || (u.id === "koy" ? "head" : ""), crew: crewOf(u),
      daysOff: { total: offDays(offAll), pto: offDays(p.off.pto), sick: offDays(p.off.sick), ptoH: r1(offH(p.off.pto)), sickH: r1(offH(p.off.sick)) },
      hours: Math.round(hours), jobHours: Math.round(p.jobHours), office: Math.round(p.office), quote: Math.round(p.quote), toolbox: r1(p.toolbox),
      days: days.length, jobs: Object.keys(p.jobH).length, firstDate: days[0] || "", lastDate: days[days.length - 1] || "",
      month: p.month.map(x => Math.round(x)), avgDay: days.length ? r1(hours / days.length) : 0,
      bigDay: { date: big.date, h: r1(big.h) }, weeksWorked: wk.length, weekStreak: streak,
      otWeeks: wk.filter(w => w.h > 40.01).length, otHours: Math.round(wk.reduce((a, w) => a + Math.max(0, w.h - 40), 0)),
      tenPlusDays: days.filter(d => p.day[d] >= 10).length,
      friSat: days.filter(d => dow(d) === 5 || dow(d) === 6).length,
      friSatHours: Math.round(days.filter(d => dow(d) === 5 || dow(d) === 6).reduce((a, d) => a + p.day[d], 0)),   // v780 (Koy, Dec 10: Friday hours next to the Friday days)
      top: topJobs, longestJob: longest ? { n: longest[0], name: nameOf(longest[0]), days: longest[1].size } : null,
      firstJob: firstEntry ? { n: firstEntry.n, name: nameOf(firstEntry.n), date: firstEntry.d } : null,
      mates: mates.slice(0, 5), mateCount: mates.length, soloDays: solo,
      cities: cityList.slice(0, 6).map(([ct, h]) => ({ c: ct, h: Math.round(h) })), cityCount: cityList.length,
      punch: c.punch, punchPh: c.ph, punchMonth: c.pMonth, punchPhotos: c.pPhotos, punchAdded: c.added,
      punchTop: pTop ? { n: pTop[0], name: nameOf(pTop[0]), c: pTop[1] } : null,
      trips: c.trips, tripJobs: c.tripJobs.size, tripPhotos: c.tripPhotos, tripsSigned: c.tripsSigned,
      ran: { jobs: c.ran.size, roughPass: c.roughPass, finalPass: c.finalPass, fails: c.inspFail, cos: c.cosOnRun, q: c.qOnRun },
      cosMade: c.cosMade,
      act: ACT_KEYS.reduce((o, k) => (c.act[k] ? Object.assign(o, { [k]: c.act[k] }) : o), {}),
      acts: ACT_KEYS.reduce((a, k) => a + (c.act[k] || 0), 0),
    };
  }

  // ── Team ──
  const ids = Object.keys(out);
  const crewJobH = {};
  for (const id of ids) { const cr = out[id].crew; if (!cr) continue; const m = crewJobH[cr] = crewJobH[cr] || {}; for (const [n, h] of Object.entries(P[id].jobH)) m[n] = (m[n] || 0) + h; }
  const crewBig = Object.entries(crewJobH).map(([cr, m]) => { const t = Object.entries(m).sort((a, b) => b[1] - a[1])[0]; return t ? { crew: cr, n: t[0], name: nameOf(t[0]), h: Math.round(t[1]) } : null; }).filter(Boolean)
    .sort((a, b) => b.h - a.h);
  const big = Object.entries(crewDay).sort((a, b) => b[1].size - a[1].size)[0];
  const top = (obj, k) => Object.entries(obj).sort((a, b) => b[1] - a[1]).slice(0, k);
  return {
    year, builtFor: toDay, people: out,
    team: {
      people: ids.length, hours: Math.round(teamHours), month: teamMonth.map(x => Math.round(x)),
      weekday: [1, 2, 3, 4, 5, 6].map(i => Math.round(teamDow[i])),
      jobsWorked: Object.keys(teamJob).length, jobsClosed: jobsClosed == null ? null : jobsClosed,
      topJobs: top(teamJob, 5).map(([n, h]) => ({ n, name: nameOf(n), h: Math.round(h), ppl: teamJobPeople[n].size })),
      mostPeople: Object.entries(teamJobPeople).sort((a, b) => b[1].size - a[1].size).slice(0, 3).map(([n, s]) => ({ n, name: nameOf(n), ppl: s.size })),
      bigCrewDay: big ? { n: big[0].split("|")[0], name: nameOf(big[0].split("|")[0]), date: big[0].split("|")[1], ppl: big[1].size } : null,
      cities: Object.keys(teamCity).length, topCities: top(teamCity, 8).map(([ct, h]) => ({ c: ct, h: Math.round(h) })),
      punch: teamPunch, punchMonth: teamPunchMonth, punchPhotos: teamPunchPhotos,
      punchJobs: top(teamPunchJob, 3).map(([n, k]) => ({ n, name: nameOf(n), c: k })),
      trips: teamTrips, cos: teamCOs, crewInsp, crewBig, act: teamAct,
    },
  };
}

// What one person may see: their own year in full, and the team page (names appear only in the
// top-three lists, which the whole crew already sees on the team cards).
const RANK_KEYS = ["jobHours", "hours", "days", "jobs", "punch", "trips", "cityCount", "weekStreak", "friSat", "mateCount", "otHours", "punchAdded",
  "acts", "updates", "punchAssignedDone", "qAnswered", "matPickedUp", "homeRuns", "loadsPulled", "notes", "tasksDone"];
const statOf = (p, k) => num(p && (k in p ? p[k] : p.act && p.act[k]));
function ranksOf(doc, id) {
  const all = Object.values((doc && doc.people) || {});
  const me = doc && doc.people && doc.people[id];
  if (!me) return {};
  const r = {};
  for (const k of RANK_KEYS) r[k] = 1 + all.filter(p => statOf(p, k) > statOf(me, k)).length;
  return r;
}
function leaders(doc) {
  const all = Object.values((doc && doc.people) || {});
  const r = {};
  for (const k of RANK_KEYS) r[k] = all.slice().sort((a, b) => statOf(b, k) - statOf(a, k)).slice(0, 3).filter(p => statOf(p, k) > 0).map(p => ({ name: p.name, v: statOf(p, k) }));
  return r;
}
function forMember(doc, id) {
  if (!doc) return { ok: true, ready: false };
  const me = (doc.people || {})[id] || null;
  return { ok: true, ready: true, year: doc.year, builtAt: doc.builtAt || "", count: Object.keys(doc.people || {}).length, me, ranks: me ? ranksOf(doc, id) : {}, team: doc.team, leaders: leaders(doc) };
}
function forAdmin(doc) {
  if (!doc) return { ok: true, ready: false };
  const people = Object.values(doc.people || {}).map(p => ({ ...p, ranks: ranksOf(doc, p.id) }));
  return { ok: true, ready: true, year: doc.year, builtAt: doc.builtAt || "", people, team: doc.team, leaders: leaders(doc) };
}

// The year a viewer means: January and February still look back at last year.
function reviewYear(today) {
  const m = /^(\d{4})-(\d{2})/.exec(String(today || ""));
  if (!m) return String(new Date().getUTCFullYear());
  return +m[2] <= 2 ? String(+m[1] - 1) : m[1];
}

module.exports = { build, forMember, forAdmin, ranksOf, leaders, reviewYear, ymd, eligible, punchItems, inspections, RANK_KEYS, ACT_KEYS };
