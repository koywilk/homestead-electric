"use strict";
// v816 (Koy 2026-12-18: "this is like a main hub for the portal ... Email, what emails
// went out, what didn't, what didn't work, what worked, what's coming in, who broke an
// email, everything about portal, everything about the link, what link is broken, what
// logo is broken. Everything in its own tab on the dashboard", then "Build it").
// Pure helpers behind the dashboard's Portals section (gcPortalHub callable) and the
// mail log every contractor email now writes (gc_mail_log). No Firestore, no fetch:
// tested verbatim by scripts/portal-hub-test.js.

const OUR_DOMAINS = ["homesteadelectric.net", "homesteadelectric.cc"];
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const s = (v, n) => String(v == null ? "" : v).slice(0, n || 200);
const lc = (v) => String(v == null ? "" : v).trim().toLowerCase();

// Resend's created_at ("2026-12-18 17:15:15.562+00") and our ISO strings, as ms.
function timeMs(v) {
  if (!v) return 0;
  const t = Date.parse(String(v).replace(" ", "T").replace(/\+00$/, "Z"));
  return isNaN(t) ? 0 : t;
}

function isOurs(addr) {
  const a = lc(addr);
  const at = a.lastIndexOf("@");
  return at > 0 && OUR_DOMAINS.indexOf(a.slice(at + 1)) !== -1;
}

// What kind of email it is, from its subject (the senders' own subject lines).
function kindOf(subject) {
  const x = String(subject || "");
  if (/^\[(TEST|SOAK)\b/i.test(x)) return "test";
  if (/your (job|design) portal$/i.test(x)) return "invite";
  if (/ — (\d+ things? needs? you|updates on your projects today|your projects with Homestead Electric|your jobs today)$/i.test(x)) return "daily";
  if (/^Margin Watch:/i.test(x)) return "margin";
  if (/^Daily job updates:/i.test(x) || /^Plans today:/i.test(x)) return "office";
  if (/^CO #?\d* ?signed/i.test(x)) return "co";
  return "alert";
}

// Who an outside email went to: every contact on every link, by address.
// Returns Map(address → { label, name, token, audience }).
function contactIndex(links) {
  const m = new Map();
  (Array.isArray(links) ? links : []).forEach((l) => {
    if (!l || l.revoked === true) return;
    (Array.isArray(l.contacts) ? l.contacts : []).forEach((c) => {
      const a = lc(c && c.emailAddr);
      if (!EMAIL_RE.test(a) || m.has(a)) return;
      m.set(a, { label: s(l.label || l.gc, 80), name: s(c.name, 60), token: s(l.token, 80), audience: l.audience === "designer" ? "designer" : "builder" });
    });
  });
  return m;
}

// One email row for the hub, from a Resend list item (or our own log entry).
// group: "outside" (a GC or designer), "team" (our own people), "test".
function emailRow(e, idx) {
  const to = [].concat(e && e.to ? e.to : []).map((a) => s(a, 120)).filter(Boolean).slice(0, 12);
  const subject = s(e && e.subject, 200);
  const kind = kindOf(subject);
  const outside = to.filter((a) => !isOurs(a));
  const group = kind === "test" ? "test" : outside.length ? "outside" : "team";
  const who = outside.map((a) => (idx && idx.get(lc(a))) || null);
  const hit = who.find(Boolean) || null;
  const names = who.filter(Boolean).map((w) => w.name).filter(Boolean);
  const domains = outside.filter((a, i) => !who[i]).map((a) => a.slice(a.lastIndexOf("@") + 1));
  return {
    id: s(e && e.id, 64),
    at: timeMs(e && (e.created_at || e.at)),
    subject, kind, group,
    label: hit ? hit.label : (domains[0] || (group === "team" ? "Homestead team" : "")),
    names: [...new Set(names)].slice(0, 6),
    count: to.length,
    event: s(e && (e.last_event || e.event), 30) || "sent",
    token: hit ? hit.token : "",
  };
}

// Emails that went to the same people with the same subject within 2 minutes
// (the drain once sent a return-trip alert twice, 0.3 s apart). Returns the
// ids of the extra copies, so the hub can say "Sent twice".
function duplicateIds(rows) {
  const out = new Set();
  const seen = new Map();
  (Array.isArray(rows) ? rows : []).slice().sort((a, b) => a.at - b.at).forEach((r) => {
    if (!r || !r.at) return;
    const key = r.subject + "|" + r.label + "|" + r.names.join(",") + "|" + r.count;
    const prev = seen.get(key);
    if (prev && r.at - prev.at <= 120000) { out.add(r.id); out.add(prev.id); }
    seen.set(key, r);
  });
  return out;
}

// Bucket a Resend last_event for the tiles.
function eventBucket(ev) {
  const e = lc(ev);
  if (e === "bounced" || e === "complained" || e === "failed" || e === "suppressed") return "bad";
  if (e === "opened" || e === "clicked") return "opened";
  if (e === "delivered") return "delivered";
  if (e === "delivery_delayed") return "delayed";
  return "sent";
}

// Contacts on a link who get its emails (c.email !== false, a real address).
function emailableContacts(link) {
  return (Array.isArray(link && link.contacts) ? link.contacts : [])
    .filter((c) => c && c.email !== false && EMAIL_RE.test(lc(c.emailAddr)));
}

// What is wrong with one link, in plain words. mirror = { exists, jobCount };
// logo = { url, check: "ok" | "broken" | "", reportedBrokenAt, reportedOkAt }.
function linkIssues(link, mirror, logo) {
  const out = [];
  if (!link || link.revoked === true) return out;
  const m = mirror || {};
  if (!link.portalId || m.exists === false) out.push({ key: "nopage", text: "Portal page not built" });
  else if (link.kind === "super") {
    if (!(Array.isArray(link.jobIdsView) && link.jobIdsView.length)) out.push({ key: "nojobs", text: "Shows no jobs" });
  } else if (m.exists && !(Number(m.jobCount) > 0)) out.push({ key: "nojobs", text: "Shows no jobs" });
  if (link.kind !== "super" && !emailableContacts(link).length) out.push({ key: "nocontact", text: "Nobody on the link to email" });
  const lg = logo || {};
  const reportedBroken = timeMs(lg.reportedBrokenAt) > timeMs(lg.reportedOkAt);
  if (lg.url && (lg.check === "broken" || reportedBroken)) out.push({ key: "logo", text: lg.check === "broken" ? "Logo won't load" : "Logo failed on a phone" });
  return out;
}

// Logo state for the Broken links and logos tab.
function logoState(logo) {
  const lg = logo || {};
  if (!lg.url) return "none";
  if (lg.check === "broken") return "broken";
  if (timeMs(lg.reportedBrokenAt) > timeMs(lg.reportedOkAt)) return "broken";
  if (lg.check === "ok" || lg.reportedOkAt) return "ok";
  return "unchecked";
}

// A logo check answer: an https image that loaded is ok, anything else is broken.
function logoCheckOf(status, contentType) {
  return Number(status) >= 200 && Number(status) < 300 && /^image\//i.test(String(contentType || "")) ? "ok" : "broken";
}

// The next logo report state on gc_link_opens/{token} (the portal page says a logo
// loaded or failed). null = nothing to write (same state within 6 hours).
function nextLogoReport(prev, ok, url, nowIso) {
  const p = prev && typeof prev === "object" ? prev : {};
  const field = ok ? "logoOkAt" : "logoBrokenAt";
  const last = timeMs(p[field]);
  const now = timeMs(nowIso);
  const sameUrl = String(p.logoUrl || "") === String(url || "");
  if (sameUrl && last && now - last < 6 * 3600000) return null;
  return { [field]: nowIso, logoUrl: s(url, 700) };
}

// One gc_mail_log entry (what every contractor send, failure and skip writes).
function mailLogEntry(x) {
  const o = x && typeof x === "object" ? x : {};
  const status = ["sent", "failed", "not_sent"].indexOf(o.status) !== -1 ? o.status : "sent";
  return {
    at: s(o.at, 40) || new Date().toISOString(),
    status,
    kind: s(o.kind, 20) || kindOf(o.subject),
    to: [].concat(o.to || []).map((a) => s(a, 120)).filter(Boolean).slice(0, 12),
    subject: s(o.subject, 200),
    label: s(o.label, 80),
    token: s(o.token, 80),
    portalId: s(o.portalId, 80),
    resendId: s(o.resendId, 64),
    reason: s(o.reason, 300),
  };
}

// ── v817 Coming in (Koy 2026-12-21: "theres been plans uploaded and requests made etc
// that dont show up here"). Since v802 a portal request lands on its job by itself and is
// "applied" the moment it arrives, so a list of status "new" is almost always empty. The hub
// gets EVERY request instead, handled or not, with what became of it. An allowlist: never the
// link token, the portal id, an email, a phone number or a proposed contact.
function incomingRow(id, r, job) {
  const x = r && typeof r === "object" ? r : {};
  const j = job && typeof job === "object" ? job : {};
  const auto = x.auto && typeof x.auto === "object" ? x.auto : {};
  const quoteNo = /^\d{1,9}$/.test(String(x.quoteNo || "")) && !(x.carriedAt || x.fromQuote) ? String(x.quoteNo) : "";
  return {
    id: s(id, 64), type: s(x.type, 20), jobId: s(x.jobId, 64),
    jobName: s(x.jobName || j.name, 80), simproNo: s(x.simproNo || j.simproNo, 20).replace(/^#/, ""), quoteNo,
    gcLabel: s(x.gcLabel, 80), by: s(x.by, 60), audience: x.audience === "designer" ? "designer" : "",
    text: s(x.text, 600), date: s(x.date, 40), timeNote: s(x.timeNote, 40),
    inspWhich: s(x.inspWhich, 10), inspResult: s(x.inspResult, 12),
    fileName: s(x.fileName, 200), fileUrl: /^https:\/\//.test(String(x.fileUrl || "")) ? s(x.fileUrl, 500) : "",
    attachments: (Array.isArray(x.attachments) ? x.attachments : []).slice(0, 10)
      .filter((a) => a && /^https:\/\//.test(String(a.url || ""))).map((a) => ({ name: s(a.name, 120) || "file", url: s(a.url, 700) })),
    status: ["applied", "dismissed"].indexOf(x.status) !== -1 ? x.status : "new",
    createdAt: s(x.createdAt, 40), handledBy: s(x.handledBy, 60), handledAt: s(x.handledAt, 40), reply: s(x.reply, 300),
    landedAt: s(auto.landedAt, 40), autoSummary: s(auto.summary, 300), autoUndoneAt: s(auto.undoneAt, 40), autoWhy: s(x.autoWhy, 300),
    // v818: our own marks, and whether the sender has a portal to see "Seen" on (a FieldInk
    // contractor-link markup has none). A yes / no, never the token.
    seenAt: s(x.seenAt, 40), seenBy: s(x.seenBy, 60), clearedAt: s(x.clearedAt, 40), clearedBy: s(x.clearedBy, 60), hasPortal: !!x.token,
  };
}
// "Something's not working" / "An idea" from a portal (gc_feedback). It already went to
// Koy's Needs you list, so it never waits here.
function feedbackRow(id, r) {
  const x = r && typeof r === "object" ? r : {};
  return { ...incomingRow("fb_" + s(id, 60), { ...x, type: "feedback", status: "applied", createdAt: x.at, attachments: x.photos }), kind: x.kind === "idea" ? "idea" : "problem" };
}
// requests / feedback = [{ id, ...doc }]; jobsById = { jobId: { simproNo, name } } for old
// requests filed before the number was kept. Newest first, one row per id.
function incomingRows(requests, feedback, jobsById) {
  const by = new Map(), jobs = jobsById || {};
  (Array.isArray(requests) ? requests : []).forEach((r) => { if (r && r.id && !by.has(r.id)) by.set(r.id, incomingRow(r.id, r, jobs[String(r.jobId || "")])); });
  (Array.isArray(feedback) ? feedback : []).forEach((r) => { if (r && r.id && !by.has("fb_" + r.id)) by.set("fb_" + r.id, feedbackRow(r.id, r)); });
  return [...by.values()].sort((a, b) => timeMs(b.createdAt) - timeMs(a.createdAt));
}

module.exports = {
  incomingRow, feedbackRow, incomingRows,
  OUR_DOMAINS, timeMs, isOurs, kindOf, contactIndex, emailRow, duplicateIds, eventBucket,
  emailableContacts, linkIssues, logoState, logoCheckOf, nextLogoReport, mailLogEntry,
};
