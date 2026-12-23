// job-reports-test.js — src/jobReports.js (SW v814, My Day's Job Reports tab).
// Report shapes are the claudeReports list rows (real titles from 2026-12-17).
"use strict";
const fs = require("fs");
const path = require("path");
const JR = require("../src/jobReports.js");
let fails = 0;
const ok = (c, m) => { if (!c) { fails++; console.error("FAIL " + m); } else console.log("ok   " + m); };

const R = (id, jobNo, jobName, title, updatedAt, extra) => ({ id, jobNo, jobId: "j" + (jobNo || id), jobName, title, updatedAt, version: 1, ...(extra || {}) });
const reports = [
  R("rep_a1", "1331", "Becker", "1331 Becker: Rough-In Foreman Packet", "2026-12-17T16:58:01Z"),
  R("rep_a2", "1316", "Chapman Residence", "1316 Chapman Residence: Finish Foreman Packet", "2026-12-17T16:56:20Z"),
  R("rep_a3", "1316", "Chapman Residence", "1316 Chapman Residence: Finish Plan", "2026-12-17T16:56:08Z", { ownersOnly: true }),
  R("rep_a4", "1316", "Chapman Residence", "1316 Chapman Residence - Draper: Finish Foreman Packet", "2026-11-27T14:03:16Z"),
  R("rep_a5", "1316", "Chapman Residence", "1316 Chapman Residence: Job Report", "2026-11-19T15:28:32Z"),
  R("rep_a6", "889", "Rose", "889 Rose: Margin Watch", "2026-12-11T02:49:15Z"),
  R("rep_a7", "889", "Rose", "889 Rose Residence: Margin Watch", "2026-11-25T13:40:04Z"),
  R("rep_a8", "1402", "Cougar Moon Lot 84 - Kamas", "1402 Cougar Moon Lot 84: Post-Rough-In Report", "2026-12-02T13:55:45Z", { ownersOnly: true }),
  R("rep_a9", "", "Whitaker Farms 27", "Whitaker Farms 27: Post Redline List", "2026-12-15T22:12:01Z", { jobId: "jw" }),
  R("rep_b1", "1443", "Koplin Residence - Mapleton", "1443 Koplin Residence: Rough-In Game Plan (Daegan)", "2026-11-06T23:45:30Z"),
  R("rep_b2", "1443", "Koplin Residence - Mapleton", "1443 Koplin Residence: Material Report", "2026-11-06T23:45:32Z", { ownersOnly: true }),
  R("rep_b3", "1443", "Koplin Residence - Mapleton", "1443 Koplin Residence - Mapleton: Finish Foreman Packet", "2026-11-16T21:57:09Z"),
  R("rep_b4", "1182", "Johnson Residence", "1182 Johnson Residence - Alpine: Rough-In Foreman Packet", "2026-11-01T10:00:00Z"),
  R("rep_b5", "1182", "Johnson Residence", "1182 Johnson Residence - Alpine: Finish Foreman Packet", "2026-11-25T20:54:12Z"),
  R("rep_b6", "998", "Forth Residence", "998 Forth Residence: Finish Foreman Packet", "2026-11-25T20:53:19Z", { archived: true }),
];

// Kinds from titles
ok(JR.kindOf(reports[0]) === "packet", "Rough-In Foreman Packet is a packet");
ok(JR.kindOf(reports[1]) === "packet", "Finish Foreman Packet is a packet, not a finish plan");
ok(JR.kindOf(reports[2]) === "finish", "Finish Plan is a finish plan");
ok(JR.kindOf(reports[5]) === "margin", "Margin Watch");
ok(JR.kindOf(reports[7]) === "postrough", "Post-Rough-In Report");
ok(JR.kindOf(reports[8]) === "redline", "Post Redline List");
ok(JR.kindOf(reports[4]) === null && JR.kindOf(reports[9]) === null && JR.kindOf(reports[10]) === null, "Job Report, game plan, material report are one-time");

// Admin sees everything live; foreman only own jobs, no owners-only or shared-off
const adminVis = JR.visibleFor(reports, { isAdmin: true });
ok(adminVis.length === reports.length - 1 && !adminVis.some(r => r.archived), "admin: every live report, archived left out");
const mine = { nos: new Set(["1316", "1182"]), ids: new Set() };
const fmVis = JR.visibleFor(reports.concat([R("rep_c1", "1182", "Johnson Residence", "1182 Johnson: Margin Watch", "2026-12-01T00:00:00Z", { shareOff: true })]), { isAdmin: false, mine });
ok(fmVis.every(r => ["1316", "1182"].includes(r.jobNo)), "foreman: only own job numbers");
ok(!fmVis.some(r => r.ownersOnly || r.shareOff), "foreman: no owners-only or shared-off");
ok(JR.visibleFor(reports, { isAdmin: false, mine: { nos: new Set(), ids: new Set(["jw"]) } }).map(r => r.id).join() === "rep_a9", "foreman: a job with no number matches by CC job id");
ok(JR.visibleFor(reports, { isAdmin: false }).length === 0, "foreman with no jobs sees nothing");

// Current: newest per kind per job; one-time hidden and counted
const cur = JR.currentOf(adminVis);
const ids = cur.rows.map(r => r.id);
ok(ids.includes("rep_a2") && !ids.includes("rep_a4"), "1316: newer finish packet kept, older one hidden");
ok(ids.includes("rep_a6") && !ids.includes("rep_a7"), "889: newest Margin Watch only");
ok(ids.includes("rep_b4") && ids.includes("rep_b5"), "1182: rough and finish packets both current");
ok(!ids.includes("rep_a5") && !ids.includes("rep_b1") && !ids.includes("rep_b2"), "one-time reports hidden");
ok(cur.hidden === 5, "hidden count = 3 one-time + 2 older copies (got " + cur.hidden + ")");
const curOld = JR.currentOf(adminVis, { showOld: true });
ok(curOld.rows.length === adminVis.length && curOld.rows.find(r => r.id === "rep_a5").kind === "other", "Show older puts them back as Older");

// Groups: highest job number on top, no number last
const jobsByNo = { "1316": { name: "Chapman Residence", foreman: "Colby Fogh" } };
const groups = JR.groupByJob(cur.rows, jobsByNo);
const order = groups.map(g => g.no || g.name);
ok(order.join(",") === "1443,1402,1331,1316,1182,889,Whitaker Farms 27", "job order high to low, no number last (got " + order.join(",") + ")");
ok(groups.find(g => g.no === "1316").job.foreman === "Colby Fogh", "group carries the CC job");
const g1316 = groups.find(g => g.no === "1316");
ok(g1316.rows[0].id === "rep_a2", "rows newest first inside a job");

// Filters
ok(JR.filterGroups(groups, { kind: "margin" }).map(g => g.no).join() === "889", "Margin Watch chip");
ok(JR.filterGroups(groups, { q: "chap" }).map(g => g.no).join() === "1316", "search by name");
ok(JR.filterGroups(groups, { q: "#1443" }).map(g => g.no).join() === "1443", "search by job number with #");
ok(JR.filterGroups(groups, { kind: "redline", q: "whit" }).length === 1, "chip and search together");

// Chips
ok(JR.chipsFor(true, []).length === 5, "admin gets five chips");
ok(!JR.chipsFor(false, cur.rows.filter(r => r.kind !== "finish")).some(c => c.key === "finish"), "foreman: no Finish plans chip when none");

// Margin label from settings/simproTotals
ok(JR.marginLabel({ byNo: { "889": { margin: 22.84 } } }, "889") === "Total 22.8%", "margin label one decimal");
ok(JR.marginLabel({ byNo: { "889": { margin: 16 } } }, "889") === "Total 16.0%", "margin label keeps .0");
ok(JR.marginLabel({ byNo: {} }, "889") === "" && JR.marginLabel(null, "889") === "", "no margin, no label");
ok(JR.reportName(reports[0]) === "Rough-In Foreman Packet", "report name drops the job prefix");

// No dollar formatting anywhere in the model
const src = fs.readFileSync(path.join(__dirname, "../src/jobReports.js"), "utf8");
ok(!/\$\{?\s*[a-z]*\.?total\b|toLocaleString\([^)]*currency/i.test(src), "model formats no money");

// Wiring in App.js
const app = fs.readFileSync(path.join(__dirname, "../src/App.js"), "utf8");
ok(/import JobReportsModel from "\.\/jobReports"/.test(app), "App imports the model");
ok(/\["reports", "Job Reports"/.test(app), "My Day has the Job Reports tab");
ok(/jobReportsSlot=\{/.test(app), "My Day is handed the tab");
ok(/function JobReportsTab\(/.test(app) && /useOdMoneyMask\(root, !admin\)/.test(app), "tab masks stray dollar figures for non-admins");

if (fails) { console.error(`\njob-reports-test: ${fails} failed`); process.exit(1); }
console.log("\njob-reports-test: all passed");
