// v769 (Koy 2026-12-09: "I want you to like any upload anywhere in the app ... like a status or
// something"): every upload in the app shows one sending status card. _upView (what the card says)
// is extracted LIVE from src/App.js; the rest are static checks that every upload goes through it.
// Run: node scripts/upload-status-test.js   Exit 0 = all pass. In `prebuild`.
"use strict";
const fs = require("fs"), path = require("path"), vm = require("vm");
const src = fs.readFileSync(path.join(__dirname, "..", "src", "App.js"), "utf8");
function extractConst(name) {
  const start = src.indexOf("const " + name + " = ");
  if (start < 0) throw new Error("no " + name);
  let depth = 0;
  for (let i = start; i < src.length; i++) {
    const c = src[i];
    if ("{([".includes(c)) depth++;
    else if ("})]".includes(c)) depth--;
    else if (c === ";" && depth === 0) return src.slice(start, i + 1);
  }
  throw new Error("unterminated " + name);
}
const ctx = {}; vm.createContext(ctx);
vm.runInContext(extractConst("_upFmt") + "\n" + extractConst("_upView") + "\nthis.V = _upView;", ctx);
const V = ctx.V;
let fails = 0;
const t = (n, ok) => { console.log((ok ? "  ok  " : "  FAIL ") + n); if (!ok) fails++; };
const MB = 1048576;

console.log("what the card says:");
t("nothing known → hidden", V([], true).kind === "hidden");
let v = V([{ name: "kitchen.jpg", total: 4 * MB, sent: 1 * MB, state: "sending" }], false);
t("one file sending: title tells them to keep the page open", v.kind === "sending" && /Keep this page open until it says Uploaded/.test(v.title));
t("one file sending: name, percent, size", v.line === "kitchen.jpg · 25% · 1.0 MB of 4.0 MB" && v.pct === 25);
v = V([{ name: "a.jpg", total: 2 * MB, sent: 2 * MB, state: "done" }, { name: "b.jpg", total: 2 * MB, sent: MB, state: "sending" }], false);
t("second file of a batch: counts the done one", v.line === "b.jpg · 50% · 1.0 MB of 2.0 MB · 1 done");
v = V([{ name: "a.jpg", total: 2 * MB, sent: 2 * MB, state: "done" }], false);
t("between files (not settled yet): still sending, no Uploaded flash", v.kind === "sending");
v = V([{ name: "a.jpg", total: 2 * MB, sent: 2 * MB, state: "done" }, { name: "b.jpg", total: 3 * MB, sent: 3 * MB, state: "done" }], true);
t("all done → Uploaded 2 files, can leave", v.kind === "done" && v.title === "✓ Uploaded 2 files." && /You can leave this page/.test(v.line));
t("one done → Uploaded 1 file", V([{ name: "a", total: 1, sent: 1, state: "done" }], true).title === "✓ Uploaded 1 file.");
v = V([{ name: "a.jpg", total: 1, sent: 1, state: "done" }, { name: "b.pdf", total: 1, sent: 0, state: "failed" }], true);
t("a failure is named, with what did go", v.kind === "failed" && v.title === "Couldn't upload b.pdf" && /1 uploaded/.test(v.line));
v = V([{ name: "Receipt photo", total: 0, sent: 0, state: "sending" }], false);
t("no byte count (receipt through a function): sending, no percent", v.kind === "sending" && v.pct === null && v.line === "Receipt photo");
v = V([{ name: "a", total: 10 * MB, sent: 10 * MB, state: "sending" }], false);
t("never says 100% while still sending", v.pct === 99);

console.log("every upload goes through it:");
const tracked = (src.match(/await trackedUpload\(/g) || []).length;
const bare = src.split("\n").filter(l => /await uploadBytes\(/.test(l));
t("13 uploads use trackedUpload (photos, files, plans, meetings, portal messages, tasks)", tracked >= 13);
t("only two plain uploads left: the background photo move and the portal box (it has its own bar)",
  bare.length === 2 && bare.some(l => /uploadBytes\(fileRef, blob\)/.test(l)) && bare.some(l => /application\/octet-stream" \}\);/.test(l)));
t("the receipt photo goes through trackedTask", /trackedTask\("Receipt photo"/.test(src));
t("PhotoAttacher (used on punch, COs, inspections, questions, job start, broadcasts) is tracked",
  /function PhotoAttacher[\s\S]{0,1500}await trackedUpload\(r, file\)/.test(src));
t("leave-page warning while sending", /window\.addEventListener\("beforeunload", _upS\.warn\)/.test(src) && /removeEventListener\("beforeunload", _upS\.warn\)/.test(src));
t("trackedUpload reports bytes through uploadBytesResumable", /uploadBytesResumable\(storageRef, data, metadata\)/.test(src) && /import \{[^}]*uploadBytesResumable[^}]*\} from "firebase\/storage"/.test(src));
t("card text is escaped (file names are typed by people)", /const esc = \(t\) => String\(t\)\.replace\(\/\[&<>"\]\/g/.test(src));

console.log(fails ? fails + " FAILURES" : "ALL PASS");
process.exit(fails ? 1 : 0);
