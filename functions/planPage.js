// Dec 22 2026, functions only (Koy: "I would like um that clean plan that we made on Becker where you removed all
// the electrical symbols. How can we incorporate that?"): duetPlanPage puts a clean version of a FieldInk plan's PDF
// in place of the old one, on the SAME Drive file, the way My Files > Upload New Revision does it. Marks, pins, rooms
// and switching are keyed by that Drive file's id, so they stay.
//
//   page.preview  reads both PDFs, refuses a different page count or page size, writes nothing
//   page.swap     needs the preview's token. Saves a full copy of the old PDF in the "FieldInk Data" folder FIRST,
//                 checks the copy byte for byte (sha256), then updates the plan's file, then checks what landed
//   page.backups  the saved copies for one plan, newest first
//
// Checksums: Drive leaves sha256Checksum off some files for good ("if available" in Google's own words). Every file made
// through the Google Drive connector is one (seen Dec 23 2026 on the Cox clean plan, and on a six-day-old one), and that
// is how a clean page gets there. So Drive's checksum is used when it gives one; otherwise the file is read here and
// hashed, and only a whole, unchanged read counts (readPdf). Nothing is ever skipped for want of a checksum.
//
// Undo is the same swap with a saved copy as the clean file. Nothing here deletes, trashes, moves or renames a file.
// The engine takes the Drive calls as an argument, so scripts/plan-page-test.js runs it on made-up files.
const crypto = require("crypto");
const pdfLib = () => require("pdf-lib");   // on first use, like pdfSplit.js

const MAX_BYTES = 250 * 1024 * 1024;   // the connector draws both files for the preview in 2 GB
const SIZE_TOL = 0.5;            // points; marks are placed in points, half a point is under a pencil line
const ID = /^[A-Za-z0-9_-]{10,120}$/;
const DATA_FOLDER = "FieldInk Data";
const FIELDS = "id,name,mimeType,size,parents,driveId,trashed,modifiedTime,sha256Checksum,md5Checksum,headRevisionId,appProperties,capabilities(canModifyContent,canCopy)";

class Refused extends Error { constructor(m, status) { super(m); this.refused = true; this.status = status || 400; } }
const mb = (n) => Math.round((Number(n) / 1048576) * 10) / 10;
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const driveSum = (f) => { const h = String((f && f.sha256Checksum) || "").toLowerCase(); return /^[0-9a-f]{64}$/.test(h) ? h : ""; };
const r1 = (n) => Math.round(n * 10) / 10;

// What pdf.js (and so FieldInk) shows of each page: the crop box inside the media box, times UserUnit, turned.
async function pageShapes(bytes) {
  const { PDFDocument, PDFName, PDFNumber } = pdfLib();
  let doc;
  try { doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false }); }
  catch (e) { throw new Refused("That PDF can't be read (it may be damaged)."); }
  return doc.getPages().map((p) => {
    const m = p.getMediaBox(), c = p.getCropBox();
    const x0 = Math.max(m.x, c.x), y0 = Math.max(m.y, c.y), x1 = Math.min(m.x + m.width, c.x + c.width), y1 = Math.min(m.y + m.height, c.y + c.height);
    const box = x1 > x0 && y1 > y0 ? { w: x1 - x0, h: y1 - y0 } : { w: m.width, h: m.height };
    const uu = p.node.get(PDFName.of("UserUnit"));
    const k = uu instanceof PDFNumber && uu.asNumber() > 0 ? uu.asNumber() : 1;
    const rot = (((p.getRotation().angle % 360) + 360) % 360);
    const turned = rot === 90 || rot === 270;
    return { w: (turned ? box.h : box.w) * k, h: (turned ? box.w : box.h) * k, rot };
  });
}

// null when the clean file can stand in for the old one, else what differs, in plain words.
function shapeProblem(oldP, newP) {
  if (oldP.length !== newP.length) return `The page count differs: the plan has ${oldP.length}, the clean file has ${newP.length}.`;
  const bad = [];
  for (let i = 0; i < oldP.length; i++) {
    const a = oldP[i], b = newP[i];
    if (Math.abs(a.w - b.w) > SIZE_TOL || Math.abs(a.h - b.h) > SIZE_TOL) bad.push(`page ${i + 1} is ${r1(b.w)} x ${r1(b.h)}, the plan's is ${r1(a.w)} x ${r1(a.h)}`);
    else if (a.rot !== b.rot) bad.push(`page ${i + 1} is turned ${b.rot}, the plan's is turned ${a.rot}`);
  }
  if (!bad.length) return null;
  return `The page size differs (in points): ${bad.slice(0, 4).join("; ")}${bad.length > 4 ? `; and ${bad.length - 4} more` : ""}. The marks would land in the wrong place.`;
}

const token = (secret, plan, clean) => crypto.createHmac("sha256", secret).update(JSON.stringify(["page-v1", plan.id, plan.sha256Checksum, clean.id, clean.sha256Checksum])).digest("hex");

async function pdfFile(drive, id, what) {
  if (!ID.test(String(id || ""))) throw new Refused(`Give the ${what}'s Drive file id.`);
  let f = null;
  try { f = await drive.get(id, FIELDS); } catch (e) { if (!(e && (e.code === 404 || e.code === 403 || e.status === 404 || e.status === 403))) throw e; }
  if (!f || f.trashed) throw new Refused(what === "clean PDF" ? "The app can't open the clean PDF. Save it in the company's Shared Drive (the FieldInk Data folder is best), not in My Drive." : "The app can't open that plan's PDF in Drive. It has to be on the company's Shared Drive.", 404);
  if (f.mimeType !== "application/pdf") throw new Refused(`The ${what} isn't a PDF.`);
  if (!(Number(f.size) > 0)) throw new Refused(`The ${what} is empty.`);
  if (Number(f.size) > MAX_BYTES) throw new Refused(`The ${what} is ${mb(f.size)} MB. The most this takes is ${mb(MAX_BYTES)} MB.`);
  f.sha256Checksum = driveSum(f);
  if (!f.sha256Checksum) { const got = await readPdf(drive, f, what); f.sha256Checksum = got.sum; f.bytes = got.bytes; }
  return f;
}

// A file's bytes and their checksum, or a refusal. Drive's own checksum proves the read when there is one. Without it:
// the byte count has to be Drive's (a download cut off part way), Drive's md5 has to match if it gives that, and the file
// has to be the same one after the read as before it.
async function readPdf(drive, f, what) {
  const bytes = await drive.download(f.id), sum = sha(bytes), want = driveSum(f);
  if (want) {
    if (sum !== want) throw new Refused(`The ${what} changed while it was being read, or the read was cut off. Preview again. Nothing was changed.`, 409);
    return { bytes, sum };
  }
  if (bytes.byteLength !== Number(f.size)) throw new Refused(`Reading the ${what} from Drive was cut off. Preview again. Nothing was changed.`, 409);
  if (f.md5Checksum && crypto.createHash("md5").update(bytes).digest("hex") !== String(f.md5Checksum).toLowerCase()) throw new Refused(`The ${what} came down from Drive damaged. Preview again. Nothing was changed.`, 409);
  const now = await drive.get(f.id, FIELDS);
  if (!now || now.trashed || ["size", "modifiedTime", "headRevisionId", "md5Checksum"].some((k) => String(now[k] || "") !== String(f[k] || ""))) throw new Refused(`The ${what} changed while it was being read. Preview again. Nothing was changed.`, 409);
  return { bytes, sum };
}
const bytesOf = async (drive, f, what) => { const b = f.bytes || (await readPdf(drive, f, what)).bytes; f.bytes = null; return b; };

// Does Drive hold exactly this page under that id right now? The file when it does, else null.
async function holds(drive, id, want, what) {
  const f = await drive.get(id, FIELDS);
  if (!f) return null;
  let sum = driveSum(f);
  if (!sum) { try { sum = (await readPdf(drive, f, what)).sum; } catch (e) { if (!e || !e.refused) throw e; } }
  return sum === want ? f : null;
}

// The company's "FieldInk Data" folder (My Files never lists it as plans). More than one has existed on the drive
// (FieldInk v538), so take the one holding this plan's own save, else the one FieldInk saved into last.
async function dataFolder(drive, plan) {
  if (!plan.driveId) throw new Refused("That plan's PDF isn't on the company's Shared Drive, so the app can't change it.");
  const find = (q, orderBy, pageSize) => drive.list({ driveId: plan.driveId, q, orderBy, pageSize });
  const folders = await find(`name='${DATA_FOLDER}' and mimeType='application/vnd.google-apps.folder' and trashed=false`, "modifiedTime desc", 20);
  const own = await find(`name='${plan.id}.fieldink.json' and trashed=false`, "modifiedTime desc", 5);
  const mine = own.map((f) => folders.find((d) => d.id === (f.parents || [])[0])).find(Boolean);
  if (mine) return mine;
  let best = null;
  for (const d of folders) {
    const last = (await find(`'${d.id}' in parents and mimeType='application/json' and trashed=false`, "modifiedTime desc", 1))[0];   // eslint-disable-line no-await-in-loop
    const t = last ? Date.parse(last.modifiedTime) || 0 : 0;
    if (t && (!best || t > best.t)) best = { d, t };
  }
  if (best) return best.d;
  throw new Refused("Couldn't find the FieldInk Data folder on that Shared Drive, so there is no safe place for the old page. Nothing was changed.", 409);
}

const isBackup = (f) => !!(f && f.appProperties && f.appProperties.fieldinkPlan);

// A saved copy only goes back on its own plan, and only over the page that replaced it.
function restoreProblem(plan, clean) {
  if (!isBackup(clean)) return null;
  if (clean.appProperties.fieldinkPlan !== plan.id) return "That saved copy belongs to a different plan.";
  if (clean.appProperties.pageSha && clean.appProperties.pageSha !== clean.sha256Checksum) return "That saved copy isn't the page it was saved from any more (somebody changed it), so it can't go back on the plan.";
  if (clean.appProperties.replacedBy !== plan.sha256Checksum) return "The plan's PDF was changed again after that swap (a new revision or a rotate), so putting the old page back would drop the newer one. The saved copy is still in the FieldInk Data folder.";
  return null;
}

async function backups(drive, plan) {
  const rows = await drive.list({ driveId: plan.driveId, q: `appProperties has { key='fieldinkPlan' and value='${plan.id}' } and trashed=false`, orderBy: "createdTime desc", pageSize: 100, fields: "files(id,name,size,createdTime,sha256Checksum,appProperties)" });
  return rows.filter((f) => isBackup(f) && f.appProperties.fieldinkPlan === plan.id)
    .map((f) => ({ id: f.id, name: f.name, sizeMB: mb(f.size), savedAt: f.createdTime, sha: driveSum(f) || f.appProperties.pageSha || "", replacedBy: f.appProperties.replacedBy, undoesCurrent: f.appProperties.replacedBy === plan.sha256Checksum }));
}

async function preview(drive, secret, a) {
  if (a.planId && a.planId === a.cleanId) throw new Refused("The clean file and the plan are the same file.");
  const plan = await pdfFile(drive, a.planId, "plan");
  const clean = await pdfFile(drive, a.cleanId, "clean PDF");
  if (isBackup(plan)) throw new Refused("That file is a saved copy of an old page, not a plan.");
  if (plan.sha256Checksum === clean.sha256Checksum) throw new Refused("The plan already has exactly this page. Nothing to swap.", 409);
  const rp = restoreProblem(plan, clean);
  if (rp) throw new Refused(rp, 409);
  if (!plan.capabilities || !plan.capabilities.canModifyContent || !plan.capabilities.canCopy) throw new Refused("The app isn't allowed to change that plan's PDF in Drive.", 403);
  const folder = await dataFolder(drive, plan);
  const oldP = await pageShapes(await bytesOf(drive, plan, "plan"));
  const newP = await pageShapes(await bytesOf(drive, clean, "clean PDF"));
  const bad = shapeProblem(oldP, newP);
  if (bad) throw new Refused(bad);
  return { plan: { name: plan.name, sizeMB: mb(plan.size), sha: plan.sha256Checksum }, clean: { name: clean.name, sizeMB: mb(clean.size), sha: clean.sha256Checksum },
    pages: oldP.length, restoring: isBackup(clean) || undefined, backupFolder: folder.name, token: token(secret, plan, clean) };
}

async function swap(drive, secret, a, now) {
  const plan = await pdfFile(drive, a.planId, "plan");
  plan.bytes = null;   // only its checksum is needed from here on
  const clean = await pdfFile(drive, a.cleanId, "clean PDF");
  if (plan.sha256Checksum === clean.sha256Checksum) {
    // A repeat of a swap that already landed (the caller timed out): answer with its saved copy, change nothing.
    const mine = (await backups(drive, plan)).filter((b) => b.undoesCurrent && (!a.oldSha || b.sha === a.oldSha))[0];
    if (!mine) throw new Refused("The plan already has exactly this page. Nothing was changed.", 409);
    return { already: true, plan: { name: plan.name, sizeMB: mb(plan.size), sha: plan.sha256Checksum }, oldSha: mine.sha, backup: { id: mine.id, name: mine.name } };
  }
  const want = token(secret, plan, clean), got = String(a.token || "");
  if (got.length !== want.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want))) throw new Refused("The plan or the clean file changed since the preview. Preview again. Nothing was changed.", 409);
  const rp = restoreProblem(plan, clean);
  if (rp) throw new Refused(rp, 409);
  const folder = await dataFolder(drive, plan);
  const newBytes = await bytesOf(drive, clean, "clean PDF");

  const stamp = (now || new Date()).toLocaleString("sv-SE", { timeZone: "America/Denver" }).slice(0, 16).replace(":", ".");
  const stem = String(plan.name || "plan").replace(/\.pdf$/i, "").trim() || "plan";
  const made = await drive.copy(plan.id, { name: `${stem} - page saved before swap ${stamp}.pdf`, parents: [folder.id], appProperties: { fieldinkPlan: plan.id, replacedBy: clean.sha256Checksum, pageSha: plan.sha256Checksum } });
  const back = await holds(drive, made.id, plan.sha256Checksum, "saved copy");
  if (!back) throw new Refused("The saved copy of the old page didn't match it, so the swap stopped. The plan was not changed.", 409);
  if (!(await holds(drive, plan.id, plan.sha256Checksum, "plan"))) throw new Refused("Someone changed the plan's PDF just now, so the swap stopped. The plan was not changed by this.", 409);

  await drive.update(plan.id, newBytes);
  let after = null, why = "What landed in Drive doesn't match the clean file";
  try { after = await holds(drive, plan.id, clean.sha256Checksum, "plan"); } catch (e) { why = `Couldn't check what landed in Drive (${(e && e.message) || "unknown"})`; }
  if (!after) {
    const e = new Error(why);
    e.backup = { id: back.id, name: back.name };
    throw e;
  }
  return { plan: { name: after.name, sizeMB: mb(after.size), sha: clean.sha256Checksum }, oldSha: plan.sha256Checksum, backup: { id: back.id, name: back.name }, restoring: isBackup(clean) || undefined };
}

// The Drive calls the engine needs, on the app's own service account.
function driveCalls() {
  const { google } = require("googleapis");
  const { Readable } = require("stream");
  const d = google.drive({ version: "v3", auth: new google.auth.GoogleAuth({ scopes: ["https://www.googleapis.com/auth/drive"] }) });
  const all = { supportsAllDrives: true };
  return {
    get: async (fileId, fields) => (await d.files.get({ fileId, fields, ...all })).data,
    list: async ({ driveId, q, orderBy, pageSize, fields }) => (await d.files.list({ q, orderBy, pageSize, fields: fields || "files(id,name,parents,modifiedTime)", corpora: "drive", driveId, includeItemsFromAllDrives: true, ...all })).data.files || [],
    download: async (fileId) => new Uint8Array((await d.files.get({ fileId, alt: "media", ...all }, { responseType: "arraybuffer" })).data),
    copy: async (fileId, requestBody) => (await d.files.copy({ fileId, requestBody, fields: "id,name", ...all })).data,
    update: async (fileId, bytes) => (await d.files.update({ fileId, media: { mimeType: "application/pdf", body: Readable.from(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)) }, fields: "id", ...all })).data,
  };
}

async function handle(body, drive, secret, now) {
  const b = body || {}, a = b.args || {};
  const args = { planId: String(a.planId || ""), cleanId: String(a.cleanId || ""), token: String(a.token || ""), oldSha: String(a.oldSha || "") };
  try {
    if (b.action === "page.preview") return { status: 200, body: { ok: true, ...(await preview(drive, secret, args)) } };
    if (b.action === "page.swap") return { status: 200, body: { ok: true, ...(await swap(drive, secret, args, now)) } };
    if (b.action === "page.backups") { const plan = await pdfFile(drive, args.planId, "plan"); return { status: 200, body: { ok: true, plan: { name: plan.name, sha: plan.sha256Checksum }, backups: plan.driveId ? await backups(drive, plan) : [] } }; }
    return { status: 400, body: { ok: false, refused: "Unknown action. The actions are page.preview, page.swap and page.backups." } };
  } catch (e) {
    if (e && e.refused) return { status: e.status, body: { ok: false, refused: e.message } };
    const kept = e && e.backup ? ` The old page is safe in the FieldInk Data folder as "${e.backup.name}".` : "";
    return { status: 502, error: e, body: { ok: false, error: b.action === "page.swap" ? `The swap didn't finish: ${(e && e.message) || "unknown"}.${kept} Run it again with the same preview to check: it never swaps twice.` : `Couldn't read the files: ${(e && e.message) || "unknown"}. Nothing was changed.`, backup: (e && e.backup) || undefined } };
  }
}

const make = ({ functions, SECRET, tokenOk }) => functions
  .runWith({ timeoutSeconds: 540, memory: "4GB", secrets: [SECRET], invoker: "public" })
  .https.onRequest(async (req, res) => {
    if (!tokenOk(req)) { res.status(401).json({ ok: false, error: "unauthorized" }); return; }
    if (req.method !== "POST") { res.status(405).json({ ok: false, error: "POST only" }); return; }
    const out = await handle(req.body, driveCalls(), process.env[SECRET]);
    const b = req.body || {};
    functions.logger[out.error ? "error" : "info"]("duetPlanPage", { action: b.action, by: String(b.by || ""), planId: b.args && b.args.planId, ok: out.body.ok, already: out.body.already || false, refused: out.body.refused || null, error: out.error ? String(out.error.message) : null });
    res.status(out.status).json(out.body);
  });

module.exports = { make, handle, pageShapes, shapeProblem, MAX_BYTES, DATA_FOLDER };
