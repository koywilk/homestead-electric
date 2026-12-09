"use strict";
// fieldinkNotice.js — grouped notices when a GC or designer marks up a FieldInk
// contractor link (SW v741, Koy 2026-12-07).
//
// Koy: "I don't want crews, GCs and designers on the same live link." FieldInk
// now makes a contractor link (field-ink shares/<id> with kind:'contractor',
// role 'gc' | 'designer'). Asked how he wants to hear about their marks:
// "probably both" — a phone alert AND a My Day item — grouped, one notice per
// sitting, not one per mark. The FieldInk client batches a sitting and POSTs a
// summary to fieldinkContractorNotice (functions/index.js); later posts for the
// same sitting update the count silently.
//
// What this file decides (the function does the reads and writes):
//   - parseBody / checkBody: the POST body (JSON object, or a text/plain JSON
//     string from navigator.sendBeacon) and its limits
//   - decodeDoc: a Firestore REST document's typed fields → plain values
//   - checkShare: is this share a live contractor link that wants notices
//   - sittingKey: one flag key per (share, sitting)
//   - buildNotice: the flag (through claudeWork.planFlags, so the Needs you /
//     My Day "From Claude" shape and its validation stay in one place) and the
//     phone alert text
//   - rateDecision: at most 6 pushes per rolling hour per share and 1 per 3
//     minutes; at most 12 new sittings per rolling hour per share
//
// No dollar figures ever (names are stripped of "$"). Pure: no Firebase import
// (scripts/fieldink-notice-test.js runs it under node).

const CW = require("./duetWrites/claudeWork.js");

const ROUTINE = "FieldInk contractor link";
const ROLES = { gc: "GC", designer: "Designer" };
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SESSION_RE = /^[A-Za-z0-9_-]{8,40}$/;
const BODY_FIELDS = ["shareId", "session", "name", "role", "marks", "changes", "notes", "pages"];
const MAX_BODY = 8000;
const HOUR = 60 * 60 * 1000;
const PUSH_PER_HOUR = 6, PUSH_GAP_MS = 3 * 60 * 1000, SITTINGS_PER_HOUR = 12;

// Plain one-line text: no control characters, no links, no "$", trimmed and capped.
function clean(v, n) {
  return String(v == null ? "" : v).replace(/https?:\/\/\S+/gi, "").replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\$/g, "").replace(/\s{2,}/g, " ").trim().slice(0, n);
}
const isInt = (v) => typeof v === "number" && Number.isInteger(v);

// req.body may already be an object (application/json), a string or Buffer
// (text/plain from sendBeacon), or empty with the bytes on req.rawBody.
function parseBody(body, rawBody) {
  let b = body;
  if (Buffer.isBuffer(b)) b = b.toString("utf8");
  if (b && typeof b === "object" && !Array.isArray(b) && Object.keys(b).length) return { body: b };
  let s = typeof b === "string" && b.trim() ? b : "";
  if (!s && rawBody != null) s = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : String(rawBody);
  if (!s.trim()) return { error: "empty body" };
  if (s.length > MAX_BODY) return { error: "body too big" };
  try {
    const o = JSON.parse(s);
    if (!o || typeof o !== "object" || Array.isArray(o)) return { error: "body must be a JSON object" };
    return { body: o };
  } catch (e) { return { error: "body is not JSON" }; }
}

// → { ok: true, v: {...} } or { error }
function checkBody(b) {
  if (!b || typeof b !== "object" || Array.isArray(b)) return { error: "body must be a JSON object" };
  const extra = Object.keys(b).filter(k => !BODY_FIELDS.includes(k));
  if (extra.length) return { error: "unknown field " + extra.slice(0, 3).join(", ") };
  const shareId = typeof b.shareId === "string" ? b.shareId : "";
  if (!ID_RE.test(shareId)) return { error: "shareId must be 1-64 letters, digits, - or _" };
  const session = typeof b.session === "string" ? b.session : "";
  if (!SESSION_RE.test(session)) return { error: "session must be 8-40 letters, digits, - or _" };
  if (typeof b.name !== "string" || b.name.length > 60) return { error: "name must be text of 60 characters or fewer" };
  const name = clean(b.name, 60);
  if (!name) return { error: "name is required" };
  if (!ROLES[b.role]) return { error: "role must be gc or designer" };
  if (!isInt(b.marks) || b.marks < 1 || b.marks > 2000) return { error: "marks must be a whole number from 1 to 2000" };
  const changes = b.changes == null ? 0 : b.changes, notes = b.notes == null ? 0 : b.notes;
  if (!isInt(changes) || changes < 0 || changes > 2000) return { error: "changes must be a whole number 0 or more" };
  if (!isInt(notes) || notes < 0 || notes > 2000) return { error: "notes must be a whole number 0 or more" };
  const pagesIn = b.pages == null ? [] : b.pages;
  if (!Array.isArray(pagesIn) || pagesIn.length > 20 || !pagesIn.every(p => isInt(p) && p >= 0 && p <= 9999)) return { error: "pages must be a list of up to 20 page numbers" };
  const pages = [...new Set(pagesIn)].sort((x, y) => x - y);
  return { ok: true, v: { shareId, session, name, role: b.role, marks: b.marks, changes, notes, pages } };
}

// Firestore REST typed value → plain JS.
function decodeValue(v) {
  if (!v || typeof v !== "object") return null;
  if ("stringValue" in v) return v.stringValue;
  if ("booleanValue" in v) return !!v.booleanValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return Number(v.doubleValue);
  if ("timestampValue" in v) return v.timestampValue;
  if ("nullValue" in v) return null;
  if ("referenceValue" in v) return v.referenceValue;
  if ("geoPointValue" in v) return v.geoPointValue;
  if ("bytesValue" in v) return v.bytesValue;
  if ("arrayValue" in v) return ((v.arrayValue && v.arrayValue.values) || []).map(decodeValue);
  if ("mapValue" in v) return decodeFields((v.mapValue && v.mapValue.fields) || {});
  return null;
}
function decodeFields(fields) {
  const out = {};
  Object.keys(fields || {}).forEach(k => { out[k] = decodeValue(fields[k]); });
  return out;
}
const decodeDoc = (doc) => (doc && doc.fields ? decodeFields(doc.fields) : {});

// The share must be a live contractor link that wants notices and names a job.
// → { ok: true, share } or { why } (a short reason, never the share's contents).
function checkShare(share) {
  if (!share || typeof share !== "object") return { why: "not found" };
  if (share.kind !== "contractor") return { why: "not a contractor link" };
  if (share.revoked === true) return { why: "link is off" };
  if (share.notify === false) return { why: "notices are off" };
  const ccJobId = share.ccJobId == null ? "" : String(share.ccJobId).trim();
  if (!ccJobId || !/^[A-Za-z0-9_-]{1,80}$/.test(ccJobId)) return { why: "no job" };
  return {
    ok: true,
    share: {
      ccJobId,
      role: ROLES[share.role] ? share.role : "",
      forName: clean(share.forName, 60),
      planName: clean(String(share.planName || "").replace(/\.pdf$/i, ""), 120),
    },
  };
}

const sittingKey = (shareId, session) => `fi-ext-${String(shareId).slice(0, 20)}-${String(session).slice(0, 16)}`;
const flagIdFor = (shareId, session) => CW.flagId(sittingKey(shareId, session));
const plural =(n, one, many) => `${n} ${n === 1 ? one : (many || one + "s")}`;
const jobLabel = (job) => {
  const no = String((job && job.simproNo) || "").replace(/^#/, "").trim();
  const nm = clean(job && job.name, 80);
  return [no ? "#" + no : "", nm].filter(Boolean).join(" ") || "a job";
};

// v: checkBody's value; share: checkShare's share; job: the CC job's data;
// prior: the existing flag doc for this sitting (or null).
// → { flag: { id, doc, patch? }, first, push: { title, body } } or { why }.
function buildNotice(v, share, job, prior, nowIso) {
  const role = share.role || v.role;
  const who = `${v.name} (${ROLES[role]}${share.forName ? " · " + share.forName : ""})`;
  const title = `${who} added ${plural(v.marks, "mark")}`;
  const parts = [];
  if (v.changes) parts.push(plural(v.changes, "change"));
  if (v.notes) parts.push(plural(v.notes, "note"));
  const plan = share.planName ? `On the live plan "${share.planName}"` : "On the live plan";
  const sheets = v.pages.length ? ` ${v.pages.length === 1 ? "Sheet" : "Sheets"} ${v.pages.join(", ")}.` : "";
  const detail = `${plan}${parts.length ? ": " + parts.join(", ") : ""}.${sheets} Open the plan in FieldInk to see their layer.`;
  const key = sittingKey(v.shareId, v.session);
  const id = CW.flagId(key);
  const p = CW.planFlags({ flags: [{ key, routine: ROUTINE, jobId: share.ccJobId, kind: "other", ask: "done", title, detail }] },
    { [share.ccJobId]: job }, prior ? { [id]: prior } : {}, nowIso);
  if (p.refused) return { why: p.refused };
  if (p.skipped && p.skipped.length) return { why: p.skipped[0].why };
  const d = p.docs[0];
  return {
    flag: { id: d.id, doc: d.doc, patch: !!d.patch },
    first: !prior,
    result: p.results[0] && p.results[0].result,
    push: { title, body: `${jobLabel(job)} · ${share.planName ? share.planName + " · " : ""}open FieldInk to see their layer.` },
  };
}

// state: the fieldink_ext_notices/<shareId> doc ({ pushes: [ms], sittings: [ms] }) or null.
// newSitting: this post starts a new sitting (no flag yet). → { allowSitting, push, next } where next is
// the doc to write back (only recent times kept).
function rateDecision(state, nowMs, newSitting) {
  const s = state && typeof state === "object" ? state : {};
  const recent = (a) => (Array.isArray(a) ? a : []).filter(t => typeof t === "number" && t > nowMs - HOUR && t <= nowMs + 60000);
  const pushes = recent(s.pushes), sittings = recent(s.sittings);
  if (!newSitting) return { allowSitting: true, push: false, next: { pushes, sittings } };
  if (sittings.length >= SITTINGS_PER_HOUR) return { allowSitting: false, push: false, next: { pushes, sittings } };
  sittings.push(nowMs);
  const last = pushes.length ? Math.max(...pushes) : 0;
  const push = pushes.length < PUSH_PER_HOUR && nowMs - last >= PUSH_GAP_MS;
  if (push) pushes.push(nowMs);
  return { allowSitting: true, push, next: { pushes, sittings } };
}

// ── v776 ★CREW MARK ALERT★ (Koy 2026-12-09, voice: "an alert would be nice") ──
// A crew member marking a plan from their /crew link gets Koy ONE notice per
// sitting, like a contractor link: a phone alert on the sitting's first post and
// a My Day "From Claude" item (claude_flags) whose count later posts update.
// Who it is comes from the phone's own FieldInk sign-in: the body carries the
// phone's field-ink ID token, and the function reads crewdevices/<uid> and the
// crewroster row WITH that token (Firestore checks the token and the rules), so
// a made-up name or a stranger's post gets nowhere.
const CREW_ROUTINE = "FieldInk crew link";
const CREW_BODY_FIELDS = ["shareId", "session", "idToken", "marks", "changes", "notes", "pages"];
function checkCrewBody(b) {
  if (!b || typeof b !== "object" || Array.isArray(b)) return { error: "body must be a JSON object" };
  const extra = Object.keys(b).filter(k => !CREW_BODY_FIELDS.includes(k));
  if (extra.length) return { error: "unknown field " + extra.slice(0, 3).join(", ") };
  const idToken = typeof b.idToken === "string" ? b.idToken : "";
  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(idToken) || idToken.length > 4000) return { error: "sign-in missing" };
  const c = checkBody({ shareId: b.shareId, session: b.session, name: "crew", role: "gc", marks: b.marks, changes: b.changes, notes: b.notes, pages: b.pages });
  if (c.error) return c;
  const { name, role, ...v } = c.v;   // eslint-disable-line no-unused-vars
  return { ok: true, v: { ...v, idToken } };
}
// The uid inside a field-ink ID token (NOT trusted on its own: the reads below
// send the token to Firestore, which refuses a forged one).
function tokenUid(idToken) {
  try {
    const part = String(idToken || "").split(".")[1] || "";
    const o = JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
    if (!o || o.aud !== "field-ink") return "";
    const uid = String(o.sub || o.user_id || "");
    return /^[A-Za-z0-9_-]{6,128}$/.test(uid) ? uid : "";
  } catch (e) { return ""; }
}
// The phone's binding + roster row → { ok, name } or { why }.
function checkCrewIdentity(device, row) {
  if (!device || !device.crewId) return { why: "not signed in as a crew member" };
  if (!row) return { why: "not on the roster" };
  if (row.role !== "editor" || row.active !== true) return { why: "markup is off for this person" };
  const name = clean(row.name || device.crewName, 60);
  return name ? { ok: true, name, crewId: String(device.crewId) } : { why: "no name" };
}
// A crew share is a plan's own live link (not a contractor link), on, tied to a job.
function checkCrewShare(share) {
  if (!share || typeof share !== "object") return { why: "not found" };
  if (share.kind === "contractor") return { why: "a contractor link" };
  if (share.revoked === true) return { why: "link is off" };
  const ccJobId = share.ccJobId == null ? "" : String(share.ccJobId).trim();
  if (!ccJobId || !/^[A-Za-z0-9_-]{1,80}$/.test(ccJobId)) return { why: "no job" };
  return { ok: true, share: { ccJobId, planName: clean(String(share.planName || share.title || "").replace(/\.pdf$/i, ""), 120) } };
}
const crewSittingKey = (shareId, session) => `fi-crew-${String(shareId).slice(0, 20)}-${String(session).slice(0, 16)}`;
function buildCrewNotice(v, who, share, job, prior, nowIso) {
  const title = `${who.name} added ${plural(v.marks, "mark")}`;
  const plan = share.planName ? `On "${share.planName}"` : "On the plan";
  const sheets = v.pages.length ? ` ${v.pages.length === 1 ? "Sheet" : "Sheets"} ${v.pages.join(", ")}.` : "";
  const detail = `${plan}, on their own layer (Crew — ${who.name}).${sheets} It already shows on the plan and the view link. Open the plan in FieldInk to check it, hide it or delete it.`;
  const key = crewSittingKey(v.shareId, v.session);
  const id = CW.flagId(key);
  const p = CW.planFlags({ flags: [{ key, routine: CREW_ROUTINE, jobId: share.ccJobId, kind: "other", ask: "done", title, detail }] },
    { [share.ccJobId]: job }, prior ? { [id]: prior } : {}, nowIso);
  if (p.refused) return { why: p.refused };
  if (p.skipped && p.skipped.length) return { why: p.skipped[0].why };
  const d = p.docs[0];
  return {
    flag: { id: d.id, doc: d.doc, patch: !!d.patch },
    first: !prior,
    push: { title, body: `${jobLabel(job)} · ${share.planName ? share.planName + " · " : ""}open FieldInk to see their layer.` },
  };
}

module.exports = {
  ROUTINE, ROLES, PUSH_PER_HOUR, PUSH_GAP_MS, SITTINGS_PER_HOUR, MAX_BODY,
  clean, parseBody, checkBody, CREW_ROUTINE, checkCrewBody, tokenUid, checkCrewIdentity, checkCrewShare, crewSittingKey, buildCrewNotice, decodeValue, decodeDoc, checkShare, sittingKey, flagIdFor, buildNotice, rateDecision, jobLabel,
};
