// Portal upload box: a picked file must show up (Koy, 2026-12-09, CopperHAUS
// design portal: "when I click Open on the file, nothing happens").
// Run: node scripts/gc-upload-pick-test.js
// Exit 0 = all pass. Wired into `prebuild`.
//
// The bug: GCUploadBox's onChange called add(e.target.files) and then cleared
// the input (e.target.value = ""). Safari empties the input's own FileList in
// place when its value is cleared, and add() only read the list inside a
// setFiles updater, which React runs later. So the list was already empty and
// nothing was added. _gcPickFiles is extracted LIVE from src/App.js.
//
// Pinned:
//  1. The fix, end to end: a FileList that is emptied right after the call
//     (as Safari does) still leaves the picked files in the box.
//  2. The old shape (reading the list inside a deferred updater) loses them,
//     so the simulation really models the bug.
//  3. Empty (0-byte) files are named back, not silently dropped.
//  4. No more than 10 files; the rest are counted.
//  5. Static: GCUploadBox copies the list with Array.from before any setFiles,
//     and no setFiles updater reads the raw list.
"use strict";
const fs = require("fs");
const path = require("path");
const assert = require("assert");

const src = fs.readFileSync(path.join(__dirname, "..", "src", "App.js"), "utf8");
function extract(name) {
  const start = src.indexOf(`const ${name} = `);
  if (start < 0) throw new Error(`could not find ${name} in src/App.js`);
  let depth = 0;
  for (let i = start; i < src.length; i++) {
    const c = src[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (c === ";" && depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`unterminated ${name}`);
}
// eslint-disable-next-line no-new-func
const _gcPickFiles = new Function(`${extract("_gcPickFiles")}\nreturn _gcPickFiles;`)();

let pass = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); pass++; };
const file = (name, size) => ({ name, size });

// A FileList as Safari keeps it: clearing the input empties this same object.
function safariFileList(arr) { const l = arr.slice(); l.clearLikeSafari = () => { l.length = 0; }; return l; }
// React-ish state: setters queue updaters and run them on the next render.
function deferredState(initial) {
  let v = initial; const q = [];
  return { get: () => v, set: (x) => q.push(x), render: () => { while (q.length) { const x = q.shift(); v = typeof x === "function" ? x(v) : x; } } };
}

// 1. the fixed add(): copy first, then set
{
  const files = deferredState([]);
  const list = safariFileList([file("Plans.pdf", 4000000)]);
  const picked = Array.from(list);                 // what add() now does first
  files.set(_gcPickFiles(files.get(), picked, 10).next);
  list.clearLikeSafari();                          // e.target.value = ""
  files.render();
  ok(files.get().length === 1 && files.get()[0].name === "Plans.pdf", "the picked plan shows in the box after the input is cleared");
}
// 2. the old add() really loses it under the same simulation
{
  const files = deferredState([]);
  const list = safariFileList([file("Plans.pdf", 4000000)]);
  files.set(prev => { const next = prev.slice(); Array.from(list).forEach(f => next.push(f)); return next; });
  list.clearLikeSafari();
  files.render();
  ok(files.get().length === 0, "the old updater-reads-the-list shape adds nothing (the bug the test models)");
}
// 3. empty files are named
{
  const r = _gcPickFiles([], [file("A.pdf", 10), file("Cloud.pdf", 0)], 10);
  ok(r.next.length === 1 && r.empty.length === 1 && r.empty[0] === "Cloud.pdf", "a 0-byte file is reported by name");
}
// 4. ten at most
{
  const prev = Array.from({ length: 9 }, (_, i) => file("p" + i + ".pdf", 5));
  const r = _gcPickFiles(prev, [file("x.pdf", 5), file("y.pdf", 5), file("z.pdf", 5)], 10);
  ok(r.next.length === 10 && r.over === 2, "stops at 10 and counts the rest");
  ok(prev.length === 9, "does not change the list it was given");
  ok(_gcPickFiles(null, null, 10).next.length === 0, "nothing picked → nothing added");
}
// 5. static shape of GCUploadBox's add
{
  const at = src.indexOf("function GCUploadBox(");
  ok(at > 0, "GCUploadBox found");
  const body = src.slice(at, src.indexOf("const send = async", at));
  const addAt = body.indexOf("const add = (list) =>");
  ok(addAt > 0, "add(list) found");
  const addBody = body.slice(addAt, body.indexOf("};", addAt));
  const copyAt = addBody.indexOf("Array.from(list"), setAt = addBody.indexOf("setFiles(");
  ok(copyAt > 0 && setAt > copyAt, "add copies the list before setFiles");
  ok(!/setFiles\(\s*prev\s*=>[^]*\blist\b/.test(addBody), "no setFiles updater reads the raw list");
  const whole = src.slice(at, src.indexOf("\nfunction ", at + 10));
  ok(/onChange=\{e => \{ add\(e\.target\.files\); e\.target\.value = ""; \}\}/.test(whole), "the input still clears after add (so the same file can be picked again)");
}

console.log(`gc-upload-pick-test: ${pass} checks passed`);
