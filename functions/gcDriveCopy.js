// v768 (Koy 2026-12-09: "We need to make it so that as big a file as possible
// can be sent through the portals."): copy a builder's portal uploads from
// Storage to Drive in as many runs as it takes. Before v768 one 9-minute run
// had to copy every file of a send; a run that ran out of time lost the rest.
// Now a run copies in 32 MB pieces until about 90 seconds are left, saves where
// it is (file index, Drive upload session, byte offset) and hands off to the
// next run, which asks Drive how much it already holds and carries on.
// A dropped piece is retried from the offset Drive reports. Pure engine: the
// caller injects Storage reads, the Drive session start, fetch and the clock,
// so scripts/gc-drive-copy-test.js runs it with fakes.

const CHUNK = 32 * 1024 * 1024;        // a multiple of 256 KB, as Drive requires for every piece but the last
const HANDOFF_MS = 90 * 1000;          // stop and hand off with this much of the run left
const MAX_PIECE_FAILS = 6;             // one piece failing this many times in a row fails the file
const MAX_SESSION_RESTARTS = 2;        // a Drive session that vanishes (404/410) starts over at most twice

// Drive's 308 "Range: bytes=0-N" → next byte to send (N + 1); no header → 0.
function nextFromRange(h) {
  const m = /bytes=(\d+)-(\d+)/.exec(String(h || ""));
  return m ? Number(m[2]) + 1 : 0;
}

// Ask a Drive resumable session how far it got.
// → { done: true, id } | { offset } | { gone: true }
async function sessionStatus(fetchFn, session, size) {
  const res = await fetchFn(session, { method: "PUT", headers: { "Content-Length": "0", "Content-Range": "bytes */" + size } });
  if (res.status === 308) return { offset: nextFromRange(res.headers.get("range")) };
  if (res.status === 200 || res.status === 201) { const j = await res.json().catch(() => ({})); return { done: true, id: j.id || "" }; }
  if (res.status === 404 || res.status === 410) return { gone: true };
  throw new Error("Drive status " + res.status);
}

// One run. st (saved between runs, plain JSON):
//   { i, session, offset, restarts, out: [ {name, status, driveId?, folderId?, why?} ] }
// deps:
//   atts            the request's attachments (≤10)
//   prepare(a, st)  → { skip: why } | { name, mime, size, parentId, status, file }
//   initSession(p)  → Drive resumable session URL for prepared file p
//   read(file, start, endInclusive) → Buffer
//   fetch           fetch-compatible
//   timeLeft()      ms left in this run
//   sleep(ms)
// → { more: true } when the next run must carry on, else { more: false }.
async function copyStep(st, deps) {
  st.out = Array.isArray(st.out) ? st.out : [];
  st.i = Number(st.i) || 0;
  st.offset = Number(st.offset) || 0;
  st.restarts = Number(st.restarts) || 0;
  const atts = (deps.atts || []).slice(0, 10);
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const nextFile = () => { st.i += 1; st.session = ""; st.offset = 0; st.restarts = 0; };
  while (st.i < atts.length) {
    if (deps.timeLeft() < HANDOFF_MS) return { more: true };
    const a = atts[st.i] || {};
    let p = null;
    try {
      p = await deps.prepare(a, st);
      if (!p || p.skip) { st.out.push({ name: a.name || "", status: "skipped", why: (p && p.skip) || "not a portal upload" }); nextFile(); continue; }
      if (!(p.size > 0)) { st.out.push({ name: p.name, status: "skipped", why: "empty file" }); nextFile(); continue; }
      if (st.session) {
        const q = await sessionStatus(deps.fetch, st.session, p.size);
        if (q.done) { st.out.push({ name: p.name, status: p.status, driveId: q.id, folderId: p.parentId }); nextFile(); continue; }
        if (q.gone) {
          if (st.restarts >= MAX_SESSION_RESTARTS) throw new Error("Drive upload session expired");
          st.restarts += 1; st.session = ""; st.offset = 0;
        } else st.offset = q.offset;
      }
      if (!st.session) { st.session = await deps.initSession(p); st.offset = 0; }
      let fails = 0, id = null;
      while (id === null) {
        if (deps.timeLeft() < HANDOFF_MS) return { more: true };
        const end = Math.min(p.size, st.offset + CHUNK) - 1;
        let res = null, why = "";
        try {
          const buf = await deps.read(p.file, st.offset, end);
          res = await deps.fetch(st.session, { method: "PUT", headers: { "Content-Length": String(buf.length), "Content-Range": "bytes " + st.offset + "-" + end + "/" + p.size }, body: buf });
        } catch (e) { why = String((e && e.message) || e); }
        if (res && res.status === 308) {
          const n = nextFromRange(res.headers.get("range"));
          st.offset = n > 0 ? n : end + 1;
          fails = 0;
          continue;
        }
        if (res && (res.status === 200 || res.status === 201)) {
          const j = await res.json().catch(() => ({}));
          id = j.id || "";
          break;
        }
        if (res && (res.status === 404 || res.status === 410)) {
          if (st.restarts >= MAX_SESSION_RESTARTS) throw new Error("Drive upload session expired");
          st.restarts += 1;
          st.session = await deps.initSession(p); st.offset = 0;
          continue;
        }
        if (res) why = "Drive upload " + res.status;
        fails += 1;
        if (fails >= MAX_PIECE_FAILS) throw new Error(why || "Drive upload kept failing");
        await sleep(Math.min(2000 * fails, 15000));
        try {
          const q = await sessionStatus(deps.fetch, st.session, p.size);
          if (q.done) { id = q.id; break; }
          if (!q.gone) st.offset = q.offset;
        } catch (e) { /* keep the offset we had; the next try asks again */ }
      }
      st.out.push({ name: p.name, status: p.status, driveId: id, folderId: p.parentId });
      nextFile();
    } catch (e) {
      st.out.push({ name: (p && p.name) || a.name || "", status: "failed", why: String((e && e.message) || e).slice(0, 160) });
      nextFile();
    }
  }
  return { more: false };
}

module.exports = { copyStep, sessionStatus, nextFromRange, CHUNK, HANDOFF_MS, MAX_PIECE_FAILS, MAX_SESSION_RESTARTS };
