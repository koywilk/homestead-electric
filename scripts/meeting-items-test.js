// meeting-items-test.js — SW v699. The meetings' running list (functions/meetingItems.js): who sees which meeting,
// the dollar check, adds, check off and Undo, remove, photos, admins' section edits, and the one-time move of what
// is already typed on the old meeting records. Pure: no Firebase. Runs in prebuild.
"use strict";
const MI = require("../functions/meetingItems.js");
const fs = require("fs"), path = require("path");
let fails = 0;
const ok = (c, m) => { console.log((c ? "ok   " : "FAIL ") + m); if (!c) fails++; };
const T = "2026-12-02T15:00:00.000Z";

const koy = { id: "koy", name: "Koy Wilkinson", access: "admin", title: "foreman" };
const josh = { id: "josh", name: "Josh Cloward", role: "admin" };
const keegan = { id: "keegan", name: "Keegan Wilkinson", title: "foreman", access: "standard" };
const jr = { id: "colby", name: "Colby Ward", title: "jrforeman", access: "standard" };
const lead = { id: "gage", name: "Gage Lund", title: "lead", access: "limited" };
const crew = { id: "seth", name: "Seth Doe", title: "", access: "limited" };
const sub = { id: "gc", name: "Some GC", access: "contractor" };
const gone = { id: "old", name: "Old Guy", title: "foreman", active: false };

// ── Who sees which meeting (Koy, Dec 1) ──
ok(MI.roleOf(koy) === "admin" && MI.roleOf(josh) === "admin", "admins by access, and the legacy admin role");
ok(MI.roleOf(keegan) === "foreman" && MI.roleOf(jr) === "lead" && MI.roleOf(lead) === "lead" && MI.roleOf(crew) === "crew", "foreman, jr. foreman / lead, crew from the Team title");
ok(MI.roleOf(sub) === "none" && MI.roleOf(gone) === "none" && MI.roleOf(null) === "none", "contractors and people turned off see no meetings");
ok(MI.kindsFor("admin").join() === "scramble,lead,foreman,strategy", "admins: all four meetings");
ok(MI.kindsFor("foreman").join() === "lead,foreman", "foremen: Lead and Foreman (\"No, foremen only\")");
ok(MI.kindsFor("lead").join() === "lead" && MI.kindsFor("crew").join() === "lead", "jr. foremen, leads and crew: the Lead Meeting (\"Crew can add\")");
ok(!MI.canSee("foreman", "scramble") && !MI.canSee("lead", "foreman") && !MI.canSee("crew", "strategy"), "\"scramble is only admin\"; Strategy admins only");

// ── Adds ──
const add = (u, d, job) => MI.planAdd({ id: "mi_abc1234", kind: "lead", sec: "notes", text: "Bring the lift", ...d }, u, job || null, T);
let a = add(crew);
ok(a.item && a.item.status === "open" && a.item.by === "Seth Doe" && a.item.byId === "seth" && a.item.at === T, "crew can add to the Lead Meeting, with their name on it");
ok(add(lead, { kind: "foreman" }).refused, "a lead can't add to the Foreman Meeting");
ok(add(keegan, { kind: "scramble" }).refused && add(keegan, { kind: "strategy" }).refused, "a foreman can't add to the Scramble or Strategy");
ok(add(koy, { kind: "scramble", sec: "general" }).item, "an admin adds to the Scramble");
ok(add(crew, { text: "Panel was $4,500 over" }).refused === MI.MONEY_MSG, "dollar figures refused on the Lead Meeting");
ok(add(keegan, { kind: "foreman", text: "Sell price 12k on the change" }).refused === MI.MONEY_MSG, "money words with an amount refused on the Foreman Meeting");
ok(add(koy, { kind: "strategy", sec: "notes", text: "Invoice $12,400 this week" }).item, "dollars are fine on the Friday Strategy (owners only)");
ok(add(crew, { text: "Hours at 92% of bid, 3 days left, PO 12345 on job 1291" }).item, "margin %, hours, days, PO and job numbers pass");
ok(add(crew, { text: "" }).refused && add(crew, { text: "x".repeat(601) }).refused, "empty and too-long text refused");
ok(add(crew, { id: "bad id" }).refused && add(crew, { sec: "Bad Sec!" }).refused, "bad ids and section keys refused");
const job = { id: "j1", simproNo: "#1383", name: "1383 Shaikh Residence - Kamas" };
a = add(crew, { jobId: "j1", jobNo: "9999", jobName: "Typed name" }, job);
ok(a.item.jobId === "j1" && a.item.jobNo === "1383" && a.item.jobName === "1383 Shaikh Residence - Kamas", "the job's number and name come from Command Center, never the typed words");
ok(add(crew, { jobId: "nope" }, null).refused, "a job that isn't in Command Center is refused");
const photo = { url: "https://firebasestorage.googleapis.com/v0/b/x/o/a.jpg", storagePath: "jobs/_tasks/task-photos/mtg_lead/p1.jpg", name: "a.jpg" };
a = add(crew, { text: "", photos: [photo, { url: "https://evil.example/a.jpg", storagePath: "jobs/_tasks/task-photos/mtg_lead/p2.jpg" }, { url: photo.url, storagePath: "other/p.jpg" }] });
ok(a.item && a.item.photos.length === 1 && a.item.photos[0].by === "Seth Doe", "a photo alone is an item; only the app's own Storage photos under the meetings path are kept");
ok(add(lead, { sec: "training", pick: "tp_696_x" }).refused && add(koy, { sec: "training", pick: "tp_696_x" }).item.pick === "tp_696_x", "only admins add Training picks");
// v754: a training from the Trainings tab carries its link (admins, https only).
a = add(koy, { sec: "training", pick: "tr_t_clockin", text: "Training: Clock in and out", link: "https://homestead-electric.web.app/trainings/clock-in.html" });
ok(a.item && a.item.link === "https://homestead-electric.web.app/trainings/clock-in.html" && a.item.pick === "tr_t_clockin", "an admin adds a training with its link");
ok(add(crew, { link: "https://claude.ai/artifact/abc" }).refused, "only admins add links");
ok(add(koy, { link: "http://example.com/x" }).refused && add(koy, { link: "javascript:alert(1)" }).refused && add(koy, { link: "https://u:p@example.com/" }).refused, "a link must be plain https");
ok(!("link" in add(koy, {}).item), "no link, no link field");
ok(MI.itemsAt([{ ...a.item, at: "2026-12-07T00:00:00.000Z", forWeek: "2026-12-09" }], "lead", "2026-12-09").some(x => x.link === a.item.link), "a past week's copy keeps the link");

// ── v761: files and links on an item (Koy 2026-12-08: "being able to add a link or a document would be nice too") ──
{
  const pdf = { id: "f1", url: "https://firebasestorage.googleapis.com/v0/b/x/o/f1.pdf", storagePath: "jobs/_tasks/task-photos/mtg_scramble/f1.pdf", name: "Bid sheet.pdf", size: 120000 };
  let f = add(koy, { kind: "scramble", sec: "general", text: "", files: [pdf] });
  ok(f.item && f.item.files.length === 1 && f.item.files[0].ext === "pdf" && f.item.files[0].by === "Koy Wilkinson" && f.item.files[0].size === 120000, "a file alone is an item, with who added it");
  ok(add(koy, { kind: "scramble", sec: "general", files: [{ ...pdf, url: "https://evil.example/f1.pdf" }] }).refused, "a file from anywhere but the app's Storage is refused");
  ok(add(koy, { kind: "scramble", sec: "general", files: [{ ...pdf, storagePath: "jobs/_tasks/task-photos/mtg_scramble/f1.exe" }] }).refused, "only PDF, Word, Excel, PowerPoint, text and CSV");
  ok(add(koy, { kind: "scramble", sec: "general", files: [{ ...pdf, storagePath: "other/f1.pdf" }] }).refused, "only the meetings' Storage folder");
  ok(add(koy, { kind: "scramble", sec: "general", files: [{ ...pdf, size: 21 * 1024 * 1024 }] }).refused, "over 20 MB refused");
  ok(add(keegan, { kind: "scramble", sec: "general", files: [pdf] }).refused, "a foreman still can't add to the Scramble, file or not");
  ok(!("files" in add(koy, {}).item) && !("links" in add(koy, {}).item), "no files or links, no fields");
  let l = add(crew, { text: "Look at this", links: [{ url: "https://docs.google.com/document/d/abc/edit", name: "Brady's notes" }] });
  ok(l.item && l.item.links.length === 1 && l.item.links[0].name === "Brady's notes" && l.item.links[0].by === "Seth Doe" && /^l[a-z0-9]+$/.test(l.item.links[0].id), "anyone on the meeting adds a link with a name");
  ok(add(crew, { links: [{ url: "http://x.com" }] }).refused && add(crew, { links: [{ url: "javascript:alert(1)" }] }).refused, "links must be https");
  ok(add(crew, { links: [{ url: "https://x.com/a", name: "Owes us $4,500" }] }).refused === MI.MONEY_MSG, "no dollar figures in a link's name");
  const base = { ...f.item, kind: "scramble" };
  ok(MI.planUpdate("file", base, { files: [{ ...pdf, id: "f2", storagePath: "jobs/_tasks/task-photos/mtg_scramble/f2.docx", name: "Scope.docx" }] }, josh, T).patch.files.length === 2, "another admin adds a file");
  ok(MI.planUpdate("file", base, { files: [pdf] }, josh, T).refused, "the same file twice is refused");
  const many = { ...base, files: Array.from({ length: 10 }, (_, i) => ({ ...pdf, storagePath: `jobs/_tasks/task-photos/mtg_scramble/x${i}.pdf` })) };
  ok(/most files/.test(MI.planUpdate("file", many, { files: [{ ...pdf, storagePath: "jobs/_tasks/task-photos/mtg_scramble/y.pdf" }] }, koy, T).refused), "10 files at most");
  const leadIt = { ...l.item, files: [{ ...pdf, storagePath: "jobs/_tasks/task-photos/mtg_lead/f1.pdf", by: "Seth Doe" }] };
  ok(MI.planUpdate("unfile", leadIt, { storagePath: "jobs/_tasks/task-photos/mtg_lead/f1.pdf" }, lead, T).refused, "someone else can't delete your file");
  ok(MI.planUpdate("unfile", leadIt, { storagePath: "jobs/_tasks/task-photos/mtg_lead/f1.pdf" }, crew, T).patch.files.length === 0, "who added the file deletes it");
  ok(MI.planUpdate("unfile", leadIt, { storagePath: "jobs/_tasks/task-photos/mtg_lead/f1.pdf" }, koy, T).patch.files.length === 0, "an admin deletes it");
  const al = MI.planUpdate("addlink", leadIt, { url: "https://drive.google.com/drive/folders/abc", name: "" }, lead, T);
  ok(al.patch && al.patch.links.length === 2 && al.patch.links[1].by === "Gage Lund", "anyone on the meeting adds a link to an item");
  ok(MI.planUpdate("addlink", leadIt, { url: "https://docs.google.com/document/d/abc/edit" }, lead, T).patch === null, "the same link twice adds nothing");
  ok(MI.planUpdate("addlink", leadIt, { url: "ftp://x.com" }, lead, T).refused, "a bad link is refused");
  const lid = l.item.links[0].id;
  ok(MI.planUpdate("unlink", leadIt, { linkId: lid }, lead, T).refused && MI.planUpdate("unlink", leadIt, { linkId: lid }, crew, T).patch.links.length === 0, "only who added the link, or an admin, takes it off");
  ok(MI.planUpdate("file", { ...leadIt, kind: "foreman" }, { files: [pdf] }, crew, T).refused, "no files on a meeting you can't see");
  const past = MI.itemsAt([{ ...leadIt, at: "2026-12-07T00:00:00.000Z", forWeek: "2026-12-09" }], "lead", "2026-12-09")[0];
  ok(past && past.files.length === 1 && past.links.length === 1, "a past week's copy keeps the files and links");
}

// ── Check off, Undo, remove, edit ──
const it = add(lead).item;
let u = MI.planUpdate("done", it, {}, crew, T);
ok(u.patch && u.patch.status === "done" && u.patch.doneBy === "Seth Doe", "anyone on the meeting checks an item off");
const done = { ...it, ...u.patch };
ok(MI.planUpdate("reopen", done, {}, crew, T).patch.status === "open", "Undo puts a checked item back");
ok(MI.planUpdate("done", done, {}, crew, T).patch === null, "checking a checked item does nothing");
ok(MI.planUpdate("remove", it, {}, crew, T).refused, "crew can't remove someone else's item");
ok(MI.planUpdate("remove", it, {}, lead, T).patch.status === "removed" && MI.planUpdate("remove", it, {}, koy, T).patch.status === "removed", "who added it, or an admin, removes it");
const rem = { ...it, status: "removed" };
ok(MI.planUpdate("reopen", rem, {}, crew, T).refused && MI.planUpdate("reopen", rem, {}, lead, T).patch.status === "open", "only who added it (or an admin) puts a removed one back");
ok(MI.planUpdate("edit", it, { text: "Bring the big lift" }, lead, T).patch.text === "Bring the big lift" && MI.planUpdate("edit", it, { text: "x" }, crew, T).refused, "the words: who added it or an admin");
ok(MI.planUpdate("edit", it, { text: "costs $500" }, lead, T).refused === MI.MONEY_MSG, "an edit can't sneak a dollar figure in");
ok(MI.planUpdate("done", { ...it, kind: "foreman" }, {}, lead, T).refused, "a lead can't touch a Foreman Meeting item");
ok(MI.planUpdate("photo", it, { photos: [photo] }, crew, T).patch.photos.length === 1, "anyone on the meeting adds a photo to an item");
const withPh = { ...it, photos: [{ ...photo, by: "Seth Doe" }] };
ok(MI.planUpdate("unphoto", withPh, { storagePath: photo.storagePath }, crew, T).patch.photos.length === 0 && MI.planUpdate("unphoto", withPh, { storagePath: photo.storagePath }, { ...keegan, title: "lead" }, T).refused, "a photo comes off by who added it, the item's owner or an admin");
ok(MI.planUpdate("who", it, { who: "Gage Lund", due: "2026-12-05" }, crew, T).patch.due === "2026-12-05", "who and when on an action item");
ok(MI.planUpdate("sent", it, { needId: "n_mtg_1" }, crew, T).patch.needId === "n_mtg_1" && MI.planUpdate("sent", it, { needId: "../x" }, crew, T).refused, "Send to My Day records the task id");
ok(MI.planUpdate("nope", it, {}, koy, T).refused && MI.planUpdate("done", null, {}, koy, T).refused, "unknown changes and missing items refused");

// ── What a person gets back ──
const items = [
  { id: "1", kind: "lead", sec: "notes", status: "open", at: "2" }, { id: "2", kind: "lead", sec: "hours", status: "open", at: "1" },
  { id: "3", kind: "foreman", sec: "notes", status: "open", at: "1" }, { id: "4", kind: "strategy", sec: "notes", status: "open", at: "1" },
  { id: "5", kind: "lead", sec: "notes", status: "done", doneAt: new Date(Date.parse(T) - 5 * 60e3).toISOString(), at: "1" },
  { id: "6", kind: "lead", sec: "notes", status: "done", doneAt: "2026-11-01T00:00:00Z", at: "1" }];
const now = Date.parse(T);
ok(MI.viewItems(items, crew, now).map(x => x.id).join() === "5,1", "crew: Lead items, not Hours and margin, just-checked ones for Undo, oldest first");
ok(MI.viewItems(items, keegan, now).map(x => x.id).sort().join() === "1,2,3,5", "foremen: Lead (with Hours and margin) and Foreman");
ok(MI.viewItems(items, koy, now).length === 5 && !MI.viewItems(items, koy, now).some(x => x.id === "6"), "admins: everything open; long-checked items gone");

// v701 (Koy: "when a note is check i dont want it to dissapear completly"): checked items stay 14 days, crossed out.
const old = (days) => new Date(Date.parse(T) - days * 864e5).toISOString();
const kept = MI.viewItems([{ id: "a", kind: "lead", sec: "notes", status: "done", doneAt: old(13), at: "1" }, { id: "b", kind: "lead", sec: "notes", status: "done", doneAt: old(15), at: "1" },
  { id: "c", kind: "lead", sec: "notes", status: "removed", removedAt: old(1 / 24), at: "1" }, { id: "d", kind: "lead", sec: "notes", status: "removed", removedAt: old(1 / 200), at: "1" }], crew, now);
ok(MI.DONE_DAYS === 14 && kept.map(x => x.id).join() === "a,d", "v701: checked items come back for 14 days; removed ones only for Undo (15 minutes)");
ok(/items\.where\("doneAt", ">", sinceDone\)/.test(fs.readFileSync(path.join(__dirname, "..", "functions", "index.js"), "utf8")), "v701: meetingsApi reads the checked items of the last 14 days");

// ── Section layouts ──
let L = MI.layoutFor("lead", null, "crew");
ok(L.secs.map(s => s.key).join() === "notes,highlight,lowlight,training,schedule,upcoming,crewout,nextsteps", "the Lead page in its Doc's order; crew don't get Hours and margin");
ok(MI.layoutFor("lead", null, "lead").secs.some(s => s.key === "hours"), "jr. foremen and leads keep Hours and margin (% only)");
ok(MI.layoutFor("foreman", null, "admin").secs.map(s => s.key).join() === "jobs,notes,guys,nextsteps", "Foreman: Jobs, Notes, Guys, Action items (Team check is gone)");
ok(MI.layoutFor("scramble", null, "admin").secs[0].key === "general" && MI.layoutFor("scramble", null, "admin").secs[0].typed, "Scramble opens with General");
ok(MI.planLayout("lead", null, { op: "rename", key: "notes", title: "Notes" }, "foreman").refused, "only admins change sections");
let p = MI.planLayout("lead", null, { op: "rename", key: "highlight", title: "Wins" }, "admin");
ok(MI.layoutFor("lead", p.layout, "admin").secs.find(s => s.key === "highlight").title === "Wins", "rename a section");
p = MI.planLayout("lead", p.layout, { op: "remove", key: "lowlight" }, "admin");
L = MI.layoutFor("lead", p.layout, "admin");
ok(!L.secs.some(s => s.key === "lowlight") && L.removed.some(s => s.key === "lowlight") && MI.layoutFor("lead", p.layout, "crew").removed.length === 0, "remove a section; admins see it under Put back");
p = MI.planLayout("lead", p.layout, { op: "restore", key: "lowlight" }, "admin");
ok(MI.layoutFor("lead", p.layout, "admin").secs.some(s => s.key === "lowlight"), "put a section back");
p = MI.planLayout("lead", p.layout, { op: "add", title: "Safety" }, "admin", "k9x2abc");
L = MI.layoutFor("lead", p.layout, "crew");
ok(p.key === "c_k9x2abc" && L.secs.some(s => s.key === "c_k9x2abc" && s.title === "Safety" && s.typed && s.custom), "add a section: typed, everyone on the meeting sees it");
p = MI.planLayout("lead", p.layout, { op: "move", key: "c_k9x2abc", dir: "up" }, "admin");
const order = MI.layoutFor("lead", p.layout, "admin").secs.map(s => s.key);
ok(order.indexOf("c_k9x2abc") === order.length - 2, "move a section up one");
ok(MI.planLayout("lead", p.layout, { op: "rename", key: "nope", title: "x" }, "admin").refused && MI.planLayout("lead", null, { op: "add", title: "" }, "admin", "abc12").refused, "unknown sections and blank names refused");

// ── One-time move of the old records ──
const cur = { added: { a1: { sec: "notes", text: "Truck 4 needs tires", by: "Koy Wilkinson", at: "2026-12-01T10:00:00Z" }, a2: { sec: "team", text: "Old team note", by: "Koy" }, a3: { sec: "notes", text: "Sold for $9,000" } },
  actions: { x1: { sec: "notes", text: "Call the inspector", who: "Gage Lund", due: "2026-12-04", needId: "n1", sentAt: "s" }, c_y1: { text: "copy of last week" } }, carried: { y2: "done" } };
const prev = { actions: { y1: { text: "Order the gear", who: "Koy Wilkinson" }, y2: { text: "Done already" } } };
const prefs = { added: { z1: { sec: "waiting", text: "1291 Ashcraft waiting on GC", jobId: "j9", jobNo: "1291" } } };
const imp = MI.importPlan("lead", { cur, curId: "lead_2026-12-02", prev, prevId: "lead_2026-11-25", prefs }, T);
ok(imp.length === 5, "this week's adds and action items, last week's not-Done action items and the sticky adds come over");
ok(imp.every(x => MI.ITEM_ID.test(x.id)) && new Set(imp.map(x => x.id)).size === imp.length, "each with an id from where it was");
ok(MI.importPlan("lead", { cur, curId: "lead_2026-12-02", prev, prevId: "lead_2026-11-25", prefs }, T).map(x => x.id).join() === imp.map(x => x.id).join(), "the same ids every time, so it never adds twice");
ok(imp.find(x => x.text === "Old team note").sec === "notes" && imp.find(x => x.text === "1291 Ashcraft waiting on GC").sec === "notes", "a section the page no longer has lands in Notes");
ok(imp.find(x => x.text === "Call the inspector").sec === "nextsteps" && imp.find(x => x.text === "Call the inspector").needId === "n1", "action items keep who, when and their My Day task");
ok(!imp.some(x => /\$/.test(x.text)) && !imp.some(x => x.text === "Done already") && !imp.some(x => x.text === "copy of last week"), "no dollar figures, nothing marked Done, no carried copies");
ok(MI.importPlan("strategy", { cur: { added: { s: { sec: "numbers", text: "Sold for $9,000" } } }, curId: "strategy_2026-12-04" }, T).length === 1, "Strategy keeps its dollars (owners only)");

// ── v712: once a meeting is over, adds go on next week's (Koy: "if the meeting is over, so at 7am it goes to the next weeks automatically") ──
const at = (iso, k) => MI.weekFor(k, Date.parse(iso));
ok(at("2026-12-02T13:29:00Z", "lead") === "2026-12-02", "Lead: Wed 6:29 AM Denver still this week's");
ok(at("2026-12-02T14:00:00Z", "lead") === "2026-12-09", "Lead: from Wed 7:00 AM Denver, next week's");
ok(at("2026-12-03T01:06:00Z", "lead") === "2026-12-09", "Lead: Wed 6:06 PM (the text Koy got) goes on next week's");
ok(at("2026-12-02T14:59:00Z", "foreman") === "2026-12-02" && at("2026-12-02T15:00:00Z", "foreman") === "2026-12-09", "Foreman: over at 8:00 AM");
ok(at("2026-12-01T23:59:00Z", "scramble") === "2026-12-01" && at("2026-12-02T00:00:00Z", "scramble") === "2026-12-08", "Scramble: over at Tue 5:00 PM");
ok(at("2026-12-04T15:59:00Z", "strategy") === "2026-12-04" && at("2026-12-04T16:00:00Z", "strategy") === "2026-12-11", "Strategy: over at Fri 9:00 AM");
ok(at("2026-11-30T15:00:00Z", "lead") === "2026-12-02" && at("2026-12-07T06:59:00Z", "lead") === "2026-12-09", "Monday is the new week; Sunday night is still next week's");
ok(at("2026-07-08T12:59:00Z", "lead") === "2026-07-08" && at("2026-07-08T13:00:00Z", "lead") === "2026-07-15", "summer time: 7:00 AM is 13:00 UTC");
{
  const a = MI.planAdd({ id: "mi_wk00001", kind: "lead", sec: "notes", text: "Next week" }, crew, null, "2026-12-03T01:06:00.000Z");
  ok(a.item && a.item.forWeek === "2026-12-09", "an add after the meeting is saved for next week");
  const b = MI.planAdd({ id: "mi_wk00002", kind: "lead", sec: "notes", text: "This week" }, crew, null, "2026-12-01T18:00:00.000Z");
  ok(b.item && b.item.forWeek === "2026-12-02", "an add before the meeting is saved for this week");
  const old = { id: "mi_wk00003", kind: "lead", sec: "notes", text: "Old", status: "open", at: "2026-12-03T01:06:00.000Z", by: crew.name, byId: crew.id };
  ok(MI.forWeekOf(old) === "2026-12-09", "items saved before v712 get their week from when they were added");
  ok(MI.viewItems([old], crew, Date.parse("2026-12-03T02:00:00Z"))[0].forWeek === "2026-12-09", "the list sends every item's week");
  const now = "2026-12-03T02:00:00.000Z";
  const mv = MI.planUpdate("week", old, { to: "this" }, crew, now);
  ok(mv.patch && mv.patch.forWeek === "2026-12-02", "who added it can move it to this week");
  ok(MI.planUpdate("week", { ...old, forWeek: "2026-12-02" }, { to: "next" }, crew, now).patch.forWeek === "2026-12-09", "and back to next week");
  ok(MI.planUpdate("week", old, { to: "next" }, crew, now).patch === null, "moving to the week it's already on changes nothing");
  ok(!!MI.planUpdate("week", old, { to: "this" }, lead, now).refused && !!MI.planUpdate("week", old, { to: "this" }, koy, now).patch, "only who added it, or an admin, moves it");
  ok(!!MI.planUpdate("week", old, { to: "2027-01-01" }, crew, now).refused, "only this week or next week");
}

// ── v713: a copy of the whole meeting once it's over (Koy: "copies of the whole meeting") ──
ok(new Date(MI.cutoverMs("lead", "2026-12-02")).toISOString() === "2026-12-02T14:00:00.000Z" && new Date(MI.cutoverMs("lead", "2026-07-08")).toISOString() === "2026-07-08T13:00:00.000Z", "a meeting's end, winter and summer time");
ok(MI.lastHeld("lead", Date.parse("2026-12-03T02:00:00Z")) === "2026-12-02" && MI.lastHeld("lead", Date.parse("2026-12-02T13:00:00Z")) === "2026-11-25", "the newest meeting that is over");
{
  const mk = (id, o) => ({ id, kind: "lead", sec: "notes", text: id, status: "open", by: "Gage Lund", ...o });
  const its = [
    mk("mi_open000a", { at: "2026-11-30T16:00:00Z" }),                                                       // open at the meeting
    mk("mi_done000a", { at: "2026-11-30T16:00:00Z", status: "done", doneAt: "2026-12-02T13:40:00Z", doneBy: "Koy" }), // checked off at the meeting
    mk("mi_done000b", { at: "2026-11-20T16:00:00Z", status: "done", doneAt: "2026-11-24T16:00:00Z" }),     // checked off the week before
    mk("mi_late000a", { at: "2026-12-02T14:30:00Z" }),                                                       // added after: next week's
    mk("mi_rmvd000a", { at: "2026-11-30T16:00:00Z", status: "removed", removedAt: "2026-12-01T16:00:00Z" }),  // removed before
    mk("mi_aftr000a", { at: "2026-11-30T16:00:00Z", status: "done", doneAt: "2026-12-03T16:00:00Z" }),     // checked off after: open at the meeting
    { ...mk("mi_frmn000a", { at: "2026-11-30T16:00:00Z" }), kind: "foreman" },
    mk("mi_hour000a", { at: "2026-11-30T16:00:00Z", sec: "hours" }),
  ];
  const got = MI.itemsAt(its, "lead", "2026-12-02");
  const ids = got.map(x => x.id + ":" + x.state).join();
  ok(ids === "mi_open000a:open,mi_aftr000a:open,mi_hour000a:open,mi_done000a:done", "the list as it stood: open at the meeting, then checked off that week (" + ids + ")");
  const snap = MI.buildSnapshot({ kind: "lead", ymd: "2026-12-02", items: its, layoutSaved: { titles: { notes: "Notes!" } },
    record: { prefill: { at: "x", rows: { hours: [{ key: "a" }], schedule: [{ key: "b" }] } }, notes: { notes: "typed" }, junk: 1 }, nowIso: T });
  ok(snap.secs.find(x => x.key === "notes").title === "Notes!" && snap.record.notes.notes === "typed" && !snap.record.junk && snap.takenAt === T, "the copy: sections as named, that week's record, when it was taken");
  ok(MI.viewSnapshot(snap, crew).secs.every(x => x.key !== "hours") && MI.viewSnapshot(snap, crew).items.every(x => x.sec !== "hours") && !MI.viewSnapshot(snap, crew).record.prefill.rows.hours, "crew: no Hours and margin in the copy either");
  ok(!!MI.viewSnapshot(snap, lead).record.prefill.rows.hours, "leads see the copy's Hours and margin, like the live page");
  ok(MI.viewSnapshot({ ...snap, kind: "foreman" }, lead) === null && MI.viewSnapshot({ ...snap, kind: "scramble" }, keegan) === null && MI.viewSnapshot({ ...snap, kind: "strategy" }, keegan) === null, "copies keep each meeting's who-sees-what");
}

// ── Wiring: the callable, the rules ──
const idx = fs.readFileSync(path.join(__dirname, "..", "functions", "index.js"), "utf8");
const body = idx.slice(idx.indexOf("exports.meetingsApi"), idx.indexOf("exports.meetingsApi") + 12000);
ok(/const user = await requireMember\(data\)/.test(body) && /_mi\.roleOf\(user\)/.test(body), "meetingsApi: live team PIN, role from the Team record");
ok(/role !== "admin"\) throw new functions\.https\.HttpsError\("permission-denied", "The Friday Strategy is for admins\."\)/.test(body), "meetingsApi: Strategy records to admins only");
ok(/if \(s\.exists\) \{ out = \{ ok: true, item:/.test(body), "meetingsApi: a retried add adds nothing twice");
ok(/"unsent", "week"\]\.includes\(act\)/.test(body) && /landsOn\[k\] = _mi\.weekFor\(k, nowMs\)/.test(body), "meetingsApi: the move action, and where adds land right now");
ok(/_mi\.viewSnapshot\(snap, user\)/.test(body) && /if \(!kinds\.includes\(kind\)\) throw new functions\.https\.HttpsError\("permission-denied", "You can't open that meeting\."\);\s*if \(act === "snapshots"\)/.test(body), "meetingsApi: past copies only for who sees that meeting");
ok(/exports\.meetingSnapshots = functions[\s\S]{0,200}schedule\("\*\/30 \* \* \* \*"\)/.test(idx) && /_mi\.lastHeld\(kind, nowMs\)/.test(idx) && /let copied = have\.exists;\s*if \(!copied\) \{/.test(idx), "meetingSnapshots: every 30 minutes, one copy per meeting once it's over, never overwritten");
// This week only (Koy 2026-12-08): oneWeek items come off once their meeting is over and copied.
ok(/if \(!copied\) continue;[\s\S]{0,300}where\("oneWeek", "==", true\)\.where\("status", "==", "open"\)/.test(idx) && /status: "removed", removedBy: _mi\.ONE_WEEK_BY/.test(idx), "meetingSnapshots: this-week-only items come off after the copy, marked removed (never deleted)");
{
  const ow = (id, o) => ({ id, kind: "scramble", status: "open", oneWeek: true, forWeek: "2026-12-08", at: "2026-12-08T15:55:00.000Z", ...o });
  const list = [ow("mi_aaaaaa01"), ow("mi_aaaaaa02", { forWeek: "2026-12-15" }), ow("mi_aaaaaa03", { oneWeek: false }), ow("mi_aaaaaa04", { status: "done" }),
    ow("mi_aaaaaa05", { kind: "lead" }), ow("mi_aaaaaa06", { forWeek: "2026-12-01" }), ow("bad id")];
  const got = MI.oneWeekExpired(list, "scramble", "2026-12-08");
  ok(got.join() === "mi_aaaaaa01,mi_aaaaaa06", "this week only: that week's and older open oneWeek items of that meeting, nothing else (" + got.join() + ")");
  ok(MI.oneWeekExpired(list, "scramble", "2026-12-01").join() === "mi_aaaaaa06", "this week only: next week's items stay until their own meeting");
  ok(MI.oneWeekExpired(list, "scramble", "").length === 0 && MI.oneWeekExpired(null, "scramble", "2026-12-08").length === 0, "this week only: no date or no list takes nothing off");
  const at = MI.itemsAt([ow("mi_aaaaaa01")], "scramble", "2026-12-08");
  ok(at.length === 1 && at[0].state === "open", "this week only: the meeting's copy (taken before the sweep) keeps the item");
  const off = MI.itemsAt([ow("mi_aaaaaa01", { status: "removed", removedAt: "2026-12-09T00:30:00.000Z" })], "scramble", "2026-12-15");
  ok(off.length === 0, "this week only: next week's page doesn't show it");
}
ok(/batch\.create\(/.test(body) && !/batch\.(set|update|delete)\(/.test(body), "meetingsApi: the move only creates items that aren't there");
const rules = fs.readFileSync(path.join(__dirname, "..", "firestore.rules"), "utf8");
ok(/allow get: if !meetingId\.matches\('strategy_\.\*'\);/.test(rules) && /allow list: if resource\.data\.type != 'strategy' && resource\.data\.type != 'strategy_prefs';/.test(rules), "rules: Friday Strategy records can't be read from a browser");
ok(!/match \/meeting_items/.test(rules) && !/match \/meeting_layouts/.test(rules) && /match \/\{document=\*\*\} \{\s*allow read, write: if false;/.test(rules), "rules: the running list and layouts are server only (catch-all)");

if (fails) { console.error(`meeting-items-test: ${fails} failed`); process.exit(1); }
console.log("meeting-items-test: all passed");
