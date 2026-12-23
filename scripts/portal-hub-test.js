// v816 Portals hub — the pure helpers in functions/portalHub.js (server) and the
// dashboard's own helpers in src/App.js between the "Portals hub helpers" markers.
"use strict";
const fs = require("fs"), vm = require("vm"), path = require("path"), assert = require("assert");
const H = require(path.join(__dirname, "..", "functions", "portalHub.js"));
const deq = (x, y) => assert.strictEqual(JSON.stringify(x), JSON.stringify(y));
let n = 0; const ok = (m) => { n++; console.log("  ok  " + m); };
console.log("── portals hub ──");

// timeMs: Resend's created_at and ISO
assert.strictEqual(H.timeMs("2026-12-18 17:15:15.562+00"), Date.parse("2026-12-18T17:15:15.562Z")); ok("Resend created_at parses as UTC");
assert.strictEqual(H.timeMs("2026-12-18T17:15:15.562Z"), Date.parse("2026-12-18T17:15:15.562Z")); ok("ISO parses");
assert.strictEqual(H.timeMs(""), 0); assert.strictEqual(H.timeMs("nope"), 0); ok("empty / bad = 0");

// isOurs / kindOf
assert.ok(H.isOurs("Koy@HomesteadElectric.net")); assert.ok(H.isOurs("updates@homesteadelectric.cc")); assert.ok(!H.isOurs("kace@rakkconstruction.com")); ok("our domains");
assert.strictEqual(H.kindOf("Rakk Construction — 3 things need you"), "daily");
assert.strictEqual(H.kindOf("Robison Build Co — 1 thing needs you"), "daily");
assert.strictEqual(H.kindOf("CopperHAUS — updates on your projects today"), "daily");
assert.strictEqual(H.kindOf("CopperHAUS — your projects with Homestead Electric"), "daily");
assert.strictEqual(H.kindOf("EBuilders — your jobs today"), "daily"); ok("daily subjects");
assert.strictEqual(H.kindOf("Mark Wintzer Company × Homestead Electric — your job portal"), "invite");
assert.strictEqual(H.kindOf("CopperHAUS × Homestead Electric — your design portal"), "invite"); ok("invites");
assert.strictEqual(H.kindOf("[SOAK → x@y.com] Harwood — 2 things need you"), "test");
assert.strictEqual(H.kindOf("[TEST] Bonfire Construction × Homestead Electric — your job portal"), "test"); ok("tests and soaks");
assert.strictEqual(H.kindOf("Koplin Residence - Mapleton — return trip scheduled"), "alert");
assert.strictEqual(H.kindOf("400A Meter - 12/16/26 — new date"), "alert"); ok("job alerts");
assert.strictEqual(H.kindOf("Margin Watch: 1291 Ashcraft (Dec 17)"), "margin");
assert.strictEqual(H.kindOf("Daily job updates: Thursday, Dec 17 (4 jobs with news)"), "office"); ok("internal mail");

// contactIndex / emailRow
const links = [
  { token: "t1", label: "Rakk Construction", contacts: [{ name: "Kace", emailAddr: "Kace@RakkConstruction.com" }] },
  { token: "t2", label: "CopperHAUS", audience: "designer", contacts: [{ name: "Janell", emailAddr: "janell@copperhausdesign.com" }, { name: "Penny", emailAddr: "penny@copperhausdesign.com" }] },
  { token: "t3", label: "Old", revoked: true, contacts: [{ name: "Gone", emailAddr: "gone@old.com" }] },
];
const idx = H.contactIndex(links);
assert.strictEqual(idx.size, 3); assert.ok(!idx.has("gone@old.com")); ok("revoked links don't index");
let r = H.emailRow({ id: "e1", to: ["kace@rakkconstruction.com"], subject: "Koplin Residence - Mapleton — return trip scheduled", created_at: "2026-12-18 17:15:15.283+00", last_event: "delivered" }, idx);
deq([r.label, r.names, r.group, r.kind, r.event, r.token], ["Rakk Construction", ["Kace"], "outside", "alert", "delivered", "t1"]); ok("outside email names the company and person");
r = H.emailRow({ id: "e2", to: ["koy@homesteadelectric.net", "josh@homesteadelectric.net"], subject: "Margin Watch: 1291 Ashcraft (Dec 17)", created_at: "2026-12-17 21:00:34+00", last_event: "delivered" }, idx);
deq([r.group, r.label, r.count], ["team", "Homestead team", 2]); ok("team email");
r = H.emailRow({ id: "e3", to: ["someone@newgc.com"], subject: "Hi", last_event: "bounced" }, idx);
deq([r.group, r.label, r.event], ["outside", "newgc.com", "bounced"]); ok("unknown outside address shows its domain");
r = H.emailRow({ id: "e4", to: ["koy@homesteadelectric.net"], subject: "[SOAK → kace@rakk.com] Rakk — 1 thing needs you" }, idx);
deq([r.group, r.event], ["test", "sent"]); ok("soak copies are tests; no event = sent");

// duplicateIds
const rows = [
  H.emailRow({ id: "a", to: ["kace@rakkconstruction.com"], subject: "X — return trip scheduled", created_at: "2026-12-18 17:15:15.283+00" }, idx),
  H.emailRow({ id: "b", to: ["kace@rakkconstruction.com"], subject: "X — return trip scheduled", created_at: "2026-12-18 17:15:15.562+00" }, idx),
  H.emailRow({ id: "c", to: ["kace@rakkconstruction.com"], subject: "X — return trip scheduled", created_at: "2026-12-18 19:15:15.562+00" }, idx),
  H.emailRow({ id: "d", to: ["janell@copperhausdesign.com"], subject: "X — return trip scheduled", created_at: "2026-12-18 17:15:15.600+00" }, idx),
];
deq([...H.duplicateIds(rows)].sort(), ["a", "b"]); ok("two copies within 2 minutes flag; hours apart and other people don't");

// eventBucket
deq(["bounced", "complained", "failed", "opened", "clicked", "delivered", "delivery_delayed", "sent", ""].map(H.eventBucket),
  ["bad", "bad", "bad", "opened", "opened", "delivered", "delayed", "sent", "sent"]); ok("event buckets");

// emailableContacts / linkIssues
assert.strictEqual(H.emailableContacts({ contacts: [{ emailAddr: "a@b.co" }, { emailAddr: "x@y.co", email: false }, { emailAddr: "bad" }] }).length, 1); ok("email:false and bad addresses don't count");
const good = { token: "g", portalId: "p", contacts: [{ emailAddr: "a@b.co" }] };
deq(H.linkIssues(good, { exists: true, jobCount: 3 }, {}), []); ok("a healthy link has no issues");
deq(H.linkIssues({ ...good, portalId: "" }, {}, {}).map((x) => x.key), ["nopage"]); ok("no portal id = page not built");
deq(H.linkIssues(good, { exists: false }, {}).map((x) => x.key), ["nopage"]); ok("missing mirror = page not built");
deq(H.linkIssues(good, { exists: true, jobCount: 0 }, {}).map((x) => x.key), ["nojobs"]); ok("empty mirror = shows no jobs");
deq(H.linkIssues({ ...good, contacts: [] }, { exists: true, jobCount: 2 }, {}).map((x) => x.key), ["nocontact"]); ok("no contacts flagged");
deq(H.linkIssues({ ...good, kind: "super", contacts: [], jobIdsView: [] }, { exists: true, jobCount: 9 }, {}).map((x) => x.key), ["nojobs"]); ok("super link: its own view, no contact check");
deq(H.linkIssues(good, { exists: true, jobCount: 1 }, { url: "https://x/l.png", check: "broken" }).map((x) => x.text), ["Logo won't load"]); ok("server logo check broken");
deq(H.linkIssues(good, { exists: true, jobCount: 1 }, { url: "https://x/l.png", check: "ok", reportedBrokenAt: "2026-12-18T10:00:00Z", reportedOkAt: "2026-12-17T10:00:00Z" }).map((x) => x.key), ["logo"]); ok("a phone's newer failure report counts");
deq(H.linkIssues(good, { exists: true, jobCount: 1 }, { url: "https://x/l.png", reportedBrokenAt: "2026-12-17T10:00:00Z", reportedOkAt: "2026-12-18T10:00:00Z" }), []); ok("a newer load clears it");
deq(H.linkIssues({ ...good, revoked: true }, {}, {}), []); ok("revoked links aren't checked");

// logoState / logoCheckOf / nextLogoReport
deq([H.logoState({}), H.logoState({ url: "u" }), H.logoState({ url: "u", check: "ok" }), H.logoState({ url: "u", check: "broken" })], ["none", "unchecked", "ok", "broken"]); ok("logo states");
deq([H.logoCheckOf(200, "image/png"), H.logoCheckOf(200, "text/html"), H.logoCheckOf(404, "image/png"), H.logoCheckOf(0, "")], ["ok", "broken", "broken", "broken"]); ok("logo check needs a 2xx image");
deq(H.nextLogoReport(null, false, "https://x/l.png", "2026-12-18T10:00:00Z"), { logoBrokenAt: "2026-12-18T10:00:00Z", logoUrl: "https://x/l.png" }); ok("first failure writes");
assert.strictEqual(H.nextLogoReport({ logoBrokenAt: "2026-12-18T09:00:00Z", logoUrl: "https://x/l.png" }, false, "https://x/l.png", "2026-12-18T10:00:00Z"), null); ok("same failure within 6 hours writes nothing");
assert.ok(H.nextLogoReport({ logoBrokenAt: "2026-12-18T09:00:00Z", logoUrl: "https://x/old.png" }, false, "https://x/l.png", "2026-12-18T10:00:00Z")); ok("a new logo url writes again");
deq(H.nextLogoReport({ logoBrokenAt: "2026-12-18T09:00:00Z", logoUrl: "u" }, true, "u", "2026-12-18T10:00:00Z"), { logoOkAt: "2026-12-18T10:00:00Z", logoUrl: "u" }); ok("a load after a failure writes ok");

// mailLogEntry
const e = H.mailLogEntry({ status: "not_sent", subject: "Harwood — 2 things need you", label: "Harwood", reason: "Nobody on the link to email", at: "2026-12-18T13:30:00Z" });
deq([e.status, e.kind, e.label, e.to.length], ["not_sent", "daily", "Harwood", 0]); ok("not-sent entry");
assert.strictEqual(H.mailLogEntry({ status: "weird" }).status, "sent"); ok("unknown status falls back to sent");

// ── App.js side (verbatim) ──
const src = fs.readFileSync(path.join(__dirname, "..", "src", "App.js"), "utf8");
const a = src.indexOf("// ── Portals hub helpers"), b = src.indexOf("// ── end Portals hub helpers");
if (a < 0 || b < 0) { console.error("portal-hub-test: App.js helper markers not found"); process.exit(1); }
const ctx = vm.createContext({});
vm.runInContext(src.slice(a, b) + "\nthis.T = { phJobNo, phCompanyFor, phCoWaiting, phJobRows, phWhen, phIncoming, phInState, phInCounts, phInFilter, phInWaits, phInCleared, phInCanSeen };", ctx);
const T = ctx.T;
assert.strictEqual(T.phJobNo({ simproNo: "#1438" }), "1438"); assert.strictEqual(T.phJobNo({}), ""); ok("job number");
const hubLinks = [
  { token: "r", label: "Robison Build Co", kind: "company", audience: "builder", jobs: [{ id: "j1", simproNo: "1438", name: "Miller Residence - Alpine" }], opens: { opens: 3, lastAt: "2026-12-16T15:15:26Z" }, issues: [] },
  { token: "rt", label: "Robison Build Co — Terrance", kind: "super", audience: "builder", viewName: "Terrance", jobs: [{ id: "j1", simproNo: "1438", name: "Miller Residence - Alpine" }], opens: null, issues: [] },
  { token: "c", label: "CopperHAUS", kind: "company", audience: "designer", jobs: [{ id: "j1", simproNo: "1438", name: "Miller Residence - Alpine" }], opens: null, issues: [] },
];
const co = T.phCompanyFor("j1", hubLinks);
deq([co.builder && co.builder.token, co.personal.map((x) => x.token), co.design.map((x) => x.token)], ["r", ["rt"], ["c"]]); ok("one job: its builder link, personal links and design team");
const jobs = [
  { id: "j1", simproNo: "1438", name: "Miller Residence - Alpine", changeOrders: [{ coStatus: "pending", quoteNumber: "3517", desc: "Move chandelier" }, { coStatus: "approved" }] },
  { id: "j2", simproNo: "881", name: "Thayne Residence", changeOrders: [{ coStatus: "pending", desc: "Smokies" }] },
  { id: "j3", simproNo: "999", name: "Quiet", changeOrders: [] },
];
deq(T.phCoWaiting(jobs[0]).map((c) => c.quote), ["3517"]); ok("only Sent, pending approval COs wait on the GC");
const jr = T.phJobRows(jobs, hubLinks);
deq(jr.map((x) => x.no), ["1438", "881"]); ok("job rows: jobs with a link or a CO waiting, newest number first");
deq([jr[0].builder && jr[0].builder.label, jr[1].builder], ["Robison Build Co", null]); ok("a job with no link says so");
assert.strictEqual(T.phWhen(0, Date.now()), ""); ok("no time = blank");

// ── v817 Coming in: everything they sent, not only what still waits ──
// Koy 2026-12-21: "theres been plans uploaded and requests made etc that dont show up here".
// The records go through the REAL v802 path (gcAutoApply.planLand, then gcInboxDocFrom), which
// marks each one "applied" the moment it lands. The hub read status "new" only, so it showed none.
const GA = require(path.join(__dirname, "..", "functions", "gcAutoApply.js"));
const GP = require(path.join(__dirname, "..", "functions", "gcPortal.js"));
const PFX = "https://firebasestorage.googleapis.com/v0/b/homestead-electric.firebasestorage.app/o/gc_uploads%2Fp1%2F";
const jobDoc = { id: "1788319922110", simproNo: "1438", name: "Miller Residence - Alpine", planFiles: [], returnTrips: [{ id: "rt1", scope: "Deck heater" }] };
const base = { token: "secrettoken", portalId: "secretportal", gcKey: "k", jobId: "1788319922110", jobName: "Miller Residence - Alpine", simproNo: "1438", status: "new", text: "", date: "", dateIso: "", itemId: "", attachments: [] };
const landIt = (r) => {
  const p = GA.planLand(jobDoc, r, { nowIso: r.createdAt, todayYmd: r.createdAt.slice(0, 10) });
  return p.land ? { ...r, status: "applied", handledBy: "", handledAt: r.createdAt, updatedAt: r.createdAt, auto: { landedAt: r.createdAt, summary: p.summary, undo: p.undo || [], fields: Object.keys(p.fields || {}) } }
    : { ...r, autoWhy: p.reason };
};
const recs = {
  up: landIt({ ...base, type: "upload", gcLabel: "CopperHAUS", audience: "designer", by: "Janell Brown", attachments: [{ name: "Plans.pdf", url: PFX + "Plans.pdf?alt=media", size: 9 }, { name: "Design Package.pdf", url: PFX + "DP.pdf?alt=media", size: 9 }], createdAt: "2026-12-17T17:58:33.806Z" }),
  pu: landIt({ ...base, type: "punch", gcLabel: "Robison Build Co", by: "", text: "Need a chandelier box", createdAt: "2026-12-21T15:40:56.636Z" }),
  dt: landIt({ ...base, type: "date", gcLabel: "Rakk Construction", by: "Kace", date: "Mon, 12/21", dateIso: "2026-12-21", itemId: "rt1", createdAt: "2026-12-18T15:52:44.859Z" }),
  th: landIt({ ...base, type: "thread", gcLabel: "Harwood", by: "Mac", text: "Gate code changed", createdAt: "2026-12-08T06:57:39.135Z" }),
  bad: landIt({ ...base, type: "date", gcLabel: "Rakk Construction", by: "Kace", date: "whenever", itemId: "rt1", createdAt: "2026-12-19T15:00:00.000Z" }),
};
deq(Object.keys(recs).map((k) => recs[k].status), ["applied", "applied", "applied", "applied", "new"]); ok("real path: everything that lands is applied on arrival (why the hub was empty)");
const contact = { token: "secrettoken", portalId: "secretportal", gcLabel: "Aspen Lane Homes", type: "contact", jobId: "", jobName: "", by: "Austin", text: "Proposed a change to who's on the team roster.", contactsProposed: [{ emailAddr: "a@b.com" }], status: "new", createdAt: "2026-12-20T01:00:00.000Z" };
const fbk = { token: "secrettoken", portalId: "secretportal", gcLabel: "Rakk Construction", kind: "problem", text: "The photos won't open", by: "Kace", jobId: "", jobName: "", photos: [], status: "new", at: "2026-12-20T02:00:00.000Z" };
const server = H.incomingRows(Object.keys(recs).map((k) => ({ id: k, ...recs[k] })).concat([{ id: "ct", ...contact }]), [{ id: "fb1", ...fbk }], {});
deq(server.map((x) => x.id), ["pu", "fb_fb1", "ct", "bad", "dt", "up", "th"]); ok("the reader returns every request, roster change and portal note, newest first");
assert.ok(!/secrettoken|secretportal|a@b\.com/.test(JSON.stringify(server))); ok("no link token, portal id or contact details leave the server");
deq(server.find((x) => x.id === "up").attachments.map((x) => x.name), ["Plans.pdf", "Design Package.pdf"]); ok("an upload lists its files");
deq(H.incomingRows([{ id: "old", type: "thread", jobId: "77", jobName: "", status: "applied", createdAt: "2026-07-20T00:00:00Z" }], [], { 77: { simproNo: "#881", name: "Thayne Residence" } }).map((x) => [x.simproNo, x.jobName]), [["881", "Thayne Residence"]]); ok("an old request with no number on it gets the job's number and name");
// the crew copy as Firestore holds it (live listener rows)
const live = Object.keys(recs).map((k) => GP.gcInboxDocFrom(k, recs[k]));
const li = T.phIncoming(null, live);
deq(li.map((x) => x.id), ["pu", "bad", "dt", "up", "th"]); ok("the live list alone shows landed ones too");
const both = T.phIncoming(server, live.map((x) => (x.id === "bad" ? { ...x, status: "dismissed", handledBy: "Koy Wilkinson" } : x)));
assert.strictEqual(both.length, 7); assert.strictEqual(both.find((x) => x.id === "bad").status, "dismissed"); ok("server + live merge once per request, the live copy wins");
const st = (id) => T.phInState(server.find((x) => x.id === id)).text;
deq(["pu", "bad", "ct", "fb_fb1"].map(st), ["On the job", "Needs a look", "Needs a look", "Sent to Needs you"]);
assert.strictEqual(T.phInState({ status: "applied", handledBy: "Koy Wilkinson" }).text, "Handled by Koy");
assert.strictEqual(T.phInState({ status: "applied" }).text, "Handled");
assert.strictEqual(T.phInState({ status: "dismissed", handledBy: "Koy Wilkinson" }).text, "Dismissed by Koy"); ok("where each one stands, in plain words");
const now = Date.parse("2026-12-21T22:00:00Z");
const withTest = T.phIncoming(server.concat(H.incomingRows([{ id: "t1", ...base, type: "upload", gcLabel: "Homestead Test Design", attachments: [{ name: "x.pdf", url: PFX + "x.pdf" }], status: "dismissed", createdAt: "2026-12-10T20:43:11Z" }], [], {})), []);
deq(T.phInCounts(withTest, now), { all: 8, cleared: 0, wait: 2, files: 2, req: 6, in14: 7, files14: 2 }); ok("counts: tests are listed but not counted in the 14-day tiles");
deq(T.phInFilter(withTest, "files").map((x) => x.id), ["up", "t1"]); deq(T.phInFilter(withTest, "wait").map((x) => x.id), ["ct", "bad"]); ok("chips");

// ── v818 Seen and Clear ──
// Koy 2026-12-21: "there is no way for me to clear a builders or designers request or like show them ive seen it or anything".
// The REAL gcPortalMark body from functions/index.js runs against a small in-memory Firestore
// holding records made by the real path above (planLand, gcInboxDocFrom, requestEcho).
const fnSrc = fs.readFileSync(path.join(__dirname, "..", "functions", "index.js"), "utf8");
const m0 = fnSrc.indexOf("exports.gcPortalMark = "), m1 = fnSrc.indexOf("\n});\n", m0) + 5;
assert.ok(m0 > 0 && m1 > m0); 
const markSrc = fnSrc.slice(m0, m1);
assert.ok(!/collection\("jobs"\)|sendGcMail|gc_notify|handledBy|respondedAt|sendToName/.test(markSrc.replace(/\/\/.*$/gm, ""))); ok("the mark callable never touches a job, an email, a push or who handled it");
const store = {};
const docOf = (col, id) => ({ col, id, key: col + "/" + id });
const writes = [];
const snapOf = (r) => ({ exists: !!store[r.key], data: () => JSON.parse(JSON.stringify(store[r.key])) });
class HttpsError extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const fakeDb = { collection: (c) => ({ doc: (id) => docOf(c, id) }), runTransaction: async (fn) => {
  const pend = []; let wrote = false;
  await fn({ get: async (r) => { assert.ok(!wrote, "a read after a write in the transaction"); return snapOf(r); }, update: (r, p) => { wrote = true; assert.ok(store[r.key], "update of a missing doc " + r.key); pend.push([r, p]); } });
  pend.forEach(([r, p]) => { store[r.key] = { ...store[r.key], ...JSON.parse(JSON.stringify(p)) }; writes.push(r.key); });
} };
let adminOk = true;
const mctx = vm.createContext({ exports: {}, console, db: fakeDb, gcPortal: GP,
  functions: { https: { onCall: (f) => f, HttpsError }, logger: { info() {}, warn() {} } },
  requireAdmin: async () => { if (!adminOk) throw new HttpsError("permission-denied", "no"); return { name: "Koy Wilkinson" }; } });
vm.runInContext(markSrc, mctx);
const mark = mctx.exports.gcPortalMark;
const GN = require(path.join(__dirname, "..", "functions", "gcNotify.js"));
(async () => {
  const entryFor = (r) => ({ status: r.status, ...(r.auto ? { auto: true, respondedAt: r.auto.landedAt } : {}), type: r.type, jobId: r.jobId, itemId: r.itemId || "", at: r.createdAt, said: GP.requestEcho(r) });
  const seed = () => {
    Object.keys(store).forEach((k) => delete store[k]); writes.length = 0;
    Object.keys(recs).forEach((k) => { store["gc_requests/" + k] = { ...recs[k], token: k === "up" ? "tokDesign" : "tokRobison" }; store["gc_inbox/" + k] = GP.gcInboxDocFrom(k, recs[k]); });
    store["gc_requests/ct"] = { ...contact, token: "tokRobison" };
    store["gc_requests/fi_abc"] = { type: "markup", jobId: "1788319922110", status: "applied", createdAt: "2026-12-19T00:00:00Z" };
    store["gc_inbox/fi_abc"] = GP.gcInboxDocFrom("fi_abc", store["gc_requests/fi_abc"]);
    store["gc_feedback/fb1"] = { ...fbk, token: "tokRobison" };
    store["gc_links/tokRobison"] = { token: "tokRobison", revoked: false, label: "Robison Build Co", requestStatuses: Object.fromEntries(["pu", "dt", "th", "bad"].map((k) => [k, entryFor(recs[k])])) };
    store["gc_links/tokDesign"] = { token: "tokDesign", revoked: false, label: "CopperHAUS", audience: "designer", requestStatuses: { up: entryFor(recs.up) } };
    store["gc_links/tokOther"] = { token: "tokOther", revoked: false, requestStatuses: {} };
  };
  const cp = (x) => JSON.parse(JSON.stringify(x));
  seed();
  const before = cp(store);
  // Seen
  let r = await mark({ id: "pu", action: "seen" });
  assert.ok(r.ok && r.shown && r.seenAt && r.seenBy === "Koy Wilkinson" && !r.clearedAt);
  deq([...new Set(writes)].sort(), ["gc_inbox/pu", "gc_links/tokRobison", "gc_requests/pu"]); ok("Seen writes the request, its crew copy and the sender's own link, nothing else");
  assert.strictEqual(store["gc_links/tokRobison"].requestStatuses.pu.seenAt, r.seenAt);
  deq(store["gc_links/tokDesign"], before["gc_links/tokDesign"]); deq(store["gc_links/tokOther"], before["gc_links/tokOther"]); ok("only the sender's link gets the mark: no other builder or design team");
  assert.ok(!/Koy/.test(JSON.stringify(store["gc_links/tokRobison"]))); ok("the sender is never told which person saw it");
  const strip = (o) => { const x = cp(o); ["seenAt", "seenBy", "clearedAt", "clearedBy"].forEach((k) => delete x[k]); return x; };
  deq(strip(store["gc_requests/pu"]), strip(before["gc_requests/pu"])); deq(strip(store["gc_links/tokRobison"].requestStatuses.pu), strip(before["gc_links/tokRobison"].requestStatuses.pu)); ok("status, landed summary and undo material are untouched");
  const first = r.seenAt; await new Promise((z) => setTimeout(z, 5));
  r = await mark({ id: "pu", action: "seen" }); assert.strictEqual(r.seenAt, first); ok("Seen twice keeps the first time");
  // No email: the daily email reads the same link; its content must be the same with and without the mark.
  const pj = [{ id: "1788319922110", name: "Miller Residence - Alpine", rough: { status: "complete" }, finish: {}, returnTrips: [{ id: "rt1", scope: "Deck heater", needsSchedule: true }], questions: { byFor: [] }, asks: [] }];
  const dig = (link) => JSON.stringify([GN.digestSections(pj, { link, since: "2026-12-21T00:00:00Z" }), GN.designDigestSections(pj, { link, since: "2026-12-21T00:00:00Z" })]);
  assert.strictEqual(dig(store["gc_links/tokRobison"]), dig(before["gc_links/tokRobison"])); ok("the daily builder and design emails read exactly the same with the mark on");
  r = await mark({ id: "pu", action: "unseen" }); assert.ok(!r.seenAt && !r.shown && store["gc_links/tokRobison"].requestStatuses.pu.seenAt === "" && store["gc_requests/pu"].seenBy === ""); ok("a mistaken Seen comes back off their portal");
  // Clear
  seed(); r = await mark({ id: "dt", action: "clear" });
  assert.ok(r.clearedAt && r.clearedBy === "Koy Wilkinson" && !r.seenAt);
  deq([...new Set(writes)].sort(), ["gc_inbox/dt", "gc_requests/dt"]); ok("Clear writes the request and its crew copy only: the sender's portal doesn't change");
  deq(strip(store["gc_requests/dt"]), strip(before["gc_requests/dt"])); ok("Clear keeps the date it put on the return trip, and Undo in GC Requests still has its material");
  const afterClear = T.phIncoming(H.incomingRows(["pu", "dt", "bad"].map((k) => ({ ...store["gc_requests/" + k], id: k })), [], {}), [store["gc_inbox/dt"]]);
  deq(T.phInFilter(afterClear, "all").map((x) => x.id), ["pu", "bad"]); deq(T.phInFilter(afterClear, "cleared").map((x) => x.id), ["dt"]); ok("a cleared one leaves the list and sits under Cleared");
  r = await mark({ id: "dt", action: "unclear" }); assert.ok(!r.clearedAt);
  deq(T.phInFilter(T.phIncoming(null, [store["gc_inbox/dt"]]), "all").map((x) => x.id), ["dt"]); ok("Put back returns it");
  // a waiting one: cleared, never marked handled
  r = await mark({ id: "bad", action: "clear" }); assert.strictEqual(store["gc_requests/bad"].status, "new"); assert.strictEqual(store["gc_inbox/bad"].status, "new");
  const w = T.phIncoming(null, [store["gc_inbox/bad"]])[0];
  assert.ok(!T.phInWaits(w) && T.phInCleared(w)); assert.strictEqual(T.phInState(w).text, "Still waiting on us"); ok("clearing a waiting one leaves it waiting on the job, and Cleared says so");
  // the ones with no crew copy
  r = await mark({ id: "ct", action: "seen" }); assert.ok(r.shown); assert.ok(!store["gc_inbox/ct"]); assert.strictEqual(store["gc_links/tokRobison"].requestStatuses.ct.type, "contact");
  r = await mark({ id: "fb_fb1", action: "seen" }); assert.ok(r.shown && store["gc_feedback/fb1"].seenAt); assert.strictEqual(store["gc_feedback/fb1"].status, "new");
  assert.strictEqual(store["gc_links/tokRobison"].requestStatuses.fb_fb1.said, "The photos won't open"); ok("a contact list change and portal feedback can be marked seen too");
  r = await mark({ id: "fb_fb1", action: "clear" }); assert.ok(r.clearedAt && r.seenAt); assert.ok(H.incomingRows([], [{ ...store["gc_feedback/fb1"], id: "fb1" }], {})[0].clearedAt); ok("feedback can be cleared");
  r = await mark({ id: "fi_abc", action: "seen" }); assert.ok(r.seenAt && !r.shown); ok("no portal behind it (a FieldInk contractor link): marked, and reported as not shown");
  const mk = H.incomingRow("fi_abc", store["gc_requests/fi_abc"]); assert.ok(!T.phInCanSeen(mk) && T.phInCanSeen(H.incomingRow("pu", store["gc_requests/pu"]))); assert.ok(!/tokRobison/.test(JSON.stringify(H.incomingRow("pu", store["gc_requests/pu"])))); ok("Seen only shows where there is a portal, and the token still never leaves the server");
  store["gc_links/tokRobison"].revoked = true; r = await mark({ id: "th", action: "seen" }); assert.ok(r.seenAt && !r.shown); ok("a link that's off: the page says they won't see it");
  // an entry trimmed off the link
  seed(); const full = {}; for (let i = 0; i < 60; i++) full["x" + i] = { status: "applied", at: "2026-12-20T00:00:" + String(i).padStart(2, "0") + "Z", type: "thread", jobId: "9" };
  store["gc_links/tokRobison"].requestStatuses = full;
  r = await mark({ id: "dt", action: "seen" }); const back = store["gc_links/tokRobison"].requestStatuses;
  assert.ok(r.shown && Object.keys(back).length === 60 && back.dt.said && back.dt.jobId === "1788319922110" && back.dt.itemId === undefined); ok("an old one trimmed off a full link still shows as seen, and can't pass for a new answer to an open ask");
  assert.strictEqual(GP.seenStatusEntry({ status: "applied" }, { type: "date", itemId: "rt1", jobId: "1", createdAt: "2026-07-20T00:00:00Z", date: "Mon" }, "s").itemId, undefined); ok("an old bare entry isn't given an item either");
  // guards
  const fails = async (d, code) => { try { await mark(d); } catch (e) { assert.strictEqual(e.code, code); return; } assert.fail("should refuse " + JSON.stringify(d)); };
  await fails({ id: "nope", action: "seen" }, "not-found"); await fails({ id: "a/b", action: "seen" }, "invalid-argument"); await fails({ id: "pu", action: "delete" }, "invalid-argument"); await fails({}, "invalid-argument");
  adminOk = false; const w0 = JSON.stringify(store); await fails({ id: "pu", action: "clear" }, "permission-denied"); assert.strictEqual(JSON.stringify(store), w0); adminOk = true; ok("only the office's admin PIN can mark, and bad ids are refused");
  // new content brings it back
  assert.ok(/\.\.\.gcPortal\.NO_MARKS/.test(fnSrc)); assert.ok(/const back = \{ status: "new"[^}]*clearedAt: ""/.test(fnSrc)); ok("a changed date, or one taken back off the job, isn't left cleared");
  // this page's own taps sit on top until the next read
  const rows = T.phIncoming(server, live, { pu: { seenAt: "2026-12-21T23:00:00Z", seenBy: "Koy", clearedAt: "", clearedBy: "" }, gone: { seenAt: "x" } });
  assert.ok(rows.find((x) => x.id === "pu").seenAt && !rows.some((x) => x.id === "gone")); ok("a tap shows right away");
  console.log(n + " checks passed");
})().catch((e) => { console.error(e); process.exit(1); });
