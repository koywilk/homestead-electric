"use strict";
// v760 (Koy 2026-12-08, voice: "you can make the copper house design one for me" …
// "Oh, you need to be able to do that." … "I just want you to make the link. I can
// add the contacts and shit later."): Duet makes a portal link the way the
// Contractors tab's Add a builder / Add a design team does (index.js
// gcPortalCreateLink), always in two steps: gcLink.preview (a read + audit, the
// exact link that would be made) and gcLink.create (only with that preview's id,
// under 15 minutes old, hash unchanged — Koy's yes in between).
//
// What it writes, and only this: gc_links/<token> (the same fields
// gcPortalCreateLink writes, createdBy "Duet (Koy)") and the mirror's meta doc
// gc_portal/<portalId>. A design team with no linked jobs has an empty mirror, so
// its meta is stamped exactly as gcPortalRebuildMirror would leave it (no job
// docs, current PROJECTION_VERSION). Anything with jobs to project (a builder, or
// a design team given jobIdsInclude) is stamped projectionVersion 0 — the same
// fallback the callable uses when its rebuild fails — and gcPortalHealStaleMirrors
// fills it the next time the Contractors tab opens or the nightly digest runs.
// No Simpro call, no customer auto-attach (the callable's lookup needs Simpro),
// no email: the callable sends no welcome on create either. Never gc_config/mail.
const gcPortal = require("../gcPortal.js");

const ACTIONS = ["gcLink.preview", "gcLink.create", "gcLink.previewEdit", "gcLink.edit"];
const EDIT_OPS = ["attachCustomers", "addContacts", "removeContact", "setEmails", "testDigest", "testWelcome"];
// Koy 2026-12-09 (voice): "a test welcome email and a test um, daily email. sent to my email" / "My work email is
// fine." The one other inbox a test may go to: Koy's own work address, fixed here (never a caller's address).
const KOY_WORK_INBOX = "koy@homesteadelectric.net";
const PREVIEW_TTL_MS = 15 * 60 * 1000;
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;   // index.js GC_EMAIL_RE
const HEX = /^#[0-9a-fA-F]{6}$/;
const JOB_ID = /^[A-Za-z0-9_-]{1,80}$/;

const clip = (s, n) => gcPortal.stripHtml(String(s == null ? "" : s)).slice(0, n);

// index.js normalizeGcContacts, the same rules: ≤20, name 60, role 40, a valid
// email or blank, phone 30, email/text on unless false, a kept c_… id or a new one.
function normalizeContacts(arr, newId) {
  return (Array.isArray(arr) ? arr : []).slice(0, 20).map((c) => {
    const addr = clip(c && c.emailAddr != null ? c.emailAddr : c && c.email && typeof c.email === "string" ? c.email : "", 120).trim();
    const existingId = clip(c && c.id, 24);
    return {
      id: /^c_[a-f0-9]{6,24}$/.test(existingId) ? existingId : newId(),
      name: clip(c && c.name, 60),
      role: clip(c && c.role, 40),
      emailAddr: EMAIL_RE.test(addr) ? addr : "",
      phone: clip(c && c.phone, 30),
      email: !(c && c.emailOn === false),
      text: !(c && c.textOn === false),
    };
  }).filter((c) => c.name || c.emailAddr || c.phone);
}

// The link a call asks for, before any read. Contacts are optional (Koy adds them later).
function planLink(args) {
  const a = args && typeof args === "object" ? args : {};
  const audience = a.audience === "designer" || a.audience === "design" ? "designer" : a.audience === "builder" || a.audience == null || a.audience === "" ? "builder" : null;
  if (!audience) return { refused: "audience must be \"designer\" (a design team) or \"builder\". Nothing was written." };
  const label = clip(a.label, 60).trim();
  if (label.length < 2) return { refused: "label must be the team's name as it should show on the portal (2–60 characters). Nothing was written." };
  const gcRaw = audience === "designer" ? label : clip(a.builder != null && a.builder !== "" ? a.builder : label, 80).trim();
  const gcKey = audience === "designer" ? gcPortal.designKeyOf(label) : gcPortal.gcKeyOf(gcRaw);
  if (!gcKey) return { refused: "That name has no letters or digits to key the portal on. Nothing was written." };
  if (a.accentColor != null && a.accentColor !== "" && !HEX.test(String(a.accentColor))) return { refused: "accentColor must be a hex color like #2F5BD9, or left out. Nothing was written." };
  const include = Array.isArray(a.jobIdsInclude) ? a.jobIdsInclude.map(String).filter(Boolean) : [];
  if (include.length > 500 || include.some((x) => !JOB_ID.test(x))) return { refused: "jobIdsInclude must be up to 500 Command Center job ids. Nothing was written." };
  if (audience === "builder" && a.simproCustomerIds != null) return { refused: "Attaching a Simpro customer isn't part of creating a link here. Make the link, then attach the customer in the Contractors tab. Nothing was written." };
  return {
    link: {
      label, gc: gcRaw, gcKey, audience,
      contactsIn: Array.isArray(a.contacts) ? a.contacts.slice(0, 20) : [],
      accentColor: a.accentColor ? String(a.accentColor) : "",
      logoUrl: gcPortal.cleanLogoUrl(a.logoUrl),
      jobIdsInclude: [...new Set(include)],
    },
  };
}

// Stable hash of what the preview showed (contact ids are minted at create, so
// the hash covers the contacts as typed).
function previewHash(link) {
  return gcPortal.hashOf({ label: link.label, gc: link.gc, gcKey: link.gcKey, audience: link.audience, accentColor: link.accentColor, logoUrl: link.logoUrl, jobIdsInclude: link.jobIdsInclude,
    contacts: link.contactsIn.map((c) => ({ name: clip(c && c.name, 60), role: clip(c && c.role, 40), emailAddr: clip(c && (c.emailAddr || (typeof c.email === "string" ? c.email : "")), 120), phone: clip(c && c.phone, 30), emailOn: !(c && c.emailOn === false), textOn: !(c && c.textOn === false) })) });
}

// The active links already on this key (the callable's prior query). An active
// company link there means the team already has a portal: answer that one.
function existingFor(activeLinks) {
  return gcPortal.oldestCompanyLink(activeLinks || []);
}

// The gc_links doc + the gc_portal meta, exactly as gcPortalCreateLink would write them.
function buildDocs(link, { token, slug, portalId, nowIso, newContactId, by }) {
  const doc = {
    token, slug, label: link.label, gc: link.gc, gcKey: link.gcKey, portalId,
    contacts: normalizeContacts(link.contactsIn, newContactId),
    accentColor: HEX.test(link.accentColor) ? link.accentColor : "",
    logoUrl: link.logoUrl,
    supersByJob: {},
    jobIdsInclude: link.jobIdsInclude, jobIdsExclude: [],
    simproCustomerIds: [],
    revoked: false,
    createdAt: nowIso,
    createdBy: by,
  };
  if (link.audience === "designer") doc.audience = "designer";
  // Nothing to project: an empty mirror is already the rebuilt state.
  const empty = link.audience === "designer" && !link.jobIdsInclude.length;
  const meta = empty
    ? { gcKey: link.gcKey, audience: "designer", updatedAt: nowIso, projectionVersion: gcPortal.PROJECTION_VERSION }
    : { gcKey: link.gcKey, projectionVersion: 0 };
  return { doc, meta, pending: !empty };
}

// What Koy sees before his yes.
function previewView(link, existing, siblings) {
  const contacts = normalizeContacts(link.contactsIn, () => "c_new");
  return {
    kind: link.audience === "designer" ? "design team" : "builder",
    label: link.label,
    ...(link.audience === "builder" ? { builderName: link.gc } : {}),
    gcKey: link.gcKey,
    contacts: contacts.map((c) => ({ name: c.name, role: c.role, emailAddr: c.emailAddr, phone: c.phone, emailOn: c.email, textOn: c.text })),
    contactsNote: contacts.length ? undefined : "No contacts yet. Koy adds them later in the Contractors tab (Edit on the link).",
    accentColor: link.accentColor || "(default blue)",
    jobsLinked: link.jobIdsInclude.length,
    jobsNote: link.audience === "designer"
      ? (link.jobIdsInclude.length ? "These jobs show on the portal after the next mirror heal (the Contractors tab opening, or overnight)." : "No jobs yet: a design team's jobs come only from + Link a job on its card.")
      : "The builder's jobs (matched by builder name on each job) fill in the next time the Contractors tab opens, or overnight. No Simpro customer is attached; do that in the Contractors tab if needed.",
    alreadyExists: existing ? { label: existing.label || "", slug: existing.slug || "", token: existing.token || "" } : undefined,
    alreadyExistsNote: existing ? "An active link for this team already exists. Creating returns that one; nothing new is made." : undefined,
    sharesMirrorWith: siblings ? siblings : undefined,
    emails: "None. Making a link sends no email (same as the Contractors tab).",
  };
}

function previewMatches(prior, { hash, nowIso }) {
  if (!prior || prior.action !== "gcLink.preview" || prior.ok !== true) return "That confirmPreviewId isn't a successful cc_preview_portal_link call. Preview first and show Koy. Nothing was written.";
  const age = Date.parse(nowIso) - Date.parse(prior.at || "");
  if (!(age >= 0 && age <= PREVIEW_TTL_MS)) return `That preview is older than ${PREVIEW_TTL_MS / 60e3} minutes. Preview again and show Koy the fresh one. Nothing was written.`;
  if (!prior.preview || prior.preview.hash !== hash) return "The link changed since that preview (name, kind, contacts, color or jobs). Preview again and show Koy the fresh one. Nothing was written.";
  return "";
}

// ── Round 2 (same day; Koy said yes to Claude doing the rest of the Contractors tab):
// gcLink.previewEdit / gcLink.edit — ONE change on ONE existing link, the same
// two steps. Each op becomes the Contractors tab's own call (index.js
// gcUpdateLinkCore / gcSendTestMailCore, in-process), so its rules, its welcome
// email and its mirror rebuild are the app's own:
//   attachCustomers  simproCustomerIds = the link's whole new list (≤10, digits; builders only)
//   addContacts      contacts appended (≤20 in all); a new one with email on gets the welcome
//   removeContact    contactId taken off the list
//   setEmails        on true/false for contactIds (default: every contact with an address);
//                    switching on sends the welcome (and from then on the weekday email + alerts)
//   testDigest       the real weekday email, once, to the TEST INBOX only (refused when test mode is off)
//   testWelcome      the real welcome email (builder or design team), once, the same way
//   toWork: true     either test goes to Koy's work inbox (KOY_WORK_INBOX) instead of the test inbox; still
//                    only while test mode is on, still nobody on the link
// The preview says in plain words where any email would go: test mode on → only the
// test inbox; test mode OFF → the real addresses, named.
const gcNotify = require("../gcNotify.js");
const contactView = (c) => ({ id: c.id || "", name: c.name || "", role: c.role || "", emailAddr: c.emailAddr || "", phone: c.phone || "", emailOn: c.email !== false, textOn: c.text !== false });
const stored = (c) => ({ id: c.id, name: c.name || "", role: c.role || "", emailAddr: c.emailAddr || "", phone: c.phone || "", email: c.email !== false, text: c.text !== false,
  ...(gcPortal.cleanAddedBy(c.addedBy) ? { addedBy: gcPortal.cleanAddedBy(c.addedBy) } : {}) });   // v771: keep who added them on their portal

function emailWords(mail, addrs, what) {
  if (!addrs.length) return "No email goes out.";
  if (!mail.hasKey) return "Email isn't set up, so nothing is sent.";
  if (mail.soakTo) return `Test mode is on: ${what} goes ONLY to the test inbox (${mail.soakTo}), not to ${addrs.join(", ")}.`;
  return `TEST MODE IS OFF: ${what} goes for real to ${addrs.join(", ")}.`;
}

function planEdit(args, link, mail, names) {
  const a = args && typeof args === "object" ? args : {};
  const op = String(a.op || "");
  if (!EDIT_OPS.includes(op)) return { refused: `op must be one of ${EDIT_OPS.join(", ")}. Nothing was changed.` };
  if (!link) return { refused: "No portal link with that token (the Contractors tab, or cc_read_doc gc_links, shows it). Nothing was changed." };
  if (link.revoked === true) return { refused: "That link is revoked. Turn it back on in the Contractors tab first. Nothing was changed." };
  const isDesign = link.audience === "designer", isSuper = link.kind === "super";
  const cur = (Array.isArray(link.contacts) ? link.contacts : []).filter(Boolean);
  const base = { token: link.token, label: link.label || "", kind: isDesign ? "design team" : isSuper ? "super link" : "builder" };
  let data = null, test = null, view = null, after = null, welcome = [];
  if (op === "attachCustomers") {
    if (isDesign) return { refused: "A design team follows no Simpro customer. Nothing was changed." };
    if (isSuper) return { refused: "A super's link follows its company link's customers. Attach them on the company link. Nothing was changed." };
    const ids = gcPortal.cleanCustomerIds(a.simproCustomerIds);
    if (!ids) return { refused: "simproCustomerIds must be up to 10 Simpro customer numbers (digits only), the link's whole new list. Nothing was changed." };
    const before = (link.simproCustomerIds || []).map(String);
    if (JSON.stringify(before) === JSON.stringify(ids)) return { refused: "The link already follows exactly those customers. Nothing to change." };
    const nm = (id) => ({ id, name: names[id] || "(name not in the customer map yet)" });
    data = { token: link.token, simproCustomerIds: ids };
    after = { simproCustomerIds: ids };
    view = { ...base, change: "Simpro customers", before: before.map(nm), after: ids.map(nm), note: "Jobs for these customers join the portal right away (its mirror rebuilds). No email." };
  } else if (op === "addContacts" || op === "removeContact" || op === "setEmails") {
    let next;
    if (op === "addContacts") {
      const add = normalizeContacts(Array.isArray(a.contacts) ? a.contacts : [], () => "");
      if (!add.length) return { refused: "contacts must hold at least one person with a name, email or phone. Nothing was changed." };
      if (cur.length + add.length > 20) return { refused: `A link holds 20 contacts; this one has ${cur.length}. Nothing was changed.` };
      next = cur.map(stored).concat(add.map((c) => { const o = stored(c); delete o.id; return o; }));
      welcome = add.filter((c) => c.email !== false && EMAIL_RE.test(c.emailAddr) && !isSuper).map((c) => c.emailAddr);
      view = { ...base, change: "Add contacts", adding: add.map(contactView).map(({ id, ...r }) => r) };   // eslint-disable-line no-unused-vars
    } else if (op === "removeContact") {
      const id = String(a.contactId || "");
      const hit = cur.find((c) => String(c.id) === id);
      if (!hit) return { refused: "No contact with that contactId on this link (cc_read_doc gc_links/<token> lists them). Nothing was changed." };
      next = cur.filter((c) => String(c.id) !== id).map(stored);
      view = { ...base, change: "Remove a contact", removing: contactView(hit), note: "They stop getting this link's emails. No email is sent." };
    } else {
      if (typeof a.on !== "boolean") return { refused: "on must be true (emails on) or false (emails off). Nothing was changed." };
      if (isSuper) return { refused: "A super's link gets no email; switch emails on its company link. Nothing was changed." };
      const want = Array.isArray(a.contactIds) && a.contactIds.length ? new Set(a.contactIds.map(String)) : null;
      const pick = cur.filter((c) => (want ? want.has(String(c.id)) : EMAIL_RE.test(String(c.emailAddr || ""))));
      if (want && pick.length !== want.size) return { refused: "One of those contactIds isn't on this link. Nothing was changed." };
      if (!pick.length) return { refused: "No contact on this link has an email address to switch. Add one first. Nothing was changed." };
      const flip = pick.filter((c) => (c.email !== false) !== a.on);
      if (!flip.length) return { refused: `Emails are already ${a.on ? "on" : "off"} for ${pick.length === 1 ? "that contact" : "those contacts"}. Nothing to change.` };
      const ids = new Set(flip.map((c) => String(c.id)));
      next = cur.map((c) => (ids.has(String(c.id)) ? { ...stored(c), email: a.on } : stored(c)));
      if (a.on) welcome = gcNotify.welcomeTargets(cur, next, link.welcomed).map((c) => String(c.emailAddr || "").trim());
      view = { ...base, change: a.on ? "Turn emails ON" : "Turn emails off", contacts: flip.map(contactView) };
      view.fromNow = a.on ? emailWords(mail, flip.map((c) => c.emailAddr).filter(Boolean), "the weekday 6:30 AM email and instant alerts from now on") : "These contacts stop getting this link's emails.";
    }
    data = { token: link.token, contacts: next };
    after = { contacts: next };
    view.welcomeNow = emailWords(mail, welcome, "a welcome email, sent now,");
  } else {
    const welcome = op === "testWelcome";
    const what = welcome ? "test welcome email" : "test digest";
    if (!mail.soakTo) return { refused: `Test mode is off, so a ${what} would go to a real inbox. Send it from the Contractors tab if you mean to. Nothing was sent.` };
    if (!mail.hasKey) return { refused: "Email isn't set up yet, so there's nothing to test. Nothing was sent." };
    if (welcome && isSuper) return { refused: "A super's link gets no welcome email; test it on the company link. Nothing was sent." };
    const work = a.toWork === true;
    const to = work ? KOY_WORK_INBOX : mail.soakTo;
    const where = work ? `only to Koy's work inbox (${to})` : `only to the test inbox (${to})`;
    test = { token: link.token, to, ...(welcome ? { welcome: true } : {}), ...(work ? { direct: true } : {}) };
    view = { ...base, change: welcome ? "Send a test welcome email" : "Send a test digest", to,
      note: `${welcome ? "The real welcome email" : "Today's real weekday email"} for this link, once, marked [TEST], ${where}. Nobody on the link gets it. Test mode stays on.` };
  }
  const hash = gcPortal.hashOf({ op, token: link.token, data, test, mail: { soakTo: mail.soakTo, hasKey: mail.hasKey }, now: { contacts: cur.map(stored), customers: link.simproCustomerIds || [], welcomed: link.welcomed || {} } });
  return { op, data, test, view, hash, before: op === "attachCustomers" ? { simproCustomerIds: link.simproCustomerIds || [] } : op === "testDigest" || op === "testWelcome" ? null : { contacts: cur.map(stored) }, after };
}

function editPreviewMatches(prior, { hash, token, nowIso }) {
  if (!prior || prior.action !== "gcLink.previewEdit" || prior.ok !== true) return "That confirmPreviewId isn't a successful cc_preview_portal_edit call. Preview first and show Koy. Nothing was changed.";
  if (String(prior.docId) !== String(token)) return "That preview was for another link. Preview this one first. Nothing was changed.";
  const age = Date.parse(nowIso) - Date.parse(prior.at || "");
  if (!(age >= 0 && age <= PREVIEW_TTL_MS)) return `That preview is older than ${PREVIEW_TTL_MS / 60e3} minutes. Preview again and show Koy the fresh one. Nothing was changed.`;
  if (!prior.preview || prior.preview.hash !== hash) return "The link or the email setup changed since that preview (contacts, customers, test mode). Preview again and show Koy the fresh one. Nothing was changed.";
  return "";
}

function portalUrl(token) { return `https://homestead-electric.vercel.app/p/${token}`; }   // App.js urlOf: /p/<token>

module.exports = { ACTIONS, EDIT_OPS, KOY_WORK_INBOX, planEdit, editPreviewMatches, PREVIEW_TTL_MS, normalizeContacts, planLink, previewHash, existingFor, buildDocs, previewView, previewMatches, portalUrl };
