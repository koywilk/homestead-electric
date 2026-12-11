// usageTime.js — app time tally (SW v787, Koy 2026-12-10, admins only).
//
// Counts how long a signed-in person has Command Center on screen ("open")
// and how much of that had a tap, key or scroll in the last 2 minutes
// ("touch"), split by where they were (screen, job, job tab), plus each
// sitting (shown to hidden) as a session. Sent in small batches through the
// usageSync callable (live PIN, like the clock-in test); the office reads it
// on the dashboard through usageAdmin. Nothing here reads or writes a job,
// a need or any app data; every call is wrapped so it can never throw into
// the app. Pure core (createTally / tallyStep / ...) is tested by
// scripts/usage-time-test.js.

const TICK_MS = 15000;          // how often the open clock advances
const IDLE_MS = 120000;         // a tap / key / scroll keeps "touch" running this long
const MAX_STEP_MS = 30000;      // a gap longer than this (sleep, frozen tab) counts only this much
const FLUSH_MS = 300000;        // send at most every 5 minutes (and when hidden)
const KEEP_DAYS = 3;            // unsent days kept on the device
const MAX_SESSIONS_DAY = 150;
const LS_KEY = "he_ut_pend";

function denverDay(ms) {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Denver", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
  } catch (e) { return new Date(ms).toISOString().slice(0, 10); }
}
// A place name safe as a Firestore map key.
function cleanPlace(s) {
  const v = String(s == null ? "" : s).replace(/[.\/[\]*`~#$\\]/g, " ").replace(/\s+/g, " ").trim().slice(0, 90);
  return v || "Other";
}
function createTally() {
  return { pend: {}, sess: null, last: 0 };   // pend: { ymd: { p: { place: [openMs, touchMs] }, s: { sid: [startMs, endMs, openMs, touchMs] } } }
}
const dayOf = (st, ymd) => (st.pend[ymd] || (st.pend[ymd] = { p: {}, s: {} }));
const newSid = (now) => "s" + now.toString(36) + Math.random().toString(36).slice(2, 6);

// The screen came up front (or the tracker started while it is up front).
function tallyShow(st, now) {
  if (!st.sess) st.sess = { id: newSid(now), ymd: denverDay(now), s: now, e: now, o: 0, t: 0 };
  st.last = now;
  return st;
}
// Advance the clock to `now` while the screen is up front.
function tallyStep(st, now, lastInput, place) {
  if (!st.sess || !st.last || now <= st.last) { if (st.sess) st.last = Math.max(st.last || 0, now); return st; }
  const dt = Math.min(now - st.last, MAX_STEP_MS);
  const from = now - dt;
  const touch = lastInput ? Math.max(0, Math.min(now, lastInput + IDLE_MS) - Math.max(from, lastInput)) : 0;
  const t = Math.min(dt, touch);
  const d = dayOf(st, denverDay(now));
  const k = cleanPlace(place);
  const cur = d.p[k] || (d.p[k] = [0, 0]);
  cur[0] += dt; cur[1] += t;
  const s = st.sess;
  s.o += dt; s.t += t; s.e = now;
  const sd = dayOf(st, s.ymd);
  if (sd.s[s.id] || Object.keys(sd.s).length < MAX_SESSIONS_DAY) sd.s[s.id] = [s.s, s.e, s.o, s.t];
  st.last = now;
  return st;
}
// The screen went to the back: count up to now, then close the sitting.
function tallyHide(st, now, lastInput, place) {
  tallyStep(st, now, lastInput, place);
  st.sess = null; st.last = 0;
  return st;
}
// Take what is waiting as one batch and clear it (merge it back with tallyRestore if the send fails).
function tallyTake(st) {
  const days = st.pend;
  st.pend = {};
  const out = {};
  let any = false;
  for (const ymd of Object.keys(days)) {
    const d = days[ymd];
    const p = {}, s = {};
    for (const k of Object.keys(d.p)) { const v = d.p[k]; if (v[0] > 0) { p[k] = [Math.round(v[0]), Math.round(v[1])]; any = true; } }
    for (const k of Object.keys(d.s)) { const v = d.s[k]; if (v[2] > 0) { s[k] = v.map(Math.round); any = true; } }
    if (Object.keys(p).length || Object.keys(s).length) out[ymd] = { p, s };
  }
  // The sitting still running keeps reporting its running totals in the next batch.
  if (st.sess) { const sd = dayOf(st, st.sess.ymd); sd.s[st.sess.id] = [st.sess.s, st.sess.e, st.sess.o, st.sess.t]; }
  return any ? { days: out } : null;
}
function tallyRestore(st, batch) {
  if (!batch || !batch.days) return st;
  for (const ymd of Object.keys(batch.days)) {
    const b = batch.days[ymd], d = dayOf(st, ymd);
    for (const k of Object.keys(b.p || {})) { const cur = d.p[k] || (d.p[k] = [0, 0]); cur[0] += b.p[k][0]; cur[1] += b.p[k][1]; }
    for (const k of Object.keys(b.s || {})) { const old = d.s[k]; if (!old || old[2] < b.s[k][2]) d.s[k] = b.s[k]; }
  }
  return tallyTrim(st);
}
// Drop the oldest unsent days past KEEP_DAYS (a device that never reaches the server).
function tallyTrim(st) {
  const ymds = Object.keys(st.pend).sort();
  while (ymds.length > KEEP_DAYS) delete st.pend[ymds.shift()];
  return st;
}

// ── The browser side ────────────────────────────────────────────────────────
// One tally per page. send(batch) is called with the person signed in AT THE
// TIME of the call (the caller reads it), so a shared iPad that switches people
// first sends what the last person ran up (usageSwitch) and then starts fresh.
let _place = { view: "", job: "", tab: "" };
let _started = false, _active = false, _flush = null, _show = null, _hide = null;
function setUsagePlace(patch) { try { _place = { ..._place, ...(patch || {}) }; } catch (e) { /* never throws */ } }
function placeName(p) {
  const view = p.view || "Home";
  if (p.job) return cleanPlace(`${p.job}${p.tab ? " › " + p.tab : ""}`);
  return cleanPlace(view);
}
// Signed in (true) or out (false). Called by the caller before it changes who send() uses.
function usageSwitch(on) {
  try {
    if (!_started) return;
    if (_active && _hide) _hide();
    if (_flush) _flush();
    _active = !!on;
    if (_active && _show) _show();
  } catch (e) { /* never throws */ }
}

function startUsageTally(send) {
  if (_started || typeof window === "undefined" || typeof document === "undefined") return;
  _started = true;
  try {
    const st = createTally();
    try { const saved = JSON.parse(localStorage.getItem(LS_KEY) || "null"); if (saved && saved.days) tallyRestore(st, saved); } catch (e) { /* bad copy, start clean */ }
    let lastInput = Date.now(), lastFlush = Date.now(), sending = false;
    const visible = () => document.visibilityState !== "hidden";
    const save = () => { try { localStorage.setItem(LS_KEY, JSON.stringify({ days: st.pend })); } catch (e) { /* storage full: the memory copy still sends */ } };
    _flush = () => {
      if (sending) return;
      const batch = tallyTake(st);
      save();
      if (!batch) return;
      sending = true; lastFlush = Date.now();
      let p;
      try { p = Promise.resolve(send(batch)); } catch (e) { p = Promise.reject(e); }
      p.then(() => { sending = false; save(); }, () => { sending = false; tallyRestore(st, batch); save(); });
    };
    _show = () => { if (visible()) tallyShow(st, Date.now()); };
    _hide = () => { tallyHide(st, Date.now(), lastInput, placeName(_place)); save(); };
    const mark = () => { lastInput = Date.now(); };
    ["pointerdown", "keydown", "wheel", "touchstart", "scroll"].forEach(ev => window.addEventListener(ev, mark, { passive: true, capture: true }));
    _active = true;
    _show();
    setInterval(() => {
      try {
        if (!_active || !visible()) return;
        tallyStep(st, Date.now(), lastInput, placeName(_place));
        save();
        if (Date.now() - lastFlush >= FLUSH_MS) _flush();
      } catch (e) { /* never throws */ }
    }, TICK_MS);
    document.addEventListener("visibilitychange", () => {
      try {
        if (!_active) return;
        if (visible()) { _show(); return; }
        _hide();
        _flush();
      } catch (e) { /* never throws */ }
    });
    window.addEventListener("pagehide", () => { try { if (_active) _hide(); } catch (e) { /* */ } });
  } catch (e) { /* never throws */ }
}

module.exports = { TICK_MS, IDLE_MS, MAX_STEP_MS, FLUSH_MS, KEEP_DAYS, MAX_SESSIONS_DAY, LS_KEY, denverDay, cleanPlace, createTally, tallyShow, tallyStep, tallyHide, tallyTake, tallyRestore, tallyTrim, setUsagePlace, placeName, usageSwitch, startUsageTally };
