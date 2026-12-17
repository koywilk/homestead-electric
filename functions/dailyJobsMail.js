// dailyJobsMail.js — the evening Daily Job Updates email, its pure half.
//
// Koy, 2026-12-11 (voice, app-building): "I would like to set up a daily email to me, Josh, Brady and
// Justin ... with all daily updates in it and all recent and not recent and all job status notes all in
// one spot so we can see them all." Not the foremen or leads ("not the foreman and lead. Sorry, just me,
// Josh, Brady and Justin").
//
// One email a weekday evening (8:00 PM Denver, Mon-Fri, since 2026-12-15; was 6:00 AM). Each covers what was written
// since the last email went out, so Monday's covers Friday 8 PM through Monday. With every
// live job, grouped by job number and name:
//   • "New since the last email": jobs with a daily update (roughUpdates / finishUpdates) or a status note
//     (statusUpdate / statusUpdateHistory) written since the last email went out. Every new line in full,
//     plus the job's latest older updates under it.
//   • "Every other job": live jobs with no news: the current status note, the latest few daily updates and
//     how long since the last one.
//   • One line at the bottom for live jobs with no status note and no daily update yet.
// "Live" = not a quote, not archived / deleted, not finished (finish 100% / complete). A finished job still
// shows in "New" when something was written on it since the last email.
//
// Money guard: no margin, cost or dollar figures. The email never reads any money field; a dollar amount a
// person typed into an update is replaced with "[$ left out]", and the finished email is checked again.
//
// Size guard: Gmail cuts an email off past about 100 KB, so when the email runs long the older updates per
// job shrink (3, then 1, then 0); the new lines and status notes always stay.
//
// Pure: no Firebase. scripts/daily-jobs-mail-test.js runs it under node.
"use strict";

const { escapeHtml: esc } = require("./escapeHtml.js");
const JN = require("./jobNotesShape.js");

const MODES = ["off", "test", "live"];
const DEFAULT_ALWAYS = ["Koy Wilkinson", "Josh Cloward", "Brady Nelson", "Justin Cloward"];
const EMAIL_RE = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[A-Za-z]{2,}$/;
const DOLLARS = /(\$\s?-?\d)|(\bUSD\s?\d)/i;
const MONEY_IN_TEXT = /\$\s?-?\d[\d,]*(?:\.\d+)?(?:[kKmM]\b)?|\bUSD\s?\d[\d,]*(?:\.\d+)?/g;
const MAX_HTML = 95000;
const OLDER_STEPS = [3, 1, 0];
const MAX_LOOKBACK_DAYS = 7;

const T = (v) => String(v == null ? "" : v).trim();
const lc = (v) => T(v).toLowerCase().replace(/\s+/g, " ");
const sameName = (a, b) => { const x = lc(a), y = lc(b); return !!x && !!y && (x === y || x.startsWith(y + " ") || y.startsWith(x + " ")); };
const noOf = (v) => T(v).replace(/^#/, "");
const ms = (v) => { if (!v) return NaN; if (typeof v === "number") return v; if (v && typeof v.toDate === "function") return v.toDate().getTime(); if (v && typeof v._seconds === "number") return v._seconds * 1000; const t = Date.parse(v); if (isFinite(t)) return t; const d = /^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? Date.parse(v + "T12:00:00-07:00") : NaN; return d; };
const firstName = (n) => T(n).split(/\s+/)[0];

// Typed text → plain words, dollar amounts left out.
function cleanText(s) {
  const t = JN.jobNoteHtmlToText(String(s == null ? "" : s));
  return t.replace(MONEY_IN_TEXT, "[$ left out]").replace(/\n{3,}/g, "\n\n").trim();
}

// gc_config/daily_jobs_mail → the settings this run uses. A missing doc is LIVE: Koy, 2026-12-11, after the first
// test email: "Yes, I want them added to the daily email" (Josh, Brady, Justin). mode "test" or "off" in the doc still wins.
function configOf(raw, mail) {
  const c = raw && typeof raw === "object" ? raw : {};
  const m = mail && typeof mail === "object" ? mail : {};
  const mode = MODES.includes(T(c.mode)) ? T(c.mode) : "live";
  const always = Array.isArray(c.always) ? c.always.map(T).filter(Boolean) : DEFAULT_ALWAYS.slice();
  const alwaysTo = (Array.isArray(c.alwaysTo) ? c.alwaysTo : []).map(e => T(e).toLowerCase()).filter(e => EMAIL_RE.test(e));
  const testTo = [T(c.testTo), T(m.soakTo), "koy@homesteadelectric.net"].find(e => EMAIL_RE.test(e));
  return { mode, always, alwaysTo, testTo };
}

const isFinished = (j) => T(j.finishStatus).toLowerCase() === "complete" || parseInt(j.finishStage, 10) === 100;
const isGone = (j) => !!(j.archived || j.deleted || j.archivedAt || j.deletedAt);
const isQuote = (j) => T(j.type).toLowerCase() === "quote";

// One job → { updates: [{ phase, text, by, at }] newest first, status: { text, by, at } | null, statusNotes: [...] }
function entriesOf(j) {
  const updates = [];
  [["rough", j.roughUpdates], ["finish", j.finishUpdates]].forEach(([phase, arr]) => {
    (Array.isArray(arr) ? arr : []).forEach((u) => {
      if (!u || u.deleted) return;
      const text = cleanText(u.text);
      if (!text) return;
      updates.push({ phase, text, by: T(u.addedBy || u.by), at: ms(u.createdAt) || ms(u.date) || 0 });
    });
  });
  updates.sort((a, b) => b.at - a.at);
  const cur = cleanText(j.statusUpdate);
  const status = cur ? { text: cur, by: T(j.statusUpdateBy), at: ms(j.statusUpdateAt) || 0 } : null;
  const statusNotes = (Array.isArray(j.statusUpdateHistory) ? j.statusUpdateHistory : [])
    .map(h => h && { text: cleanText(h.text), by: T(h.by), at: ms(h.at) || 0 })
    .filter(h => h && h.text)
    .sort((a, b) => b.at - a.at);
  return { updates, status, statusNotes };
}

// jobs: [[id, unwrapped job data]]; since: ms of the last email (or null); now: Date
// → { since, news: [row], quiet: [row], empty: [{ jobNo, jobName }], liveCount }
// row = { id, jobNo, jobName, commercial, foreman, status, newStatus: [...], newUpdates: [...], older: [...], lastAt }
function planDigest({ jobs, since, now }) {
  const nowMs = (now instanceof Date ? now : new Date(now || Date.now())).getTime();
  let sinceMs = isFinite(since) && since > 0 ? since : nowMs - 864e5;
  sinceMs = Math.max(sinceMs, nowMs - MAX_LOOKBACK_DAYS * 864e5);
  const news = [], quiet = [], empty = [];
  let liveCount = 0;
  (jobs || []).forEach(([id, j]) => {
    if (!j || typeof j !== "object" || isGone(j) || isQuote(j)) return;
    const jobNo = noOf(j.simproNo || j.jobNumber || j.number);
    const jobName = T(j.name);
    if (!jobNo && !jobName) return;
    const e = entriesOf(j);
    const newUpdates = e.updates.filter(u => u.at > sinceMs);
    const newStatus = e.statusNotes.filter(s => s.at > sinceMs);
    if (e.status && e.status.at > sinceMs && !newStatus.some(s => s.text === e.status.text)) newStatus.unshift(e.status);
    const live = !isFinished(j);
    if (live) liveCount++;
    const row = { id, jobNo, jobName, commercial: T(j.division).toLowerCase() === "commercial", foreman: T(j.foreman) === "Unassigned" ? "" : T(j.foreman),
      status: e.status, newStatus, newUpdates, older: e.updates.filter(u => u.at <= sinceMs), lastAt: e.updates.length ? e.updates[0].at : 0 };
    if (newUpdates.length || newStatus.length) news.push(row);
    else if (!live) return;
    else if (e.status || e.updates.length) quiet.push(row);
    else empty.push({ jobNo, jobName });
  });
  const num = (r) => parseInt(r.jobNo, 10) || 0;
  const byNo = (a, b) => num(a) - num(b) || a.jobName.localeCompare(b.jobName);
  news.sort(byNo); quiet.sort(byNo); empty.sort(byNo);
  return { since: sinceMs, news, quiet, empty, liveCount };
}

// Koy, 2026-12-11: "I want everything to go to my work email. I don't really look at the other one."
// His copy always goes to his work inbox, whatever address Simpro has for him.
const WORK_INBOX = { "koy wilkinson": "koy@homesteadelectric.net" };
const emailOf = (p) => WORK_INBOX[lc(p && p.name)] || T(p && p.email);

// contacts: teamContacts.buildContacts rows ({ name, email }). Exact full name, else the one contact whose
// first name it is (a shared first name is never guessed).
function personOf(name, contacts) {
  const n = T(name);
  if (!n) return null;
  const rows = (contacts || []).filter(c => c && T(c.name));
  const exact = rows.filter(c => lc(c.name) === lc(n));
  if (exact.length === 1) return exact[0];
  const like = rows.filter(c => sameName(c.name, n));
  return like.length === 1 ? like[0] : null;
}
function recipientsFor(cfg, contacts) {
  const seen = new Set(), to = [], people = [], missing = [];
  (cfg.always || []).forEach((n) => {
    const p = personOf(n, contacts);
    if (!p) { missing.push(`${n}: not one person in Simpro's employee list`); return; }
    const e = emailOf(p).toLowerCase();
    if (!EMAIL_RE.test(e)) { missing.push(`${T(p.name)}: no email in Simpro`); return; }
    if (!seen.has(e)) { seen.add(e); to.push(e); people.push({ name: T(p.name) }); }
  });
  (cfg.alwaysTo || []).forEach((e) => { if (!seen.has(e)) { seen.add(e); to.push(e); people.push({ name: e }); } });
  return { to, people, missing };
}

// ── The email ────────────────────────────────────────────────────────────────
// Blue family only (Koy: no yellow, no red-and-green, no brown).
const NAVY = "#0E2240", INK = "#16202E", MUTED = "#5E6A7A", LINE = "#E3E8F0", SOFT = "#EEF3FB", BLUE = "#2F5BD9", PALE = "#DCE6FA";
const FONT = "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const TZ = "America/Denver";
const dayLabel = (t) => { const d = new Date(t); return isNaN(d) ? "" : d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: TZ }); };
const longDay = (t) => new Date(t).toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric", timeZone: TZ });
const daysAgo = (t, nowMs) => { if (!t) return ""; const d = Math.floor((nowMs - t) / 864e5); return d <= 0 ? "today" : d === 1 ? "1 day ago" : `${d} days ago`; };
const phaseLabel = (p) => (p === "finish" ? "Finish" : "Rough");
const nl2br = (s) => esc(s).replace(/\n/g, "<br>");
const meta = (bits) => bits.filter(Boolean).join(" · ");

function lineHtml({ tag, text, by, at, fresh }) {
  return `<tr><td style="padding:6px 0;border-top:1px solid ${LINE}">` +
    `<div style="${FONT};font-size:12px;color:${MUTED}">${fresh ? `<span style="display:inline-block;background:${BLUE};color:#fff;border-radius:4px;padding:0 5px;font-weight:800;font-size:10px;letter-spacing:.04em;margin-right:6px">NEW</span>` : ""}${esc(meta([tag, dayLabel(at), firstName(by)]))}</div>` +
    `<div style="${FONT};font-size:14px;line-height:1.45;color:${INK};margin-top:2px">${nl2br(text)}</div></td></tr>`;
}
function jobHtml(r, { olderN, nowMs, isNews }) {
  const older = r.older.slice(0, olderN);
  const moreOlder = r.older.length - older.length;
  const head = `<div style="${FONT};font-size:17px;font-weight:800;color:${NAVY}">${esc(r.jobNo)} ${esc(r.jobName)}` +
    (r.commercial ? ` <span style="font-size:11px;font-weight:700;color:${BLUE};background:${PALE};border-radius:4px;padding:1px 6px;vertical-align:middle">Commercial</span>` : "") + "</div>" +
    `<div style="${FONT};font-size:12px;color:${MUTED};margin-top:1px">${esc(meta([r.foreman ? "Foreman " + r.foreman : "", r.lastAt ? "Last daily update " + daysAgo(r.lastAt, nowMs) : "No daily updates yet"]))}</div>`;
  // Status note: the current one, unless it is in the new list already.
  const curIsNew = r.status && r.newStatus.some(s => s.text === r.status.text && s.at === r.status.at);
  const status = r.status && !curIsNew
    ? `<div style="${FONT};font-size:14px;line-height:1.45;color:${INK};background:${SOFT};border-left:3px solid ${BLUE};border-radius:6px;padding:8px 10px;margin-top:8px"><span style="font-weight:800;color:${NAVY}">Status:</span> ${nl2br(r.status.text)}<div style="font-size:12px;color:${MUTED};margin-top:2px">${esc(meta([dayLabel(r.status.at), firstName(r.status.by)]))}</div></div>` : "";
  const rows = [];
  r.newStatus.forEach(s => rows.push(lineHtml({ tag: "Status note", text: s.text, by: s.by, at: s.at, fresh: true })));
  r.newUpdates.forEach(u => rows.push(lineHtml({ tag: phaseLabel(u.phase) + " update", text: u.text, by: u.by, at: u.at, fresh: true })));
  older.forEach(u => rows.push(lineHtml({ tag: phaseLabel(u.phase) + " update", text: u.text, by: u.by, at: u.at, fresh: false })));
  const more = moreOlder > 0 ? `<div style="${FONT};font-size:12px;color:${MUTED};margin-top:4px">${moreOlder} older update${moreOlder === 1 ? "" : "s"} on the job in Command Center.</div>` : "";
  return `<tr><td style="padding:14px 24px;border-top:1px solid ${LINE}">${head}${status}` +
    (rows.length ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:8px">${rows.join("")}</table>` : "") + more + "</td></tr>";
}
const sectionHtml = (title, sub) => `<tr><td bgcolor="${SOFT}" style="background:${SOFT};padding:10px 24px;border-top:1px solid ${LINE}">` +
  `<div style="${FONT};font-size:13px;font-weight:800;letter-spacing:.06em;text-transform:uppercase;color:${BLUE}">${esc(title)}</div>` +
  (sub ? `<div style="${FONT};font-size:12px;color:${MUTED};margin-top:1px">${esc(sub)}</div>` : "") + "</td></tr>";

function textOf(plan, { olderN, nowMs, rcpt, subject }) {
  const L = [subject, ""];
  const job = (r) => {
    L.push(`${r.jobNo} ${r.jobName}${r.commercial ? " (Commercial)" : ""}${r.foreman ? " · Foreman " + r.foreman : ""}`);
    const curIsNew = r.status && r.newStatus.some(s => s.text === r.status.text && s.at === r.status.at);
    if (r.status && !curIsNew) L.push(`  Status: ${r.status.text.replace(/\n/g, " ")} (${meta([dayLabel(r.status.at), firstName(r.status.by)])})`);
    r.newStatus.forEach(s => L.push(`  NEW status note (${meta([dayLabel(s.at), firstName(s.by)])}): ${s.text.replace(/\n/g, " ")}`));
    r.newUpdates.forEach(u => L.push(`  NEW ${phaseLabel(u.phase)} update (${meta([dayLabel(u.at), firstName(u.by)])}): ${u.text.replace(/\n/g, " ")}`));
    r.older.slice(0, olderN).forEach(u => L.push(`  ${phaseLabel(u.phase)} update (${meta([dayLabel(u.at), firstName(u.by)])}): ${u.text.replace(/\n/g, " ")}`));
    const more = r.older.length - Math.min(olderN, r.older.length);
    if (more > 0) L.push(`  ${more} older update${more === 1 ? "" : "s"} in Command Center.`);
    if (!r.lastAt) L.push("  No daily updates yet.");
    L.push("");
  };
  if (plan.news.length) { L.push(`NEW SINCE ${dayLabel(plan.since).toUpperCase()}`, ""); plan.news.forEach(job); }
  if (plan.quiet.length) { L.push("EVERY OTHER JOB", ""); plan.quiet.forEach(job); }
  if (plan.empty.length) L.push("No status note or daily update yet: " + plan.empty.map(e => `${e.jobNo} ${e.jobName}`).join(", "), "");
  L.push(`No margin or cost figures. To: ${(rcpt.people || []).map(p => firstName(p.name)).join(", ")}.` + ((rcpt.missing || []).length ? ` Not sent: ${rcpt.missing.join("; ")}.` : ""));
  return L.join("\n");
}

// → { subject, html, text, olderN }
function renderDigest(plan, { now, rcpt, logoUrl }) {
  const nowMs = (now instanceof Date ? now : new Date(now || Date.now())).getTime();
  const n = plan.news.length;
  const subject = `Daily job updates: ${longDay(nowMs)}` + (n ? ` (${n} job${n === 1 ? "" : "s"} with news)` : " (no new updates)");
  const who = (rcpt.people || []).map(p => firstName(p.name)).join(", ");
  const missingLine = (rcpt.missing || []).length ? `<br>Not sent: ${esc(rcpt.missing.join("; "))}.` : "";
  const summary = n
    ? `${n} job${n === 1 ? " has" : "s have"} a new daily update or status note since ${dayLabel(plan.since)}. ${plan.liveCount} live jobs in all.`
    : `No new daily updates or status notes since ${dayLabel(plan.since)}. ${plan.liveCount} live jobs in all.`;
  // Koy, 2026-12-11: "throw the homestead logo in". The white logo on the navy header (https only).
  const logo = /^https:\/\/[^\s"'<>]+$/.test(String(logoUrl || "")) ? String(logoUrl) : "";
  const build = (olderN) => {
    const body = [];
    if (n) { body.push(sectionHtml(`New since ${dayLabel(plan.since)}`, "Every new line in full, with the latest older updates under it.")); plan.news.forEach(r => body.push(jobHtml(r, { olderN, nowMs, isNews: true }))); }
    if (plan.quiet.length) { body.push(sectionHtml("Every other job", "Nothing new since the last email: the status note and the latest daily updates.")); plan.quiet.forEach(r => body.push(jobHtml(r, { olderN, nowMs, isNews: false }))); }
    if (plan.empty.length) body.push(`<tr><td style="padding:12px 24px;border-top:1px solid ${LINE}"><div style="${FONT};font-size:13px;color:${MUTED}"><b style="color:${NAVY}">No status note or daily update yet:</b> ${esc(plan.empty.map(e => `${e.jobNo} ${e.jobName}`).join(", "))}</div></td></tr>`);
    return '<!doctype html><html><body style="margin:0;padding:0;background:#E9EEF5">' +
      `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:#E9EEF5">${esc(summary)}</div>` +
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#E9EEF5" style="background:#E9EEF5"><tr><td align="center" style="padding:18px 10px">' +
      '<table role="presentation" width="640" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:640px;background:#ffffff;border-radius:18px;overflow:hidden">' +
      `<tr><td bgcolor="${NAVY}" style="background:${NAVY};padding:18px 24px">` +
      (logo ? `<img src="${esc(logo)}" alt="Homestead Electric" height="46" style="display:block;height:46px;width:auto;border:0;margin:0 0 10px">` : "") +
      `<div style="${FONT};font-size:12px;font-weight:800;letter-spacing:.08em;text-transform:uppercase;color:#A9C1F5">${logo ? "" : "Homestead Electric · "}Daily job updates</div>` +
      `<div style="${FONT};font-size:22px;font-weight:800;color:#ffffff;margin-top:4px">${esc(longDay(nowMs))}</div>` +
      `<div style="${FONT};font-size:14px;line-height:1.45;color:#C9D6F2;margin-top:4px">${esc(summary)}</div>` +
      "</td></tr>" + body.join("") +
      `<tr><td style="padding:16px 24px 22px;border-top:1px solid ${LINE}"><div style="${FONT};font-size:12px;line-height:1.6;color:${MUTED}">` +
      `Daily updates and status notes from Command Center. No margin or cost figures; a dollar amount someone typed shows as [$ left out].` +
      `<br>Sent weekday evenings at 8:00. To: ${esc(who)}.${missingLine}<br>Reply goes to Koy.` +
      "</div></td></tr></table></td></tr></table></body></html>";
  };
  let olderN = OLDER_STEPS[0], html = build(olderN);
  for (const step of OLDER_STEPS.slice(1)) { if (html.length <= MAX_HTML) break; olderN = step; html = build(olderN); }
  return { subject, html, text: textOf(plan, { olderN, nowMs, rcpt, subject }), olderN };
}

// Last check on what is about to leave: no dollar figure anywhere in the words.
const looksSafe = (email) => !DOLLARS.test(email.subject) && !DOLLARS.test(email.text) && !DOLLARS.test(String(email.html).replace(/<[^>]*>/g, " "));

module.exports = { MODES, DEFAULT_ALWAYS, MAX_HTML, configOf, cleanText, entriesOf, planDigest, personOf, emailOf, recipientsFor, renderDigest, looksSafe };
