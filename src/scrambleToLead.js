"use strict";
// scrambleToLead.js — "Add to lead meeting" on the Weekly Scramble (SW v693, Koy 2026-11-30: "in the Tuesday
// meeting, the scramble, is there a section for add to lead meeting? ... And then that just instantly goes to the
// lead meeting"). Pure: no Firebase import. The Scramble page (OdMeetings, src/App.js) asks plan() what to write
// and writes it with ONE merge set on the dated lead record meetings/lead_<Wednesday>.
//
// Why the dated record and never meetings/scramble__prefs: an add made on the Scramble itself sticks to every future
// week (prefs). This is "for this week's Lead Meeting", so it goes where the Lead page keeps a week's typed sections
// (isTyped() in App.js): Notes, Highlight, Lowlight, Training → added.<id>; Action items → actions.<id>. The item
// shape, week math, money check and duplicate check are the server's (functions/duetWrites/meetings.js, the one
// Claude uses), so the Lead page shows the item with no change: "Added by <first name>".
//
// Never an edit, hide or delete of anything already on the lead record; the only delete is undoPatch(), the
// person's own item, one key. Never the section notes box (the Lead page autosaves it from an open textarea).
// scripts/scramble-to-lead-test.js proves all of it in the prebuild.

const SECS = [["notes", "Notes"], ["highlight", "Highlight"], ["lowlight", "Lowlight"], ["training", "Training"], ["nextsteps", "Action items"]];
const MAX_TEXT = 500;
const FROM = "scramble";

const pad = (n) => String(n).padStart(2, "0");
const ymdOf = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const parseYmd = (s) => { const m = /^(\d{4})-(\d\d)-(\d\d)$/.exec(String(s || "")); if (!m) return null; const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])); return ymdOf(d) === s ? d : null; };
const addDays = (d, n) => { const x = new Date(d.getTime()); x.setUTCDate(x.getUTCDate() + n); return x; };
// Monday-to-Sunday week (meetingModel.weekStart); the Lead Meeting is that week's Wednesday. Same as meetings.js meetingYmd(_, "lead").
function leadYmd(anyYmd) {
  const d = parseYmd(anyYmd); if (!d) return "";
  const mon = addDays(d, -((d.getUTCDay() + 6) % 7));
  return ymdOf(addDays(mon, 2));
}
// The Lead Meeting an add from the Scramble of scrambleYmd goes to: that week's, unless it has already passed
// (an older Scramble, or this week's Scramble looked at on Thursday) — then the next one coming up.
function targetLead(scrambleYmd, todayYmd) {
  const same = leadYmd(scrambleYmd), next = leadYmd(todayYmd);
  if (!same || !next) return "";
  if (same >= todayYmd) return same;
  return next >= todayYmd ? next : leadYmd(ymdOf(addDays(parseYmd(todayYmd), 7)));
}
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const shortDay = (ymd) => { const d = parseYmd(ymd); return d ? `${DAYS[d.getUTCDay()]} ${d.getUTCMonth() + 1}/${d.getUTCDate()}` : ""; };

// ── The money check: reports.js's foreman cut, word for word (hasDollars || moneyText). Leads and foremen see the
// Lead Meeting. Margin %, hours, days and counts of things stay fine. scramble-to-lead-test.js runs both on the
// same lines and fails the build if they ever disagree.
const DOLLARS = /(\$\s?-?\d)|(\bUSD\s?\d)/i;
const MONEY_WORD = /\b(costs?|costing|price[ds]?|pricing|invoice[ds]?|invoicing|revenue|profit|sell|selling|sold|sales|budget(?:ed)?|bill(?:ed|ing)|spen[dt]|spending|overhead|contract\s+(?:value|amount|total|price)|payments?|paid|pay|dollars?|bucks|wages?|payroll|gross\s+profit)\b/i;
const AMOUNT = /(?:^|[^\w.,%])(\d[\d,]*(?:\.\d+)?)(?![\d,.]*\s*(?:%|percent\b|h\b|hrs?\b|hours?\b|days?\b|wks?\b|weeks?\b|(?:cans?|lights?|fixtures?|items?|people|guys|men|crew|boxes|box|keypads?|outlets?|receptacles?|switch(?:es)?|circuits?|panels?|rolls?|ft|feet|floors?|rooms?|trips?)\b))/i;
const NOT_MONEY = [
  /\bcost[\s-]*cent(?:er|re)s?\b/gi,
  /\boverhead(?=[\s-]+(?:light|lights|lighting|cans?|fans?|fixtures?|wiring|wire|doors?|heaters?|speakers?|power|outlets?|receptacles?))/gi,
  /\b(?:P\.?\s?O\.?s?|quotes?|jobs?|COs?|change\s+orders?|tickets?|lots?)\s*(?:no\.?|number|#)?\s*\d[\d-]*\b/gi,
  /#\s*\d[\d-]*\b/g,
  /\b\d{4}-\d{1,2}-\d{1,2}\b|\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/g,
  /\b\d{1,2}:\d{2}(?:\s*[ap]\.?m\.?)?/gi,
];
const unMoney = (t) => NOT_MONEY.reduce((x, re) => x.replace(re, " "), String(t == null ? "" : t));
function isMoney(s) {
  const t = String(s == null ? "" : s);
  if (DOLLARS.test(t)) return true;
  const c = unMoney(t);
  return MONEY_WORD.test(c) && AMOUNT.test(c);
}
const MONEY_MSG = "Leave dollar figures out, leads see this.";

const norm = (s) => String(s == null ? "" : s).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const line = (v, n) => String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s{2,}/g, " ").trim().slice(0, n);
const firstOf = (n) => String(n || "").trim().split(/\s+/)[0] || "";
const ID = /^[A-Za-z0-9_]{1,80}$/;
const refuse = (why) => ({ refused: why });

// Everything that needs no read. f: { sec, text, who, due, job } ; job: { id, name, simproNo } or null.
function check(f, me) {
  const a = f && typeof f === "object" ? f : {};
  const hit = SECS.find(([k]) => k === a.sec);
  if (!hit) return refuse("Pick a section.");
  const raw = String(a.text || "").trim();
  if (!raw) return refuse("Type the item first.");
  if (raw.length > MAX_TEXT) return refuse(`Keep it under ${MAX_TEXT} characters, one item at a time.`);
  const text = line(raw, MAX_TEXT);
  if (isMoney(text)) return refuse(MONEY_MSG);
  if (!String(me || "").trim()) return refuse("Sign in with your name first, so the Lead page can say who added it.");
  const isAct = hit[0] === "nextsteps";
  const due = isAct ? String(a.due || "").trim() : "";
  if (due && !parseYmd(due)) return refuse("Due must be a date.");
  const j = a.job && a.job.id ? a.job : null;
  const jobName = j ? line(j.name, 120) : "";
  if (jobName && isMoney(jobName)) return refuse(MONEY_MSG);
  return { sec: hit[0], label: hit[1], isAct, text, who: isAct ? String(a.who || "").trim() : "", due, job: j ? { id: String(j.id), name: jobName, no: String(j.simproNo || "").trim() } : null };
}

// c: check() output; live: the lead record as it reads now, or null; ctx: { me, nowIso, leadYmd, scrambleYmd }.
// → { docId, field, itemId, item, write, label } | refused
function plan(c, live, ctx, itemId) {
  if (!c || c.refused) return c || refuse("Nothing to add.");
  if (!ID.test(String(itemId || ""))) return refuse("Bad item id.");
  const ymd = ctx && ctx.leadYmd;
  if (!parseYmd(ymd) || leadYmd(ymd) !== ymd) return refuse("No Lead Meeting date.");
  const doc = live && typeof live === "object" ? live : null;
  if (doc && doc.type && doc.type !== "lead") return refuse("That record isn't a Lead Meeting.");
  // The job's name leads the text, the server's way, so the Lead page reads "Smith Residence: ..." either way.
  const text = c.job && c.job.name && !norm(c.text).includes(norm(c.job.name)) ? line(`${c.job.name}: ${c.text}`, MAX_TEXT + 130) : c.text;
  const pool = Object.values((doc && (c.isAct ? doc.actions : doc.added)) || {});
  if (pool.some(x => x && x.sec === c.sec && norm(x.text) === norm(text))) return refuse(`Already in ${c.label} for ${shortDay(ymd)}.`);
  const me = String(ctx.me).trim(), at = ctx.nowIso;
  const tag = { from: FROM, scramble: String(ctx.scrambleYmd || "") };
  const jobBits = c.job ? { jobId: c.job.id, jobNo: c.job.no, jobName: c.job.name } : {};
  const item = c.isAct
    ? { sec: c.sec, text, who: c.who, due: c.due, by: me, at, ...jobBits, ...tag }
    : { sec: c.sec, text, jobId: c.job ? c.job.id : "", jobNo: c.job ? c.job.no : "", ...(c.job ? { jobName: c.job.name } : {}), by: me, at, ...tag };
  const field = c.isAct ? "actions" : "added";
  return { docId: "lead_" + ymd, field, itemId, item, label: c.label,
    write: { type: "lead", date: ymd, [field]: { [itemId]: item }, updated_at: at, saved_by: me } };
}

// What this Scramble sent to that Lead Meeting, oldest first: [{ id, field, label, ...item }].
function addedFromScramble(live) {
  const doc = live && typeof live === "object" ? live : {};
  const out = [];
  [["added", doc.added], ["actions", doc.actions]].forEach(([field, m]) => Object.entries(m || {}).forEach(([id, x]) => {
    if (!x || x.from !== FROM || !x.text) return;
    const s = SECS.find(([k]) => k === x.sec);
    out.push({ ...x, id, field, label: s ? s[1] : x.sec });
  }));
  return out.sort((a, b) => String(a.at || "") < String(b.at || "") ? -1 : 1);
}

// Undo: only the person who added it, only that one key, and not once it is on someone's My Day.
// del: the delete sentinel (Firestore deleteField()). → { write } | refused
function undoPatch(row, live, me, nowIso, del) {
  if (!row || !ID.test(String(row.id || ""))) return refuse("Nothing to undo.");
  const field = row.field === "actions" ? "actions" : "added";
  const cur = ((live && live[field]) || {})[row.id];
  if (!cur) return refuse("It's already off the Lead Meeting.");
  if (String(cur.by || "").trim() !== String(me || "").trim()) return refuse(`Only ${firstOf(cur.by) || "the person who added it"} can undo this one.`);
  if (cur.needId || cur.sentAt) return refuse(`It's on ${firstOf(cur.who) || "someone"}'s My Day now. Take it back there first.`);
  return { write: { [field]: { [row.id]: del }, updated_at: nowIso, saved_by: me } };
}

module.exports = { SECS, MAX_TEXT, FROM, MONEY_MSG, leadYmd, targetLead, shortDay, isMoney, check, plan, addedFromScramble, undoPatch };
