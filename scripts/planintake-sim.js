// Plan-intake watcher simulation — run: node scripts/planintake-sim.js (in the prebuild chain)
// Drives functions/planIntake/watcher.js end-to-end against in-memory fakes of
// Calendar, Simpro, Drive and Firestore, using the real Tolbert shapes
// (walk 2026-07-08 → Quote #2299 → Job #1407). No network, no credentials.
// Proves: dry writes nothing outside planIntakeState/agentQueue/agentFindings;
// live creates _Quotes/Quote #2299, renames + moves it to "#1407 - Tolbert
// Residence" with the SAME id, links the app job only when it had no folder,
// files attachments once (name + md5 dedupe), never deletes, and is idempotent.
"use strict";
const assert = require("assert");
const crypto = require("crypto");
const makePlanIntake = require("../functions/planIntake/watcher.js");
const { planDocPull } = require("../functions/docPull.js");

const PARENT = "PARENT";
const eq = (a, b, m) => assert.strictEqual(JSON.stringify(a), JSON.stringify(b), m);

function world({ ccJobs = {}, appQuoteFolder = null, seedFiles = [], mail = [], groups = {}, unconverted = false, chat = { spaces: [], messages: {}, media: {} }, chatSignIn = null, watch = null, hq = ["2299", "2978"], sp = null } = {}) {
  // ── Firestore ──
  const store = new Map();               // "coll/id" → object
  const writes = [];
  const get = (k) => store.has(k) ? JSON.parse(JSON.stringify(store.get(k))) : undefined;
  const setPath = (o, path, v) => { const ks = path.split("."); let c = o; for (const k of ks.slice(0, -1)) c = c[k] = c[k] || {}; c[ks[ks.length - 1]] = v; };
  const docRef = (coll, id) => ({
    id, path: `${coll}/${id}`,
    async get() { const d = get(`${coll}/${id}`); return { exists: !!d, id, data: () => d, ref: docRef(coll, id) }; },
    async set(v, opt) { writes.push({ op: "set", path: `${coll}/${id}`, v }); store.set(`${coll}/${id}`, opt && opt.merge ? { ...(get(`${coll}/${id}`) || {}), ...JSON.parse(JSON.stringify(v)) } : JSON.parse(JSON.stringify(v))); },
    async create(v) { if (store.has(`${coll}/${id}`)) { const e = new Error("exists"); e.code = 6; throw e; } writes.push({ op: "create", path: `${coll}/${id}`, v }); store.set(`${coll}/${id}`, JSON.parse(JSON.stringify(v))); },
    async update(v) {
      const cur = get(`${coll}/${id}`); if (!cur) throw new Error(`no doc ${coll}/${id}`);
      writes.push({ op: "update", path: `${coll}/${id}`, v });
      for (const [k, val] of Object.entries(v)) {
        if (val && val.__arrayUnion) { const arr = k.split(".").reduce((o, x) => o && o[x], cur) || []; setPath(cur, k, [...new Set([...arr, val.v])]); }
        else setPath(cur, k, JSON.parse(JSON.stringify(val)));
      }
      store.set(`${coll}/${id}`, cur);
    },
  });
  const query = (coll, filters) => ({
    where(f, op, v) { return query(coll, [...filters, [f, op, v]]); },
    limit() { return this; },
    async get() {
      const docs = [...store.keys()].filter(k => k.startsWith(`${coll}/`)).map(k => k.slice(coll.length + 1))
        .filter(id => filters.every(([f, op, v]) => { const val = f.split(".").reduce((o, x) => o && o[x], get(`${coll}/${id}`)); return op === "in" ? v.includes(val) : op === ">=" ? val !== undefined && val >= v : val === v; }))
        .map(id => ({ id, ref: docRef(coll, id), data: () => get(`${coll}/${id}`) }));
      return { docs };
    },
  });
  const db = {
    collection: (coll) => ({ doc: (id) => docRef(coll, id), where: (f, op, v) => query(coll, [[f, op, v]]), get: () => query(coll, []).get() }),
    async runTransaction(fn) { return fn({ get: (r) => r.get(), update: (r, v) => r.update(v), set: (r, v, o) => r.set(v, o) }); },
  };
  for (const [id, data] of Object.entries(ccJobs)) store.set(`jobs/${id}`, { data, updated_at: "x" });

  // ── Drive ──
  const files = new Map();               // id → {id,name,mimeType,parents,md5Checksum}
  let nextId = 1; const driveLog = [];
  files.set(PARENT, { id: PARENT, name: "Job Plans", mimeType: "application/vnd.google-apps.folder", parents: [] });
  // HQ makes every quote's folder in _Quotes (Josh 2026-12-14); the app only finds it.
  const HQ_NAMES = { 2299: "Quote #2299 - Tolbert Residence - Wasatch County", 2978: "Quote #2978 - Perkes Residence" };
  if (hq.length) {
    files.set("HQQUOTES0000", { id: "HQQUOTES0000", name: "_Quotes", mimeType: "application/vnd.google-apps.folder", parents: [PARENT] });
    for (const n of hq) files.set(`HQQUOTE${n}00`, { id: `HQQUOTE${n}00`, name: HQ_NAMES[n] || `Quote #${n}`, mimeType: "application/vnd.google-apps.folder", parents: ["HQQUOTES0000"] });
  }
  if (appQuoteFolder) files.set(appQuoteFolder, { id: appQuoteFolder, name: "Tolbert Residence", mimeType: "application/vnd.google-apps.folder", parents: [PARENT] });
  for (const f of seedFiles) files.set(f.id, { mimeType: "application/pdf", ...f });
  const drive = { files: {
    async list({ q }) {
      const since = q.match(/createdTime > '([^']+)'/);       // "every new PDF in the drive", not one folder
      if (since) return { data: { files: [...files.values()].filter(f => /\.pdf$/i.test(f.name) && f.createdTime > since[1]) } };
      const pid = q.match(/'([^']+)' in parents/)[1]; return { data: { files: [...files.values()].filter(f => f.parents.includes(pid)) } }; },
    async create({ requestBody }) { const id = `F${String(nextId++).padStart(12, "0")}`; /* Drive-length ids: the real id check wants 10+ */ files.set(id, { id, name: requestBody.name, mimeType: requestBody.mimeType, parents: requestBody.parents }); driveLog.push(["create", requestBody.name]); return { data: { id } }; },
    async get({ fileId, alt }, opt) { const f = files.get(fileId); if (!f) throw new Error("404");
      const rg = opt && opt.headers && String(opt.headers.Range || "").match(/bytes=(\d+)-(\d+)/);
      if (alt === "media" && rg) return { data: f.content.subarray(Number(rg[1]), Number(rg[2]) + 1) };
      if (alt === "media") return { data: f.content || Buffer.alloc(0) }; const { content, ...meta } = f; return { data: meta }; },
    async update({ fileId, requestBody, addParents, removeParents }) {
      const f = files.get(fileId);
      if (requestBody && requestBody.name) f.name = requestBody.name;
      if (removeParents) f.parents = f.parents.filter(p => !removeParents.split(",").includes(p));
      if (addParents) f.parents.push(addParents);
      driveLog.push(["update", f.name, addParents || ""]); return { data: { ...f } };
    },
    async copy({ fileId, requestBody }) {
      const src = files.get(fileId); if (!src) throw new Error("404");
      const id = `C${String(nextId++).padStart(12, "0")}`;
      files.set(id, { ...src, id, name: requestBody.name, parents: requestBody.parents });
      driveLog.push(["copy", requestBody.name]); return { data: { id } };
    },
    async delete() { throw new Error("DELETE CALLED — never allowed"); },
  } };
  const upload = async (auth, { name, parentId, buffer }) => {
    const id = `U${String(nextId++).padStart(12, "0")}`; files.set(id, { id, name, mimeType: "application/pdf", parents: [parentId], md5Checksum: crypto.createHash("md5").update(buffer).digest("hex"), content: buffer });
    driveLog.push(["upload", name]); return id;
  };

  // ── Simpro (Tolbert) ──
  const pdf = (s) => Buffer.from(`%PDF-${s}`).toString("base64");
  const quoteFiles = [{ ID: 11, Filename: "Tolbert Residence Full Set.pdf", folder: "Plans", b: pdf("full") },
                      { ID: 12, Filename: "TOLBERT ELECTRICAL — Redlines.pdf", folder: "Plans", b: pdf("red") }];
  const jobFiles = [{ ID: 21, Filename: "Tolbert Residence Full Set.pdf", folder: "Plans", b: pdf("full") },     // same file, carried over
                    { ID: 22, Filename: "Tolbert Full Set REV2.pdf", folder: "Plans", b: pdf("full") }];       // renamed copy → md5 dedupe
  let simproCalls = 0;
  const simpro = async (method, path) => {
    simproCalls++;
    assert.strictEqual(method, "GET", "Simpro is read-only");
    const p = path.split("?")[0];
    const ok = (data) => ({ ok: true, status: 200, data });
    // sp: made-up quotes for the matching scenarios { open: [...], byId: { 2609: {...} } }
    if (sp) {
      if (p === "/quotes/" && /IsClosed=false/.test(path)) return ok(sp.open || []);
      const qm = p.match(/^\/quotes\/(\d+)$/);
      if (qm && (sp.byId || {})[qm[1]]) return ok(sp.byId[qm[1]]);
      const sm = p.match(/^\/sites\/(\d+)$/);
      if (sm) return ok({ ID: Number(sm[1]), Address: (sp.sites || {})[sm[1]] || null });
    }
    // Simpro watch (2026-12-07): watched jobs / quotes, list call with columns.
    if (watch) {
      if (p === "/quotes/" && !unconverted) return ok([{ ID: 2299, Name: "Tolbert Residence - Wasatch County", Stage: "Complete", DateIssued: "2025-11-21", IsClosed: true, JobNo: 1407, LinkedJobID: null }, ...(watch.openQuotes || [])]);
      const wm = p.match(/^\/(quotes|jobs)\/(\d+)\/attachments\/(folders|files)\/(\w+)?$/);
      const wl = wm && (wm[1] === "jobs" ? (watch.jobs || {})[wm[2]] : (watch.quotes || {})[wm[2]]);
      if (wl) {
        if (wm[3] === "folders") return ok([{ ID: 1, Name: "Plans" }, { ID: 2, Name: "Take-offs" }]);
        if (!wm[4]) return ok(wl.map(f => ({ ID: f.ID, Filename: f.Filename, Folder: f.folder ? { ID: 1, Name: f.folder } : null, DateAdded: f.added, FileSizeBytes: 1000, MimeType: f.mime || "application/pdf" })));
        const f = wl.find(x => String(x.ID) === wm[4]);
        return ok({ Base64Data: f.b });
      }
    }
    if (p === "/sites/") return ok([{ ID: 6488, Name: "Tolbert Residence", Address: { Address: "1326 S 5360 E" } }]);
    if (unconverted && p === "/quotes/") return ok([{ ID: 2299, Name: "Tolbert Residence - Wasatch County", Stage: "Approved", DateIssued: "2025-11-21", IsClosed: false, JobNo: null, LinkedJobID: null }]);
    if (unconverted && p === "/jobs/") return ok([]);
    if (unconverted && p === "/quotes/2299") return ok({ ID: 2299, Name: "Tolbert Residence - Wasatch County", Stage: "Approved", IsClosed: false, JobNo: null });
    if (p === "/quotes/" ) return ok([{ ID: 2299, Name: "Tolbert Residence - Wasatch County", Stage: "Complete", DateIssued: "2025-11-21", IsClosed: true, JobNo: 1407, LinkedJobID: null },
                                      { ID: 3074, Name: "7/20 Additional Items", Stage: "Approved", DateIssued: "2026-07-21", IsClosed: true, JobNo: 1407, LinkedJobID: null }]);
    if (p === "/jobs/") return ok([{ ID: 1407, Name: "Tolbert Residence - Wasatch County", Stage: "Progress", DateIssued: "2026-07-15", ConvertedFrom: { ID: 2299, Type: "Quote", Date: "2026-07-15T08:04:33-06:00" } }]);
    if (p === "/quotes/2299") return ok({ ID: 2299, Name: "Tolbert Residence - Wasatch County", Stage: "Complete", IsClosed: true, JobNo: 1407 });
    if (p === "/jobs/1407") return ok({ ID: 1407, Name: "Tolbert Residence - Wasatch County", Site: { ID: 6488, Name: "Tolbert Residence" }, ConvertedFrom: { ID: 2299, Type: "Quote", Date: "2026-07-15T08:04:33-06:00" } });
    const cf = p.match(/^\/(quotes|jobs)\/(\d+)\/customFields\/$/);
    if (cf) return ok([{ CustomField: { Name: "Sharepoint URL" }, Value: "" }, { CustomField: { Name: "Business Group" }, Value: groups[`${cf[1].slice(0, -1)}_${cf[2]}`] || "Residential" }]);
    const m = p.match(/^\/(quotes|jobs)\/(\d+)\/attachments\/(folders|files)\/(\d+)?$/);
    if (m) {
      const list = m[1] === "quotes" ? quoteFiles : jobFiles;
      if (m[3] === "folders") return ok([{ ID: 1, Name: "Plans" }, { ID: 2, Name: "Take-offs" }]);
      if (!m[4]) return ok(list.map(f => ({ ID: f.ID, Filename: f.Filename })));
      const f = list.find(x => String(x.ID) === m[4]);
      if (path.includes("display=Base64")) return ok({ Base64Data: f.b });
      return ok({ ID: f.ID, Filename: f.Filename, FileSizeBytes: 1000, MimeType: "application/pdf", Folder: { Name: f.folder } });
    }
    throw new Error(`unexpected Simpro path ${path}`);
  };

  // ── Calendar + google + functions shims ──
  const events = [
    { id: "ev1", summary: "Tolbert Residence - Redline Walkthrough", location: "1326 S 5360 E", status: "confirmed", creator: { email: "josh@homesteadelectric.net" },
      start: { dateTime: "2026-07-08T09:00:00-06:00" }, conferenceUrl: "https://meet.google.com/x", htmlLink: "https://cal/ev1" },
    { id: "ev2", summary: "Weekly Scramble", location: "974 S Main St", recurringEventId: "r", creator: { email: "josh@homesteadelectric.net" }, start: { dateTime: "2026-07-07T09:00:00-06:00" } },
    { id: "ev3", summary: "Lot 91 - Redline Walk", creator: { email: "brady@homesteadelectric.net" }, start: { dateTime: "2026-08-03T09:00:00-06:00" } },
  ];
  process.env.PLAN_INTAKE_GOOGLE_OAUTH = JSON.stringify({ client_id: "c", client_secret: "s", refresh_token: "r", ...(chatSignIn ? { chat: chatSignIn } : {}) });
  const chatCalls = [];
  const google = {
    chat: () => ({
      spaces: {
        list: async () => { chatCalls.push("spaces.list"); return { data: { spaces: chat.spaces } }; },
        messages: { list: async ({ parent, filter }) => {
          chatCalls.push(`messages.list ${parent}`);
          const after = (filter.match(/createTime > "([^"]+)"/) || [])[1] || "";
          return { data: { messages: (chat.messages[parent] || []).filter(m => m.createTime > after) } };
        } },
      },
      media: { download: async ({ resourceName }) => { chatCalls.push(`media ${resourceName}`); if (!chat.media[resourceName]) throw new Error("403 refused"); return { data: chat.media[resourceName] }; } },
    }),
    auth: { GoogleAuth: function () {}, OAuth2: class { constructor(id, sec) { this.id = id; } setCredentials(c) { this.c = c; } } },
    calendar: () => ({ events: { list: async () => ({ data: { items: events } }) } }),
    gmail: () => ({ users: { messages: {
      list: async () => ({ data: { messages: mail.map(m => ({ id: m.id })).reverse() } }),
      get: async ({ id }) => ({ data: mail.find(m => m.id === id) }),
      attachments: { get: async ({ messageId, id }) => ({ data: { data: Buffer.from(mail.find(m => m.id === messageId).bytes[id]).toString("base64").replace(/\+/g, "-").replace(/\//g, "_") } }) },
    } } }),
  };
  const pushes = [], mails = [];
  const HttpsError = class extends Error { constructor(code, msg) { super(msg); this.code = code; } };
  const chain = { runWith: () => chain, pubsub: { schedule: () => ({ timeZone: () => ({ onRun: (fn) => fn }) }) }, https: { onCall: (fn) => fn, onRequest: (fn) => fn, HttpsError }, logger: { info() {}, warn() {}, error() {} } };
  const pi = makePlanIntake({
    functions: chain, db, google, TZ: "America/Denver", FieldValue: { arrayUnion: (v) => ({ __arrayUnion: true, v }), increment: (n) => n },
    simproReqWithRetry: simpro, driveFullClient: () => ({ drive, auth: {} }), driveUploadResumable: upload, planDocPull,
    jobFolderName: (j) => (j.simproNo ? `#${j.simproNo} - ${j.name}` : j.name), JOBS_PARENT_FOLDER_ID: PARENT,
    requireAppKey: (d) => { if (!d || d._appKey !== "k") throw new HttpsError("permission-denied", "key"); },
    sendToName: async (name, n) => { pushes.push({ name, ...n }); },
    sendGcMail: async (m) => { mails.push(m); return true; },
    requireAdmin: async (d) => { const u = { koy: { name: "Koy", caps: ["resi.head"], access: "admin" }, keegan: { name: "Keegan", caps: [], access: "manager" } }[String(d && d.by).toLowerCase()]; if (!u || d.pin !== "1234") throw new HttpsError("permission-denied", "pin"); return u; },
    gcAccessOf: (u) => u.access,
  });
  // simproWatch defaults to "off" (paused 2026-12-08); the scenarios below test copying, so they turn it on.
  const setMode = (mode, extra = {}) => store.set("planIntakeState/config", { simproWatch: "live", ...(get("planIntakeState/config") || {}), mode, ...extra });
  const docs = (coll) => [...store.keys()].filter(k => k.startsWith(`${coll}/`)).map(k => ({ id: k.slice(coll.length + 1), ...get(k) }));
  return { pi, store, get, writes, files, driveLog, setMode, docs, pushes, mails, simproCalls: () => simproCalls, chatCalls };
}
const jobWrites = (w) => w.writes.filter(x => x.path.startsWith("jobs/"));
const outsideAllowed = (w) => w.writes.filter(x => !/^(planIntakeState|agentQueue|agentFindings|jobs)\//.test(x.path));

(async () => {
// 1 ── DRY: findings only, nothing in Drive, no job writes
{
  const w = world({ ccJobs: { j1407: { name: "Tolbert Residence", simproNo: "1407", driveFolderId: "" } } });
  const c = await (w.pi._runOnce());
  eq([c.matched, c.queued, c.converted], [1, 1, 1], "dry: 1 walk matched, Lot 91 queued, conversion seen");
  eq(w.driveLog, [], "dry: no Drive writes at all");
  eq(jobWrites(w), [], "dry: no job writes");
  eq(outsideAllowed(w), [], "dry: writes only to planIntakeState / agentQueue / agentFindings");
  assert(w.docs("agentFindings").every(f => f.mode === "dry" && f.id.startsWith("dry_")), "dry findings are tagged + prefixed");
  assert(w.docs("agentFindings").some(f => /Would use HQ's folder for Quote #2299/.test(f.summary)), "dry says it would use HQ's folder");
  assert(w.docs("agentFindings").some(f => /Would rename Quote #2299 → "#1407 - Tolbert Residence"/.test(f.summary)), "dry says what it would rename");
  assert(w.docs("agentQueue").some(q => q.type === "walk_unmatched" && q.title === "Lot 91 - Redline Walk"), "Lot 91 queued for the Routine");
  assert(!w.docs("planIntakeState").some(d => d.id === "quote_2299"), "dry never writes un-prefixed (live) state");
}

// 2 ── LIVE: folder made in _Quotes, renamed + moved on conversion (same id), app job linked, files once
{
  const w = world({ ccJobs: { j1407: { name: "Tolbert Residence", simproNo: "1407", driveFolderId: "" } } });
  w.setMode("live");
  await (w.pi._runOnce());
  assert(!w.driveLog.some(x => x[0] === "create" && /^(_Quotes|Quote #)/.test(x[1])), "the app never makes _Quotes or a Quote # folder");
  const st = w.get("planIntakeState/quote_2299");
  eq(st.folderId, "HQQUOTE229900", "HQ's folder is the one used (remembered by Drive id)");
  const folder = w.files.get(st.folderId);
  eq(folder.name, "#1407 - Tolbert Residence", "renamed to CC's job format");
  eq(folder.parents, [PARENT], "moved out of _Quotes into the jobs parent (same id)");
  eq(w.get("jobs/j1407").data.driveFolderId, st.folderId, "app job linked to the quote folder");
  eq(jobWrites(w).map(x => Object.keys(x.v).sort()), [["data.driveFolderId", "updated_at"]], "the ONLY job write is driveFolderId (+ ISO updated_at)");
  const uploads = w.driveLog.filter(x => x[0] === "upload").map(x => x[1]);
  eq(uploads.sort(), ["TOLBERT ELECTRICAL — Redlines.pdf", "Tolbert Residence Full Set.pdf"], "quote files copied; job's same-name + same-bytes copies deduped");
  const kids = (id) => [...w.files.values()].filter(f => f.parents.includes(id));
  const kid = (id, name) => kids(id).find(f => f.name === name);
  eq(kids(st.folderId).map(f => f.name).sort(), ["ARCHIVE", "MOST UPDATED", "SIMPRO"], "job folder = SIMPRO / MOST UPDATED / ARCHIVE");
  eq(kids(kid(st.folderId, "MOST UPDATED").id).map(f => f.name).sort(), ["APPLIANCE SPECS", "CABINET PLANS", "DESIGN", "REDLINES", "SPECS"], "MOST UPDATED has the standard categories");
  const simproPlans = kid(kid(st.folderId, "SIMPRO").id, "Plans");
  eq(kids(simproPlans.id).map(f => f.name).sort(), ["TOLBERT ELECTRICAL — Redlines.pdf", "Tolbert Residence Full Set.pdf"], "Simpro's Plans folder mirrored under SIMPRO");
  assert(kid(kid(st.folderId, "SIMPRO").id, "Take-offs"), "empty Simpro folders are mirrored too");
  eq(kids(kid(st.folderId, "MOST UPDATED").id).filter(f => f.mimeType !== "application/vnd.google-apps.folder").length, 0, "the watcher never files into MOST UPDATED");
  assert(Object.values(st.ledger || w.get("planIntakeState/quote_2299").ledger).length === 4, "all 4 Simpro files are in the ledger");
  // second run: nothing new
  const before = { drive: w.driveLog.length, findings: w.docs("agentFindings").length };
  w.store.set("planIntakeState/quote_2299", { ...w.get("planIntakeState/quote_2299"), lastFilesCheckAt: "" });   // force a files re-check
  await (w.pi._runOnce());
  eq(w.driveLog.length, before.drive, "re-run: no Drive changes");
  eq(w.docs("agentFindings").length, before.findings, "re-run: no duplicate findings");
}

// 3 ── LIVE: app job already has its own folder → conflict finding, nothing replaced
{
  const w = world({ ccJobs: { j1407: { name: "Tolbert Residence", simproNo: "1407", driveFolderId: "handmade" } } });
  w.setMode("live");
  await (w.pi._runOnce());
  eq(w.get("jobs/j1407").data.driveFolderId, "handmade", "an existing link (even a short, non-ID value) is never replaced");
  assert(w.docs("agentFindings").some(f => f.type === "folder_conflict"), "conflict is reported");
}

// 4 ── LIVE: job not imported yet → linkQuoteFolder links it at import, instead of a duplicate
{
  const w = world({});
  w.setMode("live");
  await (w.pi._runOnce());
  const st = w.get("planIntakeState/quote_2299");
  w.store.set("jobs/new1", { data: { name: "Tolbert Residence", simproNo: "1407", driveFolderId: "" }, updated_at: "x" });
  const r = await (w.pi.linkQuoteFolder({ jobId: "new1", _appKey: "k" }));
  eq([r.linked, r.folderId], [true, st.folderId], "import links the existing quote folder");
  eq(w.get("jobs/new1").data.driveFolderId, st.folderId, "and stamps it on the job");
  const again = await (w.pi.linkQuoteFolder({ jobId: "new1", _appKey: "k" }));
  eq(again.alreadyLinked, true, "second call is a no-op");
  await assert.rejects(w.pi.linkQuoteFolder({ jobId: "new1" }), /key/, "app key required");
}

// 5 ── DRY/TEST: linkQuoteFolder never links outside live
{
  const w = world({});
  w.store.set("jobs/new1", { data: { name: "Tolbert Residence", simproNo: "1407", driveFolderId: "" }, updated_at: "x" });
  const r = await (w.pi.linkQuoteFolder({ jobId: "new1", _appKey: "k" }));
  eq([r.linked, r.mode], [false, "dry"], "dry: the app's Create Drive folder runs exactly as today");
}

// 6 ── LIVE: an app quote record that already has a folder is adopted, not duplicated
{
  const w = world({ ccJobs: { q1: { type: "quote", name: "Tolbert Residence", simproQuoteNo: "2299", simproNo: "", driveFolderId: "1AppQuoteFolder_abcdefghijkl" } }, appQuoteFolder: "1AppQuoteFolder_abcdefghijkl" });
  w.setMode("live");
  await (w.pi._runOnce());
  eq(w.get("planIntakeState/quote_2299").folderId, "1AppQuoteFolder_abcdefghijkl", "the app quote's own folder is reused");
  assert(!w.driveLog.some(x => x[0] === "create" && /^Quote #2299/.test(x[1])), "no second folder made");
}

// 7 ── calendar sign-in missing: run still tracks quotes, Koy gets ONE push a day, an error finding is logged
{
  const w = world({});
  w.setMode("live");
  await (w.pi._runOnce());                                   // seed quote state with the sign-in present
  const saved = process.env.PLAN_INTAKE_GOOGLE_OAUTH;
  delete process.env.PLAN_INTAKE_GOOGLE_OAUTH;
  try {
    const c = await (w.pi._runOnce());
    assert(c.errors.some(e => /^calendar: calendar sign-in missing/.test(e)), "missing sign-in is a calendar error");
    eq(w.pushes.length, 1, "Koy is pushed once");
    eq(w.pushes[0].name, "Koy", "the push goes to Koy");
    assert(/stopped working/.test(w.pushes[0].body), "the push says what to do");
    await (w.pi._runOnce());
    eq(w.pushes.length, 1, "no second push the same day");
    assert(w.docs("agentFindings").some(f => f.type === "watcher_error"), "error finding logged");
  } finally { process.env.PLAN_INTAKE_GOOGLE_OAUTH = saved; }
}

// 8 ── an app folder people already organised: their "Most Updated Plans" is kept, a plan they filed is not re-copied
{
  const APP = "1AppQuoteFolder_abcdefghijkl";
  const fullMd5 = crypto.createHash("md5").update(Buffer.from("%PDF-full")).digest("hex");
  const w = world({ ccJobs: { q1: { type: "quote", name: "Tolbert Residence", simproQuoteNo: "2299", simproNo: "", driveFolderId: APP } }, appQuoteFolder: APP,
    seedFiles: [{ id: "MUP", name: "Most Updated Plans", mimeType: "application/vnd.google-apps.folder", parents: [APP] },
                { id: "CAB", name: "Cabinet + Appliance Specs", mimeType: "application/vnd.google-apps.folder", parents: ["MUP"] },
                { id: "HAND", name: "Tolbert set (from GC).pdf", parents: ["CAB"], md5Checksum: fullMd5 }] });
  w.setMode("live");
  await (w.pi._runOnce());
  const top = [...w.files.values()].filter(f => f.parents.includes(APP)).map(f => f.name).sort();
  eq(top, ["ARCHIVE", "Most Updated Plans", "SIMPRO"], "existing Most Updated Plans kept, no second MOST UPDATED; SIMPRO + ARCHIVE added");
  eq(w.driveLog.filter(x => x[0] === "upload").map(x => x[1]), ["TOLBERT ELECTRICAL — Redlines.pdf"], "the full set people already filed (same bytes, other name) is not copied again");
  assert(w.driveLog.every(x => x[0] !== "update" || x[1] !== "Tolbert set (from GC).pdf"), "hand-filed files untouched");
}

// 9 ── going live "from here on": walks dated before walksSince are never acted on
{
  const w = world({ ccJobs: { j1407: { name: "Tolbert Residence", simproNo: "1407", driveFolderId: "" } } });
  w.setMode("live", { walksSince: "2026-10-04T06:00:00Z" });
  const c = await (w.pi._runOnce());
  eq([c.matched, c.queued, c.pending, c.existingJob], [0, 0, 0, 0], "no past walk is matched, queued or retried");
  eq(w.driveLog, [], "no Drive writes for past walks");
  eq(jobWrites(w), [], "no job writes for past walks");
  eq(w.docs("agentQueue").length, 0, "nothing queued for past walks");
}

// 10 ── Phase 2: email capture → _Plan Inbox → Routine API decisions
{
  const hdr = (from, subject, extra = []) => [{ name: "From", value: from }, { name: "Subject", value: subject }, ...extra];
  const pdfPart = (name, id) => ({ filename: name, mimeType: "application/pdf", body: { attachmentId: id, size: 10 } });
  const body = (t) => ({ mimeType: "text/plain", body: { data: Buffer.from(t).toString("base64") } });
  const mail = [
    { id: "m1", threadId: "t1", internalDate: String(Date.parse("2026-10-04T15:00:00Z")), bytes: { a: "%PDF-co" },
      payload: { headers: hdr("bids@homesteadelectric.net", "Quote/Change Order Approved - Tuhaye Hollow"), parts: [pdfPart("CO.pdf", "a")] } },
    { id: "m2", threadId: "t2", internalDate: String(Date.parse("2026-10-04T16:00:00Z")), bytes: { a: "%PDF-cabinets-rev2" },
      payload: { headers: hdr("Josh <josh@homesteadelectric.net>", "Fwd: Tolbert cabinets"), parts: [body("Updated cabinets attached"), pdfPart("Tolbert Cabinets Rev 2.pdf", "a")] } },
    { id: "m3", threadId: "t3", internalDate: String(Date.parse("2026-10-04T17:00:00Z")), bytes: { a: "%PDF-cabinets-rev2" },
      payload: { headers: hdr("designer@studio.com", "cabinets again"), parts: [pdfPart("copy.pdf", "a")] } },
    { id: "m4", threadId: "t4", internalDate: String(Date.parse("2026-10-04T18:00:00Z")), bytes: {},
      payload: { headers: hdr("gc@builder.com", "plans link"), parts: [body("Set is here https://app.box.com/s/abc123xyz")] } },
  ];
  const w = world({ ccJobs: { j1407: { name: "Tolbert Residence", simproNo: "1407", driveFolderId: "" } }, mail });
  w.setMode("live", { mailSince: "2026-10-04T00:00:00Z" });
  const c10 = await (w.pi._runOnce());
  if (process.env.SIMDEBUG) console.log("RUN10", JSON.stringify(c10), JSON.stringify(w.get("jobs/j1407")));
  const q = w.docs("agentQueue").filter(x => x.type === "email_pdf");
  eq(q.map(x => x.source).sort(), ["attachment", "box link"], "CO approval skipped, duplicate dropped, attachment + Box link queued");
  const item = q.find(x => x.source === "attachment");
  const inbox = [...w.files.values()].find(f => f.name === "_Plan Inbox");
  assert(inbox && inbox.parents[0] === PARENT, "_Plan Inbox made under the jobs parent");
  eq(w.files.get(item.inboxFileId).parents, [inbox.id], "PDF copied into _Plan Inbox");
  eq(item.from, "josh@homesteadelectric.net", "sender recorded");
  eq(w.get("planIntakeState/mail_m1").status, "skipped", "skip recorded so it is never re-read");
  eq(w.get("planIntakeState/mail_m3").status, "duplicate", "same bytes from another email = duplicate");

  const TOKEN = "f".repeat(64);
  process.env.PLAN_ROUTINE_TOKEN = TOKEN;
  const call = async (method, path, { body: b = {}, query = {}, token = TOKEN } = {}) => {
    const res = { code: 200, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; }, set() { return this; }, send(x) { this.body = x; return this; } };
    await w.pi.planRoutineApi({ method, path, query, body: b, get: (h) => (h.toLowerCase() === "authorization" && token ? `Bearer ${token}` : "") }, res);
    return res;
  };
  eq((await call("GET", "/work", { token: "x".repeat(64) })).code, 401, "wrong key refused");
  const work = await call("GET", "/work");
  assert(work.body.items.some(x => x.id === item.id) && work.body.categories.includes("cabinet"), "/work lists the queue + categories");
  const file = await call("GET", "/file", { query: { item: item.id } });
  eq(Buffer.from(file.body).toString(), "%PDF-cabinets-rev2", "/file returns the queued PDF");
  eq((await call("POST", "/decide", { body: { item: item.id, action: "file", kind: "job", number: "1407", category: "invoice" } })).code, 422, "unknown category refused");
  const ok = await call("POST", "/decide", { body: { item: item.id, action: "file", kind: "job", number: "1407", category: "cabinet", rev: "2", date: "2026-10-04", reason: "title block: Tolbert, 1326 S 5360 E" } });
  if (!ok.body.ok) console.log("DECIDE:", ok.code, JSON.stringify(ok.body));
  eq(ok.body.note, "#1407 – Rev 2 – 2026-10-04 – Tolbert Cabinets Rev 2.pdf", "filed with Koy's name");
  const moved = w.files.get(item.inboxFileId);
  const cab = w.files.get(moved.parents[0]), cur = w.files.get(cab.parents[0]);
  eq([cab.name, cur.name, w.files.get(cur.parents[0]).id], ["CABINET PLANS", "MOST UPDATED", w.get("jobs/j1407").data.driveFolderId], "moved into the job's MOST UPDATED / CABINET PLANS");
  eq((await call("POST", "/decide", { body: { item: item.id, action: "file", kind: "job", number: "1407", category: "cabinet" } })).code, 409, "a decided item can't be decided twice");
  const box = q.find(x => x.source === "box link");
  eq((await call("POST", "/decide", { body: { item: box.id, action: "file", kind: "job", number: "1407", category: "plans" } })).code, 422, "a link-only item can't be filed");
  eq((await call("POST", "/decide", { body: { item: box.id, action: "unmatched", bestGuess: "#1407", reason: "Box link — needs a person" } })).body.status, "unmatched", "link-only → unmatched with a best guess");
  assert(w.docs("agentFindings").some(f => f.type === "plans_filed" && /CABINET PLANS/.test(f.summary)), "filing logged");
  assert(w.docs("agentFindings").some(f => f.type === "unmatched_plan" && /best guess #1407/.test(f.summary)), "unmatched logged with the guess");
  eq((await call("POST", "/decide", { body: { item: "dry_x", action: "dismiss" } })).code, 404, "items from another mode are invisible");
  eq(w.driveLog.filter(x => x[0] === "delete").length, 0, "nothing deleted");

  // 11 ── Phase 4: file an unsure plan from the card, the 5 pm email, the walk push
  const att2 = { id: "m5", threadId: "t5", internalDate: String(Date.parse("2026-10-04T19:00:00Z")), bytes: { a: "%PDF-design-book" },
    payload: { headers: hdr("designer@studio.com", "design book"), parts: [pdfPart("Design Book.pdf", "a")] } };
  mail.push(att2);
  w.store.set("planIntakeState/config", { ...w.get("planIntakeState/config"), runLockAt: "" });
  await (w.pi._runOnce());
  const unsure = w.docs("agentQueue").find(x => x.filename === "Design Book.pdf");
  await call("POST", "/decide", { body: { item: unsure.id, action: "unmatched", bestGuess: "#1407", reason: "designer book, no address" } });
  const fnd = w.get(`agentFindings/unmatched_${unsure.id}`);
  eq([fnd.item, fnd.bestGuess, fnd.canFile], [unsure.id, "#1407", true], "unsure finding carries the item + guess for the card");
  await assert.rejects(w.pi.planFileByHand({ item: unsure.id, number: "1407", category: "design", by: "Keegan", pin: "1234" }), /Head of Residential/, "a manager without the hat can't file");
  await assert.rejects(w.pi.planFileByHand({ item: unsure.id, number: "1407", category: "design", by: "Koy", pin: "0000" }), /pin/, "wrong PIN refused");
  const byHand = await (w.pi.planFileByHand({ item: unsure.id, kind: "job", number: "1407", category: "design", by: "Koy", pin: "1234" }));
  eq(byHand.name, "#1407 – 2026-10-04 – Design Book.pdf", "filed from the card with Koy's name format");
  eq(w.files.get(w.files.get(unsure.inboxFileId).parents[0]).name, "DESIGN", "landed in MOST UPDATED / DESIGN");
  eq(w.get(`agentFindings/unmatched_${unsure.id}`).seen, true, "the unsure row clears once filed");
  await assert.rejects(w.pi.planFileByHand({ item: unsure.id, kind: "job", number: "1407", category: "design", by: "Koy", pin: "1234" }), /already/, "can't file twice");

  const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/Denver" });
  for (const d of w.docs("agentFindings")) w.store.set(`agentFindings/${d.id}`, { ...w.get(`agentFindings/${d.id}`), day: today });
  await w.pi.planIntakeDigest();
  eq(w.mails.length, 1, "5 pm email sent");
  eq(w.mails[0].to, "koy@homesteadelectric.net", "to Koy's work inbox (Koy 2026-12-11)");
  assert(/filed/.test(w.mails[0].subject) && /Plan intake/.test(w.mails[0].html), "subject + body built");

  w.store.set("planIntakeState/walk_evToday", { type: "walk", walkDate: today, title: "Brandt Walk", status: "matched", quoteNo: "2299" });
  const before = w.pushes.length;
  await w.pi.planIntakeWalkPush();
  const wp = w.pushes[before];
  eq([wp.name, wp.title, wp.view], ["Koy", "Walk today: Brandt Walk", "today"], "6:30 push to Koy only, opens Today");
  assert(/Quote #2299 folder ready · 2 plans in SIMPRO/.test(wp.body), "push names the quote and how many plans are filed");
}

// 12 ── residential only (Koy, 2026-10-04): a commercial walk gets nothing; the API refuses commercial; dismiss tidies the inbox
{
  const w = world({ ccJobs: { j1407: { name: "Tolbert Residence", simproNo: "1407", driveFolderId: "" } }, groups: { quote_2299: "Commercial" }, hq: [] });
  w.setMode("live");
  const c = await (w.pi._runOnce());
  eq([c.matched, c.commercial], [0, 1], "commercial walk counted, not matched");
  eq(w.get("planIntakeState/walk_ev1").status, "commercial", "walk marked commercial (terminal)");
  assert(![...w.files.values()].some(f => /Quote #2299|_Quotes/.test(f.name)), "no quote folder for a commercial walk");
  assert(!w.docs("agentFindings").some(f => /2299/.test(f.summary)), "no card row for a commercial walk");
}
{
  const hdr = (from, subject) => [{ name: "From", value: from }, { name: "Subject", value: subject }];
  const mail = [
    { id: "c1", threadId: "tc1", internalDate: String(Date.parse("2026-10-04T16:00:00Z")), bytes: { a: "%PDF-redwood" },
      payload: { headers: hdr("jeromy@homesteadelectric.net", "Redwood Sports DUE 10/2"), parts: [{ filename: "Redwood Electrical.pdf", mimeType: "application/pdf", body: { attachmentId: "a", size: 9 } }] } },
    { id: "c2", threadId: "tc2", internalDate: String(Date.parse("2026-10-04T17:00:00Z")), bytes: { a: "%PDF-hba" },
      payload: { headers: hdr("hbautah2@hbautah2.gmuser.net", "Don't miss this"), parts: [{ filename: "flyer.pdf", mimeType: "application/pdf", body: { attachmentId: "a", size: 9 } }] } },
  ];
  const w = world({ mail, groups: { quote_3308: "Commercial", job_1412: "Commercial" } });
  w.setMode("live", { mailSince: "2026-10-04T00:00:00Z", walksSince: "2099-01-01T00:00:00Z" });
  await (w.pi._runOnce());
  process.env.PLAN_ROUTINE_TOKEN = "f".repeat(64);
  const call = async (body) => { const res = { code: 200, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; }, set() { return this; }, send(x) { this.body = x; return this; } };
    await w.pi.planRoutineApi({ method: "POST", path: "/decide", query: {}, body, get: () => `Bearer ${"f".repeat(64)}` }, res); return res; };
  const q = w.docs("agentQueue");
  const red = q.find(x => x.filename === "Redwood Electrical.pdf"), hba = q.find(x => x.filename === "flyer.pdf");
  const r1 = await call({ item: red.id, action: "file", kind: "quote", number: "3308", category: "plans" });
  eq([r1.code, /residential only/.test(r1.body.error)], [422, true], "filing into a commercial quote is refused");
  const r2 = await call({ item: red.id, action: "match_walk", kind: "quote", number: "3308" });
  eq(r2.code, 422, "match_walk is for walks (and commercial is refused anyway)");
  const r3 = await call({ item: hba.id, action: "dismiss", reason: "marketing" });
  eq(r3.body.status, "dismissed", "dismissed");
  const moved = w.files.get(hba.inboxFileId);
  eq(w.files.get(moved.parents[0]).name, "Dismissed", "dismissed PDF moved to _Plan Inbox/Dismissed (not deleted)");
  eq(w.files.get(w.files.get(moved.parents[0]).parents[0]).name, "_Plan Inbox", "…inside _Plan Inbox");
  const cand = w.get("planIntakeState/candidates");
  assert(cand && cand.resiOnly === true, "candidates rebuilt residential-only");
}

// 13 ── quote folders carry the job name (Koy 2026-10-06: "quote number and then job name")
{
  const w = world({ unconverted: true });
  w.setMode("live");
  await (w.pi._runOnce());
  const st = w.get("planIntakeState/quote_2299");
  eq(w.files.get(st.folderId).name, "Quote #2299 - Tolbert Residence - Wasatch County", "new quote folder = Quote #N - job name");
  eq(st.folderName, "Quote #2299 - Tolbert Residence - Wasatch County", "state records the named folder");
  // a folder made bare before the change (Whitaker #2443) is renamed once, same id, nothing duplicated
  w.files.get(st.folderId).name = "Quote #2299";
  await w.get("planIntakeState/quote_2299") && w.store.set("planIntakeState/quote_2299", { ...st, folderName: "Quote #2299" });
  w.store.set("planIntakeState/config", { ...w.get("planIntakeState/config"), runLockAt: "" });
  await (w.pi._runOnce());
  eq(w.files.get(st.folderId).name, "Quote #2299 - Tolbert Residence - Wasatch County", "bare legacy folder renamed in place");
  eq([...w.files.values()].filter(f => /^Quote #2299/.test(f.name)).length, 1, "still exactly one folder for the quote");
}

// 14 ── texted plans (Koy 2026-11-03): the Mac drops PDF + note into _Plan Inbox/_From Texts
{
  const FOLDER = "application/vnd.google-apps.folder";
  const hourAgo = new Date(Date.now() - 3600e3).toISOString(), justNow = new Date(Date.now() - 600e3).toISOString();
  const note = (o) => Buffer.from(JSON.stringify(o));
  const seed = () => [
    { id: "INBOX0000000", name: "_Plan Inbox", mimeType: FOLDER, parents: [PARENT] },
    { id: "DROP00000000", name: "_From Texts", mimeType: FOLDER, parents: ["INBOX0000000"] },
    { id: "TXT1", name: "ab12cd34 - Tolbert Appliance Specs.pdf", parents: ["DROP00000000"], md5Checksum: "m-new", size: "9", createdTime: hourAgo, content: Buffer.from("%PDF-appl") },
    { id: "TXT1N", name: "ab12cd34 - Tolbert Appliance Specs.pdf.json", mimeType: "application/json", parents: ["DROP00000000"], createdTime: hourAgo,
      content: note({ filename: "Tolbert Appliance Specs.pdf", from: "Jeran Rybal", conversation: "Jeran Rybal", date: "2026-11-02", texts: [{ who: "Jeran Rybal", text: "Tolbert appliance package, final" }] }) },
    { id: "TXT2", name: "ffff0000 - no note yet.pdf", parents: ["DROP00000000"], md5Checksum: "m-wait", size: "9", createdTime: justNow, content: Buffer.from("%PDF-wait") },
    { id: "TXT3", name: "eeee1111 - Already Filed.pdf", parents: ["DROP00000000"], md5Checksum: "m-dup", size: "9", createdTime: hourAgo, content: Buffer.from("%PDF-dup") },
    { id: "TXT3N", name: "eeee1111 - Already Filed.pdf.json", mimeType: "application/json", parents: ["DROP00000000"], createdTime: hourAgo, content: note({ filename: "Already Filed.pdf", from: "Josh" }) },
    { id: "TXT4", name: "dddd2222 - still uploading.pdf", parents: ["DROP00000000"], size: "9", createdTime: hourAgo, content: Buffer.from("%PDF-up") },
    { id: "TXT4N", name: "dddd2222 - still uploading.pdf.json", mimeType: "application/json", parents: ["DROP00000000"], createdTime: hourAgo, content: note({ filename: "still uploading.pdf" }) },
  ];
  // dry never touches the drop folder
  const d = world({ seedFiles: seed() });
  await (d.pi._runOnce());
  eq(d.files.get("TXT1").parents, ["DROP00000000"], "dry: texted PDF left where the Mac put it");
  eq(d.docs("agentQueue").filter(x => x.via === "text").length, 0, "dry: nothing queued from texts");

  const w = world({ ccJobs: { j1407: { name: "Tolbert Residence", simproNo: "1407", driveFolderId: "" } }, seedFiles: seed() });
  w.store.set("planIntakeState/md5_m-dup", { type: "md5", fileId: "SOMEWHERE_ELSE", where: "filed" });
  w.setMode("live");
  const c = await (w.pi._runOnce());
  eq([c.text.queued, c.text.duplicate, c.text.waiting], [1, 1, 2], "one queued, one already filed, two waiting (no note yet / no checksum yet)");
  const it = w.get("agentQueue/text_TXT1");
  eq([it.type, it.via, it.from, it.filename, it.inboxFileId, it.date], ["email_pdf", "text", "Jeran Rybal (text)", "Tolbert Appliance Specs.pdf", "TXT1", "2026-11-02"], "queued like an emailed plan, marked as a text");
  assert(/Tolbert appliance package/.test(it.body), "the texts around it go to the Routine");
  eq([w.files.get("TXT1").parents, w.files.get("TXT1").name], [["INBOX0000000"], "2026-11-02 – Tolbert Appliance Specs.pdf"], "PDF moved up into _Plan Inbox, same id, dated name");
  const done = [...w.files.values()].find(f => f.name === "Done" && f.parents[0] === "DROP00000000");
  eq(["TXT1N", "TXT3", "TXT3N"].map(id => w.files.get(id).parents[0]), [done.id, done.id, done.id], "note + already-filed PDF moved to _From Texts/Done");
  eq(["TXT2", "TXT4"].map(id => w.files.get(id).parents[0]), ["DROP00000000", "DROP00000000"], "waiting PDFs untouched");
  eq(w.get("planIntakeState/md5_m-new").fileId, "TXT1", "checksum recorded so an emailed copy is a duplicate");
  w.store.set("planIntakeState/config", { ...w.get("planIntakeState/config"), runLockAt: "" });
  const again = await (w.pi._runOnce());
  eq([again.text.queued, w.docs("agentQueue").filter(x => x.via === "text").length], [0, 1], "a second run queues nothing new");

  const TOKEN = "e".repeat(64);
  process.env.PLAN_ROUTINE_TOKEN = TOKEN;
  const res = { code: 200, status(x) { this.code = x; return this; }, json(o) { this.body = o; return this; }, set() { return this; }, send(x) { this.body = x; return this; } };
  await w.pi.planRoutineApi({ method: "POST", path: "/decide", query: {}, get: (h) => (h.toLowerCase() === "authorization" ? `Bearer ${TOKEN}` : ""),
    body: { item: "text_TXT1", action: "file", kind: "job", number: "1407", category: "appliance", reason: "texted by Jeran: Tolbert appliance package" } }, res);
  if (!(res.body && res.body.ok)) console.log("DECIDE:", res.code, JSON.stringify(res.body));
  eq(res.body && res.body.ok, true, "the Routine files a texted plan the same way");
  eq(w.files.get(w.files.get("TXT1").parents[0]).name, "APPLIANCE SPECS", "lands in MOST UPDATED / APPLIANCE SPECS, where the appliance pull reads");
  const f = w.docs("agentFindings").find(x => x.type === "plans_filed" && /Tolbert Appliance Specs/.test(x.summary));
  assert(f && f.links.every(l => l.url), "no blank Email link on a texted plan");
  eq(w.driveLog.filter(x => x[0] === "delete").length, 0, "nothing deleted");
}

// 15 ── Google Chat plans (Koy 2026-11-03, "yes, reuse it" = the connector's read-only Chat sign-in)
{
  const KOY = "users/118138567027707443539";
  const chat = {
    spaces: [
      { name: "spaces/AAA", displayName: "Tolbert Residence", spaceType: "SPACE", lastActiveTime: "2026-11-03T18:00:00Z" },
      { name: "spaces/QUIET", displayName: "Old space", spaceType: "SPACE", lastActiveTime: "2026-10-01T00:00:00Z" },
    ],
    messages: { "spaces/AAA": [
      { name: "spaces/AAA/messages/m0", createTime: "2026-11-03T16:50:00Z", sender: { name: "users/9", displayName: "Jeran Rybal" }, text: "Final Tolbert appliance package coming" },
      { name: "spaces/AAA/messages/m1", createTime: "2026-11-03T17:00:00Z", sender: { name: "users/9", displayName: "Jeran Rybal" }, text: "here",
        attachment: [{ contentName: "Tolbert Appliances.pdf", contentType: "application/pdf", attachmentDataRef: { resourceName: "spaces/AAA/attachments/r1" } },
                     { contentName: "site photo.jpg", contentType: "image/jpeg", attachmentDataRef: { resourceName: "spaces/AAA/attachments/img" } }] },
      { name: "spaces/AAA/messages/m2", createTime: "2026-11-03T17:05:00Z", sender: { name: KOY, displayName: "Koy" },
        attachment: [{ contentName: "my own.pdf", contentType: "application/pdf", attachmentDataRef: { resourceName: "spaces/AAA/attachments/mine" } }] },
      { name: "spaces/AAA/messages/m3", createTime: "2026-11-03T17:10:00Z", sender: { name: "users/7" },
        attachment: [{ contentName: "Shared Set.pdf", contentType: "application/pdf", driveDataRef: { driveFileId: "PRIVATE_DRIVE_FILE" } }] },
      { name: "spaces/AAA/messages/old", createTime: "2026-11-01T10:00:00Z", sender: { name: "users/9" },
        attachment: [{ contentName: "before go-live.pdf", contentType: "application/pdf", attachmentDataRef: { resourceName: "spaces/AAA/attachments/old" } }] },
    ] },
    media: { "spaces/AAA/attachments/r1": Buffer.from("%PDF-chat-appliances"), "spaces/AAA/attachments/mine": Buffer.from("%PDF-mine"), "spaces/AAA/attachments/old": Buffer.from("%PDF-old") },
  };
  // switched off (no chatSince): Chat isn't even read
  const off = world({ chat, chatSignIn: { client_id: "cc", client_secret: "cs", refresh_token: "cr", my_user: KOY } });
  off.setMode("live");
  await (off.pi._runOnce());
  eq(off.chatCalls, [], "no chatSince: Chat is never read");
  // switched on without the sign-in: one plain error, nothing else breaks
  const nosign = world({ chat });
  nosign.setMode("live", { chatSince: "2026-11-02T00:00:00Z" });
  const cn = await (nosign.pi._runOnce());
  assert(cn.errors.some(e => /^chat: Chat sign-in missing/.test(e)), "missing sign-in is reported");
  assert(nosign.docs("agentFindings").some(f => f.type === "watcher_error"), "…as a watcher error finding");

  const w = world({ ccJobs: { j1407: { name: "Tolbert Residence", simproNo: "1407", driveFolderId: "" } }, chat,
    chatSignIn: { client_id: "cc", client_secret: "cs", refresh_token: "cr", my_user: KOY } });
  w.setMode("live", { chatSince: "2026-11-02T00:00:00Z" });
  const c = await (w.pi._runOnce());
  eq([c.chatRead.spaces, c.chatRead.pdfs, c.chatRead.links], [1, 1, 1], "one active space read; one PDF dropped, one Drive file queued as a link");
  assert(!w.chatCalls.includes("messages.list spaces/QUIET"), "a space quiet since the cursor isn't read");
  assert(!w.chatCalls.some(x => /attachments\/(mine|img|old)$/.test(x)), "Koy's own PDF, the photo and pre-go-live posts are never downloaded");
  const q = w.docs("agentQueue").filter(x => x.via === "chat");
  const pdf = q.find(x => x.inboxFileId);
  eq([pdf.from, pdf.subject, pdf.filename, pdf.date], ["Jeran Rybal (chat)", "Tolbert Residence", "Tolbert Appliances.pdf", "2026-11-03"], "the Chat PDF is queued like a texted plan");
  assert(/Final Tolbert appliance package/.test(pdf.body), "the messages before it go to the Routine");
  const inbox = [...w.files.values()].find(f => f.name === "_Plan Inbox");
  eq(w.files.get(pdf.inboxFileId).parents, [inbox.id], "moved up into _Plan Inbox in the same run");
  const link = q.find(x => !x.inboxFileId);
  eq([link.from, link.link], ["users/7 (chat)", "https://drive.google.com/file/d/PRIVATE_DRIVE_FILE/view"], "a Drive file it can't open goes to the Routine as a link");
  assert(w.get("planIntakeState/config").chatCursor, "the cursor moves on");
  w.store.set("planIntakeState/config", { ...w.get("planIntakeState/config"), runLockAt: "", chatCursor: "" });
  await (w.pi._runOnce());
  eq(w.docs("agentQueue").filter(x => x.via === "chat").length, 2, "read again from chatSince: nothing queued twice");
  eq(w.driveLog.filter(x => x[0] === "delete").length, 0, "nothing deleted");
}

// 17 ── Simpro watch (Koy 2026-12-06 "Add Simpro to it"; 12-07 "they could go to both as long as if it goes
// to most updated it archives the old version if its the same plan")
{
  const pdf = (x) => Buffer.from(`%PDF-${x}`).toString("base64");
  const recent = new Date(Date.now() - 2 * 86400e3).toISOString().slice(0, 19).replace("T", " ") + "-07";
  const watch = {
    jobs: { 1430: [
      { ID: "a1", Filename: "Brandt Full Set.pdf", folder: "Plans", added: "2026-03-04 13:17:45-07", b: pdf("brandt-rev2") },
      { ID: "a2", Filename: "Brandt Full Set Rev 3.pdf", folder: "Plans", added: recent, b: pdf("brandt-rev3") },
      { ID: "a3", Filename: "Page 12 Rough In_take_off.pdf", folder: "Take-offs", added: recent, b: pdf("takeoff") },
      { ID: "a4", Filename: "Old Lighting.pdf", folder: "Plans", added: "2026-04-01 09:00:00-06", b: pdf("old-lighting") },
    ] },
    quotes: { 2978: [{ ID: "q1", Filename: "Perkes Bid Set.pdf", folder: "Plans", added: "2026-11-01 09:00:00-06", b: pdf("perkes-bid") }] },
    openQuotes: [{ ID: 2978, Name: "Perkes Residence", Site: { ID: 9, Name: "Perkes" }, IsClosed: false, Stage: "Pending", LinkedJobID: null, JobNo: null }],
  };
  const folder = "BRANDT0000001";
  const seed = [
    { id: folder, name: "#1430 - Brandt Residence", mimeType: "application/vnd.google-apps.folder", parents: [PARENT] },
    { id: "BPLANS000001", name: "Plans", mimeType: "application/vnd.google-apps.folder", parents: [folder] },          // the v413 import's root layout
    { id: "BOLD00000001", name: "Brandt Full Set.pdf", parents: ["BPLANS000001"], md5Checksum: "m-brandt-rev2" },
    { id: "BCUR00000001", name: "MOST UPDATED", mimeType: "application/vnd.google-apps.folder", parents: [folder] },
    { id: "BCURREV20001", name: "#1430 – Rev 2 – 2026-03-03 – Brandt Full Set.pdf", parents: ["BCUR00000001"], md5Checksum: "m-brandt-rev2" },
  ];
  const w = world({ ccJobs: { j1430: { name: "Brandt Residence", simproNo: "1430", driveFolderId: folder } }, seedFiles: seed, watch });
  w.setMode("live", { simproWatch: "dry" });              // plan intake live, Simpro watch in preview
  const kids = (id) => [...w.files.values()].filter(f => f.parents.includes(id));
  await (w.pi._runOnce());
  eq(w.driveLog.filter(x => x[0] !== "create" || ![...w.files.values()].some(f => f.name === x[1] && f.parents.includes(folder))).filter(x => x[0] === "upload" && /Brandt|take_off|Lighting/.test(x[1])), [], "preview: nothing copied");
  eq(kids(folder).map(f => f.name).sort(), ["MOST UPDATED", "Plans"], "preview: the job folder is untouched");
  const prev = w.docs("agentFindings").find(f => f.id === "swdry_job_1430");
  assert(prev && /^Preview, not done yet: Simpro watch would copy 3 files/.test(prev.summary) && /1 PDF would be sorted into MOST UPDATED/.test(prev.summary), `preview finding says what it would do (${prev && prev.summary})`);
  assert(!w.docs("agentQueue").some(q => q.type === "simpro_pdf"), "preview: nothing queued");
  assert(!w.docs("planIntakeState").some(d => d.id === "watch_job_1430"), "preview: no live watch state");

  // live
  w.setMode("live", { simproWatch: "live", runLockAt: "" });
  await (w.pi._runOnce());
  eq(kids(folder).map(f => f.name).sort(), ["MOST UPDATED", "Plans", "Take-offs"], "live: files go where the import put Simpro's folders (no SIMPRO/ made)");
  eq(kids("BPLANS000001").map(f => f.name).sort(), ["Brandt Full Set Rev 3.pdf", "Brandt Full Set.pdf", "Old Lighting.pdf"], "live: new plans copied next to the imported ones; the imported file not copied again");
  const q = w.docs("agentQueue").filter(x => x.type === "simpro_pdf");
  eq(q.map(x => x.filename), ["Brandt Full Set Rev 3.pdf"], "live: only the recent plan PDF is queued (not the take-off, not the months-old file on the first look)");
  eq([q[0].kind, q[0].number, q[0].folderId], ["job", "1430", folder], "queued against the job it sits on in Simpro");

  // the Routine
  const TOKEN = "e".repeat(64);
  process.env.PLAN_ROUTINE_TOKEN = TOKEN;
  const call = async (method, path, { body: b = {}, query = {} } = {}) => {
    const res = { code: 200, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; }, set() { return this; }, send(x) { this.body = x; return this; } };
    await w.pi.planRoutineApi({ method, path, query, body: b, get: (h) => (h.toLowerCase() === "authorization" ? `Bearer ${TOKEN}` : "") }, res);
    return res;
  };
  const work = await call("GET", "/work");
  const it = work.body.items.find(x => x.id === q[0].id);
  eq(it.current.map(f => f.name), ["#1430 – Rev 2 – 2026-03-03 – Brandt Full Set.pdf"], "/work shows what MOST UPDATED holds");
  eq(Buffer.from((await call("GET", "/file", { query: { item: it.id } })).body).toString(), "%PDF-brandt-rev3", "/file serves the Simpro copy");
  eq((await call("GET", "/current", { query: { kind: "job", number: "1430" } })).body.files.length, 1, "/current lists a job's MOST UPDATED");
  eq((await call("GET", "/currentfile", { query: { kind: "job", number: "1430", file: "BOLD00000001" } })).code, 404, "/currentfile serves only MOST UPDATED files");
  eq((await call("POST", "/decide", { body: { item: it.id, action: "file", kind: "job", number: "1407", category: "plans" } })).code, 422, "a Simpro file can't be filed to another job");
  eq((await call("POST", "/decide", { body: { item: it.id, action: "file", kind: "job", number: "1430", category: "plans", replaces: ["BOLD00000001"] } })).code, 422, "replaces must be in MOST UPDATED");
  assert(w.files.get("BOLD00000001").parents[0] === "BPLANS000001", "a refused decision moves nothing");
  const ok = await call("POST", "/decide", { body: { item: it.id, action: "file", kind: "job", number: "1430", category: "plans", rev: "3", date: "2026-12-01", replaces: ["BCURREV20001"], reason: "full set rev 3 replaces rev 2" } });
  eq([ok.body.ok, ok.body.note, ok.body.archived], [true, "#1430 – Rev 3 – 2026-12-01 – Brandt Full Set Rev 3.pdf", ["#1430 – Rev 2 – 2026-03-03 – Brandt Full Set.pdf"]], "filed into MOST UPDATED, old version archived");
  eq(kids("BCUR00000001").map(f => f.name), ["#1430 – Rev 3 – 2026-12-01 – Brandt Full Set Rev 3.pdf"], "MOST UPDATED holds only the new version");
  const arch = kids(folder).find(f => f.name === "ARCHIVE");
  eq(kids(arch.id).map(f => f.name), ["#1430 – Rev 2 – 2026-03-03 – Brandt Full Set.pdf"], "the old version is in ARCHIVE (moved, same file)");
  assert(w.files.has("BCURREV20001"), "nothing deleted");
  assert(kids("BPLANS000001").some(f => f.name === "Brandt Full Set Rev 3.pdf"), "the Simpro mirror keeps its copy");
  assert(w.docs("agentFindings").some(f => f.type === "plans_filed" && /moved the older version to ARCHIVE/.test(f.summary)), "the archive is logged");

  // re-run: nothing new
  const before = w.driveLog.length;
  w.store.set("planIntakeState/watch_job_1430", { ...w.get("planIntakeState/watch_job_1430"), lastCheckAt: "" });
  w.store.set("planIntakeState/config", { ...w.get("planIntakeState/config"), runLockAt: "" });
  await (w.pi._runOnce());
  eq(w.driveLog.length, before, "re-run: no Drive changes");

  // quotes: first look is a baseline (no folder); a new file → quote folder + tracking, only the new file queued
  eq(w.get("planIntakeState/watch_quote_2978").baselineIds, { q1: true }, "open quote baselined on the first look");
  assert(!w.get("planIntakeState/quote_2978"), "no quote tracking for a quote with nothing new");
  watch.quotes[2978].push({ ID: "q2", Filename: "Perkes Rev 1.pdf", folder: "Plans", added: recent, b: pdf("perkes-rev1") });
  w.store.set("planIntakeState/watch_quote_2978", { ...w.get("planIntakeState/watch_quote_2978"), lastCheckAt: "" });
  w.store.set("planIntakeState/config", { ...w.get("planIntakeState/config"), runLockAt: "" });
  await (w.pi._runOnce());
  const qs = w.get("planIntakeState/quote_2978");
  assert(qs && qs.folderId && w.files.get(qs.folderId).name === "Quote #2978 - Perkes Residence", "new file → its Quote #2978 folder");
  eq(w.get("planIntakeState/watch_quote_2978").tracking, false, "handed to normal quote tracking");
  w.store.set("planIntakeState/config", { ...w.get("planIntakeState/config"), runLockAt: "" });
  await (w.pi._runOnce());
  const qq = w.docs("agentQueue").filter(x => x.type === "simpro_pdf" && x.kind === "quote");
  eq(qq.map(x => [x.number, x.filename]), [["2978", "Perkes Rev 1.pdf"]], "both quote files copied, only the new one queued");
  eq(w.driveLog.filter(x => x[0] === "delete").length, 0, "nothing deleted");
}

// 18 ── Paused (Koy 2026-12-08 "yes pause it"): simproWatch missing → no Simpro file copied anywhere
{
  const w = world({ ccJobs: { j1407: { name: "Tolbert Residence", simproNo: "1407", driveFolderId: "" } } });
  w.store.set("planIntakeState/config", { mode: "live" });
  await (w.pi._runOnce());
  eq(w.driveLog.filter(x => x[0] === "upload"), [], "paused: no Simpro attachment uploaded");
  assert(!w.docs("planIntakeState").some(d => d.type === "watch"), "paused: no watch list");
  const st = w.get("planIntakeState/quote_2299");
  assert(st && st.folderId, "walks still get their quote folder");
}

// 19 ── HQ makes quote folders (Josh 2026-12-14 "stops making its own quote folders"):
// no HQ folder yet → nothing made, the quote waits; HQ's folder appears → found next run (same id),
// missing subfolders added; a quote record's Create Drive folder links HQ's folder; builder uploads find it.
{
  const w = world({ unconverted: true, hq: [] });
  w.setMode("live");
  await (w.pi._runOnce());
  assert(!w.driveLog.some(x => x[0] === "create" && /^(_Quotes|Quote #)/.test(x[1])), "no _Quotes, no Quote # folder made");
  let st = w.get("planIntakeState/quote_2299");
  eq([st.folderId, st.tracking], ["", true], "the quote waits for HQ's folder, still tracked");
  assert(w.docs("agentFindings").some(f => f.type === "folder_waiting" && /isn't in _Quotes yet/.test(f.summary)), "the wait is logged");
  // HQ's folder shows up (SIMPRO already there, the rest missing)
  w.files.set("HQQUOTES0000", { id: "HQQUOTES0000", name: "_Quotes", mimeType: "application/vnd.google-apps.folder", parents: [PARENT] });
  w.files.set("HQQUOTE229900", { id: "HQQUOTE229900", name: "Quote #2299 - Tolbert Residence - Heber", mimeType: "application/vnd.google-apps.folder", parents: ["HQQUOTES0000"] });
  w.files.set("HQSIMPRO2299", { id: "HQSIMPRO2299", name: "SIMPRO", mimeType: "application/vnd.google-apps.folder", parents: ["HQQUOTE229900"] });
  w.store.set("planIntakeState/config", { ...w.get("planIntakeState/config"), runLockAt: "" });
  await (w.pi._runOnce());
  st = w.get("planIntakeState/quote_2299");
  eq([st.folderId, st.folderName], ["HQQUOTE229900", "Quote #2299 - Tolbert Residence - Heber"], "HQ's folder found and remembered by id");
  const kids = (id) => [...w.files.values()].filter(f => f.parents.includes(id));
  eq(kids("HQQUOTE229900").filter(f => f.mimeType === "application/vnd.google-apps.folder").map(f => f.name).sort(), ["ARCHIVE", "MOST UPDATED", "SIMPRO"], "only the missing subfolders added");
  eq(kids("HQQUOTE229900").filter(f => f.name === "SIMPRO").length, 1, "HQ's SIMPRO kept, not doubled");
  assert(w.docs("agentFindings").find(f => f.id === "folder_wait_2299").resolved, "the wait finding is closed");
  eq(w.files.get("HQQUOTE229900").name, "Quote #2299 - Tolbert Residence - Heber", "HQ's name left alone");
}
{
  // Signed before HQ's folder showed up: found later, renamed + moved up (same id), app job linked
  const w = world({ ccJobs: { j1407: { name: "Tolbert Residence", simproNo: "1407", driveFolderId: "" } }, hq: [] });
  w.setMode("live");
  await (w.pi._runOnce());
  eq([w.get("planIntakeState/quote_2299").folderId, w.get("planIntakeState/quote_2299").jobNo], ["", "1407"], "converted while waiting: no folder made");
  w.files.set("HQQUOTES0000", { id: "HQQUOTES0000", name: "_Quotes", mimeType: "application/vnd.google-apps.folder", parents: [PARENT] });
  w.files.set("HQQUOTE229900", { id: "HQQUOTE229900", name: "Quote #2299 - Tolbert Residence - Heber", mimeType: "application/vnd.google-apps.folder", parents: ["HQQUOTES0000"] });
  w.store.set("planIntakeState/config", { ...w.get("planIntakeState/config"), runLockAt: "" });
  await (w.pi._runOnce());
  eq([w.files.get("HQQUOTE229900").name, w.files.get("HQQUOTE229900").parents], ["#1407 - Tolbert Residence", [PARENT]], "renamed to the job and moved into Job Plans");
  eq(w.get("jobs/j1407").data.driveFolderId, "HQQUOTE229900", "app job linked to HQ's folder");
}
{
  // An app quote record with no tracking: Create Drive folder links HQ's folder (never makes one)
  const w = world({ hq: ["2299"] });
  w.setMode("live", { walksSince: "2099-01-01T00:00:00Z" });
  w.store.set("jobs/q9", { data: { type: "quote", name: "Tolbert Residence", simproQuoteNo: "2299", driveFolderId: "" }, updated_at: "x" });
  const r = await (w.pi.linkQuoteFolder({ jobId: "q9", _appKey: "k" }));
  eq([r.linked, r.folderId], [true, "HQQUOTE229900"], "quote record linked to HQ's folder");
  const st = w.get("planIntakeState/quote_2299");
  eq([st.folderId, st.hqOnly, st.tracking], ["HQQUOTE229900", true, false], "remembered by id, not tracked by link alone");
  eq(w.files.get("HQQUOTE229900").parents, ["HQQUOTES0000"], "a quote record leaves the folder in _Quotes");
  // the job it becomes: renamed + moved up, same id
  w.store.set("jobs/j9", { data: { name: "Tolbert Residence", simproNo: "1407", driveFolderId: "" }, updated_at: "x" });
  const r2 = await (w.pi.linkQuoteFolder({ jobId: "j9", _appKey: "k" }));
  eq([r2.linked, r2.folderId, w.files.get("HQQUOTE229900").name, w.files.get("HQQUOTE229900").parents], [true, "HQQUOTE229900", "#1407 - Tolbert Residence", [PARENT]], "signed: renamed to the job and moved into Job Plans, same id");
  // no HQ folder → nothing made, says it's waiting
  const w2 = world({ hq: [] });
  w2.setMode("live");
  w2.store.set("jobs/q8", { data: { type: "quote", name: "Perkes", simproQuoteNo: "2978", driveFolderId: "" }, updated_at: "x" });
  const r3 = await (w2.pi.linkQuoteFolder({ jobId: "q8", _appKey: "k" }));
  eq([r3.linked, r3.hqWaiting], [false, true], "no HQ folder yet → not linked, nothing made");
  eq(w2.driveLog.filter(x => x[0] === "create"), [], "no Drive folder created");
  // builder uploads to a quote find HQ's folder
  eq(await w.pi.quoteFolderFor("2978"), "", "no HQ folder for 2978 in this world");
  const w3 = world({ hq: ["2978"] });
  w3.setMode("live");
  eq(await w3.pi.quoteFolderFor("2978"), "HQQUOTE297800", "builder uploads go to HQ's quote folder");
  eq(w3.get("planIntakeState/quote_2978").hqOnly, true, "remembered for next time");
}

// 20 ── Old quotes, stuck plans, portal uploads, wrong job (Koy 2026-12-30). Made-up jobs.
{
  const FOLDER = "application/vnd.google-apps.folder";
  const ago = (d) => new Date(Date.now() - d * 86400e3).toISOString();
  const TOKEN = "d".repeat(64);
  const api = (w) => async (method, path, { body: b = {}, query = {} } = {}) => {
    process.env.PLAN_ROUTINE_TOKEN = TOKEN;
    const res = { code: 200, h: {}, status(x) { this.code = x; return this; }, json(o) { this.body = o; return this; }, set(k, v) { this.h[k] = v; return this; }, send(x) { this.body = x; return this; } };
    await w.pi.planRoutineApi({ method, path, query, body: b, get: (h) => (h.toLowerCase() === "authorization" ? `Bearer ${TOKEN}` : "") }, res);
    return res;
  };
  const again = async (w, x = {}) => { w.store.set("planIntakeState/config", { ...w.get("planIntakeState/config"), runLockAt: "", ...x }); return w.pi._runOnce(); };
  const stale = (w) => w.store.set("planIntakeState/candidates", { ...w.get("planIntakeState/candidates"), at: ago(2) });
  const kids = (w, id) => [...w.files.values()].filter(f => f.parents.includes(id));
  const inPath = (w, id) => { const out = []; for (let c = w.files.get(id); c; c = w.files.get(c.parents[0])) out.push(c.name); return out.reverse().join(" / "); };
  const live = { walksSince: "2099-01-01T00:00:00Z" };
  const inbox = { id: "INBOX0000000", name: "_Plan Inbox", mimeType: FOLDER, parents: [PARENT] };
  const stuck = (id, filename, x = {}) => ({ type: "email_pdf", status: "unmatched", mode: "live", from: "gc@builder.com", subject: "", filename, inboxFileId: id, md5: `md5-${id}`, threadId: "", date: ago(80).slice(0, 10), createdAt: ago(80), decidedAt: ago(75), decision: { action: "unmatched", bestGuess: "none", reason: "no such job" }, ...x });
  const pdfIn = (id, name, parent, x = {}) => ({ id, name, parents: [parent], md5Checksum: `md5-${id}`, size: "9", createdTime: ago(80), content: Buffer.from(`%PDF-${id}`), ...x });

  // 20a: a ten-month-old open quote is in the list; closed and change-order quotes are not
  {
    const w = world({ hq: [], sp: { open: [
      { ID: 9001, Name: "Lee Residence - Alpine", Site: { ID: 1, Name: "Lee Residence" }, DateIssued: ago(300).slice(0, 10), IsClosed: false, Stage: "Approved", LinkedJobID: null },
      { ID: 9002, Name: "CO 4 - Outlets", Site: { ID: 2, Name: "Other House" }, DateIssued: ago(5).slice(0, 10), IsClosed: false, Stage: "Approved", LinkedJobID: 77 },
    ], sites: { 1: { Address: "12 Made Up Lane", City: "Alpine" } } } });
    w.setMode("live", live);
    await w.pi._runOnce();
    eq(w.get("planIntakeState/candidates").quotes.map(q => [q.number, q.address]), [["9001", "12 Made Up Lane, Alpine"]], "a 300-day-old open quote is a candidate; a change order isn't");
  }

  // 20b: 80-day-old plan, all three old looks spent, three-letter name. The job appears → one look, once.
  {
    const w = world({ hq: [], sp: { open: [] }, seedFiles: [inbox, pdfIn("LEEPDF000001", "Lee Final Set.pdf", "INBOX0000000"), pdfIn("ZZZPDF000001", "Unknown Set.pdf", "INBOX0000000")] });
    w.setMode("live", live);
    w.store.set("agentQueue/email_lee", stuck("LEEPDF000001", "Lee Final Set.pdf", { relatedReopenCount: 3 }));
    w.store.set("agentQueue/email_zzz", stuck("ZZZPDF000001", "Unknown Set 2026.pdf"));
    await w.pi._runOnce();
    eq(w.get("agentQueue/email_lee").status, "unmatched", "no such job yet: still waiting");
    w.store.set("jobs/j1", { data: { name: "Lee Residence - Alpine", simproNo: "8001", driveFolderId: "" }, updated_at: "x" });
    w.store.set("jobs/j2", { data: { name: "Temp Power Pedestal - 1/1/2026", simproNo: "8002", driveFolderId: "" }, updated_at: "x" });
    stale(w);
    await again(w);
    const it = w.get("agentQueue/email_lee");
    eq([it.status, it.leadsTried, it.leadLooks], ["open", ["#8001"], 1], "reopened for its own job, whatever its age or spent looks");
    assert(/#8001 Lee Residence/.test(it.reopenWhy), `says why (${it.reopenWhy})`);
    eq(w.get("agentQueue/email_zzz").status, "unmatched", "a year in a name reopens nothing");
    const work = (await api(w)("GET", "/work")).body.items.find(x => x.id === "email_lee");
    eq(work.leads.map(l => l.key), ["#8001"], "/work hands the Routine the lead");
    await api(w)("POST", "/decide", { body: { item: "email_lee", action: "unmatched", bestGuess: "#8001", reason: "title block says a different Lee" } });
    stale(w);
    await again(w);
    eq(w.get("agentQueue/email_lee").status, "unmatched", "the same lead never brings it back twice");
  }

  // 20c: right quote, no folder. The decision is kept and carried out when HQ makes the folder.
  {
    const q = { ID: 9001, Name: "Lee Residence", Site: { ID: 1, Name: "Lee Residence" }, IsClosed: false, Stage: "Approved", JobNo: null };
    const mk = () => { const w = world({ hq: ["2978"], sp: { open: [q], byId: { 9001: q } }, seedFiles: [inbox, pdfIn("LEEPDF000001", "Lee Final Set.pdf", "INBOX0000000")] }); w.setMode("live", live);
      w.store.set("agentQueue/email_lee", stuck("LEEPDF000001", "Lee Final Set.pdf", { status: "open" })); return w; };
    const w = mk();
    const r = await api(w)("POST", "/decide", { body: { item: "email_lee", action: "file", kind: "quote", number: "9001", category: "cabinet", rev: "2" } });
    eq([r.code, r.body.status, r.body.waitingFor.number], [200, "unmatched", "9001"], "no folder is not a refusal any more: it waits");
    const f = w.get("agentFindings/unmatched_email_lee");
    assert(/goes to Quote #9001\. It files itself/.test(f.summary) && f.type === "folder_waiting", "the card says where it is going, and doesn't ask him anything");
    await w.pi._runOnce();
    eq([w.get("agentQueue/email_lee").status, w.get("agentQueue/email_lee").relatedReopenCount || 0], ["unmatched", 0], "still no folder: still waiting, no looks spent");
    w.files.set("HQQUOTE900100", { id: "HQQUOTE900100", name: "Quote #9001 - Lee Residence", mimeType: FOLDER, parents: ["HQQUOTES0000"] });
    await again(w);
    eq(w.get("agentQueue/email_lee").status, "done", "filed on the first run the folder is there");
    eq(inPath(w, "LEEPDF000001").split(" / ").slice(-4, -1), ["Quote #9001 - Lee Residence", "MOST UPDATED", "CABINET PLANS"], "into the category that was decided");
    assert(/^Q9001 – Rev 2 – /.test(w.files.get("LEEPDF000001").name), "with the rev that was decided");
    assert(w.get("agentFindings/unmatched_email_lee").resolved, "the card row closes");
    // Signed while it waited: it goes on the job, under the job's number.
    const w2 = mk();
    await api(w2)("POST", "/decide", { body: { item: "email_lee", action: "file", kind: "quote", number: "9001", category: "plans" } });
    w2.files.set("LEEFOLDER001", { id: "LEEFOLDER001", name: "#8001 - Lee Residence", mimeType: FOLDER, parents: [PARENT] });
    w2.store.set("jobs/j1", { data: { name: "Lee Residence", simproNo: "8001", driveFolderId: "LEEFOLDER001" }, updated_at: "x" });
    w2.store.set("planIntakeState/quote_9001", { ...w2.get("planIntakeState/quote_9001"), jobNo: "8001" });
    await again(w2);
    eq(inPath(w2, "LEEPDF000001").split(" / ").slice(-3, -1), ["#8001 - Lee Residence", "MOST UPDATED"], "a quote that became a job: the plan lands on the job");
    assert(/^#8001 – /.test(w2.files.get("LEEPDF000001").name), "named for the job");
    eq(w2.get("agentQueue/email_lee").waitingFor, null, "nothing left waiting");
  }

  // 20d: already filed by hand, two ways: the same bytes are in the job folder; the queued file itself was dragged there.
  {
    const w = world({ hq: [], sp: { open: [], byId: {} }, ccJobs: { j1: { name: "Lee Residence", simproNo: "8001", driveFolderId: "LEEFOLDER001" } }, seedFiles: [inbox,
      { id: "LEEFOLDER001", name: "#8001 - Lee Residence", mimeType: FOLDER, parents: [PARENT] }, { id: "LEECUR000001", name: "MOST UPDATED", mimeType: FOLDER, parents: ["LEEFOLDER001"] }, { id: "LEESIM000001", name: "SIMPRO", mimeType: FOLDER, parents: ["LEEFOLDER001"] },
      pdfIn("LEEPDF000001", "Lee Final Set.pdf", "INBOX0000000"), { ...pdfIn("HANDCOPY0001", "Q9001 – Lee Final Set.pdf", "LEECUR000001"), md5Checksum: "md5-LEEPDF000001" },
      pdfIn("LEEPDF000002", "Lee Cabinets.pdf", "INBOX0000000"), { ...pdfIn("SIMCOPY00001", "Lee Cabinets.pdf", "LEESIM000001"), md5Checksum: "md5-LEEPDF000002" },
      pdfIn("LEEPDF000003", "Lee Suite.pdf", "LEECUR000001")] });
    w.setMode("live", live);
    w.store.set("agentQueue/email_1", stuck("LEEPDF000001", "Lee Final Set.pdf", { status: "open" }));
    w.store.set("agentQueue/email_2", stuck("LEEPDF000002", "Lee Cabinets.pdf", { status: "open" }));
    w.store.set("agentQueue/email_3", stuck("LEEPDF000003", "Lee Suite.pdf"));
    w.store.set("agentFindings/unmatched_email_3", { type: "unmatched_plan", item: "email_3" });
    const a = await api(w)("POST", "/decide", { body: { item: "email_1", action: "file", kind: "job", number: "8001", category: "plans" } });
    eq([a.body.status, a.body.note], ["done", "already in #8001 / MOST UPDATED"], "same file already there: cleared, no second copy");
    eq(kids(w, "LEECUR000001").filter(f => f.md5Checksum === "md5-LEEPDF000001").length, 1, "one copy in MOST UPDATED");
    eq(w.files.get(w.files.get("LEEPDF000001").parents[0]).name, "Dismissed", "the inbox copy is shelved, not deleted");
    const b = await api(w)("POST", "/decide", { body: { item: "email_2", action: "file", kind: "job", number: "8001", category: "cabinet" } });
    eq([b.body.status, /CABINET PLANS/.test(inPath(w, "LEEPDF000002"))], ["done", true], "a copy only in the Simpro mirror doesn't count: it is still filed");
    await w.pi._runOnce();
    eq([w.get("agentQueue/email_3").status, /MOST UPDATED/.test(w.get("agentQueue/email_3").decision.note)], ["done", true], "a queued file someone dragged onto the job clears itself");
    assert(w.get("agentFindings/unmatched_email_3").resolved, "and its card row closes");
  }

  // 20e: a quote number in the subject, after the quote became a job
  {
    const w = world({ hq: [], sp: { open: [], byId: { 9001: { ID: 9001, Name: "Lee Residence", JobNo: 8001 } } }, ccJobs: { j1: { name: "Tuhaye Lot 99", simproNo: "8001", driveFolderId: "" } }, seedFiles: [inbox, pdfIn("SPEC00000001", "TRIM-431.pdf", "INBOX0000000")] });
    w.setMode("live", live);
    w.store.set("agentQueue/email_s", stuck("SPEC00000001", "TRIM-431.pdf", { subject: "Re: Quote 9001 – Homestead Electric" }));
    await w.pi._runOnce();
    eq(w.get("planIntakeState/candidates").converted, { 9001: "8001" }, "looked up once and kept");
    assert(/Quote #9001 became #8001/.test(w.get("agentQueue/email_s").reopenWhy), "the old quote number leads to the job");
  }

  // 20f: portal uploads. The upload stays where it is; the Routine's answer adds a copy the appliance pull can see.
  {
    const seed = [inbox, { id: "MILFOLDER001", name: "#8010 - Moss Residence", mimeType: FOLDER, parents: [PARENT] }, { id: "MILUP0000001", name: "Design uploads", mimeType: FOLDER, parents: ["MILFOLDER001"] },
      { id: "ROSEFOLDER01", name: "#8020 - Finch Residence", mimeType: FOLDER, parents: [PARENT] },
      pdfIn("UPAPPL000001", "Moss Appliance Package.pdf", "MILUP0000001"), pdfIn("UPROSE000001", "FINCH - CD 01.pdf", "MILUP0000001"), pdfIn("UPHUGE000001", "delete me.pdf", "MILUP0000001", { size: String(2 * 1024 ** 3) })];
    const w = world({ hq: [], sp: { open: [], byId: {} }, seedFiles: seed, ccJobs: { m: { name: "Moss Residence", simproNo: "8010", driveFolderId: "MILFOLDER001" }, r: { name: "Finch Residence", simproNo: "8020", driveFolderId: "ROSEFOLDER01" } } });
    const f = (driveId, name) => ({ name, driveId, status: "design_uploads", folderId: "MILUP0000001" });
    w.store.set("gc_requests/r1", { type: "upload", jobId: "m", simproNo: "8010", jobName: "Moss Residence", audience: "designer", gcLabel: "Made Up Interiors", by: "Dana", text: "appliances are final", createdAt: ago(10), driveSyncAt: ago(10),
      driveSync: [f("UPAPPL000001", "Moss Appliance Package.pdf"), f("UPROSE000001", "FINCH - CD 01.pdf"), f("UPHUGE000001", "delete me.pdf"), f("UPJPG0000001", "photo.jpg"), { name: "x.pdf", status: "failed" }] });
    w.store.set("gc_requests/r2", { type: "thread", jobId: "m", driveSyncAt: ago(1) });
    w.setMode("live", live);
    const c = await w.pi._runOnce();
    eq(c.portal, { queued: 2, skipped: 1 }, "two PDFs queued; the huge one, the photo and the failed one left alone");
    eq(kids(w, "MILUP0000001").length, 3, "every upload is still in Design uploads");
    const work = (await api(w)("GET", "/work")).body.items.filter(x => x.type === "portal_pdf");
    eq(work.map(x => [x.id, x.kind, x.number, x.from]).sort(), [["portal_UPAPPL000001", "job", "8010", "Made Up Interiors, Dana (design portal)"], ["portal_UPROSE000001", "job", "8010", "Made Up Interiors, Dana (design portal)"]], "tied to the job they were sent on");
    eq((await api(w)("POST", "/decide", { body: { item: "portal_UPAPPL000001", action: "file", kind: "job", number: "8020", category: "appliance" } })).code, 422, "the Routine can't put it on another job");
    const ok = await api(w)("POST", "/decide", { body: { item: "portal_UPAPPL000001", action: "file", kind: "job", number: "8010", category: "appliance", reason: "appliance package" } });
    eq(ok.body.status, "done", "categorized");
    const copy = [...w.files.values()].find(x => x.id !== "UPAPPL000001" && x.md5Checksum === "md5-UPAPPL000001");
    eq(inPath(w, copy.id).split(" / ").slice(-4, -1), ["#8010 - Moss Residence", "MOST UPDATED", "APPLIANCE SPECS"], "a copy where the appliance pull reads");
    eq(w.files.get("UPAPPL000001").parents, ["MILUP0000001"], "the designer's own upload didn't move");

    const wj = await api(w)("POST", "/decide", { body: { item: "portal_UPROSE000001", action: "wrong_job", bestGuess: "#8020", category: "plans", reason: "title block: Finch Residence" } });
    eq(wj.body.status, "unmatched", "waits on a person");
    const row = w.get("agentFindings/wrongjob_portal_UPROSE000001");
    eq([row.type, row.bestGuess, row.onNumber, row.canFile], ["wrong_job", "#8020", "8010", true], "one row that names both jobs");
    eq(w.files.get("UPROSE000001").parents, ["MILUP0000001"], "nothing moved");
    await again(w); await again(w);
    eq(w.docs("agentQueue").filter(x => x.type === "portal_pdf").length, 2, "later runs queue nothing twice");
    eq(w.get("agentQueue/portal_UPROSE000001").status, "unmatched", "and never bring it back by themselves");
    // Koy taps Move it
    const mv = await w.pi.planFileByHand({ item: "portal_UPROSE000001", kind: "job", number: "8020", category: "plans", by: "Koy", pin: "1234" });
    assert(/^#8020 – /.test(mv.name), "named for the right job");
    eq(inPath(w, "UPROSE000001").split(" / ").slice(-3, -1), ["#8020 - Finch Residence", "MOST UPDATED"], "moved (same file) onto the right job");
    assert(w.get("agentFindings/wrongjob_portal_UPROSE000001").resolved, "the row closes");
    assert(w.docs("agentFindings").some(x => x.type === "plans_filed" && /^Moved "FINCH - CD 01.pdf" from #8010 Moss Residence into #8020/.test(x.summary)), "logged as a move, from and to");
    eq(w.driveLog.filter(x => x[0] === "delete").length, 0, "nothing deleted");
    // Leave it: nothing moves, the row closes
    w.store.set("agentQueue/portal_UPX", { type: "portal_pdf", kind: "job", number: "8010", jobName: "Moss Residence", status: "unmatched", filename: "x.pdf", driveFileId: "UPHUGE000001" });
    w.store.set("agentFindings/wrongjob_portal_UPX", { type: "wrong_job", item: "portal_UPX" });
    await w.pi.planDismissByHand({ item: "portal_UPX", by: "Koy", pin: "1234" });
    eq([w.get("agentQueue/portal_UPX").status, w.files.get("UPHUGE000001").parents, w.get("agentFindings/wrongjob_portal_UPX").resolved], ["dismissed", ["MILUP0000001"], true], "Leave it: stays put, row closes");
  }
  // 20g: sent before the job had a folder → waits, then gets its copy
  {
    const w = world({ hq: [], sp: { open: [], byId: {} }, seedFiles: [inbox, { id: "UPTOP0000001", name: "_GC uploads", mimeType: FOLDER, parents: [PARENT] }, pdfIn("UPCAB0000001", "#8010 Moss - Cabinets.pdf", "UPTOP0000001")], ccJobs: { m: { name: "Moss Residence", simproNo: "8010", driveFolderId: "" } } });
    w.store.set("gc_requests/r1", { type: "upload", jobId: "m", simproNo: "8010", jobName: "Moss Residence", audience: "", createdAt: ago(1), driveSyncAt: ago(1), driveSync: [{ name: "Cabinets.pdf", driveId: "UPCAB0000001", status: "gc_uploads_nojob" }] });
    w.setMode("live", live);
    await w.pi._runOnce();
    const r = await api(w)("POST", "/decide", { body: { item: "portal_UPCAB0000001", action: "file", kind: "job", number: "8010", category: "cabinet" } });
    eq([r.body.status, w.docs("agentFindings").filter(x => /portal_/.test(x.id)).length], ["unmatched", 0], "waits quietly: nothing for Koy to do");
    w.files.set("MILFOLDER001", { id: "MILFOLDER001", name: "#8010 - Moss Residence", mimeType: FOLDER, parents: [PARENT] });
    w.store.set("jobs/m", { data: { name: "Moss Residence", simproNo: "8010", driveFolderId: "MILFOLDER001" }, updated_at: "x" });
    await again(w);
    eq(w.get("agentQueue/portal_UPCAB0000001").status, "done", "copied once the job has a folder");
  }
  // 20h: a plan dropped straight into the wrong job's folder is sent to the Routine, and only that one
  {
    const w = world({ hq: [], sp: { open: [], byId: {} }, ccJobs: { m: { name: "Moss Residence", simproNo: "8010", driveFolderId: "MILFOLDER001" }, r: { name: "Finch Residence", simproNo: "8020", driveFolderId: "ROSEFOLDER01" } },
      seedFiles: [{ id: "MILFOLDER001", name: "#8010 - Moss Residence", mimeType: FOLDER, parents: [PARENT] }, { id: "MILCUR000001", name: "MOST UPDATED", mimeType: FOLDER, parents: ["MILFOLDER001"] }, { id: "ROSEFOLDER01", name: "#8020 - Finch Residence", mimeType: FOLDER, parents: [PARENT] }] });
    w.setMode("live", live);
    await w.pi._runOnce();
    assert(w.get("planIntakeState/config").placedCursor, "starts from today, not from old files");
    const now = new Date().toISOString();
    for (const [id, name] of [["PLACED000001", "Finch Lighting Rev 2.pdf"], ["PLACED000002", "Moss Lighting.pdf"], ["PLACED000003", "Lighting Schedule.pdf"], ["PLACED000004", "Moss and Finch shared drive.pdf"]]) w.files.set(id, pdfIn(id, name, "MILCUR000001", { createdTime: now }));
    const c = await again(w, { placedCursor: ago(1) });
    eq([c.placed.looked, c.placed.queued], [4, 1], "four new PDFs, one names another house");
    const it = w.get("agentQueue/placed_PLACED000001");
    eq([it.number, it.leads[0].key], ["8010", "#8020"], "queued with both jobs");
    eq((await api(w)("POST", "/decide", { body: { item: "placed_PLACED000001", action: "file", kind: "job", number: "8020", category: "plans" } })).code, 422, "the Routine can't move it");
    eq((await api(w)("POST", "/decide", { body: { item: "placed_PLACED000001", action: "dismiss", reason: "title block says Moss" } })).body.status, "dismissed", "a false alarm ends there");
    eq([w.files.get("PLACED000001").parents, w.docs("agentFindings").filter(x => x.type === "wrong_job").length], [["MILCUR000001"], 0], "untouched, and Koy never hears of it");
  }
  // 20i: big plan sets are read in pieces
  {
    const big = Buffer.alloc(20 * 1024 * 1024 + 5, 7);
    const w = world({ hq: [], sp: { open: [] }, seedFiles: [inbox, pdfIn("BIGPDF000001", "Big Set.pdf", "INBOX0000000", { content: big, size: String(big.length) })] });
    w.setMode("live", live);
    w.store.set("agentQueue/email_b", stuck("BIGPDF000001", "Big Set.pdf", { status: "open" }));
    const got = [];
    for (let at = 0, total = 1; at < total;) { const r = await api(w)("GET", "/file", { query: { item: "email_b", start: String(at) } }); total = Number(r.h["X-Total-Bytes"]); got.push(r.body); at += r.body.length; }
    eq([got.length, Buffer.concat(got).equals(big)], [3, true], "20 MB arrives whole in three pieces");
  }
  // 20j: paused Simpro copying stays paused, and the two new checks have their own off switches
  {
    const w = world({ hq: [], sp: { open: [] } });
    w.store.set("planIntakeState/config", { mode: "live", ...live, portalIntake: "off", wrongJobCheck: "off" });
    w.store.set("gc_requests/r1", { type: "upload", jobId: "m", simproNo: "8010", driveSyncAt: ago(1), driveSync: [{ name: "a.pdf", driveId: "NOPE", status: "gc_uploads" }] });
    const c = await w.pi._runOnce();
    eq([c.portal, c.placed, w.docs("agentQueue").length, w.driveLog], [undefined, undefined, 0, []], "both off: nothing queued, nothing copied");
  }
}

console.log("planintake-sim: dry / live / idempotent / conflict / import-link / adopt / sign-in-alert / layout / hand-filed / from-here-on / email+routine-api / phase-4 delivery / residential-only / quote-folder-name / texted-plans / chat-plans / simpro-watch / paused / hq-folders / old-quotes / stuck-plans / waits-for-folder / already-filed / portal-uploads / wrong-job / big-files scenarios passed");
})().catch((e) => { console.error(e); process.exit(1); });
