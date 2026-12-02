#!/usr/bin/env node
/* duet-meetings-test.js — v676, reworked v706: Claude adds ONE item to a
 * meeting's running list on the Meetings tab (meeting_items, SW v699)
 * (functions/duetWrites/meetings.js, api.js meetingAdd, undo.js).
 *
 * v706 proves: the item is ONE new meeting_items doc in the app's own shape
 * (meetingItems.planAdd: by Claude, via claude, job number + name read here),
 * nothing is written to the old weekly records; any section on the page,
 * renamed and added ones included, removed ones refused; all four meetings
 * (the Scramble too); money refused except the Friday Strategy; who / due only
 * on Action items, who matched to the Team list; the same words open in that
 * section refused; preview writes nothing; replay writes nothing twice; undo
 * marks it removed while it is still open with the same words.
 *
 * Earlier (v676) header, kept for history:
 * Proves: the week is worked out the dashboard's way (Monday-to-Sunday week,
 * Lead / Foreman on Wednesday, Friday Strategy on Friday; "next" by default;
 * past weeks and the Scramble refused); only the per-week sections take an
 * item; a Lead / Foreman item with dollar or cost figures is refused (margin %
 * and hours pass); a named job is read here and saved with its number and
 * name; a who is matched against the Team list; the write is ONE merge set of
 * ONE key that leaves everything else in the record alone, makes next week's
 * record when it doesn't exist, audits in the same transaction and replays by
 * requestId; the same words twice are refused; preview writes nothing; undo
 * takes the key back off while it still reads what the call left, and refuses
 * once someone changed it. No Firebase import. Runs in the prebuild chain.
 */
"use strict";
const assert = require("assert");
const path = require("path");
const root = path.join(__dirname, "..");
const MT = require(path.join(root, "functions", "duetWrites", "meetings.js"));
const api = require(path.join(root, "functions", "duetWrites", "api.js"));
const AD = require(path.join(root, "functions", "duetWrites", "anyDoc.js"));

let n = 0;
const ok = async (name, fn) => { await fn(); n++; console.log("ok   " + name); };
const NOW = "2026-11-21T02:00:00.000Z";
const TODAY = "2026-11-20";   // a Friday (Mountain)
const clone = (x) => JSON.parse(JSON.stringify(x));
function assertNoUndefined(v, p) {
  if (v === undefined) throw new Error('undefined at "' + p + '"');
  if (Array.isArray(v)) v.forEach((x, i) => assertNoUndefined(x, p + "[" + i + "]"));
  else if (v && typeof v === "object") Object.keys(v).forEach(k => assertNoUndefined(v[k], p ? p + "." + k : k));
}
const USERS = [
  { id: "u1", name: "Koy Wilkinson", title: "admin", access: "admin" },
  { id: "u2", name: "Keegan Smith", title: "foreman", access: "manager" },
  { id: "u3", name: "Daegan Jones", title: "foreman", access: "manager" },
  { id: "u4", name: "Old Hand", title: "crew", active: false },
  { id: "u5", name: "Sub Guy", title: "crew", access: "contractor" },
];
const JOB = { id: "1772863862618", name: "Tuhaye Hollow", foreman: "Keegan Smith", archived: false, deleted: false, simproNo: "1393" };
const LEAD_THIS = { type: "lead", date: "2026-11-18", notes: { notes: "typed in the box" }, added: { a1: { sec: "highlight", text: "Pierce passed rough", by: "Koy Wilkinson", at: "2026-11-18T13:00:00.000Z" } },
  actions: { x1: { sec: "nextsteps", text: "Order wire", who: "Keegan Smith", due: "", by: "Koy Wilkinson", at: "2026-11-18T13:05:00.000Z" } }, prefill: { at: "2026-11-18T12:00:00.000Z", rows: {} }, updated_at: "2026-11-18T14:00:00.000Z", saved_by: "Koy Wilkinson" };

function deepMerge(a, b) {
  const out = a && typeof a === "object" && !Array.isArray(a) ? clone(a) : {};
  Object.keys(b).forEach(k => { const v = b[k]; out[k] = v && typeof v === "object" && !Array.isArray(v) && !v.__delete ? deepMerge(out[k], v) : v; });
  return out;
}
function fakeIo({ docs = {}, job = JOB } = {}) {
  const log = [];
  const store = clone(docs);
  const ref = (coll, id) => ({ coll, id, path: coll + "/" + id });
  const setPath = (obj, dotted, v) => { const parts = dotted.split("."); let cur = obj; for (let i = 0; i < parts.length - 1; i++) { if (!(cur[parts[i]] && typeof cur[parts[i]] === "object")) cur[parts[i]] = {}; cur = cur[parts[i]]; } if (v && v.__delete) delete cur[parts[parts.length - 1]]; else cur[parts[parts.length - 1]] = v; };
  const tx = {
    get: async (r) => { log.push(["get", r.path]); const d = store[r.path]; return { exists: !!d, data: () => clone(d) }; },
    create: (r, d) => { assertNoUndefined(d, ""); log.push(["create", r.path, d]); store[r.path] = clone(d); },
    update: (r, d) => { assertNoUndefined(d, ""); log.push(["update", r.path, d]); if (!store[r.path]) throw new Error("update on a missing doc"); const cur = clone(store[r.path]); Object.keys(d).forEach(k => setPath(cur, k, d[k])); store[r.path] = cur; },
    set: (r, d, o) => { assertNoUndefined(d, ""); log.push(["set", r.path, d, o]); store[r.path] = o && o.merge ? deepMerge(store[r.path], d) : clone(d); },
    delete: (r) => { log.push(["delete", r.path]); delete store[r.path]; },
  };
  return {
    log, store, nowIso: () => NOW, todayYmd: () => TODAY, rand: () => "abcde", tz: "America/Denver",
    getAudit: async (id) => store["duet_writes/" + id] || null, countRecent: async () => 0, recentActions: async () => [],
    getJob: async (id) => (job && id === job.id ? clone(job) : null), getUsers: async () => USERS, openNeeds: async () => [],
    runTx: async (fn) => fn(tx),
    openMeetingItems: async () => Object.keys(store).filter(k => k.startsWith("meeting_items/")).map(k => ({ ...clone(store[k]), id: k.split("/")[1] })).filter(x => x.status === "open"), auditRef: (id) => ref("duet_writes", id), jobRef: (id) => ref("jobs", id), needRef: (id) => ref("needs", id),
    anyRef: (coll, id) => { const why = AD.neverReason(coll, id); if (why) throw new api.Refusal(400, why); return ref(coll, id); },
    deleteField: () => ({ __delete: true }), serverTimestamp: () => ({ __serverTimestamp: true }), arrayUnion: (...x) => ({ __arrayUnion: x }),
  };
}
let seq = 0;
const rid = () => "mtg-test-" + String(++seq).padStart(4, "0");
const run = (io, action, args, id) => api.handle({ requestId: id || rid(), action, email: "koy@homesteadelectric.net", args }, io);
const writes = (io) => io.log.filter(l => ["create", "update", "set", "delete"].includes(l[0]) && !String(l[1]).startsWith("duet_writes/"));

(async () => {
const LAYOUT = { order: [], titles: { highlight: "Wins" }, removed: ["crewout"], custom: [{ key: "c_safety1", title: "Safety" }] };
const item = (io) => Object.keys(io.store).filter(k => k.startsWith("meeting_items/")).map(k => io.store[k]);

await ok("meeting.addItem is an action; kinds and sections come from the meeting's page (titles, keys, renamed, custom; removed refused)", () => {
  assert.ok(api.ACTIONS.includes("meeting.addItem"));
  assert.strictEqual(MT.kindOf("Lead Meeting"), "lead"); assert.strictEqual(MT.kindOf("Friday Strategy"), "strategy"); assert.strictEqual(MT.kindOf("Foreman"), "foreman"); assert.strictEqual(MT.kindOf("Weekly Scramble"), "scramble");
  assert.deepStrictEqual(MT.secOf("lead", null, "Highlight"), { sec: "highlight", label: "Highlight" });
  assert.deepStrictEqual(MT.secOf("lead", LAYOUT, "wins"), { sec: "highlight", label: "Wins" }, "renamed title");
  assert.deepStrictEqual(MT.secOf("lead", LAYOUT, "Highlight"), { sec: "highlight", label: "Wins" }, "the default title still finds it");
  assert.deepStrictEqual(MT.secOf("lead", LAYOUT, "safety"), { sec: "c_safety1", label: "Safety" }, "an admin's added section");
  assert.deepStrictEqual(MT.secOf("lead", LAYOUT, "Crew out"), { removed: "Crew out" });
  assert.strictEqual(MT.secOf("lead", null, "action items").sec, "nextsteps");
  assert.strictEqual(MT.secOf("foreman", null, "Team check").sec, "notes", "old Foreman section lands in Notes");
  assert.strictEqual(MT.secOf("scramble", null, "General").sec, "general");
  assert.strictEqual(MT.secOf("lead", null, "nowhere"), null);
  assert.strictEqual(MT.nextMeeting("2026-12-02", "lead"), "2026-12-02", "Wednesday: today's meeting");
  assert.strictEqual(MT.nextMeeting("2026-12-03", "lead"), "2026-12-09");
  assert.strictEqual(MT.nextMeeting("2026-12-02", "strategy"), "2026-12-04");
});

await ok("check: money refused everywhere but the Friday Strategy; Scramble allowed now; shapes", () => {
  assert.strictEqual(MT.check({ meeting: "lead", text: "x" }).section, "notes", "Notes by default");
  assert.strictEqual(MT.check({ meeting: "scramble", text: "x" }).section, "general", "Scramble: General by default");
  assert.ok(!MT.check({ meeting: "strategy", section: "Job numbers", text: "Pierce is $4,000 over" }).refused, "owners meeting: dollars allowed");
  assert.match(MT.check({ meeting: "lead", text: "Pierce is $4,000 over" }).refused, /dollar or cost/);
  assert.match(MT.check({ meeting: "scramble", text: "Wire is $2.10 a foot" }).refused, /dollar or cost/);
  assert.match(MT.check({ meeting: "foreman", text: "material cost 3400 on Pierce" }).refused, /dollar or cost/);
  assert.ok(!MT.check({ meeting: "lead", text: "Pierce margin is 38%, 40 hours over bid" }).refused, "margin % and hours are fine");
  assert.match(MT.check({ meeting: "lead", text: "x", due: "Friday" }).refused, /YYYY-MM-DD/);
  assert.match(MT.check({ meeting: "lead", text: "   " }).refused, /empty/);
  assert.match(MT.check({ meeting: "lead", text: "y".repeat(601) }).refused, /600/);
  assert.match(MT.check({ meeting: "nope", text: "x" }).refused, /meeting must be/);
  assert.match(MT.check({ meeting: "lead", text: "x", jobId: "abc" }).refused, /jobId/);
});

await ok("preview: answers what would be written, writes nothing, audits nothing", async () => {
  const io = fakeIo();
  const r = await run(io, "meeting.addItem", { meeting: "lead", section: "Notes", text: "Talk through cut sheets", jobId: JOB.id, preview: true });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.strictEqual(r.body.preview, true); assert.strictEqual(r.body.wrote, false);
  assert.strictEqual(r.body.section, "Notes"); assert.strictEqual(r.body.text, "Talk through cut sheets");
  assert.strictEqual(r.body.jobNo, "1393"); assert.strictEqual(r.body.jobName, "Tuhaye Hollow"); assert.strictEqual(r.body.nextMeeting, "2026-11-25");
  assert.strictEqual(writes(io).length, 0); assert.strictEqual(Object.keys(io.store).length, 0);
});

await ok("add with a job: ONE new meeting_items doc in the app's shape, nothing on the weekly records; audited; replay writes nothing twice", async () => {
  const io = fakeIo({ docs: { "meetings/lead_2026-11-18": LEAD_THIS } });
  const r = await run(io, "meeting.addItem", { meeting: "lead", week: "next", section: "notes", text: "Talk through cut sheets", jobId: JOB.id }, "mtg-add-0001");
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.strictEqual(r.body.itemId, "mi_clmtgadd0001");
  const d = io.store["meeting_items/mi_clmtgadd0001"];
  assert.deepStrictEqual(d, { id: "mi_clmtgadd0001", kind: "lead", sec: "notes", text: "Talk through cut sheets", status: "open", jobId: JOB.id, jobNo: "1393", jobName: "Tuhaye Hollow",
    who: "", due: "", photos: [], pick: "", via: "claude", by: "Claude", byId: "", at: NOW, updatedAt: NOW });
  assert.deepStrictEqual(io.store["meetings/lead_2026-11-18"], LEAD_THIS, "the old record is untouched");
  assert.ok(!io.store["meetings/lead_2026-11-25"], "no new weekly record");
  assert.strictEqual(writes(io).length, 1); assert.strictEqual(writes(io)[0][0], "create");
  const a = io.store["duet_writes/mtg-add-0001"];
  assert.strictEqual(a.action, "meeting.addItem"); assert.strictEqual(a.coll, "meeting_items"); assert.strictEqual(a.docId, "mi_clmtgadd0001");
  assert.strictEqual(a.path, "status"); assert.strictEqual(a.before, "removed"); assert.strictEqual(a.after, "open"); assert.deepStrictEqual(a.item, d);
  assert.match(r.body.shows, /Meetings tab, Weekly Lead Meeting → Notes, "Added by Claude"/);
  const again = await run(io, "meeting.addItem", { meeting: "lead", section: "notes", text: "Talk through cut sheets", jobId: JOB.id }, "mtg-add-0001");
  assert.strictEqual(again.body.replayed, true); assert.strictEqual(writes(io).length, 1);
});

await ok("sections from the saved layout; Scramble and Strategy take items; who matched; same words open twice refused; checked-off words can come back", async () => {
  const io = fakeIo({ docs: { "meeting_layouts/lead": LAYOUT } });
  const w = await run(io, "meeting.addItem", { meeting: "lead", section: "Wins", text: "Pierce passed rough" });
  assert.strictEqual(w.status, 200, JSON.stringify(w.body)); assert.strictEqual(w.body.section, "Wins"); assert.strictEqual(w.body.sec, "highlight");
  const sf = await run(io, "meeting.addItem", { meeting: "lead", section: "Safety", text: "Ladders tied off" });
  assert.strictEqual(sf.status, 200, JSON.stringify(sf.body)); assert.strictEqual(sf.body.sec, "c_safety1");
  const gone = await run(io, "meeting.addItem", { meeting: "lead", section: "Crew out", text: "x" });
  assert.strictEqual(gone.status, 400); assert.match(gone.body.refused, /taken off/);
  const bad = await run(io, "meeting.addItem", { meeting: "lead", section: "Nowhere", text: "x" });
  assert.match(bad.body.refused, /Notes, Wins, Lowlight, Training/);
  const act = await run(io, "meeting.addItem", { meeting: "lead", section: "Action items", text: "Call the inspector about Pierce", who: "keegan", due: "2026-11-24" });
  assert.strictEqual(act.status, 200, JSON.stringify(act.body)); assert.strictEqual(act.body.who, "Keegan Smith");
  const mine = item(io).find(x => x.text === "Call the inspector about Pierce");
  assert.strictEqual(mine.who, "Keegan Smith"); assert.strictEqual(mine.due, "2026-11-24"); assert.strictEqual(mine.sec, "nextsteps");
  const whoNotes = await run(io, "meeting.addItem", { meeting: "lead", section: "notes", text: "x", who: "Keegan" });
  assert.match(whoNotes.body.refused, /who is only/);
  const dup = await run(io, "meeting.addItem", { meeting: "lead", section: "wins", text: "pierce passed ROUGH" });
  assert.strictEqual(dup.status, 409); assert.match(dup.body.refused, /already open in Wins/);
  item(io).find(x => x.text === "Pierce passed rough").status = "done";
  const back = await run(io, "meeting.addItem", { meeting: "lead", section: "wins", text: "Pierce passed rough" });
  assert.strictEqual(back.status, 200, "a checked-off item doesn't block the same words");
  const scr = await run(io, "meeting.addItem", { meeting: "scramble", text: "Order the Lot 10 panel" });
  assert.strictEqual(scr.status, 200, JSON.stringify(scr.body)); assert.strictEqual(scr.body.sec, "general");
  const str = await run(io, "meeting.addItem", { meeting: "strategy", section: "Job numbers", text: "Pierce is $4,000 over" });
  assert.strictEqual(str.status, 200, JSON.stringify(str.body));
  const nobody = await run(io, "meeting.addItem", { meeting: "lead", section: "actions", text: "x", who: "Old Hand" });
  assert.strictEqual(nobody.status, 404);
  const sub = await run(io, "meeting.addItem", { meeting: "lead", section: "actions", text: "x", who: "Sub Guy" });
  assert.strictEqual(sub.status, 404, "contractors aren't on the meeting");
  const nojob = await run(io, "meeting.addItem", { meeting: "lead", text: "x", jobId: "1700000000000" });
  assert.strictEqual(nojob.status, 404);
  assert.ok(Object.keys(io.store).every(k => !k.startsWith("meetings/")), "nothing ever on the old records");
});

await ok("refusals before any read are audited and write nothing", async () => {
  const io = fakeIo();
  const r = await run(io, "meeting.addItem", { meeting: "lead", text: "Wire is $2.10 a foot now" }, "mtg-money-0001");
  assert.strictEqual(r.status, 400); assert.strictEqual(writes(io).length, 0);
  assert.strictEqual(io.store["duet_writes/mtg-money-0001"].ok, false);
});

await ok("undo marks the item removed (the app's remove); refused once it was checked off or its words changed", async () => {
  const io = fakeIo();
  await run(io, "meeting.addItem", { meeting: "lead", section: "training", text: "Color matching devices on painted walls" }, "mtg-undo-0001");
  const u = await run(io, "undo.apply", { requestId: "mtg-undo-0001" });
  assert.strictEqual(u.status, 200, JSON.stringify(u.body));
  const d = io.store["meeting_items/mi_clmtgundo0001"];
  assert.strictEqual(d.status, "removed"); assert.strictEqual(d.removedAt, NOW); assert.strictEqual(d.text, "Color matching devices on painted walls");
  await run(io, "meeting.addItem", { meeting: "lead", section: "training", text: "Box fill on 4 square boxes" }, "mtg-undo-0002");
  io.store["meeting_items/mi_clmtgundo0002"].text = "Box fill, edited in the meeting";
  const u2 = await run(io, "undo.apply", { requestId: "mtg-undo-0002" });
  assert.strictEqual(u2.status, 400); assert.match(u2.body.refused, /Changed since/);
  await run(io, "meeting.addItem", { meeting: "lead", section: "training", text: "Arc fault breakers" }, "mtg-undo-0003");
  io.store["meeting_items/mi_clmtgundo0003"].status = "done";
  const u3 = await run(io, "undo.apply", { requestId: "mtg-undo-0003" });
  assert.strictEqual(u3.status, 400); assert.match(u3.body.refused, /Changed since/);
  assert.strictEqual(io.store["meeting_items/mi_clmtgundo0003"].status, "done");
});

await ok("an undo of an old (v676) record add still takes its key back off", async () => {
  const OLD = clone(LEAD_THIS); OLD.added.cl_old_1 = { sec: "notes", text: "Old add", jobId: "", jobNo: "", by: "Claude", at: NOW };
  const io = fakeIo({ docs: { "meetings/lead_2026-11-18": OLD, "duet_writes/mtg-old-0001": { requestId: "mtg-old-0001", action: "meeting.addItem", ok: true, coll: "meetings", docId: "lead_2026-11-18", path: "added.cl_old_1", before: null, after: OLD.added.cl_old_1, at: NOW } } });
  const u = await run(io, "undo.apply", { requestId: "mtg-old-0001" });
  assert.strictEqual(u.status, 200, JSON.stringify(u.body));
  assert.ok(!io.store["meetings/lead_2026-11-18"].added.cl_old_1);
});

console.log(`\nduet-meetings-test: ${n} passed`);
})().catch(e => { console.error(e); process.exit(1); });
