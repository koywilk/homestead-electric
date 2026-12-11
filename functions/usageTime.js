// usageTime.js — pure half of app time (SW v787, Koy 2026-12-10, admins only).
// A batch from Command Center (usageSync) or FieldInk (usageSyncFieldInk) is
// checked here and turned into one merge per person per day:
//   usage_time/<ymd>_<uid> = { uid, name, ymd, updatedAt,
//     apps:   { cc|fi: { o, t } },                 // open / touch ms, added up
//     places: { "<app>|<place>": { o, t } },        // added up
//     sessions: { <sid>: { app, s, e, o, t } } }    // each sitting, latest totals win
// Server-only collection (the rules' catch-all deny). Tests: scripts/usage-time-test.js.
"use strict";

const APPS = ["cc", "fi"];
const KEEP_DAYS = 90;
const MAX_DAYS = 4, MAX_PLACES = 80, MAX_SESSIONS = 150;
const DAY_MS = 86400000;
const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const SID_RE = /^s[a-z0-9]{6,20}$/;

const num = (v, max) => { const n = Math.round(Number(v)); return Number.isFinite(n) && n > 0 ? Math.min(n, max) : 0; };
function cleanPlace(s) {
  const v = String(s == null ? "" : s).replace(/[.\/[\]*`~#$\\]/g, " ").replace(/\s+/g, " ").trim().slice(0, 90);
  return v || "Other";
}
function cleanName(s) { return String(s == null ? "" : s).replace(/[\u0000-\u001f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 60); }
const uidKey = (uid) => String(uid || "").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80);

// A day is "near" if it is within 2 days of the server's day (clocks drift, batches wait offline up to KEEP days).
function dayOk(ymd, nowMs) {
  if (!YMD_RE.test(ymd)) return false;
  const t = Date.parse(ymd + "T12:00:00Z");
  return Number.isFinite(t) && t <= nowMs + 2 * DAY_MS && t >= nowMs - 5 * DAY_MS;
}

// { days: { ymd: { p: { place: [open, touch] }, s: { sid: [s, e, open, touch] } } } } → { ok, days } | { error }
function checkBatch(b, nowMs) {
  if (!b || typeof b !== "object" || !b.days || typeof b.days !== "object" || Array.isArray(b.days)) return { error: "no days" };
  const ymds = Object.keys(b.days).filter(y => dayOk(y, nowMs)).sort().slice(-MAX_DAYS);
  const days = {};
  for (const ymd of ymds) {
    const d = b.days[ymd] || {};
    const p = {}, s = {};
    let n = 0;
    for (const k of Object.keys(d.p || {})) {
      if (n >= MAX_PLACES) break;
      const v = d.p[k];
      if (!Array.isArray(v)) continue;
      const o = num(v[0], DAY_MS), t = Math.min(num(v[1], DAY_MS), o);
      if (!o) continue;
      const key = cleanPlace(k);
      const cur = p[key] || (p[key] = [0, 0]);
      cur[0] = Math.min(cur[0] + o, DAY_MS); cur[1] = Math.min(cur[1] + t, cur[0]);
      n++;
    }
    n = 0;
    for (const sid of Object.keys(d.s || {})) {
      if (n >= MAX_SESSIONS) break;
      const v = d.s[sid];
      if (!SID_RE.test(sid) || !Array.isArray(v)) continue;
      const st = num(v[0], 9e15), en = num(v[1], 9e15), o = num(v[2], DAY_MS), t = Math.min(num(v[3], DAY_MS), o);
      if (!st || !o || en < st || en > nowMs + DAY_MS) continue;
      s[sid] = { s: st, e: en, o, t };
      n++;
    }
    if (Object.keys(p).length || Object.keys(s).length) days[ymd] = { p, s };
  }
  return Object.keys(days).length ? { ok: true, days } : { error: "nothing to count" };
}

// One merge payload per day. `inc` is FieldValue.increment (injected so this stays pure).
function mergesFor(days, who, app, nowIso, inc) {
  if (!APPS.includes(app)) throw new Error("bad app");
  const uid = uidKey(who.uid);
  return Object.keys(days).map(ymd => {
    const d = days[ymd];
    let o = 0, t = 0;
    const places = {};
    for (const k of Object.keys(d.p)) { const [po, pt] = d.p[k]; o += po; t += pt; places[app + "|" + k] = { o: inc(po), t: inc(pt) }; }
    const sessions = {};
    for (const sid of Object.keys(d.s)) sessions[sid] = { app, ...d.s[sid] };
    const doc = { uid, name: cleanName(who.name), ymd, updatedAt: nowIso, ...(who.claimed ? { claimed: true } : {}) };
    if (o) doc.apps = { [app]: { o: inc(o), t: inc(t) } };
    if (Object.keys(places).length) doc.places = places;
    if (Object.keys(sessions).length) doc.sessions = sessions;
    return { id: ymd + "_" + uid, doc };
  });
}

// The admin read: rows → per person per day, sessions sorted, top places first.
function shapeDay(raw) {
  const apps = {};
  for (const a of APPS) { const v = raw.apps && raw.apps[a]; apps[a] = { o: num(v && v.o, DAY_MS), t: num(v && v.t, DAY_MS) }; }
  const places = Object.keys(raw.places || {}).map(k => {
    const i = k.indexOf("|");
    return { app: k.slice(0, i), place: k.slice(i + 1), o: num(raw.places[k].o, DAY_MS), t: num(raw.places[k].t, DAY_MS) };
  }).filter(x => x.o > 0).sort((a, b) => b.o - a.o).slice(0, 25);
  const sessions = Object.keys(raw.sessions || {}).map(k => ({ ...raw.sessions[k] })).filter(x => x && x.s && x.o)
    .sort((a, b) => a.s - b.s);
  return { uid: String(raw.uid || ""), name: cleanName(raw.name), ymd: String(raw.ymd || ""), claimed: !!raw.claimed, apps, places, sessions };
}
function rangeOk(from, to) {
  if (!YMD_RE.test(from) || !YMD_RE.test(to) || from > to) return false;
  return (Date.parse(to) - Date.parse(from)) / DAY_MS <= 31;
}
function cutoffYmd(nowMs) { return new Date(nowMs - KEEP_DAYS * DAY_MS).toISOString().slice(0, 10); }

// FieldInk names come from the device: match one to a Team member by name (one match only).
function matchUser(users, name) {
  const n = cleanName(name).toLowerCase();
  if (!n) return null;
  const hits = (users || []).filter(u => u && u.active !== false && String(u.name || "").trim().toLowerCase() === n);
  return hits.length === 1 ? hits[0] : null;
}

module.exports = { APPS, KEEP_DAYS, checkBatch, mergesFor, shapeDay, rangeOk, cutoffYmd, matchUser, cleanPlace, cleanName, uidKey, dayOk };
