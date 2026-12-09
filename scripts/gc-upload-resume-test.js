// v768 (Koy 2026-12-09: "as big a file as possible can be sent through the
// portals"): the portal's big-file upload carries on after a dropped connection
// and after a fresh tap of Send, instead of starting over.
// Run: node scripts/gc-upload-resume-test.js   Exit 0 = all pass. In `prebuild`.
// _gcUploadOne and its helpers are extracted LIVE from src/App.js and run
// against a fake Storage upload session (keeps the bytes it got, answers 308 +
// Range, can drop replies, keep half a piece, or vanish).
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const src = fs.readFileSync(path.join(__dirname, "..", "src", "App.js"), "utf8");
function extract(name) {
  let start = src.indexOf("const " + name + " = "), isConst = start >= 0;
  if (start < 0) start = src.indexOf("async function " + name + "(");
  if (start < 0) start = src.indexOf("function " + name + "(");
  if (start < 0) throw new Error("could not find " + name + " in src/App.js");
  let i = isConst ? start : src.indexOf("{", src.indexOf(")", start)), depth = 0;
  for (; i < src.length; i++) {
    const c = src[i];
    if (c === "{" || c === "(" || c === "[") depth++;
    else if (c === "}" || c === ")" || c === "]") { depth--; if (!isConst && depth === 0) return src.slice(start, i + 1); }
    else if (isConst && c === ";" && depth === 0) return src.slice(start, i + 1);
  }
  throw new Error("unterminated " + name);
}
// constants: one line each
const consts = ["GC_SMALL_UPLOAD", "GC_MAX_UPLOAD_GB", "GC_MAX_UPLOAD", "GC_UP_PIECE", "GC_UP_KEEP_MS", "GC_UP_STALL_MS"].map((n) => {
  const m = new RegExp("^const " + n + " = [^\\n]*$", "m").exec(src); if (!m) throw new Error("no " + n); return m[0];
});
const fns = ["_gcRangeNext", "_gcUpWait", "_gcUpKey", "_gcUpLoad", "_gcUpSave", "_gcUpDrop", "_gcSleep", "_gcWaitOnline", "_gcUpStatus", "_gcUploadOne"].map(extract);
const code = consts.join("\n") + "\n" + fns.join("\n") + "\nthis.api = { _gcUploadOne, _gcRangeNext, _gcUpWait, _gcUpKey, GC_MAX_UPLOAD, GC_UP_PIECE };";

let fails = 0;
const t = (name, ok) => { console.log((ok ? "  ok  " : "  FAIL ") + name); if (!ok) fails++; };

function world(opts = {}) {
  const store = {};
  const sessions = {}; let made = 0, puts = 0, n = 0;
  const hdr = (o) => ({ get: (k) => (opts.hideRange && String(k).toLowerCase() === "range") ? null : (o[String(k).toLowerCase()] || null) });
  const fetch = async (url, init) => {
    const s = sessions[url];
    if (!s || s.gone) return { status: 404, headers: hdr({}) };
    const cr = init.headers["Content-Range"];
    let m = /^bytes \*\/(\d+)$/.exec(cr);
    if (m) { if (opts.offline && opts.offline()) throw new TypeError("Load failed");
      return s.got >= s.size ? { status: 200, headers: hdr({}) } : { status: 308, headers: hdr(s.got ? { range: "bytes=0-" + (s.got - 1) } : {}) }; }
    m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(cr);
    const a = Number(m[1]), b = Number(m[2]);
    puts++; n++;
    if (opts.offline && opts.offline()) throw new TypeError("Load failed");
    if (a > s.got) return { status: 400, headers: hdr({}) };
    let keep = b + 1;
    if (opts.halfEvery && n % opts.halfEvery === 0 && b + 1 < s.size) keep = a + Math.floor((b + 1 - a) / 2);
    s.got = Math.max(s.got, keep);
    if (opts.dropEvery && n % opts.dropEvery === 0) throw new TypeError("Load failed");
    if (opts.e503Every && n % opts.e503Every === 0) return { status: 503, headers: hdr({}) };
    return s.got >= s.size ? { status: 200, headers: hdr({}) } : { status: 308, headers: hdr({ range: "bytes=0-" + (s.got - 1) }) };
  };
  let clock = 1e12;
  const ctx = {
    fetch, console,
    localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } },
    navigator: { onLine: true }, window: { location: { origin: "https://x" }, addEventListener() {}, removeEventListener() {} },
    setTimeout: (f, ms) => { clock += ms || 0; Promise.resolve().then(f); return 1; }, clearTimeout() {},
    Date: class extends Date { static now() { return clock; } },
    Math, JSON, Number, String, Promise, Error, TypeError, RegExp,
    functions: {}, storage: {},
    httpsCallable: () => async (data) => { made++; const url = "https://up/s/" + made; sessions[url] = { size: data.size, got: 0 }; return { data: { uploadUrl: url, url: "https://dl/" + made, name: data.name } }; },
    ref() {}, uploadBytes: async () => {}, getDownloadURL: async () => "https://small",
  };
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  return { api: ctx.api, sessions, store, made: () => made, puts: () => puts, ctx, advance: (ms) => { clock += ms; } };
}
const MB = 1024 * 1024;
const fakeFile = (name, size, lm = 1) => ({ name, size, lastModified: lm, type: "application/pdf", slice: (a, b) => ({ size: b - a }) });
const opts0 = { token: "tk", portalId: "p", jobId: "j" };

(async () => {
  console.log("helpers:");
  { const W = world(); const A = W.api;
    t("Range bytes=0-99 → 100", A._gcRangeNext("bytes=0-99") === 100);
    t("no Range → null", A._gcRangeNext(null) === null);
    t("waits grow and cap at 30 s", A._gcUpWait(1) === 2000 && A._gcUpWait(3) === 8000 && A._gcUpWait(9) === 30000);
    t("cap is 20 GB", A.GC_MAX_UPLOAD === 20 * 1024 * 1024 * 1024);
    t("session key: same file same key, other file other key", A._gcUpKey(fakeFile("a", 5), "j") === A._gcUpKey(fakeFile("a", 5), "j") && A._gcUpKey(fakeFile("a", 5), "j") !== A._gcUpKey(fakeFile("a", 6), "j")); }

  console.log("clean 300 MB send:");
  { const W = world(); const f = fakeFile("big.pdf", 300 * MB);
    const r = await W.api._gcUploadOne(f, opts0);
    const s = W.sessions["https://up/s/1"];
    t("all bytes, one session", s.got === s.size && W.made() === 1);
    t("one PUT per 8 MB piece", W.puts() === Math.ceil(300 * MB / W.api.GC_UP_PIECE));
    t("returns the download url", r.url === "https://dl/1"); }

  console.log("dropped replies, half pieces and 503s:");
  { const W = world({ dropEvery: 4, halfEvery: 3, e503Every: 7 }); const f = fakeFile("x.pdf", 250 * MB + 13);
    let waits = 0; const r = await W.api._gcUploadOne(f, { ...opts0, onWait: (m) => { if (m) waits++; } });
    const s = W.sessions["https://up/s/1"];
    t("finished with every byte", s.got === s.size && r.url === "https://dl/1");
    t("never a second session", W.made() === 1);
    t("told the person it was retrying", waits > 0); }

  console.log("phone offline for 5 minutes mid-send:");
  { let downAt = 0, putsSeen = 0, W;
    const down = () => { if (!downAt) return false; if (W.ctx.Date.now() - downAt > 5 * 60000) { downAt = 0; W.ctx.navigator.onLine = true; return false; } return true; };
    W = world({ offline: down });
    const realFetch = W.ctx.fetch;
    W.ctx.fetch = async (u, i) => { putsSeen++; if (putsSeen === 10) { downAt = W.ctx.Date.now(); W.ctx.navigator.onLine = false; } return realFetch(u, i); };
    const r = await W.api._gcUploadOne(fakeFile("y.pdf", 200 * MB), opts0);
    const s = W.sessions["https://up/s/1"];
    t("carried on after the outage on the same session", s.got === s.size && W.made() === 1 && !!r.url); }

  console.log("gives up after 20 minutes with nothing accepted, then Send again resumes:");
  { let down = true;
    const W = world({ offline: () => down });
    const f = fakeFile("z.pdf", 100 * MB);
    // first 3 pieces land, then the network is gone for good
    let k = 0; const realFetch = W.ctx.fetch; down = false;
    W.ctx.fetch = async (u, i) => { k++; if (k > 3) down = true; return realFetch(u, i); };
    let err = null; try { await W.api._gcUploadOne(f, opts0); } catch (e) { err = e; }
    t("stopped with an error", !!err);
    const got1 = W.sessions["https://up/s/1"].got;
    t("the session kept what it got", got1 === 3 * W.api.GC_UP_PIECE);
    down = false; W.ctx.fetch = realFetch; const before = W.puts();
    const r = await W.api._gcUploadOne(f, opts0);
    t("Send again: same session, finished", W.made() === 1 && W.sessions["https://up/s/1"].got === f.size && !!r.url);
    t("Send again: only the rest was sent", W.puts() - before === Math.ceil((f.size - got1) / W.api.GC_UP_PIECE)); }

  console.log("a file already sent in an earlier try isn't sent again:");
  { const W = world(); const f = fakeFile("done.pdf", 50 * MB);
    await W.api._gcUploadOne(f, opts0); const p = W.puts();
    const r = await W.api._gcUploadOne(f, opts0);
    t("no new session, no new pieces", W.made() === 1 && W.puts() === p && r.url === "https://dl/1"); }

  console.log("a session that expired starts a new one:");
  { const W = world(); const f = fakeFile("old.pdf", 40 * MB);
    W.store[W.api._gcUpKey(f, "j")] = JSON.stringify({ uploadUrl: "https://up/s/gone", url: "https://dl/old", at: W.ctx.Date.now() });
    const r = await W.api._gcUploadOne(f, opts0);
    t("new session used", W.made() === 1 && r.url === "https://dl/1"); }

  console.log("a cancelled session (Storage answers 499) starts a new one:");
  { const W = world(); const f = fakeFile("cx.pdf", 40 * MB);
    const realFetch = W.ctx.fetch; W.ctx.fetch = async (u, i) => (u === "https://up/s/cancelled" ? { status: 499, headers: { get: () => null } } : realFetch(u, i));
    W.store[W.api._gcUpKey(f, "j")] = JSON.stringify({ uploadUrl: "https://up/s/cancelled", url: "https://dl/c", at: W.ctx.Date.now() });
    const r = await W.api._gcUploadOne(f, opts0);
    t("new session used", W.made() === 1 && r.url === "https://dl/1"); }

  console.log("a remembered session older than 6 days isn't trusted:");
  { const W = world(); const f = fakeFile("stale.pdf", 40 * MB);
    W.sessions["https://up/s/old"] = { size: f.size, got: 8 * MB };
    W.store[W.api._gcUpKey(f, "j")] = JSON.stringify({ uploadUrl: "https://up/s/old", url: "https://dl/old", at: W.ctx.Date.now() - 7 * 24 * 3600 * 1000 });
    const r = await W.api._gcUploadOne(f, opts0);
    t("fresh session", r.url === "https://dl/1"); }

  console.log("when the browser can't read Range, a dropped piece is sent again from its start:");
  { const W = world({ hideRange: true, dropEvery: 5 }); const f = fakeFile("h.pdf", 120 * MB);
    const r = await W.api._gcUploadOne(f, opts0);
    t("finished", W.sessions["https://up/s/1"].got === f.size && !!r.url); }

  console.log("static: Send wires the wake lock, the retry note and the 20 GB words:");
  { const box = src.slice(src.indexOf("function GCUploadBox("), src.indexOf("function GCInspectionBox("));
    t("wake lock on send, released after", /const unlock = _gcWakeLock\(\)/.test(box) && /finally \{ unlock\(\); \}/.test(box));
    t("retry note shown", /onWait: setWait/.test(box) && /it waits and carries on by itself/.test(box));
    t("cap in words from the constant", /over \{GC_MAX_UPLOAD_GB\} GB/.test(box) && !/over 2 GB/.test(box));
    t("leave-page warning only while sending", /state !== "sending"\) return undefined/.test(box) && /addEventListener\("beforeunload", warn\)/.test(box) && /removeEventListener\("beforeunload", warn\)/.test(box));
    t("live bar with percent and size sent", /width:Math\.max\(4, prog \? prog\.pct : 0\)/.test(box) && /_gcFmtSize\(prog\.sent\) \+ " of " \+ _gcFmtSize\(prog\.total\)/.test(box));
    t("keep-this-page-open line while sending", /Sending\. Keep this page open until it says Sent\./.test(box));
    t("Sent box says we have the files and they can leave", /✓ Sent\. We have/.test(box) && /You can leave this page now/.test(box)); }

  console.log(fails ? fails + " FAILURES" : "ALL PASS");
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
