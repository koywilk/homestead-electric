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

const ACTIONS = ["gcLink.preview", "gcLink.create"];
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

function portalUrl(token) { return `https://homestead-electric.vercel.app/p/${token}`; }   // App.js urlOf: /p/<token>

module.exports = { ACTIONS, PREVIEW_TTL_MS, normalizeContacts, planLink, previewHash, existingFor, buildDocs, previewView, previewMatches, portalUrl };
