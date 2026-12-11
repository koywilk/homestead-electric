// marginWatchMail.js — the nightly Margin Watch email, its pure half (v788).
//
// Koy, 2026-12-10 (margin-tracker): "Set up a nightly email to me Josh Brady and the foreman and lead
// of the job for any job in margin watch with the report", then "I approve the auto send."
//
// What counts as "on the watch": the app keeps no watch list. The margin-tracker routine files one
// report per watched job in the Claude tab's Reports (claude_reports, type "margin", title
// "<job no> <name>: Margin Watch") and refreshes it. So a job is on the watch when:
//   • it has a Margin Watch report (type margin, "Margin Watch" in the title), not archived,
//     updated in the last FRESH_DAYS days
//   • its Command Center job is live (not archived / deleted)
//   • Simpro's stage (settings/simproTotals) isn't Invoiced / Complete / Archived (a job leaves the
//     watch when Simpro moves it to Invoiced; an unknown stage keeps it)
// One email per job, only when there is a version of its report the email hasn't sent yet, so an
// unchanged report never goes out twice.
//
// Money guard (Koy's standing rule: margin % and hours are fine for foremen, never dollars or cost
// figures outside the owners and admins):
//   • an owners-only report never goes out at all, nor one with sharing turned off
//   • a report the foreman cut would trim (any dollar sign, USD, or money word with an amount) is
//     skipped whole, not trimmed, so nobody gets a half report; the run record says why
//   • the finished email text is checked again before it is sent
//
// Pure: no Firebase. scripts/margin-watch-mail-test.js runs it under node.
"use strict";

const R = require("./duetWrites/reports.js");
const MD = require("./reportMd.js");
const { escapeHtml: esc } = require("./escapeHtml.js");

const FRESH_DAYS = 7;
const WATCH_TITLE = /margin\s+watch/i;
const OFF_STAGES = /^(invoiced|complete|completed|archived|closed)$/i;
const MODES = ["off", "test", "live"];
const DEFAULT_ALWAYS = ["Koy", "Josh", "Brady"];
const EMAIL_RE = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[A-Za-z]{2,}$/;
const DOLLARS = /(\$\s?-?\d)|(\bUSD\s?\d)/i;

const T = (v) => String(v == null ? "" : v).trim();
const lc = (v) => T(v).toLowerCase().replace(/\s+/g, " ");
// Same rule as the rest of the app: "Koy" matches "Koy Wilkinson", never part of a word.
const sameName = (a, b) => { const x = lc(a), y = lc(b); return !!x && !!y && (x === y || x.startsWith(y + " ") || y.startsWith(x + " ")); };
const noOf = (v) => T(v).replace(/^#/, "");

// gc_config/margin_watch_mail → the settings this run uses. A missing doc is test mode.
function configOf(raw, mail) {
  const c = raw && typeof raw === "object" ? raw : {};
  const m = mail && typeof mail === "object" ? mail : {};
  const mode = MODES.includes(T(c.mode)) ? T(c.mode) : "test";
  const always = Array.isArray(c.always) ? c.always.map(T).filter(Boolean) : DEFAULT_ALWAYS.slice();
  const alwaysTo = (Array.isArray(c.alwaysTo) ? c.alwaysTo : []).map(e => T(e).toLowerCase()).filter(e => EMAIL_RE.test(e));
  const testTo = [T(c.testTo), T(m.soakTo), "koy@homesteadelectric.net"].find(e => EMAIL_RE.test(e));
  return { mode, always, alwaysTo, testTo };
}

// reports:   [[id, claude_reports doc]]
// jobsById:  { [jobId]: unwrapped job ({ name, simproNo, foreman, lead, archived, ... }) or null }
// stageByNo: { [simproNo]: "Progress" | "Invoiced" | ... } (settings/simproTotals byNo[n].stage)
// sent:      { [reportId]: version already emailed }
// → { send: [{ id, report, job }], skipped: [{ jobNo, jobName, why }] }
function pickWatched({ reports, jobsById, stageByNo, sent, now }) {
  const nowMs = (now instanceof Date ? now : new Date(now || Date.now())).getTime();
  const fresh = (iso) => { const t = Date.parse(iso || ""); return isFinite(t) && nowMs - t <= FRESH_DAYS * 864e5; };
  const newest = new Map();
  (reports || []).forEach(([id, r]) => {
    if (!r || r.type !== "margin" || !WATCH_TITLE.test(T(r.title)) || r.archived) return;
    if (!fresh(r.updatedAt || r.filedAt)) return;
    const key = T(r.jobId) || noOf(r.jobNo);
    const prev = newest.get(key);
    if (!prev || T(r.updatedAt) > T(prev.report.updatedAt)) newest.set(key, { id, report: r });
  });
  const send = [], skipped = [];
  for (const { id, report } of newest.values()) {
    const job = (jobsById || {})[T(report.jobId)] || null;
    const jobNo = noOf((job && job.simproNo) || report.jobNo);
    const jobName = T((job && job.name) || report.jobName);
    const skip = (why) => skipped.push({ jobNo, jobName, why, id });
    if (!job) { skip("no Command Center job"); continue; }
    if (job.archived || job.deleted || job.archivedAt) { skip("job archived"); continue; }
    if (OFF_STAGES.test(T((stageByNo || {})[jobNo]))) { skip(`off the watch (Simpro: ${T(stageByNo[jobNo])})`); continue; }
    if (report.ownersOnly) { skip("owners-only report, never emailed"); continue; }
    if (report.shareOff) { skip("sharing is off on this report"); continue; }
    if (DOLLARS.test(T(report.title)) || R.foremanSafe(report.content).cut > 0) { skip("report has a dollar or cost line, not emailed"); continue; }
    if ((sent || {})[id] === (report.version || 1)) continue;   // already sent this version: quiet
    send.push({ id, report, job });
  }
  const num = (x) => parseInt(noOf(x.job.simproNo || x.report.jobNo), 10) || 0;
  send.sort((a, b) => num(a) - num(b));
  return { send, skipped };
}

// v788b (Koy, 2026-12-11, on the Ashcraft email line "labor at the crew's real cost per hour, about 25% under
// the quoted rate": "Cut that line"): foremen and leads never see how the crew's labor cost compares to what we
// price labor at. Their copy drops any part of a line that talks about the crew's real / hourly labor cost or the
// quoted / priced rate: a "( ... )" aside that says it goes on its own, a line that still says it goes whole.
// The owners' copy (Koy, Josh, Brady) keeps it. Leaving too much out is the safe side.
const RATE = /\b(?:real|actual|true)\s+(?:hourly\s+)?(?:labor\s+)?(?:cost|rate)s?\b|\bcosts?\s+(?:per|an?)\s+(?:hour|hr)\b|\bhourly\s+(?:cost|rate|price|wage)s?\b|\b(?:quoted|priced|bid|billing|billed|sell(?:ing)?)\s+(?:labor\s+)?rates?\b|\blabor\s+(?:cost|rate)s?\b|\brates?\s+(?:per|an?)\s+(?:hour|hr)\b|\bper[-\s]hour\s+(?:cost|rate|price)\b|\bwhat\s+we\s+(?:price|charge|bill)\b/i;
function crewCopy(md) {
  const out = [];
  let cut = 0;
  String(md == null ? "" : md).replace(/\r\n?/g, "\n").split("\n").forEach((l) => {
    let x = l.replace(/\s*\(([^()]*)\)/g, (m, inner) => (RATE.test(inner) ? (cut++, "") : m));
    if (RATE.test(x)) { cut++; return; }
    out.push(x);
  });
  return { content: out.join("\n").replace(/\n{3,}/g, "\n\n").trim(), cut };
}

// Koy, 2026-12-11: "I want everything to go to my work email. I don't really look at the other one."
// His copy always goes to his work inbox, whatever address Simpro has for him.
const WORK_INBOX = { "koy wilkinson": "koy@homesteadelectric.net" };
const emailOf = (p) => WORK_INBOX[lc(p && p.name)] || T(p && p.email);

// contacts: teamContacts.buildContacts rows ({ name, email, title }).
// One person by name: an exact full name, else the one contact whose first name it is
// (a shared first name is never guessed).
function personOf(name, contacts) {
  const n = T(name);
  if (!n) return null;
  const rows = (contacts || []).filter(c => c && T(c.name));
  const exact = rows.filter(c => lc(c.name) === lc(n));
  if (exact.length === 1) return exact[0];
  const like = rows.filter(c => sameName(c.name, n));
  return like.length === 1 ? like[0] : null;
}

// → { owners: { to, people }, crew: { to, people }, missing: [lines], to, people }
// owners = the "always" list (full copy); crew = the job's foreman and lead (crew copy). Someone in both
// (Koy running a job) is an owner. to / people = everyone, owners first.
function recipientsFor(job, cfg, contacts) {
  const seen = new Set(), missing = [];
  const owners = { to: [], people: [] }, crew = { to: [], people: [] };
  const add = (grp, email, name, role) => {
    const e = T(email).toLowerCase();
    if (!EMAIL_RE.test(e)) return false;
    if (!seen.has(e)) { seen.add(e); grp.to.push(e); grp.people.push({ name, role }); }
    return true;
  };
  (cfg.always || []).forEach(n => {
    const p = personOf(n, contacts);
    if (!p) missing.push(`${n}: not one person in Simpro's employee list`);
    else if (!add(owners, emailOf(p), T(p.name), "")) missing.push(`${T(p.name)}: no email in Simpro`);
  });
  (cfg.alwaysTo || []).forEach(e => add(owners, e, e, ""));
  [["foreman", job && job.foreman], ["lead", job && job.lead]].forEach(([role, name]) => {
    if (!T(name)) { missing.push(`no ${role} on the job card`); return; }
    const p = personOf(name, contacts);
    if (!p) { missing.push(`${role} ${T(name)}: not on the team list`); return; }
    if (!add(crew, emailOf(p), T(p.name), role)) missing.push(`${role} ${T(p.name)}: no email in Simpro`);
  });
  return { owners, crew, missing, to: owners.to.concat(crew.to), people: owners.people.concat(crew.people) };
}

// ── The email ────────────────────────────────────────────────────────────────
const NAVY = "#0E2240", INK = "#16202E", MUTED = "#5E6A7A", LINE = "#E3E8F0", SOFT = "#EEF3FB", BLUE = "#2F5BD9";
const FONT = "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const runsHtml = (rs) => (rs || []).map(r => r.b ? `<b style="color:${INK}">${esc(r.text)}</b>` : esc(r.text)).join("");
const plain = (rs) => (rs || []).map(r => r.text).join("");
function blockHtml(b) {
  const p = `${FONT};font-size:15px;line-height:1.5;color:${INK}`;
  if (b.t === "h") return `<div style="${FONT};font-size:${b.level === 1 ? 18 : 16}px;font-weight:800;color:${NAVY};margin:18px 0 6px">${runsHtml(b.runs)}</div>`;
  if (b.t === "p") return `<div style="${p};margin:8px 0">${runsHtml(b.runs)}</div>`;
  if (b.t === "ul" || b.t === "ol") {
    const tag = b.t;
    return `<${tag} style="${p};margin:6px 0 10px;padding-left:22px">` + b.items.map(it => `<li style="margin:3px 0">${runsHtml(it)}</li>`).join("") + `</${tag}>`;
  }
  if (b.t === "table") {
    const cell = (rs, head) => `<td style="${FONT};font-size:14px;padding:7px 9px;border-bottom:1px solid ${LINE};color:${INK}${head ? `;font-weight:800;background:${SOFT}` : ""}">${runsHtml(rs)}</td>`;
    return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid ${LINE};border-radius:10px;margin:8px 0 12px">` +
      `<tr>${b.head.map(c => cell(c, true)).join("")}</tr>` + b.rows.map(r => `<tr>${r.map(c => cell(c, false)).join("")}</tr>`).join("") + "</table>";
  }
  return "";
}
const shortDate = (iso) => { const d = new Date(iso || ""); return isNaN(d) ? "" : d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/Denver" }); };
const firstName = (n) => T(n).split(/\s+/)[0];

// → { subject, html, text }
function renderEmail({ report, job, rcpt, content }) {
  const md0 = content != null ? String(content) : String(report.content || "");
  const jobNo = noOf((job && job.simproNo) || report.jobNo);
  const jobName = T((job && job.name) || report.jobName);
  const when = shortDate(report.updatedAt || report.filedAt);
  const blocks = MD.parseReportMd(md0);
  // Drop a first line (heading or short bold line) that only repeats the job and title: the header has them.
  if (blocks[0] && (blocks[0].t === "h" || blocks[0].t === "p")) {
    const h = plain(blocks[0].runs).toLowerCase();
    if (h.length < 90 && WATCH_TITLE.test(h)) blocks.shift();
  }
  const subject = `Margin Watch: ${jobNo} ${jobName}${when ? ` (${when})` : ""}`;
  const who = (rcpt.people || []).map(p => firstName(p.name) + (p.role ? ` (${p.role})` : "")).join(", ");
  const missingLine = (rcpt.missing || []).length ? `<br>Not sent: ${esc(rcpt.missing.join("; "))}.` : "";
  const html = '<!doctype html><html><body style="margin:0;padding:0;background:#E9EEF5">' +
    `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:#E9EEF5">${esc(plain((blocks.find(b => b.t === "p" || b.t === "ul") || { runs: [] }).runs || []).slice(0, 140))}</div>` +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#E9EEF5" style="background:#E9EEF5"><tr><td align="center" style="padding:18px 10px">' +
    '<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background:#ffffff;border-radius:18px;overflow:hidden">' +
    `<tr><td bgcolor="${NAVY}" style="background:${NAVY};padding:18px 24px">` +
    `<div style="${FONT};font-size:12px;font-weight:800;letter-spacing:.08em;text-transform:uppercase;color:#A9C1F5">Homestead Electric · Margin Watch</div>` +
    `<div style="${FONT};font-size:22px;font-weight:800;color:#ffffff;margin-top:4px">${esc(jobNo)} ${esc(jobName)}</div>` +
    (when ? `<div style="${FONT};font-size:13px;color:#C9D6F2;margin-top:2px">Report from ${esc(when)}</div>` : "") +
    "</td></tr>" +
    `<tr><td style="padding:14px 24px 6px">${blocks.map(blockHtml).join("")}</td></tr>` +
    `<tr><td style="padding:16px 24px 22px;border-top:1px solid ${LINE}"><div style="${FONT};font-size:12px;line-height:1.6;color:${MUTED}">` +
    `Margin % and hours only. Sent each night a job on the margin watch has a new report.<br>To: ${esc(who)}.${missingLine}<br>Reply goes to Koy.` +
    "</div></td></tr></table></td></tr></table></body></html>";
  // Plain-text part: the same report, the repeated first line left out, under the subject.
  const md = md0.replace(/^\s*[^\n]{0,90}margin\s+watch[^\n]*\n/i, "");
  const body = MD.reportToText(md, { jobNo, jobName, title: report.title }, "text").split("\n").slice(1).join("\n").trim();
  const text = subject + "\n\n" + body +
    `\n\nMargin % and hours only. To: ${who}.` + ((rcpt.missing || []).length ? ` Not sent: ${rcpt.missing.join("; ")}.` : "");
  return { subject, html, text };
}

// → [{ who: "all" | "owners" | "crew", to, people, email }] — one email to everyone when the crew copy is the
// same as the report, else a full copy to the owners and the crew copy to the foreman and lead.
// A crew email that still reads as a labor-rate comparison is never built (refused: true).
function emailsFor({ report, job, rcpt }) {
  const cc = crewCopy(report.content);
  if (!cc.cut) return [{ who: "all", to: rcpt.to, people: rcpt.people, email: renderEmail({ report, job, rcpt: { people: rcpt.people, missing: rcpt.missing } }) }];
  const out = [];
  if (rcpt.owners.to.length) out.push({ who: "owners", to: rcpt.owners.to, people: rcpt.owners.people,
    email: renderEmail({ report, job, rcpt: { people: rcpt.owners.people, missing: rcpt.missing } }) });
  if (rcpt.crew.to.length) {
    const email = renderEmail({ report, job, rcpt: { people: rcpt.crew.people, missing: [] }, content: cc.content });
    out.push({ who: "crew", to: rcpt.crew.to, people: rcpt.crew.people, email, refused: RATE.test(email.text) || RATE.test(email.subject) });
  }
  return out;
}

// Last check on what is about to leave: no dollar sign or USD anywhere in the words.
const looksSafe = (email) => !DOLLARS.test(email.subject) && !DOLLARS.test(email.text) && !DOLLARS.test(String(email.html).replace(/<[^>]*>/g, " "));

module.exports = { FRESH_DAYS, MODES, DEFAULT_ALWAYS, RATE, configOf, pickWatched, personOf, recipientsFor, crewCopy, emailsFor, renderEmail, looksSafe };
