// clockTest.js — clock in / out, TEST ONLY (SW v747, Koy 2026-12-08).
//
// Koy: "need to basically mock the way guys clock into simpro" (Josh wants the schedule and clock-in
// in one app); after the mock-up (claude.ai/artifact/CwhQoa5vFxyCCiGQQZaTxD) his answers: "clock on
// and then start job", "pause for lunch, tap to go back to work", "no travel time", "justin
// approves i beleive", and "the clock in and out should be tested by a couple of people before
// it's available ... Let's use Keegan as a test dummy."
//
// Testers only (clockTestConfig/main.testers, default Keegan). Entries live in the app ONLY:
// clockTestDays/<uid>__<YYYY-MM-DD> and clockTestWeeks/<uid>__<monday>, server-only (rules). Nothing
// here writes to Simpro; Simpro still runs payroll, so testers keep clocking in there too.
//
// Pure logic, no Firestore, so scripts/clock-test-test.js can run it in node. functions/index.js
// (clockMine, clockAdmin) does the reads and writes.
"use strict";

const TZ = "America/Denver";
const DEFAULT_TESTERS = ["u_1773780761778"];          // Keegan Wilkinson (Koy: "use Keegan as a test dummy")
const ACTIVITIES = ["Shop", "Store run", "Training", "Meeting"];   // Simpro calls these activities
const GAP_MIN = 5;                                     // gaps shorter than this are not asked about

const pad = (n) => String(n).padStart(2, "0");
const isDay = (d) => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d);
// The Denver calendar day of a moment.
const denverDay = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d || new Date());
// Day arithmetic on YYYY-MM-DD at noon UTC (no daylight-saving edge).
const addDays = (day, n) => { const [y, m, d] = day.split("-").map(Number); const t = new Date(Date.UTC(y, m - 1, d, 12) + n * 86400000); return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`; };
const mondayOf = (day) => { const [y, m, d] = day.split("-").map(Number); const wd = new Date(Date.UTC(y, m - 1, d, 12)).getUTCDay(); return addDays(day, -((wd + 6) % 7)); };
const weekDays = (monday) => [0, 1, 2, 3, 4, 5, 6].map(i => addDays(monday, i));
const ms = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? t : NaN; };
const mins = (a, b) => Math.max(0, Math.round((b - a) / 60000));
const clean = (s, max) => String(s == null ? "" : s).replace(/\s+/g, " ").trim().slice(0, max || 120);
const cleanNote = (s) => String(s == null ? "" : s).replace(/\r/g, "").trim().slice(0, 500);

const docId = (uid, day) => `${uid}__${day}`;
const weekId = (uid, monday) => `${uid}__${monday}`;
const okUid = (uid) => /^[A-Za-z0-9_-]{1,80}$/.test(String(uid || ""));
const testersOf = (cfg) => (cfg && Array.isArray(cfg.testers) ? cfg.testers.filter(okUid) : DEFAULT_TESTERS.slice());
const isTester = (cfg, uid) => testersOf(cfg).includes(String(uid || ""));

const blankDay = (uid, name, day) => ({ uid, name: clean(name, 80), day, clockOn: "", clockOff: "", blocks: [], log: [] });
const running = (doc) => (doc.blocks || []).find(b => b && !b.end) || null;
const pausedNow = (b) => !!(b && (b.pauses || []).some(p => p && !p.end));

// One block's worked minutes up to `nowMs`: start to end (or now), less every pause.
function blockMinutes(b, nowMs) {
  const a = ms(b.start), z = b.end ? ms(b.end) : nowMs;
  if (!Number.isFinite(a) || !Number.isFinite(z) || z <= a) return 0;
  let p = 0;
  (b.pauses || []).forEach(x => { const s = ms(x.start), e = x.end ? ms(x.end) : z; if (Number.isFinite(s) && Number.isFinite(e) && e > s) p += mins(Math.max(s, a), Math.min(e, z)); });
  return Math.max(0, mins(a, z) - p);
}

// Stretches between clock on and clock off (or now) that no block covers, GAP_MIN minutes or more.
function gapsOf(doc, endMs) {
  const on = ms(doc.clockOn); if (!Number.isFinite(on)) return [];
  const end = Number.isFinite(endMs) ? endMs : (doc.clockOff ? ms(doc.clockOff) : NaN);
  if (!Number.isFinite(end) || end <= on) return [];
  const spans = (doc.blocks || []).map(b => [ms(b.start), b.end ? ms(b.end) : end]).filter(([a, z]) => Number.isFinite(a) && Number.isFinite(z) && z > a).sort((x, y) => x[0] - y[0]);
  const out = []; let at = on;
  spans.forEach(([a, z]) => { if (a > at && mins(at, a) >= GAP_MIN) out.push({ start: new Date(at).toISOString(), end: new Date(a).toISOString(), minutes: mins(at, a) }); at = Math.max(at, z); });
  if (end > at && mins(at, end) >= GAP_MIN) out.push({ start: new Date(at).toISOString(), end: new Date(end).toISOString(), minutes: mins(at, end) });
  return out;
}

// What the phone shows for a day.
function summary(doc, nowIso) {
  const now = ms(nowIso);
  const d = doc || {};
  const blocks = (d.blocks || []).map(b => ({ ...b, minutes: blockMinutes(b, now), running: !b.end, paused: !b.end && pausedNow(b),
    lunchMinutes: (b.pauses || []).reduce((t, p) => t + (p.end ? mins(ms(p.start), ms(p.end)) : (b.end ? 0 : mins(ms(p.start), now))), 0) }));
  const worked = blocks.reduce((t, b) => t + b.minutes, 0);
  const on = ms(d.clockOn), off = d.clockOff ? ms(d.clockOff) : now;
  const lunch = blocks.reduce((t, b) => t + b.lunchMinutes, 0);
  const clocked = Number.isFinite(on) ? Math.max(0, mins(on, off) - lunch) : 0;
  const r = running(d);
  const state = !d.clockOn ? "off" : d.clockOff ? "done" : r ? (pausedNow(r) ? "paused" : "working") : "on";
  return { day: d.day || "", clockOn: d.clockOn || "", clockOff: d.clockOff || "", state, blocks, log: (d.log || []).filter(x => x && x.by).slice(-20), officeEdited: d.officeEdited || null, workedMinutes: worked, clockedMinutes: clocked, lunchMinutes: lunch,
    gaps: d.clockOn ? gapsOf(d, d.clockOff ? ms(d.clockOff) : now) : [], looks: Array.isArray(d.looks) ? d.looks.slice(-50) : [] };
}

// ── v812 (Koy 2026-12-13): 1.5x on the job it lands on ─────────────────────
// Koy: "Does it auto start counting 1.5x on hours on the jobs they are on" → "Build v812". Hours count up in time
// order from Monday; every worked minute after hour 40 is 1.5x, on whatever job or activity it falls on. The block
// running at hour 40 is split at that moment (crossAt). Same 40-hour rule as Simpro booking ("any hours over 40 in a
// person's week must be marked at the 1.5x overtime rate").
const WEEK_LIMIT = 40 * 60;
// A block's worked stretches (start→end or now, pauses taken out), in ms.
function workedSpans(b, nowMs) {
  const a = ms(b.start), z = b.end ? ms(b.end) : nowMs;
  if (!Number.isFinite(a) || !Number.isFinite(z) || z <= a) return [];
  let spans = [[a, z]];
  (b.pauses || []).forEach(p => {
    const s0 = ms(p.start), e0 = p.end ? ms(p.end) : z;
    if (!Number.isFinite(s0) || !Number.isFinite(e0) || e0 <= s0) return;
    spans = spans.flatMap(([x, y]) => (e0 <= x || s0 >= y) ? [[x, y]] : [].concat(s0 > x ? [[x, s0]] : [], e0 < y ? [[e0, y]] : []));
  });
  return spans;
}
// Where `regMin` worked minutes run out inside a block → ISO, or "".
function crossTime(b, regMin, nowMs) {
  let left = regMin * 60000;
  for (const [x, y] of workedSpans(b, nowMs)) { if (y - x >= left) return new Date(x + left).toISOString(); left -= (y - x); }
  return "";
}
// docsByDay: { "YYYY-MM-DD": day doc }. → { split: { blockId: { reg, ot, crossAt } }, byJob: [...], crossAt, regularMinutes, overtimeMinutes }
function overtimeOf(monday, docsByDay, nowIso) {
  const now = ms(nowIso);
  const all = [];
  weekDays(monday).forEach(day => ((docsByDay[day] || {}).blocks || []).forEach(b => { if (b && Number.isFinite(ms(b.start))) all.push({ day, b }); }));
  all.sort((x, y) => ms(x.b.start) - ms(y.b.start));
  let run = 0, crossAt = "", crossDay = "";
  const split = {}, groups = new Map();
  all.forEach(({ day, b }) => {
    const w = blockMinutes(b, now);
    const reg = Math.max(0, Math.min(w, WEEK_LIMIT - run)), ot = w - reg;
    const at = reg > 0 && ot > 0 ? crossTime(b, reg, now) : "";
    if (at) { crossAt = at; crossDay = day; }
    else if (!crossAt && reg === 0 && ot > 0) { crossAt = b.start; crossDay = day; }
    split[b.id] = { reg, ot, crossAt: at };
    run += w;
    const key = b.kind === "activity" ? `a:${b.activity}` : `j:${b.jobNo}:${b.ccName}`;
    const g = groups.get(key) || { kind: b.kind, jobNo: b.jobNo || "", jobName: b.jobName || "", ccName: b.kind === "activity" ? "" : (b.ccName || ""), activity: b.activity || "", reg: 0, ot: 0 };
    g.reg += reg; g.ot += ot; groups.set(key, g);
  });
  const ot = Math.max(0, run - WEEK_LIMIT);
  return { split, byJob: [...groups.values()], crossAt, crossDay, regularMinutes: run - ot, overtimeMinutes: ot };
}

// ── v812: the office week grid's flags for one person's day ───────────────
const LATE_AFTER = "07:15";
const denverHHMM = (iso) => { const t = ms(iso); return Number.isFinite(t) ? new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(t)) : ""; };
function dayFlags(sum, { booked, today, nowIso }) {
  const out = [];
  const day = sum.day;
  const nowHM = denverHHMM(nowIso);
  if (booked > 0 && !sum.clockOn && (day < today || (day === today && nowHM >= LATE_AFTER))) out.push({ k: "missed", t: "Booked, no clock in" });
  if (sum.clockOn && !sum.clockOff && day < today) out.push({ k: "open", t: "Never clocked off" });
  const inAt = denverHHMM(sum.clockOn);
  if (inAt && inAt > LATE_AFTER && booked > 0) { const [h, m] = inAt.split(":").map(Number); out.push({ k: "late", t: `In at ${((h + 11) % 12) + 1}:${pad(m)} ${h < 12 ? "AM" : "PM"}` }); }
  const gapMin = (sum.gaps || []).reduce((t, g) => t + (g.minutes || 0), 0);
  if (sum.clockOff && gapMin) out.push({ k: "gap", t: `${gapMin}m not on a job` });
  if (sum.officeEdited) out.push({ k: "edited", t: "Office changed" });
  if ((sum.looks || []).length) out.push({ k: "look", t: `Just looking ×${sum.looks.length}` });
  return out;
}

// ── v812: the clock-in lock (6:30 AM – 6:00 PM on work days, "Off the clock, just looking") ─────
// Koy: "does it make you or have the clock in from 6:30am -6 on the app? With the small bypass" → "Build v812".
// Settings live on clockTestConfig/main.lock; off until the office turns it on; testers only.
// days: 0 Sun … 6 Sat. Default Mon–Thu, plus any day they're booked in Simpro (the coordinator's default; an office setting).
const LOCK_DEFAULT = { on: false, days: [1, 2, 3, 4], bookedDays: true, from: "06:30", to: "18:00" };
const hhmmOk = (v) => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v || ""));
function lockOf(cfg) {
  const l = (cfg && cfg.lock) || {};
  const days = Array.isArray(l.days) ? [...new Set(l.days.map(Number).filter(d => d >= 0 && d <= 6))].sort() : LOCK_DEFAULT.days.slice();
  return { on: l.on === true, days, bookedDays: l.bookedDays !== false, from: hhmmOk(l.from) ? l.from : LOCK_DEFAULT.from, to: hhmmOk(l.to) ? l.to : LOCK_DEFAULT.to };
}
// Is the lock up right now? state = today's summary state ("off" = not clocked on yet today).
function lockActive(lock, { state, bookedToday, nowIso }) {
  if (!lock || !lock.on || state !== "off") return false;
  const t = new Date(nowIso);
  const hm = denverHHMM(nowIso);
  if (!hm || hm < lock.from || hm >= lock.to) return false;
  const wd = new Date(denverDay(t) + "T12:00:00Z").getUTCDay();
  return lock.days.includes(wd) || (lock.bookedDays && !!bookedToday);
}

// The week: worked hours per day, total, and the minutes past 40 (marked 1.5x, Koy's Simpro rule).
function weekSummary(monday, docsByDay, nowIso, week) {
  const days = weekDays(monday).map(day => { const s = summary(docsByDay[day] || null, nowIso); return { day, workedMinutes: s.workedMinutes, state: s.state }; });
  const total = days.reduce((t, x) => t + x.workedMinutes, 0);
  const ot = overtimeOf(monday, docsByDay, nowIso);
  return { monday, days, totalMinutes: total, overtimeMinutes: Math.max(0, total - 40 * 60),
    regularMinutes: ot.regularMinutes, split: ot.split, byJob: ot.byJob, crossAt: ot.crossAt, crossDay: ot.crossDay,
    // v812 (Koy: "Don't want the crew to have to tap send week"): the week goes to the office on its
    // own once it ends, Sunday 11:59 PM Denver. closed = it's Monday or later in Denver.
    closed: !!nowIso && denverDay(new Date(nowIso)) >= addDays(monday, 7),
    sentAt: (week && week.sentAt) || "", approvedAt: (week && week.approvedAt) || "", approvedBy: (week && week.approvedBy) || "" };
}

// A job or activity to start a block on. { refused } when it can't.
function whatOf(a) {
  const x = a || {};
  if (x.activity) {
    const act = ACTIVITIES.find(v => v.toLowerCase() === String(x.activity).toLowerCase());
    return act ? { kind: "activity", activity: act } : { refused: "Pick Shop, Store run, Training or Meeting." };
  }
  const jobNo = clean(x.jobNo, 12);
  if (!/^\d{1,8}$/.test(jobNo)) return { refused: "Pick a job." };
  const ccName = clean(x.ccName, 120);
  if (!ccName) return { refused: "Pick a cost center." };
  return { kind: "job", jobNo, jobName: clean(x.jobName, 120), ccId: Number(x.ccId) || 0, ccSectionId: Number(x.ccSectionId) || 0, ccName };
}

// Apply one action to a day. Returns { doc } or { refused }. Never touches another day.
// actions: clockOn, start {what}, pause, resume, stop {note}, clockOff {fill: what|null, anyway}, undoClockOff, deleteBlock {id}
function apply(doc0, action, args, nowIso, newId) {
  const doc = JSON.parse(JSON.stringify(doc0));
  const a = args || {};
  const r = running(doc);
  const log = (what) => { doc.log = (doc.log || []).concat([{ at: nowIso, what }]).slice(-200); };
  switch (action) {
    case "clockOn":
      if (doc.clockOn && !doc.clockOff) return { refused: "You're already clocked on." };
      if (doc.clockOff) return { refused: "You already clocked off today. Tap Undo clock off to keep going." };
      doc.clockOn = nowIso; log("clock on"); return { doc };
    case "start": {
      if (!doc.clockOn || doc.clockOff) return { refused: "Clock on first." };
      if (r) return { refused: "Stop the job you're on first." };
      const w = whatOf(a); if (w.refused) return w;
      doc.blocks = (doc.blocks || []).concat([{ id: newId(), ...w, start: nowIso, end: "", pauses: [], note: "" }]);
      log(`start ${w.kind === "job" ? `#${w.jobNo} ${w.ccName}` : w.activity}`); return { doc };
    }
    case "pause":
      if (!r) return { refused: "Nothing is running." };
      if (pausedNow(r)) return { refused: "Already paused." };
      r.pauses = (r.pauses || []).concat([{ start: nowIso, end: "" }]); log("pause for lunch"); return { doc };
    case "resume": {
      if (!r || !pausedNow(r)) return { refused: "Nothing is paused." };
      const p = r.pauses.find(x => !x.end); p.end = nowIso; log("back to work"); return { doc };
    }
    case "stop":
      if (!r) return { refused: "Nothing is running." };
      (r.pauses || []).forEach(p => { if (!p.end) p.end = nowIso; });
      r.end = nowIso; if (a.note != null) r.note = cleanNote(a.note); log("stop"); return { doc };
    case "note": {
      const b = (doc.blocks || []).find(x => x.id === a.id);
      if (!b) return { refused: "That time block is gone." };
      b.note = cleanNote(a.note); return { doc };
    }
    case "clockOff": {
      if (!doc.clockOn || doc.clockOff) return { refused: "You're not clocked on." };
      if (r) { (r.pauses || []).forEach(p => { if (!p.end) p.end = nowIso; }); r.end = nowIso; }
      const gaps = gapsOf(doc, ms(nowIso));
      if (gaps.length && !a.anyway && !a.fill) return { refused: "gaps", gaps };
      if (gaps.length && a.fill) {
        const w = whatOf(a.fill); if (w.refused) return w;
        doc.blocks = doc.blocks.concat(gaps.map(g => ({ id: newId(), ...w, start: g.start, end: g.end, pauses: [], note: "Filled at clock off", filled: true })));
        doc.blocks.sort((x, y) => ms(x.start) - ms(y.start));
      }
      doc.clockOff = nowIso; log(gaps.length ? (a.fill ? "clock off, gaps filled" : "clock off anyway") : "clock off"); return { doc };
    }
    case "look":   // v812: "Off the clock, just looking" on the lock screen. Never clocks on; the office sees each one.
      doc.looks = (doc.looks || []).concat([nowIso]).slice(-50); log("just looking"); return { doc };
    case "undoClockOff":
      if (!doc.clockOff) return { refused: "You're not clocked off." };
      doc.clockOff = ""; log("undo clock off"); return { doc };
    case "editBlock":
      return editBlock(doc, a, nowIso, { admin: false, name: doc.name });
    case "deleteBlock": {
      const b = (doc.blocks || []).find(x => x.id === a.id);
      if (!b) return { refused: "That time block is gone." };
      doc.blocks = doc.blocks.filter(x => x.id !== a.id); log("delete a block"); return { doc };
    }
    default:
      return { refused: "Unknown action." };
  }
}

// "HH:MM" on a Denver day → ISO (handles summer time: tries both Mountain offsets, keeps the one that reads back right).
function denverIso(day, hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || "")); if (!isDay(day) || !m || +m[1] > 23 || +m[2] > 59) return "";
  for (const off of [7, 6]) {
    const [y, mo, d] = day.split("-").map(Number);
    const t = new Date(Date.UTC(y, mo - 1, d, +m[1] + off, +m[2]));
    const back = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(t);
    if (back.replace(",", "") === `${day} ${pad(+m[1])}:${m[2]}`) return t.toISOString();
  }
  return "";
}
const overlapsOther = (doc, id, a, z) => (doc.blocks || []).some(b => b.id !== id && ms(b.start) < z && (b.end ? ms(b.end) : Infinity) > a);
// Change one block's times and / or cost center. who: { admin, name }. A tester's block must stay inside his clock on and
// clock off (or now) and not overlap another block; the office can put it anywhere on the day. Pauses outside the new
// times are dropped. A running block only takes a new start.
function editBlock(doc, a, nowIso, who) {
  const b = (doc.blocks || []).find(x => x.id === a.id);
  if (!b) return { refused: "That time block is gone." };
  const day = doc.day;
  const start = a.start ? denverIso(day, a.start) : b.start;
  const end = !b.end ? "" : a.end ? denverIso(day, a.end) : b.end;
  if (!start || (b.end && !end)) return { refused: "Use a time like 7:30 AM." };
  if (!b.end && a.end) return { refused: "Stop the job first, then fix its end time." };
  const A = ms(start), Z = end ? ms(end) : ms(nowIso);
  if (!(Z > A)) return { refused: "The start has to be before the end." };
  if (!who.admin) {
    const on = ms(doc.clockOn), off = doc.clockOff ? ms(doc.clockOff) : ms(nowIso);
    if (A < on || Z > off) return { refused: "Job times have to be inside your clock on and clock off. Ask the office to change those." };
    if (overlapsOther(doc, b.id, A, Z)) return { refused: "That overlaps another job's time." };
  }
  const before = `${b.start}–${b.end || "now"} ${b.kind === "job" ? b.ccName : b.activity}`;
  b.start = start; if (b.end) b.end = end;
  b.pauses = (b.pauses || []).filter(p => ms(p.start) >= A && (!p.end || ms(p.end) <= Z));
  if (a.jobNo && b.kind === "job" && String(a.jobNo) !== String(b.jobNo)) {
    if (!/^\d{1,8}$/.test(String(a.jobNo))) return { refused: "Pick a job." };
    if (!a.ccName) return { refused: "Pick a cost center for the new job." };
    b.jobNo = clean(a.jobNo, 12); b.jobName = clean(a.jobName, 120);
  }
  if (a.ccName && b.kind === "job") { b.ccName = clean(a.ccName, 120); b.ccId = Number(a.ccId) || 0; b.ccSectionId = Number(a.ccSectionId) || 0; }
  b.edited = { by: clean(who.name, 80), at: nowIso, ...(who.admin ? { office: true } : {}) };
  doc.log = (doc.log || []).concat([{ at: nowIso, what: `edit block (was ${before})`, by: clean(who.name, 80), ...(a.why ? { note: cleanNote(a.why) } : {}) }]).slice(-200);
  return { doc };
}
// The office only: move clock on or clock off. time "" clears clock off (clocked on again).
function setClock(doc, a, nowIso, who) {
  const which = a.which === "clockOff" ? "clockOff" : a.which === "clockOn" ? "clockOn" : "";
  if (!which) return { refused: "Clock on or clock off?" };
  const at = a.time ? denverIso(doc.day, a.time) : "";
  if (a.time && !at) return { refused: "Use a time like 7:30 AM." };
  if (which === "clockOn" && !at) return { refused: "Clock on needs a time." };
  const on = which === "clockOn" ? at : doc.clockOn, off = which === "clockOff" ? at : doc.clockOff;
  if (on && off && !(ms(off) > ms(on))) return { refused: "Clock on has to be before clock off." };
  const was = doc[which] || "none";
  doc[which] = at;
  doc.log = (doc.log || []).concat([{ at: nowIso, what: `office set ${which === "clockOn" ? "clock on" : "clock off"} (was ${was})`, by: clean(who.name, 80), ...(a.why ? { note: cleanNote(a.why) } : {}) }]).slice(-200);
  doc.officeEdited = { by: clean(who.name, 80), at: nowIso };
  return { doc };
}
// The office's edits to a tester's day. actions: setClock, editBlock, deleteBlock.
function applyOffice(doc0, action, args, nowIso, who) {
  const doc = JSON.parse(JSON.stringify(doc0));
  const a = args || {};
  if (action === "setClock") return setClock(doc, a, nowIso, { ...who, admin: true });
  if (action === "editBlock") { const r = editBlock(doc, a, nowIso, { ...who, admin: true }); if (r.doc) r.doc.officeEdited = { by: clean(who.name, 80), at: nowIso }; return r; }
  if (action === "deleteBlock") {
    const b = (doc.blocks || []).find(x => x.id === a.id);
    if (!b) return { refused: "That time block is gone." };
    doc.blocks = doc.blocks.filter(x => x.id !== a.id);
    doc.log = (doc.log || []).concat([{ at: nowIso, what: `office deleted ${b.start}–${b.end || "now"}`, by: clean(who.name, 80), ...(a.why ? { note: cleanNote(a.why) } : {}) }]).slice(-200);
    doc.officeEdited = { by: clean(who.name, 80), at: nowIso };
    return { doc };
  }
  if (action === "clearDay") {   // Koy: "a way to delete time entries from people in case they're just complete accidents"
    const n = (doc.blocks || []).length;
    doc.log = (doc.log || []).concat([{ at: nowIso, what: `office deleted the day (clock on ${doc.clockOn || "none"}, clock off ${doc.clockOff || "none"}, ${n} block${n === 1 ? "" : "s"})`, by: clean(who.name, 80), ...(a.why ? { note: cleanNote(a.why) } : {}) }]).slice(-200);
    doc.clockOn = ""; doc.clockOff = ""; doc.blocks = [];
    doc.officeEdited = { by: clean(who.name, 80), at: nowIso, cleared: true };
    return { doc };
  }
  return { refused: "Unknown action." };
}

// A Simpro schedule row → what the phone lists for today (person's own rows only). rows: Simpro /schedules/ list rows.
const sameName = (a, b) => { const x = String(a || "").trim().toLowerCase(), y = String(b || "").trim().toLowerCase(); return !!x && !!y && (x === y || x.startsWith(y + " ") || y.startsWith(x + " ")); };
function bookedFor(rows, name, day) {
  const out = [];
  (rows || []).forEach(e => {
    if (!e || e.Type !== "job" || e.Date !== day || !sameName(e.Staff && e.Staff.Name, name)) return;
    const ref = String(e.Reference || "");
    const pid = e.Project && e.Project.ProjectID != null ? String(e.Project.ProjectID) : ref.split("-")[0];
    const blocks = (e.Blocks || []).filter(b => b && b.StartTime && b.EndTime);
    if (!pid || !blocks.length) return;
    blocks.forEach(b => out.push({ jobNo: pid, ccId: Number(ref.split("-")[1]) || 0, start: String(b.StartTime).slice(0, 5), end: String(b.EndTime).slice(0, 5), hours: Number(b.Hrs) || 0 }));
  });
  // one row per job + cost center, earliest start to latest end
  const by = new Map();
  out.forEach(x => { const k = `${x.jobNo}-${x.ccId}`; const c = by.get(k); if (!c) by.set(k, { ...x }); else { if (x.start < c.start) c.start = x.start; if (x.end > c.end) c.end = x.end; c.hours += x.hours; } });
  return [...by.values()].sort((a, b) => a.start.localeCompare(b.start));
}
// Booked hours per day of the week for one person.
function bookedHours(rows, name) {
  const h = {};
  (rows || []).forEach(e => {
    if (!e || !sameName(e.Staff && e.Staff.Name, name)) return;
    (e.Blocks || []).forEach(b => { if (b && Number(b.Hrs)) h[e.Date] = (h[e.Date] || 0) + Number(b.Hrs); });
  });
  return h;
}

// A job's open cost centers for the picker, from Simpro sections (each with .ccs). Fully invoiced, Permit and Service
// ones are left out (the same reasons the booking door never books them).
function openCostCenters(sections) {
  const out = [];
  (sections || []).forEach(s => (Array.isArray(s && s.ccs) ? s.ccs : []).forEach(c => {
    if (!c || !c.ID) return;
    const type = String((c.CostCenter && c.CostCenter.Name) || "");
    if (/service|permit/i.test(type) || /permit/i.test(String(c.Name || "")) || /permit/i.test(String(s.Name || ""))) return;
    if (Number(c.Claimed && c.Claimed.ToDate && c.Claimed.ToDate.Percent) >= 100) return;
    out.push({ sectionId: Number(s.ID), sectionName: String(s.Name || ""), id: Number(c.ID), name: String(c.Name || ""), type });
  }));
  return out;
}

module.exports = { TZ, DEFAULT_TESTERS, ACTIVITIES, GAP_MIN, denverDay, addDays, mondayOf, weekDays, docId, weekId, okUid, testersOf, isTester,
  blankDay, running, blockMinutes, gapsOf, summary, weekSummary, WEEK_LIMIT, workedSpans, crossTime, overtimeOf, dayFlags, denverHHMM, LOCK_DEFAULT, lockOf, lockActive, whatOf, apply, applyOffice, editBlock, setClock, denverIso, bookedFor, bookedHours, openCostCenters, isDay };
