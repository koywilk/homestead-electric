#!/usr/bin/env node
/* duet-gclinks-test.js — v760: Claude makes a portal link (Add a builder / Add a
 * design team) through duetApi (functions/duetWrites/gcLinks.js, api.js gcLinkWrite).
 *
 * Proves: preview writes nothing but its audit and shows the exact link; create
 * refuses without a fresh, matching preview; a design team with no contacts and no
 * jobs is ONE transaction: gc_links/<token> created with gcPortalCreateLink's
 * fields (audience designer, empty customers) + gc_portal/<portalId> stamped at the
 * current PROJECTION_VERSION; a builder (or a design team with linked jobs) is
 * stamped 0 so the heal fills it; contacts follow normalizeGcContacts' rules; an
 * active company link on the key is answered (existing:true), never doubled, also
 * when it appears between preview and create; a replay by requestId writes
 * nothing; undo refuses; gc_config is never touched. No Firebase import.
 */
"use strict";
const assert = require("assert");
const path = require("path");
const root = path.join(__dirname, "..");
const GL = require(path.join(root, "functions", "duetWrites", "gcLinks.js"));
const api = require(path.join(root, "functions", "duetWrites", "api.js"));
const AD = require(path.join(root, "functions", "duetWrites", "anyDoc.js"));
const UN = require(path.join(root, "functions", "duetWrites", "undo.js"));
const gcPortal = require(path.join(root, "functions", "gcPortal.js"));

let n = 0;
const ok = async (name, fn) => { await fn(); n++; console.log("ok   " + name); };
let NOW = "2026-12-08T20:40:00.000Z";
const clone = (x) => JSON.parse(JSON.stringify(x));
function assertNoUndefined(v, p) {
  if (v === undefined) throw new Error('undefined at "' + p + '"');
  if (Array.isArray(v)) v.forEach((x, i) => assertNoUndefined(x, p + "[" + i + "]"));
  else if (v && typeof v === "object") Object.keys(v).forEach(k => assertNoUndefined(v[k], p ? p + "." + k : k));
}
const USERS = [{ id: "koy", name: "Koy Wilkinson", title: "admin", access: "admin" }];

function fakeIo({ docs = {} } = {}) {
  const log = [];
  const store = clone(docs);
  const ref = (coll, id) => ({ coll, id, path: coll + "/" + id });
  let k = 0;
  const tx = {
    get: async (r) => { log.push(["get", r.path]); const d = store[r.path]; return { exists: !!d, data: () => clone(d) }; },
    create: (r, d) => { assertNoUndefined(d, ""); log.push(["create", r.path, d]); if (store[r.path]) throw Object.assign(new Error("ALREADY_EXISTS"), { code: 6 }); store[r.path] = clone(d); },
    update: (r, d) => { log.push(["update", r.path, d]); throw new Error("no update expected"); },
    set: (r, d, o) => { assertNoUndefined(d, ""); log.push(["set", r.path, d, o]); store[r.path] = o && o.merge ? { ...(store[r.path] || {}), ...clone(d) } : clone(d); },
    delete: (r) => { log.push(["delete", r.path]); delete store[r.path]; },
  };
  const links = () => Object.keys(store).filter(p => p.startsWith("gc_links/")).map(p => store[p]);
  return {
    log, store, nowIso: () => NOW, todayYmd: () => NOW.slice(0, 10), rand: () => "abcde", tz: "America/Denver",
    getAudit: async (id) => store["duet_writes/" + id] || null, countRecent: async () => 0, recentActions: async () => [],
    getUsers: async () => USERS, runTx: async (fn) => fn(tx), auditRef: (id) => ref("duet_writes", id),
    anyRef: (coll, id) => { const why = AD.neverReason(coll, id); if (why) throw new api.Refusal(400, why); return ref(coll, id); },
    activeLinksByKey: async (key, t) => { log.push(["query", "gc_links", key, !!t]); return links().filter(l => l.gcKey === key && l.revoked === false).map(clone); },
    gcMake: () => ({ token: () => "tok" + String(++k).padStart(17, "0"), slug: (label) => gcPortal.makeSlug(label).replace(/-[a-z0-9]{4}$/, "-ab12"), contactId: () => "c_" + String(++k).padStart(8, "0").replace(/\d/g, (d) => "abcdef0123"[d]) }),
  };
}
let seq = 0;
const rid = () => "gcl-test-" + String(++seq).padStart(4, "0");
const run = (io, action, args, id) => api.handle({ requestId: id || rid(), action, email: "owner@example.test", args }, io);
const writes = (io) => io.log.filter(l => ["create", "update", "set", "delete"].includes(l[0]) && !String(l[1]).startsWith("duet_writes/"));

(async () => {
await ok("the two actions are on the door; gc_config/mail stays off-limits", () => {
  assert.ok(api.ACTIONS.includes("gcLink.preview") && api.ACTIONS.includes("gcLink.create"));
  assert.ok(AD.neverReason("gc_config", "mail"));
  assert.strictEqual(AD.neverReason("gc_links", "x"), null);
});

await ok("planLink: a design team needs only its name; keys and refusals", () => {
  const p = GL.planLink({ audience: "designer", label: "CopperHAUS" });
  assert.strictEqual(p.link.gcKey, gcPortal.designKeyOf("CopperHAUS"));
  assert.strictEqual(p.link.audience, "designer");
  assert.deepStrictEqual(p.link.contactsIn, []);
  assert.strictEqual(GL.planLink({ label: "Robison Build Co" }).link.gcKey, gcPortal.gcKeyOf("Robison Build Co"));
  assert.strictEqual(GL.planLink({ label: "Robison", builder: "Robison Build Co" }).link.gc, "Robison Build Co");
  assert.match(GL.planLink({ audience: "designer", label: "x" }).refused, /2–60/);
  assert.match(GL.planLink({ audience: "owner", label: "CopperHAUS" }).refused, /audience/);
  assert.match(GL.planLink({ audience: "designer", label: "CopperHAUS", accentColor: "blue" }).refused, /hex/);
  assert.match(GL.planLink({ label: "Robison", simproCustomerIds: ["78"] }).refused, /Contractors tab/);
  assert.match(GL.planLink({ audience: "designer", label: "CopperHAUS", jobIdsInclude: ["bad id!"] }).refused, /job ids/);
});

await ok("normalizeContacts: the callable's rules (bad email blanked, toggles, ≤20, empty rows dropped)", () => {
  let i = 0; const id = () => "c_" + "abcdef12" + (i++);
  const c = GL.normalizeContacts([{ name: "Ana <b>Lee</b>", emailAddr: "ana@x.com", phone: "801-555-0100", textOn: false }, { name: "Bo", emailAddr: "not-an-email" }, {}, { id: "c_abcdef1234", name: "Kept" }], id);
  assert.strictEqual(c.length, 3);
  assert.strictEqual(c[0].name, "Ana Lee"); assert.strictEqual(c[0].emailAddr, "ana@x.com"); assert.strictEqual(c[0].email, true); assert.strictEqual(c[0].text, false);
  assert.strictEqual(c[1].emailAddr, "");
  assert.strictEqual(c[2].id, "c_abcdef1234");
  assert.strictEqual(GL.normalizeContacts(Array.from({ length: 30 }, (_, k) => ({ name: "P" + k })), id).length, 20);
});

await ok("preview: writes only its audit, shows the link, no contacts, no email", async () => {
  const io = fakeIo();
  const r = await run(io, "gcLink.preview", { audience: "designer", label: "CopperHAUS" }, "gcl-prev-0001");
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.preview.kind, "design team");
  assert.strictEqual(r.body.preview.label, "CopperHAUS");
  assert.deepStrictEqual(r.body.preview.contacts, []);
  assert.match(r.body.preview.contactsNote, /later/);
  assert.match(r.body.preview.emails, /None/);
  assert.strictEqual(r.body.previewId, "gcl-prev-0001");
  assert.deepStrictEqual(writes(io), []);
  assert.ok(io.store["duet_writes/gcl-prev-0001"].preview.hash);
  assert.strictEqual(io.store["duet_writes/gcl-prev-0001"].read, true);
});

await ok("create: refused without a preview, with a stale one, or when the fields changed", async () => {
  const io = fakeIo();
  let r = await run(io, "gcLink.create", { audience: "designer", label: "CopperHAUS" });
  assert.strictEqual(r.status, 400); assert.match(r.body.refused, /Preview first/);
  await run(io, "gcLink.preview", { audience: "designer", label: "CopperHAUS" }, "gcl-prev-0002");
  r = await run(io, "gcLink.create", { audience: "designer", label: "CopperHaus Design", confirmPreviewId: "gcl-prev-0002" });
  assert.strictEqual(r.status, 409); assert.match(r.body.refused, /changed since that preview/);
  const then = NOW; NOW = "2026-12-08T21:00:00.000Z";
  r = await run(io, "gcLink.create", { audience: "designer", label: "CopperHAUS", confirmPreviewId: "gcl-prev-0002" });
  NOW = then;
  assert.strictEqual(r.status, 409); assert.match(r.body.refused, /older than 15 minutes/);
  assert.deepStrictEqual(writes(io), []);
});

await ok("create a design team, no contacts, no jobs: the link + an up-to-date empty mirror, one transaction", async () => {
  const io = fakeIo();
  await run(io, "gcLink.preview", { audience: "designer", label: "CopperHAUS" }, "gcl-prev-0003");
  const r = await run(io, "gcLink.create", { audience: "designer", label: "CopperHAUS", confirmPreviewId: "gcl-prev-0003" }, "gcl-make-0003");
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.strictEqual(r.body.created, true); assert.strictEqual(r.body.pending, false);
  assert.strictEqual(r.body.url, "https://homestead-electric.vercel.app/p/" + r.body.token);
  const w = writes(io);
  assert.strictEqual(w.length, 2);
  assert.strictEqual(w[0][0], "create"); assert.strictEqual(w[0][1], "gc_links/" + r.body.token);
  const doc = w[0][2];
  assert.deepStrictEqual(Object.keys(doc).sort(), ["accentColor", "audience", "contacts", "createdAt", "createdBy", "gc", "gcKey", "jobIdsExclude", "jobIdsInclude", "label", "logoUrl", "portalId", "revoked", "simproCustomerIds", "slug", "supersByJob", "token"].sort());
  assert.strictEqual(doc.audience, "designer"); assert.strictEqual(doc.gc, "CopperHAUS"); assert.strictEqual(doc.gcKey, gcPortal.designKeyOf("CopperHAUS"));
  assert.strictEqual(doc.revoked, false); assert.deepStrictEqual(doc.contacts, []); assert.deepStrictEqual(doc.simproCustomerIds, []);
  assert.strictEqual(doc.createdBy, "Duet (Koy)"); assert.strictEqual(doc.createdAt, NOW);
  assert.ok(/^copperhaus-ab12$/.test(doc.slug));
  assert.strictEqual(w[1][0], "set"); assert.strictEqual(w[1][1], "gc_portal/" + doc.portalId); assert.deepStrictEqual(w[1][3], { merge: true });
  assert.deepStrictEqual(w[1][2], { gcKey: doc.gcKey, audience: "designer", updatedAt: NOW, projectionVersion: gcPortal.PROJECTION_VERSION });
  assert.ok(!io.log.some(l => String(l[1] || "").startsWith("gc_config")), "never gc_config");
  const audit = io.store["duet_writes/gcl-make-0003"];
  assert.strictEqual(audit.ok, true); assert.strictEqual(audit.coll, "gc_links"); assert.strictEqual(audit.before, null);
  // replay: same answer, nothing written twice
  const before = io.log.length;
  const again = await run(io, "gcLink.create", { audience: "designer", label: "CopperHAUS", confirmPreviewId: "gcl-prev-0003" }, "gcl-make-0003");
  assert.strictEqual(again.body.replayed, true); assert.strictEqual(again.body.token, r.body.token);
  assert.ok(!io.log.slice(before).some(l => ["create", "set"].includes(l[0])));
  // undo refuses (taken back in the Contractors tab)
  assert.match(UN.classify(audit).refused, /Contractors tab/);
});

await ok("a second create for the same team answers the active link (existing), never a copy", async () => {
  const io = fakeIo();
  await run(io, "gcLink.preview", { audience: "designer", label: "CopperHAUS" }, "gcl-prev-0004");
  const first = await run(io, "gcLink.create", { audience: "designer", label: "CopperHAUS", confirmPreviewId: "gcl-prev-0004" });
  const p2 = await run(io, "gcLink.preview", { audience: "designer", label: "copperhaus" }, "gcl-prev-0005");
  assert.strictEqual(p2.body.preview.alreadyExists.token, first.body.token);
  const r = await run(io, "gcLink.create", { audience: "designer", label: "copperhaus", confirmPreviewId: "gcl-prev-0005" });
  assert.strictEqual(r.body.existing, true); assert.strictEqual(r.body.token, first.body.token);
  assert.strictEqual(Object.keys(io.store).filter(p => p.startsWith("gc_links/")).length, 1);
});

await ok("a link made in the app between preview and create wins (re-checked under the transaction)", async () => {
  const io = fakeIo();
  await run(io, "gcLink.preview", { audience: "designer", label: "CopperHAUS" }, "gcl-prev-0006");
  const key = gcPortal.designKeyOf("CopperHAUS");
  io.store["gc_links/apptoken0000000000"] = { token: "apptoken0000000000", slug: "copperhaus-zz99", label: "CopperHAUS", gcKey: key, portalId: "p1", revoked: false, audience: "designer", createdAt: "2026-12-08T20:41:00.000Z", contacts: [] };
  // the first read (before the transaction) must not see it: simulate by adding after the plain query
  const plain = io.activeLinksByKey; let calls = 0;
  io.activeLinksByKey = async (k, t) => { calls++; return t ? plain(k, t) : []; };
  const r = await run(io, "gcLink.create", { audience: "designer", label: "CopperHAUS", confirmPreviewId: "gcl-prev-0006" });
  assert.strictEqual(r.body.existing, true); assert.strictEqual(r.body.token, "apptoken0000000000");
  assert.strictEqual(calls, 2);
  assert.strictEqual(Object.keys(io.store).filter(p => p.startsWith("gc_links/")).length, 1);
});

await ok("a builder (or a design team with jobs) is stamped 0 so the heal projects its jobs; contacts normalized", async () => {
  const io = fakeIo();
  const args = { label: "Robison Build Co", contacts: [{ name: "Mike Robison", emailAddr: "mike@robison.test", phone: "801-555-0199" }], accentColor: "#2F5BD9" };
  await run(io, "gcLink.preview", args, "gcl-prev-0007");
  const r = await run(io, "gcLink.create", { ...args, confirmPreviewId: "gcl-prev-0007" });
  assert.strictEqual(r.body.pending, true); assert.strictEqual(r.body.kind, "builder");
  const doc = io.store["gc_links/" + r.body.token];
  assert.strictEqual(doc.audience, undefined); assert.strictEqual(doc.accentColor, "#2F5BD9");
  assert.strictEqual(doc.contacts.length, 1); assert.ok(/^c_[a-f0-9]{6,24}$/.test(doc.contacts[0].id)); assert.strictEqual(doc.contacts[0].email, true);
  assert.deepStrictEqual(io.store["gc_portal/" + doc.portalId], { gcKey: doc.gcKey, projectionVersion: 0 });
  const io2 = fakeIo();
  const a2 = { audience: "designer", label: "CopperHAUS", jobIdsInclude: ["1772863862618"] };
  await run(io2, "gcLink.preview", a2, "gcl-prev-0008");
  const r2 = await run(io2, "gcLink.create", { ...a2, confirmPreviewId: "gcl-prev-0008" });
  assert.strictEqual(r2.body.pending, true);
  assert.deepStrictEqual(io2.store["gc_links/" + r2.body.token].jobIdsInclude, ["1772863862618"]);
});

await ok("an active super-only link on the key shares its mirror (portalId reused), as the callable does", async () => {
  const key = gcPortal.gcKeyOf("Robison Build Co");
  const io = fakeIo({ docs: { "gc_links/super00000000000000": { token: "super00000000000000", gcKey: key, portalId: "sharedportal", revoked: false, kind: "super", superContactId: "c_abcdef12", label: "Robison (Mike)" } } });
  assert.strictEqual(GL.existingFor([io.store["gc_links/super00000000000000"]]), null, "a super link is not a company link");
  await run(io, "gcLink.preview", { label: "Robison Build Co" }, "gcl-prev-0009");
  const r = await run(io, "gcLink.create", { label: "Robison Build Co", confirmPreviewId: "gcl-prev-0009" });
  assert.strictEqual(r.body.created, true); assert.strictEqual(r.body.portalId, "sharedportal");
});

// ── round 2: one change on one existing link ────────────────────────────────
const LINK = { token: "tokbuilder000000001", slug: "robison-ab12", label: "Robison Build Co", gc: "Robison Build Co", gcKey: gcPortal.gcKeyOf("Robison Build Co"), portalId: "pR", revoked: false,
  contacts: [{ id: "c_aaaaaa01", name: "Mike", role: "PM", emailAddr: "mike@robison.test", phone: "", email: false, text: true }, { id: "c_aaaaaa02", name: "Sue", role: "", emailAddr: "", phone: "801-555-0101", email: true, text: true }],
  simproCustomerIds: [], welcomed: {} };
const DESIGN = { token: "tokdesign0000000001", label: "CopperHAUS", gcKey: gcPortal.designKeyOf("CopperHAUS"), portalId: "pD", revoked: false, audience: "designer", contacts: [] };
function editIo({ link = LINK, soakTo = "test-inbox@example.test", hasKey = true } = {}) {
  const io = fakeIo({ docs: { ["gc_links/" + link.token]: clone(link) } });
  io.calls = [];
  io.readLink = async (t) => io.store["gc_links/" + t] ? clone(io.store["gc_links/" + t]) : null;
  io.gcMailState = async () => ({ soakTo, hasKey });
  io.gcCustomerNames = async () => ({ "78": "Robison Build Co" });
  io.gcUpdateLink = async (d) => { io.calls.push(["update", clone(d)]); const cur = io.store["gc_links/" + d.token]; if (d.contacts) cur.contacts = d.contacts.map((c, i) => ({ ...c, id: c.id || "c_new0000" + i })); if (d.simproCustomerIds) cur.simproCustomerIds = d.simproCustomerIds; return { ok: true, welcome: d.contacts ? { sent: 1, failed: 0, to: ["x"], soakedTo: soakTo || null } : null }; };
  io.gcSendTestMail = async (d) => { io.calls.push(["test", clone(d)]); return { ok: true, sentTo: d.to, soakedTo: soakTo || null, jobCount: 3 }; };
  return io;
}
const edit = async (io, args, pid) => { const p = await run(io, "gcLink.previewEdit", args, pid); const r = await run(io, "gcLink.edit", { ...args, confirmPreviewId: pid }); return { p, r }; };

await ok("edit: preview changes nothing and calls nothing; edit needs a matching preview", async () => {
  const io = editIo();
  const p = await run(io, "gcLink.previewEdit", { token: LINK.token, op: "attachCustomers", simproCustomerIds: ["78"] }, "gcl-eprv-0001");
  assert.strictEqual(p.status, 200); assert.deepStrictEqual(p.body.preview.after, [{ id: "78", name: "Robison Build Co" }]);
  assert.deepStrictEqual(io.calls, []); assert.deepStrictEqual(writes(io), []);
  let r = await run(io, "gcLink.edit", { token: LINK.token, op: "attachCustomers", simproCustomerIds: ["78"] });
  assert.match(r.body.refused, /Preview first/);
  r = await run(io, "gcLink.edit", { token: LINK.token, op: "attachCustomers", simproCustomerIds: ["78", "613"], confirmPreviewId: "gcl-eprv-0001" });
  assert.match(r.body.refused, /changed since that preview/);
  r = await run(io, "gcLink.edit", { token: "tokdesign0000000001", op: "attachCustomers", simproCustomerIds: ["78"], confirmPreviewId: "gcl-eprv-0001" });
  assert.strictEqual(r.status, 404);
  assert.deepStrictEqual(io.calls, []);
});

await ok("attachCustomers: the app's own update with the whole list; design and super links refused", async () => {
  const io = editIo();
  const { r } = await edit(io, { token: LINK.token, op: "attachCustomers", simproCustomerIds: ["78"] }, "gcl-eprv-0002");
  assert.strictEqual(r.status, 200, JSON.stringify(r.body)); assert.deepStrictEqual(io.calls, [["update", { token: LINK.token, simproCustomerIds: ["78"] }]]);
  const audit = io.store["duet_writes/" + r.body.requestId];
  assert.deepStrictEqual(audit.before, { simproCustomerIds: [] }); assert.deepStrictEqual(audit.after, { simproCustomerIds: ["78"] });
  assert.match(UN.classify(audit).refused, /Contractors tab/);
  const io2 = editIo({ link: DESIGN });
  const p2 = await run(io2, "gcLink.previewEdit", { token: DESIGN.token, op: "attachCustomers", simproCustomerIds: ["78"] });
  assert.match(p2.body.refused, /design team follows no Simpro customer/);
  assert.match((await run(editIo(), "gcLink.previewEdit", { token: LINK.token, op: "attachCustomers", simproCustomerIds: ["abc"] })).body.refused, /digits only/);
});

await ok("removeContact: the list minus that one; a wrong id refused", async () => {
  const io = editIo();
  const { p, r } = await edit(io, { token: LINK.token, op: "removeContact", contactId: "c_aaaaaa02" }, "gcl-eprv-0003");
  assert.strictEqual(p.body.preview.removing.name, "Sue");
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(io.calls[0][1].contacts.map(c => c.id), ["c_aaaaaa01"]);
  assert.match((await run(editIo(), "gcLink.previewEdit", { token: LINK.token, op: "removeContact", contactId: "c_nope0000" })).body.refused, /No contact/);
});

await ok("addContacts: appended without ids (the app mints them); the welcome line names the test inbox in test mode", async () => {
  const io = editIo({ link: DESIGN });
  const { p, r } = await edit(io, { token: DESIGN.token, op: "addContacts", contacts: [{ name: "Dana", emailAddr: "dana@copperhaus.test" }] }, "gcl-eprv-0004");
  assert.match(p.body.preview.welcomeNow, /Test mode is on: a welcome email, sent now, goes ONLY to the test inbox \(test-inbox@example\.test\), not to dana@copperhaus\.test/);
  assert.strictEqual(r.status, 200);
  const sent = io.calls[0][1].contacts;
  assert.strictEqual(sent.length, 1); assert.strictEqual(sent[0].id, undefined); assert.strictEqual(sent[0].email, true);
  assert.deepStrictEqual(r.body.welcome, { sent: 1, failed: 0, to: ["x"], soakedTo: "test-inbox@example.test" });
});

await ok("setEmails on: only the switched contacts; with test mode OFF the preview says real emails, naming the address", async () => {
  const io = editIo({ soakTo: "" });
  const { p, r } = await edit(io, { token: LINK.token, op: "setEmails", on: true }, "gcl-eprv-0005");
  assert.strictEqual(p.body.preview.change, "Turn emails ON");
  assert.deepStrictEqual(p.body.preview.contacts.map(c => c.name), ["Mike"], "Sue has no address, so only Mike switches");
  assert.match(p.body.preview.welcomeNow, /^TEST MODE IS OFF: a welcome email, sent now, goes for real to mike@robison\.test\.$/);
  assert.match(p.body.preview.fromNow, /TEST MODE IS OFF: the weekday 6:30 AM email and instant alerts from now on goes for real to mike@robison\.test/);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(io.calls[0][1].contacts.find(c => c.id === "c_aaaaaa01").email, true);
  assert.strictEqual(io.calls[0][1].contacts.find(c => c.id === "c_aaaaaa02").email, true, "Sue untouched");
  // already on → refused
  assert.match((await run(io, "gcLink.previewEdit", { token: LINK.token, op: "setEmails", on: true })).body.refused, /already on/);
  // off
  const { r: off } = await edit(io, { token: LINK.token, op: "setEmails", on: false, contactIds: ["c_aaaaaa01"] }, "gcl-eprv-0006");
  assert.strictEqual(off.status, 200); assert.strictEqual(io.calls[1][1].contacts.find(c => c.id === "c_aaaaaa01").email, false);
});

await ok("a preview goes stale when test mode changes in between", async () => {
  const io = editIo();
  await run(io, "gcLink.previewEdit", { token: LINK.token, op: "setEmails", on: true }, "gcl-eprv-0007");
  io.gcMailState = async () => ({ soakTo: "", hasKey: true });
  const r = await run(io, "gcLink.edit", { token: LINK.token, op: "setEmails", on: true, confirmPreviewId: "gcl-eprv-0007" });
  assert.strictEqual(r.status, 409); assert.deepStrictEqual(io.calls, []);
});

await ok("testDigest: only to the test inbox; refused when test mode is off or email isn't set up", async () => {
  const io = editIo();
  const { p, r } = await edit(io, { token: LINK.token, op: "testDigest" }, "gcl-eprv-0008");
  assert.match(p.body.preview.note, /only to the test inbox \(test-inbox@example\.test\)/);
  assert.deepStrictEqual(io.calls, [["test", { token: LINK.token, to: "test-inbox@example.test" }]]);
  assert.strictEqual(r.body.testDigest.sentTo, "test-inbox@example.test");
  assert.match((await run(editIo({ soakTo: "" }), "gcLink.previewEdit", { token: LINK.token, op: "testDigest" })).body.refused, /Test mode is off/);
  assert.match((await run(editIo({ hasKey: false }), "gcLink.previewEdit", { token: LINK.token, op: "testDigest" })).body.refused, /isn't set up/);
});

await ok("testWelcome + toWork (Koy 2026-12-09): the welcome email as a test; toWork goes only to Koy's work inbox, test mode stays on", async () => {
  const io = editIo();
  const { p, r } = await edit(io, { token: LINK.token, op: "testWelcome" }, "gcl-eprv-0020");
  assert.match(p.body.preview.change, /test welcome email/);
  assert.match(p.body.preview.note, /only to the test inbox \(test-inbox@example\.test\)/);
  assert.deepStrictEqual(io.calls, [["test", { token: LINK.token, to: "test-inbox@example.test", welcome: true }]]);
  assert.strictEqual(r.body.testDigest.sentTo, "test-inbox@example.test");
  const io2 = editIo();
  const w = await edit(io2, { token: LINK.token, op: "testWelcome", toWork: true }, "gcl-eprv-0021");
  assert.match(w.p.body.preview.note, /only to Koy's work inbox \(koy@homesteadelectric\.net\)/);
  assert.deepStrictEqual(io2.calls, [["test", { token: LINK.token, to: "koy@homesteadelectric.net", welcome: true, direct: true }]]);
  const io3 = editIo();
  await edit(io3, { token: LINK.token, op: "testDigest", toWork: true }, "gcl-eprv-0022");
  assert.deepStrictEqual(io3.calls, [["test", { token: LINK.token, to: "koy@homesteadelectric.net", direct: true }]]);
  // toWork never takes an address from the caller; anything but true leaves the test inbox.
  const io4 = editIo();
  await edit(io4, { token: LINK.token, op: "testDigest", toWork: "someone@else.test", to: "someone@else.test" }, "gcl-eprv-0023");
  assert.deepStrictEqual(io4.calls, [["test", { token: LINK.token, to: "test-inbox@example.test" }]]);
  // A preview for the test inbox doesn't confirm a send to the work inbox.
  const io5 = editIo();
  await run(io5, "gcLink.previewEdit", { token: LINK.token, op: "testWelcome" }, "gcl-eprv-0024");
  const x = await run(io5, "gcLink.edit", { token: LINK.token, op: "testWelcome", toWork: true, confirmPreviewId: "gcl-eprv-0024" });
  assert.strictEqual(x.status, 409); assert.deepStrictEqual(io5.calls, []);
  assert.match((await run(editIo({ soakTo: "" }), "gcLink.previewEdit", { token: LINK.token, op: "testWelcome", toWork: true })).body.refused, /Test mode is off/);
  assert.match((await run(editIo({ link: { ...LINK, kind: "super" } }), "gcLink.previewEdit", { token: LINK.token, op: "testWelcome" })).body.refused, /super/);
});

await ok("sendGcMail: only Koy's fixed work address with direct:true skips the test-mode reroute", async () => {
  const fs = require("fs"), path = require("path");
  const src = fs.readFileSync(path.join(__dirname, "..", "functions", "index.js"), "utf8");
  assert.match(src, /const GC_KOY_WORK_INBOX = "koy@homesteadelectric\.net";/);
  assert.match(src, /const toKoyWork = direct === true && String\(to \|\| ""\)\.trim\(\)\.toLowerCase\(\) === GC_KOY_WORK_INBOX;\s*if \(cfg\.soakTo && GC_EMAIL_RE\.test\(cfg\.soakTo\) && !toKoyWork\) \{/);
  assert.match(src, /const direct = data\.direct === true && to\.toLowerCase\(\) === GC_KOY_WORK_INBOX;/);
  assert.strictEqual(require("../functions/duetWrites/gcLinks.js").KOY_WORK_INBOX, "koy@homesteadelectric.net");
});

await ok("a revoked link, a bad token or op refuses before anything", async () => {
  const io = editIo({ link: { ...LINK, revoked: true } });
  assert.match((await run(io, "gcLink.previewEdit", { token: LINK.token, op: "testDigest" })).body.refused, /revoked/);
  assert.match((await run(io, "gcLink.previewEdit", { token: "bad token", op: "testDigest" })).body.refused, /token/);
  assert.match((await run(io, "gcLink.previewEdit", { token: LINK.token, op: "rename" })).body.refused, /op must be/);
  assert.deepStrictEqual(io.calls, []);
});

console.log(`\nduet-gclinks-test: ${n} passed`);
})().catch((e) => { console.error("FAIL", e); process.exit(1); });
