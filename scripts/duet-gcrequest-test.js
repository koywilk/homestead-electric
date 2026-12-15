#!/usr/bin/env node
/* duet-gcrequest-test.js — Duet saves a job's GC request (duetApi gcRequest.add, connector cc_add_gc_request,
 * Koy 2026-12-15). Drives functions/duetWrites/gcRequest.js + api.js against a fake Firestore holding a
 * real-shaped job, and checks the write is the GC request box's own (src/upcomingModel.js requestPatch +
 * withGcStatus, read from src/ so a drift in the functions copy shows): data.gcRequest replaced, one dated
 * "request" line on gcLog, the status update set with statusUpdateAuto (no push), the day in Mountain time
 * even at 9 PM Denver (UTC next day); "asap" = today + " (ASAP)"; not ready needs a pushback; preview reads and
 * writes nothing; a repeat of the current request is a noop; the audit carries every field before / after and
 * undo.apply puts the job back. No Firebase import. Runs in the prebuild chain.
 */
"use strict";
const assert = require("assert");
const path = require("path");
const root = path.join(__dirname, "..");
const GR = require(path.join(root, "functions", "duetWrites", "gcRequest.js"));
const api = require(path.join(root, "functions", "duetWrites", "api.js"));
const UM = require(path.join(root, "src", "upcomingModel.js"));

let n = 0;
const ok = async (name, fn) => { await fn(); n++; console.log("ok   " + name); };
let NOW = "2026-12-16T04:10:00.000Z";   // 9:10 PM Mountain on 12/15: the UTC day is already 12/16
let TODAY = "2026-12-15";
const USERS = [{ id: 1, name: "Koy", title: "office", access: "admin" }];
const OLD_REQ = { askedAt: "2026-12-01T17:00:00.000Z", by: "Koy", what: "Floor outlets", wantsOn: "2026-12-29", ready: "ready", pushback: "" };
const OLD_LOG = [{ id: "g1", at: "2026-12-01T17:00:00.000Z", by: "Koy", kind: "request", text: "Floor outlets, wants us 12/29 · Ready", src: "app" }];
const JOB = { id: "1797351310215", data: { name: "Jones Residence - Alpine", simproNo: "3272", archived: false, deleted: false, gcRequest: OLD_REQ, gcLog: OLD_LOG,
  statusUpdate: "12/10 · Rough walk done", statusUpdateBy: "Keegan", statusUpdateAt: "2026-12-10T18:00:00.000Z", statusUpdateHistory: [{ text: "12/10 · Rough walk done", by: "Keegan", at: "2026-12-10T18:00:00.000Z" }] } };
const BARE = { id: "1797351310216", data: { name: "Mangum Residence", archived: false } };
const clone = (x) => JSON.parse(JSON.stringify(x));
const ctx = (job) => ({ nowIso: NOW, todayYmd: TODAY, users: USERS, tz: "America/Denver", job: job === undefined ? clone(JOB) : job });

function fakeIo(docs) {
  const log = [], store = clone(docs);
  const ref = (coll, id) => ({ coll, id, path: coll + "/" + id });
  const setPath = (obj, dotted, v) => { const parts = dotted.split("."); let cur = obj; for (let i = 0; i < parts.length - 1; i++) { if (!cur[parts[i]] || typeof cur[parts[i]] !== "object") cur[parts[i]] = {}; cur = cur[parts[i]]; } if (v && v.__delete) delete cur[parts[parts.length - 1]]; else cur[parts[parts.length - 1]] = v; };
  const tx = {
    get: async (r) => { log.push(["get", r.path]); const d = store[r.path]; return { exists: !!d, data: () => d }; },
    update: (r, d) => { log.push(["update", r.path, d]); const cur = clone(store[r.path]); Object.keys(d).forEach(k => setPath(cur, k, d[k])); store[r.path] = cur; },
    set: (r, d) => { log.push(["set", r.path, d]); store[r.path] = d; },
    create: (r, d) => { log.push(["create", r.path]); store[r.path] = d; },
    delete: () => { throw new Error("no deletes"); },
  };
  return {
    log, store, nowIso: () => NOW, todayYmd: () => TODAY, rand: () => "abcde", tz: "America/Denver",
    getAudit: async (id) => store["duet_writes/" + id] || null, countRecent: async () => 0, recentActions: async () => [],
    getJob: async () => null, getUsers: async () => USERS, openNeeds: async () => [], runTx: async (fn) => fn(tx),
    jobRef: (id) => ref("jobs", id), auditRef: (id) => ref("duet_writes", id), needRef: (id) => ref("needs", id),
    anyRef: (c, id) => ref(c, id), settingsRef: (id) => ref("settings", id),
    arrayUnion: (...x) => ({ __arrayUnion: x }), serverTimestamp: () => ({ __serverTimestamp: true }), deleteField: () => ({ __delete: true }),
  };
}
const DOC = (j) => ({ data: clone(j.data), updated_at: "2026-12-15T15:00:00.000Z", saved_by: "Keegan", app_build: 804, w: "804.abc" });
const RID = "55555555-5555-4555-8555-555555555555", RID2 = "66666666-6666-4666-8666-666666666666";

(async () => {
  await ok("functions/upcomingModel.js is the byte copy of src/ (job-notes-sync)", () => {
    const fs = require("fs");
    assert.ok(fs.readFileSync(path.join(root, "src", "upcomingModel.js")).equals(fs.readFileSync(path.join(root, "functions", "upcomingModel.js"))));
  });

  await ok("a dated request: the box's requestPatch + status update, day in Mountain time", () => {
    const p = GR.planAddGcRequest({ what: "Floor outlets in the great room", wantsOn: "2026-12-28", ready: "ready" }, ctx());
    assert.ok(!p.refused, p.refused);
    const want = UM.requestPatch(JOB.data, { what: "Floor outlets in the great room", wantsOn: "2026-12-28", ready: "ready", pushback: "", by: "Koy", src: "app", now: new Date(NOW) });
    assert.deepStrictEqual(p.fields.gcRequest, want.gcRequest);
    assert.strictEqual(p.fields.gcLog.length, 2); assert.deepStrictEqual(p.fields.gcLog[0], OLD_LOG[0]);
    const e = p.fields.gcLog[1];
    assert.strictEqual(e.kind, "request"); assert.strictEqual(e.text, "Floor outlets in the great room, wants us 12/28 · Ready"); assert.strictEqual(e.by, "Koy"); assert.strictEqual(e.src, "app"); assert.strictEqual(e.at, NOW);
    assert.strictEqual(p.fields.statusUpdate, "12/15 · GC request: Floor outlets in the great room, wants us 12/28 · Ready", "Mountain day, not the UTC 12/16");
    assert.strictEqual(p.fields.statusUpdateAuto, p.fields.statusUpdate, "no Status Update push (onJobUpdate skips auto text)");
    assert.strictEqual(p.fields.statusUpdateBy, "Koy"); assert.strictEqual(p.fields.statusUpdateHistory.length, 2);
    assert.deepStrictEqual(Object.keys(p.fields).sort(), GR.FIELDS.slice().sort());
    assert.ok(!Object.keys(p.fields).some(k => /Status$|Stage$|ProjectedStart|StartConfirmed|simpro/i.test(k)), "no status, stage, start or Simpro field");
    assert.deepStrictEqual(p.before.gcRequest, OLD_REQ); assert.strictEqual(p.result.replaces.what, "Floor outlets");
  });

  await ok("asap = today's Mountain date and (ASAP) on what; a job with no request or log", () => {
    const p = GR.planAddGcRequest({ what: "Radiant floor heat", wantsOn: "ASAP", ready: "ready" }, ctx(clone(BARE)));
    assert.strictEqual(p.fields.gcRequest.what, "Radiant floor heat (ASAP)"); assert.strictEqual(p.fields.gcRequest.wantsOn, "2026-12-15");
    assert.strictEqual(p.fields.gcLog.length, 1); assert.strictEqual(p.before.gcRequest, null); assert.strictEqual(p.before.gcLog, null); assert.strictEqual(p.result.replaces, null);
    assert.strictEqual(p.result.asap, true);
    assert.strictEqual(GR.planAddGcRequest({ what: "Punch list ASAP", wantsOn: "asap", ready: "ready" }, ctx(clone(BARE))).fields.gcRequest.what, "Punch list ASAP", "no double ASAP");
  });

  await ok("refusals: what, date, ready, not ready without pushback, archived job", () => {
    assert.match(GR.planAddGcRequest({ wantsOn: "asap", ready: "ready" }, ctx()).refused, /what/);
    assert.match(GR.planAddGcRequest({ what: "x", wantsOn: "12/28/2026", ready: "ready" }, ctx()).refused, /YYYY-MM-DD/);
    assert.match(GR.planAddGcRequest({ what: "x", wantsOn: "2026-12-28" }, ctx()).refused, /ready/);
    assert.match(GR.planAddGcRequest({ what: "x", wantsOn: "2026-12-28", ready: "not_ready" }, ctx()).refused, /pushback/);
    const nr = GR.planAddGcRequest({ what: "x", wantsOn: "2026-12-28", ready: "not_ready", pushback: "Framing not done" }, ctx());
    assert.strictEqual(nr.fields.gcRequest.pushback, "Framing not done"); assert.match(nr.fields.gcLog[1].text, /Not ready, pushing back: Framing not done/);
    assert.match(GR.planAddGcRequest({ what: "x", wantsOn: "asap", ready: "ready" }, ctx({ id: "1", data: { name: "Old", archived: true } })).refused, /archived/);
    assert.match(GR.planAddGcRequest({ what: { a: 1 }, wantsOn: "asap", ready: "ready" }, ctx()).refused, /text/);
  });

  await ok("the same request again is a noop", () => {
    const p = GR.planAddGcRequest({ what: "Floor outlets", wantsOn: "2026-12-29", ready: "ready" }, ctx());
    assert.strictEqual(p.noop, true);
  });

  await ok("api: preview reads and writes nothing (no audit)", async () => {
    const io = fakeIo({ ["jobs/" + JOB.id]: DOC(JOB) });
    const r = await api.handle({ requestId: RID, action: "gcRequest.add", email: "k", args: { jobId: JOB.id, what: "Radiant floor heat", wantsOn: "asap", ready: "ready", preview: true } }, io);
    assert.strictEqual(r.status, 200); assert.strictEqual(r.body.preview, true); assert.strictEqual(r.body.wrote, false);
    assert.strictEqual(r.body.jobName, "Jones Residence - Alpine"); assert.strictEqual(r.body.gcRequest.what, "Radiant floor heat (ASAP)");
    assert.ok(!io.log.some(x => x[0] === "update" || x[0] === "set" || x[0] === "create"), "nothing written");
    const r404 = await api.handle({ requestId: RID2, action: "gcRequest.add", email: "k", args: { jobId: "1797351319999", what: "x", wantsOn: "asap", ready: "ready", preview: true } }, io);
    assert.strictEqual(r404.status, 404);
  });

  await ok("api: the write is one job update with the envelope + the audit in the same transaction; undo puts it back", async () => {
    const io = fakeIo({ ["jobs/" + JOB.id]: DOC(JOB) });
    const r = await api.handle({ requestId: RID, action: "gcRequest.add", email: "k", args: { jobId: JOB.id, what: "Radiant floor heat", wantsOn: "asap", ready: "ready" } }, io);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body)); assert.strictEqual(r.body.ok, true);
    const ups = io.log.filter(x => x[0] === "update");
    assert.strictEqual(ups.length, 1);
    const upd = ups[0][2];
    assert.deepStrictEqual(Object.keys(upd).filter(k => k.startsWith("data.")).sort(), GR.FIELDS.map(k => "data." + k).sort());
    assert.strictEqual(upd.saved_by, "Duet (Koy)"); assert.ok(upd.updated_at > "2026-12-15T15:00:00.000Z");
    const audit = io.store["duet_writes/" + RID];
    assert.ok(audit && audit.ok === true); assert.deepStrictEqual(audit.before.gcRequest, OLD_REQ); assert.strictEqual(audit.after.gcRequest.what, "Radiant floor heat (ASAP)");
    const live = io.store["jobs/" + JOB.id].data;
    assert.strictEqual(live.gcRequest.what, "Radiant floor heat (ASAP)"); assert.strictEqual(live.gcLog.length, 2);
    // replay of the same requestId writes nothing new
    const again = await api.handle({ requestId: RID, action: "gcRequest.add", email: "k", args: { jobId: JOB.id, what: "Radiant floor heat", wantsOn: "asap", ready: "ready" } }, io);
    assert.strictEqual(again.body.replayed, true); assert.strictEqual(io.log.filter(x => x[0] === "update").length, 1);
    // undo
    const u = await api.handle({ requestId: RID2, action: "undo.apply", email: "k", args: { requestId: RID } }, io);
    assert.strictEqual(u.status, 200, JSON.stringify(u.body));
    const back = io.store["jobs/" + JOB.id].data;
    assert.deepStrictEqual(back.gcRequest, OLD_REQ); assert.deepStrictEqual(back.gcLog, OLD_LOG);
    assert.strictEqual(back.statusUpdate, JOB.data.statusUpdate); assert.ok(!("statusUpdateAuto" in back) || back.statusUpdateAuto == null);
  });

  console.log(`\nduet-gcrequest-test: ${n} checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });
