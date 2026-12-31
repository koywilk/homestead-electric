// v827: the server's own steps for a hidden quote, run LIVE from functions/index.js against an
// in-memory Firestore: the quote sync (Coming up + the Contractors tab's list) and the moment a
// hidden quote is signed. The rules themselves are pinned in gcportal-test.js.
// Run: node scripts/gcportal-quote-hide-test.js   (wired into prebuild)
"use strict";
const fs = require("fs"), path = require("path"), assert = require("assert");
const gcPortal = require("../functions/gcPortal.js");
const src = fs.readFileSync(path.join(__dirname, "..", "functions", "index.js"), "utf8");
function fn(name) {
  const at = src.indexOf(`async function ${name}(`);
  if (at < 0) throw new Error("no " + name);
  const end = src.indexOf("\n}\n", at);
  return src.slice(at, end + 2);
}
const CARD = "1797617708221", FLOORBOX = "1776980624572";
const quote = (no, name) => ({ ID: no, Name: name, Status: { ID: 77, Name: "Quote: Follow Up" }, IsClosed: false, Customer: { ID: 464, CompanyName: "Branca Homes" }, Site: { Name: "Sample site" }, JobNo: null, DateIssued: "2026-12-01" });

function world(exclude) {
  const store = {
    "gc_links/tok1": { token: "tok1", gcKey: "branca homes", portalId: "P1", revoked: false, simproCustomerIds: ["464"], jobIdsInclude: [], jobIdsExclude: exclude },
    "gc_links/tok2": { token: "tok2", gcKey: "someone else", portalId: "P2", revoked: true, simproCustomerIds: [], jobIdsInclude: [], jobIdsExclude: ["zzz"] },
    ["jobs/" + CARD]: { data: { type: "quote", simproQuoteNo: "3519", gc: "Branca Homes" } },
    ["jobs/" + FLOORBOX]: { data: { simproNo: "1283", simproQuoteNo: "2700", gc: "Branca Homes" } },
    "gc_portal/P1/quotes/q3519": { id: "q3519", kind: "quote", quoteNo: "3519", name: "Whitaker Farms Original Base/Pool House", address: "Sample site", issued: "2026-12-01" },   // as saved before v827
  };
  const writes = [];
  const snap = (p) => ({ id: p.split("/").pop(), exists: p in store, data: () => store[p], ref: ref(p) });
  const ref = (p) => ({ path: p, id: p.split("/").pop(), get: async () => snap(p), set: async (d) => { writes.push(["set", p]); store[p] = d; }, delete: async () => { delete store[p]; }, collection: (c) => coll(p + "/" + c) });
  const coll = (c, filters = []) => ({
    doc: (id) => ref(c + "/" + id),
    where: (f, op, v) => coll(c, [...filters, [f, op, v]]),
    get: async () => {
      const docs = Object.keys(store).filter((p) => p.startsWith(c + "/") && p.slice(c.length + 1).indexOf("/") === -1)
        .filter((p) => filters.every(([f, op, v]) => { const x = store[p][f]; return op === "array-contains" ? (x || []).includes(v) : x === v; })).map(snap);
      return { docs, empty: !docs.length };
    },
  });
  const db = {
    collection: (c) => coll(c),
    getAll: async (...a) => { const refs = a.filter((x) => x && x.path); return refs.map((r) => snap(r.path)); },
    runTransaction: async (f) => f({ get: async (r) => snap(r.path), update: (r, d) => { writes.push(["update", r.path, d]); store[r.path] = { ...store[r.path], ...d }; } }),
    batch: () => ({ set: () => {}, commit: async () => {} }),
  };
  const functions = { logger: { info() {}, warn(m, e) { throw new Error(m + " " + JSON.stringify(e)); } } };
  const admin = { firestore: { FieldValue: { arrayUnion: (...x) => x } } };
  const commits = [];
  const commit = async (ops) => { commits.push(ops); ops.forEach((o) => { if (o.op === "delete") delete store[o.ref.path]; else store[o.ref.path] = o.data; }); };
  const api = new Function("db", "functions", "gcPortal", "admin", "gcPortalCommitChunked", "gcReadOpenQuotes", "gcCarrySignedQuotes", // eslint-disable-line no-new-func
    [fn("gcPortalGcMembership"), fn("gcWithQuoteHides"), fn("gcReleaseSignedHides"), fn("gcSyncPortalQuotes"), fn("gcPortalRebuildMirror")].join("\n") + "\nconst gcLoadCustomerMap = async () => ({}), gcLoadPhoneBook = async () => ({}), gcLightJobsSnap = async () => ({ docs: [] });\nreturn { gcSyncPortalQuotes, gcReleaseSignedHides, gcPortalRebuildMirror };")(
    db, functions, gcPortal, admin, commit, async () => [quote(3519, "Whitaker Farms Original Base/Pool House"), quote(2443, "Whitaker Farms 27")], async () => 0);
  return { store, writes, commits, api, shown: () => Object.keys(store).filter((p) => p.startsWith("gc_portal/P1/quotes/")).map((p) => p.split("/").pop()).sort() };
}
let n = 0;
const t = async (name, f) => { await f(); n++; console.log("  ok  " + name); };

(async () => {
  await t("nothing hidden: both quotes are under Coming up", async () => {
    const w = world([]); await w.api.gcSyncPortalQuotes(["branca homes"]);
    assert.deepStrictEqual(w.shown(), ["q2443", "q3519"]);
  });
  await t("only the card is hidden: its quote leaves Coming up, and the office list says which card did it", async () => {
    const w = world([FLOORBOX, CARD]); await w.api.gcSyncPortalQuotes(["branca homes"]);
    assert.deepStrictEqual(w.shown(), ["q2443"]);
    const rows = w.store["gc_quote_index/P1"].quotes;
    assert.deepStrictEqual(rows.find((q) => q.id === "q3519"), { id: "q3519", quoteNo: "3519", name: "Whitaker Farms Original Base/Pool House", address: "Sample site", hidden: true, hiddenBy: [CARD] });
    assert.strictEqual(rows.find((q) => q.id === "q2443").hidden, false);
  });
  await t("signed: the card's id becomes the quote's id on that link only, nothing else on it changes", async () => {
    const w = world([FLOORBOX, CARD]), before = { ...w.store["gc_links/tok1"] };
    assert.strictEqual(await w.api.gcReleaseSignedHides(CARD, "3519"), 1);
    const { updatedAt, ...now } = w.store["gc_links/tok1"];
    assert.ok(updatedAt); assert.deepStrictEqual(now, { ...before, jobIdsExclude: [FLOORBOX, "q3519"] });
    assert.deepStrictEqual(w.writes.map((x) => x[1]), ["gc_links/tok1"]);
  });
  await t("signed with only the quote hidden: no link is written", async () => {
    const w = world([FLOORBOX, "q3519"]);
    assert.strictEqual(await w.api.gcReleaseSignedHides(CARD, "3519"), 0); assert.strictEqual(w.writes.length, 0);
  });
  await t("name only: the sync rewrites an old copy; the builder's side holds no number, site or date, the office's list does", async () => {
    const w = world([]); await w.api.gcSyncPortalQuotes(["branca homes"]);
    assert.deepStrictEqual(w.store["gc_portal/P1/quotes/q3519"], { id: "q3519", kind: "quote", name: "Whitaker Farms Original Base/Pool House" });
    assert.deepStrictEqual(w.store["gc_portal/P1/quotes/q2443"], { id: "q2443", kind: "quote", name: "Whitaker Farms 27" });
    assert.deepStrictEqual(w.store["gc_quote_index/P1"].quotes.map((q) => [q.quoteNo, q.address]), [["2443", "Sample site"], ["3519", "Sample site"]]);
  });
  await t("name only: the once-per-version rebuild cleans old copies without Simpro, then stamps the portal", async () => {
    const w = world([]); await w.api.gcPortalRebuildMirror({ gcKey: "branca homes", portalId: "P1" });
    assert.deepStrictEqual(w.store["gc_portal/P1/quotes/q3519"], { id: "q3519", kind: "quote", name: "Whitaker Farms Original Base/Pool House" });
    assert.strictEqual(w.store["gc_portal/P1"].projectionVersion, gcPortal.PROJECTION_VERSION);
    const n1 = w.commits.length; await w.api.gcPortalRebuildMirror({ gcKey: "branca homes", portalId: "P1" });
    assert.deepStrictEqual(w.commits.slice(n1), [[]], "a clean copy isn't written again");
  });
  await t("name only: files sent to a quote still carry its number to the office (from the id, not the page's copy)", async () => {
    assert.ok(src.includes("...(onQuote ? { quoteNo: gcPortal.quoteNoKey(jobId) } : {}),"));
    assert.strictEqual(gcPortal.quoteNoKey("q3519"), "3519");
  });
  console.log(`\n${n} checks passed: gcportal-quote-hide-test`);
})().catch((e) => { console.error("FAIL gcportal-quote-hide-test:", (e && e.stack) || e); process.exit(1); });
