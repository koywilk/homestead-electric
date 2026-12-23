// functions/planPage.js on made-up plans: a stand-in Drive, no network, no real file.
// Needs pdf-lib (functions/node_modules, or PDF_LIB=<folder>). Without it, says so and passes nothing.
const path = require("path"), Module = require("module"), crypto = require("crypto");
if (process.env.PDF_LIB) { const r = Module._resolveFilename; Module._resolveFilename = (s, ...x) => (s === "pdf-lib" ? r(path.resolve(process.env.PDF_LIB), ...x) : r(s, ...x)); }
const PP = require("../functions/planPage.js");
let lib; try { lib = Module.createRequire(path.join(__dirname, "../functions/x.js"))("pdf-lib"); } catch (e) { console.log("plan-page-test: SKIPPED, pdf-lib isn't installed in functions/"); process.exit(0); }
const { PDFDocument, degrees, PDFName } = lib;
let pass = 0, fail = 0;
const ok = (c, m, x) => { if (c) pass++; else { fail++; console.error("FAIL", m, x === undefined ? "" : JSON.stringify(x)); } };
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const SECRET = "x".repeat(40), DRIVE = "sharedDrive0001";

async function pdf(pages, text) {
  const d = await PDFDocument.create();
  for (const p of pages) { const g = d.addPage([p.w, p.h]); g.drawRectangle({ x: 20, y: 20, width: p.w - 40, height: 40 }); if (text) g.drawRectangle({ x: 100, y: 100, width: text, height: text }); if (p.rot) g.setRotation(degrees(p.rot)); if (p.crop) g.setCropBox(...p.crop); if (p.uu) g.node.set(PDFName.of("UserUnit"), d.context.obj(p.uu)); }
  return d.save();
}
function world(o = {}) {
  const files = new Map(), log = [];
  let n = 0;
  const put = (f) => { files.set(f.id, { mimeType: "application/pdf", trashed: false, driveId: DRIVE, parents: ["plans00000001"], modifiedTime: new Date(1.7e12 + ++n * 1000).toISOString(), createdTime: new Date(1.7e12 + n * 1000).toISOString(), capabilities: { canModifyContent: true, canCopy: true }, ...f }); return f.id; };
  // o.noSum: Drive gives no checksum for these files (all of them when true), as it does for a file made through the
  // Google Drive connector. o.md5: it gives the md5 though. o.noRev: no revision id either.
  const bare = (id) => o.noSum === true || (Array.isArray(o.noSum) && o.noSum.includes(id));
  const view = (f) => { const { bytes, ...x } = f; if (!bytes) return { ...x }; const h = sha(bytes); return { ...x, size: String(bytes.byteLength), ...(bare(f.id) ? {} : { sha256Checksum: h }), ...(o.md5 ? { md5Checksum: crypto.createHash("md5").update(bytes).digest("hex") } : {}), ...(o.noRev ? {} : { headRevisionId: "rev" + h.slice(0, 20) }) }; };
  put({ id: "dataFolderOLD1", name: "FieldInk Data", mimeType: "application/vnd.google-apps.folder" });
  put({ id: "oldsave0000001", name: "zzz.fieldink.json", mimeType: "application/json", parents: ["dataFolderOLD1"] });
  put({ id: "dataFolderNEW1", name: "FieldInk Data", mimeType: "application/vnd.google-apps.folder" });
  put({ id: "newsave0000001", name: "yyy.fieldink.json", mimeType: "application/json", parents: ["dataFolderNEW1"] });
  const drive = {
    get: async (id) => { const f = files.get(id); if (!f) { const e = new Error("nf"); e.code = 404; throw e; } return view(f); },
    list: async ({ q, driveId }) => {
      if (driveId !== DRIVE) throw new Error("wrong drive");
      const nm = (/name='([^']*)'/.exec(q) || [])[1], par = (/^'([^']*)' in parents/.exec(q) || [])[1], app = (/value='([^']*)'/.exec(q) || [])[1], mt = (/mimeType='([^']*)'/.exec(q) || [])[1];
      return [...files.values()].filter((f) => !f.trashed && f.driveId === driveId && (!nm || f.name === nm) && (!par || f.parents[0] === par) && (!mt || f.mimeType === mt) && (!app || (f.appProperties || {}).fieldinkPlan === app)).sort((a, b) => (a.modifiedTime < b.modifiedTime ? 1 : -1)).map(view);
    },
    download: async (id) => { log.push(["download", id]); const b = new Uint8Array(files.get(id).bytes); if (o.onDownload) return (await o.onDownload(id, b, files.get(id))) || b; return b; },
    copy: async (id, body) => { log.push(["copy", id]); if (o.copyFails) throw new Error("copy failed"); const nid = "copy" + String(++n).padStart(10, "0"); put({ ...files.get(id), ...body, id: nid, createdTime: undefined, bytes: o.badCopy ? new Uint8Array([1, 2]) : new Uint8Array(files.get(id).bytes) }); files.get(nid).createdTime = files.get(nid).modifiedTime; if (o.raceAfterCopy) files.get(id).bytes = o.raceAfterCopy; return { id: nid }; },
    update: async (id, b) => { log.push(["update", id]); if (o.updateFails) throw new Error("net"); files.get(id).bytes = o.garbles ? new Uint8Array([9]) : new Uint8Array(b); if (o.updateTimesOut) { o.updateTimesOut = false; throw new Error("socket hang up"); } return { id }; },
  };
  return { files, log, put, drive, call: (action, args) => PP.handle({ action, by: "t", args }, drive, SECRET, new Date("2026-12-23T18:05:00Z")) };
}
const A = [{ w: 2592, h: 1728 }, { w: 1728, h: 2592, rot: 90 }];

(async () => {
  const oldB = await pdf(A, 300), cleanB = await pdf(A);
  const fresh = (o) => { const w = world(o); w.put({ id: "plan0000000001", name: "Made Up Electrical.pdf", bytes: oldB }); w.put({ id: "clean000000001", name: "clean.pdf", bytes: cleanB }); return w; };
  const P = { planId: "plan0000000001", cleanId: "clean000000001" };
  const writes = (w) => w.log.filter((x) => x[0] !== "download").map((x) => x[0]).join();

  { // the whole trip: preview, swap, repeat, undo, redo
    const w = fresh(); const pv = await w.call("page.preview", P);
    ok(pv.status === 200 && pv.body.pages === 2 && pv.body.token.length === 64, "preview passes", pv.body);
    ok(writes(w) === "", "preview writes nothing");
    const sw = await w.call("page.swap", { ...P, token: pv.body.token });
    ok(sw.status === 200 && sw.body.oldSha === sha(oldB) && sw.body.plan.sha === sha(cleanB), "swap lands", sw.body);
    ok(writes(w) === "copy,update", "the copy is saved before the change", w.log);
    const f = w.files.get(P.planId), b = w.files.get(sw.body.backup.id);
    ok(sha(f.bytes) === sha(cleanB) && f.name === "Made Up Electrical.pdf" && f.parents[0] === "plans00000001", "same file id, name and folder, new page");
    ok(sha(b.bytes) === sha(oldB) && b.parents[0] === "dataFolderNEW1" && /page saved before swap 2026-12-23 11\.05\.pdf$/.test(b.name), "old page kept in the live FieldInk Data folder", b.name);
    ok(sha(w.files.get(P.cleanId).bytes) === sha(cleanB), "the clean file is left alone");
    const rep = await w.call("page.swap", { ...P, token: pv.body.token });
    ok(rep.status === 200 && rep.body.already && rep.body.backup.id === sw.body.backup.id && rep.body.oldSha === sha(oldB) && writes(w) === "copy,update", "a repeat changes nothing and finds the same copy", rep.body);
    const bs = await w.call("page.backups", { planId: P.planId });
    ok(bs.body.backups.length === 1 && bs.body.backups[0].undoesCurrent, "the copy is listed as the undo", bs.body);
    const U = { planId: P.planId, cleanId: sw.body.backup.id };
    const up = await w.call("page.preview", U); ok(up.status === 200 && up.body.restoring === true, "undo previews", up.body);
    const un = await w.call("page.swap", { ...U, token: up.body.token });
    ok(un.status === 200 && sha(w.files.get(P.planId).bytes) === sha(oldB), "undo puts the exact old page back", un.body);
    ok(w.files.has(sw.body.backup.id) && w.files.has(un.body.backup.id), "both pages are still saved after the undo");
    const bs2 = await w.call("page.backups", { planId: P.planId }); const redo = bs2.body.backups.find((x) => x.undoesCurrent);
    ok(redo && redo.sha === sha(cleanB), "the undo can be undone");
    ok(![...w.log].some((x) => /delete|trash/.test(x[0])), "nothing is ever deleted");
  }
  { // refusals, none of which writes
    const w = fresh(); const no = async (bytes, re, m) => { const id = w.put({ id: "bad" + String(Math.random()).slice(2, 14).padEnd(12, "0"), name: "b.pdf", bytes }); const r = await w.call("page.preview", { planId: P.planId, cleanId: id }); ok(r.body.ok === false && re.test(r.body.refused), m, r.body); };
    await no(await pdf([A[0]]), /page count differs: the plan has 2, the clean file has 1/i, "fewer pages");
    await no(await pdf([...A, A[0]]), /page count/i, "more pages");
    await no(await pdf([{ w: 2592, h: 1700 }, A[1]]), /page 1 is 2592 x 1700/, "a different size");
    await no(await pdf([A[0], { w: 1728, h: 2592 }]), /page 2/, "a lost turn (rotation) is a different size");
    await no(await pdf([{ w: 2592, h: 1728, rot: 180 }, A[1]]), /turned 180/, "an upside-down page");
    await no(await pdf([{ ...A[0], crop: [100, 100, 2000, 1500] }, A[1]]), /page 1 is 2000 x 1500/, "a cropped page");
    await no(await pdf([{ ...A[0], uu: 2 }, A[1]]), /page 1 is 5184/, "a page with a bigger unit");
    await no(new Uint8Array(Buffer.from("not a pdf at all, sorry")), /can't be read/, "a damaged file");
    await no(new Uint8Array(oldB), /already has exactly this page/, "the same file again");
    let r = await w.call("page.preview", { planId: P.planId, cleanId: P.planId }); ok(/same file/.test(r.body.refused), "itself");
    w.put({ id: "png00000000001", name: "x.png", mimeType: "image/png", bytes: new Uint8Array([1]) }); r = await w.call("page.preview", { planId: P.planId, cleanId: "png00000000001" }); ok(/isn't a PDF/.test(r.body.refused), "a picture");
    r = await w.call("page.preview", { planId: P.planId, cleanId: "nothere0000001" }); ok(/Shared Drive/.test(r.body.refused), "a file the app can't open");
    w.files.get(P.cleanId).size = 1; const real = w.drive.get; w.drive.get = async (id) => ({ ...(await real(id)), ...(id === P.cleanId ? { size: String(PP.MAX_BYTES + 1) } : {}) }); r = await w.call("page.preview", P); ok(/250 MB/.test(r.body.refused), "over the size limit", r.body); w.drive.get = real;
    w.files.get(P.planId).capabilities = { canModifyContent: false, canCopy: true }; r = await w.call("page.preview", P); ok(/isn't allowed/.test(r.body.refused), "a file the app may not change"); w.files.get(P.planId).capabilities = { canModifyContent: true, canCopy: true };
    w.files.get(P.planId).driveId = undefined; r = await w.call("page.preview", P); ok(/Shared Drive/.test(r.body.refused), "a plan off the Shared Drive"); w.files.get(P.planId).driveId = DRIVE;
    r = await w.call("page.swap", { ...P, token: "0".repeat(64) }); ok(r.status === 409 && /Preview again/.test(r.body.refused), "no swap without a preview");
    r = await w.call("page.delete", P); ok(r.status === 400, "no other action");
    ok(writes(w) === "", "no refusal wrote anything", w.log);
  }
  { // small rounding is fine
    const w = fresh(); w.put({ id: "round000000001", name: "r.pdf", bytes: await pdf([{ w: 2592.3, h: 1727.8 }, A[1]]) });
    const r = await w.call("page.preview", { planId: P.planId, cleanId: "round000000001" }); ok(r.body.ok, "half a point of rounding passes", r.body);
  }
  { // changed since the preview, on either side
    for (const id of [P.planId, P.cleanId]) { const w = fresh(); const pv = await w.call("page.preview", P); w.files.get(id).bytes = await pdf(A, 77); const r = await w.call("page.swap", { ...P, token: pv.body.token }); ok(r.status === 409 && writes(w) === "", "a file changed since the preview stops the swap", r.body); }
  }
  { // failures part way
    const go = async (o) => { const w = fresh(o); const pv = await w.call("page.preview", P); const r = await w.call("page.swap", { ...P, token: pv.body.token }); return { w, pv, r }; };
    let x = await go({ copyFails: true }); ok(x.r.status === 502 && sha(x.w.files.get(P.planId).bytes) === sha(oldB), "no copy, no swap");
    x = await go({ badCopy: true }); ok(x.r.status === 409 && writes(x.w) === "copy" && sha(x.w.files.get(P.planId).bytes) === sha(oldB), "a bad copy stops it", x.r.body);
    const newer = await pdf(A, 55); x = await go({ raceAfterCopy: newer }); ok(x.r.status === 409 && sha(x.w.files.get(P.planId).bytes) === sha(newer), "someone else's upload in between wins", x.r.body);
    x = await go({ updateFails: true }); ok(x.r.status === 502 && sha(x.w.files.get(P.planId).bytes) === sha(oldB), "a failed upload leaves the old page");
    x = await go({ garbles: true }); ok(x.r.status === 502 && /safe in the FieldInk Data folder/.test(x.r.body.error) && x.r.body.backup.id, "a garbled upload says where the old page is", x.r.body);
    x = await go({ updateTimesOut: true }); ok(x.r.status === 502, "a dropped answer is an error"); const rr = await x.w.call("page.swap", { ...P, token: x.pv.body.token }); ok(rr.body.already && rr.body.backup.id, "and running it again finds it done", rr.body);
  }
  { // an undo never drops newer work, and never crosses plans
    const w = fresh(); const pv = await w.call("page.preview", P); const sw = await w.call("page.swap", { ...P, token: pv.body.token });
    w.put({ id: "plan0000000002", name: "Other.pdf", bytes: await pdf(A, 10) });
    let r = await w.call("page.preview", { planId: "plan0000000002", cleanId: sw.body.backup.id }); ok(/different plan/.test(r.body.refused), "a copy only goes back on its own plan", r.body);
    w.files.get(P.planId).bytes = await pdf(A, 123); r = await w.call("page.preview", { planId: P.planId, cleanId: sw.body.backup.id }); ok(/changed again after that swap/.test(r.body.refused), "a newer revision blocks the undo", r.body);
  }
  { // the plan's own save decides which FieldInk Data folder; none at all refuses
    const w = fresh(); w.put({ id: "sidecar0000001", name: P.planId + ".fieldink.json", mimeType: "application/json", parents: ["dataFolderOLD1"] });
    const pv = await w.call("page.preview", P); const sw = await w.call("page.swap", { ...P, token: pv.body.token }); ok(w.files.get(sw.body.backup.id).parents[0] === "dataFolderOLD1", "goes beside the plan's own save");
    const w2 = fresh(); for (const f of w2.files.values()) if (f.name === "FieldInk Data") f.trashed = true; const r = await w2.call("page.preview", P); ok(/no safe place/.test(r.body.refused), "nowhere safe, no swap", r.body);
  }
  // Dec 23 2026 (the Cox clean plan): Drive never gives a checksum for a file made through the Google Drive connector.
  for (const [name, o] of [["the clean file has no checksum", { noSum: [P.cleanId] }], ["no file has one", { noSum: true }], ["no checksum, no revision id", { noSum: true, noRev: true }], ["only an md5", { noSum: true, md5: true }]]) {
    const w = fresh(o); const pv = await w.call("page.preview", P);
    ok(pv.status === 200 && pv.body.clean.sha === sha(cleanB) && pv.body.plan.sha === sha(oldB) && writes(w) === "", `${name}: previews, writes nothing`, pv.body);
    const sw = await w.call("page.swap", { ...P, token: pv.body.token });
    ok(sw.status === 200 && sw.body.oldSha === sha(oldB) && sw.body.plan.sha === sha(cleanB) && writes(w) === "copy,update" && sha(w.files.get(P.planId).bytes) === sha(cleanB), `${name}: swaps, copy first`, sw.body);
    if (sw.status !== 200) continue;
    const rep = await w.call("page.swap", { ...P, token: pv.body.token, oldSha: sha(oldB) });
    ok(rep.body.already && rep.body.oldSha === sha(oldB) && rep.body.backup.id === sw.body.backup.id && writes(w) === "copy,update", `${name}: a repeat changes nothing`, rep.body);
    const bk = (await w.call("page.backups", { planId: P.planId })).body.backups;
    ok(bk.length === 1 && bk[0].undoesCurrent && bk[0].sha === sha(oldB), `${name}: the saved page is listed with its checksum`, bk);
    const U = { planId: P.planId, cleanId: sw.body.backup.id }, up = await w.call("page.preview", U), un = await w.call("page.swap", { ...U, token: up.body.token });
    ok(un.status === 200 && un.body.restoring && sha(w.files.get(P.planId).bytes) === sha(oldB), `${name}: undo puts the exact page back`, un.body);
    ok((await w.call("page.preview", { planId: P.planId, cleanId: P.cleanId })).body.ok, `${name}: and it can be swapped again`);
  }
  { // every check still holds without Drive's checksum
    const other = await pdf(A, 77), same = new Uint8Array(cleanB); same[same.length - 40] ^= 1;   // same length, one byte different
    for (const noSum of [[P.cleanId], true]) for (const [id, bytes, m] of [[P.planId, other, "the plan"], [P.cleanId, other, "the clean file"], [P.cleanId, same, "the clean file, same size"]]) {
      const w = fresh({ noSum, noRev: true }); const pv = await w.call("page.preview", P); w.files.get(id).bytes = bytes;
      const r = await w.call("page.swap", { ...P, token: pv.body.token }); ok(pv.body.ok && r.status === 409 && writes(w) === "", `${m} changed since the preview stops the swap (no checksum)`, r.body);
    }
    for (const id of [P.planId, P.cleanId]) for (const noSum of [false, true]) {
      const w = fresh({ noSum, onDownload: (got, b) => (got === id ? b.slice(0, b.length - 500) : b) }); const r = await w.call("page.preview", P);
      ok(r.body.ok === false && /cut off|changed while/.test(r.body.refused || "") && writes(w) === "", `a cut-off download is refused (checksum: ${!noSum})`, r.body);
    }
    { let on = false; const w = fresh({ noSum: true, onDownload: (got, b) => (on && got === P.cleanId ? b.slice(0, b.length - 500) : b) }); const pv = await w.call("page.preview", P); on = true; const r = await w.call("page.swap", { ...P, token: pv.body.token }); ok(pv.body.ok && r.status === 409 && writes(w) === "", "a download cut off at the swap changes nothing", r.body); }
    { const w = fresh({ noSum: true, md5: true, onDownload: (got, b) => { if (got === P.cleanId) { b = new Uint8Array(b); b[b.length - 40] ^= 1; } return b; } }); const r = await w.call("page.preview", P); ok(r.body.ok === false && /cut off|damaged/.test(r.body.refused || ""), "a damaged download is caught by Drive's md5", r.body); }
    { const w = fresh({ noSum: [P.cleanId], onDownload: (got, b, f) => { if (got === P.cleanId) f.bytes = other; return b; } }); const r = await w.call("page.preview", P); ok(r.status === 409 && /changed while/.test(r.body.refused), "a file replaced while it's being read is refused", r.body); }
    const go = async (o) => { const w = fresh({ noSum: true, noRev: true, ...o }); const pv = await w.call("page.preview", P); const r = await w.call("page.swap", { ...P, token: pv.body.token }); return { w, pv, r }; };
    let x = await go({ badCopy: true }); ok(x.r.status === 409 && writes(x.w) === "copy" && sha(x.w.files.get(P.planId).bytes) === sha(oldB), "a bad copy stops it (no checksum)", x.r.body);
    x = await go({ raceAfterCopy: other }); ok(x.r.status === 409 && writes(x.w) === "copy" && sha(x.w.files.get(P.planId).bytes) === sha(other), "someone else's upload in between wins (no checksum)", x.r.body);
    x = await go({ garbles: true }); ok(x.r.status === 502 && /safe in the FieldInk Data folder/.test(x.r.body.error) && x.r.body.backup.id, "a garbled upload says where the old page is (no checksum)", x.r.body);
    x = await go({ updateTimesOut: true }); ok(x.r.status === 502, "a dropped answer is an error (no checksum)"); const rr = await x.w.call("page.swap", { ...P, token: x.pv.body.token, oldSha: sha(oldB) }); ok(rr.body.already && writes(x.w) === "copy,update", "and running it again finds it done (no checksum)", rr.body);
    { let landed = false; const w = fresh({ noSum: true, onDownload: (got) => { if (got === P.planId && landed) throw new Error("net"); } }); const up = w.drive.update; w.drive.update = async (...a) => { const r = await up(...a); landed = true; return r; }; const pv = await w.call("page.preview", P); const r = await w.call("page.swap", { ...P, token: pv.body.token }); ok(r.status === 502 && r.body.backup && r.body.backup.id, "a check that fails after the swap still says where the old page is", r.body); }
    { const w = fresh({ noSum: true }); const pv = await w.call("page.preview", P); const sw = await w.call("page.swap", { ...P, token: pv.body.token }); if (sw.body.ok) w.files.get(sw.body.backup.id).bytes = other; const r = sw.body.ok ? await w.call("page.preview", { planId: P.planId, cleanId: sw.body.backup.id }) : sw; ok(r.body.ok === false && /isn't the page/.test(r.body.refused || ""), "a saved copy somebody changed never goes back on the plan", r.body); }
  }
  console.log(`plan-page-test: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
