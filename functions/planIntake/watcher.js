// planIntake/watcher.js — PLAN_INTAKE_SPEC.md Phase 1 (2026-10-03).
// Calendar walk → Simpro quote → Drive folder → rename on conversion → file
// new Simpro attachments. Rule-based only; anything needing judgment goes to
// agentQueue for the Routine. index.js passes in its existing helpers (Simpro
// retry wrapper, the v413 Drive helpers, the docPull planner, the CC folder
// namer) so nothing already deployed is edited.
//
// DATA SAFETY (spec ground rules):
//  - Drive: create folders, upload files, rename, move. Never delete/trash/overwrite.
//  - Simpro + Calendar: read-only.
//  - Firestore: writes planIntakeState / agentQueue / agentFindings, plus ONE
//    job field — data.driveFolderId — and only inside a transaction that
//    re-reads it empty (dotted path, ISO updated_at, same as createJobDriveFolder).
//  - Mode on planIntakeState/config: "dry" (default — findings only, no Drive
//    or job writes), "test" (Drive writes under config.testParentId, no job
//    writes), "live". dry/test state lives under a "<mode>_" doc-id prefix so
//    flipping modes never inherits a rehearsal's "done" markers.
"use strict";
const crypto = require("crypto");
const W = require("./walks.js");
const { cleanName } = require("../docPull.js");
const MAIL = require("./mail.js");
const REVIEW = require("./review.js");
const MATCH = require("./match.js");
const GCP = require("../gcPortal.js");       // pure helpers: what a portal upload is, a quote's portal id

const STATE = "planIntakeState", QUEUE = "agentQueue", FINDINGS = "agentFindings";
const QUOTES_FOLDER = "_Quotes";
// Koy's job-folder layout (2026-10-03): SIMPRO = an exact mirror of Simpro's
// attachment folders (plans, take-offs, vendor quotes); MOST UPDATED = the
// current set, in standard category folders; ARCHIVE = superseded plans. The
// watcher only ever files into SIMPRO — what is "current" and what gets
// archived is judgment, so MOST UPDATED / ARCHIVE are filled by people and the
// Routine (Phases 2–3). Folders that already have their own MOST UPDATED /
// ARCHIVE (any spelling) are left alone.
const SIMPRO_DIR = "SIMPRO", CURRENT_DIR = "MOST UPDATED", ARCHIVE_DIR = "ARCHIVE";
const CURRENT_CATEGORIES = ["DESIGN", "CABINET PLANS", "APPLIANCE SPECS", "SPECS", "REDLINES"];
const FOLDER_MIME = "application/vnd.google-apps.folder";
const DEFAULT_CALENDAR = "koy@homesteadelectric.net";
const RUN_BUDGET_MS = 470 * 1000;           // function ceiling is 540 s
const RETRY_MS = 6 * 3600 * 1000;           // a walk with no quote yet is re-checked every 6 h
const FILES_CHECK_MS = 2 * 3600 * 1000;     // each tracked folder re-checks Simpro every 2 h
const LOCK_MS = 10 * 60 * 1000;
const CAND_RULES = 2;                       // bump when refreshCandidates changes what it lists
const noFolder = (msg, code) => Object.assign(new Error(msg), { code, noFolder: true });
// Workspace won't share Koy's calendar details with an outside service account
// (only free/busy — checked 2026-10-03), so the watcher reads it as Koy: a
// read-only Calendar sign-in made once with scripts/plan-intake-google-auth.js,
// stored as JSON {client_id, client_secret, refresh_token} in this secret.
const OAUTH_SECRET = "PLAN_INTAKE_GOOGLE_OAUTH";

const folderUrl = (id) => `https://drive.google.com/drive/folders/${id}`;
const simproJobUrl = (n) => `https://homesteadelectric.simprosuite.com/staff/editProject.php?jobID=${n}`;
// Job Info's link box can hold a pasted URL (App.js extractDriveFolderId).
function folderIdOf(v) {
  const s = String(v || "").trim();
  const m = s.match(/folders\/([\w-]{10,})/) || s.match(/[?&]id=([\w-]{10,})/);
  if (m) return m[1];
  return /^[\w-]{10,}$/.test(s) ? s : "";
}

module.exports = function makePlanIntake(deps) {
  const { functions, db, google, TZ, simproReqWithRetry, driveFullClient, driveUploadResumable,
    planDocPull, jobFolderName, JOBS_PARENT_FOLDER_ID, requireAppKey, sendToName, sendGcMail, requireAdmin, gcAccessOf } = deps;
  const log = functions.logger;
  const nowIso = () => new Date().toISOString();
  const today = () => new Date().toLocaleDateString("en-CA", { timeZone: TZ });   // YYYY-MM-DD, Denver
  const prefixOf = (mode) => (mode === "live" ? "" : `${mode}_`);
  const arrayUnion = (v) => deps.FieldValue.arrayUnion(v);

  // ── Firestore helpers ───────────────────────────────────────────────────
  async function loadConfig() {
    const snap = await db.collection(STATE).doc("config").get();
    const c = snap.exists ? snap.data() : {};
    const mode = ["dry", "test", "live"].includes(c.mode) ? c.mode : "dry";
    return { ...c, mode, calendarId: c.calendarId || DEFAULT_CALENDAR };
  }
  // Findings are write-once (create): a retry never resets `seen` or duplicates a row.
  async function finding(mode, id, f) {
    const doc = {
      number: String(f.number || ""), type: f.type, summary: f.summary, links: f.links || [],
      createdAt: nowIso(), day: today(), seen: false, mode, source: "planIntakeWatcher", ...(f.extra || {}),
    };
    try { await db.collection(FINDINGS).doc(`${prefixOf(mode)}${id}`).create(doc); }
    catch (e) { if (e.code !== 6) log.warn("planIntake: finding write failed", { id, error: e.message }); }
  }
  // v542: a "needs you" finding is resolved when the thing it asked about is done
  // (filed, dismissed, walk matched) — the dashboard counts what is still waiting,
  // not what nobody has looked at. Update only: never creates a stub finding.
  async function resolveFinding(mode, id, how, by) {
    try { await db.collection(FINDINGS).doc(`${prefixOf(mode)}${id}`).update({ resolved: true, resolvedAt: nowIso(), resolvedHow: how, resolvedBy: by || "plan intake" }); }
    catch (e) { /* no such finding (or a dry run): nothing to resolve */ }
  }
  // v542: a plan the Routine could not place because its job or quote didn't exist
  // yet gets another look once a new job / quote / quote folder appears.
  // Koy 2026-10-30: only when the new job looks related (review.js). Any new job used
  // to spend one of three retries, so Rivers would never have refiled onto its own quote.
  async function reopenUnmatchedWhere(mode, pick) {
    let n = 0;
    try {
      const p = prefixOf(mode);
      const snap = await db.collection(QUEUE).where("status", "==", "unmatched").get();
      for (const d of snap.docs) {
        if (p ? !d.id.startsWith(p) : /^(dry|test)_/.test(d.id)) continue;
        const it = d.data() || {};
        if (!REVIEW.mayReopen(it, Date.now())) continue;
        const why = pick(it, d.id);
        if (!why) continue;
        await d.ref.update({ status: "open", reopenedAt: nowIso(), reopenWhy: String(why).slice(0, 160),
          reopenCount: (it.reopenCount || 0) + 1, relatedReopenCount: (it.relatedReopenCount || 0) + 1 });
        n++;
      }
    } catch (e) { log.warn("planIntake: reopen unmatched failed", { error: e.message }); }
    return n;
  }
  const reopenUnmatched = (mode, why, fresh) => reopenUnmatchedWhere(mode, (it) => {
    const hits = REVIEW.relatedCandidates(it, fresh);
    return hits.length ? `${why}, looks related: ${hits.slice(0, 3).map(c => `${c.key} ${c.name || c.site || ""}`.trim()).join(", ")}` : "";
  });
  // When Koy files a plan by hand, the plans still waiting from that project get another
  // look, with his filing as the hint.
  const reopenSiblings = (mode, filed, label, by) => reopenUnmatchedWhere(mode, (it, id) => (
    id !== filed.id && REVIEW.sameProject(it, { filename: filed.filename, subject: filed.subject })
      ? `${by} filed "${String(filed.filename || "").slice(0, 60)}" to ${label} by hand; this may be the same project` : ""
  ));
  async function enqueue(mode, id, item) {
    try { await db.collection(QUEUE).doc(`${prefixOf(mode)}${id}`).create({ ...item, status: "open", mode, createdAt: nowIso() }); return true; }
    catch (e) { if (e.code !== 6) log.warn("planIntake: queue write failed", { id, error: e.message }); return false; }
  }
  // App records by Simpro number. simproNo is a string in practice; accept a number too.
  async function ccJobsBy(field, value) {
    const v = String(value || "").trim();
    if (!v) return [];
    const vals = /^\d+$/.test(v) ? [v, Number(v)] : [v];
    try {
      const snap = await db.collection("jobs").where(`data.${field}`, "in", vals).limit(10).get();
      return snap.docs.map(d => ({ id: d.id, ref: d.ref, ...(d.data().data || {}) }))
        // Pre-v365 quote records can carry their QUOTE # in simproNo — never
        // treat one of those as the job a folder belongs to.
        .filter(j => !j.deleted && !j.archived && !(field === "simproNo" && j.type === "quote"));
    } catch (e) { log.warn("planIntake: jobs lookup failed", { field, value: v, error: e.message }); return []; }
  }
  // The ONLY job write: link a folder when the job still has none. The
  // transaction re-reads, so a folder someone linked a second ago is never replaced.
  async function stampFolder(jobRef, folderId) {
    return db.runTransaction(async (tx) => {
      const s = await tx.get(jobRef);
      if (!s.exists) return { ok: false, why: "job gone" };
      // ANY non-empty value counts as taken — the Link Folder box can hold a
      // pasted string that isn't ID-shaped, and that is still someone's choice.
      const raw = String((s.data().data || {}).driveFolderId || "").trim();
      const cur = folderIdOf(raw) || raw;
      if (raw) return { ok: cur === folderId, why: cur === folderId ? "already linked" : "has another folder", current: cur };
      tx.update(jobRef, { "data.driveFolderId": folderId, updated_at: nowIso() });   // ISO string — rules require it
      return { ok: true, why: "linked" };
    });
  }

  // ── Simpro ──────────────────────────────────────────────────────────────
  async function sget(path) {
    const r = await simproReqWithRetry("GET", path);
    if (!r.ok) throw new Error(`Simpro ${r.status} ${path.split("?")[0]}`);
    return r.data;
  }
  // ── Residential only (Koy, 2026-10-04: "this is residential only") ────────
  // Simpro's "Business Group" custom field (jobs AND quotes; one call each,
  // cached) decides. Commercial / Multi Family per config/app (same setting the
  // app's commercial mode reads). Unset = residential.
  const groupCache = new Map();
  async function businessGroup(kind, no) {
    const key = `${kind}_${no}`;
    if (groupCache.has(key)) return groupCache.get(key);
    const rows = await sget(`/${kind === "quote" ? "quotes" : "jobs"}/${encodeURIComponent(no)}/customFields/`).catch(() => []);
    const bg = (Array.isArray(rows) ? rows : []).find(x => x && x.CustomField && /^business\s*group$/i.test(String(x.CustomField.Name || "").trim()));
    const v = bg && bg.Value != null ? String(bg.Value).trim() : "";
    groupCache.set(key, v);
    return v;
  }
  async function isCommercial(kind, no, ccJob) {
    if (ccJob && ccJob.division === "commercial") return true;
    const g = (await businessGroup(kind, no)).toLowerCase();
    const list = deps.commercialGroups ? await deps.commercialGroups() : ["commercial", "multi family"];
    return !!g && list.includes(g);
  }
  const notResi = (what) => Object.assign(new Error(`${what} is commercial — plan intake is residential only`), { code: 422 });

  async function siteFacts(addr, cache) {
    const key = `${addr.number} ${addr.tokens.join(" ")}`;
    if (cache.has(key)) return cache.get(key);
    const sites = await sget(`/sites/?Address.Address=${encodeURIComponent(`%${addr.number}%`)}&columns=ID,Name,Address&pageSize=50`);
    const hits = (Array.isArray(sites) ? sites : []).filter(s => W.sameAddress(addr, W.extractAddress(s.Address && s.Address.Address)));
    const quotes = [], jobs = [];
    for (const s of hits) {
      quotes.push(...await sget(`/quotes/?Site.ID=${s.ID}&columns=ID,Name,Stage,DateIssued,IsClosed,JobNo,LinkedJobID&pageSize=100`));
      jobs.push(...await sget(`/jobs/?Site.ID=${s.ID}&columns=ID,Name,Stage,DateIssued,ConvertedFrom&pageSize=100`));
    }
    const facts = { sites: hits, quotes, jobs };
    cache.set(key, facts);
    return facts;
  }

  // ── Drive ───────────────────────────────────────────────────────────────
  async function listChildren(drive, folderId) {
    const out = []; let pageToken;
    do {
      const r = await drive.files.list({ q: `'${folderId}' in parents and trashed=false`, pageToken, pageSize: 1000,
        fields: "nextPageToken,files(id,name,mimeType,md5Checksum)", supportsAllDrives: true, includeItemsFromAllDrives: true });
      out.push(...(r.data.files || [])); pageToken = r.data.nextPageToken;
    } while (pageToken);
    return out;
  }
  // Quote folders read like the office's own: "Quote #2443 - Whitaker Farms 27"
  // (Koy 2026-10-06). The Simpro quote name is the job's name; the site name is
  // the fallback; bare "Quote #N" only when Simpro has neither.
  function quoteFolderName(quoteNo, label) {
    const l = String(label || "").replace(/\s+/g, " ").trim();
    return l ? `Quote #${quoteNo} - ${l}` : `Quote #${quoteNo}`;
  }
  // Finds this quote's folder under _Quotes whether it carries the name or is the
  // bare "Quote #N" made before 2026-10-06 — never a second folder for one quote.
  async function findQuoteFolder(drive, quotesId, quoteNo) {
    const bare = `Quote #${quoteNo}`;
    return (await listChildren(drive, quotesId)).find(f => f.mimeType === FOLDER_MIME
      && (String(f.name).trim() === bare || String(f.name).trim().startsWith(`${bare} - `))) || null;
  }
  // HQ makes the quote folders now (Josh, 2026-12-14: every new quote gets a
  // "Quote #N - name - city" folder in _Quotes with SIMPRO, MOST UPDATED and
  // ARCHIVE; Simpro-made quotes within about an hour; "Go ahead and change your
  // app so it stops making its own quote folders"). The app only ever FINDS that
  // folder: never makes _Quotes, never makes a Quote #N folder. null = not there
  // yet (the caller waits and looks again). cache: one _Quotes listing per run.
  async function hqQuoteFolder(drive, cfg, quoteNo, cache) {
    const home = homeParent(cfg);
    if (!home || !quoteNo) return null;
    let kids = cache && cache.kids;
    if (!kids) {
      const qf = (await listChildren(drive, home)).find(f => f.mimeType === FOLDER_MIME && String(f.name).trim() === QUOTES_FOLDER);
      kids = qf ? (await listChildren(drive, qf.id)) : [];
      if (cache) cache.kids = kids;
    }
    const bare = `Quote #${quoteNo}`;
    return kids.find(f => f.mimeType === FOLDER_MIME
      && (String(f.name).trim() === bare || String(f.name).trim().startsWith(`${bare} - `))) || null;
  }
  async function findOrMakeFolder(drive, parentId, name, { create }) {
    const hit = (await listChildren(drive, parentId)).find(f => f.mimeType === FOLDER_MIME && String(f.name).trim() === name);
    if (hit) return { id: hit.id, made: false };
    if (!create) return { id: "", made: false };
    const r = await drive.files.create({ requestBody: { name, parents: [parentId], mimeType: FOLDER_MIME }, fields: "id", supportsAllDrives: true });
    return { id: r.data.id, made: true };
  }
  function homeParent(cfg) { return cfg.mode === "test" ? String(cfg.testParentId || "") : JOBS_PARENT_FOLDER_ID; }
  // Rename to the CC job name and, if it is still under _Quotes, move it up to
  // the jobs parent. Same folder ID throughout — every saved link keeps working.
  async function promoteFolder(drive, folderId, newName, homeId) {
    const f = await drive.files.get({ fileId: folderId, fields: "id,name,parents", supportsAllDrives: true });
    const parents = f.data.parents || [];
    const req = { fileId: folderId, requestBody: { name: newName }, fields: "id,name,parents", supportsAllDrives: true };
    const quotesParent = [];
    for (const p of parents) {
      if (p === homeId) continue;
      const pf = await drive.files.get({ fileId: p, fields: "id,name", supportsAllDrives: true });
      if (String(pf.data.name).trim() === QUOTES_FOLDER) quotesParent.push(p);
    }
    if (quotesParent.length) { req.addParents = homeId; req.removeParents = quotesParent.join(","); }
    const r = await drive.files.update(req);
    return { name: r.data.name, moved: quotesParent.length > 0, oldName: f.data.name };
  }

  // Make SIMPRO / MOST UPDATED (+ categories) / ARCHIVE where missing. Additive
  // only; an existing "Most Updated Plans" or "Archive" counts as present.
  async function ensureSkeleton(drive, folderId, { create }) {
    const top = (await listChildren(drive, folderId)).filter(f => f.mimeType === FOLDER_MIME);
    const find = (re) => top.find(f => re.test(String(f.name || "")));
    let simpro = find(/^\s*simpro\s*$/i);
    if (!create) return { simproId: simpro ? simpro.id : "" };
    if (!simpro) simpro = { id: (await findOrMakeFolder(drive, folderId, SIMPRO_DIR, { create })).id };
    if (!find(/most\s*updated/i)) {
      const cur = await findOrMakeFolder(drive, folderId, CURRENT_DIR, { create });
      for (const c of CURRENT_CATEGORIES) await findOrMakeFolder(drive, cur.id, c, { create });
    }
    if (!find(/archive/i)) await findOrMakeFolder(drive, folderId, ARCHIVE_DIR, { create });
    return { simproId: simpro.id };
  }
  // Every md5 anywhere in the job folder (MOST UPDATED, ARCHIVE, old root
  // Plans/ from the v413 pull…) — a file people already filed is never re-copied.
  async function treeMd5s(drive, folderId, depth = 0, out = new Set()) {
    if (depth > 4) return out;
    for (const it of await listChildren(drive, folderId)) {
      if (it.mimeType === FOLDER_MIME) await treeMd5s(drive, it.id, depth + 1, out);
      else if (it.md5Checksum) out.add(it.md5Checksum);
    }
    return out;
  }

  // ── Attachments: Simpro quote/job → its Drive folder ────────────────────
  // Same planner as the v413 pull (filename dedupe within a folder, same
  // subfolder names), plus an MD5 check against what Drive already holds and
  // a ledger of Simpro file IDs so nothing is downloaded twice.
  // Simpro watch (Koy 2026-12-06 "Add Simpro to it"): one list call with
  // columns gives name / folder / size / DateAdded, so no per-file detail call;
  // a row without Folder info (an older tenant answer) falls back to the
  // detail call. Where the copy lands follows the folder's own layout: a
  // SIMPRO/ mirror (plan-intake folders), or the folder root when the v413
  // import already mirrored Simpro's folders there — one Simpro copy per job.
  // Name dedupe looks in BOTH places, md5 across the whole tree backs it up.
  // opts.dry: plan only (no Drive writes, no ledger marks) → would/wouldNames.
  // opts.skeleton (default true): make SIMPRO/MOST UPDATED/ARCHIVE like before.
  async function simproFiles(kind, no) {
    const base = kind === "quote" ? `/quotes/${encodeURIComponent(no)}` : `/jobs/${encodeURIComponent(no)}`;
    const out = [];
    for (let page = 1; page <= 8; page++) {
      const rows = await sget(`${base}/attachments/files/?columns=ID,Filename,Folder,DateAdded,FileSizeBytes,MimeType&pageSize=250&page=${page}`);
      const list = Array.isArray(rows) ? rows : [];
      out.push(...list);
      if (list.length < 250) break;
    }
    return out;
  }
  function sameName(a, b) { return cleanName(a).toLowerCase() === cleanName(b).toLowerCase(); }
  async function mirrorTarget(drive, folderId, srcFolderNames, { create, skeleton }) {
    const top = await listChildren(drive, folderId);
    const dirs = top.filter(f => f.mimeType === FOLDER_MIME);
    const simpro = dirs.find(f => /^\s*simpro\s*$/i.test(String(f.name || "")));
    if (simpro) return { mirrorId: simpro.id, top };
    // The v413 import mirrored Simpro's own folders at the root ("Plans", "Take-offs").
    const imported = srcFolderNames.some(n => n && dirs.some(d => sameName(d.name, n)));
    if (imported && !skeleton) return { mirrorId: folderId, top, rootLayout: true };
    if (!create) return { mirrorId: "", top };
    if (skeleton) { const { simproId } = await ensureSkeleton(drive, folderId, { create }); return { mirrorId: simproId, top }; }
    return { mirrorId: (await findOrMakeFolder(drive, folderId, SIMPRO_DIR, { create })).id, top };
  }
  async function fileSource(ctx, kind, no, folderId, ledger, opts = {}) {
    const { cfg, drive, auth, deadline } = ctx;
    const dry = cfg.mode === "dry" || !!opts.dry;
    const skeleton = opts.skeleton !== false;
    const base = kind === "quote" ? `/quotes/${encodeURIComponent(no)}` : `/jobs/${encodeURIComponent(no)}`;
    const files = await simproFiles(kind, no);
    const fresh = files.filter(f => !ledger[`${kind}_${f.ID}`]);
    if (!fresh.length) return { copied: [], present: 0, would: 0 };
    const details = [];
    for (const f of fresh) {
      let d = f;
      if (f.Folder === undefined || f.Filename === undefined) d = await sget(`${base}/attachments/files/${f.ID}`).catch(() => null);
      details.push(d ? { id: d.ID, name: String(d.Filename || ""), bytes: Number(d.FileSizeBytes) || 0, mime: String(d.MimeType || ""),
        folder: d.Folder && d.Folder.Name ? String(d.Folder.Name) : "", added: String(d.DateAdded || "") } : { id: f.ID, name: String(f.Filename || ""), bytes: 0, mime: "", folder: "", added: "" });
    }
    const srcFolderNames = [...new Set(details.map(d => d.folder).filter(Boolean))];
    const folders = await sget(`${base}/attachments/folders/`).catch(() => []);
    const allFolderNames = [...new Set([...srcFolderNames, ...(Array.isArray(folders) ? folders : []).map(f => String(f.Name || ""))])];
    const driveFolders = {}, driveFiles = [];
    let md5s = new Set();
    const mt = folderId ? await mirrorTarget(drive, folderId, allFolderNames, { create: !dry, skeleton }) : { mirrorId: "", top: [] };
    const mirrorId = mt.mirrorId;
    if (mirrorId) {
      for (const it of (mirrorId === folderId ? mt.top : await listChildren(drive, mirrorId))) {
        if (it.mimeType === FOLDER_MIME) driveFolders[String(it.name || "").trim()] = it.id;
        else driveFiles.push({ name: it.name, folderName: "" });
      }
      for (const [name, id] of Object.entries(driveFolders)) {
        for (const it of await listChildren(drive, id)) if (it.mimeType !== FOLDER_MIME) driveFiles.push({ name: it.name, folderName: name });
      }
    }
    // The other layout counts too: a file the v413 import put at the root (or the
    // watcher put under SIMPRO/) is already there.
    if (folderId) {
      const other = mirrorId === folderId ? mt.top.filter(f => f.mimeType === FOLDER_MIME && /^\s*simpro\s*$/i.test(String(f.name || ""))) : mt.top.filter(f => f.mimeType === FOLDER_MIME && allFolderNames.some(n => sameName(f.name, n)));
      if (mirrorId !== folderId) for (const it of mt.top) if (it.mimeType !== FOLDER_MIME) driveFiles.push({ name: it.name, folderName: "" });
      for (const d of other) {
        const kids = await listChildren(drive, d.id);
        const isSimpro = /^\s*simpro\s*$/i.test(String(d.name || ""));
        for (const it of kids) {
          if (it.mimeType !== FOLDER_MIME) driveFiles.push({ name: it.name, folderName: isSimpro ? "" : String(d.name).trim() });
          else if (isSimpro) for (const g of await listChildren(drive, it.id)) if (g.mimeType !== FOLDER_MIME) driveFiles.push({ name: g.name, folderName: String(it.name).trim() });
        }
      }
    }
    if (folderId && !dry) md5s = await treeMd5s(drive, folderId);
    // Folder names match case-insensitively, like the layouts people made by hand.
    const canon = (n) => { const hit = Object.keys(driveFolders).find(k => sameName(k, n)); return hit || cleanName(n); };
    const plan = planDocPull({ files: details.map(d => ({ ...d, folder: d.folder ? canon(d.folder) : "" })), folders: allFolderNames.map(canon),
      driveFolders, driveFiles: driveFiles.map(f => ({ ...f, folderName: f.folderName ? canon(f.folderName) : "" })) });
    if (dry || !folderId || !mirrorId) {
      const byId = new Map(details.map(d => [String(d.id), d]));
      return { copied: [], present: plan.skipped.length, would: plan.copies.length, wouldBytes: plan.totalBytes, wouldNames: plan.copies.map(c => c.name),
        wouldRows: plan.copies.map(c => ({ ...(byId.get(String(c.id)) || {}), name: c.name, folderName: c.folderName })) };
    }
    // Mark what the planner skipped so it is never fetched again (same cleanName as the planner).
    const copyIds = new Set(plan.copies.map(c => String(c.id)));
    for (const s of plan.skipped) {
      for (const d of details) {
        if (copyIds.has(String(d.id)) || cleanName(d.name) !== cleanName(s.name) || cleanName(d.folder ? canon(d.folder) : "") !== cleanName(s.folderName)) continue;
        ledger[`${kind}_${d.id}`] = { status: s.reason === "already in Drive" ? "present" : "skipped", name: s.name, at: nowIso() };
      }
    }
    for (const name of plan.makeFolders) {
      const r = await drive.files.create({ requestBody: { name, parents: [mirrorId], mimeType: FOLDER_MIME }, fields: "id", supportsAllDrives: true });
      driveFolders[name] = r.data.id;
    }
    const byId = new Map(details.map(d => [String(d.id), d]));
    const copied = [], rows = [];
    let incomplete = false;
    const where = mirrorId === folderId ? "" : `${SIMPRO_DIR}/`;
    for (const c of plan.copies) {
      if (deadline() < 60 * 1000) { incomplete = true; break; }   // the rest go next run (the ledger knows what's done)
      try {
        const r = await simproReqWithRetry("GET", `${base}/attachments/files/${c.id}?display=Base64`, null, { maxAttempts: 3 });
        if (!r.ok || !r.data || !r.data.Base64Data) throw new Error(`Simpro download ${r.status}`);
        const buffer = Buffer.from(r.data.Base64Data, "base64");
        const md5 = crypto.createHash("md5").update(buffer).digest("hex");
        if (md5s.has(md5)) { ledger[`${kind}_${c.id}`] = { status: "present", name: c.name, md5, at: nowIso() }; continue; }
        const parentId = c.folderName ? driveFolders[c.folderName] : mirrorId;
        const driveId = await driveUploadResumable(auth, { name: c.name, mime: c.mime, parentId, buffer });
        md5s.add(md5);
        ledger[`${kind}_${c.id}`] = { status: "copied", name: c.name, folder: c.folderName, md5, driveId, at: nowIso() };
        await md5Mark(cfg.mode, md5, { fileId: driveId, where: `simpro ${kind} ${no}`, name: c.name }).catch(() => {});   // so an emailed copy is known
        copied.push(`${where}${c.folderName ? `${c.folderName}/` : ""}${c.name}`);
        const d = byId.get(String(c.id)) || {};
        rows.push({ simproId: String(c.id), name: c.name, folderName: c.folderName, mime: c.mime || d.mime || "", added: d.added || "", md5, driveId });
      } catch (e) {
        log.warn("planIntake: file copy failed", { kind, no, file: c.name, error: e.message });   // no ledger mark → retried next run
      }
    }
    return { copied, rows, present: plan.skipped.length, would: 0, incomplete };
  }

  // ── Quote folder ────────────────────────────────────────────────────────
  async function ensureQuoteFolder(ctx, quoteNo, why) {
    const { cfg, drive } = ctx;
    const p = prefixOf(cfg.mode);
    const ref = db.collection(STATE).doc(`${p}quote_${quoteNo}`);
    const snap = await ref.get();
    if (snap.exists && (snap.data().folderId || cfg.mode === "dry")) {
      const cur = snap.data();
      if (why.eventId) await ref.update({ walkEventIds: arrayUnion(why.eventId) }).catch(() => {});
      // Found earlier only to link or to take builder uploads: a walk / email / watch
      // now starts the normal tracking on it.
      if (cur.hqOnly) {
        const upd = { hqOnly: false, tracking: true, source: why.source || cur.source || "walk", updatedAt: nowIso(),
          ...(why.quoteName && !cur.quoteName ? { quoteName: why.quoteName } : {}), ...(why.siteName && !cur.siteName ? { siteName: why.siteName } : {}) };
        await ref.update(upd).catch(() => {});
        return { ...cur, ...upd };
      }
      return cur;
    }
    // 1. An app quote record for this Simpro quote that already has a folder → adopt it.
    // (Never in test mode — a rehearsal must not rename a real folder later.)
    const appQuotes = cfg.mode === "test" ? [] : (await ccJobsBy("simproQuoteNo", quoteNo)).filter(j => folderIdOf(j.driveFolderId));
    let folderId = "", folderName = "", adoptedFrom = "", inQuotes = false;
    if (appQuotes.length === 1) {
      folderId = folderIdOf(appQuotes[0].driveFolderId); adoptedFrom = appQuotes[0].id;
      try { folderName = (await drive.files.get({ fileId: folderId, fields: "name", supportsAllDrives: true })).data.name || ""; } catch (_) { /* name is cosmetic */ }
    } else {
      // 2. HQ's folder: <jobs parent>/_Quotes/Quote #N - name - city. Found, never made.
      // Not there yet → saved with no folder; each run looks again (adoptHqFolders).
      inQuotes = true;
      if (cfg.mode !== "dry") {
        const hit = await hqQuoteFolder(drive, cfg, quoteNo, ctx.hqCache || (ctx.hqCache = {}));
        if (hit) {
          folderId = hit.id; folderName = String(hit.name).trim();
          await ensureSkeleton(drive, folderId, { create: true });   // only the subfolders HQ's folder is missing
        }
      }
    }
    const st = {
      type: "quote", mode: cfg.mode, quoteNo: String(quoteNo), quoteName: why.quoteName || "", siteName: why.siteName || "",
      folderId, folderName, inQuotesFolder: inQuotes, adoptedFromJobId: adoptedFrom, source: why.source || "walk", hqOnly: false,
      walkEventIds: why.eventId ? [why.eventId] : [], tracking: true, jobNo: "", ledger: {}, createdAt: nowIso(), updatedAt: nowIso(),
    };
    if (snap.exists) {
      // Already waiting on HQ's folder: keep what it holds (walks, ledger, created).
      delete st.ledger; delete st.createdAt; delete st.jobNo;
      st.walkEventIds = why.eventId ? arrayUnion(why.eventId) : (snap.data().walkEventIds || []);
    }
    await ref.set(st, { merge: true });
    if (folderId && cfg.mode !== "dry") await reopenUnmatched(cfg.mode, `new folder for Quote #${quoteNo}`,
      [{ key: `Q${quoteNo}`, number: String(quoteNo), name: why.quoteName || "", site: why.siteName || "" }]);
    const walk = why.walkTitle ? ` · walk: ${why.walkTitle} (${why.walkDate})` : "";
    if (cfg.mode === "dry" || folderId) {
      const verb = cfg.mode === "dry" ? "Would use HQ's folder for" : adoptedFrom ? "Using the app's folder for" : "Found HQ's folder for";
      await finding(cfg.mode, `folder_${quoteNo}`, {
        number: `Q${quoteNo}`, type: adoptedFrom ? "folder_adopted" : "folder_created",
        summary: `${verb} Quote #${quoteNo}${folderName ? ` (${folderName})` : ""}${walk}`,
        links: folderId ? [{ label: "Folder", url: folderUrl(folderId) }] : [],
      });
    } else {
      await finding(cfg.mode, `folder_wait_${quoteNo}`, {
        number: `Q${quoteNo}`, type: "folder_waiting",
        summary: `Quote #${quoteNo}: HQ's folder isn't in ${QUOTES_FOLDER} yet. Looking again every run${walk}`,
      });
    }
    return st;
  }

  // Tracked quotes still waiting on HQ's folder: look in _Quotes again each run.
  async function adoptHqFolders(ctx, tracked, counts) {
    if (ctx.cfg.mode === "dry") return;
    const waiting = tracked.filter(t => !t.st.folderId && !t.st.adoptedFromJobId);
    if (!waiting.length) return;
    const cache = ctx.hqCache || (ctx.hqCache = {});
    for (const t of waiting) {
      if (ctx.deadline() < 90 * 1000) break;
      const hit = await hqQuoteFolder(ctx.drive, ctx.cfg, t.st.quoteNo, cache);
      if (!hit) continue;
      await ensureSkeleton(ctx.drive, hit.id, { create: true });
      const upd = { folderId: hit.id, folderName: String(hit.name).trim(), inQuotesFolder: true, hqFoundAt: nowIso(), updatedAt: nowIso() };
      await t.ref.update(upd);
      Object.assign(t.st, upd);
      counts.hqFolders = (counts.hqFolders || 0) + 1;
      // Signed before HQ's folder showed up: rename + move it now (same id), link the app job if it has none.
      if (t.st.jobNo && t.st.renamedTo && !t.st.renamedAt && !t.st.mergedIntoJob) {
        const r = await promoteFolder(ctx.drive, hit.id, t.st.renamedTo, homeParent(ctx.cfg));
        const cc = ctx.cfg.mode === "live" ? await ccJobsBy("simproNo", String(t.st.jobNo)) : [];
        const stamp = cc.length === 1 ? await stampFolder(cc[0].ref, hit.id) : null;
        const up2 = { renamedAt: nowIso(), inQuotesFolder: false, ...(stamp && stamp.ok ? { linkedCcJobId: cc[0].id } : {}), updatedAt: nowIso() };
        await t.ref.update(up2);
        Object.assign(t.st, up2, { folderName: r.name });
      }
      await resolveFinding(ctx.cfg.mode, `folder_wait_${t.st.quoteNo}`, "found", "plan intake");
      await finding(ctx.cfg.mode, `folder_${t.st.quoteNo}`, { number: `Q${t.st.quoteNo}`, type: "folder_created",
        summary: `Found HQ's folder for Quote #${t.st.quoteNo} (${upd.folderName})`, links: [{ label: "Folder", url: folderUrl(hit.id) }] });
      await reopenUnmatched(ctx.cfg.mode, `new folder for Quote #${t.st.quoteNo}`,
        [{ key: `Q${t.st.quoteNo}`, number: String(t.st.quoteNo), name: t.st.quoteName || "", site: t.st.siteName || "" }]);
    }
  }

  // HQ's folder for a quote, remembered by Drive id in planIntakeState/quote_<N>
  // (live). For builder uploads to a quote. "" when HQ hasn't made it yet.
  async function quoteFolderFor(quoteNo) {
    const no = String(quoteNo || "").replace(/\D/g, "");
    if (!no) return "";
    const cfg = await loadConfig();
    if (cfg.mode !== "live") return "";
    const ref = db.collection(STATE).doc(`quote_${no}`);
    const st = (await ref.get()).data();
    if (st && st.folderId) return st.folderId;
    const { drive } = driveFullClient();
    const hit = await hqQuoteFolder(drive, cfg, no, null);
    if (!hit) return "";
    if (st) await ref.update({ folderId: hit.id, folderName: String(hit.name).trim(), inQuotesFolder: true, hqFoundAt: nowIso(), updatedAt: nowIso() });
    else await ref.set({ type: "quote", mode: "live", quoteNo: no, quoteName: "", siteName: "", folderId: hit.id, folderName: String(hit.name).trim(),
      inQuotesFolder: true, adoptedFromJobId: "", source: "hq", hqOnly: true, walkEventIds: [], tracking: false, jobNo: "", ledger: {},
      hqFoundAt: nowIso(), createdAt: nowIso(), updatedAt: nowIso() });
    return hit.id;
  }

  // ── Step A: calendar walks ──────────────────────────────────────────────
  function calendarAuth() {
    const raw = process.env[OAUTH_SECRET];
    if (!raw) throw new Error(`calendar sign-in missing — run scripts/plan-intake-google-auth.js (secret ${OAUTH_SECRET})`);
    let o;
    try { o = JSON.parse(raw); } catch (_) { throw new Error(`secret ${OAUTH_SECRET} is not valid JSON`); }
    if (!o.client_id || !o.client_secret || !o.refresh_token) throw new Error(`secret ${OAUTH_SECRET} is missing a field`);
    const auth = new google.auth.OAuth2(o.client_id, o.client_secret);
    auth.setCredentials({ refresh_token: o.refresh_token });
    return auth;
  }
  async function processWalks(ctx, counts) {
    const { cfg } = ctx;
    const p = prefixOf(cfg.mode);
    const cal = google.calendar({ version: "v3", auth: calendarAuth() });
    // config.lookbackDays (1–200) lets a test run replay older walks; default = the 14-day lookahead + 1.
    const lookback = Math.min(200, Math.max(1, Number(cfg.lookbackDays) || W.LOOKAHEAD_DAYS + 1));
    const timeMin = new Date(Date.now() - lookback * 86400e3).toISOString();
    const timeMax = new Date(Date.now() + 90 * 86400e3).toISOString();
    const events = []; let pageToken;
    do {
      const r = await cal.events.list({ calendarId: cfg.calendarId, timeMin, timeMax, singleEvents: true, maxResults: 250, pageToken });
      events.push(...(r.data.items || [])); pageToken = r.data.nextPageToken;
    } while (pageToken);
    counts.events = events.length;
    const cache = new Map();
    for (const ev of events) {
      if (ctx.deadline() < 120 * 1000) { counts.deferred = (counts.deferred || 0) + 1; continue; }
      const c = W.classifyEvent(ev);
      if (c.kind === "skip") continue;
      // config.walksSince: walks dated before it are never acted on (Koy, going
      // live 2026-10-04: "i dont need a rollback, just from here on").
      const startIso = String((ev.start && (ev.start.dateTime || ev.start.date)) || "");
      if (cfg.walksSince && startIso && new Date(startIso).getTime() < Date.parse(cfg.walksSince)) continue;
      const ref = db.collection(STATE).doc(`${p}walk_${ev.id}`);
      const prev = (await ref.get()).data();
      if (prev && ["matched", "existing_job", "queued", "commercial"].includes(prev.status)) continue;
      if (prev && prev.status === "pending" && Date.now() - Date.parse(prev.lastTriedAt || 0) < RETRY_MS) continue;
      const walkDate = String((ev.start && (ev.start.dateTime || ev.start.date)) || "").slice(0, 10);
      const base = {
        type: "walk", mode: cfg.mode, eventId: ev.id, title: String(ev.summary || "").trim(), walkDate,
        creator: String((ev.creator && ev.creator.email) || ""), location: String(ev.location || ""),
        kind: c.kind, reason: c.reason, address: c.address ? c.address.raw : "", htmlLink: ev.htmlLink || "",
        firstSeenAt: (prev && prev.firstSeenAt) || nowIso(), lastTriedAt: nowIso(), attempts: ((prev && prev.attempts) || 0) + 1,
      };
      const calLink = ev.htmlLink ? [{ label: "Calendar", url: ev.htmlLink }] : [];
      const queueIt = async (why, candidates = []) => {
        await enqueue(cfg.mode, `walk_unmatched_${ev.id}`, {
          type: "walk_unmatched", eventId: ev.id, title: base.title, walkDate, creator: base.creator, location: base.location,
          address: base.address, classification: c.kind, reason: why, candidates, htmlLink: base.htmlLink });
        await finding(cfg.mode, `walk_unmatched_${ev.id}`, { number: "", type: "walk_unmatched",
          summary: `Walk not matched: ${base.title} (${walkDate}) — ${why}${candidates.length ? ` · quotes ${candidates.join(", ")}` : ""}`, links: calLink });
        await ref.set({ ...base, status: "queued", queueReason: why }, { merge: true });
        counts.queued++;
      };
      try {
        if (c.kind === "maybe" || !c.address) { await queueIt(c.kind === "maybe" ? "maybe a walk; no address" : "no address"); continue; }
        const facts = await siteFacts(c.address, cache);
        // Past the lookahead (walk date + 14 d) with still no quote → hand it to the Routine.
        const pastWindow = !!walkDate && new Date(`${walkDate}T12:00:00Z`).getTime() + W.LOOKAHEAD_DAYS * 86400e3 < Date.now();
        const pendOrQueue = async (why) => {
          if (pastWindow) return queueIt(why);
          await ref.set({ ...base, status: "pending", pendingReason: why }, { merge: true });
          counts.pending++;
        };
        if (!facts.sites.length) { await pendOrQueue(`no Simpro site at ${c.address.raw}`); continue; }
        const pick = W.pickQuote({ walkDate, quotes: facts.quotes, jobs: facts.jobs, now: today() });
        if ((pick.result === "quote" && await isCommercial("quote", pick.quoteId)) || (pick.result === "existing_job" && await isCommercial("job", pick.jobId))) {
          // Residential only: a commercial walk gets no folder and no card row.
          await ref.set({ ...base, status: "commercial", quoteNo: String(pick.quoteId || ""), jobNo: String(pick.jobId || "") }, { merge: true });
          counts.commercial = (counts.commercial || 0) + 1;
          continue;
        }
        if (pick.result === "quote") {
          const q = facts.quotes.find(x => x.ID === pick.quoteId) || {};
          const site = facts.sites[0] || {};
          await ensureQuoteFolder(ctx, pick.quoteId, { eventId: ev.id, quoteName: q.Name || "", siteName: site.Name || "", walkTitle: base.title, walkDate, source: "walk" });
          await ref.set({ ...base, status: "matched", quoteNo: String(pick.quoteId) }, { merge: true });
          counts.matched++;
        } else if (pick.result === "existing_job") {
          await ref.set({ ...base, status: "existing_job", jobNo: String(pick.jobId), openQuoteIds: pick.openQuoteIds || [] }, { merge: true });
          await finding(cfg.mode, `walk_job_${ev.id}`, { number: String(pick.jobId), type: "walk_existing_job",
            summary: `Walk on existing job #${pick.jobId}: ${base.title} (${walkDate})${(pick.openQuoteIds || []).length ? ` · open quotes ${pick.openQuoteIds.join(", ")}` : ""}`,
            links: [{ label: "Simpro", url: simproJobUrl(pick.jobId) }, ...calLink] });
          counts.existingJob++;
        } else if (pick.result === "ambiguous") {
          await queueIt("more than one open quote at this address", pick.quoteIds);
        } else {
          await pendOrQueue("no open quote at this address yet");
        }
      } catch (e) {
        if (e.simproUnreachable) { noteSimproDown(counts, e); break; }
        counts.errors.push(`walk ${base.title}: ${e.message}`.slice(0, 200));
        log.warn("planIntake: walk failed", { eventId: ev.id, error: e.message });
      }
    }
  }

  // ── Step B: conversions ─────────────────────────────────────────────────
  async function convertQuote(ctx, ref, st, job) {
    const { cfg, drive } = ctx;
    const jobNo = String(job.ID);
    const cc = await ccJobsBy("simproNo", jobNo);
    const ccOne = cc.length === 1 ? cc[0] : null;
    const name = (ccOne && ccOne.name) || (job.Site && job.Site.Name) || job.Name || "";
    const newName = jobFolderName({ name, simproNo: jobNo }) || `#${jobNo}`;
    let renamed = null, stamp = null;
    if (cfg.mode !== "dry" && st.folderId) {
      renamed = await promoteFolder(drive, st.folderId, newName, homeParent(cfg));
      if (cfg.mode === "live" && ccOne) stamp = await stampFolder(ccOne.ref, st.folderId);
    }
    await ref.update({ jobNo, convertedAt: String((job.ConvertedFrom && job.ConvertedFrom.Date) || nowIso()), renamedTo: newName,
      renamedAt: renamed ? nowIso() : "", inQuotesFolder: renamed ? false : st.inQuotesFolder, linkedCcJobId: stamp && stamp.ok ? ccOne.id : (st.linkedCcJobId || ""), updatedAt: nowIso() });
    const links = st.folderId ? [{ label: "Folder", url: folderUrl(st.folderId) }, { label: "Simpro", url: simproJobUrl(jobNo) }] : [{ label: "Simpro", url: simproJobUrl(jobNo) }];
    const verb = cfg.mode === "dry" ? "Would rename" : "Renamed";
    let tail = "";
    if (cfg.mode === "live") {
      if (!cc.length) tail = " · not in the app yet — linked when it's imported";
      else if (cc.length > 1) tail = ` · ${cc.length} app jobs carry Simpro #${jobNo} — link by hand`;
      else if (stamp && stamp.why === "linked") tail = " · linked to the app job";
      else if (stamp && stamp.why === "has another folder") tail = " · the app job already had a different folder — both kept, check which is right";
    }
    await finding(cfg.mode, `converted_${st.quoteNo}`, { number: jobNo, type: "folder_renamed",
      summary: `${verb} Quote #${st.quoteNo} → "${newName}" (converted to job #${jobNo})${tail}`, links });
    if (stamp && stamp.why === "has another folder") {
      await finding(cfg.mode, `conflict_${jobNo}`, { number: jobNo, type: "folder_conflict",
        summary: `Job #${jobNo} has two folders: the app's and Quote #${st.quoteNo}'s. Nothing was moved or deleted.`,
        links: [{ label: "Quote folder", url: folderUrl(st.folderId) }, { label: "App folder", url: folderUrl(stamp.current) }] });
    }
  }
  // Quote folders made before 2026-10-06 are named bare "Quote #N" — give them the job name once.
  async function nameBareQuoteFolder(ctx, ref, st) {
    const want = quoteFolderName(st.quoteNo, st.quoteName || st.siteName);
    if (ctx.cfg.mode === "dry" || !st.folderId || !st.inQuotesFolder || st.folderName !== `Quote #${st.quoteNo}` || want === st.folderName) return;
    await ctx.drive.files.update({ fileId: st.folderId, requestBody: { name: want }, supportsAllDrives: true });
    await ref.update({ folderName: want, updatedAt: nowIso() });
    st.folderName = want;
  }
  async function processConversions(ctx, tracked, counts) {
    for (const { ref, st } of tracked) {
      if (st.jobNo || ctx.deadline() < 90 * 1000) continue;
      try {
        await nameBareQuoteFolder(ctx, ref, st);
        const q = await sget(`/quotes/${encodeURIComponent(st.quoteNo)}?columns=ID,Name,Stage,IsClosed,JobNo`);
        if (q.JobNo) {
          const job = await sget(`/jobs/${encodeURIComponent(q.JobNo)}?columns=ID,Name,Site,Stage,ConvertedFrom`);
          if (job.ConvertedFrom && String(job.ConvertedFrom.ID) === String(st.quoteNo)) { await convertQuote(ctx, ref, st, job); counts.converted++; }
          else {
            // Folded into an existing job as a change order — leave the folder where it is.
            await ref.update({ tracking: false, mergedIntoJob: String(q.JobNo), updatedAt: nowIso() });
            await finding(ctx.cfg.mode, `merged_${st.quoteNo}`, { number: String(q.JobNo), type: "quote_merged",
              summary: `Quote #${st.quoteNo} became part of existing job #${q.JobNo} — folder left as "${st.folderName}"`,
              links: st.folderId ? [{ label: "Folder", url: folderUrl(st.folderId) }] : [] });
          }
        } else if (q.Stage === "Archived" || q.IsClosed) {
          await ref.update({ tracking: false, closedAt: nowIso(), updatedAt: nowIso() });
          await finding(ctx.cfg.mode, `closed_${st.quoteNo}`, { number: `Q${st.quoteNo}`, type: "quote_closed",
            summary: `Quote #${st.quoteNo} closed without becoming a job — folder left in ${QUOTES_FOLDER}`,
            links: st.folderId ? [{ label: "Folder", url: folderUrl(st.folderId) }] : [] });
        }
      } catch (e) {
        // Simpro itself out of reach (after retries): every other quote would fail
        // the same way, so log it once and check the rest on the next run (Dec 20:
        // one outage showed as 15 errors led by quote 1984, which was fine).
        if (e.simproUnreachable) { noteSimproDown(counts, e); break; }
        counts.errors.push(`quote ${st.quoteNo}: ${e.message}`.slice(0, 200));
      }
    }
  }
  function noteSimproDown(counts, e) {
    if (counts.simproDown) return;
    counts.simproDown = true;
    counts.errors.push(`Simpro: ${e.message}`.slice(0, 200));
  }

  // ── Step C: new attachments on tracked quotes + the jobs they became ────
  async function processFiles(ctx, tracked, counts) {
    const wm = watchMode(ctx.cfg);
    if (wm === "off" && ctx.cfg.mode === "live") return;   // paused: no Simpro attachment copies (Koy 2026-12-08)
    const due = tracked
      .filter(t => t.st.tracking && (t.st.folderId || ctx.cfg.mode === "dry") && Date.now() - Date.parse(t.st.lastFilesCheckAt || 0) >= FILES_CHECK_MS)
      .sort((a, b) => String(a.st.lastFilesCheckAt || "").localeCompare(String(b.st.lastFilesCheckAt || "")));
    for (const { ref, st } of due) {
      if (ctx.deadline() < 90 * 1000) break;
      const ledger = { ...(st.ledger || {}) };
      const sources = [["quote", st.quoteNo]];
      if (st.jobNo && !st.mergedIntoJob) sources.push(["job", st.jobNo]);
      const filed = [], would = [], rows = [];
      let wouldBytes = 0, incomplete = false;
      try {
        for (const [kind, no] of sources) {
          const r = await fileSource(ctx, kind, no, st.folderId, ledger);
          filed.push(...r.copied); rows.push(...(r.rows || [])); if (r.incomplete) incomplete = true; if (r.would) { would.push(...(r.wouldNames || [])); wouldBytes += r.wouldBytes || 0; }
        }
      } catch (e) { counts.errors.push(`files ${st.quoteNo}: ${e.message}`.slice(0, 200)); }
      // Koy 2026-12-06: watch until the job is done, not for a fixed 180 days. A
      // converted quote's job stops once it is archived (or deleted) in the app.
      let stop = false;
      if (st.jobNo && st.linkedCcJobId && ctx.cfg.mode === "live") {
        const j = await db.collection("jobs").doc(st.linkedCcJobId).get().catch(() => null);
        const jd = j && j.exists ? (j.data().data || {}) : null;
        if (!jd || jd.archived || jd.deleted) stop = true;
      }
      // A run cut short by the time budget leaves lastFilesCheckAt alone, so the
      // next run (30 min) carries on instead of waiting the full 2 h.
      await ref.update({ ledger, ...(incomplete ? {} : { lastFilesCheckAt: nowIso() }), updatedAt: nowIso(), ...(stop ? { tracking: false, stoppedWhy: "job archived" } : {}) });
      const number = st.jobNo || `Q${st.quoteNo}`;
      const links = st.folderId ? [{ label: "Folder", url: folderUrl(st.folderId) }] : [];
      if (filed.length) {
        counts.filed += filed.length;
        await finding(ctx.cfg.mode, `filed_${st.quoteNo}_${Date.now()}`, { number, type: "plans_filed",
          summary: `${filed.length} file${filed.length === 1 ? "" : "s"} filed into ${st.renamedTo || st.folderName}: ${filed.slice(0, 4).join(", ")}${filed.length > 4 ? ` +${filed.length - 4} more` : ""}`, links });
      }
      if (would.length) {
        await finding(ctx.cfg.mode, `wouldfile_${st.quoteNo}`, { number, type: "plans_filed",
          summary: `Would copy ${would.length} file${would.length === 1 ? "" : "s"} (${(wouldBytes / 1048576).toFixed(1)} MB) from Simpro: ${would.slice(0, 4).join(", ")}${would.length > 4 ? ` +${would.length - 4} more` : ""}`, links });
      }
      if (wm === "live" && rows.length) {
        const asJob = st.jobNo && !st.mergedIntoJob;
        counts.queuedSimpro = (counts.queuedSimpro || 0) + await queueSimproPdfs(ctx, { kind: asJob ? "job" : "quote", number: asJob ? st.jobNo : st.quoteNo,
          folderId: st.folderId, label: st.renamedTo || st.folderName || "", rows, skipIds: st.baselineIds || {}, sinceMs: st.queueSince ? Date.parse(st.queueSince) || 0 : 0 });
      }
    }
  }

  // ══ Simpro watch (Koy 2026-12-06: "does plan intake check simpro for new plans
  // as well?" → "Add Simpro to it"; 06:28 "they could go to both as long as if it
  // goes to most updated it archives the old version if its the same plan") ════
  // Rules half: every active residential app job with a Simpro # and a Drive
  // folder, and every open residential Simpro quote (any age), is checked every
  // 2 h for new attachments. New files are copied into the folder's Simpro mirror
  // (fileSource), and each new plan PDF is queued as `simpro_pdf` for the Routine,
  // which sorts a copy into MOST UPDATED and archives the version it replaces.
  // The job / quote number is the Simpro record the file sits on — exact, no
  // guessing, so no 180-day cutoff here (that cutoff is only for matching emails).
  // config.simproWatch: "off" (default since Koy, 2026-12-08 8:21pm: "yes pause it" — Josh raised Simpro's API
  // terms on moving data into another system) | "dry" (preview findings only) | "live".
  // While off, no Simpro file is copied by plan intake at all: the watch list AND the
  // walk / email quote tracking (processFiles) stand still. Nothing already copied is touched.
  function watchMode(cfg) {
    if (cfg.mode !== "live") return "off";
    return ["live", "dry", "off"].includes(cfg.simproWatch) ? cfg.simproWatch : "off";
  }
  const WATCH_QUEUE_DAYS = 14;     // a job's first look queues only files added to Simpro in the last 14 days
  function simproDate(v) {         // "2026-03-04 13:17:45-07" → ms
    const s = String(v || "").trim().replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00");
    const t = Date.parse(s);
    return Number.isFinite(t) ? t : 0;
  }
  const isPdfRow = (r) => /pdf/i.test(String(r.mime || "")) || /\.pdf$/i.test(String(r.name || ""));
  async function queueSimproPdfs(ctx, { kind, number, folderId, label, rows, skipIds = {}, sinceMs = 0 }) {
    let n = 0;
    for (const r of rows) {
      if (!isPdfRow(r) || !r.driveId) continue;
      if (/take.?off/i.test(String(r.folderName || ""))) continue;   // our own take-offs are never plans
      if (skipIds[r.simproId]) continue;
      if (sinceMs && simproDate(r.added) < sinceMs) continue;
      const id = `simpro_${kind === "quote" ? "Q" : "J"}${number}_${String(r.simproId).replace(/[^\w-]/g, "_")}`.slice(0, 300);
      await enqueue(ctx.cfg.mode, id, { type: "simpro_pdf", kind, number: String(number), folderId, label: String(label || ""),
        filename: r.name, simproFolder: r.folderName || "", mirrorFileId: r.driveId, md5: r.md5 || "", addedAt: r.added || "",
        from: "Simpro", subject: `${kind === "quote" ? "Quote" : "Job"} #${number}${label ? ` ${label}` : ""}`, date: (r.added || nowIso()).slice(0, 10) });
      n++;
    }
    return n;
  }
  const WATCH_DOC = "simproWatch";
  async function refreshWatchList(ctx, wm) {
    const ref = db.collection(STATE).doc(WATCH_DOC);
    const prev = (await ref.get()).data() || {};
    const groups = { ...(prev.groups || {}) };
    if (prev.at && !prev.pendingGroups && Date.now() - Date.parse(prev.at) < 20 * 3600 * 1000) return prev;
    if (ctx.deadline() < 200 * 1000) return prev;
    // Quotes plan intake already tracks (walk / email / earlier hand-off).
    const qsnap = await db.collection(STATE).where("type", "==", "quote").get();
    const trackedQuotes = new Set(), coveredJobs = new Set();
    for (const d of qsnap.docs) {
      if (/^(dry|test|swdry)_/.test(d.id)) continue;
      const st = d.data() || {};
      trackedQuotes.add(String(st.quoteNo));
      // A quote that aged out under the old 180-day rule but is still open (or
      // its job still active) is watched again.
      if (st.tracking === false && !st.closedAt && !st.mergedIntoJob && !st.stoppedWhy && wm === "live") {
        await d.ref.update({ tracking: true, revivedAt: nowIso(), queueSince: new Date(Date.now() - WATCH_QUEUE_DAYS * 86400e3).toISOString(), updatedAt: nowIso() }).catch(() => {});
        st.tracking = true;
      }
      if (st.tracking !== false && st.jobNo && !st.mergedIntoJob) coveredJobs.add(String(st.jobNo));
    }
    const jobs = [];
    for (const d of (await db.collection("jobs").get()).docs) {
      const j = d.data().data || {};
      if (j.deleted || j.archived || j.division === "commercial" || j.type === "quote") continue;
      const no = String(j.simproNo || "").trim();
      const folderId = folderIdOf(j.driveFolderId);
      if (!/^\d+$/.test(no) || !folderId || coveredJobs.has(no)) continue;
      jobs.push({ no, name: String(j.name || ""), folderId, ccJobId: d.id });
    }
    const commList = deps.commercialGroups ? await deps.commercialGroups() : ["commercial", "multi family"];
    const cand = (await db.collection(STATE).doc("candidates").get()).data() || {};
    const quotes = [];
    let pendingGroups = 0;
    for (let page = 1; page <= 30; page++) {
      if (ctx.deadline() < 150 * 1000) { pendingGroups++; break; }
      const rows = await sget(`/quotes/?pageSize=250&page=${page}&orderby=-ID&columns=ID,Name,Site,IsClosed,Stage,LinkedJobID,JobNo`);
      if (!Array.isArray(rows) || !rows.length) break;
      for (const q of rows) {
        if (q.IsClosed || q.Stage === "Archived" || q.LinkedJobID || q.JobNo || trackedQuotes.has(String(q.ID))) continue;
        let g = groups[q.ID] !== undefined ? groups[q.ID] : (cand.groups || {})[q.ID];
        if (g === undefined) {
          if (ctx.deadline() < 150 * 1000) { pendingGroups++; continue; }
          g = await businessGroup("quote", q.ID).catch(() => undefined);
          if (g === undefined) { pendingGroups++; continue; }
        }
        groups[q.ID] = g;
        if (g && commList.includes(String(g).toLowerCase())) continue;   // residential only
        quotes.push({ no: String(q.ID), name: String(q.Name || ""), site: (q.Site && q.Site.Name) || "" });
      }
      if (rows.length < 250) break;
    }
    const out = { at: nowIso(), jobs, quotes, groups, pendingGroups };
    await ref.set(out);
    return out;
  }
  async function processWatch(ctx, counts) {
    const wm = watchMode(ctx.cfg);
    if (wm === "off") return;
    const list = await refreshWatchList(ctx, wm);
    const p = wm === "live" ? "" : "swdry_";
    const want = new Map([...(list.jobs || []).map(j => [`${p}watch_job_${j.no}`, { kind: "job", ...j }]),
                          ...(list.quotes || []).map(q => [`${p}watch_quote_${q.no}`, { kind: "quote", ...q }])]);
    const snap = await db.collection(STATE).where("type", "==", "watch").get();
    const have = new Map(snap.docs.filter(d => d.id.startsWith(`${p}watch_`) && (p || !d.id.startsWith("swdry_"))).map(d => [d.id, { ref: d.ref, st: d.data() }]));
    // Off the list (archived / deleted / closed / converted) → stop; on the list → make sure it's watched.
    for (const [id, h] of have) if (h.st.tracking && !want.has(id) && list.at && !list.pendingGroups) await h.ref.update({ tracking: false, stoppedAt: nowIso(), stoppedWhy: "off the watch list" });
    for (const [id, w] of want) {
      const h = have.get(id);
      if (!h) { const st = { type: "watch", kind: w.kind, no: w.no, name: w.name, folderId: w.folderId || "", site: w.site || "", tracking: true, ledger: {}, createdAt: nowIso() };
        await db.collection(STATE).doc(id).set(st); have.set(id, { ref: db.collection(STATE).doc(id), st }); }
      else if (!h.st.tracking || (w.folderId && w.folderId !== h.st.folderId) || w.name !== h.st.name) {
        const upd = { tracking: true, name: w.name, ...(w.folderId ? { folderId: w.folderId } : {}), updatedAt: nowIso() };
        await h.ref.update(upd); Object.assign(h.st, upd);
      }
    }
    const due = [...have.entries()].filter(([id, h]) => h.st.tracking && want.has(id) && Date.now() - Date.parse(h.st.lastCheckAt || 0) >= FILES_CHECK_MS)
      .sort((a, b) => String(a[1].st.lastCheckAt || "").localeCompare(String(b[1].st.lastCheckAt || "")));
    const preview = { jobs: 0, quotes: 0, files: 0, pdfs: 0 };
    for (const [id, { ref, st }] of due) {
      if (ctx.deadline() < 120 * 1000) break;
      try {
        if (st.kind === "job") await watchJob(ctx, wm, ref, st, counts, preview);
        else await watchQuote(ctx, wm, ref, st, counts, preview);
      } catch (e) { if (e.simproUnreachable) { noteSimproDown(counts, e); break; } counts.errors.push(`watch ${st.kind} ${st.no}: ${e.message}`.slice(0, 200)); await ref.update({ lastCheckAt: nowIso(), lastError: String(e.message).slice(0, 200) }).catch(() => {}); }
    }
    if (wm === "dry" && (preview.jobs || preview.quotes)) {
      const pref = db.collection(STATE).doc("simproWatchPreview");
      const old = (await pref.get()).data() || {};
      await pref.set({ at: nowIso(), jobs: (old.jobs || 0) + preview.jobs, quotes: (old.quotes || 0) + preview.quotes, files: (old.files || 0) + preview.files, pdfs: (old.pdfs || 0) + preview.pdfs }, { merge: true });
    }
  }
  async function watchJob(ctx, wm, ref, st, counts, preview) {
    const ledger = { ...(st.ledger || {}) };
    const label = jobFolderName({ name: st.name, simproNo: st.no }) || `#${st.no}`;
    const links = [{ label: "Folder", url: folderUrl(st.folderId) }];
    const r = await fileSource(ctx, "job", st.no, st.folderId, ledger, { dry: wm !== "live", skeleton: false });
    const first = !st.baselineAt;
    const since = first ? Date.now() - WATCH_QUEUE_DAYS * 86400e3 : 0;
    if (wm !== "live") {
      await ref.update({ lastCheckAt: nowIso(), updatedAt: nowIso() });
      if (r.would) {
        const pdfs = (r.wouldRows || []).filter(x => isPdfRow(x) && !/take.?off/i.test(String(x.folderName || "")) && simproDate(x.added) >= (since || 0)).length;
        preview.jobs++; preview.files += r.would; preview.pdfs += pdfs;
        await finding("live", `swdry_job_${st.no}`, { number: st.no, type: "plans_filed",
          summary: `Preview, not done yet: Simpro watch would copy ${r.would} file${r.would === 1 ? "" : "s"} from Simpro into ${label}: ${r.wouldNames.slice(0, 4).join(", ")}${r.would > 4 ? ` +${r.would - 4} more` : ""}${pdfs ? ` · ${pdfs} PDF${pdfs === 1 ? "" : "s"} would be sorted into MOST UPDATED` : ""}`, links });
      }
      return;
    }
    await ref.update({ ledger, ...(r.incomplete ? {} : { lastCheckAt: nowIso(), baselineAt: st.baselineAt || nowIso() }), updatedAt: nowIso() });
    if (r.copied.length) {
      counts.filed += r.copied.length;
      await finding("live", `filed_watch_${st.no}_${Date.now()}`, { number: st.no, type: "plans_filed",
        summary: `${r.copied.length} new Simpro file${r.copied.length === 1 ? "" : "s"} copied into ${label}: ${r.copied.slice(0, 4).join(", ")}${r.copied.length > 4 ? ` +${r.copied.length - 4} more` : ""}`, links });
      counts.queuedSimpro = (counts.queuedSimpro || 0) + await queueSimproPdfs(ctx, { kind: "job", number: st.no, folderId: st.folderId, label, rows: r.rows || [], sinceMs: since });
    }
  }
  async function watchQuote(ctx, wm, ref, st, counts, preview) {
    const files = await simproFiles("quote", st.no);
    const ids = Object.fromEntries(files.map(f => [String(f.ID), true]));
    if (!st.baselineAt) { await ref.update({ baselineIds: ids, baselineAt: nowIso(), lastCheckAt: nowIso(), updatedAt: nowIso() }); return; }
    const fresh = files.filter(f => !(st.baselineIds || {})[String(f.ID)]);
    if (!fresh.length) { await ref.update({ lastCheckAt: nowIso(), updatedAt: nowIso() }); return; }
    const names = fresh.map(f => String(f.Filename || ""));
    if (wm !== "live") {
      preview.quotes++; preview.files += fresh.length;
      await ref.update({ lastCheckAt: nowIso(), updatedAt: nowIso() });
      await finding("live", `swdry_quote_${st.no}_${fresh.length}`, { number: `Q${st.no}`, type: "plans_filed",
        summary: `Preview, not done yet: new file${fresh.length === 1 ? "" : "s"} on Quote #${st.no}${st.name ? ` ${st.name}` : ""} (${names.slice(0, 3).join(", ")}${names.length > 3 ? ` +${names.length - 3} more` : ""}). Simpro watch would make its quote folder and file ${fresh.length === 1 ? "it" : "them"}.` });
      return;
    }
    // First new file → the quote gets its folder (or adopts the app's) and joins
    // the normal tracking, which copies every file and queues only the new ones.
    const made = await ensureQuoteFolder(ctx, st.no, { quoteName: st.name, siteName: st.site, source: "simpro" });
    const qref = db.collection(STATE).doc(`quote_${st.no}`);
    await qref.set({ baselineIds: st.baselineIds || {}, tracking: true }, { merge: true });
    await ref.update({ tracking: false, stoppedWhy: "handed to quote tracking", handedAt: nowIso(), lastCheckAt: nowIso(), updatedAt: nowIso() });
    counts.watchQuotesStarted = (counts.watchQuotesStarted || 0) + 1;
    if (!made.folderId) counts.hqWaiting = (counts.hqWaiting || 0) + 1;   // HQ's folder not there yet: tracking picks it up when it is
  }

  // ══ Phase 2 — email intake (PLAN_INTAKE_SPEC.md, Koy 2026-10-04) ═══════════
  // Koy's mailbox only, read-only, from config.mailSince on. Rule skips drop the
  // automated mail; every other PDF (attachment, or a Drive / Dropbox link) is
  // copied to <jobs parent>/_Plan Inbox and queued as `email_pdf` for the Routine.
  // Box links can't be fetched without Box's API → queued as a link to look at.
  const INBOX_FOLDER = "_Plan Inbox";
  const MAX_FETCH_BYTES = 150 * 1024 * 1024;
  const gmailLink = (threadId) => `https://mail.google.com/mail/?authuser=koy%40homesteadelectric.net#all/${threadId}`;
  const md5Of = (buf) => crypto.createHash("md5").update(buf).digest("hex");
  async function md5Seen(mode, md5) { return (await db.collection(STATE).doc(`${prefixOf(mode)}md5_${md5}`).get()).data() || null; }
  async function md5Mark(mode, md5, where) { await db.collection(STATE).doc(`${prefixOf(mode)}md5_${md5}`).set({ type: "md5", mode, ...where, at: nowIso() }, { merge: true }); }
  async function inboxId(ctx) {
    if (ctx.inboxId) return ctx.inboxId;
    const f = await findOrMakeFolder(ctx.drive, homeParent(ctx.cfg), INBOX_FOLDER, { create: ctx.cfg.mode !== "dry" });
    ctx.inboxId = f.id; return f.id;
  }
  async function senderHistory(mode, email) {
    const d = (await db.collection(STATE).doc(`${prefixOf(mode)}sender_${email}`).get()).data();
    return d && d.numbers ? d.numbers : {};
  }

  async function processMail(ctx, counts) {
    const { cfg, drive, auth } = ctx;
    if (!cfg.mailSince) return;                                   // email intake not switched on yet
    const gmail = google.gmail({ version: "v1", auth: calendarAuth() });
    const after = Math.floor(Date.parse(cfg.mailSince) / 1000);
    const q = `after:${after} -in:sent -in:chats -in:spam -in:trash (filename:pdf OR "drive.google.com" OR "dropbox.com" OR "box.com")`;
    const ids = []; let pageToken;
    do {
      const r = await gmail.users.messages.list({ userId: "me", q, maxResults: 100, pageToken });
      ids.push(...(r.data.messages || []).map(m => m.id)); pageToken = r.data.nextPageToken;
    } while (pageToken && ids.length < 300);
    counts.mail = counts.mail || { seen: 0, skipped: 0, queued: 0, duplicate: 0, links: 0 };
    for (const id of ids.reverse()) {                              // oldest first
      if (ctx.deadline() < 120 * 1000) break;
      const sref = db.collection(STATE).doc(`${prefixOf(cfg.mode)}mail_${id}`);
      // Already handled — except mail the pre-v509 rule skipped as a "newsletter":
      // our bids@ group stamps list headers on everything, so re-check it with the fixed rule.
      const prev = (await sref.get()).data();
      if (prev && !(prev.status === "skipped" && prev.reason === "newsletter")) continue;
      const msg = (await gmail.users.messages.get({ userId: "me", id, format: "full" })).data;
      counts.mail.seen++;
      const from = MAIL.senderEmail(msg), subject = MAIL.header(msg, "Subject");
      const date = new Date(Number(msg.internalDate) || Date.now()).toLocaleDateString("en-CA", { timeZone: TZ });
      const base = { type: "mail", mode: cfg.mode, from, subject, date, threadId: msg.threadId, at: nowIso() };
      const skip = MAIL.skipReason(msg);
      if (skip) {
        await sref.set({ ...base, status: "skipped", reason: skip });
        counts.mail.skipped++; continue;
      }
      const body = MAIL.bodyText(msg);
      const history = await senderHistory(cfg.mode, from);
      const ctxItem = { from, subject, date, threadId: msg.threadId, gmailLink: gmailLink(msg.threadId), body: body.slice(0, 1500), senderHistory: history };
      let n = 0, queued = 0;
      const ingest = async (buffer, filename, source) => {
        n++;
        const md5 = md5Of(buffer);
        const seen = await md5Seen(cfg.mode, md5);
        if (seen) { counts.mail.duplicate++; return; }
        let fileId = "";
        if (cfg.mode !== "dry") {
          const name = `${date} – ${String(filename || "plans.pdf").replace(/[\\/]/g, "-")}`;
          fileId = await driveUploadResumable(auth, { name, mime: "application/pdf", parentId: await inboxId(ctx), buffer });
          await md5Mark(cfg.mode, md5, { fileId, where: "inbox", name });
        }
        await enqueue(cfg.mode, `email_${id}_${n}`, { type: "email_pdf", ...ctxItem, filename, source, md5, bytes: buffer.length, inboxFileId: fileId });
        queued++;
      };
      for (const p of MAIL.pdfParts(msg)) {
        try {
          const a = await gmail.users.messages.attachments.get({ userId: "me", messageId: id, id: p.attachmentId });
          await ingest(Buffer.from(String(a.data.data || "").replace(/-/g, "+").replace(/_/g, "/"), "base64"), p.filename, "attachment");
        } catch (e) { counts.errors.push(`mail attachment ${p.filename}: ${e.message}`.slice(0, 200)); }
      }
      for (const l of MAIL.shareLinks(body)) {
        counts.mail.links++;
        try {
          if (l.kind === "drive") {
            const f = (await drive.files.get({ fileId: l.id, fields: "id,name,mimeType,size", supportsAllDrives: true })).data;
            if (!/pdf/i.test(f.mimeType || "")) continue;
            if (Number(f.size) > MAX_FETCH_BYTES) throw new Error("too large");
            const r = await drive.files.get({ fileId: l.id, alt: "media", supportsAllDrives: true }, { responseType: "arraybuffer" });
            await ingest(Buffer.from(r.data), f.name, "drive link");
          } else if (l.kind === "dropbox") {
            const r = await fetch(l.direct, { redirect: "follow" });
            if (!r.ok) throw new Error(`Dropbox ${r.status}`);
            const buf = Buffer.from(await r.arrayBuffer());
            if (buf.length > MAX_FETCH_BYTES || buf.slice(0, 5).toString() !== "%PDF-") continue;   // folders / non-PDFs are left for a person
            const name = decodeURIComponent((l.url.split("?")[0].split("/").pop() || "dropbox.pdf"));
            await ingest(buf, /\.pdf$/i.test(name) ? name : `${name}.pdf`, "dropbox link");
          } else {
            n++;
            await enqueue(cfg.mode, `email_${id}_${n}`, { type: "email_pdf", ...ctxItem, filename: "", source: "box link", link: l.url, inboxFileId: "" });
            queued++;
          }
        } catch (e) {
          // A link we can't open (private Drive file, expired Dropbox) still goes to the Routine as a link.
          n++;
          await enqueue(cfg.mode, `email_${id}_${n}`, { type: "email_pdf", ...ctxItem, filename: "", source: `${l.kind} link (not fetched: ${String(e.message).slice(0, 60)})`, link: l.url, inboxFileId: "" });
          queued++;
        }
      }
      counts.mail.queued += queued;
      await sref.set({ ...base, status: queued ? "queued" : (n ? "duplicate" : "no pdf"), pieces: n, queued });
    }
  }

  // ══ Texted plans (Koy 2026-11-03, PDFs only) ═══════════════════════════════
  // Koy's Mac (~/dev/text-digest) copies each PDF an approved work contact texts him
  // into _Plan Inbox/_From Texts, then writes "<pdf name>.json" beside it: the file's
  // real name, who sent it, the conversation and the texts around it. The note goes
  // last, so a PDF with a note is whole. Each one moves up into _Plan Inbox and is
  // queued as `email_pdf` with via:"text", so filing, dismissing, the dashboard card
  // and the weekly review treat it exactly like an emailed plan. Live mode only (the
  // Mac writes into the live inbox). Never deletes: a PDF that is already filed, and
  // every note, moves to _From Texts/Done. processChat (below) fills _From Chat the
  // same way.
  // v749: _From GC Portal = PDFs a builder sent on their portal (gcUploadToDrive writes the note).
  const DROP_FOLDERS = [{ name: "_From Texts", via: "text" }, { name: "_From Chat", via: "chat" }, { name: "_From GC Portal", via: "gc" }];
  const DROP_NOTE_WAIT_MS = 6 * 3600 * 1000;      // a PDF whose note never arrived is queued anyway after this
  async function listDrop(drive, folderId) {
    const out = []; let pageToken;
    do {
      const r = await drive.files.list({ q: `'${folderId}' in parents and trashed=false`, fields: "nextPageToken,files(id,name,mimeType,md5Checksum,size,createdTime)", pageSize: 200, pageToken, supportsAllDrives: true, includeItemsFromAllDrives: true });
      out.push(...(r.data.files || [])); pageToken = r.data.nextPageToken;
    } while (pageToken);
    return out;
  }
  async function readNote(drive, file) {
    if (!file) return {};
    try {
      const r = await drive.files.get({ fileId: file.id, alt: "media", supportsAllDrives: true }, { responseType: "arraybuffer" });
      const n = JSON.parse(Buffer.from(r.data).toString("utf8"));
      return n && typeof n === "object" ? n : {};
    } catch (e) { return {}; }
  }
  async function processDrops(ctx, counts) {
    const { cfg, drive } = ctx;
    if (cfg.mode !== "live") return;
    const inbox = ctx.inboxId || (await findOrMakeFolder(drive, homeParent(cfg), INBOX_FOLDER, { create: false })).id;
    if (!inbox) return;
    for (const src of DROP_FOLDERS) {
      const drop = await findOrMakeFolder(drive, inbox, src.name, { create: false });
      if (!drop.id) continue;                                      // the Mac hasn't sent anything yet
      const c = counts[src.via] = counts[src.via] || { queued: 0, duplicate: 0, waiting: 0 };
      const kids = await listDrop(drive, drop.id);
      const notes = new Map(kids.filter(f => /\.json$/i.test(f.name)).map(f => [f.name.replace(/\.json$/i, ""), f]));
      const pdfs = kids.filter(f => f.mimeType !== FOLDER_MIME && /\.pdf$/i.test(f.name))
        .sort((a, b) => String(a.createdTime || "").localeCompare(String(b.createdTime || "")));
      let done = "";
      const toDone = async (f) => {
        if (!f) return;
        done = done || (await findOrMakeFolder(drive, drop.id, "Done", { create: true })).id;
        await drive.files.update({ fileId: f.id, addParents: done, removeParents: drop.id, fields: "id", supportsAllDrives: true });
      };
      for (const pdf of pdfs) {
        if (ctx.deadline() < 90 * 1000) break;
        const noteFile = notes.get(pdf.name);
        const age = Date.now() - Date.parse(pdf.createdTime || 0);
        // Drive hands out the checksum once the upload is whole.
        if ((!noteFile && age < DROP_NOTE_WAIT_MS) || !pdf.md5Checksum) { c.waiting++; continue; }
        try {
          const note = await readNote(drive, noteFile);
          const md5 = pdf.md5Checksum;
          const seen = await md5Seen(cfg.mode, md5);
          if (seen && seen.fileId !== pdf.id) {
            await toDone(pdf); await toDone(noteFile);
            c.duplicate++; continue;
          }
          const filename = String(note.filename || pdf.name).replace(/[\\/]/g, "-").slice(0, 200);
          const date = /^\d{4}-\d{2}-\d{2}$/.test(String(note.date || "")) ? note.date : today();
          const from = `${String(note.from || "unknown").replace(/[\\/]/g, "-").slice(0, 80)} (${src.via})`;
          const texts = (Array.isArray(note.texts) ? note.texts : []).map(t => `${t.who || "?"}: ${t.text || ""}`).join("\n");
          await enqueue(cfg.mode, `${src.via}_${pdf.id}`, {
            type: "email_pdf", via: src.via, from, subject: String(note.conversation || "").slice(0, 200), date,
            threadId: "", gmailLink: "", body: texts.slice(-1500), senderHistory: await senderHistory(cfg.mode, from),
            filename, source: src.via, md5, bytes: Number(pdf.size) || 0, inboxFileId: pdf.id,
          });
          await md5Mark(cfg.mode, md5, { fileId: pdf.id, where: "inbox", name: filename });
          // Same file id after the move, so the queued item already points at it.
          await drive.files.update({ fileId: pdf.id, addParents: inbox, removeParents: drop.id, requestBody: { name: `${date} – ${filename}` }, fields: "id", supportsAllDrives: true });
          await toDone(noteFile);
          c.queued++;
        } catch (e) { counts.errors.push(`${src.via} ${pdf.name}: ${e.message}`.slice(0, 200)); }
      }
    }
  }

  // ══ Google Chat plans (Koy 2026-11-03: "yes, reuse it") ════════════════════
  // Reads Koy's Chat as Koy with the Homestead connector's read-only Chat sign-in
  // (its OAuth client, a refresh token of its own), saved as `chat` inside
  // PLAN_INTAKE_GOOGLE_OAUTH by scripts/plan-intake-chat-auth.js, so the deploy
  // needs no new secret. Off until config.chatSince is set. From then on, every PDF
  // someone else posts in a space Koy is in goes into _Plan Inbox/_From Chat with a
  // note, and processDrops (run right after) queues it like a texted plan. A PDF
  // shared as a Drive file is fetched with the watcher's Drive access when it can
  // be; otherwise it is queued as a link for the Routine, like a private Drive link
  // in an email. Chat is only ever read: the scopes are read-only.
  const CHAT_CONTEXT_MS = 3 * 3600 * 1000;        // texts this close before a PDF go in its note
  function chatCreds() {
    let o = {};
    try { o = JSON.parse(process.env[OAUTH_SECRET] || "{}").chat || {}; } catch (_) { /* calendarAuth reports a bad secret */ }
    if (!o.client_id || !o.client_secret || !o.refresh_token) throw new Error("Chat sign-in missing — run scripts/plan-intake-chat-auth.js, then redeploy planIntakeWatcher");
    const auth = new google.auth.OAuth2(o.client_id, o.client_secret);
    auth.setCredentials({ refresh_token: o.refresh_token });
    return { auth, myUser: String(o.my_user || "") };
  }
  const isPdfAttachment = (a) => /pdf/i.test(String(a.contentType || "")) || /\.pdf$/i.test(String(a.contentName || ""));
  async function processChat(ctx, counts) {
    const { cfg, drive, auth } = ctx;
    if (cfg.mode !== "live" || !cfg.chatSince) return;
    const { auth: chatAuth, myUser } = chatCreds();
    const chat = google.chat({ version: "v1", auth: chatAuth });
    const started = nowIso();
    const since = String(cfg.chatCursor || cfg.chatSince);
    const c = counts.chatRead = { spaces: 0, pdfs: 0, links: 0, duplicate: 0 };
    const spaces = []; let pageToken;
    do {
      const r = await chat.spaces.list({ pageSize: 1000, pageToken });
      spaces.push(...(r.data.spaces || [])); pageToken = r.data.nextPageToken;
    } while (pageToken);
    let dropId = "", cutShort = false;
    for (const space of spaces.filter(s => String(s.lastActiveTime || "") > since)) {
      if (ctx.deadline() < 150 * 1000) { cutShort = true; break; }
      c.spaces++;
      const msgs = []; let pt;
      do {
        const r = await chat.spaces.messages.list({ parent: space.name, filter: `createTime > "${since}"`, pageSize: 500, pageToken: pt });
        msgs.push(...(r.data.messages || [])); pt = r.data.nextPageToken;
      } while (pt && msgs.length < 2000);
      for (const m of msgs) {
        const sender = m.sender || {};
        if (myUser && sender.name === myUser) continue;               // never Koy's own posts
        const pdfs = (m.attachment || []).filter(isPdfAttachment);
        if (!pdfs.length) continue;
        const key = String(m.name || "").replace(/[^A-Za-z0-9_.-]/g, "_");
        const sref = db.collection(STATE).doc(`chat_${key}`);
        if ((await sref.get()).exists) continue;
        const when = Date.parse(m.createTime || "") || Date.now();
        const date = new Date(when).toLocaleDateString("en-CA", { timeZone: TZ });
        // Google may leave displayName empty under a user sign-in; the Chat user id is the fallback.
        const from = String(sender.displayName || sender.name || "unknown");
        const conversation = String(space.displayName || (space.spaceType === "DIRECT_MESSAGE" ? `DM with ${from}` : space.name));
        const texts = msgs.filter(x => x.text && Math.abs((Date.parse(x.createTime || "") || 0) - when) <= CHAT_CONTEXT_MS && Date.parse(x.createTime || "") <= when)
          .slice(-10).map(x => ({ who: x.sender && x.sender.name === myUser ? "Koy" : String((x.sender && x.sender.displayName) || from), text: String(x.text).slice(0, 1000) }));
        const out = [];
        for (const [i, a] of pdfs.entries()) {
          const filename = String(a.contentName || "plans.pdf").replace(/[\\/]/g, "-").slice(0, 200);
          let buf = null, why = "";
          try {
            if (a.attachmentDataRef && a.attachmentDataRef.resourceName) {
              const r = await chat.media.download({ resourceName: a.attachmentDataRef.resourceName, alt: "media" }, { responseType: "arraybuffer" });
              buf = Buffer.from(r.data);
            } else if (a.driveDataRef && a.driveDataRef.driveFileId) {
              const r = await drive.files.get({ fileId: a.driveDataRef.driveFileId, alt: "media", supportsAllDrives: true }, { responseType: "arraybuffer" });
              buf = Buffer.from(r.data);
            } else why = "no file reference";
          } catch (e) { why = String(e.message || e).slice(0, 60); }
          if (buf && (buf.length > MAX_FETCH_BYTES || buf.slice(0, 5).toString() !== "%PDF-")) { buf = null; why = why || "not a PDF or too large"; }
          if (!buf) {
            // Can't open it here: the Routine gets it as a link, like a private Drive link in an email.
            const driveId = a.driveDataRef && a.driveDataRef.driveFileId;
            await enqueue(cfg.mode, `chat_${key}_${i + 1}`, { type: "email_pdf", via: "chat", from: `${from} (chat)`, subject: conversation, date,
              threadId: "", gmailLink: "", body: texts.map(t => `${t.who}: ${t.text}`).join("\n").slice(-1500), senderHistory: await senderHistory(cfg.mode, `${from} (chat)`),
              filename, source: `chat ${driveId ? "Drive file" : "attachment"} (not fetched: ${why})`, link: driveId ? `https://drive.google.com/file/d/${driveId}/view` : "", inboxFileId: "" });
            c.links++; out.push({ filename, link: true }); continue;
          }
          if (await md5Seen(cfg.mode, md5Of(buf))) { c.duplicate++; out.push({ filename, duplicate: true }); continue; }
          dropId = dropId || (await findOrMakeFolder(drive, await inboxId(ctx), "_From Chat", { create: true })).id;
          const name = `${key.slice(-8)}${i} - ${filename}`;
          await driveUploadResumable(auth, { name, mime: "application/pdf", parentId: dropId, buffer: buf });
          const note = { filename, from, conversation, date, sentAt: m.createTime || "", texts };
          await driveUploadResumable(auth, { name: `${name}.json`, mime: "application/json", parentId: dropId, buffer: Buffer.from(JSON.stringify(note)) });
          c.pdfs++; out.push({ filename, dropped: name });
        }
        await sref.set({ type: "chat", mode: cfg.mode, message: String(m.name || ""), space: String(space.name || ""), at: nowIso(), files: out });
      }
    }
    if (!cutShort) await db.collection(STATE).doc("config").set({ chatCursor: started }, { merge: true });
  }

  // Once a day: the jobs + open quotes the Routine may file against, with
  // addresses — so the Routine never needs Simpro or Firestore access itself.
  async function refreshCandidates(ctx, counts) {
    const ref = db.collection(STATE).doc("candidates");
    const prev = (await ref.get()).data() || {};
    // rules: the list is rebuilt once when the way it is built changes.
    if (prev.at && prev.resiOnly && prev.rules === CAND_RULES && Date.now() - Date.parse(prev.at) < 20 * 3600 * 1000) return;
    if (ctx.deadline() < 240 * 1000) return;
    const snap = await db.collection("jobs").get();
    const jobs = [], appQuotes = [];
    for (const d of snap.docs) {
      const j = d.data().data || {};
      if (j.deleted || j.archived || j.division === "commercial") continue;   // residential only
      const row = { name: String(j.name || ""), address: String(j.address || ""), gc: String(j.gc || ""), hasFolder: !!String(j.driveFolderId || "").trim(), folderId: folderIdOf(j.driveFolderId) || "" };
      if (j.type === "quote") { if (/^\d+$/.test(String(j.simproQuoteNo || ""))) appQuotes.push({ number: String(j.simproQuoteNo), ...row }); }
      else if (/^\d+$/.test(String(j.simproNo || "").trim())) jobs.push({ number: String(j.simproNo).trim(), ...row });
    }
    const siteAddr = { ...(prev.siteAddr || {}) };
    const groups = { ...(prev.groups || {}) };              // quote # → Business Group, kept between runs
    const commList = deps.commercialGroups ? await deps.commercialGroups() : ["commercial", "multi family"];
    const quotes = [];
    // Every open quote, however old (Koy 2026-12-30). There was a 180-day cutoff here: Quote #2609
    // Cox was ten months old when it was signed. Asking Simpro for open quotes only is one page
    // where the old read was up to three.
    for (let page = 1; page <= 4; page++) {
      const rows = await sget(`/quotes/?IsClosed=false&pageSize=250&page=${page}&orderby=-ID&columns=ID,Name,Site,DateIssued,IsClosed,Stage,LinkedJobID`);
      if (!Array.isArray(rows) || !rows.length) break;
      for (const q of rows) {
        if (q.IsClosed || q.Stage === "Archived" || q.LinkedJobID) continue;
        const sid = q.Site && q.Site.ID;
        if (sid && siteAddr[sid] === undefined && ctx.deadline() > 120 * 1000) {
          const s = await sget(`/sites/${sid}`).catch(() => null);
          siteAddr[sid] = s && s.Address ? [s.Address.Address, s.Address.City].filter(Boolean).join(", ").trim() : "";
        }
        if (groups[q.ID] === undefined && ctx.deadline() > 90 * 1000) groups[q.ID] = await businessGroup("quote", q.ID);
        if (groups[q.ID] && commList.includes(String(groups[q.ID]).toLowerCase())) continue;   // residential only
        quotes.push({ number: String(q.ID), name: String(q.Name || ""), site: (q.Site && q.Site.Name) || "", address: siteAddr[sid] || "", issued: q.DateIssued });
      }
      if (rows.length < 250) break;
    }
    const converted = await convertedQuotes(ctx, prev.converted || {}, new Set([...quotes, ...appQuotes].map(q => q.number)));
    await ref.set({ at: nowIso(), resiOnly: true, rules: CAND_RULES, jobs, appQuotes, quotes, siteAddr, groups, converted });
    counts.candidates = { jobs: jobs.length, quotes: quotes.length };
    // v542: anything new since yesterday's list → unmatched plans get another look.
    if (prev.at) {
      const had = new Set([...(prev.jobs || []).map(x => "#" + x.number), ...(prev.quotes || []).map(x => "Q" + x.number), ...(prev.appQuotes || []).map(x => "Q" + x.number)]);
      const fresh = [...jobs.map(x => ({ ...x, key: "#" + x.number })), ...quotes.map(x => ({ ...x, key: "Q" + x.number })), ...appQuotes.map(x => ({ ...x, key: "Q" + x.number }))].filter(c => !had.has(c.key));
      if (fresh.length && ctx.cfg.mode !== "dry") counts.reopened = await reopenUnmatched(ctx.cfg.mode, "new in the candidate list", fresh);
    }
    await recheckStuck(ctx, counts, { jobs, appQuotes, quotes, converted });
  }

  // Quote numbers people still write after the quote became a job ("Re: Quote 2370 – Tuhaye
  // Lot 10"). One small Simpro read per number, once; the answer is kept.
  async function convertedQuotes(ctx, known, open) {
    const out = { ...known };
    const items = (await db.collection(QUEUE).where("status", "in", ["open", "unmatched"]).get()).docs.map(d => d.data() || {});
    const nums = new Set(items.flatMap(it => [...MATCH.quoteNumbersIn(it), ...(it.waitingFor && it.waitingFor.kind === "quote" ? [String(it.waitingFor.number)] : [])]));
    for (const n of nums) {
      if (out[n] || open.has(n)) continue;
      if (ctx.deadline() < 100 * 1000) break;
      const q = await sget(`/quotes/${encodeURIComponent(n)}?columns=ID,Name,JobNo`).catch(() => null);
      if (q && q.JobNo) out[n] = String(q.JobNo);
    }
    return out;
  }

  // Once a day, right after the list is rebuilt: every plan still waiting gets one more look
  // for each lead it hasn't had one for, however old the plan is.
  async function recheckStuck(ctx, counts, cand) {
    const { cfg, drive } = ctx;
    if (cfg.mode === "dry") return;
    const p = prefixOf(cfg.mode);
    const inbox = ctx.inboxId || (await findOrMakeFolder(drive, homeParent(cfg), INBOX_FOLDER, { create: false })).id;
    const snap = await db.collection(QUEUE).where("status", "==", "unmatched").get();
    const c = counts.stuck = { looked: 0, reopened: 0, movedByHand: 0 };
    for (const d of snap.docs) {
      if (p ? !d.id.startsWith(p) : /^(dry|test)_/.test(d.id)) continue;
      if (ctx.deadline() < 90 * 1000) break;
      const it = { id: d.id, ...(d.data() || {}) };
      if (it.type !== "email_pdf" || !it.inboxFileId) continue;
      c.looked++;
      try {
        // Someone already dragged it out of _Plan Inbox: it is done, wherever they put it.
        const f = (await drive.files.get({ fileId: it.inboxFileId, fields: "id,parents,trashed", supportsAllDrives: true })).data;
        if (inbox && !f.trashed && (f.parents || []).length && !f.parents.includes(inbox)) {
          const at = (await folderPath(drive, f.parents[0], homeParent(cfg))).names;
          const gone = at[0] === "Dismissed";
          await d.ref.update({ status: gone ? "dismissed" : "done", waitingFor: null, decision: { action: gone ? "dismiss" : "file", by: "hand", note: `moved by hand to ${at.slice(0, 3).reverse().join(" / ")}`, at: nowIso() }, decidedAt: nowIso() });
          await resolveFinding(cfg.mode, `unmatched_${d.id}`, "moved by hand", "plan intake");
          c.movedByHand++; continue;
        }
        const leads = MATCH.leadsFor(it, cand, { threadTo: await threadNumbers(it, p) });
        const news = MATCH.newLeads(it, leads);
        if (!news.length) continue;
        await d.ref.update({ status: "open", reopenedAt: nowIso(), reopenWhy: `worth another look: ${news.slice(0, 3).map(l => `${l.key} ${l.name} (${l.why})`).join("; ")}`.slice(0, 300),
          leadsTried: [...new Set([...(it.leadsTried || []), ...news.map(l => l.key)])], leadLooks: (it.leadLooks || 0) + 1 });
        c.reopened++;
      } catch (e) { log.warn("planIntake: stuck plan recheck failed", { item: d.id, error: e.message }); }
    }
  }
  // Where other files from the same email thread were filed.
  async function threadNumbers(it, p) {
    if (!it.threadId) return [];
    const docs = (await db.collection(QUEUE).where("threadId", "==", String(it.threadId)).get()).docs;
    return [...new Set(docs.filter(x => x.id !== it.id && (p ? x.id.startsWith(p) : !/^(dry|test)_/.test(x.id))).map(x => x.data() || {})
      .filter(x => x.status === "done" && x.decision && x.decision.action === "file" && x.decision.number)
      .map(x => `${(x.decision.kind === "quote" || /^Q/.test(String(x.decision.note || ""))) ? "Q" : "#"}${String(x.decision.number).replace(/\D/g, "")}`))];
  }
  // A folder's name and the names above it, nearest first, up to (not including) the jobs parent.
  async function folderPath(drive, id, stopAt, cache = {}) {
    const names = [], ids = [];
    for (let cur = id, i = 0; cur && cur !== stopAt && i < 8; i++) {
      if (!cache[cur]) cache[cur] = (await drive.files.get({ fileId: cur, fields: "id,name,parents", supportsAllDrives: true })).data;
      names.push(String(cache[cur].name || "").trim()); ids.push(cur);
      cur = (cache[cur].parents || [])[0];
    }
    return { names, ids };
  }

  // ── A plan with a home but no folder yet ────────────────────────────────
  // The Routine (or Koy) said where it goes; only the Drive folder was missing. The decision is
  // kept and carried out the first run the folder is there, on the job if the quote was signed
  // meanwhile. No retries are used up and nobody has to decide it again.
  async function fileWaiting(ctx, counts) {
    const { cfg } = ctx;
    if (cfg.mode === "dry") return;
    const p = prefixOf(cfg.mode);
    const snap = await db.collection(QUEUE).where("status", "==", "unmatched").get();
    for (const d of snap.docs) {
      const it = { id: d.id, ...(d.data() || {}) };
      if (!it.waitingFor || (p ? !d.id.startsWith(p) : /^(dry|test)_/.test(d.id))) continue;
      if (ctx.deadline() < 120 * 1000) break;
      const w = it.waitingFor;
      try {
        // Is there a folder now? Firestore only; Simpro isn't asked again just to wait.
        const st = w.kind === "quote" ? (await db.collection(STATE).doc(`${p}quote_${w.number}`).get()).data() || {} : {};
        const home = (await folderFor_ro(cfg, w.kind, w.number)) || (st.jobNo ? await folderFor_ro(cfg, "job", st.jobNo) : "");
        if (!home) continue;
        const out = await decide(ctx, it, { action: "file", ...w, replaces: [] });
        if (out.waitingFor) continue;                      // still no folder
        await d.ref.update({ status: out.status, waitingFor: null, decision: { action: "file", ...w, note: out.note, at: nowIso() }, decidedAt: nowIso() });
        counts.filedAfterWait = (counts.filedAfterWait || 0) + 1;
      } catch (e) { log.warn("planIntake: waiting plan failed", { item: d.id, error: e.message }); }
    }
  }

  // ── Builder and designer uploads (Koy 2026-12-30: "have intake watch portal uploads too") ──
  // The upload itself is untouched: it still lands straight on the job, in "GC uploads" or
  // "Design uploads". Each PDF is also queued here, tied to the job it was sent on, so the Routine
  // can say what it is. An appliance package or cabinet set then gets a copy in the job's
  // MOST UPDATED folder, where the nightly appliance pull reads. Nothing waits on a person.
  const PORTAL_LOOKBACK_DAYS = 30;                          // the first run also picks up what is already there
  const PORTAL_MAX_BYTES = 400 * 1024 * 1024;               // past this the Routine can't open it; it stays where it landed
  async function processPortal(ctx, counts) {
    const { cfg, drive } = ctx;
    if (cfg.mode !== "live" || cfg.portalIntake === "off") return;
    const started = Date.now();
    const since = cfg.portalCursor || new Date(started - PORTAL_LOOKBACK_DAYS * 86400e3).toISOString();
    const c = counts.portal = { queued: 0, skipped: 0 };
    let cut = false;
    for (const d of (await db.collection("gc_requests").where("driveSyncAt", ">=", since).get()).docs) {
      const r = d.data() || {};
      if (r.type !== "upload" || !Array.isArray(r.driveSync)) continue;
      const isQuote = GCP.isQuoteMirrorId(r.jobId);
      let number = String((isQuote ? GCP.quoteNoKey(r.jobId) : r.simproNo) || "").replace(/\D/g, "");
      if (!number && !isQuote && r.jobId) number = String((((await db.collection("jobs").doc(String(r.jobId)).get()).data() || {}).data || {}).simproNo || "").replace(/\D/g, "");
      for (const f of r.driveSync) {
        if (!f || !f.driveId || !GCP.isPdfName(f.name) || !/_uploads(_nojob)?$/.test(String(f.status || ""))) continue;
        if (ctx.deadline() < 120 * 1000) { cut = true; break; }
        const id = `portal_${f.driveId}`;
        if ((await db.collection(QUEUE).doc(id).get()).exists) continue;
        const meta = await drive.files.get({ fileId: f.driveId, fields: "id,name,size,md5Checksum,trashed", supportsAllDrives: true }).then(x => x.data).catch(() => null);
        if (!number || !meta || meta.trashed || Number(meta.size) > PORTAL_MAX_BYTES) { c.skipped++; continue; }
        const who = [String(r.gcLabel || "").trim(), String(r.by || "").trim()].filter(Boolean).join(", ").slice(0, 80) || "portal";
        const made = await enqueue(cfg.mode, id, {
          type: "portal_pdf", via: r.audience === "designer" ? "design" : "gc", kind: isQuote ? "quote" : "job", number, jobName: String(r.jobName || "").slice(0, 80),
          from: `${who} (${r.audience === "designer" ? "design portal" : "builder portal"})`, subject: `${isQuote ? "Quote #" : "#"}${number} ${String(r.jobName || "")} · sent on the portal`.slice(0, 200),
          body: String(r.text || "").slice(0, 1500), date: String(r.createdAt || nowIso()).slice(0, 10), filename: String(f.name || meta.name).slice(0, 200), source: "portal",
          md5: meta.md5Checksum || "", bytes: Number(meta.size) || 0, driveFileId: f.driveId,
        });
        if (made) c.queued++;
      }
      if (cut) break;
    }
    // An hour of overlap: a request's Drive copy can finish while this runs. Ids make repeats harmless.
    if (!cut) await db.collection(STATE).doc("config").set({ portalCursor: new Date(started - 3600e3).toISOString() }, { merge: true });
  }

  // ── A plan sitting on the wrong job ─────────────────────────────────────
  // Any new PDF inside a job's folder, however it got there. When its name points at another job
  // and at nothing on its own ("ROSE - CD 01.pdf" on Miller), the Routine opens it. Only if the
  // title block agrees does Koy see it, with the job it belongs to. Nothing is moved here, ever.
  async function processPlaced(ctx, counts) {
    const { cfg, drive } = ctx;
    if (cfg.mode !== "live" || cfg.wrongJobCheck === "off") return;
    const started = Date.now();
    const cfgRef = db.collection(STATE).doc("config");
    if (!cfg.placedCursor) { await cfgRef.set({ placedCursor: new Date(started).toISOString() }, { merge: true }); return; }   // from here on
    if (started - Date.parse(cfg.placedCursor) < 3 * 3600e3 || ctx.deadline() < 150 * 1000) return;
    const cand = (await db.collection(STATE).doc("candidates").get()).data() || {};
    const own = new Map();
    for (const j of cand.jobs || []) if (j.folderId) own.set(j.folderId, `#${j.number}`);
    if (!own.size) return;
    const home = homeParent(cfg);
    const driveId = (await drive.files.get({ fileId: home, fields: "driveId", supportsAllDrives: true })).data.driveId || "";
    const cache = {}, c = counts.placed = { looked: 0, queued: 0 };
    let pageToken;
    do {
      const r = await drive.files.list({ q: `mimeType='application/pdf' and trashed=false and createdTime > '${cfg.placedCursor}'`, pageToken, pageSize: 200, orderBy: "createdTime",
        fields: "nextPageToken,files(id,name,parents,md5Checksum,size,createdTime)", supportsAllDrives: true, includeItemsFromAllDrives: true, ...(driveId ? { corpora: "drive", driveId } : {}) });
      for (const f of r.data.files || []) {
        if (ctx.deadline() < 100 * 1000) return;                 // the cursor stays: next run starts over from here
        const path = await folderPath(drive, (f.parents || [])[0], home, cache).catch(() => null);
        if (!path || path.names.some(n => n === INBOX_FOLDER || /^_?(gc|design) uploads$/i.test(n))) continue;   // the inbox and the portal have their own path
        const at = path.ids.map(id => own.get(id)).find(Boolean);
        if (!at) continue;
        c.looked++;
        const other = MATCH.wrongPlace(f.name, at, cand);
        if (!other || Number(f.size) > PORTAL_MAX_BYTES) continue;
        const me = (cand.jobs || []).find(j => `#${j.number}` === at) || {};
        if (await enqueue(cfg.mode, `placed_${f.id}`, { type: "placed_pdf", kind: "job", number: at.slice(1), jobName: me.name || "", filename: f.name, driveFileId: f.id, md5: f.md5Checksum || "", bytes: Number(f.size) || 0,
          date: String(f.createdTime || "").slice(0, 10), from: "", subject: "", body: "", folder: path.names.slice().reverse().join(" / "), leads: [{ key: other.key, name: other.name, why: other.why }] })) c.queued++;
      }
      pageToken = r.data.nextPageToken;
    } while (pageToken);
    await cfgRef.set({ placedCursor: new Date(started - 3600e3).toISOString() }, { merge: true });
  }

  // ══ Weekly review (Koy 2026-10-30) ══════════════════════════════════════
  // Read-only over the queue and Drive. Its one write is today's score, so the trend
  // survives. The weekly Routine reads this through GET /review and proposes lessons;
  // nothing here moves a file or changes a decision.
  async function reviewReport(cfg, daysIn) {
    const started = Date.now();
    const p = prefixOf(cfg.mode);
    const days = Math.min(90, Math.max(7, daysIn));
    const since = Date.now() - days * 86400e3;
    const snap = await db.collection(QUEUE).get();
    const items = snap.docs.filter(d => p ? d.id.startsWith(p) : !/^(dry|test)_/.test(d.id)).map(d => ({ id: d.id, ...d.data() }));
    const recent = (it) => Date.parse(it.decidedAt || it.createdAt || "") >= since;
    const { drive } = driveFullClient();
    const names = {}, parentsOf = {};
    const folderChain = async (id) => {
      const out = [];
      for (let cur = id, i = 0; cur && i < 4; i++) {
        if (!(cur in names)) {
          const f = (await drive.files.get({ fileId: cur, fields: "name,parents", supportsAllDrives: true })).data;
          names[cur] = f.name; parentsOf[cur] = (f.parents || [])[0];
        }
        out.push(names[cur]); cur = parentsOf[cur];
      }
      return out;
    };
    const filedStates = {}, moved = [];
    let partial = false;
    for (const it of items.filter(x => x.status === "done" && x.inboxFileId && recent(x))) {
      if (Date.now() - started > 200 * 1000) { partial = true; break; }
      const d = it.decision || {};
      let state = "gone", folders = [];
      try {
        const file = (await drive.files.get({ fileId: it.inboxFileId, fields: "name,parents,trashed", supportsAllDrives: true })).data;
        folders = await folderChain((file.parents || [])[0]);
        const st = d.kind === "quote" ? (await db.collection(STATE).doc(`${p}quote_${String(d.number || "").replace(/\D/g, "")}`).get()).data() : null;
        state = REVIEW.filedState({ number: String(d.number || "").replace(/\D/g, ""), note: d.note }, file, folders, st && st.jobNo ? [st.jobNo] : []);
      } catch (e) { if (e.code !== 404) { partial = true; continue; } }
      filedStates[it.id] = state;
      if (state !== "ok") moved.push({ filename: it.filename, number: d.number, state, folders: folders.slice(0, 3) });
    }
    const guesses = {};
    for (const it of items.filter(x => x.decision && x.decision.by && recent(x))) {
      const f = (await db.collection(FINDINGS).doc(`${p}unmatched_${it.id}`).get()).data();
      if (f && f.bestGuess) guesses[it.id] = f.bestGuess;
    }
    const score = REVIEW.scoreQueue(items, { days, filedStates, guesses });
    const date = today();
    await db.collection(STATE).doc(`${p}review_${date}`).set({ type: "review", date, score, partial, at: nowIso() });
    const past = (await db.collection(STATE).where("type", "==", "review").get()).docs.map(d => d.data())
      .sort((a, b) => String(b.date).localeCompare(String(a.date))).slice(1, 9).map(x => ({ date: x.date, score: x.score }));
    const row = (it) => ({ id: it.id, filename: it.filename || it.title || "", from: it.from || "", createdAt: it.createdAt, decidedAt: it.decidedAt,
      reason: String((it.decision || {}).reason || "").slice(0, 200), bestGuess: (it.decision || {}).bestGuess || guesses[it.id] || "" });
    return { today: date, partial, score, past, moved,
      corrections: items.filter(x => x.decision && x.decision.by && recent(x)).map(it => ({ ...row(it), by: it.decision.by, action: it.decision.action, number: it.decision.number || "", category: it.decision.category || "" })),
      waiting: items.filter(x => x.status === "unmatched").map(it => ({ ...row(it), waitingFor: it.waitingFor ? `${it.waitingFor.kind} ${it.waitingFor.number}` : "", relatedLooks: it.relatedReopenCount || 0, lastLookWhy: it.reopenWhy || "" })),
      decided: items.filter(x => x.status === "dismissed" && !(x.decision || {}).by && Date.parse(x.decidedAt || "") >= since && x.inboxFileId).map(it => ({ ...row(it), opened: !!it.fileFetchedAt })) };
  }

  // ══ Routine API (Phase 2) ═══════════════════════════════════════════════
  // The Routine's ONLY door in: bearer token (secret PLAN_ROUTINE_TOKEN, held by
  // the Routine as an API credential). It can read the queue, fetch a queued
  // PDF, and post a decision; this function does every move and write, and
  // only ever moves a queued file out of _Plan Inbox into a plan folder.
  const ROUTINE_SECRET = "PLAN_ROUTINE_TOKEN";
  const CATS = Object.keys(MAIL.CATEGORIES);
  const FILE_PIECE = 8 * 1024 * 1024;
  function tokenOk(req) {
    const want = String(process.env[ROUTINE_SECRET] || "");
    const got = String(req.get("authorization") || "").replace(/^Bearer\s+/i, "");
    if (want.length < 32 || got.length !== want.length) return false;
    return crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
  }
  async function currentFolder(drive, folderId, create) {
    const meta = (await drive.files.get({ fileId: folderId, fields: "id,name", supportsAllDrives: true })).data;
    if (/most\s*updated/i.test(meta.name || "")) return meta.id;                 // job linked straight to MOST UPDATED (Koplin)
    await ensureSkeleton(drive, folderId, { create });
    const kids = (await listChildren(drive, folderId)).filter(f => f.mimeType === FOLDER_MIME);
    const cur = kids.find(f => /most\s*updated/i.test(f.name || ""));
    return cur ? cur.id : "";
  }
  async function folderFor(ctx, kind, number) {
    if (kind === "job") {
      const js = await ccJobsBy("simproNo", number);
      if (js.length !== 1) throw Object.assign(new Error(js.length ? `${js.length} app jobs carry #${number}` : `no app job #${number}`), { code: 422 });
      if (await isCommercial("job", number, js[0])) throw notResi(`job #${number}`);
      const id = folderIdOf(js[0].driveFolderId);
      if (!id) throw noFolder(`job #${number} has no Drive folder yet`, 422);
      return { folderId: id, jobId: js[0].id, kind: "job", number: String(number) };
    }
    if (await isCommercial("quote", number)) throw notResi(`quote #${number}`);
    const st = (await db.collection(STATE).doc(`${prefixOf(ctx.cfg.mode)}quote_${number}`).get()).data();
    // Signed since: the plan belongs to the job now, with the job's number in its name.
    const asJob = async (no) => ((await ccJobsBy("simproNo", String(no))).length === 1 ? folderFor(ctx, "job", String(no)) : null);
    if (st && st.jobNo) { const j = await asJob(st.jobNo).catch(e => { if (e.noFolder && st.folderId) return null; throw e; }); if (j) return j; }
    if (st && st.folderId) return { folderId: st.folderId, kind: "quote", number: String(number) };
    const q = await sget(`/quotes/${encodeURIComponent(number)}?columns=ID,Name,Site,JobNo`).catch(() => null);
    if (!q || !q.ID) throw Object.assign(new Error(`no Simpro quote ${number}`), { code: 422 });
    if (q.JobNo) { const j = await asJob(q.JobNo); if (j) return j; }
    const made = await ensureQuoteFolder(ctx, number, { quoteName: q.Name || "", siteName: (q.Site && q.Site.Name) || "", source: "email" });
    if (!made.folderId && ctx.cfg.mode !== "dry") throw Object.assign(new Error(`HQ's folder for quote #${number} isn't in ${QUOTES_FOLDER} yet; try again later`), { code: 409, noFolder: true });
    return { folderId: made.folderId, kind: "quote", number: String(number) };
  }
  // ── MOST UPDATED listing + archive (Koy 2026-12-07: "if it goes to most
  // updated it archives the old version if its the same plan") ─────────────
  // Read-only listing of a folder's MOST UPDATED (its own files + one level of
  // category folders), so the Routine can see what a new file would replace.
  async function listDetailed(drive, folderId) {
    const out = []; let pageToken;
    do {
      const r = await drive.files.list({ q: `'${folderId}' in parents and trashed=false`, pageToken, pageSize: 1000,
        fields: "nextPageToken,files(id,name,mimeType,md5Checksum,modifiedTime,createdTime)", supportsAllDrives: true, includeItemsFromAllDrives: true });
      out.push(...(r.data.files || [])); pageToken = r.data.nextPageToken;
    } while (pageToken);
    return out;
  }
  async function currentListing(drive, folderId) {
    if (!folderId) return { curId: "", files: [] };
    const meta = (await drive.files.get({ fileId: folderId, fields: "id,name", supportsAllDrives: true })).data;
    let curId = "";
    if (/most\s*updated/i.test(meta.name || "")) curId = meta.id;
    else curId = ((await listChildren(drive, folderId)).find(f => f.mimeType === FOLDER_MIME && /most\s*updated/i.test(f.name || "")) || {}).id || "";
    if (!curId) return { curId: "", files: [] };
    const files = [];
    for (const it of await listDetailed(drive, curId)) {
      if (it.mimeType === FOLDER_MIME) {
        for (const g of await listDetailed(drive, it.id)) if (g.mimeType !== FOLDER_MIME) files.push({ id: g.id, name: g.name, folder: String(it.name || "").trim(), folderId: it.id, md5: g.md5Checksum || "", modified: g.modifiedTime || g.createdTime || "" });
      } else files.push({ id: it.id, name: it.name, folder: "", folderId: curId, md5: it.md5Checksum || "", modified: it.modifiedTime || it.createdTime || "" });
    }
    return { curId, files: files.slice(0, 200) };
  }
  // Is this exact file already in the job's folder? The Simpro mirror and the portal's upload
  // folders don't count: a plan there still belongs in MOST UPDATED.
  async function alreadyIn(drive, folderId, md5) {
    if (!md5 || !folderId) return null;
    const queue = [{ id: folderId, path: [] }];
    for (let n = 0; queue.length && n < 60; n++) {
      const at = queue.shift();
      const kids = await listChildren(drive, at.id);
      const hit = kids.find(f => f.mimeType !== FOLDER_MIME && f.md5Checksum === md5);
      if (hit) return { id: hit.id, name: hit.name, where: at.path.join(" / ") || "the top of the folder" };
      if (at.path.length < 3) for (const k of kids) if (k.mimeType === FOLDER_MIME && !/^(simpro|(gc|design) uploads)$/i.test(String(k.name || "").trim())) queue.push({ id: k.id, path: [...at.path, String(k.name || "").trim()] });
    }
    return null;
  }
  // A PDF that needs no filing leaves _Plan Inbox for its Dismissed folder. Never deleted.
  async function shelve(ctx, item) {
    if (!item.inboxFileId) return;
    try {
      const { drive } = ctx, inbox = await inboxId(ctx);
      const f = (await drive.files.get({ fileId: item.inboxFileId, fields: "id,parents", supportsAllDrives: true })).data;
      if (!(f.parents || []).includes(inbox)) return;
      const dis = (await findOrMakeFolder(drive, inbox, "Dismissed", { create: true })).id;
      await drive.files.update({ fileId: item.inboxFileId, addParents: dis, removeParents: inbox, fields: "id", supportsAllDrives: true });
    } catch (e) { log.warn("planIntake: dismiss move failed", { item: item.id, error: e.message }); }
  }
  // An existing finding keeps its place on the card; only its words are brought up to date.
  async function refinding(mode, id, f) {
    await finding(mode, id, f);
    try { await db.collection(FINDINGS).doc(`${prefixOf(mode)}${id}`).update({ type: f.type, number: String(f.number || ""), summary: f.summary, resolved: false, ...(f.extra || {}) }); } catch (e) { /* just made */ }
  }
  // Where a job's or quote's plan folder is, without making anything.
  async function folderFor_ro(cfg, kind, number, item) {
    if (item && item.type === "simpro_pdf") return item.folderId || "";
    const n = String(number || "").replace(/\D/g, "");
    if (!n) return "";
    if (kind === "quote") {
      const st = (await db.collection(STATE).doc(`${prefixOf(cfg.mode)}quote_${n}`).get()).data();
      if (st && st.folderId) return st.folderId;
      const aq = (await ccJobsBy("simproQuoteNo", n)).filter(j => folderIdOf(j.driveFolderId));
      return aq.length === 1 ? folderIdOf(aq[0].driveFolderId) : "";
    }
    const js = await ccJobsBy("simproNo", n);
    return js.length === 1 ? folderIdOf(js[0].driveFolderId) : "";
  }
  // The ARCHIVE folder beside MOST UPDATED (any spelling); made only when missing.
  async function archiveFolder(drive, folderId, curId) {
    let home = folderId;
    if (folderId === curId) home = ((await drive.files.get({ fileId: curId, fields: "parents", supportsAllDrives: true })).data.parents || [])[0] || folderId;
    const hit = (await listChildren(drive, home)).find(f => f.mimeType === FOLDER_MIME && /archive/i.test(String(f.name || "")));
    return hit ? hit.id : (await findOrMakeFolder(drive, home, ARCHIVE_DIR, { create: true })).id;
  }
  // replaces = ids of files in this folder's MOST UPDATED that the new file is a
  // newer version of. Checked BEFORE anything moves; each one is moved (never
  // deleted) into ARCHIVE. Returns the names moved.
  function checkReplaces(d, listing) {
    const ids = Array.isArray(d.replaces) ? d.replaces.map(String).filter(Boolean) : [];
    if (ids.length > 10) throw Object.assign(new Error("replaces: at most 10 files"), { code: 422 });
    const byId = new Map(listing.files.map(f => [f.id, f]));
    const bad = ids.filter(id => !byId.has(id));
    if (bad.length) throw Object.assign(new Error(`replaces: ${bad.join(", ")} is not in this folder's MOST UPDATED`), { code: 422 });
    return ids.map(id => byId.get(id));
  }
  async function archiveOld(drive, folderId, listing, olds) {
    if (!olds.length) return { moved: [], failed: [], archiveId: "" };
    const archiveId = await archiveFolder(drive, folderId, listing.curId);
    const moved = [], failed = [];
    for (const f of olds) {
      try {
        await drive.files.update({ fileId: f.id, addParents: archiveId, removeParents: f.folderId, fields: "id", supportsAllDrives: true });
        moved.push(f.name);
      } catch (e) { failed.push(f.name); log.warn("planIntake: archive move failed", { file: f.id, error: e.message }); }
    }
    return { moved, failed, archiveId };
  }

  async function decide(ctx, item, d) {
    const { cfg, drive } = ctx;
    const live = cfg.mode !== "dry";
    const onJob = item.type === "portal_pdf" || item.type === "placed_pdf";   // already inside a job's folder
    if (d.action === "dismiss" || (onJob && d.action === "unmatched")) {
      // Out of sight, not gone: dismissed PDFs move to _Plan Inbox/Dismissed. A file that is
      // already on a job just stays there.
      if (live && !onJob) await shelve(ctx, item);
      await resolveFinding(cfg.mode, `unmatched_${item.id}`, "dismissed", d.by);
      await resolveFinding(cfg.mode, `wrongjob_${item.id}`, "left where it is", d.by);
      return { status: "dismissed", note: `${onJob ? "left where it is: " : ""}${String(d.reason || "").slice(0, 200)}` };
    }
    if (d.action === "wrong_job") {
      // Says so; moves nothing. Koy moves it from the card, or leaves it.
      if (!onJob) throw Object.assign(new Error("wrong_job is for a file that is already on a job"), { code: 422 });
      const best = String(d.bestGuess || d.number || "").trim();
      if (!/\d{3,6}/.test(best)) throw Object.assign(new Error("wrong_job needs bestGuess: the job it belongs to"), { code: 422 });
      const here = `${item.kind === "quote" ? "Quote #" : "#"}${item.number}`;
      await refinding(cfg.mode, `wrongjob_${item.id}`, { number: best, type: "wrong_job",
        extra: { item: item.id, bestGuess: best, canFile: true, filename: item.filename || "", from: item.from || "", onNumber: String(item.number || ""), category: CATS.includes(d.category) ? d.category : MATCH.guessCategory(item.filename) },
        summary: `"${item.filename}" is in ${here} ${item.jobName || ""}`.trim() + ` but looks like it belongs to ${best}${d.reason ? ` (${String(d.reason).slice(0, 180)})` : ""}`,
        links: [{ label: "File", url: `https://drive.google.com/file/d/${item.driveFileId}/view` }] });
      return { status: "unmatched", note: `on the wrong job? best guess ${best}` };
    }
    if (d.action === "unmatched") {
      // v542: the job or quote this sender's files went to most often, when it isn't
      // already the best guess — the dashboard offers it as "or #1454".
      let altGuess = "", altWhy = "";
      try {
        const hist = item.from ? await senderHistory(cfg.mode, item.from) : {};
        const best = String(d.bestGuess || "").replace(/[^0-9Q]/gi, "").toUpperCase();
        const top = Object.entries(hist).map(([k, n]) => [String(k).replace(/^#/, "").toUpperCase(), Number(n) || 0]).filter(([k, n]) => k && n > 0 && k !== best).sort((a, b) => b[1] - a[1])[0];
        if (top) { altGuess = top[0]; altWhy = `${top[1]} earlier file${top[1] === 1 ? "" : "s"} from this sender`; }
      } catch (e) { /* history is a hint; never block the finding */ }
      await finding(cfg.mode, `unmatched_${item.id}`, { number: String(d.bestGuess || ""), type: "unmatched_plan",
        extra: { item: item.id, bestGuess: String(d.bestGuess || ""), altGuess, altWhy, canFile: !!item.inboxFileId, filename: item.filename || "", from: item.from || "", category: CATS.includes(d.category) ? d.category : MATCH.guessCategory(item.filename) },
        summary: `Plan not matched: ${item.filename || item.link || "link"} from ${item.from}${d.bestGuess ? ` — best guess ${d.bestGuess}` : ""}${d.reason ? ` (${String(d.reason).slice(0, 120)})` : ""}`,
        links: [...(item.inboxFileId ? [{ label: "File", url: `https://drive.google.com/file/d/${item.inboxFileId}/view` }] : []), ...(item.gmailLink ? [{ label: "Email", url: item.gmailLink }] : [])] });
      return { status: "unmatched", note: String(d.reason || "").slice(0, 200) };
    }
    if (d.action === "match_walk") {
      if (item.type !== "walk_unmatched") throw Object.assign(new Error("match_walk is for walk items"), { code: 422 });
      const number = String(d.number || "").replace(/\D/g, "");
      if (await isCommercial(d.kind === "job" ? "job" : "quote", number)) throw notResi(`${d.kind === "job" ? "job" : "quote"} #${number}`);
      if (d.kind === "job") {
        await finding(cfg.mode, `walk_job_${item.eventId}`, { number, type: "walk_existing_job", summary: `Walk on existing job #${number}: ${item.title} (${item.walkDate}) — matched by the Routine` });
        await resolveFinding(cfg.mode, `walk_unmatched_${item.eventId}`, "matched", "the Routine");
        return { status: "done", note: `existing job #${number}` };
      }
      const q = await sget(`/quotes/${number}?columns=ID,Name,Site`).catch(() => null);
      if (!q || !q.ID) throw Object.assign(new Error(`no Simpro quote ${number}`), { code: 422 });
      await ensureQuoteFolder(ctx, number, { eventId: item.eventId, quoteName: q.Name || "", siteName: (q.Site && q.Site.Name) || "", walkTitle: item.title, walkDate: item.walkDate, source: "walk (Routine)" });
      await db.collection(STATE).doc(`${prefixOf(cfg.mode)}walk_${item.eventId}`).set({ status: "matched", quoteNo: number, matchedBy: "routine" }, { merge: true });
      await resolveFinding(cfg.mode, `walk_unmatched_${item.eventId}`, "matched", "the Routine");
      return { status: "done", note: `quote #${number}` };
    }
    if (d.action !== "file") throw Object.assign(new Error(`unknown action ${d.action}`), { code: 422 });
    const fromSimpro = item.type === "simpro_pdf";
    if (onJob ? !item.driveFileId : fromSimpro ? !item.mirrorFileId : (item.type !== "email_pdf" || !item.inboxFileId)) throw Object.assign(new Error("only a fetched email PDF, a portal PDF or a Simpro PDF can be filed"), { code: 422 });
    let kind = d.kind === "quote" ? "quote" : "job";
    let number = String(d.number || "").replace(/\D/g, "");
    if (!number) throw Object.assign(new Error("number required"), { code: 422 });
    // A Simpro file belongs to the job / quote it sits on in Simpro — never another.
    if (fromSimpro && (kind !== item.kind || number !== String(item.number))) throw Object.assign(new Error(`this file is on ${item.kind} #${item.number} in Simpro; it can only be filed there`), { code: 422 });
    // A file already on a job is copied into that job's MOST UPDATED. Only a person moves it to another.
    const byHand = !!d.by;
    if (onJob && !byHand && (item.type === "placed_pdf" || kind !== item.kind || number !== String(item.number)))
      throw Object.assign(new Error(`this file is on ${item.kind} #${item.number}; if it belongs to another job decide wrong_job, otherwise dismiss`), { code: 422 });
    const cat = String(d.category || "").toLowerCase();
    if (!CATS.includes(cat)) throw Object.assign(new Error(`category must be one of ${CATS.join(", ")}`), { code: 422 });
    const nameFor = () => MAIL.filedName({ number, kind, rev: d.rev, date: d.date || item.date, original: item.filename });
    if (!live) return { status: "decided_dry", note: `would file as ${nameFor()}` };
    let folderId = item.folderId;
    const moving = onJob && (kind !== item.kind || number !== String(item.number));
    if (!fromSimpro) {
      try { const t = await folderFor(ctx, kind, number); folderId = t.folderId; kind = t.kind; number = t.number; }
      catch (e) {
        if (!e.noFolder) throw e;
        // Decided; only the folder is missing. Keep the decision and wait (fileWaiting).
        const lab = `${kind === "quote" ? "Quote #" : "#"}${number}`;
        if (!item.waitingFor && !(onJob && !moving)) await refinding(cfg.mode, onJob ? `wrongjob_${item.id}` : `unmatched_${item.id}`, { number: `${kind === "quote" ? "Q" : "#"}${number}`, type: "folder_waiting",
          extra: { item: item.id, bestGuess: `${kind === "quote" ? "Q" : "#"}${number}`, filename: item.filename || "", from: item.from || "", category: cat },
          summary: `"${item.filename}" goes to ${lab}. It files itself as soon as that ${kind === "quote" ? "quote" : "job"} has a Drive folder`,
          links: item.inboxFileId ? [{ label: "File", url: `https://drive.google.com/file/d/${item.inboxFileId}/view` }] : [] });
        return { status: "unmatched", note: `waiting for ${lab}'s Drive folder`,
          waitingFor: { kind, number, category: cat, rev: d.rev || "", date: d.date || "", reason: String(d.reason || "").slice(0, 200), by: d.by || "", since: (item.waitingFor && item.waitingFor.since) || nowIso() } };
      }
    }
    const name = nameFor();
    const cur = await currentFolder(drive, folderId, true);
    if (!cur) throw Object.assign(new Error("no MOST UPDATED folder"), { code: 500 });
    const listing = await currentListing(drive, folderId);
    const olds = checkReplaces(d, listing);
    const label = `${kind === "quote" ? "Q" : "#"}${number}`;
    if (fromSimpro && item.md5 && listing.files.some(f => f.md5 === item.md5)) {
      await finding(cfg.mode, `filed_${item.id}`, { number: kind === "quote" ? `Q${number}` : number, type: "plans_filed",
        summary: `"${item.filename}" from Simpro is already in ${label} / MOST UPDATED — nothing to do` });
      return { status: "done", note: "already in MOST UPDATED" };
    }
    // Someone filed the same file by hand already: say where, don't add a second copy.
    const dup = fromSimpro ? null : await alreadyIn(drive, folderId, item.md5);
    if (dup) {
      await shelve(ctx, item);
      await finding(cfg.mode, `filed_${item.id}`, { number: kind === "quote" ? `Q${number}` : number, type: "plans_filed", summary: `"${item.filename}" is already in ${label} / ${dup.where} as "${dup.name}". Nothing to add` });
      await resolveFinding(cfg.mode, `unmatched_${item.id}`, "already there", d.by || "plan intake");
      await resolveFinding(cfg.mode, `wrongjob_${item.id}`, "already there", d.by || "plan intake");
      return { status: "done", note: `already in ${label} / ${dup.where}` };
    }
    const kids = (await listChildren(drive, cur)).filter(f => f.mimeType === FOLDER_MIME).map(f => f.name);
    const cf = MAIL.categoryFolder(cat, kids);
    const targetId = cf.name ? (await findOrMakeFolder(drive, cur, cf.name, { create: true })).id : cur;
    let fileId = "";
    if (fromSimpro) {
      // The Simpro mirror keeps its copy (an exact mirror); MOST UPDATED gets its own.
      fileId = (await drive.files.copy({ fileId: item.mirrorFileId, requestBody: { name, parents: [targetId] }, fields: "id", supportsAllDrives: true })).data.id;
    } else if (onJob && !moving) {
      // The upload stays in GC uploads / Design uploads; MOST UPDATED gets its own copy.
      fileId = (await drive.files.copy({ fileId: item.driveFileId, requestBody: { name, parents: [targetId] }, fields: "id", supportsAllDrives: true })).data.id;
    } else if (onJob) {
      const f = (await drive.files.get({ fileId: item.driveFileId, fields: "id,parents,trashed", supportsAllDrives: true })).data;
      if (f.trashed) throw Object.assign(new Error("that file is in the trash"), { code: 409 });
      await drive.files.update({ fileId: item.driveFileId, addParents: targetId, removeParents: (f.parents || []).join(","), requestBody: { name }, fields: "id", supportsAllDrives: true });
      fileId = item.driveFileId;
    } else {
      const f = (await drive.files.get({ fileId: item.inboxFileId, fields: "id,parents", supportsAllDrives: true })).data;
      const inbox = await inboxId(ctx);
      if (!(f.parents || []).includes(inbox)) throw Object.assign(new Error("file is no longer in _Plan Inbox — someone moved it"), { code: 409 });
      await drive.files.update({ fileId: item.inboxFileId, addParents: targetId, removeParents: inbox, requestBody: { name }, fields: "id", supportsAllDrives: true });
      fileId = item.inboxFileId;
      await md5Mark(cfg.mode, item.md5, { fileId, where: `${kind} ${number}`, name });
      await db.collection(STATE).doc(`${prefixOf(cfg.mode)}sender_${item.from}`).set({ type: "sender", numbers: { [`${kind === "quote" ? "Q" : "#"}${number}`]: deps.FieldValue.increment(1) } }, { merge: true });
    }
    const arch = await archiveOld(drive, folderId, listing, olds);
    const archNote = arch.moved.length ? ` · moved the older version to ARCHIVE: ${arch.moved.slice(0, 3).join(", ")}${arch.moved.length > 3 ? ` +${arch.moved.length - 3} more` : ""}` : "";
    const archFail = arch.failed.length ? ` · couldn't move ${arch.failed.join(", ")} to ARCHIVE — move it by hand` : "";
    await finding(cfg.mode, `filed_${item.id}`, { number: kind === "quote" ? `Q${number}` : number, type: "plans_filed",
      summary: `${moving ? "Moved" : "Filed"} "${item.filename}" from ${fromSimpro ? "Simpro" : moving ? `${item.kind === "quote" ? "Quote #" : "#"}${item.number} ${item.jobName || ""}`.trim() : item.from} into ${label} / MOST UPDATED${cf.name ? ` / ${cf.name}` : ""} as "${name}"${archNote}${archFail}${d.reason ? ` — ${String(d.reason).slice(0, 120)}` : ""}`,
      links: [{ label: "Folder", url: folderUrl(targetId) }, ...(arch.archiveId && arch.moved.length ? [{ label: "Archive", url: folderUrl(arch.archiveId) }] : []), ...(item.gmailLink ? [{ label: "Email", url: item.gmailLink }] : [])] });
    await resolveFinding(cfg.mode, `unmatched_${item.id}`, "filed", d.by || "the Routine");
    await resolveFinding(cfg.mode, `wrongjob_${item.id}`, "moved", d.by || "the Routine");
    return { status: "done", note: name, archived: arch.moved };
  }

  // The /decide route's body as ONE function with two callers (Duet write
  // access D9 ship 10, 2026-11-03): the Routine's POST /decide below and
  // duetApi's planIntake.decide (decideById). `item` is the live queue doc
  // (already read); the decision runs through decide() and the queue doc gets
  // the same {status, decision, decidedAt} update either way. Never a copy.
  async function runDecide(cfg, iref, item, body, budgetMs) {
    const { drive, auth } = driveFullClient();
    const started = Date.now();
    const ctx = { cfg, drive, auth, deadline: () => budgetMs - (Date.now() - started) };
    const out = await decide(ctx, item, body || {});
    // Leads it was decided against are spent: only a new one brings it back (recheckStuck).
    let tried = {};
    if (out.status === "unmatched" && item.type === "email_pdf") {
      const cand = (await db.collection(STATE).doc("candidates").get()).data() || {};
      tried = { leadsTried: [...new Set([...(item.leadsTried || []), ...MATCH.leadsFor(item, cand).filter(l => l.how !== "guess").map(l => l.key)])] };
    }
    await iref.update({ status: out.status, decision: { ...(body || {}), note: out.note, at: nowIso() }, waitingFor: out.waitingFor || null, ...tried, decidedAt: nowIso() });
    return out;
  }
  // duetApi's door into the queue: the same mode-prefix rule, the same reads,
  // the same open-only check and the same update as POST /decide — the only
  // differences are a 100 s budget (duetApi's own limit is 120 s) and that the
  // caller is Koy through Duet instead of the Routine. Throws {code: 404 | 409
  // | 422 | 500} exactly like the route answers them.
  async function decideById(itemId, body) {
    const cfg = await loadConfig();
    const p = prefixOf(cfg.mode);
    const id = String(itemId || "");
    if (!id || !id.startsWith(p) || (!p && /^(dry|test)_/.test(id))) throw Object.assign(new Error("no such item"), { code: 404 });
    const iref = db.collection(QUEUE).doc(id);
    const item = { id, ...((await iref.get()).data() || {}) };
    if (!item.type) throw Object.assign(new Error("no such item"), { code: 404 });
    if (item.status !== "open") throw Object.assign(new Error(`item is ${item.status}`), { code: 409 });
    const out = await runDecide(cfg, iref, item, body, 100 * 1000);
    return { ok: true, mode: cfg.mode, item: id, type: item.type, filename: item.filename || "", from: item.from || "", ...out };
  }

  const planRoutineApi = functions
    // invoker "public": this deploy created planRoutineApi private (Google's own 403
    // page, 2026-10-04) while the older https functions are public. Google's door
    // stays open so the Routine can reach it; the bearer-token check is the gate.
    .runWith({ timeoutSeconds: 300, memory: "1GB", secrets: [ROUTINE_SECRET], invoker: "public" })
    .https.onRequest(async (req, res) => {
      if (!tokenOk(req)) { res.status(401).json({ error: "unauthorized" }); return; }
      try {
        const cfg = await loadConfig();
        const p = prefixOf(cfg.mode);
        const route = String(req.path || "/").replace(/\/+$/, "") || "/";
        if (req.method === "GET" && route === "/work") {
          const snap = await db.collection(QUEUE).where("status", "==", "open").get();
          const items = snap.docs.filter(d => p ? d.id.startsWith(p) : !/^(dry|test)_/.test(d.id))
            .map(d => ({ id: d.id, ...d.data() })).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt))).slice(0, 40);
          const cand = (await db.collection(STATE).doc("candidates").get()).data() || {};
          // Simpro PDFs come with what their folder's MOST UPDATED holds now.
          const { drive } = driveFullClient();
          // Where the names, numbers and addresses point: the first places to look, not the answer.
          for (const it of items.filter(x => x.type === "email_pdf")) {
            const leads = MATCH.leadsFor(it, cand, { threadTo: await threadNumbers(it, p).catch(() => []) });
            it.leads = leads.map(l => ({ key: l.key, name: l.name, why: l.why, hasFolder: l.hasFolder, ...(l.side ? { side: l.side } : {}) }));
          }
          for (const it of items.filter(x => x.type === "simpro_pdf" || x.type === "portal_pdf")) {
            try { it.current = (await currentListing(drive, it.type === "portal_pdf" ? await folderFor_ro(cfg, it.kind, it.number) : it.folderId)).files.map(f => ({ id: f.id, name: f.name, folder: f.folder, modified: f.modified })); }
            catch (e) { it.current = []; it.currentError = String(e.message).slice(0, 120); }
          }
          res.json({ mode: cfg.mode, today: today(), categories: CATS, items, candidates: { at: cand.at, converted: cand.converted || {}, jobs: (cand.jobs || []).map(({ folderId, ...j }) => j), appQuotes: cand.appQuotes || [], quotes: cand.quotes || [] } });
          return;
        }
        // What a job's / quote's MOST UPDATED holds (for an emailed plan's archive check),
        // and one of those files. Only files inside that MOST UPDATED can be read.
        if (req.method === "GET" && (route === "/current" || route === "/currentfile")) {
          const kind = String((req.query && req.query.kind) || "") === "quote" ? "quote" : "job";
          const number = String((req.query && req.query.number) || "").replace(/\D/g, "");
          const { drive } = driveFullClient();
          const folderId = await folderFor_ro(cfg, kind, number);
          const listing = folderId ? await currentListing(drive, folderId) : { curId: "", files: [] };
          if (route === "/current") { res.json({ kind, number, hasFolder: !!folderId, files: listing.files.map(f => ({ id: f.id, name: f.name, folder: f.folder, modified: f.modified })) }); return; }
          const want = String((req.query && req.query.file) || "");
          if (!listing.files.some(f => f.id === want)) { res.status(404).json({ error: "not a file in that MOST UPDATED" }); return; }
          const r = await drive.files.get({ fileId: want, alt: "media", supportsAllDrives: true }, { responseType: "arraybuffer" });
          res.set("Content-Type", "application/pdf").send(Buffer.from(r.data));
          return;
        }
        if (req.method === "GET" && route === "/review") {
          res.json(await reviewReport(cfg, parseInt(req.query && req.query.days, 10) || 30));
          return;
        }
        const itemId = String((req.query && req.query.item) || (req.body && req.body.item) || "");
        if (!itemId || !itemId.startsWith(p) || (!p && /^(dry|test)_/.test(itemId))) { res.status(404).json({ error: "no such item" }); return; }
        const iref = db.collection(QUEUE).doc(itemId);
        const item = { id: itemId, ...((await iref.get()).data() || {}) };
        if (!item.type) { res.status(404).json({ error: "no such item" }); return; }
        if (req.method === "GET" && route === "/file") {
          const fid = item.type === "simpro_pdf" ? item.mirrorFileId : item.driveFileId || item.inboxFileId;
          if (!fid) { res.status(404).json({ error: "this item has no fetched file", link: item.link || "" }); return; }
          const { drive } = driveFullClient();
          // One answer holds about 10 MB, and plan sets run past that (145 White Pine is 49 MB), so
          // api.mjs asks for pieces. Without start it answers whole, as before.
          if (req.query && req.query.start !== undefined) {
            const total = Number((await drive.files.get({ fileId: fid, fields: "size", supportsAllDrives: true })).data.size) || 0;
            const start = Math.max(0, parseInt(req.query.start, 10) || 0);
            if (!total || start >= total) { res.status(416).json({ error: "past the end of the file", total }); return; }
            const end = Math.min(total, start + FILE_PIECE) - 1;
            const part = await drive.files.get({ fileId: fid, alt: "media", supportsAllDrives: true }, { responseType: "arraybuffer", headers: { Range: `bytes=${start}-${end}` } });
            if (start === 0) await iref.update({ fileFetchedAt: nowIso() }).catch(() => {});
            res.set("Content-Type", "application/octet-stream").set("X-Total-Bytes", String(total)).send(Buffer.from(part.data));
            return;
          }
          const r = await drive.files.get({ fileId: fid, alt: "media", supportsAllDrives: true }, { responseType: "arraybuffer" });
          await iref.update({ fileFetchedAt: nowIso() }).catch(() => {});   // the weekly score counts decisions made without opening the PDF
          res.set("Content-Type", "application/pdf").send(Buffer.from(r.data));
          return;
        }
        if (req.method === "POST" && route === "/decide") {
          if (item.status !== "open") { res.status(409).json({ error: `item is ${item.status}` }); return; }
          const out = await runDecide(cfg, iref, item, req.body || {}, 250 * 1000);
          res.json({ ok: true, ...out });
          return;
        }
        res.status(404).json({ error: "unknown route" });
      } catch (e) {
        log.warn("planRoutineApi failed", { error: e.message });
        res.status(e.code && e.code >= 400 && e.code < 600 ? e.code : 500).json({ error: String(e.message || e).slice(0, 300) });
      }
    });

  // ══ Phase 4 — delivery (PLAN_INTAKE_SPEC.md, Koy 2026-10-04) ═══════════════
  // 5 pm summary email (Resend, to koywilkinson@gmail.com until the domain is
  // verified — config.digestTo overrides), 6:30 am walk push to Koy, and
  // "file it from the card" for plans the Routine wasn't sure about.
  const DIGEST = require("./digest.js");
  const planIntakeDigest = functions.pubsub.schedule("0 17 * * *").timeZone(TZ).onRun(async () => {
    const cfg = await loadConfig();
    if (cfg.mode !== "live" || !sendGcMail) return null;
    const day = today();
    const snap = await db.collection(FINDINGS).where("day", "==", day).get();
    const rows = snap.docs.filter(d => !/^(dry|test)_/.test(d.id)).map(d => d.data());
    const mail = DIGEST.digestEmail({ day, findings: rows });
    const cfgRef = db.collection(STATE).doc("config");
    if (!mail.total) { await cfgRef.set({ lastDigest: { at: nowIso(), day, sent: false, reason: "nothing today" } }, { merge: true }); return null; }
    const to = String(cfg.digestTo || "koy@homesteadelectric.net");   // Koy 2026-12-11: everything to his work email
    const sent = await sendGcMail({ to, subject: mail.subject, html: mail.html });
    await cfgRef.set({ lastDigest: { at: nowIso(), day, sent: !!sent, to, total: mail.total, needs: mail.needs } }, { merge: true });
    if (!sent && sendToName) await sendToName("Koy", { title: "Plan intake summary didn't send", body: `${mail.subject} — open Today → Plans`, view: "today" }).catch(() => {});
    return null;
  });

  const planIntakeWalkPush = functions.pubsub.schedule("30 6 * * *").timeZone(TZ).onRun(async () => {
    const cfg = await loadConfig();
    if (cfg.mode !== "live" || !sendToName) return null;
    const day = today();
    const snap = await db.collection(STATE).where("walkDate", "==", day).get();
    const walks = snap.docs.filter(d => d.id.startsWith("walk_")).map(d => d.data()).filter(w => w.type === "walk");
    const quotes = {};
    for (const w of walks) {
      if (!w.quoteNo || quotes[w.quoteNo]) continue;
      const q = (await db.collection(STATE).doc(`quote_${w.quoteNo}`).get()).data() || {};
      quotes[w.quoteNo] = { hasFolder: !!q.folderId, folderName: q.renamedTo || q.folderName || "", filedCount: Object.values(q.ledger || {}).filter(x => x && x.status === "copied").length };
    }
    const push = DIGEST.walkPush(walks, quotes);
    if (push) await sendToName("Koy", { ...push, view: "today" });
    return null;
  });

  const planFileByHand = functions
    .runWith({ timeoutSeconds: 120 })
    .https.onCall(async (data) => {
      const user = await requireAdmin(data);              // app key + name + PIN, admin/manager tier
      const isHead = Array.isArray(user.caps) && user.caps.includes("resi.head");
      if (!isHead && gcAccessOf(user) !== "admin") throw new functions.https.HttpsError("permission-denied", "Only the Head of Residential can file plans from the card.");
      const cfg = await loadConfig();
      if (cfg.mode !== "live") throw new functions.https.HttpsError("failed-precondition", `plan intake is in ${cfg.mode} mode`);
      const itemId = String((data && data.item) || "");
      if (!itemId || /^(dry|test)_/.test(itemId)) throw new functions.https.HttpsError("not-found", "No such plan.");
      const iref = db.collection(QUEUE).doc(itemId);
      const item = { id: itemId, ...((await iref.get()).data() || {}) };
      if (!["email_pdf", "portal_pdf", "placed_pdf"].includes(item.type)) throw new functions.https.HttpsError("not-found", "No such plan.");
      if (!["open", "unmatched"].includes(item.status)) throw new functions.https.HttpsError("failed-precondition", `This plan is already ${item.status}.`);
      const { drive, auth } = driveFullClient();
      const started = Date.now();
      const ctx = { cfg, drive, auth, deadline: () => 100 * 1000 - (Date.now() - started) };
      let out;
      try {
        out = await decide(ctx, item, { action: "file", kind: data.kind === "quote" ? "quote" : "job", number: data.number, category: data.category, rev: data.rev, date: data.date, reason: `filed by ${user.name} by hand`, by: user.name });
      } catch (e) {
        throw new functions.https.HttpsError(e.code === 409 ? "failed-precondition" : e.code === 422 ? "invalid-argument" : "internal", String(e.message || e));
      }
      await iref.update({ status: out.status, decision: { action: "file", kind: data.kind === "quote" ? "quote" : "job", number: String(data.number || ""), category: String(data.category || ""), by: user.name, note: out.note, at: nowIso() }, waitingFor: out.waitingFor || null, decidedAt: nowIso() });
      if (out.waitingFor) return { ok: true, name: out.note, waiting: true };
      await db.collection(FINDINGS).doc(`${item.type === "email_pdf" ? "unmatched" : "wrongjob"}_${itemId}`).set({ seen: true, seenAt: nowIso(), seenBy: user.name }, { merge: true }).catch(() => {});
      await reopenSiblings(cfg.mode, item, `${data.kind === "quote" ? "Q" : "#"}${String(data.number || "").replace(/\D/g, "")}`, user.name);
      return { ok: true, name: out.note };
    });

  // v542: "Not ours" from the dashboard — the same gate as planFileByHand (app key +
  // name + PIN, Head of Residential or admin). Moves the PDF to _Plan Inbox/Dismissed
  // (never deletes) and resolves the finding.
  const planDismissByHand = functions
    .runWith({ timeoutSeconds: 120 })
    .https.onCall(async (data) => {
      const user = await requireAdmin(data);
      const isHead = Array.isArray(user.caps) && user.caps.includes("resi.head");
      if (!isHead && gcAccessOf(user) !== "admin") throw new functions.https.HttpsError("permission-denied", "Only the Head of Residential can dismiss plans.");
      const cfg = await loadConfig();
      if (cfg.mode !== "live") throw new functions.https.HttpsError("failed-precondition", `plan intake is in ${cfg.mode} mode`);
      const itemId = String((data && data.item) || "");
      if (!itemId || /^(dry|test)_/.test(itemId)) throw new functions.https.HttpsError("not-found", "No such plan.");
      const iref = db.collection(QUEUE).doc(itemId);
      const item = { id: itemId, ...((await iref.get()).data() || {}) };
      if (!["email_pdf", "portal_pdf", "placed_pdf"].includes(item.type)) throw new functions.https.HttpsError("not-found", "No such plan.");
      if (!["open", "unmatched"].includes(item.status)) throw new functions.https.HttpsError("failed-precondition", `This plan is already ${item.status}.`);
      const { drive, auth } = driveFullClient();
      const started = Date.now();
      const ctx = { cfg, drive, auth, deadline: () => 100 * 1000 - (Date.now() - started) };
      const reason = String((data && data.reason) || `dismissed by ${user.name}`).slice(0, 200);
      const out = await decide(ctx, item, { action: "dismiss", reason, by: user.name });
      await iref.update({ status: out.status, decision: { action: "dismiss", by: user.name, note: out.note, at: nowIso() }, waitingFor: null, decidedAt: nowIso() });
      return { ok: true };
    });

  // ── The run ─────────────────────────────────────────────────────────────
  async function runOnce() {
    const started = Date.now();
    const cfg = await loadConfig();
    const cfgRef = db.collection(STATE).doc("config");
    // One run at a time (a slow Simpro day must not let two runs double-copy).
    const gotLock = await db.runTransaction(async (tx) => {
      const s = await tx.get(cfgRef);
      const lock = s.exists ? s.data().runLockAt : "";
      if (lock && Date.now() - Date.parse(lock) < LOCK_MS) return false;
      tx.set(cfgRef, { runLockAt: nowIso() }, { merge: true });
      return true;
    });
    if (!gotLock) { log.info("planIntake: previous run still going — skipped"); return { skipped: true }; }
    const counts = { events: 0, matched: 0, existingJob: 0, pending: 0, queued: 0, converted: 0, filed: 0, errors: [] };
    try {
      if (cfg.mode === "test" && !cfg.testParentId) throw new Error("test mode needs planIntakeState/config.testParentId");
      const { drive, auth } = driveFullClient();
      const ctx = { cfg, drive, auth, deadline: () => RUN_BUDGET_MS - (Date.now() - started) };
      await processWalks(ctx, counts).catch(e => { if (e.simproUnreachable) noteSimproDown(counts, e); else counts.errors.push(`calendar: ${e.message}`.slice(0, 200)); });
      await processMail(ctx, counts).catch(e => { if (e.simproUnreachable) noteSimproDown(counts, e); else counts.errors.push(`mail: ${e.message}`.slice(0, 200)); });
      await processChat(ctx, counts).catch(e => { if (e.simproUnreachable) noteSimproDown(counts, e); else counts.errors.push(`chat: ${e.message}`.slice(0, 200)); });
      await processDrops(ctx, counts).catch(e => { if (e.simproUnreachable) noteSimproDown(counts, e); else counts.errors.push(`drops: ${e.message}`.slice(0, 200)); });
      await processPortal(ctx, counts).catch(e => counts.errors.push(`portal uploads: ${e.message}`.slice(0, 200)));
      const p = prefixOf(cfg.mode);
      const snap = await db.collection(STATE).where("type", "==", "quote").get();
      const tracked = snap.docs.filter(d => d.id.startsWith(`${p}quote_`))
        .map(d => ({ ref: d.ref, st: d.data() })).filter(t => t.st.tracking !== false);
      await adoptHqFolders(ctx, tracked, counts).catch(e => { if (e.simproUnreachable) noteSimproDown(counts, e); else counts.errors.push(`hq folders: ${e.message}`.slice(0, 200)); });
      await processConversions(ctx, tracked, counts);
      const fresh = (await db.collection(STATE).where("type", "==", "quote").get()).docs
        .filter(d => d.id.startsWith(`${p}quote_`)).map(d => ({ ref: d.ref, st: d.data() }));
      await processFiles(ctx, fresh.filter(t => t.st.tracking !== false), counts);
      await refreshCandidates(ctx, counts).catch(e => { if (e.simproUnreachable) noteSimproDown(counts, e); else counts.errors.push(`candidates: ${e.message}`.slice(0, 200)); });
      await fileWaiting(ctx, counts).catch(e => { if (e.simproUnreachable) noteSimproDown(counts, e); else counts.errors.push(`waiting plans: ${e.message}`.slice(0, 200)); });
      await processPlaced(ctx, counts).catch(e => counts.errors.push(`wrong job check: ${e.message}`.slice(0, 200)));
      await processWatch(ctx, counts).catch(e => { if (e.simproUnreachable) noteSimproDown(counts, e); else counts.errors.push(`simpro watch: ${e.message}`.slice(0, 200)); });
    } catch (e) {
      counts.errors.push(String(e.message || e).slice(0, 200));
    } finally {
      const summary = { at: nowIso(), mode: cfg.mode, ms: Date.now() - started, ...counts, errors: counts.errors.slice(0, 10) };
      await cfgRef.set({ runLockAt: "", lastRun: summary, ...(counts.errors.length ? { lastErrorAt: nowIso() } : { lastOkAt: nowIso() }) }, { merge: true });
      const calErr = counts.errors.find(e => e.startsWith("calendar:"));
      if (calErr && sendToName) {
        const s = (await cfgRef.get()).data() || {};
        if (s.lastCalendarAlertDay !== today()) {
          await cfgRef.set({ lastCalendarAlertDay: today() }, { merge: true });
          const dead = /invalid_grant|missing|expired|revoked/i.test(calErr);
          await sendToName("Koy", {
            title: "Plan intake can't read your calendar",
            body: dead ? "The calendar sign-in stopped working. Re-run the plan intake sign-in (scripts/plan-intake-google-auth.js)." : calErr.slice(0, 140),
          }).catch(e => log.warn("planIntake: calendar alert push failed", { error: e.message }));
        }
      }
      // A Simpro outage that only one run saw is not worth a "needs you": the
      // next run (30 min) checks everything again. Flag it when two runs in a row hit it.
      const onlySimproDown = counts.simproDown && counts.errors.every(e => e.startsWith("Simpro: "));
      const flagIt = counts.errors.length && !(onlySimproDown && !(cfg.lastRun && cfg.lastRun.simproDown));
      if (flagIt) {
        await finding(cfg.mode, `watcher_error_${today()}`, { number: "", type: "watcher_error",
          summary: `Plan intake hit ${counts.errors.length} error${counts.errors.length === 1 ? "" : "s"}: ${counts.errors[0]}` });
      }
      log.info("planIntake run", summary);
    }
    return counts;
  }

  const planIntakeWatcher = functions
    .runWith({ timeoutSeconds: 540, memory: "2GB", secrets: [OAUTH_SECRET] })
    .pubsub.schedule("*/30 * * * *")
    .timeZone(TZ)
    .onRun(async () => { await runOnce(); return null; });

  // Called by the app right before "Create Drive folder" (and the commercial
  // import chain). If this job — or the app quote record — came from a quote the
  // watcher already made a folder for, link THAT folder instead of creating a
  // duplicate. Returns { linked:false } in every other case, and the app carries
  // on exactly as before. Live mode only.
  const linkQuoteFolder = functions
    .runWith({ timeoutSeconds: 120 })
    .https.onCall(async (data) => {
      requireAppKey(data);
      const jobId = String((data && data.jobId) || "").trim();
      if (!jobId) throw new functions.https.HttpsError("invalid-argument", "Missing jobId");
      const cfg = await loadConfig();
      if (cfg.mode !== "live") return { linked: false, mode: cfg.mode };
      const jobRef = db.collection("jobs").doc(jobId);
      const snap = await jobRef.get();
      if (!snap.exists) throw new functions.https.HttpsError("not-found", "Job not found");
      const job = snap.data().data || {};
      if (String(job.driveFolderId || "").trim()) return { linked: false, alreadyLinked: true };
      const isQuote = job.type === "quote";
      let quoteNo = isQuote ? String(job.simproQuoteNo || "").trim() : "";
      let sjob = null;
      if (!isQuote && /^\d+$/.test(String(job.simproNo || "").trim())) {
        try {
          sjob = await sget(`/jobs/${encodeURIComponent(String(job.simproNo).trim())}?columns=ID,Name,Site,ConvertedFrom`);
          if (sjob.ConvertedFrom && sjob.ConvertedFrom.Type === "Quote") quoteNo = String(sjob.ConvertedFrom.ID);
        } catch (e) { log.warn("linkQuoteFolder: Simpro lookup failed", { jobId, error: e.message }); }
      }
      if (!quoteNo) return { linked: false };
      const ref = db.collection(STATE).doc(`quote_${quoteNo}`);
      let st = (await ref.get()).data();
      const { drive } = driveFullClient();
      let fresh = false;
      if (!st || !st.folderId) {
        // Not tracked yet: HQ's own folder in _Quotes (found, never made).
        const hit = await hqQuoteFolder(drive, cfg, quoteNo, null);
        if (!hit) return { linked: false, hqWaiting: true, quoteNo };
        const base = { folderId: hit.id, folderName: String(hit.name).trim(), inQuotesFolder: true, hqFoundAt: nowIso(), updatedAt: nowIso() };
        if (st) await ref.update(base);
        else await ref.set({ type: "quote", mode: "live", quoteNo: String(quoteNo), quoteName: "", siteName: "", adoptedFromJobId: "", source: "hq",
          hqOnly: true, walkEventIds: [], tracking: false, jobNo: "", ledger: {}, createdAt: nowIso(), ...base });
        st = { ...(st || {}), ...base };
        fresh = true;
      }
      let folderName = st.renamedTo || st.folderName;
      if (!isQuote && (!st.renamedTo || fresh)) {
        const newName = jobFolderName({ name: job.name, simproNo: String(job.simproNo).trim() }) || `#${job.simproNo}`;
        const r = await promoteFolder(drive, st.folderId, newName, JOBS_PARENT_FOLDER_ID);
        folderName = r.name;
        await ref.update({ jobNo: String(job.simproNo).trim(), renamedTo: r.name, renamedAt: nowIso(), inQuotesFolder: false, updatedAt: nowIso() });
      }
      const stamp = await stampFolder(jobRef, st.folderId);
      if (!stamp.ok) return { linked: false, why: stamp.why };
      await ref.update({ linkedCcJobId: jobId, updatedAt: nowIso() });
      await finding("live", `linked_${jobId}`, { number: isQuote ? `Q${quoteNo}` : String(job.simproNo), type: "folder_linked",
        summary: `Linked ${job.name || jobId} to the existing folder "${folderName}" (from Quote #${quoteNo}) instead of making a new one`,
        links: [{ label: "Folder", url: folderUrl(st.folderId) }] });
      return { linked: true, folderId: st.folderId, folderName };
    });

  return { quoteFolderFor, _hqQuoteFolder: hqQuoteFolder, planIntakeWatcher, linkQuoteFolder, planRoutineApi, planIntakeDigest, planIntakeWalkPush, planFileByHand, planDismissByHand, decideById, _runOnce: runOnce, _folderIdOf: folderIdOf, _decide: decide, _runDecide: runDecide, _reopenUnmatched: reopenUnmatched, _reopenSiblings: reopenSiblings };
};
