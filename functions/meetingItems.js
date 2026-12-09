"use strict";
// meetingItems.js — the meetings' running list (SW v699, Koy 2026-12-01: "Build and deploy. I really like the
// mockups so let's just do it"). Pure: no Firebase import. functions/index.js's meetingsApi callable (live team
// PIN, requireMember) reads and writes; this file decides who may do what and what gets saved.
//
// What Koy decided (Dec 1): one running list of items per meeting, each page in its Google Doc's format; "anybody
// can type into it, put pictures"; checked items "Disappear right away"; "make each section editable, to remove or
// add including photos per item"; "scramble is only admin as well"; the Foreman Meeting "foremen only"; "Crew can
// add" (the Lead Meeting). Who sees which meetings:
//   admin                 Weekly Scramble, Lead Meeting, Foreman Meeting, Friday Strategy
//   foreman               Lead Meeting, Foreman Meeting
//   jr. foreman, lead     Lead Meeting
//   crew                  Lead Meeting
//   contractor            none
// An item stays open until someone checks it off (nothing is copied week to week). Dollar figures are refused on
// every meeting but the Friday Strategy (owners only), with the same check Claude's foreman copy of a report uses.
//
// Collections (server only; firestore.rules' deny-all catch-all covers both):
//   meeting_items/{id}     one item: kind, sec, text, job {id,no,name} read from jobs/<id>, who, due, photos[],
//                          status open | done | removed, by / byId / at, doneBy / doneAt, removedBy / removedAt
//   meeting_layouts/{kind} admins' section edits: order, renamed titles, removed and custom sections
// Tested by scripts/meeting-items-test.js.
const RP = require("./duetWrites/reports.js");

const KINDS = ["scramble", "lead", "foreman", "strategy"];
const LABEL = { scramble: "Weekly Scramble", lead: "Lead Meeting", foreman: "Foreman Meeting", strategy: "Friday Strategy" };
const MAX_TEXT = 600;
const MAX_PHOTOS = 12;
// v761 (Koy 2026-12-08: "being able to add a link or a document would be nice too... start working on being able to
// add files to the meetings"): files (PDF, Word, Excel, PowerPoint, text, CSV) and links on an item.
const MAX_FILES = 10;
const MAX_LINKS = 10;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const FILE_EXTS = ["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "csv"];
const ITEM_ID = /^mi_[a-z0-9]{6,40}$/;
const SEC_KEY = /^[a-z][a-z0-9_]{0,31}$/;
const MONEY_MSG = "Leave dollar figures out. Foremen, leads and crew see this meeting.";

// The default page of each meeting, in its Google Doc's order. typed: a section that is only the running list
// (no rows from the app). Every other section shows the app's live rows, with the running list under them.
const DEFAULT_LAYOUT = {
  scramble: [["general", "General", 1], ["schedule", "Schedule this week"], ["trips", "Small jobs and return trips"], ["waiting", "Waiting on"],
    ["upcoming", "Upcoming starts"], ["watches", "Open items from the watches"], ["material", "Upcoming material"], ["nextsteps", "Action items", 1]],
  lead: [["notes", "Notes", 1], ["highlight", "Highlight", 1], ["lowlight", "Lowlight", 1], ["training", "Training", 1], ["schedule", "Schedule"],
    ["upcoming", "Upcoming and past due"], ["hours", "Hours and margin review"], ["crewout", "Crew out"], ["nextsteps", "Action items", 1]],
  foreman: [["jobs", "Jobs"], ["notes", "Notes", 1], ["guys", "Guys"], ["nextsteps", "Action items", 1]],
  // v727 (Friday strategy meeting, Dec 4): job notes first; Schedule next week + Starts next week are one section, Next week.
  strategy: [["jobnotes", "This week's job notes"], ["top", "Top of the meeting"], ["schedule", "Next week"], ["trips", "Return trips needed"], ["qcs", "QCs to schedule"],
    ["needsdate", "Needs a date"], ["moved", "Dates that moved since last Friday"], ["oncal", "On the calendar next week"], ["numbers", "Job numbers"],
    ["out", "People out next week"], ["notes", "Notes", 1], ["nextsteps", "Action items", 1]],
};
// Sections only admins see on a page others can open (the Lead Meeting's watches never show; hours is % only and
// stays for foremen, jr. foremen and leads, not crew).
const HIDDEN_FOR = { crew: { lead: ["hours"] } };

const line = (v, n) => String(v == null ? "" : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, " ").replace(/[ \t]{2,}/g, " ").trim().slice(0, n);
const lc = (s) => String(s == null ? "" : s).trim().toLowerCase();
const fnv = (s) => { let h = 2166136261; for (const ch of String(s)) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619) >>> 0; } return h.toString(36); };
const safeKey = (s) => String(s == null ? "" : s).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60);

// ── Which week an item is for (SW v712, Koy 2026-12-02: "if the meeting is over, so at 7am it goes to the next
// weeks automatically if someone is adding stuff") ──────────────────────────────
// Each meeting's week runs Monday to Sunday (meetingModel.weekStart) and the meeting is that week's day. Once the
// meeting is over (the cut-over below, Denver time), anything added goes on the next week's meeting. Items saved
// before v712 have no forWeek: theirs comes from when they were added, with the same rule.
//   lead      Wed 6:30 AM, over at 7:00 AM (Koy's 7am)
//   foreman   Wed 7:00 AM, over at 8:00 AM
//   scramble  Tue 4:00 PM, over at 5:00 PM
//   strategy  Fri 8:00 AM, over at 9:00 AM
const CUTOVER = { lead: [3, 7 * 60], foreman: [3, 8 * 60], scramble: [2, 17 * 60], strategy: [5, 9 * 60] };
const TZ = "America/Denver";
const pad2 = (n) => String(n).padStart(2, "0");
// The Denver wall-clock day and minute of a moment.
function denverParts(ms) {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const o = {}; f.formatToParts(new Date(ms)).forEach(p => { o[p.type] = p.value; });
  return { y: +o.year, m: +o.month, d: +o.day, min: (+o.hour % 24) * 60 + (+o.minute) };
}
const ymdOf = (y, m, d) => { const x = new Date(Date.UTC(y, m - 1, d, 12)); return `${x.getUTCFullYear()}-${pad2(x.getUTCMonth() + 1)}-${pad2(x.getUTCDate())}`; };
const addDays = (ymd, n) => { const [y, m, d] = String(ymd).split("-").map(Number); return ymdOf(y, m, d + n); };
// The date of this week's meeting (no cut-over): the week's Monday plus the meeting's day.
function meetingOfWeek(kind, ms) {
  const c = CUTOVER[kind] || CUTOVER.lead, p = denverParts(ms);
  const dow = (new Date(Date.UTC(p.y, p.m - 1, p.d, 12)).getUTCDay() + 6) % 7;   // Mon 0 … Sun 6
  return ymdOf(p.y, p.m, p.d - dow + (c[0] - 1));
}
// The meeting an item added at `ms` goes on: this week's, or next week's once this week's is over.
function weekFor(kind, ms) {
  const t = Number.isFinite(ms) ? ms : Date.now();
  const c = CUTOVER[kind] || CUTOVER.lead, p = denverParts(t), today = ymdOf(p.y, p.m, p.d);
  const mtg = meetingOfWeek(kind, t);
  return today > mtg || (today === mtg && p.min >= c[1]) ? addDays(mtg, 7) : mtg;
}
const forWeekOf = (it) => (it && /^\d{4}-\d{2}-\d{2}$/.test(String(it.forWeek || "")) ? it.forWeek : weekFor(it && it.kind, Date.parse((it && it.at) || "")));

// ── Copies of past meetings (SW v713, Koy 2026-12-02: "Is there any way to store the past meetings somewhere so we
// can go back and see them and don't lose them forever?" → "No, like copies of the whole meeting") ──────────────
// When a meeting is over (the cut-over above), a copy of the whole page is saved: its sections as they were named,
// the list as it stood (open at the meeting, and what was checked off that week, with photos), and that week's
// record (the app's rows saved for the meeting, notes, the Guys lines, hides). meeting_snapshots/<kind>_<date>,
// server only; read through meetingsApi with the meeting's own who-sees-what.
// The moment a meeting is over, as a time (Denver wall clock → UTC ms; works across summer time).
function cutoverMs(kind, ymd) {
  const c = CUTOVER[kind] || CUTOVER.lead;
  const [y, m, d] = String(ymd).split("-").map(Number);
  const want = Date.UTC(y, m - 1, d, 0, c[1]);
  let t = want + 7 * 3600e3;
  for (let i = 0; i < 3; i++) {
    const p = denverParts(t), got = Date.UTC(p.y, p.m - 1, p.d, 0, p.min);
    if (got === want) break;
    t += want - got;
  }
  return t;
}
// The newest meeting of this kind that is already over.
function lastHeld(kind, ms) {
  const t = Number.isFinite(ms) ? ms : Date.now();
  const w = meetingOfWeek(kind, t);
  return t >= cutoverMs(kind, w) ? w : addDays(w, -7);
}
// The list as it stood at the meeting of `ymd`: open = added before it was over, for that week or earlier, and not
// checked off or removed before the week started; done = checked off between last week's meeting and this one.
function itemsAt(items, kind, ymd) {
  const end = cutoverMs(kind, ymd), start = cutoverMs(kind, addDays(ymd, -7));
  const ms = (x) => { const v = Date.parse(x || ""); return Number.isFinite(v) ? v : NaN; };
  const keep = (it, state) => ({ id: it.id, sec: it.sec, text: it.text || "", state, jobId: it.jobId || "", jobNo: it.jobNo || "", jobName: it.jobName || "",
    who: it.who || "", due: it.due || "", photos: Array.isArray(it.photos) ? it.photos : [],
    ...(Array.isArray(it.files) && it.files.length ? { files: it.files } : {}), ...(Array.isArray(it.links) && it.links.length ? { links: it.links } : {}), by: it.by || "", at: it.at || "",
    doneBy: state === "done" ? (it.doneBy || "") : "", doneAt: state === "done" ? (it.doneAt || "") : "", sentAt: it.sentAt || "", pick: it.pick || "", ...(it.link ? { link: it.link } : {}) });
  const open = [], done = [];
  (items || []).forEach(it => {
    if (!it || it.kind !== kind) return;
    const at = ms(it.at), dn = ms(it.doneAt), rm = ms(it.removedAt);
    if (!(at < end) || forWeekOf(it) > ymd) return;
    if (it.status === "done" && dn >= start && dn < end) { done.push(keep(it, "done")); return; }
    if (it.status === "removed" && rm < end) return;
    if (it.status === "done" && dn < start) return;
    if (it.status === "done" && dn < end) return;
    open.push(keep(it, "open"));
  });
  const by = (a, b) => String(a.at).localeCompare(String(b.at));
  return open.sort(by).concat(done.sort((a, b) => String(a.doneAt).localeCompare(String(b.doneAt))));
}
const SNAP_RECORD_KEYS = ["prefill", "notes", "guys", "rowNotes", "hidden", "edits", "photos", "actions", "carried", "added"];
function buildSnapshot({ kind, ymd, items, layoutSaved, record, nowIso, rebuilt }) {
  const rec = {};
  if (record && typeof record === "object") SNAP_RECORD_KEYS.forEach(k => { if (record[k] != null) rec[k] = record[k]; });
  return { kind, date: ymd, label: LABEL[kind] || "", secs: layoutFor(kind, layoutSaved, "admin").secs, items: itemsAt(items, kind, ymd),
    record: JSON.parse(JSON.stringify(rec)), takenAt: nowIso, rebuilt: !!rebuilt };
}
// What one person may see of a copy: the meeting's own rule, and sections hidden for their role left out.
function viewSnapshot(snap, user) {
  if (!snap) return null;
  const role = roleOf(user);
  if (!canSee(role, snap.kind)) return null;
  const hide = ((HIDDEN_FOR[role] || {})[snap.kind]) || [];
  const rec = { ...(snap.record || {}) };
  if (hide.length && rec.prefill && rec.prefill.rows) { const r = { ...rec.prefill.rows }; hide.forEach(k => { delete r[k]; }); rec.prefill = { ...rec.prefill, rows: r }; }
  return { ...snap, secs: (snap.secs || []).filter(x => !hide.includes(x.key)), items: (snap.items || []).filter(it => !hide.includes(it.sec)), record: rec };
}

// ── Who ────────────────────────────────────────────────────────────────────────
const LEGACY_ACCESS = { admin: "admin", justin: "admin", jeromy: "manager", foreman: "standard", lead: "limited", crew: "limited" };
const accessOf = (u) => (!u ? "limited" : u.access ? u.access : (LEGACY_ACCESS[u.role] || "limited"));
const titleOf = (u) => (u && (u.title || (["foreman", "lead", "crew"].includes(u.role) ? u.role : "crew"))) || "crew";
function roleOf(user) {
  if (!user || user.active === false) return "none";
  const a = accessOf(user);
  if (a === "contractor") return "none";
  if (a === "admin") return "admin";
  const t = titleOf(user);
  if (t === "foreman") return "foreman";
  if (t === "jrforeman" || t === "lead") return "lead";
  return "crew";
}
const KINDS_FOR = { admin: KINDS, foreman: ["lead", "foreman"], lead: ["lead"], crew: ["lead"], none: [] };
const kindsFor = (role) => (KINDS_FOR[role] || []).slice();
const canSee = (role, kind) => kindsFor(role).includes(kind);
const isMoney = (s) => RP.moneyText(s);

// ── Layouts ───────────────────────────────────────────────────────────────────
// A saved layout: { order: [key], titles: { key: title }, removed: [key], custom: [{ key, title }] }.
// The page: default sections plus custom ones, in the saved order (new defaults go where they sit in the default),
// renamed, removed ones left out (sent back as `removed` so an admin can put them back).
function layoutFor(kind, saved, role) {
  const s = saved && typeof saved === "object" ? saved : {};
  const custom = (Array.isArray(s.custom) ? s.custom : []).filter(c => c && SEC_KEY.test(String(c.key || "")) && /^c_/.test(c.key))
    .map(c => [c.key, line(c.title, 60) || "Notes", 1, 1]);
  const all = (DEFAULT_LAYOUT[kind] || []).concat(custom);
  const order = (Array.isArray(s.order) ? s.order : []).filter(k => all.some(d => d[0] === k));
  const ordered = order.map(k => all.find(d => d[0] === k)).concat(all.filter(d => !order.includes(d[0])));
  const removed = new Set(Array.isArray(s.removed) ? s.removed : []);
  const titles = (s.titles && typeof s.titles === "object") ? s.titles : {};
  const hideRole = ((HIDDEN_FOR[role] || {})[kind]) || [];
  const secs = [], gone = [];
  ordered.forEach(([key, title, typed, isCustom]) => {
    const t = line(titles[key], 60) || title;
    const row = { key, title: t, typed: !!typed, custom: !!isCustom, renamed: t !== title };
    if (hideRole.includes(key)) return;
    (removed.has(key) ? gone : secs).push(row);
  });
  return { kind, secs, removed: role === "admin" ? gone : [] };
}
// An admin's edit to one meeting's page. op: rename {key,title} | remove {key} | restore {key} | add {title} | move {key, dir}.
function planLayout(kind, saved, data, role, newKey) {
  if (role !== "admin") return { refused: "Only admins change a meeting's sections." };
  if (!KINDS.includes(kind)) return { refused: "Pick a meeting." };
  const s = JSON.parse(JSON.stringify(saved && typeof saved === "object" ? saved : {}));
  s.order = Array.isArray(s.order) ? s.order : []; s.titles = (s.titles && typeof s.titles === "object") ? s.titles : {};
  s.removed = Array.isArray(s.removed) ? s.removed : []; s.custom = Array.isArray(s.custom) ? s.custom : [];
  const known = (k) => (DEFAULT_LAYOUT[kind] || []).some(d => d[0] === k) || s.custom.some(c => c && c.key === k);
  const op = String((data && data.op) || ""), key = String((data && data.key) || "");
  if (op === "add") {
    const title = line(data && data.title, 60);
    if (!title) return { refused: "Name the section first." };
    if (s.custom.length >= 12) return { refused: "That's the most sections a meeting can add." };
    const k = "c_" + String(newKey || "").replace(/[^a-z0-9]/g, "").slice(0, 20);
    if (k.length < 5 || known(k)) return { refused: "Try again." };
    s.custom.push({ key: k, title });
    const cur = layoutFor(kind, s, "admin").secs.map(x => x.key);
    s.order = cur;
    return { layout: s, key: k };
  }
  if (!known(key)) return { refused: "That section isn't on this meeting." };
  if (op === "rename") {
    const title = line(data && data.title, 60);
    if (!title) return { refused: "Name the section first." };
    s.titles[key] = title;
  } else if (op === "remove") {
    if (!s.removed.includes(key)) s.removed.push(key);
  } else if (op === "restore") {
    s.removed = s.removed.filter(k => k !== key);
  } else if (op === "move") {
    const dir = (data && data.dir) === "up" ? -1 : 1;
    const cur = layoutFor(kind, s, "admin").secs.map(x => x.key);
    const i = cur.indexOf(key), j = i + dir;
    if (i < 0 || j < 0 || j >= cur.length) return { layout: s };
    [cur[i], cur[j]] = [cur[j], cur[i]];
    s.order = cur.concat(s.removed.filter(k => !cur.includes(k)));
  } else return { refused: "Unknown change." };
  return { layout: s };
}

// ── Items ─────────────────────────────────────────────────────────────────────
// A photo the app uploaded to Storage under the meetings' path. Never a link from anywhere else.
function cleanPhoto(p, user, nowIso) {
  if (!p || typeof p !== "object") return null;
  let url = null;
  try { const x = new URL(String(p.url || "")); url = x.protocol === "https:" && x.hostname === "firebasestorage.googleapis.com" ? x.href : null; } catch (_) { url = null; }
  const storagePath = String(p.storagePath || "");
  if (!url || !/^jobs\/_tasks\/task-photos\/mtg_[A-Za-z0-9_-]{1,80}\/[A-Za-z0-9_-]{1,60}\.[a-z0-9]{1,5}$/.test(storagePath)) return null;
  return { id: safeKey(p.id || storagePath.split("/").pop()).slice(0, 40) || "p", url, storagePath, name: line(p.name, 120) || "Photo",
    by: String((user && user.name) || ""), at: nowIso };
}
const dateOk = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ""));
// A new item. job: the jobs/<id> record the server read (or null); never the caller's words for it.
// A training's link: a plain https address (no user:password@), at most 500 characters. Anything else → "".
function cleanLink(v) {
  const raw = String(v == null ? "" : v).trim();
  if (!raw || raw.length > 500 || /\s/.test(raw)) return "";
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" || u.username || u.password || !/\./.test(u.hostname)) return "";
    return u.href;
  } catch (_) { return ""; }
}
// v761: a file the app uploaded to the meetings' Storage folder (never a link from anywhere else), one of FILE_EXTS.
function cleanFile(p, user, nowIso) {
  if (!p || typeof p !== "object") return null;
  let url = null;
  try { const x = new URL(String(p.url || "")); url = x.protocol === "https:" && x.hostname === "firebasestorage.googleapis.com" ? x.href : null; } catch (_) { url = null; }
  const storagePath = String(p.storagePath || "");
  const m = storagePath.match(/^jobs\/_tasks\/task-photos\/mtg_[A-Za-z0-9_-]{1,80}\/[A-Za-z0-9_-]{1,60}\.([a-z0-9]{1,5})$/);
  if (!url || !m || !FILE_EXTS.includes(m[1])) return null;
  const size = Number(p.size);
  if (Number.isFinite(size) && size > MAX_FILE_BYTES) return null;
  return { id: safeKey(p.id || storagePath.split("/").pop()).slice(0, 40) || "f", url, storagePath, name: line(p.name, 120) || ("File." + m[1]), ext: m[1],
    size: Number.isFinite(size) && size > 0 ? Math.round(size) : 0, by: String((user && user.name) || ""), at: nowIso };
}
// v761: a link anyone on the meeting adds (a Google Doc, a Drive folder, a site). https only; the name is optional.
function cleanLinkEntry(l, user, nowIso, kind) {
  const url = cleanLink(l && typeof l === "object" ? l.url : l);
  if (!url) return { refused: "That link has to start with https://" };
  const name = line(l && typeof l === "object" ? l.name : "", 80);
  if (kind !== "strategy" && isMoney(name)) return { refused: MONEY_MSG };
  const id = "l" + fnv(url + "|" + nowIso + "|" + Math.random()).slice(0, 10);
  return { link: { id, url, name, by: String((user && user.name) || ""), at: nowIso } };
}
function planAdd(data, user, job, nowIso) {
  const role = roleOf(user);
  const kind = String((data && data.kind) || "");
  if (!canSee(role, kind)) return { refused: kind === "scramble" || kind === "strategy" ? "That meeting is for admins." : "You can't add to that meeting." };
  const id = String((data && data.id) || "");
  if (!ITEM_ID.test(id)) return { refused: "Bad item id." };
  const sec = String((data && data.sec) || "");
  if (!SEC_KEY.test(sec)) return { refused: "Pick a section." };
  const text = line(data && data.text, MAX_TEXT + 1);
  const photos = (Array.isArray(data && data.photos) ? data.photos : []).slice(0, MAX_PHOTOS).map(p => cleanPhoto(p, user, nowIso)).filter(Boolean);
  const files = (Array.isArray(data && data.files) ? data.files : []).slice(0, MAX_FILES).map(p => cleanFile(p, user, nowIso)).filter(Boolean);
  if (Array.isArray(data && data.files) && data.files.length && !files.length) return { refused: "That file didn't upload. Try again." };
  const links = [];
  for (const l of (Array.isArray(data && data.links) ? data.links : []).slice(0, MAX_LINKS)) {
    const c = cleanLinkEntry(l, user, nowIso, kind);
    if (c.refused) return { refused: c.refused };
    links.push(c.link);
  }
  if (!text && !photos.length && !files.length && !links.length) return { refused: "Type something first." };
  if (text.length > MAX_TEXT) return { refused: `Keep it under ${MAX_TEXT} characters.` };
  if (kind !== "strategy" && isMoney(text)) return { refused: MONEY_MSG };
  if (data && data.jobId && !job) return { refused: "That job isn't in Command Center." };
  const due = dateOk(data && data.due) ? String(data.due) : "";
  const who = line(data && data.who, 80);
  const pick = data && data.pick ? safeKey(data.pick) : "";
  if (pick && role !== "admin") return { refused: "Only admins pick training items." };
  // v754 (Koy 2026-12-08: "make it so I can add these trainings to meetings"): a training from the dashboard's
  // Trainings tab rides along as its link. https only, admins only (a link on a page the crew opens).
  const link = data && data.link ? cleanLink(data.link) : "";
  if (data && data.link && !link) return { refused: "That link has to start with https://" };
  if (link && role !== "admin") return { refused: "Only admins add training links." };
  const item = {
    id, kind, sec, text, status: "open",
    jobId: job ? String(job.id) : "", jobNo: job ? String(job.simproNo || "").replace(/^#/, "") : "", jobName: job ? line(job.name, 120) : "",
    who, due, photos, ...(files.length ? { files } : {}), ...(links.length ? { links } : {}), pick, ...(link ? { link } : {}), via: data && data.via ? safeKey(data.via).slice(0, 20) : "",
    forWeek: weekFor(kind, Date.parse(nowIso)),
    by: String(user.name || ""), byId: String(user.id || ""), at: nowIso, updatedAt: nowIso,
  };
  if (kind !== "strategy" && isMoney(item.jobName)) { item.jobName = ""; }
  return { item };
}
const isOwner = (item, user) => !!item && !!user && ((item.byId && item.byId === user.id) || (!item.byId && lc(item.by) === lc(user.name)));
// A change to an item already there. action: done | reopen | remove | edit | who | photo | unphoto | file | unfile |
// addlink | unlink | sent | unsent | week
function planUpdate(action, item, data, user, nowIso) {
  const role = roleOf(user);
  if (!item) return { refused: "That item isn't there any more." };
  if (!canSee(role, item.kind)) return { refused: "You can't change that meeting." };
  const admin = role === "admin", mine = isOwner(item, user);
  const stamp = { updatedAt: nowIso };
  switch (action) {
    case "done":
      if (item.status !== "open") return { patch: null };
      return { patch: { ...stamp, status: "done", doneBy: String(user.name || ""), doneAt: nowIso } };
    case "reopen":
      if (item.status === "open") return { patch: null };
      if (item.status === "removed" && !(mine || admin)) return { refused: "Only who added it, or an admin, can put it back." };
      return { patch: { ...stamp, status: "open", reopenedBy: String(user.name || ""), reopenedAt: nowIso } };
    case "remove":
      if (!(mine || admin)) return { refused: "Only who added it, or an admin, can remove it. Check it off instead." };
      if (item.status === "removed") return { patch: null };
      return { patch: { ...stamp, status: "removed", removedBy: String(user.name || ""), removedAt: nowIso } };
    case "edit": {
      if (!(mine || admin)) return { refused: "Only who added it, or an admin, can change the words." };
      const text = line(data && data.text, MAX_TEXT + 1);
      if (!text) return { refused: "Type something first." };
      if (text.length > MAX_TEXT) return { refused: `Keep it under ${MAX_TEXT} characters.` };
      if (item.kind !== "strategy" && isMoney(text)) return { refused: MONEY_MSG };
      return { patch: { ...stamp, text, editedBy: String(user.name || ""), editedAt: nowIso } };
    }
    case "who": {
      const who = line(data && data.who, 80), due = dateOk(data && data.due) ? String(data.due) : (data && data.due === "" ? "" : (item.due || ""));
      return { patch: { ...stamp, who, due } };
    }
    case "photo": {
      const have = Array.isArray(item.photos) ? item.photos : [];
      const add = (Array.isArray(data && data.photos) ? data.photos : []).map(p => cleanPhoto(p, user, nowIso)).filter(Boolean)
        .filter(p => !have.some(h => h && h.storagePath === p.storagePath));
      if (!add.length) return { refused: "That photo didn't upload. Try again." };
      if (have.length + add.length > MAX_PHOTOS) return { refused: `That's the most photos one item holds (${MAX_PHOTOS}).` };
      return { patch: { ...stamp, photos: have.concat(add) } };
    }
    case "unphoto": {
      const sp = String((data && data.storagePath) || "");
      const have = Array.isArray(item.photos) ? item.photos : [];
      const ph = have.find(p => p && p.storagePath === sp);
      if (!ph) return { patch: null };
      if (!(admin || mine || lc(ph.by) === lc(user.name))) return { refused: "Only who added the photo, or an admin, can delete it." };
      return { patch: { ...stamp, photos: have.filter(p => p !== ph) }, removedPhoto: ph };
    }
    case "file": {
      const have = Array.isArray(item.files) ? item.files : [];
      const add = (Array.isArray(data && data.files) ? data.files : []).map(p => cleanFile(p, user, nowIso)).filter(Boolean)
        .filter(p => !have.some(h => h && h.storagePath === p.storagePath));
      if (!add.length) return { refused: "That file didn't upload. Try again." };
      if (have.length + add.length > MAX_FILES) return { refused: `That's the most files one item holds (${MAX_FILES}).` };
      return { patch: { ...stamp, files: have.concat(add) } };
    }
    case "unfile": {
      const sp = String((data && data.storagePath) || "");
      const have = Array.isArray(item.files) ? item.files : [];
      const f = have.find(p => p && p.storagePath === sp);
      if (!f) return { patch: null };
      if (!(admin || mine || lc(f.by) === lc(user.name))) return { refused: "Only who added the file, or an admin, can delete it." };
      return { patch: { ...stamp, files: have.filter(p => p !== f) }, removedFile: f };
    }
    case "addlink": {
      const have = Array.isArray(item.links) ? item.links : [];
      if (have.length >= MAX_LINKS) return { refused: `That's the most links one item holds (${MAX_LINKS}).` };
      const c = cleanLinkEntry(data, user, nowIso, item.kind);
      if (c.refused) return { refused: c.refused };
      if (have.some(h => h && h.url === c.link.url)) return { patch: null };
      return { patch: { ...stamp, links: have.concat([c.link]) } };
    }
    case "unlink": {
      const lid = String((data && data.linkId) || "");
      const have = Array.isArray(item.links) ? item.links : [];
      const l = have.find(x => x && x.id === lid);
      if (!l) return { patch: null };
      if (!(admin || mine || lc(l.by) === lc(user.name))) return { refused: "Only who added the link, or an admin, can take it off." };
      return { patch: { ...stamp, links: have.filter(x => x !== l) } };
    }
    case "sent": {
      const needId = String((data && data.needId) || "");
      if (!/^[A-Za-z0-9_-]{4,120}$/.test(needId)) return { refused: "Bad task id." };
      return { patch: { ...stamp, needId, sentAt: nowIso, sentBy: String(user.name || "") } };
    }
    case "unsent":
      return { patch: { ...stamp, needId: "", sentAt: "", sentBy: "" } };
    case "week": {
      // v712: the one-tap fix when an item landed on the wrong week. "this" = this week's meeting, "next" = the one after.
      if (!(mine || admin)) return { refused: "Only who added it, or an admin, can move it." };
      const to = String((data && data.to) || "");
      if (to !== "this" && to !== "next") return { refused: "Pick this week or next week." };
      const cur = meetingOfWeek(item.kind, Date.parse(nowIso));
      const forWeek = to === "this" ? cur : addDays(cur, 7);
      if (forWeekOf(item) === forWeek) return { patch: null };
      return { patch: { ...stamp, forWeek, movedBy: String(user.name || ""), movedAt: nowIso } };
    }
    default:
      return { refused: "Unknown change." };
  }
}
// What a caller gets back: open items on meetings they see, newest last; checked-off items for DONE_DAYS after they
// were checked (v701, Koy: "when a note is check i dont want it to dissapear completly then we dont know what it
// was"), shown crossed out under their section; removed items only for 15 minutes (so Undo still works).
// ── This week only (Koy 2026-12-08: "Yes, you should be able to save. Just go ahead and make it so you can save, and
// then save it all, please.") ── an item saved with oneWeek: true (Claude's adds to the Weekly Scramble, whose list
// otherwise carries every open item to the next week) is taken off once its week's meeting is over and copied:
// meetingSnapshots marks it removed by "This week only" right after the copy is saved, so the copy keeps it and next
// week's page doesn't. heldYmd: the meeting that is over. → the ids to take off.
const ONE_WEEK_BY = "This week only";
function oneWeekExpired(items, kind, heldYmd) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(heldYmd || ""))) return [];
  return (items || []).filter(it => it && it.kind === kind && it.oneWeek === true && it.status === "open" && forWeekOf(it) <= heldYmd)
    .map(it => String(it.id || "")).filter(id => ITEM_ID.test(id));
}
const DONE_DAYS = 14;
function viewItems(items, user, nowMs) {
  const role = roleOf(user), kinds = kindsFor(role);
  const now = nowMs || Date.now();
  const sinceRemoved = now - 15 * 60e3, sinceDone = now - DONE_DAYS * 864e5;
  return (items || []).filter(it => it && kinds.includes(it.kind) && (it.status === "open"
    || (it.status === "done" && Date.parse(it.doneAt || "") > sinceDone)
    || (it.status === "removed" && Date.parse(it.removedAt || "") > sinceRemoved)))
    .filter(it => !((HIDDEN_FOR[role] || {})[it.kind] || []).includes(it.sec))
    .map(it => (it.forWeek ? it : { ...it, forWeek: forWeekOf(it) }))
    .sort((a, b) => String(a.at || "").localeCompare(String(b.at || "")));
}

// ── One-time move of what's already on the meeting records ────────────────────
// The open things typed on the old records become items: this week's record (added.<id>, actions.<id>), last
// week's action items not marked Done on this week's record, and <kind>__prefs added (the adds that stuck to every
// week). Ids come from where they were, so running it again adds nothing twice. Nothing on the old records changes.
const LAYOUT_KEYS = (kind) => (DEFAULT_LAYOUT[kind] || []).map(d => d[0]);
const secFor = (kind, sec) => (LAYOUT_KEYS(kind).includes(sec) ? sec : kind === "scramble" ? "general" : "notes");
function importPlan(kind, recs, nowIso) {
  const out = [];
  if (!KINDS.includes(kind)) return out;
  const { cur, curId, prev, prevId, prefs } = recs || {};
  const push = (src, key, a, sec, extra) => {
    if (!a || typeof a !== "object") return;
    const text = line(a.text, MAX_TEXT);
    if (!text) return;
    const id = "mi_imp" + fnv(src + "#" + key) + safeKey(key).replace(/_/g, "").slice(-16);
    if (out.some(o => o.id === id)) return;
    out.push({ id, kind, sec, text, status: "open",
      jobId: String(a.jobId || ""), jobNo: String(a.jobNo || "").replace(/^#/, ""), jobName: "",
      who: line(a.who, 80), due: dateOk(a.due) ? a.due : "", photos: [], pick: "",
      by: String(a.by || ""), byId: "", at: String(a.at || nowIso), updatedAt: nowIso,
      imported: src + "#" + key, ...(extra || {}) });
  };
  const curRec = cur || {};
  Object.entries(curRec.added || {}).forEach(([k, a]) => push(curId + ".added", k, a, secFor(kind, a && a.sec)));
  Object.entries(curRec.actions || {}).forEach(([k, a]) => {
    if (/^c_/.test(k)) return;   // a copy of last week's, taken from last week below
    push(curId + ".actions", k, a, "nextsteps", a && a.needId ? { needId: String(a.needId), sentAt: String(a.sentAt || ""), sentBy: String(a.sentBy || "") } : null);
  });
  const carried = curRec.carried || {};
  Object.entries((prev && prev.actions) || {}).forEach(([k, a]) => {
    if (carried[k] === "done" || carried["c_" + k] === "done") return;
    push(prevId + ".actions", k, a, "nextsteps", a && a.needId ? { needId: String(a.needId), sentAt: String(a.sentAt || ""), sentBy: String(a.sentBy || "") } : null);
  });
  Object.entries((prefs && prefs.added) || {}).forEach(([k, a]) => push(kind + "__prefs.added", k, a, secFor(kind, a && a.sec)));
  // Old typed text never carries a dollar figure onto a page others see.
  return out.filter(it => kind === "strategy" || !isMoney(it.text));
}

module.exports = { MAX_FILES, MAX_LINKS, MAX_FILE_BYTES, FILE_EXTS, cleanFile, cleanLinkEntry, oneWeekExpired, ONE_WEEK_BY, cleanLink, cutoverMs, lastHeld, itemsAt, buildSnapshot, viewSnapshot, CUTOVER, denverParts, meetingOfWeek, weekFor, forWeekOf, addDays, DONE_DAYS, KINDS, LABEL, MAX_TEXT, MAX_PHOTOS, ITEM_ID, MONEY_MSG, DEFAULT_LAYOUT, HIDDEN_FOR, roleOf, kindsFor, canSee, isMoney,
  layoutFor, planLayout, cleanPhoto, planAdd, planUpdate, isOwner, viewItems, importPlan, safeKey };
