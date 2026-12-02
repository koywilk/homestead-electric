#!/usr/bin/env node
/* scramble-to-lead-test.js — v693: "Add to lead meeting" on the Weekly Scramble (src/scrambleToLead.js and its
 * wiring in OdMeetings, src/App.js).
 *
 * Proves: the week math (a Tuesday Scramble adds to the next day's Wednesday Lead Meeting, the same Monday-to-Sunday
 * week as the server's meetings.js; a past Scramble goes to the next one coming up, never a passed one); a typed
 * section writes added.<id> and Action items writes actions.<id>, in the shape the Lead page and meetings.js use;
 * the money check is reports.js's foreman cut, line for line; the same words twice in a section are refused; the
 * write is ONE merge set of ONE key on meetings/lead_<Wed>; undo removes only the adder's own key; and the App.js
 * wiring never writes meetings/scramble__prefs. No Firebase import. Runs in the prebuild chain.
 */
"use strict";
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const root = path.join(__dirname, "..");
const SL = require(path.join(root, "src", "scrambleToLead.js"));
const MT = require(path.join(root, "functions", "duetWrites", "meetings.js"));
const RP = require(path.join(root, "functions", "duetWrites", "reports.js"));

let n = 0;
const ok = (name, fn) => { fn(); n++; console.log("ok   " + name); };
const NOW = "2026-12-01T23:10:00.000Z";
const DEL = { __delete: true };
const ctx = (over) => ({ me: "Koy Wilkinson", nowIso: NOW, leadYmd: "2026-12-02", scrambleYmd: "2026-12-01", ...(over || {}) });
const add = (f, live, over, iid) => SL.plan(SL.check(f, (over && over.me) || "Koy Wilkinson"), live, ctx(over), iid || "abc123");

// ── Week math ────────────────────────────────────────────────────────────────
ok("Tue Scramble 12/1 → Wed Lead 12/2 (same week)", () => {
  assert.strictEqual(SL.leadYmd("2026-12-01"), "2026-12-02");
  assert.strictEqual(SL.targetLead("2026-12-01", "2026-12-01"), "2026-12-02");
  assert.strictEqual(SL.shortDay("2026-12-02"), "Wed 12/2");
});
ok("week math matches the server's meetingYmd for every day of three weeks", () => {
  for (let d = 0; d < 21; d++) {
    const x = new Date(Date.UTC(2026, 10, 23 + d)), ymd = x.toISOString().slice(0, 10);
    assert.strictEqual(SL.leadYmd(ymd), MT.meetingYmd(ymd, "lead"), ymd);
  }
});
ok("Sunday belongs to the week before (Monday-to-Sunday)", () => {
  assert.strictEqual(SL.leadYmd("2026-12-06"), "2026-12-02");
  assert.strictEqual(SL.leadYmd("2026-12-07"), "2026-12-09");
});
ok("this week's Scramble, added Wednesday morning → still today's Lead", () => assert.strictEqual(SL.targetLead("2026-12-01", "2026-12-02"), "2026-12-02"));
ok("this week's Scramble looked at Thursday → next Wednesday, never the passed one", () => assert.strictEqual(SL.targetLead("2026-12-01", "2026-12-03"), "2026-12-09"));
ok("a past Scramble → the next Lead Meeting coming up", () => {
  assert.strictEqual(SL.targetLead("2026-11-17", "2026-12-01"), "2026-12-02");
  assert.strictEqual(SL.targetLead("2026-11-17", "2026-12-05"), "2026-12-09");
});
ok("not next week's: an add this week lands on this week's record, not the next", () => {
  const p = add({ sec: "notes", text: "Ladder safety" });
  assert.strictEqual(p.docId, "lead_2026-12-02");
  assert.notStrictEqual(p.docId, "lead_2026-12-09");
});
ok("plan refuses a date that isn't a Wednesday", () => assert.ok(add({ sec: "notes", text: "x" }, null, { leadYmd: "2026-12-01" }).refused));

// ── Typed section vs action field, the item shape ────────────────────────────
for (const sec of ["notes", "highlight", "lowlight", "training"]) {
  ok(`${sec} → added.<id>, the Lead page's typed shape`, () => {
    const p = add({ sec, text: "Good week on Sandlin" });
    assert.strictEqual(p.field, "added");
    assert.deepStrictEqual(Object.keys(p.write).sort(), ["added", "date", "saved_by", "type", "updated_at"]);
    assert.strictEqual(p.write.type, "lead"); assert.strictEqual(p.write.date, "2026-12-02");
    assert.deepStrictEqual(Object.keys(p.write.added), ["abc123"]);
    const it = p.write.added.abc123;
    for (const k of ["sec", "text", "jobId", "jobNo", "by", "at"]) assert.ok(k in it, k);
    assert.strictEqual(it.sec, sec); assert.strictEqual(it.by, "Koy Wilkinson"); assert.strictEqual(it.at, NOW);
    assert.strictEqual(p.write.saved_by, "Koy Wilkinson");
  });
}
ok("Action items → actions.<id> with who and due", () => {
  const p = add({ sec: "nextsteps", text: "Call the inspector", who: "Colby Smith", due: "2026-12-04" });
  assert.strictEqual(p.field, "actions");
  assert.ok(!("added" in p.write));
  const it = p.write.actions.abc123;
  assert.strictEqual(it.sec, "nextsteps"); assert.strictEqual(it.who, "Colby Smith"); assert.strictEqual(it.due, "2026-12-04");
  for (const k of ["sec", "text", "who", "due", "by", "at"]) assert.ok(k in it, k);
});
ok("who and due are dropped on a typed section", () => {
  const it = add({ sec: "notes", text: "x", who: "Colby", due: "2026-12-04" }).item;
  assert.ok(!("who" in it) && !("due" in it));
});
ok("a bad due date is refused", () => assert.ok(SL.check({ sec: "nextsteps", text: "x", due: "Friday" }, "Koy").refused));
ok("the Lead page renders it with no change: applyPrefs shows text, job # and 'Added by Koy'", () => {
  const M = require(path.join(root, "src", "meetingModel.js"));
  const p = add({ sec: "highlight", text: "Passed rough", job: { id: "1700000000000", name: "Sandlin", simproNo: "1482" } });
  const { rows } = M.applyPrefs([], "highlight", { hidden: {}, added: p.write.added });
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].title, "Sandlin: Passed rough");
  assert.strictEqual(rows[0].no, "1482");
  assert.strictEqual(rows[0].jobId, "1700000000000");
  assert.strictEqual(rows[0].detail, "Added by Koy");
});
ok("a job saves its number and name (and leads the text, the server's way)", () => {
  const it = add({ sec: "nextsteps", text: "Order the panel", job: { id: "1700000000000", name: "Sandlin", simproNo: "1482" } }).item;
  assert.strictEqual(it.jobNo, "1482"); assert.strictEqual(it.jobName, "Sandlin"); assert.strictEqual(it.text, "Sandlin: Order the panel");
  const it2 = add({ sec: "notes", text: "Sandlin needs a crew", job: { id: "1700000000000", name: "Sandlin", simproNo: "1482" } }).item;
  assert.strictEqual(it2.text, "Sandlin needs a crew");
});
// v706: Claude's server writer (meetings.js) now adds to the Meetings tab's running list (meeting_items), not to
// the weekly records, so this checks the record shape the old Lead page reads on its own.
ok("the weekly record's item shape (bar who added it and the Scramble tag)", () => {
  const job = { id: "1700000000000", name: "Sandlin", simproNo: "1482" };
  const want = { notes: ["at", "by", "jobId", "jobNo", "sec", "text"], nextsteps: ["at", "by", "due", "jobId", "jobNo", "sec", "text", "who"] };
  for (const [sec, extra] of [["notes", {}], ["nextsteps", { due: "2026-12-04" }]]) {
    const app = add({ sec, text: "Order the panel", job, ...extra }).item;
    const mine = { ...app }; delete mine.from; delete mine.scramble; delete mine.jobName;
    assert.deepStrictEqual(Object.keys(mine).sort(), want[sec], sec);
    assert.strictEqual(mine.text, "Sandlin: Order the panel"); assert.strictEqual(mine.jobNo, "1482"); assert.strictEqual(mine.sec, sec);
  }
});
ok("by is the signed-in person, never Claude; no name → refused", () => {
  assert.strictEqual(add({ sec: "notes", text: "x" }, null, { me: "Josh Cloward" }).item.by, "Josh Cloward");
  assert.ok(SL.check({ sec: "notes", text: "x" }, "").refused);
});
ok("over 500 characters → refused; empty → refused; unknown section → refused", () => {
  assert.ok(SL.check({ sec: "notes", text: "a".repeat(501) }, "Koy").refused);
  assert.ok(!SL.check({ sec: "notes", text: "a".repeat(500) }, "Koy").refused);
  assert.ok(SL.check({ sec: "notes", text: "   " }, "Koy").refused);
  assert.ok(SL.check({ sec: "hours", text: "x" }, "Koy").refused);
  assert.ok(SL.check({ sec: "team", text: "x" }, "Koy").refused);
});

// ── Money ────────────────────────────────────────────────────────────────────
const LINES = [
  "Sandlin is $4,000 over", "USD 300 on wire", "-$300 credit", "$ 12", "The cost came in at 4200", "We billed 12000 last week",
  "profit was 3500", "payroll 9000", "Sold 2 jobs for 40000",
  "Margin is 22%", "We are at 120 hours", "3 days behind", "14 cans left", "4 people on site", "120 ft of tape",
  "PO 4471 came in", "Quote #881 sent", "invoice #881", "Cost center 3 is wrong", "overhead lights in the garage",
  "Inspection 11/25 at 7:00 AM", "Job 1482 needs a crew", "Great week, no callbacks", "Talk about pricing", "cost 2026-11-25",
];
ok("the money check agrees with reports.js's foreman cut on every line", () => {
  for (const l of LINES) assert.strictEqual(SL.isMoney(l), RP.hasDollars(l) || RP.moneyText(l), l);
});
ok("dollars refused with the inline words; margin %, hours, days pass", () => {
  for (const l of ["Sandlin is $4,000 over", "The cost came in at 4200", "profit was 3500"]) assert.strictEqual(SL.check({ sec: "notes", text: l }, "Koy").refused, SL.MONEY_MSG, l);
  assert.strictEqual(SL.MONEY_MSG, "Leave dollar figures out, leads see this.");
  for (const l of ["Margin is 22%", "We are at 120 hours", "3 days behind"]) assert.ok(!SL.check({ sec: "notes", text: l }, "Koy").refused, l);
});
ok("money in an action item is refused too", () => assert.ok(SL.check({ sec: "nextsteps", text: "Bill them $500" }, "Koy").refused));

// ── No duplicates ────────────────────────────────────────────────────────────
const LIVE = {
  type: "lead", date: "2026-12-02",
  notes: { notes: "typed in the box" },
  added: { old1: { sec: "highlight", text: "Passed rough on Sandlin", by: "Brady Nelson", at: "2026-11-30T10:00:00Z" } },
  actions: { act1: { sec: "nextsteps", text: "Call the inspector", who: "Colby", by: "Josh Cloward", at: "2026-11-30T10:00:00Z" } },
};
ok("the same words in that section that week (anyone's) → not twice", () => {
  assert.ok(add({ sec: "highlight", text: "passed ROUGH on sandlin!" }, LIVE).refused);
  assert.ok(add({ sec: "nextsteps", text: "Call the inspector." }, LIVE).refused);
});
ok("the same words in another section are fine", () => assert.ok(!add({ sec: "lowlight", text: "Passed rough on Sandlin" }, LIVE).refused));
ok("a record that isn't a Lead Meeting is refused", () => assert.ok(add({ sec: "notes", text: "x" }, { type: "scramble" }).refused));
ok("never touches the notes box, other items, or anything else on the record", () => {
  const p = add({ sec: "highlight", text: "New one" }, LIVE);
  assert.ok(!("notes" in p.write) && !("actions" in p.write) && !("hidden" in p.write) && !("edits" in p.write) && !("prefill" in p.write));
  assert.deepStrictEqual(Object.keys(p.write.added), ["abc123"]);
});

// ── Undo ─────────────────────────────────────────────────────────────────────
const mine = { ...LIVE, added: { ...LIVE.added, me1: { sec: "notes", text: "Mine", by: "Koy Wilkinson", from: "scramble", at: NOW } },
  actions: { ...LIVE.actions, me2: { sec: "nextsteps", text: "Sent", who: "Colby", by: "Koy Wilkinson", from: "scramble", needId: "need_x", sentAt: NOW, at: NOW } } };
ok("undo removes only the adder's own key", () => {
  const u = SL.undoPatch({ id: "me1", field: "added" }, mine, "Koy Wilkinson", NOW, DEL);
  assert.deepStrictEqual(u.write, { added: { me1: DEL }, updated_at: NOW, saved_by: "Koy Wilkinson" });
});
ok("undo refuses someone else's item, a gone item, and one already on My Day", () => {
  assert.ok(SL.undoPatch({ id: "me1", field: "added" }, mine, "Josh Cloward", NOW, DEL).refused);
  assert.ok(SL.undoPatch({ id: "old1", field: "added" }, mine, "Koy Wilkinson", NOW, DEL).refused);
  assert.ok(SL.undoPatch({ id: "nope", field: "added" }, mine, "Koy Wilkinson", NOW, DEL).refused);
  assert.ok(SL.undoPatch({ id: "me2", field: "actions" }, mine, "Koy Wilkinson", NOW, DEL).refused);
});
ok("'Added this week' lists only what came from the Scramble, oldest first", () => {
  const l = SL.addedFromScramble(mine);
  assert.deepStrictEqual(l.map(x => x.id), ["me1", "me2"]);
  assert.strictEqual(l[0].label, "Notes"); assert.strictEqual(l[1].field, "actions");
  assert.deepStrictEqual(SL.addedFromScramble(null), []);
});

// ── The App.js wiring never writes scramble__prefs ───────────────────────────
ok("App.js: the Add to lead meeting card writes only to the Lead Meeting's running list, never scramble__prefs", () => {
  const src = fs.readFileSync(path.join(root, "src", "App.js"), "utf8");
  const a = src.indexOf("const SL = ScrambleToLead;"), b = src.indexOf("const md = mdoc || {};", a);
  assert.ok(a > 0 && b > a, "block found");
  const block = src.slice(a, b);
  assert.ok(!/__prefs|savePrefs|saveMtg|saveCalPrefs/.test(block), "no prefs or this-meeting writes");
  // v699: the card writes nothing itself any more; its line goes on the Lead Meeting's running list through
  // MtgComposer (kind "lead", via "scramble"), i.e. the meetingsApi callable, which runs the same dollar check.
  assert.ok(!/doc\(db,\s*"meetings"/.test(block), "no direct meeting-record writes");
  assert.ok(/<MtgComposer key=\{ltl\.sec\} kind="lead" sec=\{ltl\.sec\}[^>]*via="scramble"/.test(block), "the line goes to the Lead Meeting's list, marked from the Scramble");
  assert.ok(!/updateDoc|deleteDoc|setDoc\(|runTransaction/.test(block), "no other writes");
  assert.ok(src.includes('import ScrambleToLead from "./scrambleToLead"'));
  assert.ok(/kind === "scramble" && ltlTarget \? ltlView\(\)/.test(src), "only on the Scramble");
});

console.log(`scramble-to-lead-test: ${n} checks passed`);
