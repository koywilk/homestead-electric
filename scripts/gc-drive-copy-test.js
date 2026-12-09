// v768: functions/gcDriveCopy.js — the Storage → Drive copy that runs across as
// many 9-minute runs as it takes. A fake Drive session (keeps bytes received,
// answers 308 + Range, 200 + id) and a fake clock drive it. node scripts/gc-drive-copy-test.js
const C = require("../functions/gcDriveCopy.js");
let fails = 0;
const t = (name, ok) => { console.log((ok ? "  ok  " : "  FAIL ") + name); if (!ok) fails++; };
const MB = 1024 * 1024;

// A fake Drive: sessions keyed by URL. opts.dropEvery: every Nth piece PUT throws (network drop)
// after the bytes landed (like a lost reply). opts.halfEvery: every Nth piece keeps only half.
function fakeDrive(opts = {}) {
  const sessions = {}; let n = 0, made = 0, puts = 0;
  const hdr = (o) => ({ get: (k) => o[String(k).toLowerCase()] || null });
  const fetch = async (url, init) => {
    const s = sessions[url];
    if (!s || s.expired) return { status: 404, headers: hdr({}), json: async () => ({}) };
    const cr = init.headers["Content-Range"];
    let m = /^bytes \*\/(\d+)$/.exec(cr);
    if (m) {
      if (s.got >= s.size) return { status: 200, headers: hdr({}), json: async () => ({ id: s.id }) };
      return { status: 308, headers: hdr(s.got ? { range: "bytes=0-" + (s.got - 1) } : {}), json: async () => ({}) };
    }
    m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(cr);
    const a = Number(m[1]), b = Number(m[2]);
    puts++; n++;
    if (a > s.got) return { status: 400, headers: hdr({}), json: async () => ({}) };   // a gap: Drive refuses
    let keep = b + 1;
    if (opts.halfEvery && n % opts.halfEvery === 0 && b + 1 < s.size) keep = a + Math.floor((b + 1 - a) / 2 / (256 * 1024)) * 256 * 1024;
    s.got = Math.max(s.got, keep);
    if (opts.dropEvery && n % opts.dropEvery === 0) throw new Error("socket hang up");
    if (opts.fail500Every && n % opts.fail500Every === 0) return { status: 503, headers: hdr({}), json: async () => ({}) };
    if (s.got >= s.size) return { status: 200, headers: hdr({}), json: async () => ({ id: s.id }) };
    return { status: 308, headers: hdr({ range: "bytes=0-" + (s.got - 1) }), json: async () => ({}) };
  };
  const initSession = async (p) => { made++; const url = "https://drive/s/" + made; sessions[url] = { size: p.size, got: 0, id: "drv_" + p.name, name: p.name }; return url; };
  return { fetch, initSession, sessions, made: () => made, puts: () => puts };
}
const prep = (files) => async (a) => (a.bad ? { skip: "not a portal upload" } : { name: a.name, mime: "application/pdf", size: files[a.name], parentId: "fold", status: "gc_uploads", file: a.name });
const read = async (file, s, e) => Buffer.alloc(e - s + 1);
// A clock that spends `perPiece` ms for every Storage read; a run is 540 s.
function clock(perPiece) { let used = 0; return { tick: () => { used += perPiece; }, left: () => 540000 - used, reset: () => { used = 0; } }; }
async function runAll(st, deps, ck, maxRuns = 200) {
  let runs = 0, r;
  do { ck.reset(); runs++; r = await C.copyStep(st, deps); } while (r.more && runs < maxRuns);
  return { runs, more: r.more };
}
const noSleep = async () => {};

(async () => {
  console.log("helpers:");
  t("Range bytes=0-99 → 100", C.nextFromRange("bytes=0-99") === 100);
  t("no Range → 0", C.nextFromRange(null) === 0);
  t("piece is a multiple of 256 KB", C.CHUNK % (256 * 1024) === 0);

  console.log("one small file, one run:");
  {
    const D = fakeDrive(), ck = clock(1000), st = {};
    const r = await runAll(st, { atts: [{ name: "a.pdf" }], prepare: prep({ "a.pdf": 5 * MB }), initSession: D.initSession, read: async (f, s, e) => { ck.tick(); return read(f, s, e); }, fetch: D.fetch, timeLeft: ck.left, sleep: noSleep }, ck);
    t("done in 1 run", r.runs === 1 && !r.more);
    t("out has the Drive id", st.out.length === 1 && st.out[0].driveId === "drv_a.pdf" && st.out[0].status === "gc_uploads");
  }

  console.log("a 20 GB file at 30 s a piece needs many runs and finishes:");
  {
    const D = fakeDrive(), ck = clock(30000), st = {};
    const size = 20 * 1024 * MB;
    const r = await runAll(st, { atts: [{ name: "huge.pdf" }], prepare: prep({ "huge.pdf": size }), initSession: D.initSession, read: async (f, s, e) => { ck.tick(); return read(f, s, e); }, fetch: D.fetch, timeLeft: ck.left, sleep: noSleep }, ck);
    t("more than one run", r.runs > 1);
    t("finished", !r.more && st.out.length === 1 && st.out[0].driveId === "drv_huge.pdf");
    t("one Drive session, never restarted", D.made() === 1);
    t("every byte sent once (no re-sends)", D.puts() === Math.ceil(size / C.CHUNK));
  }

  console.log("ten 2 GB files at 4 s a piece (the old one-run limit):");
  {
    const D = fakeDrive(), ck = clock(4000), st = {};
    const files = {}; const atts = [];
    for (let i = 0; i < 10; i++) { files["f" + i + ".pdf"] = 2 * 1024 * MB; atts.push({ name: "f" + i + ".pdf" }); }
    const r = await runAll(st, { atts, prepare: prep(files), initSession: D.initSession, read: async (f, s, e) => { ck.tick(); return read(f, s, e); }, fetch: D.fetch, timeLeft: ck.left, sleep: noSleep }, ck);
    t("all ten copied", !r.more && st.out.length === 10 && st.out.every((o) => o.driveId && o.status === "gc_uploads"));
    t("ten sessions", D.made() === 10);
  }

  console.log("drops, half pieces and 503s:");
  {
    const D = fakeDrive({ dropEvery: 7, halfEvery: 5, fail500Every: 11 }), ck = clock(2000), st = {};
    const r = await runAll(st, { atts: [{ name: "x.pdf" }, { name: "y.pdf" }], prepare: prep({ "x.pdf": 900 * MB, "y.pdf": 333 * MB + 17 }), initSession: D.initSession, read: async (f, s, e) => { ck.tick(); return read(f, s, e); }, fetch: D.fetch, timeLeft: ck.left, sleep: noSleep }, ck);
    t("both copied", !r.more && st.out.length === 2 && st.out.every((o) => o.driveId));
    t("Drive holds every byte of each", Object.values(D.sessions).every((s) => s.got === s.size));
  }

  console.log("a session that expires between runs starts over (bounded):");
  {
    const D = fakeDrive(), ck = clock(60000), st = {};
    const deps = { atts: [{ name: "e.pdf" }], prepare: prep({ "e.pdf": 600 * MB }), initSession: D.initSession, read: async (f, s, e) => { ck.tick(); return read(f, s, e); }, fetch: D.fetch, timeLeft: ck.left, sleep: noSleep };
    ck.reset(); let r = await C.copyStep(st, deps);
    t("first run hands off", r.more && st.session);
    D.sessions[st.session].expired = true;
    const r2 = await runAll(st, deps, ck);
    t("finished on a new session", !r2.more && st.out[0].driveId === "drv_e.pdf" && D.made() === 2);
  }

  console.log("a file Drive keeps refusing fails alone; the next file still goes:");
  {
    const D = fakeDrive(), ck = clock(1000), st = {};
    const f0 = D.fetch;
    const fetch = async (url, init) => (url === "https://drive/s/1" && !/\*/.test(init.headers["Content-Range"]) ? { status: 503, headers: { get: () => null }, json: async () => ({}) } : f0(url, init));
    const r = await runAll(st, { atts: [{ name: "bad.pdf" }, { name: "ok.pdf" }], prepare: prep({ "bad.pdf": 50 * MB, "ok.pdf": 10 * MB }), initSession: D.initSession, read: async (f, s, e) => { ck.tick(); return read(f, s, e); }, fetch, timeLeft: ck.left, sleep: noSleep }, ck);
    t("bad.pdf failed with a reason", st.out[0].status === "failed" && /503/.test(st.out[0].why));
    t("ok.pdf copied", !r.more && st.out[1].driveId === "drv_ok.pdf");
  }

  console.log("skips:");
  {
    const D = fakeDrive(), ck = clock(1000), st = {};
    await runAll(st, { atts: [{ name: "x", bad: true }, { name: "z.pdf" }], prepare: prep({ "z.pdf": 0 }), initSession: D.initSession, read, fetch: D.fetch, timeLeft: ck.left, sleep: noSleep }, ck);
    t("not a portal upload skipped", st.out[0].status === "skipped");
    t("empty file skipped, no session", st.out[1].status === "skipped" && D.made() === 0);
  }

  console.log("state survives JSON between runs (as Firestore keeps it):");
  {
    const D = fakeDrive(), ck = clock(45000); let st = {};
    const deps = { atts: [{ name: "j.pdf" }], prepare: prep({ "j.pdf": 3 * 1024 * MB }), initSession: D.initSession, read: async (f, s, e) => { ck.tick(); return read(f, s, e); }, fetch: D.fetch, timeLeft: ck.left, sleep: noSleep };
    let r, runs = 0;
    do { ck.reset(); st = JSON.parse(JSON.stringify(st)); r = await C.copyStep(st, deps); runs++; } while (r.more && runs < 100);
    t("finished via JSON hand-offs", !r.more && st.out[0].driveId === "drv_j.pdf" && D.made() === 1);
  }

  console.log(fails ? fails + " FAILURES" : "ALL PASS");
  process.exit(fails ? 1 : 0);
})();
