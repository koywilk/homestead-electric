// myDayClaude.js — My Day's "From Claude" section, its pure half (SW v717, Koy 2026-12-02).
//
// Koy (main chat, Dec 2 10:26pm, on the My Day mock-up claude.ai/artifact/E5D3Y8DY45fiCXYHcdQPcs):
// "correct build the mock up i though t we already had this planced". Why: the Needs you list on the
// Claude tab had 113 open flags and wasn't getting checked; My Day is where he already works.
//
// What this file decides (the screen is MyDayFromClaude in App.js):
//   - one card per job: open flags with the same job number group into one card, newest news first;
//     flags with no job number share one "No job" card, always last
//   - a flag whose key starts with "myday-need_" was raised about a My Day task that's still open:
//     it isn't shown again here; that task gets a "Claude flagged this too" mark instead
//   - the count the My Day tab adds to its badge (one per card)
// Answers still go through claudeFlagAnswer, the same door Needs you uses, so the routines that read
// cc_list_flags see his answers unchanged. Nothing here writes.
//
// Pure CommonJS, no imports: scripts/myday-claude-test.js runs it under node.
"use strict";

const OPEN = new Set(["open", "failed", "applying"]);
const isOpenFlag = (f) => !!f && OPEN.has(String(f.status || ""));
const cleanNo = (v) => { const s = String(v == null ? "" : v).replace(/^#/, "").trim(); return /^\d{1,6}$/.test(s) ? s : ""; };

// "myday-need_1796168922223_qoq23" -> "need_1796168922223_qoq23" (the needs doc id); "" for any other key.
function flagNeedId(f) {
  const k = String((f && f.key) || "");
  return /^myday-need_/i.test(k) ? k.slice(6) : "";
}

// A My Day task that is still open: not done, not voided, not deleted.
function isOpenNeed(n) {
  if (!n || !n.id) return false;
  const st = String(n.status || "").toLowerCase();
  return st !== "done" && st !== "void" && st !== "voided" && !n.voidedAt && !n.deleted;
}

// The flag's line under its card's job: the title without the job number and name it starts with.
function flagLine(f) {
  const n = cleanNo(f && f.jobNo), nm = String((f && f.jobName) || "").trim();
  const raw = String((f && f.title) || "").trim();
  let t = raw;
  const lead = n ? new RegExp("^#?" + n + "\\b\\s*") : null;
  if (lead && lead.test(t)) {
    // "889 Rose Residence: inspection Thu" -> "inspection Thu": a title that opens with the job
    // number names the job up to its first ": " (the card header already says it).
    t = t.replace(lead, "");
    const c = t.indexOf(": ");
    if (c > 0 && c <= 60) t = t.slice(c + 2);
  } else if (nm && t.toLowerCase().startsWith(nm.toLowerCase()) && /^\s*[:,·-]/.test(t.slice(nm.length))) t = t.slice(nm.length);
  t = t.replace(/^[\s:,·-]+/, "");
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : raw;
}

const stamp = (f) => String((f && (f.updatedAt || f.firstSeen)) || "");

// flags: claudeWork's open list. needs: every needs doc the app holds. opts.jobNoOf(f) can supply a job
// number from the flag's jobId when the flag carries none.
// Returns { cards: [{ key, jobNo, jobName, jobId, flags }], mirrored: { needId: flag }, count }.
function fromClaudeCards(flags, needs, opts) {
  const o = opts || {};
  const openNeeds = new Set((needs || []).filter(isOpenNeed).map(n => String(n.id)));
  const mirrored = {};
  const byKey = new Map();
  (flags || []).filter(isOpenFlag).forEach(f => {
    const nid = flagNeedId(f);
    if (nid && openNeeds.has(nid)) { if (!mirrored[nid]) mirrored[nid] = f; return; }
    const no = cleanNo(f.jobNo) || (o.jobNoOf ? cleanNo(o.jobNoOf(f)) : "");
    const key = no || "nojob";
    if (!byKey.has(key)) byKey.set(key, { key, jobNo: no, jobName: "", jobId: "", flags: [] });
    const c = byKey.get(key);
    c.flags.push(f);
    if (!c.jobName && f.jobName) c.jobName = String(f.jobName);
    if (!c.jobId && f.jobId) c.jobId = String(f.jobId);
  });
  const cards = Array.from(byKey.values());
  cards.forEach(c => { c.flags.sort((a, b) => (stamp(b) > stamp(a) ? 1 : stamp(b) < stamp(a) ? -1 : 0)); c.latest = stamp(c.flags[0]); });
  cards.sort((a, b) => (a.key === "nojob") - (b.key === "nojob") || (b.latest > a.latest ? 1 : b.latest < a.latest ? -1 : 0) || Number(a.jobNo) - Number(b.jobNo));
  return { cards, mirrored, count: cards.length };
}

module.exports = { isOpenFlag, flagNeedId, isOpenNeed, flagLine, fromClaudeCards };
