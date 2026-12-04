#!/usr/bin/env node
/* claude-sheets-test.js — gate for the Sheets panel in the dashboard's Claude section (SW v718).
 *
 * Koy, 2026-12-02: "i dont want everyone able to access my bonus tracker as example"; 2026-12-03:
 * "lets just make it so i paste every link i guess and so i can paste nore links in the futre without
 * having to update the dashboard and re deploy". Links are pasted by Koy, kept in the server-only doc
 * claude_sheets/koy, and read or changed only through the claudeSheets callable (live admin PIN, then
 * Koy's own record). Checks: Google links only (anything else is left out), one row per file, names,
 * rename and remove, Koy alone may use it, the callable gates, the rules close the collection, and no
 * sheet link of Koy's sits in the app bundle.
 */
"use strict";
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const S = require("../functions/claudeSheets.js");

let n = 0;
const check = (label, fn) => { try { fn(); n++; console.log("  ok  " + label); } catch (e) { console.error("  FAIL " + label + "\n       " + (e && e.stack || e)); process.exit(1); } };
const NOW = "2026-12-03T06:00:00.000Z";
let seq = 0;
const newId = () => "sh_test" + String(++seq).padStart(4, "0");
const SH = (id) => `https://docs.google.com/spreadsheets/d/${id}/edit`;

check("only https Google Docs / Drive / Gmail links are kept", () => {
  assert.ok(S.cleanLink(SH("1AbCdEfGhIjKlMnOp")));
  assert.ok(S.cleanLink("https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOp"));
  assert.ok(S.cleanLink("https://mail.google.com/mail/u/0/#search/subject%3A%22Change+Order+Chase%22"));
  ["http://docs.google.com/spreadsheets/d/x/edit", "javascript:alert(1)", "https://evil.example/x", "https://docs.google.com.evil.example/x",
    "https://user:pw@docs.google.com/x", "https://docs.google.com:8443/x", "not a link"].forEach(b => assert.strictEqual(S.cleanLink(b), "", b));
});

check("one link with a typed name; the name falls back to the kind of file", () => {
  const a = S.planAdd(null, { text: SH("1AbCdEfGhIjKlMnOp"), title: "Koy Bonus Tracker" }, NOW, newId);
  assert.strictEqual(a.added, 1); assert.strictEqual(a.items[0].title, "Koy Bonus Tracker"); assert.strictEqual(a.items[0].kind, "sheet");
  const b = S.planAdd(null, { text: "https://docs.google.com/document/d/1ZyXwVuTsRqPoNmLk/edit" }, NOW, newId);
  assert.strictEqual(b.items[0].title, "Google Doc");
});

check("several lines at once: 'Name | link', 'Name, link', bare links; junk lines left out and counted", () => {
  const text = [`Generator Tracker | ${SH("1GenGenGenGenGen01")}`, `Store Charges With No PO, ${SH("1StoStoStoStoSto02")}`, SH("1BarBarBarBarBar03"), "hello", "https://evil.example/x"].join("\n");
  const a = S.planAdd(null, { text, title: "ignored when several" }, NOW, newId);
  assert.strictEqual(a.added, 3); assert.strictEqual(a.bad.length, 2);
  assert.deepStrictEqual(a.items.map(i => i.title), ["Generator Tracker", "Store Charges With No PO", "Google Sheet"]);
});

check("the same file twice is one row (another link style for the same id is skipped)", () => {
  const a = S.planAdd(null, { text: SH("1SameSameSameSame") }, NOW, newId);
  const b = S.planAdd({ items: a.items }, { text: "https://docs.google.com/spreadsheets/d/1SameSameSameSame/edit#gid=0" }, NOW, newId);
  assert.strictEqual(b.added, 0); assert.strictEqual(b.skipped, 1); assert.strictEqual(b.items.length, 1);
});

check("nothing usable is refused with a plain reason", () => {
  assert.ok(S.planAdd(null, { text: "" }, NOW, newId).refused);
  assert.ok(S.planAdd(null, { text: "https://evil.example/x" }, NOW, newId).refused);
});

check("rename and remove change only that row; a gone or bad id is refused", () => {
  const a = S.planAdd(null, { text: [SH("1OneOneOneOneOne1"), SH("1TwoTwoTwoTwoTwo2")].join("\n") }, NOW, newId);
  const id = a.items[0].id;
  const r = S.planRename({ items: a.items }, { id, title: "Builder Scorecard" }, NOW);
  assert.strictEqual(r.items[0].title, "Builder Scorecard"); assert.strictEqual(r.items[1].title, "Google Sheet");
  assert.ok(S.planRename({ items: a.items }, { id, title: "  " }, NOW).refused);
  const d = S.planRemove({ items: r.items }, { id });
  assert.strictEqual(d.items.length, 1); assert.notStrictEqual(d.items[0].id, id);
  assert.ok(S.planRemove({ items: d.items }, { id }).refused);
  assert.ok(S.planRemove({ items: d.items }, { id: "../x" }).refused);
});

check("the saved doc holds only id, title, link and dates; a bad stored row never comes back out", () => {
  const a = S.planAdd(null, { text: SH("1KeepKeepKeepKeep") }, NOW, newId);
  const doc = S.toDoc(a.items, NOW, "Koy Wilkinson");
  assert.deepStrictEqual(Object.keys(doc.items[0]).sort(), ["addedAt", "id", "link", "title", "updatedAt"]);
  assert.strictEqual(S.listOf({ items: [...doc.items, { id: "sh_badbad", title: "x", link: "javascript:alert(1)" }, { id: "nope", title: "y", link: SH("1x") }] }).length, 1);
});

check("only Koy's own, active record may use it", () => {
  assert.strictEqual(S.mayUse({ id: "koy", name: "Koy Wilkinson" }), true);
  assert.strictEqual(S.mayUse({ id: "koy", active: false }), false);
  assert.strictEqual(S.mayUse({ id: "u_1773813191334", name: "Josh Cloward", access: "admin" }), false);
  assert.strictEqual(S.mayUse({ name: "Koy Wilkinson" }), false, "the name alone is not his record");
  assert.strictEqual(S.mayUse(null), false);
});

check("the claudeSheets callable takes the live admin PIN; v727: any admin lists (filtered), only Koy's record changes it, in a transaction", () => {
  const idx = fs.readFileSync(path.join(__dirname, "../functions/index.js"), "utf8");
  const i = idx.indexOf("exports.claudeSheets"), body = idx.slice(i, idx.indexOf("exports.claudeFlagAnswer"));
  assert.ok(i > 0, "exports.claudeSheets missing");
  assert.ok(body.indexOf("await requireAdmin(data)") < body.indexOf("ref.get()"), "the admin PIN before any read");
  assert.ok(/_claudeSheets\.listFor\(/.test(body), "the list is filtered per person");
  assert.ok(body.indexOf("_claudeSheets.mayUse(user)") < body.indexOf("runTransaction"), "only Koy writes");
  assert.ok(/runTransaction/.test(body));
});

check("v727: other admins see the shared links only; Koy marks a link his alone or shared", () => {
  const doc = { items: [
    { id: "sh_aaaaaa1", title: "Koy Bonus Tracker", link: "https://docs.google.com/spreadsheets/d/aaaaaaaaaaaa/edit" },
    { id: "sh_aaaaaa2", title: "Profit Share 2026", link: "https://docs.google.com/spreadsheets/d/bbbbbbbbbbbb/edit" },
    { id: "sh_aaaaaa3", title: "QC Tracker", link: "https://docs.google.com/spreadsheets/d/cccccccccccc/edit" },
    { id: "sh_aaaaaa4", title: "Goals", link: "https://docs.google.com/spreadsheets/d/dddddddddddd/edit", only: true },
  ] };
  const koy = { id: "koy" }, josh = { id: "u_1", name: "Josh Cloward" };
  assert.strictEqual(S.listFor(doc, koy).length, 4);
  assert.deepStrictEqual(S.listFor(doc, josh).map(x => x.title), ["QC Tracker"], "bonus, profit share and a marked link stay Koy's");
  const p = S.planOnly(doc, { id: "sh_aaaaaa1", only: false }, "2026-12-04T00:00:00Z");
  const saved = S.toDoc(p.items, "2026-12-04T00:00:00Z", "Koy");
  assert.ok(S.listFor(saved, josh).some(x => x.title === "Koy Bonus Tracker"), "shared on Koy's word");
  assert.ok(!S.listFor(saved, josh).some(x => x.title === "Goals"), "a marked link stays marked through a save");
  assert.ok(S.planOnly(doc, { id: "bad" }).refused);
});

check("firestore.rules closes claude_sheets to every browser", () => {
  const rules = fs.readFileSync(path.join(__dirname, "../firestore.rules"), "utf8");
  assert.ok(/match \/claude_sheets\/\{id\} \{\s*allow read, write: if false;\s*\}/.test(rules));
});

check("no Bonus Tracker or Profit Share link in the app bundle; the panel reads through the callable", () => {
  const app = fs.readFileSync(path.join(__dirname, "../src/App.js"), "utf8");
  assert.ok(!/k: "bonus"/.test(app), "the old Bonus Tracker card is gone from OD_DOCS");
  assert.ok(!/(Bonus Tracker|Profit Share)[^\n]{0,200}docs\.google\.com\/spreadsheets\/d\//i.test(app), "no bonus or profit share sheet link in src/App.js");
  assert.ok(/gcAdminCallable\("claudeSheets", identity\)/.test(app), "the panel reads through the callable");
});

console.log(`claude-sheets-test: ${n} checks passed`);
