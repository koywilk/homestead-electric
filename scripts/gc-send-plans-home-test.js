// Send us plans at the top of the builder and design portal homes (Koy,
// 2026-12-10, voice: "where they can send us plans, I feel like that should
// probably be like closer to the top and more obvious. And can they drag and
// drop ... And it should have the file loading bar").
// Run: node scripts/gc-send-plans-home-test.js
// Exit 0 = all pass. Wired into `prebuild`.
//
// Pinned:
//  1. _gcSendPlansJobs (extracted LIVE): finished jobs left out, A to Z, the
//     builder's job number in front, a lone job picked for them.
//  2. Static: both homes render GCSendPlansHome ABOVE their tiles, each paused
//     while a job is open; the card sends through GCUploadBox (home variant),
//     the same box and upload path (_gcUploadOne, type "upload") each job's own
//     Send us files box uses, which is still there in the job view.
//  3. Drag and drop, end to end in jsdom with the LIVE installFileDrop: a file
//     dropped anywhere on the Send us plans card reaches its file input; a
//     paused card (data-no-drop) takes nothing.
"use strict";
const fs = require("fs");
const path = require("path");
const assert = require("assert");

const src = fs.readFileSync(path.join(__dirname, "..", "src", "App.js"), "utf8");
function extractConst(name) {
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
function extractFn(name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`could not find function ${name}`);
  const open = src.indexOf("{", src.indexOf(")", start));
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") { depth--; if (depth === 0) return src.slice(start, i + 1); }
  }
  throw new Error(`unterminated ${name}`);
}
function body(name) { return extractFn(name); }

let pass = 0;
const t = (name, fn) => { fn(); pass++; console.log("  ok  " + name); };

// ── 1. the jobs it offers ──────────────────────────────────────────────────
// eslint-disable-next-line no-new-func
const _gcSendPlansJobs = new Function(`${extractConst("_gcSendPlansJobs")}\nreturn _gcSendPlansJobs;`)();
const done = (j) => !!j.done;
t("finished jobs are left out, the rest A to Z", () => {
  const r = _gcSendPlansJobs([{ id: "b", name: "Smith" }, { id: "a", name: "Anderson" }, { id: "c", name: "Zed", done: true }], done, false);
  assert.deepStrictEqual(r.list.map(x => x.id), ["a", "b"]);
  assert.strictEqual(r.pick, "");
});
t("builder labels carry the job number; design labels don't", () => {
  const jobs = [{ id: "1", name: "Becker", simproNo: "1331" }];
  assert.strictEqual(_gcSendPlansJobs(jobs, done, true).list[0].label, "#1331 Becker");
  assert.strictEqual(_gcSendPlansJobs(jobs, done, false).list[0].label, "Becker");
  const two = _gcSendPlansJobs([{ id: "1", name: "Smith", simproNo: "12" }, { id: "2", name: "Anderson", simproNo: "7" }], done, true);
  assert.deepStrictEqual(two.list.map(x => x.label), ["#7 Anderson", "#12 Smith"], "A to Z by name, not by number text");
});
t("a lone job is picked for them; none gives an empty list", () => {
  assert.strictEqual(_gcSendPlansJobs([{ id: "9", name: "Only" }], done, true).pick, "9");
  assert.strictEqual(_gcSendPlansJobs([], done, true).list.length, 0);
  assert.strictEqual(_gcSendPlansJobs(null, null, true).list.length, 0);
  assert.strictEqual(_gcSendPlansJobs([null, { name: "no id" }], null, true).list.length, 0);
});

// ── 2. static wiring ───────────────────────────────────────────────────────
const design = body("DesignPortalHome"), builder = body("GCPortalPage"), card = body("GCSendPlansHome"), box = body("GCUploadBox"), detail = body("GCPortalDetail");
t("design home: Send us plans above the tiles, paused while a project is open", () => {
  const i = design.indexOf("<GCSendPlansHome"), k = design.indexOf("{tile(actives.length");
  assert.ok(i > 0 && k > i, "card must sit above the tiles");
  assert.ok(/<GCSendPlansHome[^>]*paused=\{!!openJ\}[^>]*onSubmit=\{submit\}/.test(design));
});
t("builder home: Send us plans above the tiles, paused while a job is open, job numbers shown", () => {
  const i = builder.indexOf("<GCSendPlansHome"), k = builder.indexOf("summary tiles");
  assert.ok(i > 0 && k > i, "card must sit above the tiles");
  const tag = builder.slice(i, builder.indexOf("/>", builder.indexOf("}}", i)) + 2);
  assert.ok(/paused=\{!!detail\}/.test(tag) && /\bwithNo\b/.test(tag) && /gcPortalSubmit|_gcSubmitCall/.test(tag));
});
t("the card sends through GCUploadBox's home variant; the paused card opts out of drops", () => {
  assert.ok(/<GCUploadBox key=\{jobId\} home /.test(card));
  assert.ok(/data-no-drop=\{paused \? "" : undefined\}/.test(card));
  assert.ok(/_gcUploadOne\(/.test(box) && /type: "upload"/.test(box), "same upload path and request as the job's box");
  assert.ok(/data-gc-drop="home"/.test(box) && /Sending\. Keep this page open until it says Sent\./.test(box), "drop area and the upload bar");
});
t("each job keeps its own Send us files box", () => {
  assert.ok(/sec\("files", "Send us files"/.test(detail) && /<GCUploadBox P=\{P\} link=\{link\} jobId=\{j\.id\} askId="" label="Upload files"/.test(detail));
});

// ── 3. drag and drop with the live drop layer ──────────────────────────────
const { JSDOM } = require("jsdom");
const dom = new JSDOM(`<!doctype html><body><div id="root">
  <div id="home">
    <div id="cardA" data-x="1"><div>Send us plans</div><select></select>
      <div id="dropA" data-gc-drop="home"><div>Drop files here</div><label id="lblA">Choose files<input id="inA" type="file" multiple style="display:none"></label></div>
      <input id="note">
    </div>
    <div id="other"><label>Upload it<input id="inB" type="file" multiple style="display:none"></label></div>
  </div></div></body>`);
const w = dom.window;
global.window = w; global.document = w.document; global.getComputedStyle = w.getComputedStyle.bind(w);
global.requestAnimationFrame = (f) => { f(); return 1; };
w.requestAnimationFrame = global.requestAnimationFrame;
w.Element.prototype.getClientRects = function () { return [{}]; };
w.Element.prototype.getBoundingClientRect = function () { return { top: 10, left: 10, right: 300, bottom: 200, width: 290, height: 190 }; };
const toasts = [];
global.toast = { info: (m) => toasts.push(m), error: (m) => toasts.push(m) };
class DT { constructor() { const a = []; this.items = { add: (f) => a.push(f) }; this.files = a; } }
global.DataTransfer = DT;
const changed = [];
["inA", "inB"].forEach(id => {
  const el = w.document.getElementById(id); let v = [];
  Object.defineProperty(el, "files", { get: () => v, set: (x) => { v = x; } });
  el.addEventListener("change", () => changed.push({ id, n: v.length }));
});
// eslint-disable-next-line no-new-func
const install = new Function("window", "document", "toast", "getComputedStyle", "requestAnimationFrame", "DataTransfer", "console", "Event",
  `${extractConst("heDropAccepts")}
   ${extractConst("heDropKind")}
   ${extractFn("installFileDrop")}
   installFileDrop();`);
install(w, w.document, global.toast, global.getComputedStyle, global.requestAnimationFrame, DT, console, w.Event);
const fire = (type, target, files) => {
  const ev = new w.Event(type, { bubbles: true, cancelable: true });
  ev.dataTransfer = { types: ["Files"], files: files || [], dropEffect: "" };
  target.dispatchEvent(ev);
};
const pdf = { name: "Plans.pdf", type: "application/pdf", size: 9 };
t("a file dropped on the Send us plans card reaches its input", () => {
  changed.length = 0;
  const at = w.document.getElementById("dropA");
  fire("dragenter", at); fire("dragover", at); fire("drop", at, [pdf]);
  assert.deepStrictEqual(changed, [{ id: "inA", n: 1 }]);
});
t("dropped on the card's title (outside the dashed area) it still lands there", () => {
  changed.length = 0;
  const at = w.document.querySelector("#cardA > div");
  fire("dragenter", at); fire("dragover", at); fire("drop", at, [pdf, { name: "b.jpg", type: "image/jpeg", size: 3 }]);
  assert.deepStrictEqual(changed, [{ id: "inA", n: 2 }]);
});
t("a paused card (a job open on top) takes no dropped file", () => {
  changed.length = 0;
  w.document.getElementById("cardA").setAttribute("data-no-drop", "");
  const at = w.document.getElementById("dropA");
  fire("dragenter", at); fire("dragover", at); fire("drop", at, [pdf]);
  assert.ok(!changed.some(c => c.id === "inA"), "the paused card must not take the file");
});

// v786: redline walk date on the portal cards and the opened job
{
  const m = src.match(/const _gcRedlineWalkWhen = \(j, nowMs\) => \{[\s\S]*?\n\};\n/);
  assert.ok(m, "_gcRedlineWalkWhen not found");
  const mk = (preview) => new Function("_gcIsBranchPreview", m[0] + "return _gcRedlineWalkWhen;")(() => preview);
  const f = mk(false);
  const DEC10 = new Date(2026, 11, 10, 14, 0).getTime();
  t("redline walk: a coming-up date shows as Thu, Dec 17", () => { assert.strictEqual(f({ redlineWalk: "2026-12-17" }, DEC10), "Thu, Dec 17"); });
  t("redline walk: today still shows", () => { assert.strictEqual(f({ redlineWalk: "2026-12-10" }, DEC10), "Thu, Dec 10"); });
  t("redline walk: a past date is hidden", () => { assert.strictEqual(f({ redlineWalk: "2026-12-09" }, DEC10), ""); });
  t("redline walk: none or junk shows nothing (live site)", () => { assert.strictEqual(f({ redlineWalk: "" }, DEC10), ""); assert.strictEqual(f({}, DEC10), ""); assert.strictEqual(f({ redlineWalk: "soon" }, DEC10), ""); });
  t("redline walk: branch preview marks a sample only when the field is missing", () => {
    const p = mk(true);
    assert.ok(/\(sample\)$/.test(p({})), "missing field should get a marked sample");
    assert.strictEqual(p({ redlineWalk: "" }), "", "an empty field from a live mirror is not a sample");
  });
  t("redline walk: on both job cards and in the opened job's dates", () => {
    assert.strictEqual((src.match(/data-gc-redline=""/g) || []).length, 2);
    assert.ok(/dates\.push\(\["Redline walk", _gcRedlineWalkWhen\(j\)\]\)/.test(src));
  });
}

// v794: quotes that aren't signed yet ("Coming up") on the builder portal home
{
  // eslint-disable-next-line no-new-func
  const rows = new Function("_gcTxt", `${extractConst("_gcQuotePickRows")}\nreturn _gcQuotePickRows;`)((v) => String(v == null ? "" : v));
  t("quotes: Send us plans lists each quote, marked not signed, with no job number", () => {
    const r = rows([{ id: "q2443", kind: "quote", quoteNo: "2443", name: "Whitaker Farms 27" }, { id: "q1", kind: "quote", quoteNo: "1", name: "S", sample: true }, { id: "x", name: "not a quote" }, null]);
    assert.deepStrictEqual(r, [{ id: "q2443", name: "Whitaker Farms 27 (not signed yet)", simproNo: "" }]);
    // v827: name only, also when a phone still holds an old copy with a number and no name
    assert.deepStrictEqual(rows([{ id: "q7", kind: "quote", quoteNo: "7", address: "Cove 4" }]), [{ id: "q7", name: "Job without a name yet (not signed yet)", simproNo: "" }]);
    const all = _gcSendPlansJobs([{ id: "1", name: "Becker", simproNo: "1331" }].concat(r), done, true);
    assert.deepStrictEqual(all.list.map(x => x.label), ["#1331 Becker", "Whitaker Farms 27 (not signed yet)"]);
  });
  const coming = body("GCComingUp");
  t("quotes: the Coming up section sends through the same GCUploadBox (type upload)", () => {
    assert.ok(/<GCUploadBox P=\{P\} link=\{link\} jobId=\{q\.id\}/.test(coming));
    assert.ok(/Not signed yet/.test(coming) && /label="Send us plans"/.test(coming));
    assert.ok(!/quoteNo|address|issued|Quote #/.test(coming), "v827: no quote number, address or date on the row");
    assert.ok(!/total|price|\$/i.test(coming.replace(/\$\{/g, "")), "no price wording on the quote cards");
  });
  t("quotes: builder home reads gc_portal/{id}/quotes, company links only, and shows Coming up", () => {
    assert.ok(/collection\(db,"gc_portal",portalId,"quotes"\)/.test(builder));
    assert.ok(/link\.kind === "super"\) \{ setQuotes\(\[\]\)/.test(builder));
    assert.ok(/<GCComingUp /.test(builder) && /jobsV\.concat\(_gcQuotePickRows\(quotesV\)\)/.test(builder));
  });
}

console.log(`gc-send-plans-home-test: ${pass} passed`);
