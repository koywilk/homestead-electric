// coSignedMail.js — the "change order signed" email to the job's foreman and lead, its pure half.
//
// Koy, 2026-12-17 (main channel, relayed): when a change order gets signed, the job's foreman gets an email with the
// CO's task and material lines and estimated time, so the crew knows the new work before they show up. On the plan:
// "Probably the lead too" (foreman AND lead) and, on the preview, "The materials part of the CO is approved should
// just say 3x material, 2x this material, not provide and install". No dollars or cost numbers (no margin or cost
// numbers outside owners/admins).
//
// When: the moment a CO goes from not signed (needs sending / pending / blank) to signed (approved, scheduled or
// converted to a return trip). That is the same edge as the app's "Change Order Approved" push, set by hand in the
// app or by the hourly Simpro check. One email per CO, ever (index.js keeps gc_config/co_signed_mail_log).
//
// Settings: gc_config/co_signed_mail (server-only) { mode: off | test | live, testTo }. A missing doc is LIVE (Koy,
// 2026-12-17: "turn co emails on"); mode "test" sends only to testTo (Koy's work inbox) with "[TEST → who it would reach]".
//
// Pure: no Firebase. scripts/co-signed-mail-test.js runs it under node.
"use strict";

const { escapeHtml: esc } = require("./escapeHtml.js");
const DJ = require("./dailyJobsMail.js");

const MODES = ["off", "test", "live"];
const SIGNED = new Set(["approved", "scheduled", "converted"]);
const UNSIGNED = new Set(["", "needs_sending", "pending"]);
const EMAIL_RE = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[A-Za-z]{2,}$/;
const T = (v) => String(v == null ? "" : v).trim();
const lc = (v) => T(v).toLowerCase();
const TZ = "America/Denver";

// gc_config/co_signed_mail → { mode, testTo }. Missing or unknown mode = live (since Dec 17 PM).
function configOf(raw, mail) {
  const c = raw && typeof raw === "object" ? raw : {};
  const m = mail && typeof mail === "object" ? mail : {};
  // Koy, 2026-12-17 9:27 PM: "Deploy and turn co emails on too". A missing doc is LIVE from then; mode "test" / "off" in the doc still wins.
  const mode = MODES.includes(T(c.mode)) ? T(c.mode) : "live";
  const testTo = [T(c.testTo), T(m.soakTo), "koy@homesteadelectric.net"].find(e => EMAIL_RE.test(e));
  return { mode, testTo };
}

const statusOf = (co) => lc(co && co.coStatus);
const isConverted = (co) => !!(co && (co.convertedToTrip || co.convertedAt)) || statusOf(co) === "converted";
const signedState = (co) => SIGNED.has(statusOf(co)) || isConverted(co);

// before / after changeOrders arrays → [{ co, index, key }] for each CO that just turned signed. Matched by id, else
// by position (the app's own rule for the approved push). A CO that arrives new is skipped: only a change of an
// existing unsigned CO counts, so a restore or a re-save never mails old COs.
function newlySigned(beforeCOs, afterCOs) {
  const B = Array.isArray(beforeCOs) ? beforeCOs : [], A = Array.isArray(afterCOs) ? afterCOs : [];
  const byId = {};
  B.forEach((co) => { if (co && co.id) byId[co.id] = co; });
  const out = [];
  A.forEach((co, i) => {
    if (!co || typeof co !== "object" || co.deleted) return;
    const prev = co.id ? byId[co.id] : B[i];
    if (!prev || (co.id && prev.id !== co.id) || (!co.id && prev.id)) return;
    if (!UNSIGNED.has(statusOf(prev)) || isConverted(prev)) return;
    if (!signedState(co)) return;
    out.push({ co, index: i, key: co.id ? "id_" + String(co.id).replace(/[^A-Za-z0-9_-]/g, "") : "i" + i });
  });
  return out;
}

// CO text (rich or plain) → lines, dollar amounts left out.
function linesOf(s) {
  // A contenteditable line opens with <div> ("first<div>second</div>"): break before it too.
  const raw = String(s == null ? "" : s).replace(/<\s*(div|p|li)\b/gi, "\n<$1");
  return DJ.cleanText(raw).split("\n").map(l => l.replace(/\u00a0/g, " ").trim()).filter(Boolean);
}
// Task lines stay as typed.
const taskLines = (co) => linesOf(co && co.task);
// Material lines: quantity and item only ("3x wafer lights"). The bullet and "Provide and Install" come off; a plain
// leading number becomes "3x"; a line with no number stays as typed (a count is never made up).
function materialLines(co) {
  return linesOf(co && co.material).map((l) => {
    let t = l.replace(/^[-–•*·]+\s*/, "");
    t = t.replace(/^(provide\s*(and|&)\s*install|p\s*&\s*i|install|provide)\b[\s:,-]*/i, "");
    // "3x item", "3 x item", "(3) item", "3 pcs item" → "3x item"; "3 item" too, unless the number is a size
    // ("4 inch cans", "12/2 wire", "20A breaker" stay as typed).
    const m = t.match(/^\(?(\d+)\)?\s*(?:x|qty|pcs?|ea)\b\.?\s*(.+)$/i)
      || t.match(/^\(?(\d+)\)?\s+(?!(?:inch|in|ft|foot|feet|amp|amps|a|v|volt|gauge|ga|awg|mm|cm|%)\b|["'\u201d\u2019])(.+)$/i);
    if (m && m[2]) t = `${m[1]}x ${m[2].replace(/^[-:]\s*/, "")}`;
    return t.trim();
  }).filter(Boolean);
}

const jobNoOf = (j) => T(j && (j.simproNo || j.jobNumber || j.number)).replace(/^#/, "");
const realName = (n) => { const t = T(n); return t && lc(t) !== "unassigned" ? t : ""; };

// The job's foreman and lead, matched to Simpro's employee list (dailyJobsMail.personOf: full name, or a first name
// only one person has). → { to, people, missing }
function recipientsFor(job, contacts) {
  const seen = new Set(), to = [], people = [], missing = [];
  [["Foreman", job && job.foreman], ["Lead", job && job.lead]].forEach(([role, n]) => {
    const name = realName(n);
    if (!name) return;
    const p = DJ.personOf(name, contacts);
    if (!p) { missing.push(`${role} ${name}: not one person in Simpro's employee list`); return; }
    const e = lc(DJ.emailOf(p));
    if (!EMAIL_RE.test(e)) { missing.push(`${role} ${T(p.name)}: no email in Simpro`); return; }
    if (!seen.has(e)) { seen.add(e); to.push(e); people.push({ name: T(p.name), role }); }
  });
  return { to, people, missing };
}

// ── The email ────────────────────────────────────────────────────────────────
// Blue family only (Koy: no yellow, no red-and-green, no brown). Same look as the 8 PM email.
const NAVY = "#0E2240", INK = "#16202E", MUTED = "#5E6A7A", LINE = "#E3E8F0", SOFT = "#EEF3FB", BLUE = "#2F5BD9";
const FONT = "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const dayLabel = (t) => new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: TZ });

// → { subject, html, text, preheader }
function renderEmail({ job, co, index, jobId, origin, logoUrl, now, rcpt }) {
  const nowMs = (now instanceof Date ? now : new Date(now || Date.now())).getTime();
  const jobNo = jobNoOf(job), jobName = T(job && job.name);
  const jobLabel = [jobNo, jobName].filter(Boolean).join(" · ");
  const coNo = index + 1;
  const title = DJ.cleanText(co && co.desc).replace(/\s+/g, " ").trim();
  const time = DJ.cleanText(co && co.time).replace(/\s+/g, " ").trim();
  const quote = T(co && co.quoteNumber).replace(/[^\w-]/g, "");
  const tasks = taskLines(co), mats = materialLines(co);
  const subject = `CO #${coNo} signed: ${jobNo} ${jobName}`.trim();
  const preheader = `${title || "Change order"}${time ? " · est. " + time : ""}`;
  const base = /^https:\/\/[^\s"'<>]+$/.test(T(origin)) ? T(origin).replace(/\/+$/, "") : "https://app.homesteadelectric.net";
  const link = `${base}/?jobId=${encodeURIComponent(T(jobId))}&section=${encodeURIComponent("Change Orders")}`;
  const logo = /^https:\/\/[^\s"'<>]+$/.test(T(logoUrl)) ? T(logoUrl) : "";
  const who = (rcpt && rcpt.people || []).map(p => p.name).join(" and ");

  const fact = (label, value) => value ? `<td valign="top" style="padding:8px 12px;background:${SOFT};border-radius:8px">` +
    `<div style="${FONT};font-size:12px;color:${MUTED}">${esc(label)}</div><div style="${FONT};font-size:17px;font-weight:800;color:${NAVY}">${esc(value)}</div></td>` : "";
  const facts = [fact("Est. time", time), fact("Quote", quote ? "#" + quote : ""), fact("Signed", dayLabel(nowMs))].filter(Boolean);
  const block = (label, lines, none) => `<tr><td style="padding:14px 24px 0">` +
    `<div style="${FONT};font-size:13px;font-weight:800;color:${BLUE}">${esc(label)}</div>` +
    `<div style="${FONT};font-size:15px;line-height:1.55;color:${INK};margin-top:4px">${lines.length ? lines.map(esc).join("<br>") : `<span style="color:${MUTED}">${esc(none)}</span>`}</div></td></tr>`;

  const html = '<!doctype html><html><body style="margin:0;padding:0;background:#E9EEF5">' +
    `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:#E9EEF5">${esc(preheader)}</div>` +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#E9EEF5" style="background:#E9EEF5"><tr><td align="center" style="padding:18px 10px">' +
    '<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background:#ffffff;border-radius:18px;overflow:hidden">' +
    `<tr><td bgcolor="${NAVY}" style="background:${NAVY};padding:18px 24px">` +
    (logo ? `<img src="${esc(logo)}" alt="Homestead Electric" height="40" style="display:block;height:40px;width:auto;border:0;margin:0 0 10px">` : "") +
    `<div style="${FONT};font-size:12px;font-weight:800;letter-spacing:.08em;text-transform:uppercase;color:#A9C1F5">${logo ? "" : "Homestead Electric · "}Change order signed</div>` +
    `<div style="${FONT};font-size:22px;font-weight:800;color:#ffffff;margin-top:4px">${esc(jobLabel)}</div>` +
    `<div style="${FONT};font-size:15px;line-height:1.45;color:#C9D6F2;margin-top:4px">CO #${coNo}${title ? " · " + esc(title) : ""}</div>` +
    "</td></tr>" +
    (facts.length ? `<tr><td style="padding:16px 24px 0"><table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%"><tr>${facts.join('<td width="8"></td>')}</tr></table></td></tr>` : "") +
    block("Task", tasks, "No task lines on the CO yet.") +
    block("Material", mats, "No material lines on the CO yet.") +
    `<tr><td style="padding:18px 24px 4px"><a href="${esc(link)}" style="display:inline-block;background:${BLUE};color:#ffffff;text-decoration:none;${FONT};font-size:15px;font-weight:700;padding:12px 18px;border-radius:8px">Open CO #${coNo} in Command Center</a></td></tr>` +
    `<tr><td style="padding:14px 24px 22px"><div style="${FONT};font-size:12px;line-height:1.6;color:${MUTED};border-top:1px solid ${LINE};padding-top:12px">` +
    `Sent to the foreman and lead on ${esc(jobNo || jobName)}${who ? " (" + esc(who) + ")" : ""}. No cost figures; a dollar amount someone typed shows as [$ left out]. Reply goes to Koy.` +
    "</div></td></tr></table></td></tr></table></body></html>";

  const text = [subject, "", `${jobLabel}`, `CO #${coNo}${title ? " · " + title : ""}`,
    [time ? "Est. time: " + time : "", quote ? "Quote #" + quote : "", "Signed " + dayLabel(nowMs)].filter(Boolean).join(" · "), "",
    "TASK", ...(tasks.length ? tasks : ["No task lines on the CO yet."]), "",
    "MATERIAL", ...(mats.length ? mats : ["No material lines on the CO yet."]), "",
    `Open it: ${link}`, "", `Sent to the foreman and lead${who ? " (" + who + ")" : ""}. No cost figures. Reply goes to Koy.`].join("\n");
  return { subject, html, text, preheader };
}

module.exports = { MODES, configOf, newlySigned, taskLines, materialLines, recipientsFor, renderEmail, looksSafe: DJ.looksSafe, jobNoOf };
