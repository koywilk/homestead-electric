// ─── GC Portal notification engine: pure email composition ────────────────────
// Piece 5 (email v1). Composes the co-branded contractor emails — the 8 PM daily
// digest and the INSTANT trigger messages — as self-contained HTML.
//
// SAFETY: like gcPortal.js this module is PURE (no Firebase, no I/O) so it is
// unit-testable with plain node. Leak protection works two ways:
//  • DIGESTS are built ONLY from the portal projection (gc_portal mirror docs,
//    the output of gcPortal.projectJobForPortal) — structurally can't carry a
//    field the portal page wouldn't show.
//  • INSTANTS: detectTriggers diffs RAW before/after jobs (it must — some
//    schedule fields aren't projected), but the PAYLOAD it emits is a closed
//    set of safe scalars only: job name, dates, inspection results, static
//    labels, return-trip scope. Never notes, financials, or crew names — any
//    new trigger MUST keep to that set. Everything renders through esc().
// Cadence policy lives in the vault spec (08-Specs/GC Portal Link Spec).
"use strict";

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function accentOf(a) { return /^#[0-9a-fA-F]{6}$/.test(String(a || "")) ? a : "#3B5BA5"; }
const cap = (arr, n) => (Array.isArray(arr) ? arr.slice(0, n) : []);

// The pretty CTA button + the plain "see all your jobs" line. Rendered at the
// TOP and BOTTOM of every send to train the bookmark (spec: the doorbell/house).
function ctaButton(portalUrl, accent, label) {
  const u = esc(portalUrl || "#");
  return (
    '<table role="presentation" cellpadding="0" cellspacing="0" style="margin:14px 0"><tr><td ' +
    'style="border-radius:8px;background:' + accent + '"><a href="' + u + '" ' +
    'style="display:inline-block;padding:11px 22px;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;' +
    'font-size:14px;font-weight:700;color:#ffffff;text-decoration:none">' + esc(label || "See all your jobs →") +
    "</a></td></tr></table>"
  );
}

// Co-branded HTML shell. accent drives the header bar; portal link top + bottom.
function renderGcEmail({ gcLabel, accent, title, intro, sectionsHtml, portalUrl }) {
  const a = accentOf(accent);
  const safeTitle = esc(title || "Homestead Electric");
  return (
    '<!doctype html><html><body style="margin:0;padding:0;background:#f2f3f6">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f2f3f6;padding:20px 0">' +
    '<tr><td align="center">' +
    '<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:14px;overflow:hidden;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif">' +
    // header bar (accent)
    '<tr><td style="background:' + a + ';padding:18px 24px">' +
    '<div style="font-size:12px;letter-spacing:.14em;text-transform:uppercase;color:#ffffff;opacity:.85">Homestead Electric</div>' +
    '<div style="font-size:20px;font-weight:800;color:#ffffff;margin-top:2px">' + esc(gcLabel || "Your jobs") + "</div>" +
    "</td></tr>" +
    // body
    '<tr><td style="padding:22px 24px;color:#232936">' +
    '<div style="font-size:17px;font-weight:700;margin:0 0 4px">' + safeTitle + "</div>" +
    (intro ? '<div style="font-size:13.5px;color:#5e6670;line-height:1.5;margin-bottom:6px">' + esc(intro) + "</div>" : "") +
    ctaButton(portalUrl, a, "Open your portal →") +
    // v755 (Koy: "If you're on an iPhone, it has to be Safari"): one line on saving it.
    '<div style="font-size:12.5px;color:#5e6670;margin:-6px 0 6px">Save it to your home screen so it opens like an app. <b>On an iPhone, open it in Safari</b>, tap Share, then Add to Home Screen.</div>' +
    (sectionsHtml || "") +
    ctaButton(portalUrl, a, "See all your jobs →") +
    '<div style="font-size:11.5px;color:#8a93a3;line-height:1.5;margin-top:14px;border-top:1px solid #eceef1;padding-top:12px">' +
    "You're getting this because Homestead Electric is running electrical on your project. " +
    "This portal and these updates were built in-house by Homestead Electric. " +
    // v357: contractors had no reply route — Reply-To is now a real mailbox, but
    // nothing told them that, and nothing gave them an address if they'd rather
    // start fresh. Say both, once, in the footer.
    '<br/><b style="color:#5e6670">You can reply straight to this email</b> — it reaches our office. ' +
    'Or reach Koy Wilkinson at <a href="tel:+18017093970" style="color:' + a + '">801-709-3970</a> or <a href="mailto:koy@homesteadelectric.net" style="color:' + a + '">koy@homesteadelectric.net</a>. ' +   // v755: the portal's contact line
    'To change who gets these updates, send us a message from <a href="' + esc(portalUrl || "#") + '" style="color:' + a + '">your portal</a> and we\'ll update it.' +
    "</div>" +
    "</td></tr></table></td></tr></table></body></html>"
  );
}

// A titled block used inside the digest body.
function block(title, innerHtml, accent) {
  if (!innerHtml) return "";
  return (
    '<div style="margin:14px 0 4px"><div style="font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#8a93a3;font-weight:700;margin-bottom:6px">' +
    esc(title) + "</div>" + innerHtml + "</div>"
  );
}
function row(text) {
  return '<div style="font-size:13.5px;color:#3a414c;line-height:1.5;padding:4px 0;border-bottom:1px solid #f0f1f4">' + text + "</div>";
}

// ── 8 PM daily digest ─────────────────────────────────────────────────────────
// Input: the GC's PROJECTED jobs (array of projectJobForPortal outputs). Returns
// { hasContent, sectionsHtml, summary }. Content is the current standing of each
// job + a "still waiting on you" footer (the spec's standing section). Whether to
// SEND at all (no-content / nothing-changed nights) is decided by the caller.
// v755 (Koy 2026-12-08: the emails are how builders keep coming back to the
// portal, "we want them to see the link every day, so they click on it"):
// plain words for every status (the portal's own words), "New since your last
// email" first (jobs that changed, our replies to them, what we asked for),
// then what needs them (the portal's count: only questions for them, nothing
// they already sent), then questions waiting on others, then where each job
// stands. opts: { link, since } — link is the portal link (contacts, label,
// requestStatuses); since = the last digest's ISO time. Both optional.
const STATUS_WORDS = { complete: "Complete", inprogress: "In progress", waiting_date: "Waiting on a start date",
  date_confirmed: "Date confirmed", scheduled: "Scheduled", waiting: "On hold", needs: "Needs scheduling" };
function plainWord(code) {
  const s = String(code || "").trim();
  if (STATUS_WORDS[s]) return STATUS_WORDS[s];
  const t = s.replace(/[_-]+/g, " ").toLowerCase();
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : "";
}
function inspWord(code) { const s = String(code || "").trim().toLowerCase(); return s === "pass" ? "passed" : s === "fail" ? "failed" : plainWord(s).toLowerCase(); }
// Same rule as the portal (_gcQuestionIsMine): a question is the builder's when
// its "for" is one of the link's contacts (full or first name) or the company.
function questionIsMine(who, link) {
  const n = (x) => String(x || "").trim().toLowerCase().replace(/\s+/g, " ");
  const first = (x) => n(x).split(" ")[0];
  const w = n(who);
  if (!w || !link) return false;
  const names = [];
  (Array.isArray(link.contacts) ? link.contacts : []).forEach((c) => { if (c && c.name) names.push(c.name); });
  [link.viewName, link.label, link.gc].forEach((x) => { if (x) names.push(x); });
  return names.some((nm) => { const full = n(nm); return !!full && (w === full || w === first(full) || first(w) === full); });
}
// Something they already sent on this item (waiting on us, or confirmed) isn't theirs to do.
function alreadySent(link, jobId, itemId) {
  const rs = link && link.requestStatuses && typeof link.requestStatuses === "object" ? link.requestStatuses : {};
  return Object.keys(rs).some((k) => { const e = rs[k] || {}; return String(e.jobId || "") === String(jobId) && String(e.itemId || "") === String(itemId) && (e.status === "new" || e.status === "applied"); });
}
function digestSections(jobs, opts) {
  const o = opts || {};
  const link = o.link || null;
  const since = String(o.since || "");
  const list = Array.isArray(jobs) ? jobs : [];
  const active = list.filter((j) => j && !isComplete(j));
  const nm = (j) => esc(j.name || "Job");

  // (1) New since your last email
  const news = [];
  if (since) {
    active.forEach((j) => { if (j.updatedAt && String(j.updatedAt) > since) news.push('<b style="color:#232936">' + nm(j) + "</b> has updates"); });
    const rs = link && link.requestStatuses && typeof link.requestStatuses === "object" ? link.requestStatuses : {};
    const byId = new Map(list.map((j) => [String(j.id), j]));
    Object.keys(rs).map((k) => rs[k] || {}).filter((e) => e.reply && String(e.respondedAt || "") > since)
      .sort((x, y) => String(y.respondedAt).localeCompare(String(x.respondedAt))).slice(0, 8)
      .forEach((e) => {
        const j = byId.get(String(e.jobId));
        news.push("We replied" + (j ? " on " + nm(j) : "") + ': <span style="color:#232936">"' + esc(String(e.reply).slice(0, 160)) + '"</span>' +
          (e.said ? ' <span style="color:#8a93a3">(you said: "' + esc(String(e.said).slice(0, 100)) + '")</span>' : ""));
      });
    active.forEach((j) => (Array.isArray(j.asks) ? j.asks : []).forEach((a) => {
      if (a && String(a.at || "") > since) news.push("We asked for something on " + nm(j) + ': "' + esc(String(a.text || "").slice(0, 140)) + '"');
    }));
  }

  // (2) Needs you (same count as the portal's "Need your input")
  const waiting = [], others = [], needByJob = {};
  active.forEach((j) => {
    const before = waiting.length;
    const q = j.questions || {};
    (Array.isArray(q.byFor) ? q.byFor : []).forEach((g) => {
      if (!g || !g.openCount) return;
      const line = nm(j) + ": " + g.openCount + " question" + (g.openCount !== 1 ? "s" : "");
      if (!link || questionIsMine(g.who, link)) waiting.push(line + " for " + esc(g.who));
      else others.push(line + " waiting on " + esc(g.who));
    });
    (Array.isArray(j.returnTrips) ? j.returnTrips : []).forEach((rt) => {
      if (rt && rt.needsSchedule && !rt.signedOff && !alreadySent(link, j.id, rt.id)) waiting.push(nm(j) + ": a return trip needs a date" + (rt.scope ? " — " + esc(rt.scope).slice(0, 80) : ""));
    });
    (Array.isArray(j.asks) ? j.asks : []).forEach((a) => {
      if (a && a.text && !alreadySent(link, j.id, a.id)) waiting.push(nm(j) + ": we asked for " + esc(String(a.text).slice(0, 120)) + " — upload it on the portal");
    });
    const co = j.changeOrders || {};
    if (co.open) waiting.push(nm(j) + ": " + co.open + " change order" + (co.open !== 1 ? "s" : "") + " awaiting your OK");
    if (waiting.length > before) needByJob[String(j.id)] = waiting.length - before;
  });

  // (3) Where each job stands, in the portal's words
  const standRows = active.map((j) => {
    const bits = [];
    const R = j.rough || {}, F = j.finish || {};
    const ph = (label, P) => label + (P.stage ? " " + esc(P.stage) : "") + (P.status ? " · " + esc(plainWord(P.status)) : "");
    if (R.stage || R.status) bits.push(ph("Rough", R));
    if (!j.quickJob && (F.stage || F.status)) bits.push(ph("Finish", F));
    if (R.inspection) bits.push("rough inspection " + esc(inspWord(R.inspection)));
    if (F.inspection) bits.push("final inspection " + esc(inspWord(F.inspection)));
    return row('<b style="color:#232936">' + nm(j) + "</b>" + (bits.length ? ' — <span style="color:#5e6670">' + bits.join(" · ") + "</span>" : ""));
  }).join("");

  const newRows = cap(news, 20).map((w) => row(w)).join("");
  const waitRows = cap(waiting, 30).map((w) => row(w)).join("");
  const otherRows = cap(others, 20).map((w) => row(w)).join("");
  const sections =
    (newRows ? block("New since your last email", newRows) : "") +
    (waitRows ? block("Needs you", waitRows) : "") +
    (otherRows ? block("Waiting on others", otherRows) : "") +
    block("Where your jobs stand", standRows);
  const summary = active.length + " active job" + (active.length !== 1 ? "s" : "") +
    (waiting.length ? " · " + waiting.length + " item" + (waiting.length !== 1 ? "s" : "") + " waiting on you" : "") +
    (news.length ? " · " + news.length + " new" : "");
  return { hasContent: !!(standRows || waitRows), sectionsHtml: sections, summary, waitingCount: waiting.length, activeCount: active.length, newCount: news.length,
    lists: { news: cap(news, 20), waiting: cap(waiting, 30), others: cap(others, 20), needByJob } };   // v756: for the designed email
}
// v757: the design team's morning email (CopperHAUS etc.). The design mirror is
// already slim (simple status, no %s, no inspections) and holds only the
// questions and asks meant for the design team, so every open one is theirs.
// Same shape as digestSections → { hasContent, waitingCount, newCount, activeCount, lists }.
function designDigestSections(jobs, opts) {
  const o = opts || {};
  const link = o.link || null;
  const since = String(o.since || "");
  const list = Array.isArray(jobs) ? jobs : [];
  const active = list.filter((j) => j && !isComplete(j));
  const nm = (j) => esc(j.name || "Job");
  const news = [];
  if (since) {
    active.forEach((j) => { if (j.updatedAt && String(j.updatedAt) > since) news.push('<b style="color:#232936">' + nm(j) + "</b> has updates"); });
    const rs = link && link.requestStatuses && typeof link.requestStatuses === "object" ? link.requestStatuses : {};
    const byId = new Map(list.map((j) => [String(j.id), j]));
    Object.keys(rs).map((k) => rs[k] || {}).filter((e) => e.reply && String(e.respondedAt || "") > since)
      .sort((x, y) => String(y.respondedAt).localeCompare(String(x.respondedAt))).slice(0, 8)
      .forEach((e) => {
        const j = byId.get(String(e.jobId));
        news.push("We replied" + (j ? " on " + nm(j) : "") + ': <span style="color:#232936">"' + esc(String(e.reply).slice(0, 160)) + '"</span>');
      });
    active.forEach((j) => (Array.isArray(j.asks) ? j.asks : []).forEach((a) => {
      if (a && String(a.at || "") > since) news.push("We asked for something on " + nm(j) + ': "' + esc(String(a.text || "").slice(0, 140)) + '"');
    }));
  }
  const waiting = [], needByJob = {};
  active.forEach((j) => {
    const before = waiting.length;
    const q = j.questions || {};
    (Array.isArray(q.byFor) ? q.byFor : []).forEach((g) => {
      if (!g || !g.openCount) return;
      waiting.push(nm(j) + ": " + g.openCount + " question" + (g.openCount !== 1 ? "s" : "") + " for you");
    });
    (Array.isArray(j.asks) ? j.asks : []).forEach((a) => {
      if (a && a.text && !alreadySent(link, j.id, a.id)) waiting.push(nm(j) + ": we asked for " + esc(String(a.text).slice(0, 120)) + " — upload it on the portal");
    });
    if (waiting.length > before) needByJob[String(j.id)] = waiting.length - before;
  });
  return { hasContent: active.length > 0, waitingCount: waiting.length, activeCount: active.length, newCount: news.length,
    lists: { news: cap(news, 20), waiting: cap(waiting, 30), others: [], needByJob } };
}
// v757: the design email's subject.
function designSubject(label, dg) {
  const pre = label ? String(label).slice(0, 60) + " — " : "";
  const d = dg || {};
  if (d.waitingCount) return pre + d.waitingCount + " thing" + (d.waitingCount === 1 ? " needs" : "s need") + " you";
  if (d.newCount) return pre + "updates on your projects today";
  return pre + "your projects with Homestead Electric";
}

// v755: a subject that gives a reason to open it.
function digestSubject(label, dg) {
  const pre = label ? String(label).slice(0, 60) + " — " : "";
  const d = dg || {};
  if (d.waitingCount) return pre + d.waitingCount + " thing" + (d.waitingCount === 1 ? " needs" : "s need") + " you";
  if (d.newCount) return pre + "updates on your jobs today";
  return pre + "your jobs today";   // v756: weekday morning send
}

function isComplete(j) {
  const R = j.rough || {}, F = j.finish || {};
  const rc = R.status === "complete" || R.stage === "100%";
  const fc = F.status === "complete" || F.stage === "100%";
  if (j.quickJob) return rc || j.quickJobStatus === "complete" || j.quickJobStatus === "invoice";
  return rc && fc;
}

// v756 (Koy 2026-12-08: "a one-time welcome email when you turn a builder on"):
// the first email a builder gets. What the portal is for, how to save it to the
// phone (Safari on an iPhone) and what they can do there. → { subject, title,
// intro, sectionsHtml }. jobCount: active jobs on their portal.
function welcomeContent(label, jobCount) {
  const n = Number(jobCount) || 0;
  const what = [
    "Every job we're wiring for you, with rough and finish progress and the next dates.",
    "Inspections, our punch list, change orders waiting on your OK and questions for you.",
    "The live electrical plan, plans folder and 3D walkthrough for each job.",
    "Send us plans, photos, dates, inspection results or a message, right from the job.",
  ].map((t) => row(esc(t))).join("");
  const steps = [
    "<b style=\"color:#232936\">1. Open your portal</b> with the button above. No password, the link is yours.",
    "<b style=\"color:#232936\">2. Save it to your home screen.</b> On an iPhone it has to be Safari: tap Share, then Add to Home Screen. On Android, tap Install or the ⋮ menu.",
    "<b style=\"color:#232936\">3. Tap How it works</b> on the portal for a quick picture guide.",
  ].map((t) => row(t)).join("");
  return {
    subject: (label ? String(label).slice(0, 60) + " — " : "") + "your Homestead Electric portal",
    title: "Your jobs, all in one place",
    intro: "We built this portal so you can see where every Homestead Electric job stands, any time" +
      (n ? " (" + n + " active job" + (n === 1 ? "" : "s") + " on it now)" : "") + ". You'll also get a short update each weekday morning.",
    sectionsHtml: block("What's on it", what) + block("Get set up in a minute", steps),
  };
}

// v756: who gets the welcome email. Contacts whose email is on, with a real
// address, never welcomed before. prev = the contacts before an edit (null =
// the office's Send welcome button: every such contact). An edit only welcomes
// a contact that was just added with email on, or just switched on.
const WELCOME_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function welcomeTargets(prev, next, welcomed) {
  const w = welcomed && typeof welcomed === "object" ? welcomed : {};
  const before = new Map((Array.isArray(prev) ? prev : []).filter((c) => c && c.id).map((c) => [String(c.id), c]));
  return (Array.isArray(next) ? next : []).filter((c) => {
    if (!c || !c.id || c.email === false) return false;
    if (!WELCOME_EMAIL_RE.test(String(c.emailAddr || "").trim())) return false;
    if (w[String(c.id)]) return false;
    if (prev === null) return true;
    const was = before.get(String(c.id));
    return !was || was.email === false || String(was.emailAddr || "").trim().toLowerCase() !== String(c.emailAddr || "").trim().toLowerCase();
  });
}

// ── INSTANT triggers ──────────────────────────────────────────────────────────
// Given a trigger type + minimal payload, return { subject, sectionsHtml }.
// Payload fields are already projection-safe (job name, dates, labels) — the
// caller pulls them from the diff of before/after projections, never raw notes.
function instantContent(type, p) {
  // Two forms of the job name (review finding: subjects were double-escaped):
  // jn = PLAIN text for the email Subject header + renderGcEmail's title (which
  // escapes once itself); j = HTML-escaped, only for the sectionsHtml bodies.
  const jn = String(p.jobName || "your job").slice(0, 80);
  const j = esc(jn);
  const mk = (subject, inner) => ({ subject, sectionsHtml: block("Update", row(inner)) });
  switch (type) {
    case "schedule":
      return mk(jn + " — new date", esc(p.what || "A date") + " is now " + '<b style="color:#232936">' + esc(p.date || "set") + "</b>.");
    case "inspection": {
      const passed = String(p.result || "").toLowerCase().startsWith("pass");
      return {
        subject: jn + " — " + (passed ? "inspection passed ✓" : "inspection needs corrections"),
        sectionsHtml: block("Inspection", row(
          esc(p.phase || "Inspection") + ": <b style=\"color:" + (passed ? "#2C5C40" : "#B23A3A") + '">' + esc(p.result || "") + "</b>" +
          (!passed && p.fix ? ' — <span style="color:#5e6670">' + esc(p.fix) + "</span>" : "")
        )),
      };
    }
    case "milestone":
      return mk(jn + " — " + String(p.label || "milestone"), '<b style="color:#232936">' + esc(p.label || "Milestone reached") + "</b> on " + j + ".");
    case "needs":
      return mk(jn + " — we need something from you", esc(p.what || "There's a new item that needs your input") + (p.detail ? ': "' + esc(p.detail).slice(0, 120) + '"' : "") + ".");
    case "returntrip":
      return mk(jn + " — return trip scheduled", "A return trip is set" + (p.date ? " for <b>" + esc(p.date) + "</b>" : "") + (p.scope ? ": " + esc(p.scope).slice(0, 120) : "") + ".");
    case "onsite":
      return mk(jn + " — crew on site tomorrow", "Our crew is scheduled at " + j + " tomorrow" + (p.what ? " for " + esc(p.what) : "") + ".");
    case "matterport":
      return mk(jn + " — 3D walkthrough ready", "The Matterport 3D walkthrough of your walls is ready to view in your portal.");
    case "added":
      return mk(jn + " — added to your portal", '<b style="color:#232936">' + j + "</b> is now on your Homestead Electric portal.");
    default:
      return mk(jn + " — update", "There's an update on " + j + ".");
  }
}

// The 3 triggers allowed to also TEXT (v1.5 Twilio). Everything else = email only.
const TEXT_ALLOWED = new Set(["schedule", "inspection", "milestone"]);

// ── INSTANT trigger DETECTION (pure diff of raw before/after job) ─────────────
// Server-side detection may read raw fields (inspection results, dates, stage),
// but the emitted payload carries ONLY projection-safe values (job name, dates,
// results, labels) — never notes/financials. Returns [{ type, payload }].
function detectTriggers(before, after) {
  const b = before || {}, a = after || {};
  const name = a.name || b.name || "your job";
  const out = [];
  const changed = (k) => String(b[k] == null ? "" : b[k]) !== String(a[k] == null ? "" : a[k]);
  const nowHas = (k) => !!a[k] && changed(k); // became non-empty / different

  // 1. Schedule date change — scheduled OR projected start for rough/finish.
  const SCHED = [
    ["roughScheduledDate", "Rough scheduled date"], ["finishScheduledDate", "Finish scheduled date"],
    ["roughProjectedStart", "Rough start"], ["finishProjectedStart", "Finish start"],
    ["roughStart", "Rough start"], ["finishStart", "Finish start"],
  ];
  SCHED.forEach(([k, what]) => { if (a[k] && changed(k)) out.push({ type: "schedule", payload: { jobName: name, what, date: a[k] } }); });

  // 2. Inspection result entered/changed (rough or final). A repeat fail leaves
  // the result on "fail", so only the attempts list grows.
  // v800 (Koy 2026-12-14: "Add a skip option"): a Fail logged with "Don't email
  // the GC" marks its attempt noGcEmail. When every new failed attempt in this
  // write carries the mark, the GC gets no inspection email. A fail written with
  // no new attempt (or an unmarked one) emails as before.
  [["rough", "Rough"], ["final", "Final"]].forEach(([k, phase]) => {
    const rk = k + "InspectionResult", ak = k + "InspectionAttempts";
    const added = newAttempts(b[ak], a[ak]);
    const fails = added.filter((x) => x && x.result === "fail");
    if (a[rk] === "fail" && fails.length && fails.every((x) => x.noGcEmail === true)) return;
    if (nowHas(rk)) out.push({ type: "inspection", payload: { jobName: name, phase, result: a[rk] } });
    else if (a[rk] === "fail" && fails.length) out.push({ type: "inspection", payload: { jobName: name, phase, result: "fail" } });
  });

  // 3. Milestone — rough/finish complete, or power on ("house is hot").
  const becameComplete = (stageK, statusK, label) => {
    const was = b[stageK] === "100%" || b[statusK] === "complete";
    const is = a[stageK] === "100%" || a[statusK] === "complete";
    if (is && !was) out.push({ type: "milestone", payload: { jobName: name, label } });
  };
  becameComplete("roughStage", "roughStatus", "Rough complete");
  becameComplete("finishStage", "finishStatus", "Finish complete");
  if (a.isHot === true && b.isHot !== true) out.push({ type: "milestone", payload: { jobName: name, label: "Power on — your house is hot" } });

  // 4. Matterport link newly available.
  const hadMp = !!(b.matterportLink || (Array.isArray(b.matterportLinks) && b.matterportLinks.length));
  const hasMp = !!(a.matterportLink || (Array.isArray(a.matterportLinks) && a.matterportLinks.length));
  const mpHidden = !!(a.hiddenSections && a.hiddenSections.matterport); // v440: Job Sections
  if (hasMp && !hadMp && !mpHidden) out.push({ type: "matterport", payload: { jobName: name } });

  // 5. A return trip became scheduled (rtScheduled false→true on any trip).
  const rtSched = (arr) => new Set((Array.isArray(arr) ? arr : []).filter((r) => r && r.rtScheduled).map((r) => String(r.id)));
  const wasS = rtSched(b.returnTrips), isS = rtSched(a.returnTrips);
  (Array.isArray(a.returnTrips) ? a.returnTrips : []).forEach((rt) => {
    if (rt && isS.has(String(rt.id)) && !wasS.has(String(rt.id))) {
      out.push({ type: "returntrip", payload: { jobName: name, date: rt.scheduledDate || "", scope: rt.scope || "" } });
    }
  });

  return out;
}

// ── Contact routing + quiet hours (pure) ─────────────────────────────────────
// Which of a link's contacts should receive email for a given job. Per-job
// supers routing: a contact whose ID is assigned to THIS job (supersByJob),
// OR an unassigned/office contact (assigned to no job) receives everything.
// Only contacts with email !== false qualify for email. Returns [{name,email...}].
// Matched by contact ID, not name (Phase 0 fix) — renaming a contact (typo fix,
// last-name change) must never silently drop them from routing.
function emailRecipients(link, jobId) {
  const L = link || {};
  const contacts = Array.isArray(L.contacts) ? L.contacts : [];
  const sbj = (L.supersByJob && typeof L.supersByJob === "object") ? L.supersByJob : {};
  const assignedIds = new Set(Object.values(sbj).flat().map((s) => String(s || "").trim()).filter(Boolean));
  const thisJob = new Set((Array.isArray(sbj[jobId]) ? sbj[jobId] : []).map((s) => String(s || "").trim()));
  return contacts.filter((c) => {
    if (!c || c.email === false) return false;                 // opted out of email
    const id = String((c && c.id) || "").trim();
    if (!id) return true;                                       // no stable id (shouldn't happen post-normalize) — fail OPEN (visible), not silently dropped
    if (thisJob.has(id)) return true;                           // assigned to THIS job
    if (!assignedIds.has(id)) return true;                      // assigned to NO job = subscribes to all
    return false;                                               // assigned to OTHER jobs only
  });
}

// Quiet hours: no INSTANT sends 9 PM–7 AM local; caller queues instead. Digest
// (8 PM) is exempt (it's a scheduled send, not an interrupt). hour is 0–23.
function inQuietHours(hour) { return hour >= 21 || hour < 7; }

// ── Svix webhook signature verification (pure) ───────────────────────────────
// Resend signs webhook deliveries the Svix way: HMAC-SHA256 over
// "msgId.timestamp.rawBody" keyed with the base64-decoded signing secret
// (secret arrives as "whsec_<base64>"), result base64-encoded and shipped in
// the svix-signature header as space-separated "v1,<sig>" entries (multiple
// entries appear after a secret rotation — any one matching passes).
// Constant-time compare; timestamps outside ±5 min are rejected to block
// replays. Kept here (not index.js) so the unit tests can hit it directly.
function verifySvixSignature(secret, msgId, timestamp, rawBody, sigHeader, nowMs) {
  try {
    const { createHmac, timingSafeEqual } = require("crypto");
    if (!secret || !msgId || !timestamp || !sigHeader) return false;
    const ts = parseInt(String(timestamp), 10);
    const now = typeof nowMs === "number" ? nowMs : Date.now();
    if (!Number.isFinite(ts) || Math.abs(now / 1000 - ts) > 300) return false;
    const keyBytes = Buffer.from(String(secret).replace(/^whsec_/, ""), "base64");
    if (!keyBytes.length) return false;
    const expected = Buffer.from(
      createHmac("sha256", keyBytes).update(String(msgId) + "." + String(timestamp) + "." + String(rawBody)).digest("base64")
    );
    return String(sigHeader).split(/\s+/).some((part) => {
      const idx = part.indexOf(",");
      if (idx < 1 || part.slice(0, idx) !== "v1") return false;
      const got = Buffer.from(part.slice(idx + 1));
      return got.length === expected.length && timingSafeEqual(got, expected);
    });
  } catch (e) {
    return false;
  }
}

// Inspection attempts in `a` that weren't in `b`. By id when every attempt has
// one: a same-day Pass / Fail re-tap now replaces the last attempt with a fresh
// id (v617), so the list doesn't grow, and History's Remove shrinks it. Older
// lists without ids fall back to the tail past the old length. An attempt put
// back by Undo is marked restored and never counts as new, so it can't send a
// second failed-inspection alert. Shared with onJobUpdate's foreman push.
function newAttempts(b, a) {
  const bb = Array.isArray(b) ? b : [], aa = Array.isArray(a) ? a : [];
  const had = bb.map((x) => x && x.id);
  const fresh = had.every(Boolean) && aa.every((x) => x && x.id) ? aa.filter((x) => !had.includes(x.id)) : aa.slice(bb.length);
  return fresh.filter((x) => x && !x.restored);
}

// A write that asked not to email the GC about a schedule date (an estimated start Duet saved from a text, Koy
// 2026-11-20). True only for the one write that set the mark: gc_quiet holds that write's own tab id, and the version
// stamp changed with it. A later write by anyone has a different tab, so an old mark never silences a real change.
function quietSchedule(rawBefore, rawAfter) {
  const a = rawAfter || {}, b = rawBefore || {};
  return !!a.gc_quiet && typeof a.gc_quiet === "string" && a.gc_quiet === a.tab && a.w !== b.w;
}

// v802: a portal request that landed on its job by itself (gcAutoLand) writes with gc_auto = its own tab id. The GC
// sent that change, so that one write sends them no email about it (schedule or inspection). Same one-write rule.
function quietAuto(rawBefore, rawAfter) {
  const a = rawAfter || {}, b = rawBefore || {};
  return !!a.gc_auto && typeof a.gc_auto === "string" && a.gc_auto === a.tab && a.w !== b.w;
}

module.exports = {
  quietSchedule,
  quietAuto,
  renderGcEmail,
  newAttempts,
  digestSections,
  digestSubject,   // v755
  designDigestSections, designSubject,   // v757
  welcomeContent,   // v756
  welcomeTargets,
  questionIsMine,
  plainWord,
  instantContent,
  detectTriggers,
  emailRecipients,
  inQuietHours,
  verifySvixSignature,
  isComplete,
  TEXT_ALLOWED,
  // exported for tests
  esc,
  accentOf,
};
