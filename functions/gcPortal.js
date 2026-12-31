// ─── GC Portal: pure projection + helpers ─────────────────────────────────────
// The safety-critical wall between the crew's job docs and the outside-facing
// contractor portal (see vault spec: 08-Specs/GC Portal Link Spec.md).
//
// RULES OF THIS MODULE:
//  1. EXPLICIT ALLOWLIST ONLY. A field reaches the portal mirror because a line
//     below deliberately copies it — never by spreading/cloning a job. Anything
//     not listed here (financials, notes, crew scheduling, CO contents, other
//     GCs) is structurally incapable of leaking. Daily updates cross since v792
//     as date + phase + text only (dailyView), never who wrote them.
//  2. Every outbound string passes stripHtml() — punch/question texts carry
//     HTML from the app's contentEditable fields.
//  3. Hard caps on every list so a single job can never blow up the mirror doc.
//  4. Pure functions, no Firebase imports — unit-testable with plain node
//     (scripts/gcportal-test.js) and shared by publisher + backfill.

"use strict";
const { applyPunchTicks } = require("./punchTicks.js");   // v559: punch check-off slots overlaid before reading `done`

// Normalized matching key for a job's free-text `gc` field.
// "Robison" / "Robison " / "robison " → "robison" (confirmed real variants).
function gcKeyOf(gc) {
  return String(gc || "").trim().toLowerCase().replace(/\s+/g, " ");
}

// Strip HTML tags/entities from app rich-text. Outbound-only sanitizer.
// ORDER MATTERS (Piece 1 review): decode entities FIRST, then strip tags — the
// reverse re-materializes live markup ("&lt;img onerror=...&gt;" would survive
// as "<img onerror=...>"). Tags are stripped LAST, after all decode passes, and
// any unterminated trailing "<tag" is dropped so nothing angle-bracketed leaves.
function stripHtml(s) {
  return String(s || "")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<\/(div|p|li|ul|ol)>/gi, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#\d+;/g, " ")
    .replace(/<[^>]*>/g, "")   // strip complete tags (after decode)
    .replace(/[<>]/g, "")      // remove any residual bracket: no tag can form → no XSS,
                               // and stray "<"/">" (e.g. "12/2 <- panel") stays readable text
    .replace(/\s+/g, " ")
    .trim();
}

// Projection shape version. BUMP THIS whenever projectJobForPortal's output
// shape changes (new key, renamed key, different nesting). The mirror meta doc
// (gc_portal/{portalId}) is stamped with it on every rebuild; any active portal
// whose stamp is older is rebuilt automatically the next time the office opens
// the Contractors tab or the nightly digest runs (gcPortalHealStaleMirrors in
// index.js) — Koy 2026-09-15: "make it so they all auto rebuild". v1 = the
// pre-stamp era (no plans key); v2 = plans added (SW v405); v3 =
// hiddenPlanShares added (SW v406); v4 = punch lists added (SW v407);
// v5 = completedAt added, changeOrders {count,done,approved,awaiting,open},
// qc items lose fixedBy, updatedAt = the job envelope's real last save (v737).
const PROJECTION_VERSION = 15;   // v15 (SW v827): same shape; bumped so every portal rebuilds once and unsigned quote cards leave the job list.
// was: 14;   // v14 (SW v792): daily updates (rough + finish) and the punch items closed each day, builder portal only (`daily`).
// was: 13;   // v13 (SW v786): the job's redline walk date (redlineWalk, "YYYY-MM-DD" or "").   // v12 (SW v777): design team portals get the builder's whole job view.   // v11 (SW v771): plan files carry `at` (date added) and the office can hide one (portalHidden).
// was: 10;   // v10 (SW v757): design-team portals (audience "designer": slim view, their questions, asks "to: designer"); builder asks skip "to: designer".
// was: 9;   // v9 (SW v749): asks (what we asked the builder for). // v8 (SW v746): rough/finish inspectionTarget (the 4-way and final dates). // v7 (SW v740): added floors read their real name (punch.extras label), never the raw key. // v6 (SW v739): foreman {name, phone}

const cap = (arr, n) => (Array.isArray(arr) ? arr.slice(0, n) : []);
const str = (v, max) => stripHtml(v).slice(0, max || 300);
const bool = (v) => v === true;

// Stable content hash (FNV-1a over key-sorted JSON) for publish gating.
function hashOf(obj) {
  const json = JSON.stringify(obj, (k, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.keys(v).sort().reduce((o, kk) => { o[kk] = v[kk]; return o; }, {})
      : v
  );
  let h = 0x811c9dc5;
  for (let i = 0; i < json.length; i++) {
    h ^= json.charCodeAt(i);
    h = (h * 0x01000193) >>> 0;
  }
  return h.toString(36);
}

// Unguessable ids. token = the link secret; portalId = the mirror location.
// crypto.randomUUID is available on Node 18+ (functions runtime).
function makeToken() {
  const { randomUUID } = require("crypto");
  return randomUUID().replace(/-/g, "").slice(0, 20);
}

// URL slug for the pretty link: "Robison Build Co" → "robison-build-co-x7k2"
function makeSlug(label) {
  const base = String(label || "gc").trim().toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30) || "gc";
  const { randomUUID } = require("crypto");
  return base + "-" + randomUUID().replace(/-/g, "").slice(0, 4);
}

// Stable per-contact id. Job-super assignments (supersByJob) and digest/instant
// routing (emailRecipients/gcDigestRecipients) key off THIS, never the contact's
// display name — renaming a contact (fixing a typo, a last-name change) must
// never silently orphan their job assignments or drop them from routing
// (Phase 0 review finding). Preserved across edits by normalizeGcContacts;
// only minted fresh for a genuinely new contact.
function makeContactId() {
  const { randomUUID } = require("crypto");
  return "c_" + randomUUID().replace(/-/g, "").slice(0, 12);
}

// GC logo URL for the portal's co-brand header lockup (rendered as an <img>
// on the outside page). https-only, matching the matterport rule, or a
// root-relative path to a bundled asset in public/ ("/gc-logo-robison.png").
// Anything else — http:, javascript:, data:, protocol-relative "//" — → "".
// The https branch is an explicit charset, not \S: quotes, backticks, control
// chars, and unicode (e.g. zero-width space) must die HERE so the stored value
// stays safe even in a non-React sink (the email engine builds raw HTML).
function cleanLogoUrl(v) {
  const s = String(v || "").trim();
  if (!s || s.length > 500) return "";
  if (/^https:\/\/[A-Za-z0-9._~:/?#@!$&()*+,;=%-]+$/.test(s)) return s;
  if (/^\/[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(s)) return s;
  return "";
}

// ── punch traversal (rooms/general/hotcheck per zone) ────────────────────────
function eachPunchItem(punch, fn) {
  if (!punch || typeof punch !== "object") return;
  Object.keys(punch).forEach((zone) => {
    const z = punch[zone];
    if (!z || typeof z !== "object") return;
    (Array.isArray(z.rooms) ? z.rooms : []).forEach((room) => {
      (Array.isArray(room && room.items) ? room.items : []).forEach((it) => fn(it, room && room.name, zone));
    });
    ["general", "hotcheck"].forEach((bucket) => {
      (Array.isArray(z[bucket]) ? z[bucket] : []).forEach((it) => fn(it, bucket, zone));
    });
  });
}

function punchOpenCount(punch) {
  let n = 0;
  eachPunchItem(punch, (it) => { if (it && !it.done) n++; });
  return n;
}

// QC receipts: fromQC items with done state. v737 (projection v5): the fixer's
// first name (`fixedBy`) is gone — no crew names cross the wall at all.
function qcItemsOf(punch, max) {
  const out = [];
  eachPunchItem(punch, (it, where) => {
    if (!it || !it.fromQC) return;
    out.push({
      text: str(it.text, 200),
      where: str(where, 40),
      done: bool(it.done),
    });
  });
  return cap(out, max || 30);
}

// ── questions: totals + per-recipient rollup + per-share-link tracking ───────
function flattenQuestions(q) {
  const out = [];
  if (!q || typeof q !== "object") return out;
  ["upper", "main", "basement"].forEach((z) => {
    (Array.isArray(q[z]) ? q[z] : []).forEach((item) => { if (item && item.id) out.push(item); });
  });
  return out;
}

// v749 (Koy 2026-12-07: "give us a way to request plans ... and a text box so
// we can type appliance spec, cabinets etc"): what we asked the builder for on
// this job (job.gcAsks, written by the crew in the app). Open asks only, the
// typed text and when; the portal shows each under Needs your input with an
// upload box. [{ id, text, at }], newest first, ≤10.
// v757: an ask carries `to` ("designer" for the design team; none or
// "builder" for the builder). Each portal sees only its own.
function asksView(job, audience) {
  const forDesign = audience === "designer";
  return (Array.isArray(job && job.gcAsks) ? job.gcAsks : [])
    .filter((a) => a && a.id && a.status !== "answered" && a.status !== "withdrawn" && String(a.text || "").trim())
    .filter((a) => (a.to === "designer") === forDesign)
    .sort((a, b) => String(b.at || "").localeCompare(String(a.at || "")))
    .slice(0, 10)
    .map((a) => ({ id: str(a.id, 40), text: str(a.text, 500), at: str(a.at, 40) }));
}
// v749 (Koy 2026-12-08: "their message should show what they said so they
// don't forget what they said when we respond"): a short copy of what the
// builder sent, kept on link.requestStatuses[id].said so the portal can show
// "You said: …" above our reply. Plain text, ≤300.
function requestEcho(req) {
  const r = req && typeof req === "object" ? req : {};
  const cut = (s) => { const t = stripHtml(s).replace(/\s+/g, " ").trim(); return t.length > 300 ? t.slice(0, 297) + "…" : t; };
  const text = cut(r.text);
  const files = (Array.isArray(r.attachments) ? r.attachments : []).map((a) => a && a.name).filter(Boolean);
  const fileWord = files.length ? (files.length === 1 ? "1 file: " + files[0] : files.length + " files: " + files.slice(0, 3).join(", ") + (files.length > 3 ? "…" : "")) : "";
  switch (r.type) {
    case "date": return cut("Suggested " + (r.date || r.dateIso || "a date") + (r.timeNote ? " (" + r.timeNote + ")" : "") + (text ? ". " + text : ""));
    case "upload": return cut("Sent " + (fileWord || "files") + (text ? ". " + text : ""));
    case "inspection": {
      const which = r.inspWhich === "final" ? "Final" : "Rough (4-way)";
      const res = r.inspResult === "scheduled" ? "set for " + (r.date || r.dateIso || "a date") : r.inspResult === "pass" ? "passed" : r.inspResult === "fail" ? "failed" : "";
      const items = (Array.isArray(r.inspItems) ? r.inspItems : []).filter(Boolean);
      return cut(which + " inspection " + res + (items.length ? ": " + items.join("; ") : "") + (text ? ". " + text : ""));
    }
    case "file": return cut("Shared " + (r.fileName || fileWord || "a file") + (text ? ". " + text : ""));
    default: return cut(text || fileWord);
  }
}
// v749 (Koy 2026-12-07/08): a markup on a FieldInk contractor link lands in the
// job's GC requests like any portal message. share: fieldinkNotice.checkShare's
// share; v: its checkBody value; job: the CC job data. → the gc_requests doc
// (no token / portalId — nothing goes back to a portal).
function markupRequestFrom(v, share, job, shareId, nowIso) {
  const s = (x, n) => stripHtml(x).slice(0, n);
  const pl = (n, w) => n + " " + w + (n === 1 ? "" : "s");
  const ROLE = { gc: "GC", designer: "Designer", homeowner: "Homeowner" };
  const parts = [pl(Number(v.marks) || 0, "mark")];
  if (Number(v.changes) > 0) parts.push(pl(Number(v.changes), "change"));
  if (Number(v.notes) > 0) parts.push(pl(Number(v.notes), "note"));
  const pages = Array.isArray(v.pages) ? v.pages : [];
  const plan = share.planName ? "the live plan \"" + share.planName + "\"" : "the live plan";
  return {
    type: "markup",
    jobId: s(share.ccJobId, 64),
    jobName: s(job && job.name, 80),
    simproNo: s(job && job.simproNo, 20).replace(/^#/, ""),
    gcLabel: s(share.forName || ROLE[share.role || v.role] || "Contractor", 80),
    by: s(v.name, 60),
    text: "Added " + parts.join(", ") + " on " + plan + "." + (pages.length ? " " + (pages.length === 1 ? "Sheet " : "Sheets ") + pages.join(", ") + "." : "") + " Open the plan in FieldInk to see their layer.",
    itemId: s(shareId, 60),
    shareId: s(shareId, 60),
    status: "new",
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}
// v749: a builder's file name, made safe for a Storage path / Drive name.
function safeUploadName(name) {
  const n = String(name == null ? "" : name).replace(/[\u0000-\u001f]/g, "").replace(/[\\/]+/g, "-").trim();
  return (n || "file").slice(0, 120);
}
function isPdfName(name, contentType) {
  return /\.pdf$/i.test(String(name || "")) || /^application\/pdf$/i.test(String(contentType || ""));
}
// v750 (Koy: "plans uploaded by GC in a folder called 'GC uploads'"): the
// folder inside the job's Drive folder, and the Drive name of one file (a
// PDF keeps / gains .pdf; jobPrefix "#1402 Cougar Moon" goes in front when the
// file waits in the top-level _GC uploads folder because the job has none).
const GC_UPLOADS_FOLDER = "GC uploads";
// v770 (Koy 2026-12-09, picked the recommendation: separate folders, since Drive
// can't show who sent a file): a design team's files go into "Design uploads"
// next to "GC uploads"; a job with no Drive folder: top-level "_Design uploads".
const DESIGN_UPLOADS_FOLDER = "Design uploads";
const uploadsFolderFor = (audience) => (audience === "designer" ? DESIGN_UPLOADS_FOLDER : GC_UPLOADS_FOLDER);
// driveSync status for where a copy landed (the crew card turns it into words).
const uploadsStatusFor = (audience, hasJobFolder) => (audience === "designer" ? "design_uploads" : "gc_uploads") + (hasJobFolder ? "" : "_nojob");
function gcUploadDriveName(name, contentType, jobPrefix) {
  let n = safeUploadName(name);
  if (/^application\/pdf$/i.test(String(contentType || "")) && !/\.pdf$/i.test(n)) n += ".pdf";
  const pre = String(jobPrefix || "").replace(/[\\/]+/g, "-").replace(/\s+/g, " ").trim().slice(0, 80);
  return (pre ? pre + " - " + n : n).slice(0, 200);
}
// v749: an upload the portal may start, any type but executables / scripts.
// → "" when fine, else the reason. v768 (Koy 2026-12-09: "as big a file as
// possible"): 20 GB a file, was 2 GB. Storage takes up to 5 TiB and Drive 5 TB
// a file; 20 GB is a guard against a wrong pick, and the Drive copy now runs in
// as many runs as it takes (gcDriveCopy.js), so size no longer meets a clock.
const UPLOAD_MAX_GB = 20;
const UPLOAD_MAX_BYTES = UPLOAD_MAX_GB * 1024 * 1024 * 1024;
function uploadRefusal(name, size) {
  const n = Number(size);
  if (!isFinite(n) || n <= 0) return "empty file";
  if (n > UPLOAD_MAX_BYTES) return "over " + UPLOAD_MAX_GB + " GB";
  if (/\.(exe|bat|cmd|com|scr|msi|js|vbs|ps1|sh|app|dmg|apk|jar|html?|svg)$/i.test(String(name || ""))) return "that kind of file can't be sent";
  return "";
}

// v757 (Koy 2026-12-08, design portal: "I think they should like see their
// questions"): a question is the design team's when its "for" says designer
// (Designer / Designers / Interior designer / Design) or names the team or one
// of its people (full or first name). names null = any named "for" (used only
// for the save-time publish gate, never written to a mirror).
const DESIGNER_WORDS = new Set(["designer", "designers", "interior designer", "interior designers", "design", "design team", "the designer"]);
function questionIsForDesigner(who, names) {
  const n = (x) => String(x || "").trim().toLowerCase().replace(/\s+/g, " ");
  const first = (x) => n(x).split(" ")[0];
  const w = n(who);
  if (!w) return false;
  if (DESIGNER_WORDS.has(w)) return true;
  if (!Array.isArray(names)) return true;
  return names.some((nm) => { const full = n(nm); return !!full && (w === full || w === first(full) || first(w) === full); });
}
function questionsView(job, opts) {
  const forDesign = !!(opts && opts.audience === "designer");
  const all = flattenQuestions(job.roughQuestions).concat(flattenQuestions(job.finishQuestions));
  const byId = {};
  all.forEach((q) => { byId[q.id] = q; });

  // AUDIENCE GATE (Piece 3 review): the GC only ever sees questions that were
  // SHARED externally — never raw q.for. Mirrors the app's computeEffectiveSharedIds
  // (App.js): a question is "effectively shared" if it's in a share's explicit
  // ids OR its `for` matches a share's name (case-insensitive). A question the
  // office never shared out stays internal and structurally invisible here.
  const shares = Array.isArray(job.questionShares) ? job.questionShares : [];
  const shareNames = new Set(shares.map((sh) => String((sh && sh.name) || "").trim().toLowerCase()).filter(Boolean));
  const explicitIds = new Set();
  shares.forEach((sh) => (Array.isArray(sh && sh.ids) ? sh.ids : []).forEach((i) => explicitIds.add(i)));
  const isShared = (q) => explicitIds.has(q.id) || shareNames.has(String(q.for || "").trim().toLowerCase());

  const shared = forDesign ? all.filter((q) => questionIsForDesigner(q.for, opts.designerNames)) : all.filter(isShared);
  const open = shared.filter((q) => !q.done);
  const byFor = {};
  open.forEach((q) => {
    const who = str(q.for, 40) || "Shared";
    (byFor[who] = byFor[who] || []).push({ id: String(q.id), text: str(q.question, 200) });
  });
  // v767 (Koy 2026-12-09, voice: "they should be able to answer them right there and also copy the link easily.
  // if they want to send it to somebody." / "On both"): each questions link carries its share id, so the portal
  // can offer Copy link (the same /?questions=<job>&s=<id> page the office copies). A builder's portal lists its
  // shares but never a design team's share id (those are the design team's, on their own portal); a design team's
  // portal lists only shares named for the designer (the same test as its questions).
  const SHARE_ID = /^[A-Za-z0-9_-]{1,40}$/;
  const forDesigner = (sh) => questionIsForDesigner(sh && sh.name, forDesign ? opts.designerNames : []);
  const listed = forDesign ? shares.filter(forDesigner) : shares;
  const links = cap(listed, 12).map((sh) => {
    const ids = Array.isArray(sh && sh.ids) ? sh.ids : [];
    const known = ids.filter((i) => byId[i]);
    const answered = known.filter((i) => byId[i].done).length;
    const sid = String((sh && sh.id) || "");
    // v777 (Koy 2026-12-09, voice: "the GC should have access to all the question links for everybody ... and
    // who they need to push for answers"): the builder's portal now gets every share's id, the designer's too.
    const giveId = SHARE_ID.test(sid);
    return {
      name: str(sh && sh.name, 60) || "Link",
      ...(giveId ? { id: sid } : {}),
      sent: ids.length,
      answered,
      waiting: known.length - answered,
      createdAt: str(sh && sh.createdAt, 30),
      updatedAt: str(sh && sh.updatedAt, 30),
    };
  });
  return {
    asked: shared.length,
    answered: shared.length - open.length,
    open: open.length,
    byFor: Object.keys(byFor).map((who) => ({
      who,
      openCount: byFor[who].length,
      items: cap(byFor[who], 15),
    })),
    links,
  };
}

// ── return trips: scope + state, nothing internal ────────────────────────────
function returnTripsView(trips) {
  return cap(trips, 15).map((t) => ({
    id: String((t && t.id) || ""),
    scope: str(t && t.scope, 300),
    status: str(t && t.rtStatus, 20) || (t && t.needsSchedule ? "needs" : t && t.rtScheduled ? "scheduled" : ""),
    needsSchedule: bool(t && t.needsSchedule),
    scheduled: bool(t && t.rtScheduled),
    scheduledDate: str(t && t.scheduledDate, 30),
    targetDate: str(t && (t.needsByEnd || t.needsByStart || t.rtStatusDate), 30),
    signedOff: bool(t && t.signedOff),
    signedOffDate: str(t && t.signedOffDate, 30),
    // v737: the day a GC asked for, once the office accepted it (date only —
    // the trip is NOT marked scheduled; the portal shows "Date requested").
    requestedDate: str(t && t.gcRequestedDate, 30),
    itemCount: Array.isArray(t && t.punch) ? t.punch.length : 0,
    openItems: cap((Array.isArray(t && t.punch) ? t.punch : []).filter((p) => p && !p.done), 10)
      .map((p) => str(p.text, 160)),
  }));
}

// ── matterport: status + the walkthrough links (Koy: headline artifact) ──────
// statusDate (matterportStatusDate) is projected so the portal can show a
// scheduled/needs-by date when asking the GC to confirm or reschedule
// (v343 audit — mirror previously omitted it).
function matterportView(job) {
  // v440: Matterport turned off in the app's Job Info → Job Sections — the job
  // gets no scan, so the GC sees nothing (empty status = every portal surface
  // skips it, and gcPortalSubmit refuses a matterport date as "not needed").
  if (job && job.hiddenSections && job.hiddenSections.matterport) {
    return { status: "", statusDate: "", links: [] };
  }
  const links = (Array.isArray(job.matterportLinks) && job.matterportLinks.length
    ? job.matterportLinks
    : (job.matterportLink ? [{ label: "Main", url: job.matterportLink }] : []))
    .filter((l) => l && typeof l.url === "string" && /^https:\/\//i.test(l.url.trim()));
  return {
    status: str(job.matterportStatus, 20),
    statusDate: str(job.matterportStatusDate, 30),
    links: cap(links, 6).map((l) => ({ label: str(l.label, 40) || "Walkthrough", url: String(l.url).trim().slice(0, 500) })),
  };
}

// Membership: does this job belong on this link's portal? Default is gcKey
// match, with per-link overrides — jobIdsExclude hides a matched job (office
// privacy control), jobIdsInclude force-adds a job that doesn't match by name
// (typo'd/shared-custody). Exclude wins. Shared by publisher + rebuild so the
// live mirror and a full rebuild can never disagree.
// v737: match by Simpro customer number. When the link (GC-level union) lists
// `simproCustomerIds` AND the job's Simpro customer id is known (custId, from
// gc_config/customerMap), the customer id decides — the free-text `gc` name no
// longer matters. A job with no known customer id (no Simpro number, not yet
// looked up) and a link with no customer ids both fall back to the name match.
// Order: exclude wins → include → (a quote card stops here) → customer id → name.
// v827 (Koy 2026-12-30: "i yncheckes a quote on the whitakeer farms live link butr it
// still shows on their side"): since v804 every open Simpro quote has its own card in
// `jobs` (type "quote", no Simpro job number), and the name match put those cards on
// the builder's page as jobs at Rough 0%, next to (or instead of) the quote's own
// "Coming up" row. An unsigned quote shows ONLY under Coming up (v794); its card is a
// job there only when the office linked that card by hand, and hiding either one, the
// quote (q<N>) or the card (its id), hides both.
function jobBelongsToLink(jobId, job, link, custId) {
  if (!job || !link) return false;
  const exc = Array.isArray(link.jobIdsExclude) ? link.jobIdsExclude : [];
  if (exc.indexOf(jobId) !== -1) return false;
  const quote = isQuoteCard(job);
  if (quote) {
    const qid = quoteCardMirrorId(job);
    if (qid && exc.indexOf(qid) !== -1) return false;
  }
  const inc = Array.isArray(link.jobIdsInclude) ? link.jobIdsInclude : [];
  if (inc.indexOf(jobId) !== -1) return true;
  if (quote) return false;
  const ids = Array.isArray(link.simproCustomerIds) ? link.simproCustomerIds.map(String).filter(Boolean) : [];
  const cid = custId == null ? "" : String(custId).trim();
  if (ids.length && cid) return ids.indexOf(cid) !== -1;
  return !!link.gcKey && gcKeyOf(job.gc) === link.gcKey;
}

// ── Simpro customer map (v737) ───────────────────────────────────────────────
// gc_config/customerMap = { at, bySimproNo: { "<simproNo>": { id, name, at } } }.
// Built by the server from Simpro /jobs/{no} (read-only). Keys are digits only.
function simproNoKey(v) {
  const s = String(v == null ? "" : v).trim().replace(/^#/, "").trim();
  return /^\d{1,12}$/.test(s) ? s : "";
}
// The job's Simpro customer id from the map, or "" when unknown.
function customerIdFor(job, bySimproNo) {
  const k = simproNoKey(job && job.simproNo);
  if (!k || !bySimproNo || typeof bySimproNo !== "object") return "";
  const e = bySimproNo[k];
  return e && e.id ? String(e.id) : "";
}
// One Simpro /jobs/{no} record → { id, name } ("" id when it carries no customer).
function customerFromSimproJob(rec) {
  if (!rec || typeof rec !== "object") return null;
  const c = rec.Customer && typeof rec.Customer === "object" ? rec.Customer : {};
  const id = c.ID == null ? "" : String(c.ID).trim();
  const name = String(c.CompanyName || "").trim() ||
    [c.GivenName, c.FamilyName].map((x) => String(x || "").trim()).filter(Boolean).join(" ");
  return { id: /^\d{1,12}$/.test(id) ? id : "", name: stripHtml(name).slice(0, 80) };
}
// Which Simpro numbers need a (re)lookup: live (non-archived, non-deleted,
// non-quote) jobs with a Simpro number that is missing from the map or whose
// entry is older than maxAgeDays. Unique, in job order.
function customerMapTodo(jobs, bySimproNo, nowMs, maxAgeDays) {
  const map = bySimproNo && typeof bySimproNo === "object" ? bySimproNo : {};
  const maxAge = (Number(maxAgeDays) || 30) * 86400000;
  const now = Number(nowMs) || Date.now();
  const out = [], seen = new Set();
  (Array.isArray(jobs) ? jobs : []).forEach((j) => {
    if (!j || j.archived === true || j.deleted === true || j.archivedAt || j.type === "quote") return;
    const k = simproNoKey(j.simproNo);
    if (!k || seen.has(k)) return;
    seen.add(k);
    const e = map[k];
    const at = e && e.at ? Date.parse(e.at) : NaN;
    if (!e || !isFinite(at) || now - at > maxAge) out.push(k);
  });
  return out;
}
// Office-supplied customer ids for a link: digits only, ≤10, deduped, strings.
// Returns null when the input is not a valid list (the callable refuses it).
function cleanCustomerIds(arr) {
  if (!Array.isArray(arr)) return null;
  const out = [];
  for (const v of arr) {
    const s = String(v == null ? "" : v).trim();
    if (!/^\d{1,12}$/.test(s)) return null;
    if (out.indexOf(s) === -1) out.push(s);
  }
  return out.length > 10 ? null : out;
}

// v773 (Koy 2026-12-09, "Add it to the job"): the job card's Design team pick
// links one job to a design team portal (or unlinks it) without resending the
// whole list, so two quick taps can't undo each other. Applies one add and/or
// one remove to a link's include + exclude lists. A bad id → null (refused).
// → { include, exclude, changed }.
function jobIdIsClean(id) { return typeof id === "string" && id.length > 0 && id.length <= 64 && !/[\/.~*\[\]#$]/.test(id); }
function applyJobLinkChange(include, exclude, addId, removeId) {
  const inc = (Array.isArray(include) ? include : []).map(String).filter(Boolean);
  const exc = (Array.isArray(exclude) ? exclude : []).map(String).filter(Boolean);
  const add = addId == null || addId === "" ? null : String(addId);
  const rem = removeId == null || removeId === "" ? null : String(removeId);
  if ((add !== null && !jobIdIsClean(add)) || (rem !== null && !jobIdIsClean(rem))) return null;
  let nextInc = inc.slice(), nextExc = exc.slice();
  if (rem !== null) nextInc = nextInc.filter((x) => x !== rem);
  if (add !== null) {
    if (nextInc.indexOf(add) === -1) nextInc.push(add);
    nextExc = nextExc.filter((x) => x !== add);
  }
  nextInc = nextInc.slice(0, 500);
  const changed = nextInc.join("\u0000") !== inc.join("\u0000") || nextExc.join("\u0000") !== exc.join("\u0000");
  return { include: nextInc, exclude: nextExc, changed };
}

// ── One-tap create (v744) ────────────────────────────────────────────────────
// Koy, 2026-12-07: "anything robison should be them" and "can you simplify the
// creating of a contractor portal". A new link picks up the builder's Simpro
// customer on its own, but ONLY when it is safe: every name-matched job whose
// customer is known must be billed to a customer whose name is the builder's
// (e.g. "Robison Build Co" for GC "Robison"). If even one job is billed to
// someone else (a homeowner), attaching would drop that job off the portal
// (the customer id decides once a link has ids), so none are attached and the
// link keeps matching by name, exactly as before.
function alnumKey(s) { return String(s || "").toLowerCase().replace(/[^a-z0-9]/g, ""); }
function customerNameMatchesGc(customerName, gcKey) {
  const a = alnumKey(customerName), b = alnumKey(gcKey);
  if (a.length < 3 || b.length < 3) return false;
  return a.indexOf(b) === 0 || b.indexOf(a) === 0;
}
// matchedJobs: name-matched live jobs ({ simproNo }); bySimproNo: the customer
// map. → { ids: [...] (to attach, ≤10), names: { id: name }, blockedBy: n }
function autoCustomerIdsFor(matchedJobs, bySimproNo, gcKey) {
  const map = bySimproNo && typeof bySimproNo === "object" ? bySimproNo : {};
  const ids = [], names = {};
  let blockedBy = 0;
  (Array.isArray(matchedJobs) ? matchedJobs : []).forEach((j) => {
    const k = simproNoKey(j && j.simproNo);
    const e = k ? map[k] : null;
    if (!e || !e.id) return;   // unknown customer: the job still matches by name
    const id = String(e.id);
    if (!customerNameMatchesGc(e.name, gcKey)) { blockedBy++; return; }
    if (ids.indexOf(id) === -1) { ids.push(id); names[id] = String(e.name || ""); }
  });
  if (blockedBy || ids.length > 10) return { ids: [], names: {}, blockedBy };
  return { ids, names, blockedBy: 0 };
}

// ── v794: pending Simpro quotes on builder portals ──────────────────────────
// Koy, 2026-12-11: "I think we need to add in the builders' quotes on their
// pending jobs so they can see their pending jobs that are coming up and upload
// files to those ... for example, Whitaker Farms for Branca. We did the redline
// walk ... They haven't signed the job quote yet, so it's still a quote in
// Simpro." A pending quote shows on the builder's portal as "Coming up", with
// Send us plans. It lives in its own mirror collection (gc_portal/{id}/quotes),
// never in .../jobs, so job rebuilds, digests and emails never touch it.
// Pending = open in Simpro, not made into a job yet, not a change order quote,
// not one of our own (customer Homestead Electric). Never a price: the
// projection below copies the name only (v827; it held the number and site too).
const QUOTE_ARCHIVE = 72, QUOTE_CONVERT = 74, QUOTE_CHANGE_ORDER = 395;
const QUOTE_OWN_CUSTOMER_IDS = ["3"];   // Simpro customer 3 = Homestead Electric (internal quotes)
function quoteNoKey(v) {
  const s = String(v == null ? "" : v).trim().replace(/^#/, "").replace(/^q/i, "").trim();
  return /^\d{1,9}$/.test(s) ? s : "";
}
// The portal id of a quote ("q2443"), and whether an id is one.
function quoteMirrorId(quoteNo) { const k = quoteNoKey(quoteNo); return k ? "q" + k : ""; }
// v795 (Koy 2026-12-11, voice: "if we added like a report a bug or send a
// request for a new feature or something ... I want that feature added"): a
// builder or design team sends "Something's not working" or "An idea" from
// their portal. Pure: checks what the portal sent. kind problem | idea; text
// 3–2000 characters; by ≤60; jobId only as a plain id (the server checks it's
// on this portal); at most 3 photos, each from the portal's own upload area.
const FEEDBACK_KINDS = ["problem", "idea"];
function feedbackFrom(data) {
  const d = data && typeof data === "object" ? data : {};
  const kind = FEEDBACK_KINDS.includes(String(d.kind)) ? String(d.kind) : "";
  if (!kind) return { ok: false, reason: "pick problem or idea" };
  const text = stripHtml(String(d.text == null ? "" : d.text)).trim().slice(0, 2000);
  if (text.length < 3) return { ok: false, reason: "say what happened or what you'd like" };
  const by = stripHtml(String(d.by == null ? "" : d.by)).trim().slice(0, 60);
  const jobId = /^[A-Za-z0-9_-]{1,64}$/.test(String(d.jobId || "")) ? String(d.jobId) : "";
  const photos = (Array.isArray(d.attachments) ? d.attachments : []).slice(0, 3).map((a) => ({
    name: stripHtml(String((a && a.name) || "photo")).slice(0, 120) || "photo",
    url: (typeof (a && a.url) === "string" && a.url.startsWith(GC_UPLOAD_URL_PREFIX)) ? a.url.slice(0, 700) : "",
  })).filter((a) => a.url);
  return { ok: true, kind, text, by, jobId, photos };
}
// The Needs you / My Day item for Koy (claude_flags via claudeWork.planFlags).
// Plain words, the company, who sent it and the job if they picked one.
function feedbackFlagSpec(rec) {
  const r = rec || {};
  const what = r.kind === "problem" ? "says something isn't working" : "has an idea for the portal";
  const company = String(r.gcLabel || "A builder").replace(/\s+—\s+.*$/, "").slice(0, 60);
  const title = (company + " " + what).slice(0, 160);
  const parts = [];
  parts.push((r.by ? r.by + (r.audience === "designer" ? " (design team)" : "") + " wrote" : "They wrote") + ": \"" + String(r.text || "") + "\"");
  if (r.jobName) parts.push("About the job: " + r.jobName + (r.onQuote ? " (quote, not signed yet)" : "") + ".");
  if (Array.isArray(r.photos) && r.photos.length) parts.push((r.photos.length === 1 ? "Photo" : "Photos") + ": " + r.photos.map((p) => p.url).join(" "));
  parts.push("Sent from their portal. Nothing is sent back to them from here.");
  return {
    key: "portal-feedback-" + String(r.id || ""),
    routine: "Portal problem or idea",
    kind: "other",
    ask: "done",
    title,
    detail: parts.join("\n").slice(0, 3000),
  };
}

// v798 (Koy 2026-12-13, voice: "Can you check and see if anybody has used the
// portals yet?" ... "I would like to know, yes."): each portal link counts its
// own opens, like the question links do (link_opens). Pure: the next state of
// gc_link_opens/{token} after one open, or null when the same phone opened it
// in the last 30 minutes (the page also holds back for 30 minutes). Rough
// device label only (iPhone · Safari); no IP, place or name. At most 40 phones
// are kept one by one; past that they add up under "d_more".
const PORTAL_OPEN_THROTTLE_MS = 30 * 60 * 1000;
const PORTAL_OPEN_MAX_DEVICES = 40;
function portalOpenDeviceId(v) { const s = String(v == null ? "" : v); return /^[A-Za-z0-9_-]{3,40}$/.test(s) ? s : "d_unknown"; }
function portalOpenLabel(v) {
  const s = stripHtml(String(v == null ? "" : v)).replace(/[^A-Za-z0-9 ·]/g, "").trim().slice(0, 40);
  return s || "Unknown device";
}
function nextPortalOpens(prev, open) {
  const p = prev && typeof prev === "object" ? prev : {};
  const o = open && typeof open === "object" ? open : {};
  const nowIso = String(o.nowIso || "");
  const nowMs = Date.parse(nowIso);
  if (!isFinite(nowMs)) return null;
  const devices = p.devices && typeof p.devices === "object" ? { ...p.devices } : {};
  let id = portalOpenDeviceId(o.deviceId);
  if (!devices[id] && Object.keys(devices).length >= PORTAL_OPEN_MAX_DEVICES) id = "d_more";
  const cur = devices[id] && typeof devices[id] === "object" ? devices[id] : null;
  const lastMs = cur ? Date.parse(cur.lastAt || "") : NaN;
  if (isFinite(lastMs) && nowMs - lastMs < PORTAL_OPEN_THROTTLE_MS && nowMs >= lastMs) return null;
  devices[id] = {
    label: id === "d_more" ? "Other phones" : portalOpenLabel(o.label),
    opens: ((cur && Number(cur.opens)) || 0) + 1,
    firstAt: (cur && cur.firstAt) || nowIso,
    lastAt: nowIso,
  };
  return {
    opens: (Number(p.opens) || 0) + 1,
    firstAt: p.firstAt || nowIso,
    lastAt: nowIso,
    devices,
  };
}
// What the office sees for one link (the Contractors tab, admins only).
function portalOpensView(d) {
  const x = d && typeof d === "object" ? d : null;
  if (!x || !(Number(x.opens) > 0)) return null;
  const devices = {};
  Object.entries(x.devices && typeof x.devices === "object" ? x.devices : {}).slice(0, PORTAL_OPEN_MAX_DEVICES + 1).forEach(([k, v]) => {
    if (!v || typeof v !== "object") return;
    devices[k] = { label: String(v.label || "Unknown device").slice(0, 40), opens: Number(v.opens) || 0, lastAt: String(v.lastAt || "") };
  });
  return { opens: Number(x.opens) || 0, firstAt: String(x.firstAt || ""), lastAt: String(x.lastAt || ""), devices };
}

// v827: a quote card = a `jobs` record that is still a Simpro quote (v804).
function isQuoteCard(job) { return !!job && String(job.type || "").toLowerCase() === "quote"; }
// The portal id ("q<N>") of the quote a card stands for, "" when it carries no number
// or isn't a quote (a signed card keeps its simproQuoteNo, so type decides).
function quoteCardMirrorId(job) { return isQuoteCard(job) ? quoteMirrorId(job.simproQuoteNo) : ""; }
// v827: a link that hides a quote's CARD hides the quote too. exclude = the link's list,
// cardsById = { cardId: job data } for the ids on it that aren't q<N>.
// → { exclude: the list plus those quotes' ids, hiddenBy: { q<N>: [cardId] } }.
function expandQuoteHides(exclude, cardsById) {
  const list = (Array.isArray(exclude) ? exclude : []).map(String).filter(Boolean);
  const out = new Set(list), hiddenBy = {};
  list.forEach((id) => {
    const qid = quoteCardMirrorId(cardsById && cardsById[id]);
    if (!qid) return;
    out.add(qid);
    (hiddenBy[qid] = hiddenBy[qid] || []).push(id);
  });
  return { exclude: [...out], hiddenBy };
}
// v827: a quote was signed and its card is now the job card (same record, same id). A
// hide put on it while it was a quote was about the quote, so it must not silently hide
// the job: the card's id comes off the list and the quote's own id stays in its place.
// → the new list, or null when nothing changes.
function hidesAfterSigned(exclude, cardId, quoteNo) {
  const list = (Array.isArray(exclude) ? exclude : []).map(String).filter(Boolean);
  const id = String(cardId == null ? "" : cardId);
  if (!id || list.indexOf(id) === -1) return null;
  const next = list.filter((x) => x !== id);
  const qid = quoteMirrorId(quoteNo);
  if (qid && next.indexOf(qid) === -1) next.push(qid);
  return next;
}
function isQuoteMirrorId(id) { return /^q\d{1,9}$/.test(String(id == null ? "" : id)); }
function quoteCustomerOf(q) {
  const c = q && q.Customer && typeof q.Customer === "object" ? q.Customer : {};
  const id = c.ID == null ? "" : String(c.ID).trim();
  const name = String(c.CompanyName || "").trim() ||
    [c.GivenName, c.FamilyName].map((x) => String(x || "").trim()).filter(Boolean).join(" ");
  return { id: /^\d{1,12}$/.test(id) ? id : "", name: stripHtml(name).slice(0, 80) };
}
function quoteIsPending(q) {
  if (!q || typeof q !== "object" || !quoteNoKey(q.ID)) return false;
  if (q.IsClosed === true) return false;
  if (q.JobNo != null && String(q.JobNo).trim() !== "" && String(q.JobNo).trim() !== "0") return false;   // made into a job already
  const st = q.Status && typeof q.Status === "object" ? q.Status : {};
  const sid = Number(st.ID), sname = String(st.Name || "");
  if (sid === QUOTE_ARCHIVE || sid === QUOTE_CONVERT || sid === QUOTE_CHANGE_ORDER) return false;
  if (/archive|convert to job|change order/i.test(sname)) return false;
  const cust = quoteCustomerOf(q);
  if (!cust.id || QUOTE_OWN_CUSTOMER_IDS.indexOf(cust.id) !== -1) return false;
  return true;
}
// Does a pending quote belong on this builder's portal? m = the GC-level
// membership (gcPortalGcMembership). Hidden (excluded) by the office → no.
// Customer ids on the link decide; with none, the Simpro customer's name must
// match the builder's name (same rule a new link uses to pick up customers).
// Design team portals get no quotes.
function quoteBelongsToLink(q, m) {
  if (!q || !m || m.audience === "designer" || isDesignKey(m.gcKey)) return false;
  const id = quoteMirrorId(q.ID);
  if (!id) return false;
  const exc = Array.isArray(m.jobIdsExclude) ? m.jobIdsExclude.map(String) : [];
  if (exc.indexOf(id) !== -1) return false;
  const cust = quoteCustomerOf(q);
  if (!cust.id) return false;
  const ids = Array.isArray(m.simproCustomerIds) ? m.simproCustomerIds.map(String).filter(Boolean) : [];
  if (ids.length) return ids.indexOf(cust.id) !== -1;
  return customerNameMatchesGc(cust.name, m.gcKey);
}
// Would it be on the portal if the office hadn't hidden it? (the Contractors
// tab lists hidden ones too, so they can be shown again)
function quoteMatchesLinkIgnoringHide(q, m) {
  return quoteBelongsToLink(q, { ...(m || {}), jobIdsExclude: [] });
}
const quoteText = (v) => stripHtml(String(v == null ? "" : v)).replace(/\s+/g, " ").trim();
// The portal's copy of a pending quote: the job name and nothing else (v827, Koy
// 2026-12-30: "maybe leave them but dont have any info in them", then "name only").
// Allowlist: no quote number, site, address, date, price, status, salesperson or
// contact. The builder's browser can read this doc, so leaving a field off the screen
// isn't enough. The id stays q<N>: uploads, hides and signing all go by it. No name in
// Simpro → a plain label, never the number or the site.
const QUOTE_NO_NAME = "Job without a name yet";
function projectQuoteForPortal(q) {
  const no = quoteNoKey(q && q.ID);
  if (!no) return null;
  return { id: "q" + no, kind: "quote", name: quoteText(q.Name).slice(0, 80) || QUOTE_NO_NAME };
}
// The OFFICE's row for the same quote (gc_quote_index, server-only → the Contractors
// tab): keeps the number and the site.
function quoteOfficeRow(q) {
  const no = quoteNoKey(q && q.ID);
  if (!no) return null;
  const site = quoteText(q.Site && q.Site.Name).slice(0, 120);
  const name = quoteText(q.Name).slice(0, 80) || site.slice(0, 80) || ("Quote #" + no);
  return { id: "q" + no, quoteNo: no, name, address: site && site.toLowerCase() !== name.toLowerCase() ? site : "" };
}
// A portal quote saved before v827 also holds quoteNo, address and issued, and its name
// can be "Quote #N". → the doc to save in its place, or null when it is already clean.
// Lets a portal rebuild clean them without waiting for Simpro (the next quote sync
// rewrites them from Simpro anyway).
function slimSavedQuote(doc) {
  const d = doc && typeof doc === "object" ? doc : {};
  if (!isQuoteMirrorId(d.id)) return null;
  const raw = quoteText(d.name).slice(0, 80);
  const next = { id: String(d.id), kind: "quote", name: !raw || /^quote\s*#?\s*\d+$/i.test(raw) ? QUOTE_NO_NAME : raw };
  const same = Object.keys(d).length === 3 && d.kind === next.kind && d.name === next.name;
  return same ? null : next;
}
// The open-quotes read is good enough to act on only when every page came back.
function quotesFromPages(pages) {
  const out = [];
  for (const p of Array.isArray(pages) ? pages : []) {
    if (!Array.isArray(p)) return null;
    p.forEach((q) => { if (q && typeof q === "object") out.push(q); });
  }
  return out;
}

// v745: one company link per builder. The oldest ACTIVE company link (not a
// per-super link) among `links`, or null. Oldest = the one most likely already
// sent to the builder.
function oldestCompanyLink(links) {
  const live = (Array.isArray(links) ? links : [])
    .filter((l) => l && l.token && l.revoked !== true && l.kind !== "super");
  if (!live.length) return null;
  return live.slice().sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")) || String(a.token).localeCompare(String(b.token)))[0];
}
// v745: builders with more than one active company link → [{ gcKey, keep, extras: [...] }]
// keep = the oldest; extras = the rest, oldest first.
function duplicateCompanyLinks(links) {
  const by = new Map();
  (Array.isArray(links) ? links : []).forEach((l) => {
    if (!l || !l.token || l.revoked === true || l.kind === "super" || !l.gcKey) return;
    if (!by.has(l.gcKey)) by.set(l.gcKey, []);
    by.get(l.gcKey).push(l);
  });
  const out = [];
  by.forEach((arr, gcKey) => {
    if (arr.length < 2) return;
    const keep = oldestCompanyLink(arr);
    out.push({ gcKey, keep, extras: arr.filter((l) => l.token !== keep.token)
      .sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || ""))) });
  });
  return out.sort((a, b) => b.extras.length - a.extras.length || a.gcKey.localeCompare(b.gcKey));
}

// v746 (Koy 2026-12-07: "they need an easy way to upload inspection dates, as
// well as put in failed items and attachments etc."): the builder's inspection
// report from the portal, checked and shaped. which: rough (the 4-way) | final.
// result: scheduled (needs a date) | pass | fail (one failed item per line of
// text, or only attachments, e.g. the inspector's report). → { ok, fields } or
// { ok:false, reason }.
function inspectionRequestFrom(data) {
  const d = data && typeof data === "object" ? data : {};
  const which = String(d.inspWhich || "");
  const result = String(d.inspResult || "");
  if (["rough", "final"].indexOf(which) === -1) return { ok: false, reason: "pick rough or final" };
  if (["scheduled", "pass", "fail"].indexOf(result) === -1) return { ok: false, reason: "pick scheduled, passed or failed" };
  const dateIso = /^\d{4}-\d{2}-\d{2}$/.test(String(d.dateIso || "")) ? String(d.dateIso) : "";
  if (result === "scheduled" && !dateIso) return { ok: false, reason: "date required" };
  const items = result === "fail"
    ? String(d.text || "").split(/\r?\n/).map((x) => stripHtml(x).replace(/^\s*[-*•\d.)]+\s*/, "").trim()).filter(Boolean).slice(0, 30).map((x) => x.slice(0, 300))
    : [];
  const hasFiles = Array.isArray(d.attachments) && d.attachments.length > 0;
  if (result === "fail" && !items.length && !hasFiles) return { ok: false, reason: "add a failed item or the report" };
  return { ok: true, fields: { inspWhich: which, inspResult: result, inspItems: items, itemId: "insp_" + which, dateIso } };
}

// ── GC requests → crew (v737) ────────────────────────────────────────────────
// The crew-readable copy of a gc_requests doc (gc_inbox/{id}, client-readable).
// EXPLICIT allowlist: never the link token or portalId (the token is the GC's
// secret; gc_inbox is readable by anyone with the app).
function gcInboxDocFrom(id, req) {
  const r = req && typeof req === "object" ? req : {};
  const s = (v, n) => String(v == null ? "" : v).slice(0, n);
  const att = (Array.isArray(r.attachments) ? r.attachments : []).slice(0, 10)   // v749: an upload carries up to 10
    .filter((a) => a && typeof a.url === "string" && /^https:\/\//.test(a.url))
    .map((a) => ({ name: s(a.name, 120) || "file", url: s(a.url, 700), ...(Number(a.size) > 0 ? { size: Number(a.size) } : {}) }));
  const now = new Date().toISOString();
  const status = ["new", "applied", "dismissed"].indexOf(r.status) !== -1 ? r.status : "new";
  return {
    id: s(id, 64),
    jobId: s(r.jobId, 64),
    jobName: s(r.jobName, 80),
    simproNo: s(r.simproNo, 20),
    quoteNo: /^\d{1,9}$/.test(String(r.quoteNo || "")) && !(r.carriedAt || r.fromQuote) ? String(r.quoteNo) : "",   // v794: a quote that isn't signed yet (v802: not once it's moved onto its job)
    gcLabel: s(r.gcLabel, 80),
    type: s(r.type, 20),
    by: s(r.by, 60),
    text: s(r.text, 4000),
    date: s(r.date, 40),
    dateIso: /^\d{4}-\d{2}-\d{2}$/.test(String(r.dateIso || "")) ? String(r.dateIso) : "",
    timeNote: s(r.timeNote, 40),
    dateKind: s(r.dateKind, 20),
    itemId: s(r.itemId, 60),
    // v746: a builder's inspection report (type "inspection")
    inspWhich: ["rough", "final"].indexOf(r.inspWhich) !== -1 ? r.inspWhich : "",
    inspResult: ["scheduled", "pass", "fail"].indexOf(r.inspResult) !== -1 ? r.inspResult : "",
    inspItems: (Array.isArray(r.inspItems) ? r.inspItems : []).slice(0, 30).map((x) => s(x, 300)).filter(Boolean),
    fileName: s(r.fileName, 200),
    fileUrl: /^https:\/\//.test(String(r.fileUrl || "")) ? s(r.fileUrl, 500) : "",
    attachments: att,
    status,
    createdAt: s(r.createdAt || now, 40),
    updatedAt: s(r.updatedAt || r.createdAt || now, 40),
    handledBy: s(r.handledBy, 60),
    handledAt: s(r.handledAt, 40),
    reply: s(r.reply, 1000),
    // v802: it went straight onto the job (gcAutoApply). The undo material stays
    // server-only on gc_requests; the crew copy only says whether there is one.
    landedAt: r.auto && r.auto.landedAt ? s(r.auto.landedAt, 40) : "",
    autoSummary: r.auto ? s(r.auto.summary, 300) : "",
    canUndo: !!(r.auto && Array.isArray(r.auto.undo) && r.auto.undo.length && !r.auto.undoneAt && r.status === "applied"),
    autoUndoneAt: r.auto && r.auto.undoneAt ? s(r.auto.undoneAt, 40) : "",
    autoUndoneBy: r.auto && r.auto.undoneBy ? s(r.auto.undoneBy, 60) : "",
    autoWhy: s(r.autoWhy, 300),
    ...requestMarksOf(r),   // v818: seen / cleared in the dashboard's Portals hub
  };
}
// ── v818 Seen and Clear (Koy 2026-12-21: "there is no way for me to clear a builders or
// designers request or like show them ive seen it or anything"). Two marks of our own on a
// request, apart from its status: status "applied" is set by the machine the moment a request
// lands on its job, so it can't mean a person looked. Neither mark touches the job.
//   seenAt / seenBy        the sender's portal says "Seen by Homestead" (no email, no name)
//   clearedAt / clearedBy  off the office's Coming in list; the sender sees nothing
const NO_MARKS = { seenAt: "", seenBy: "", clearedAt: "", clearedBy: "" };
function requestMarksOf(r) {
  const x = r && typeof r === "object" ? r : {};
  const s = (v, n) => String(v == null ? "" : v).slice(0, n);
  return { seenAt: s(x.seenAt, 40), seenBy: s(x.seenBy, 60), clearedAt: s(x.clearedAt, 40), clearedBy: s(x.clearedBy, 60) };
}
// What one tap changes. null = not a mark we know. Tapping the same one twice keeps the first
// time, so a second person's tap never moves the date the sender already sees.
function requestMarkPatch(action, req, who, nowIso) {
  const cur = requestMarksOf(req), by = String(who || "").slice(0, 60);
  switch (action) {
    case "seen": return cur.seenAt ? { seenAt: cur.seenAt, seenBy: cur.seenBy } : { seenAt: nowIso, seenBy: by };
    case "unseen": return { seenAt: "", seenBy: "" };
    case "clear": return cur.clearedAt ? { clearedAt: cur.clearedAt, clearedBy: cur.clearedBy } : { clearedAt: nowIso, clearedBy: by };
    case "unclear": return { clearedAt: "", clearedBy: "" };
    default: return null;
  }
}
// The sender's own copy on their link (link.requestStatuses[id]) once we've seen it. An entry
// that is there keeps everything it had. One that isn't (trimmed off, a contact list change,
// portal feedback) comes back WITHOUT its itemId: with it, an old sent date would count as
// answering an ask the portal is showing again. respondedAt is never set: the daily email
// reads it. Returns null when there is nothing to change.
function seenStatusEntry(prev, req, seenAt) {
  const has = !!prev && typeof prev === "object";
  if (!has && !seenAt) return null;
  const r = req && typeof req === "object" ? req : {};
  const at = String(r.createdAt || r.at || "").slice(0, 40), said = requestEcho(r);
  if (has) return { ...prev, ...(prev.at ? {} : { at }), ...(prev.said ? {} : { said }), seenAt: String(seenAt || "") };
  return { status: ["applied", "dismissed"].indexOf(r.status) !== -1 ? r.status : "new", ...(r.auto && r.auto.landedAt && !r.auto.undoneAt ? { auto: true } : {}),
    type: String(r.type || "").slice(0, 20), jobId: String(r.jobId || "").slice(0, 64), at, said, seenAt: String(seenAt) };
}
// link.requestStatuses: keep the newest `max` entries by at/respondedAt, but
// never drop an entry still "new" (the portal shows "Sent, we'll confirm" from
// it) — up to a HARD cap of 200 entries in total: past that, the oldest "new"
// entries go too, so a flood of submits can never grow the link doc unbounded.
const REQUEST_STATUSES_HARD_CAP = 200;
function trimRequestStatuses(map, max) {
  const lim = Math.min(Number(max) || 60, REQUEST_STATUSES_HARD_CAP);
  const src = map && typeof map === "object" && !Array.isArray(map) ? map : {};
  const keys = Object.keys(src);
  if (keys.length <= lim) return { ...src };
  const when = (e) => { const w = String((e && (e.respondedAt || e.at)) || ""), seen = String((e && e.seenAt) || ""); return seen > w ? seen : w; };   // v818: just marked seen = recent
  const newestFirst = (a, b) => when(src[b]).localeCompare(when(src[a]));
  const isNew = (k) => (src[k] || {}).status === "new";
  const keepNew = keys.filter(isNew).sort(newestFirst).slice(0, REQUEST_STATUSES_HARD_CAP);
  const rest = keys.filter((k) => !isNew(k)).sort(newestFirst);
  const room = Math.max(0, lim - keepNew.length);
  const out = {};
  keepNew.concat(rest.slice(0, room)).forEach((k) => { out[k] = src[k]; });
  return out;
}
// Who may answer a GC request (gcInboxRespond): admins/managers, or the job's
// own foreman / lead / junior foreman. NO prefix matching: the user's full
// roster name must equal the job field (case-insensitive, trimmed). One
// allowance: a single-word job field ("Gage") matches when it equals the
// user's FIRST name AND the user is the only roster name with that first name —
// which needs `rosterNames` (the server's user list); without it, exact only.
// `access` = the server's tier.
function canRespondToGcRequest(user, access, job, rosterNames) {
  if (!user || user.active === false) return false;
  if (access === "admin" || access === "manager") return true;
  const lc = (v) => String(v == null ? "" : v).trim().toLowerCase().replace(/\s+/g, " ");
  const me = lc(user.name);
  if (!me || !job || typeof job !== "object") return false;
  const first = me.split(" ")[0];
  const roster = Array.isArray(rosterNames) ? rosterNames.map(lc).filter(Boolean) : null;
  const firstIsUnique = !!roster && me.indexOf(" ") !== -1 &&
    roster.filter((n) => n.split(" ")[0] === first).length === 1 && roster.indexOf(me) !== -1;
  const same = (a) => {
    const x = lc(a);
    if (!x || x === "unassigned") return false;
    if (x === me) return true;
    return x.indexOf(" ") === -1 && x === first && firstIsUnique;
  };
  return [job.foreman, job.lead, job.juniorForeman, job.jrForeman].some(same);
}
// The people on a job who hear about a GC request: foreman, lead, junior
// foreman (when a job carries one). Unique, no blanks / "Unassigned".
function gcRequestCrewNames(job) {
  const out = [], seen = new Set();
  [job && job.foreman, job && job.lead, job && job.juniorForeman, job && job.jrForeman].forEach((n) => {
    const s = String(n == null ? "" : n).trim();
    const k = s.toLowerCase();
    if (!s || k === "unassigned" || seen.has(k)) return;
    seen.add(k); out.push(s);
  });
  return out;
}

// ── THE projection: one job → its portal view (or null to exclude) ──────────
// Plans for the portal. Koy 2026-09-15: "no plans are appearing there at all" —
// the portal's Documents section only ever had a placeholder; nothing projected.
// Two sources, both from the job's own Plans & Links tab: the plans folder link
// (`planLink`) and the uploaded plan PDFs (`planFiles`, Firebase Storage —
// {id,name,url,storagePath,type,size}; only name+url cross the wall).
// https-only, names stripped, capped. Deliberately NOT included: lighting/panel
// schedule links and FieldInk live-plan shares — explicit allowlist, add on purpose.
// v771 (Koy 2026-12-09, voice: "show the exact date that the plan was put in
// there. Easily visible. They can check that if they have more updated ones"):
// each plan file carries `at` (the day it went on the job: planFiles[].uploadedAt,
// a plain ISO date or "" when an older file never recorded one). A file the
// office hid from the portals (planFiles[].portalHidden, the job's Plans list
// Hide button) never crosses; Plans files still show by themselves otherwise.
const ISO_RE = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/;
function plansView(job) {
  const out = [];
  const link = typeof job.planLink === "string" ? job.planLink.trim() : "";
  if (/^https:\/\//i.test(link)) out.push({ kind: "link", label: "Plans folder", url: link.slice(0, 500) });
  const files = Array.isArray(job.planFiles) ? job.planFiles : [];
  cap(files.filter((f) => f && f.portalHidden !== true && typeof f.url === "string" && /^https:\/\//i.test(f.url.trim())), 12)
    .forEach((f) => out.push({ kind: "file", label: str(f.name, 80) || "Plan file", url: String(f.url).trim().slice(0, 700),
      at: ISO_RE.test(String(f.uploadedAt || "")) ? String(f.uploadedAt).slice(0, 30) : "" }));
  return out;
}

// Office-side per-job super assignment (gcPortalUpdateLink `supersByJobPatch`).
// Koy 2026-09-15: "when a super is selected on the CC they should be made the
// super on that side as well. CC is the source of truth always." Same limits as
// the GC's own `assign` submit: ids are contact ids (≤40 chars, ≤6 per job,
// deduped), job ids are short doc ids (≤64, no field-path specials — each key
// becomes the Firestore field path `supersByJob.<jobId>`). An EMPTY array is a
// valid value: it clears that job's assignment. Returns {jobId: ids} or null.
function cleanSupersPatch(patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return null;
  const out = {};
  Object.keys(patch).slice(0, 200).forEach((jobId) => {
    const k = String(jobId || "").trim();
    if (!k || k.length > 64 || /[.~*/\[\]]/.test(k)) return;
    const arr = Array.isArray(patch[jobId]) ? patch[jobId] : null;
    if (!arr) return;
    out[k] = [...new Set(arr.map((s) => stripHtml(String(s == null ? "" : s)).trim().slice(0, 40)).filter(Boolean))].slice(0, 6);
  });
  return Object.keys(out).length ? out : null;
}

// Punch list for the portal (v407 — Koy: "a live view of our punch lists …
// so they can see what we still need to do", closed items visible for
// progress, and "making it obvious when an item is waiting so they know what
// we are waiting on"). Per item ONLY: zone/room, text, done + the date it was
// checked, waiting + the waiting-on note, and a from-GC marker on items they
// added. Never photos, notes, who checked it, or who added it. Open/waiting
// items are all included (capped); done items are the most recent by
// checkedAtTs (capped) — the client applies the 14-day "still show it" window
// so the projection stays time-independent (a stable hash means the mirror
// isn't rewritten just because a day passed).
const PUNCH_ZONE_LABEL = { main: "Main Level", upper: "Upper Level", basement: "Basement", exterior: "Exterior", garage: "Garage" };
// v740 (Koy 2026-12-07): an added floor is stored under a key like
// "extra_exterior_1792441868924" with its real name in punch.extras[{key,label}].
// Show that name ("Exterior"), never the raw key. A key with no label left
// still reads as words: "extra_" and the trailing timestamp are dropped.
function punchExtraLabels(punch) {
  const out = {};
  const ex = punch && Array.isArray(punch.extras) ? punch.extras : [];
  ex.forEach((e) => { if (e && e.key) { const l = stripHtml(String(e.label || "")).trim().slice(0, 40); if (l) out[String(e.key)] = l; } });
  return out;
}
function punchZoneLabel(zone, extraLabels) {
  const z = String(zone || "").trim();
  if (!z) return "";
  if (extraLabels && extraLabels[z]) return extraLabels[z];
  if (PUNCH_ZONE_LABEL[z.toLowerCase()]) return PUNCH_ZONE_LABEL[z.toLowerCase()];
  let w = z;
  if (/^extra_/i.test(w)) w = w.replace(/^extra_/i, "").replace(/_\d{6,}$/, "").replace(/_+/g, " ").trim();
  if (!w) return "";
  return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
}
function punchView(punch) {
  const open = [], done = [];
  let waiting = 0;
  const extraLabels = punchExtraLabels(punch);
  eachPunchItem(punch, (it, where, zone) => {
    if (!it || typeof it !== "object") return;
    const text = str(it.text, 200);
    if (!text) return;
    const isDone = bool(it.done);
    const isWaiting = !isDone && bool(it.waiting);
    if (isWaiting) waiting++;
    const row = {
      zone: punchZoneLabel(zone, extraLabels),
      where: where === "general" ? "" : (where === "hotcheck" ? "Hotcheck" : str(where, 40)),
      text,
      done: isDone,
      doneDate: isDone ? str(it.checkedAt, 12) : "",
      doneTs: isDone ? str(it.checkedAtTs, 30) : "",
      waiting: isWaiting,
      waitingOn: isWaiting ? str(it.waitingOn, 120) : "",
      fromGC: bool(it.fromGC),
    };
    (isDone ? done : open).push(row);
  });
  done.sort((a, b) => (b.doneTs || "").localeCompare(a.doneTs || ""));
  return { open: open.length, waiting, done: done.length, items: cap(open, 80).concat(cap(done, 60)) };
}

// Daily updates for the builder portal (v792, Koy 2026-12-11, voice: "The daily
// job update that is put in the app on the rough and finish sections. We want
// those to show on the contractor portal ... a drop down with daily updates" and
// "Kind of just like it does in the app. Maybe the punch list that were closed
// that day, and the daily update."). One entry per day, newest first:
//   { date: "YYYY-MM-DD", updates: [{ phase, text }], closed: [{ phase, zone, where, text }], closedCount }
// Per update ONLY the phase and the text the crew typed. Never who wrote it
// (addedBy), its id, photos or createdAt; an update the office hid
// (portalHidden) never crosses. Per closed punch item ONLY phase, floor, room
// and text, the same words the punch list already shows the builder; never
// who checked it, notes or photos. Capped by count (never by "now"), so the
// hash stays time-independent.
const DAILY_MAX_DAYS = 40, DAILY_MAX_UPDATES = 8, DAILY_MAX_CLOSED = 40;
function dailyView(job) {
  const days = new Map();
  const day = (ymd) => { if (!days.has(ymd)) days.set(ymd, { date: ymd, updates: [], closed: [], closedCount: 0 }); return days.get(ymd); };
  [["rough", "roughUpdates"], ["finish", "finishUpdates"]].forEach(([phase, key]) => {
    (Array.isArray(job && job[key]) ? job[key] : []).forEach((u) => {
      if (!u || typeof u !== "object" || u.portalHidden === true || u.deleted === true) return;
      const text = str(u.text, 800).trim();
      if (!text) return;
      const ymd = ymdOf(u.date) || ymdOf(u.createdAt);
      if (!ymd) return;
      const d = day(ymd);
      if (d.updates.length < DAILY_MAX_UPDATES) d.updates.push({ phase, text });
    });
  });
  [["rough", "roughPunch"], ["finish", "finishPunch"]].forEach(([phase, key]) => {
    const punch = job && job[key];
    const extraLabels = punchExtraLabels(punch);
    eachPunchItem(punch, (it, where, zone) => {
      if (!it || typeof it !== "object" || it.done !== true || it.voided) return;
      const text = str(it.text, 200).trim();
      if (!text) return;
      const ymd = ymdOf(it.checkedAt) || ymdOf(it.checkedAtTs);
      if (!ymd) return;
      const d = day(ymd);
      d.closedCount++;
      if (d.closed.length < DAILY_MAX_CLOSED) {
        d.closed.push({ phase, zone: punchZoneLabel(zone, extraLabels),
          where: where === "general" ? "" : (where === "hotcheck" ? "Hotcheck" : str(where, 40)), text });
      }
    });
  });
  return [...days.values()].sort((a, b) => b.date.localeCompare(a.date)).slice(0, DAILY_MAX_DAYS);
}

// Which jobs a per-super link shows (v407). Union over every ACTIVE company
// link of the GC whose per-job assignment names this contact id. Super links
// themselves never contribute (they carry no assignments), and a revoked
// company link's assignments don't count. Pure; the server writes the result
// onto the super link as `jobIdsView` whenever any assignment changes.
function jobIdsViewFor(links, contactId) {
  const cid = String(contactId || "");
  const out = new Set();
  if (!cid) return [];
  (Array.isArray(links) ? links : []).forEach((l) => {
    if (!l || l.revoked === true || l.kind === "super") return;
    const sbj = (l.supersByJob && typeof l.supersByJob === "object") ? l.supersByJob : {};
    Object.keys(sbj).forEach((jid) => { if (Array.isArray(sbj[jid]) && sbj[jid].includes(cid)) out.add(String(jid)); });
  });
  return [...out].slice(0, 500);
}

// Per-link web-app manifest (v409 — Koy's north star: "I want them to be able
// to add it to their home screen as an app just like our crews have"). Served
// same-origin at /gc/manifest/<token> (Vercel rewrite → gcPortalManifest), so
// Add-to-Home-Screen on a portal URL yields an icon named after THEIR company
// that opens THEIR portal standalone — instead of the crew app's manifest
// (name "Homestead", start_url "/", i.e. the crew login). Pure: label/accent/
// token only; a revoked or missing link → null (404). The token in start_url is
// the same secret as the link itself — no new exposure.
// The name under the home-screen icon (Koy 2026-09-17: "Need something better,
// maybe H×R for Robison"). Mirrors the header lockup — Homestead × the GC:
// "H×" + the contractor's initials (filler words like Build/Co/Company/Homes
// skipped, max 3 letters; falls back to the first two words' initials), and a
// per-super link adds the person's first name: "H×MW Austin". Phones show
// ~12 characters under an icon, so the result is cut there.
const SHORT_NAME_FILLER = new Set(["build", "co", "company", "inc", "llc", "corp", "ltd", "group", "homes", "home", "construction", "contracting", "contractors", "the", "and", "&", "of"]);
function portalShortName(link) {
  // v737 (Koy 2026-12-07): the home-screen name must say who it's from —
  // "Homestead × Robison", not "H×R". Company words minus filler, max 2.
  // Phones may cut a long name under the icon; the icon itself is Homestead's.
  const base = String((link && link.kind === "super" && link.gc) ? link.gc : (link && link.label) || "").replace(/\s+—\s+.*$/, "");
  const words = stripHtml(base).split(/[\s\-_/,.]+/).map((w) => w.trim()).filter(Boolean);
  let keep = words.filter((w) => !SHORT_NAME_FILLER.has(w.toLowerCase())).slice(0, 2);
  if (!keep.length) keep = words.slice(0, 2);
  const gcName = keep.join(" ").slice(0, 24).trim();
  return gcName ? "Homestead × " + gcName : "Homestead";
}

function portalManifestFor(link) {
  if (!link || typeof link !== "object" || link.revoked === true || !link.token) return null;
  const token = String(link.token);
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(token)) return null;
  const label = str(link.label, 60) || "Homestead Electric";
  const accent = /^#[0-9a-fA-F]{6}$/.test(String(link.accentColor || "")) ? String(link.accentColor) : "#3B5BA5";
  // v410: the portal lives at /p/<token> — its HTML is served by gcPortalHtml
  // with this manifest baked in, and the scope is /p/ so a phone that already
  // has the crew app installed (scope "/") never captures the portal as "the
  // Homestead app" (Koy's first phone test did exactly that).
  const start = "/p/" + token;
  return {
    id: start,
    name: label + " · Homestead Electric",
    short_name: portalShortName(link),
    description: "Your jobs with Homestead Electric — live status, plans, punch lists, questions.",
    start_url: start,
    scope: "/p/",
    display: "standalone",
    orientation: "portrait",
    background_color: "#F2F3F6",
    theme_color: accent,
    // v794: Homestead + their logo when the link has one ("any" only: the
    // longhorn's horns run past a maskable circle's safe zone).
    icons: portalIconFor(link, 192) ? [
      { src: portalIconFor(link, 192), sizes: "192x192", type: "image/png", purpose: "any" },
      { src: portalIconFor(link, 512), sizes: "512x512", type: "image/png", purpose: "any" },
    ] : [
      { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any maskable" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any maskable" },
    ],
  };
}

// Portal HTML (v410). Takes the app's built index.html and bakes THIS link's
// identity into the <head> — manifest link, apple-mobile-web-app-title (= the
// icon name), theme-color, <title> — so Add-to-Home-Screen works before a
// single line of app JS runs (a runtime swap was too late on phones that
// already have the crew app installed). Pure string surgery, tolerant of
// attribute order; a missing/revoked link returns the shell untouched.
function portalHtmlFor(html, link) {
  const shell = String(html || "");
  const m = portalManifestFor(link);
  if (!m) return shell;
  const esc = (v) => String(v).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const label = str(link.label, 60) || "Homestead Electric";
  let out = shell;
  out = out.replace(/<link\b[^>]*\brel=["']manifest["'][^>]*>/i, '<link rel="manifest" href="/gc/manifest/' + esc(String(link.token)) + '">');
  out = out.replace(/<meta\b[^>]*\bname=["']apple-mobile-web-app-title["'][^>]*>/i, '<meta name="apple-mobile-web-app-title" content="' + esc(m.short_name) + '">');
  out = out.replace(/<meta\b[^>]*\bname=["']theme-color["'][^>]*>/i, '<meta name="theme-color" content="' + esc(m.theme_color) + '">');
  out = out.replace(/<title>[^<]*<\/title>/i, "<title>" + esc(label + " · Homestead Electric") + "</title>");
  // v794: Safari's Add to Home Screen takes the page's apple-touch-icon. A link
  // with a logo swaps the longhorn ones for its own Homestead + logo icon.
  const icon180 = portalIconFor(link, 180);
  if (icon180) {
    out = out.replace(/<link\b[^>]*\brel=["']apple-touch-icon["'][^>]*>/gi, "");
    out = /<\/head>/i.test(out) ? out.replace(/<\/head>/i, '<link rel="apple-touch-icon" sizes="180x180" href="' + esc(icon180) + '"></head>') : out;
  }
  // v788 (Koy 2026-12-11: "can we get a preview for the portal links"): link
  // preview card for iMessage / email / Slack. Server-rendered so crawlers see
  // it. Generic on purpose: company name only (already in <title>), never a
  // person, job, address or number. One shared image, public/og-portal.png.
  const card = portalCardFor(link);
  const tags = [
    '<meta property="og:type" content="website">',
    '<meta property="og:site_name" content="Homestead Electric">',
    '<meta property="og:title" content="' + esc(card.title) + '">',
    '<meta property="og:description" content="' + esc(card.description) + '">',
    '<meta property="og:image" content="' + esc(card.image) + '">',
    '<meta property="og:image:width" content="1200">',
    '<meta property="og:image:height" content="630">',
    '<meta property="og:image:alt" content="Homestead Electric">',
    '<meta name="twitter:card" content="summary_large_image">',
    '<meta name="twitter:title" content="' + esc(card.title) + '">',
    '<meta name="twitter:description" content="' + esc(card.description) + '">',
    '<meta name="twitter:image" content="' + esc(card.image) + '">',
  ].join("");
  out = out.replace(/<meta\b[^>]*\b(?:property|name)=["'](?:og|twitter):[^"']*["'][^>]*>/gi, "");
  out = out.replace(/<meta\b[^>]*\bname=["']description["'][^>]*>/gi, "");
  const desc = '<meta name="description" content="' + esc(card.description) + '">';
  out = /<\/head>/i.test(out) ? out.replace(/<\/head>/i, desc + tags + "</head>") : out;
  return out;
}

// The link preview card's words (v788). Company name only: a per-super link's
// label carries the super's name after " — ", which is cut. Design team portals
// get their own line.
const PORTAL_CARD_IMAGE = "https://homestead-electric.vercel.app/og-portal.png?v=1";
// v791: the logo the card draws. Our own cleaned-up copies win (Robison's
// stored logo is its site's favicon, CopperHAUS has none stored), then the
// link's logo. Keep in step with GC_LOGOS in src/App.js.
const CARD_BUNDLED_LOGOS = { robison: "/gc-logo-robison.png", "robison build co": "/gc-logo-robison.png",
  "design:copperhaus": "/gc-logo-copperhaus-white.png", "design:copperhaus design": "/gc-logo-copperhaus-white.png", "design:copper haus": "/gc-logo-copperhaus-white.png",
  // v801 (Koy 2026-12-14: "Are you fixing the other logos still?"): our own see-through white copies, so every logo reads on the navy header
  "aspen lane homes": "/gc-logo-aspen-lane.png", "design:aspen lane homes design": "/gc-logo-aspen-lane.png",
  "design:iconic home studio": "/gc-logo-iconic.png", "design:styled life design co": "/gc-logo-styled-life.png",
  "design:bri duncan designs": "/gc-logo-bri-duncan.png", "jorgenson builders": "/gc-logo-jorgenson.png",
  "design:jorgenson builders design": "/gc-logo-jorgenson.png", "ebuilders": "/gc-logo-ebuilders.png",
  "design:wentworth interiors": "/gc-logo-wentworth.png",
  // v810 (Koy 2026-12-15: "fix Rakks logo on the live link text preview"): their stored logo ran off a white box, so it drew as a white square
  // v815 (Koy 2026-12-18: "fix mark wintzer companys logo on the text preview"): their logo is a black circle, which drew as a blank white disc
  "mark wintzer company": "/gc-logo-wintzer.png", "mark wintzer": "/gc-logo-wintzer.png",
  "rakk construction": "/gc-logo-rakk.png", "rakk": "/gc-logo-rakk.png" };
function cardLogoFor(link) {
  const key = String((link && link.gcKey) || "").trim().toLowerCase();
  return CARD_BUNDLED_LOGOS[key] || cleanLogoUrl(link && link.logoUrl);
}
function portalCardFor(link) {
  const base = String((link && link.kind === "super" && link.gc) ? link.gc : (link && link.label) || "").replace(/\s+—\s+.*$/, "");
  const company = stripHtml(base).trim().slice(0, 50).trim();
  const design = !!(link && link.audience === "designer");
  // v789 (Koy: "like homestead x Robisons logo"): a link with a logo gets the
  // drawn Homestead × logo card (gcPortalCardImage, via the /gc/card/ rewrite).
  // ?v= changes when the logo does, so phones and chat apps fetch it fresh.
  const logo = cardLogoFor(link);
  const token = String((link && link.token) || "");
  const image = logo && /^[A-Za-z0-9_-]{1,64}$/.test(token)
    ? "https://homestead-electric.vercel.app/gc/card/" + token + "?v=" + hashOf({ logo, look: "white4" }).slice(0, 8)
    : PORTAL_CARD_IMAGE;
  return {
    title: company ? company + " · Homestead Electric" : "Homestead Electric",
    description: design
      ? "Your design portal with Homestead Electric: plans, questions and updates in one place."
      : "Your builder portal with Homestead Electric: job status, plans, questions and updates in one place.",
    image,
  };
}

// v794 (Koy 2026-12-11: the home screen icon should "be the Homestead and their
// logo too"): a link with a logo gets a drawn icon (longhorn over their logo,
// gcPortalCardImage with kind=icon, via the /gc/icon/ rewrite). ?v= changes
// with the logo and the look, so a phone fetches it fresh. No logo → "" (the
// longhorn icons stay).
const ICON_LOOK = "icon1";
function portalIconFor(link, size) {
  const logo = cardLogoFor(link);
  const token = String((link && link.token) || "");
  if (!logo || !/^[A-Za-z0-9_-]{1,64}$/.test(token)) return "";
  const s = [180, 192, 512].includes(Number(size)) ? Number(size) : 512;
  return "/gc/icon/" + token + "?s=" + s + "&v=" + hashOf({ logo, look: ICON_LOOK }).slice(0, 8);
}

// Change-order counts for the GC (v737, projection v5). Counts only — never a
// CO's contents. coStatus → bucket:
//   done      completed | converted | invoiced
//   approved  approved | scheduled
//   awaiting  pending              (sent, waiting on the GC's OK)
//   denied    denied | rejected    (only in `count`)
//   not shown needs_sending | needs | simpro_task | "" | anything else
//             (internal / not sent yet — the GC never saw them)
// count = done + approved + awaiting + denied. open = awaiting (the digest's
// "awaiting your OK" line reads `open`).
const CO_BUCKET = {
  completed: "done", converted: "done", invoiced: "done",
  approved: "approved", scheduled: "approved",
  pending: "awaiting",
  denied: "denied", rejected: "denied",
};
function changeOrderCounts(cos) {
  const n = { done: 0, approved: 0, awaiting: 0, denied: 0 };
  (Array.isArray(cos) ? cos : []).forEach((c) => {
    const b = c && CO_BUCKET[String(c.coStatus || "").trim().toLowerCase()];
    if (b) n[b]++;
  });
  return { count: n.done + n.approved + n.awaiting + n.denied, done: n.done, approved: n.approved, awaiting: n.awaiting, open: n.awaiting };
}

// Any date the app stores ("2026-11-03", "11/3/2026", an ISO time) → "YYYY-MM-DD", else "".
function ymdOf(v) {
  const s = String(v == null ? "" : v).trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return m[1] + "-" + m[2] + "-" + m[3];
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/);
  if (m) {
    const y = m[3].length === 2 ? "20" + m[3] : m[3];
    const mo = +m[1], d = +m[2];
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return "";
    return y + "-" + String(mo).padStart(2, "0") + "-" + String(d).padStart(2, "0");
  }
  return "";
}
// Is the job finished? Same rule as the Simpro sync's isDoneInApp.
function jobIsFinished(j) {
  if (!j || typeof j !== "object") return false;
  if (j.quickJob || j.quickJobStatus) return ["complete", "invoice"].indexOf(String(j.quickJobStatus || "")) !== -1;
  if (j.tempPed) return j.tempPedStatus === "completed";
  if (j.division === "commercial") return String(((j.commercial || {}).stage) || "") === "complete";
  if (j.finishStatus) return j.finishStatus === "complete";
  return (parseInt(j.finishStage, 10) || 0) === 100;
}
// When the job finished (v737, projection v5) — "YYYY-MM-DD", "" when it is
// not finished or no real date exists. The app keeps no "finish completed on"
// field (the Complete status carries no date), so the best real field wins:
//   1. final inspection PASS — the newest pass in finalInspectionAttempts
//      (each tap logs {date, result}), else finalInspectionDate when the
//      result is "pass"
//   2. quick job: quickJobEndDate, else quickJobDate
//   3. simproSync.complete — when the Simpro sync closed it out (ISO)
//   4. simproSync.invoiceSent — when Simpro showed it invoiced in full (ISO)
// finishStatusDate is deliberately NOT used: it is the date of the status
// BEFORE Complete (scheduled / in progress), not the finish.
function completedAtOf(j) {
  if (!jobIsFinished(j)) return "";
  const passes = (Array.isArray(j.finalInspectionAttempts) ? j.finalInspectionAttempts : [])
    .filter((a) => a && String(a.result || "") === "pass").map((a) => ymdOf(a.date)).filter(Boolean).sort();
  if (passes.length) return passes[passes.length - 1];
  if (String(j.finalInspectionResult || "") === "pass" && ymdOf(j.finalInspectionDate)) return ymdOf(j.finalInspectionDate);
  if (j.quickJob || j.quickJobStatus) {
    const q = ymdOf(j.quickJobEndDate) || ymdOf(j.quickJobDate);
    if (q) return q;
  }
  const sync = j.simproSync && typeof j.simproSync === "object" ? j.simproSync : {};
  return ymdOf(sync.complete) || ymdOf(sync.invoiceSent) || "";
}

// The job envelope's top-level updated_at (string, or a Firestore Timestamp on
// some old docs) → ISO string.
function isoOf(v) {
  if (!v) return "";
  if (typeof v === "string") return v;
  try { if (typeof v.toDate === "function") return v.toDate().toISOString(); } catch (e) { return ""; }
  if (v instanceof Date && !isNaN(v)) return v.toISOString();
  return "";
}

// Publish-gating hash (v737): the view WITHOUT updatedAt, so a save that changes
// nothing the GC sees hashes the same (and writes nothing to the mirror).
function publishHashOf(view) {
  if (!view || typeof view !== "object") return hashOf(view || {});
  const rest = { ...view };
  delete rest.updatedAt;
  return hashOf(rest);
}

// opts.updatedAt: the job ENVELOPE's top-level `updated_at` (the real last
// save). Callers pass it: onJobUpdate from change.before/after.data(), the
// rebuild from d.data(). Without it, the inner data's updated_at (rarely set).
// v739 (Koy 2026-12-07: "show the jobs Foreman as well"): our foreman on the
// job, with a phone when Simpro's employee record has one. `book` is built by
// the caller (index.js gcLoadPhoneBook) from Simpro employees + the team list:
// { byKey: { "<lowercased full name>": { name, phone } }, byFirst: { "<first>": { name, phone } | null } }.
// Pure; an unknown or missing book just leaves the phone blank.
function foremanView(job, book) {
  const raw = str(job && job.foreman, 60);
  if (!raw || /^unassigned$/i.test(raw)) return { name: "", phone: "" };
  const key = raw.toLowerCase().replace(/\s+/g, " ").trim();
  let hit = null;
  if (book && book.byKey && book.byKey[key]) hit = book.byKey[key];
  else if (book && book.byFirst && key.indexOf(" ") === -1 && book.byFirst[key]) hit = book.byFirst[key];
  return { name: str((hit && hit.name) || raw, 60), phone: str(hit && hit.phone, 30) };
}

function projectJobForPortal(jobId, job, opts) {
  job = applyPunchTicks(job);   // v559: slots over the trees + linked RT entries before any `done` is read
  if (!job || typeof job !== "object") return null;
  if (job.archived === true || job.deleted === true) return null;
  const updatedAt = opts && opts.updatedAt != null ? isoOf(opts.updatedAt) : isoOf(job.updated_at);
  // v757: a design team's portal got a slim view. v777 (Koy 2026-12-09, voice:
  // "basically everything the GC can do, the designers should be able to do
  // through theirs as well"): it now gets the builder's whole view (status,
  // punch, inspections, return trips, QC, change order counts, Matterport),
  // with its OWN questions and asks in place of the builder's.
  if (opts && opts.audience === "designer") {
    const full = projectJobForPortal(jobId, job, { ...opts, audience: "" });
    if (!full) return null;
    return { ...full, audience: "designer",
      daily: [],   // v792: daily updates are for the builder portal only (Koy's call to widen)
      questions: questionsView(job, { audience: "designer", designerNames: opts.designerNames }),
      asks: asksView(job, "designer") };
  }
  return {
    id: String(jobId),
    name: str(job.name, 80),
    address: str(job.address, 120),
    simproNo: str(job.simproNo, 20),
    updatedAt: str(updatedAt, 40),
    completedAt: completedAtOf(job),
    // v786 (Koy 2026-12-10: "Oh yes, it should for sure be in there."): the redline walk
    // date the office sets on the job (CC v779, data.redlineWalk {date, by, at}). Date only,
    // never who set it. The portal decides whether it is still coming up, so the hash stays
    // time-independent.
    redlineWalk: ymdOf(job.redlineWalk && typeof job.redlineWalk === "object" ? job.redlineWalk.date : ""),
    foreman: foremanView(job, opts && opts.phoneBook),
    quickJob: !!job.quickJobStatus,
    quickJobStatus: str(job.quickJobStatus, 20),
    tempPed: bool(job.tempPed),
    rough: {
      stage: str(job.roughStage, 10),
      status: str(job.roughStatus, 20),
      statusDate: str(job.roughStatusDate, 30),
      projectedStart: str(job.roughProjectedStart, 30),
      scheduledEnd: str(job.roughScheduledEnd, 30),
      inspection: str(job.roughInspectionResult, 12),
      inspectionDate: str(job.roughInspectionDate, 30),
      inspectionTarget: str(job.fourWayTargetDate, 30),   // v746: the 4-way date on our side
      punchOpen: punchOpenCount(job.roughPunch),
    },
    finish: {
      stage: str(job.finishStage, 10),
      status: str(job.finishStatus, 20),
      statusDate: str(job.finishStatusDate, 30),
      projectedStart: str(job.finishProjectedStart, 30),
      scheduledEnd: str(job.finishScheduledEnd, 30),
      inspection: str(job.finalInspectionResult, 12),
      inspectionDate: str(job.finalInspectionDate, 30),
      inspectionTarget: str(job.finalInspectionTargetDate, 30),   // v746
      punchOpen: punchOpenCount(job.finishPunch),
    },
    qc: {
      status: str(job.qcStatus, 20),
      finishStatus: str(job.finishQcStatus, 20),
      items: qcItemsOf(job.roughPunch).concat(qcItemsOf(job.finishPunch)).slice(0, 30),
    },
    matterport: matterportView(job),
    plans: plansView(job),
    punch: { rough: punchView(job.roughPunch), finish: punchView(job.finishPunch) },
    daily: dailyView(job),   // v792: daily updates + punch closed that day
    // v406: ids of FieldInk shares the office hid on the job (Plans & Links →
    // hide). The portal reads live shares from field-ink itself and uses this
    // list to honor the hide. Ids only — opaque share ids, no content.
    hiddenPlanShares: cap((Array.isArray(job.hiddenPlanShares) ? job.hiddenPlanShares : []).filter((x) => typeof x === "string").map((x) => x.slice(0, 64)), 50),
    returnTrips: returnTripsView(job.returnTrips),
    questions: questionsView(job),
    asks: asksView(job, "builder"),   // v749: what we asked them for (open)
    changeOrders: changeOrderCounts(job.changeOrders),
  };
}

// v757: a design team's portal key. Never equals a job's GC name (the prefix),
// so its jobs come only from the ones the office links to it (jobIdsInclude).
const DESIGN_KEY_PREFIX = "design:";
function designKeyOf(label) { const k = gcKeyOf(label); return k ? DESIGN_KEY_PREFIX + k : ""; }
function isDesignKey(k) { return String(k || "").indexOf(DESIGN_KEY_PREFIX) === 0; }
// Who a design portal's questions are for: the team name and its people.
function designerNamesOf(links) {
  const out = [];
  (Array.isArray(links) ? links : []).forEach((l) => {
    if (!l) return;
    [l.label, l.gc].forEach((x) => { if (x) out.push(String(x)); });
    (Array.isArray(l.contacts) ? l.contacts : []).forEach((c) => { if (c && c.name) out.push(String(c.name)); });
  });
  return [...new Set(out)].slice(0, 60);
}

// ── v771: shared builder + designer jobs ─────────────────────────────────────
// Koy 2026-12-09 (voice): link through the JOB, not portal to portal. When a
// builder and a design team are on the same job, each sees it on its own portal
// with the other's uploads, labeled by who sent them, "so nobody has to send
// anything twice". The office unlinks a side the usual way (design team: remove
// the job from its link; builder: hide the job) and the job drops off that
// portal, and with it the partner's files.
const sideOf = (link) => (link && link.audience === "designer" ? "designer" : "builder");
// A partner as the other portal sees it: who they are and their logo. NEVER the
// token, contacts or anything else off the link.
function partnerView(link) {
  const L = link || {};
  return {
    side: sideOf(L),
    label: str(L.label || L.gc, 60) || (sideOf(L) === "designer" ? "Design team" : "Builder"),
    key: str(L.gcKey, 80),
    logoUrl: cleanLogoUrl(L.logoUrl),
    accent: /^#[0-9a-fA-F]{6}$/.test(String(L.accentColor || "")) ? String(L.accentColor) : "",
  };
}
// The company links of the OTHER side that hold this job. `links` = every link
// (any state); `mine` = the portal asking; `custId` = the job's Simpro customer
// (builder membership); `job` may be null when only include lists can match
// (a design team's jobs come only from jobIdsInclude). One per company key
// (the oldest when a builder has duplicate links).
function partnerLinksFor(jobId, job, mine, links, custId) {
  const mySide = sideOf(mine);
  const out = new Map();
  (Array.isArray(links) ? links : [])
    .filter((l) => l && l.revoked !== true && l.kind !== "super" && l.gcKey && sideOf(l) !== mySide)
    .sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")))
    .forEach((l) => {
      if (out.has(l.gcKey)) return;
      if (jobBelongsToLink(String(jobId), job || {}, l, custId)) out.set(l.gcKey, l);
    });
  return [...out.values()];
}
// Files on a shared job, from the portals' own uploads (gc_requests type
// "upload"). Only files from this company (mine) or from a partner that holds
// the job right now. A request the office deleted never shows. Newest first,
// one row per file, ≤80.
const GC_UPLOAD_URL_PREFIX = "https://firebasestorage.googleapis.com/v0/b/homestead-electric.firebasestorage.app/o/gc_uploads%2F";
function sharedFilesView(reqs, mine, partners) {
  const myKey = String((mine && mine.gcKey) || "");
  const byKey = {};
  (Array.isArray(partners) ? partners : []).forEach((p) => { if (p && p.gcKey) byKey[p.gcKey] = p; });
  const rows = [];
  (Array.isArray(reqs) ? reqs : []).forEach((r) => {
    if (!r || r.type !== "upload" || r.deleted === true || r.status === "deleted") return;
    const k = String(r.gcKey || "");
    const isMine = !!myKey && k === myKey;
    const partner = byKey[k];
    if (!isMine && !partner) return;
    const from = isMine ? sideOf(mine) : sideOf(partner);
    (Array.isArray(r.attachments) ? r.attachments : []).slice(0, 10).forEach((a, i) => {
      const url = String((a && a.url) || "");
      if (url.indexOf(GC_UPLOAD_URL_PREFIX) !== 0) return;
      rows.push({
        id: str(r.id, 60) + "_" + i,
        name: str(a.name, 120) || "File",
        url: url.slice(0, 700),
        size: Math.max(0, Number(a.size) || 0),
        at: str(r.createdAt, 30),
        from,
        fromName: isMine ? str(mine.label || mine.gc, 60) : partnerView(partner).label,
        by: str(r.by, 60),
        mine: isMine,
      });
    });
  });
  return rows.sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 80);
}
// "Your team" (v771, Koy 2026-12-09: each side adds its own people, who get the
// portal emails right away; no office approval; the office sees who added whom
// and can Remove). A person added on the portal carries addedBy {name, via:
// "portal", at}. → { contact } or { error }.
const TEAM_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function teamAddContact(input, byName, nowIso, contactId) {
  const d = input && typeof input === "object" ? input : {};
  const name = str(d.name, 60);
  const emailAddr = str(d.email, 120).toLowerCase();
  if (!name) return { error: "Type their name." };
  if (!TEAM_EMAIL_RE.test(emailAddr)) return { error: "Type a real email for them." };
  return { contact: {
    id: contactId,
    name,
    role: str(d.role, 40),
    emailAddr,
    phone: str(d.phone, 30),
    email: true,
    text: true,
    addedBy: { name: str(byName, 60), via: "portal", at: String(nowIso || "").slice(0, 30) },
  } };
}
// A person added on the portal can be taken off on the portal; anyone the
// office added only the office removes (v771 default, Koy's open question 7).
const portalCanRemoveContact = (c) => !!(c && c.addedBy && c.addedBy.via === "portal");
// The office keeps addedBy through its own contact edits (normalizeGcContacts).
function cleanAddedBy(a) {
  if (!a || typeof a !== "object") return null;
  const via = a.via === "portal" ? "portal" : "";
  if (!via) return null;
  return { name: str(a.name, 60), via, at: str(a.at, 30) };
}

module.exports = {
  PORTAL_OPEN_THROTTLE_MS, nextPortalOpens, portalOpensView, portalOpenDeviceId,   // v798
  FEEDBACK_KINDS, feedbackFrom, feedbackFlagSpec,
  sideOf, partnerView, partnerLinksFor, sharedFilesView, teamAddContact, portalCanRemoveContact, cleanAddedBy, GC_UPLOAD_URL_PREFIX,   // v771
  designKeyOf, isDesignKey, designerNamesOf, questionIsForDesigner, DESIGN_KEY_PREFIX,   // v757
  PROJECTION_VERSION,
  gcKeyOf,
  stripHtml,
  hashOf,
  makeToken,
  makeSlug,
  makeContactId,
  cleanLogoUrl,
  cleanSupersPatch,
  jobIdsViewFor,
  jobBelongsToLink,
  projectJobForPortal,
  publishHashOf,
  // v737: customer map, GC requests → crew
  simproNoKey,
  customerIdFor,
  customerFromSimproJob,
  customerMapTodo,
  cleanCustomerIds,
  applyJobLinkChange, jobIdIsClean,   // v773
  customerNameMatchesGc,   // v744
  autoCustomerIdsFor,      // v744
  oldestCompanyLink,       // v745
  isQuoteCard, quoteCardMirrorId, expandQuoteHides, hidesAfterSigned,   // v827
  quoteNoKey, quoteMirrorId, isQuoteMirrorId, quoteCustomerOf, quoteIsPending, quoteBelongsToLink, quoteMatchesLinkIgnoringHide, projectQuoteForPortal, quoteOfficeRow, slimSavedQuote, quotesFromPages,   // v794
  inspectionRequestFrom,   // v746
  asksView, safeUploadName, isPdfName, uploadRefusal, UPLOAD_MAX_BYTES, UPLOAD_MAX_GB,   // v749, v768
  requestEcho, markupRequestFrom,   // v749
  GC_UPLOADS_FOLDER, gcUploadDriveName,   // v750
  DESIGN_UPLOADS_FOLDER, uploadsFolderFor, uploadsStatusFor,   // v770
  duplicateCompanyLinks,   // v745
  gcInboxDocFrom, requestMarksOf, requestMarkPatch, seenStatusEntry, NO_MARKS,
  trimRequestStatuses,
  canRespondToGcRequest,
  gcRequestCrewNames,
  changeOrderCounts,
  completedAtOf,
  foremanView,
  jobIsFinished,
  ymdOf,
  isoOf,
  // exported for tests
  punchOpenCount,
  qcItemsOf,
  questionsView,
  returnTripsView,
  matterportView,
  plansView,
  punchView,
  dailyView,
  portalManifestFor,
  portalShortName,
  portalHtmlFor, portalCardFor, cardLogoFor, portalIconFor,
  eachPunchItem,
};
