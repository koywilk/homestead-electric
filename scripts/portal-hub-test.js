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
vm.runInContext(src.slice(a, b) + "\nthis.T = { phJobNo, phCompanyFor, phCoWaiting, phJobRows, phWhen };", ctx);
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
console.log(n + " checks passed");
