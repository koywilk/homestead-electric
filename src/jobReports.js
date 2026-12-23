// jobReports.js — My Day's Job Reports tab, its pure half (SW v814, Koy 2026-12-17).
//
// Koy, on a call: "Maybe we just put a job reports tab on there my day. Has all the reports." Then, on the
// mock-up: keep the total margin % on Margin Watch rows, "but sort jobs by number lowest at bottom to highest
// at top", and "Build it".
//
// What the tab lists: the Claude tab's reports (the claudeReports callable) that stay current, grouped by job:
//   Foreman packets · Finish plans · Margin Watch · Post-Rough-In reports · Post Redline Lists
// Everything else (the Nov 19 Job Reports, the Nov 6 game plans, material reports, margin reports for Josh) is
// one-time and hidden behind "Show older". Only the newest report of each kind per job shows (a foreman packet
// counts rough and finish apart), so a job filed twice reads once.
//
// Who sees what:
//   admins             every job (the server sends them owners-only reports too, marked Admins only)
//   everyone else      only their own jobs (My Jobs' rule: the jobs they run or lead, a foreman's whole crew),
//                      never an owners-only or shared-off report. The server already leaves those out and hands
//                      them the foreman copy (no dollar or cost lines); this file leaves them out again.
// Jobs sort by job number, highest at the top; a report with no job number sits at the bottom.
//
// Pure CommonJS, no imports: scripts/job-reports-test.js runs it under node.
"use strict";

const KINDS = [
  { key: "packet", label: "Foreman packet", chip: "Foreman packets", test: (t) => /foreman'?s?\s+packet|\bpacket\b/i.test(t) },
  { key: "finish", label: "Finish plan", chip: "Finish plans", test: (t) => /finish[\s-]*(in\s+)?plan/i.test(t) },
  { key: "margin", label: "Margin Watch", chip: "Margin Watch", test: (t) => /margin\s+watch/i.test(t) },
  { key: "postrough", label: "Post-Rough-In", chip: "Post-Rough-In", test: (t) => /post[\s-]*rough/i.test(t) },
  { key: "redline", label: "Redline list", chip: "Redline lists", test: (t) => /redline\s+list|post[\s-]*redline/i.test(t) },
];
const OTHER = { key: "other", label: "Older report", chip: "Older" };
const KIND_BY_KEY = KINDS.reduce((m, k) => (m[k.key] = k, m), { other: OTHER });

const jobNoOf = (v) => String(v == null ? "" : v).replace(/^#/, "").trim();
const numOf = (no) => { const n = parseInt(no, 10); return /^\d+$/.test(no) && isFinite(n) ? n : null; };
const when = (r) => String((r && (r.updatedAt || r.filedAt)) || "");

// A report's kind from its title (the type field is too broad: "plan" covers packets, finish plans and game plans).
function kindOf(r) {
  const t = String((r && r.title) || "");
  const k = KINDS.find((x) => x.test(t));
  return k ? k.key : null;
}
// Foreman packets: a rough-in packet and a finish packet on one job are both current.
const packetPhase = (r) => (/finish/i.test(String((r && r.title) || "")) ? "finish" : /rough/i.test(String((r && r.title) || "")) ? "rough" : "");
const jobKeyOf = (r) => { const no = jobNoOf(r && r.jobNo); return no ? "no:" + no : r && r.jobId ? "id:" + r.jobId : "name:" + String((r && r.jobName) || "").trim().toLowerCase(); };

// The reports this person may see on the tab. `mine` = { nos: Set of job numbers, ids: Set of CC job ids }.
function visibleFor(reports, { isAdmin, mine }) {
  const nos = (mine && mine.nos) || new Set(), ids = (mine && mine.ids) || new Set();
  return (Array.isArray(reports) ? reports : []).filter((r) => {
    if (!r || r.archived) return false;
    if (isAdmin) return true;
    if (r.ownersOnly || r.shareOff) return false;
    const no = jobNoOf(r.jobNo);
    return (no && nos.has(no)) || (!!r.jobId && ids.has(String(r.jobId)));
  });
}

// Current reports (newest of each kind per job) and how many one-time / older ones were left out.
// showOld: put the left-out ones back (kind "other" for the one-time ones).
function currentOf(reports, { showOld = false } = {}) {
  const newest = {}, out = [];
  let hidden = 0;
  const sorted = (reports || []).slice().sort((a, b) => (when(b) > when(a) ? 1 : when(b) < when(a) ? -1 : 0));
  sorted.forEach((r) => {
    const k = kindOf(r);
    if (!k) { hidden++; if (showOld) out.push({ ...r, kind: "other" }); return; }
    const key = jobKeyOf(r) + "|" + k + "|" + (k === "packet" ? packetPhase(r) : "");
    if (newest[key]) { hidden++; if (showOld) out.push({ ...r, kind: k, older: true }); return; }
    newest[key] = true;
    out.push({ ...r, kind: k });
  });
  return { rows: out, hidden };
}

// Group by job, highest job number at the top, no number last (by name). Rows newest first inside a job.
// jobsByNo: { "<no>": CC job } for the job's own name and foreman.
function groupByJob(rows, jobsByNo) {
  const by = {};
  (rows || []).forEach((r) => {
    const key = jobKeyOf(r), no = jobNoOf(r.jobNo);
    const j = no && jobsByNo ? jobsByNo[no] : null;
    if (!by[key]) by[key] = { key, no, quoteNo: jobNoOf(r.quoteNo), name: String((j && j.name) || r.jobName || "").trim(), job: j || null, rows: [] };
    by[key].rows.push(r);
  });
  return Object.values(by).map((g) => ({ ...g, rows: g.rows.sort((a, b) => (when(b) > when(a) ? 1 : when(b) < when(a) ? -1 : 0)) }))
    .sort((a, b) => {
      const x = numOf(a.no), y = numOf(b.no);
      if (x != null && y != null) return y - x;
      if (x != null) return -1;
      if (y != null) return 1;
      return a.name.localeCompare(b.name);
    });
}

// Type chip and job search (number or name), both together.
function filterGroups(groups, { kind = "all", q = "" } = {}) {
  const qq = String(q || "").trim().toLowerCase().replace(/^#/, "");
  return (groups || []).map((g) => ({ ...g, rows: kind === "all" ? g.rows : g.rows.filter((r) => r.kind === kind) }))
    .filter((g) => g.rows.length && (!qq || (g.no + " " + g.quoteNo + " " + g.name).toLowerCase().includes(qq)));
}

// The type chips this person gets: admins all five; everyone else no Finish plans (they are owners only today,
// so a foreman's list never has one; a finish plan filed without dollars still shows under All).
function chipsFor(isAdmin, rows) {
  const have = new Set((rows || []).map((r) => r.kind));
  return KINDS.filter((k) => isAdmin || k.key !== "finish" || have.has("finish")).map((k) => ({ key: k.key, label: k.chip }));
}

// A report's name without the "1435 Hardman: " the filer often puts in front.
function reportName(r) {
  const t = String((r && r.title) || ""), i = t.indexOf(": ");
  return i > 0 && /^\s*#?\d+/.test(t) ? t.slice(i + 2) : (t || (r && r.typeLabel) || "Report");
}

// Simpro's own total job margin (settings/simproTotals byNo[no].margin, a percent) for a Margin Watch row.
function marginLabel(totals, no) {
  const t = totals && totals.byNo && no ? totals.byNo[no] : null;
  const m = t && typeof t.margin === "number" && isFinite(t.margin) ? t.margin : null;
  return m == null ? "" : "Total " + (Math.round(m * 10) / 10).toFixed(1) + "%";
}

module.exports = { KINDS, KIND_BY_KEY, kindOf, packetPhase, jobNoOf, visibleFor, currentOf, groupByJob, filterGroups, chipsFor, reportName, marginLabel };
