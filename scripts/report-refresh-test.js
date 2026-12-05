// report-refresh-test.js — SW v729. The pure pieces of "Pull from Simpro" bringing a whole report up to date
// (functions/reportRefresh.js) and the filing path the refreshReport callable uses (reports.js planFile with the
// report's own key, so the rewrite lands on the same report as its next version).
"use strict";
const R = require("../functions/reportRefresh.js");
const RP = require("../functions/duetWrites/reports.js");
let fail = 0;
const ok = (c, m) => { console.log((c ? "ok   " : "FAIL ") + m); if (!c) fail++; };
const job = { simproNo: "1327", name: "Casten-Vaught Residence", gc: "Eastgate", foreman: "Daegan Smith", lead: "Joel Fey",
  roughStatus: "complete", finishStatus: "inprogress", finishStage: "40",
  finishPunch: { main: { general: [{ id: "a", text: "<p>Swap two cans</p>", done: false }, { id: "b", text: "Done one", done: true }] } },
  changeOrders: [{ desc: "Add pool panel", coStatus: "approved", quoteNumber: "3301" }],
  returnTrips: [{ scope: "Hang fixtures", rtStatus: "scheduled", scheduledDate: "12/8/2026", assignedTo: "Keegan Wilkinson" }, { scope: "old", signedOff: true }],
  finishMaterials: [{ items: "Lutron keypads", po: "PO 8812", ordered: true }],
  finishUpdates: [{ date: "2026-12-03", addedBy: "Daegan Smith", text: "Trim out main floor" }, { date: "2026-12-01", addedBy: "Joel", text: "older" }] };
const live = { row: { rough_hrsEst: 160, rough_hrsUsed: 172, rough_matEst: 15000, rough_matAct: 16000, rough_labEst: 18000, rough_labAct: 19000, rough_sell: 48000,
  finish_hrsEst: 80, finish_hrsUsed: 30, finish_matEst: 9000, finish_matAct: 4000, finish_labEst: 8000, finish_labAct: 3000, finish_sell: 26000 },
  ccs: [{ s: "Main", cc: "Base Rough In", type: "rough", hrsEst: 160, hrsUsed: 172, sell: 48000, matAct: 16000, labAct: 19000 }] };
const now = "2026-12-04T17:30:00.000Z";
const f = R.facts(job, live, { ownersOnly: false, nowIso: now });
ok(!/\$/.test(f) && !/sell \$|spent \$/.test(f), "foreman report: the facts carry no dollar figure");
ok(/Rough: hours 172 used of 160 bid \(108%\), 12 over/.test(f), "rough hours over bid: " + (f.match(/Rough:[^\n]*/) || [""])[0]);
ok(/margin so far 27%/.test(f), "rough margin so far from live Simpro");
ok(/OPEN FINISH PUNCH \(1\): Swap two cans/.test(f), "open punch only, html stripped");
ok(/OPEN RETURN TRIPS \(1\): Hang fixtures \[scheduled 12\/8\/2026, Keegan Wilkinson\]/.test(f), "open return trips only");
ok(/FINISH MATERIAL CARDS \(1\): Lutron keypads \[ordered, PO PO 8812/.test(f), "material card with PO");
ok(/LATEST FINISH DAILY UPDATES: 2026-12-03 Daegan Smith: Trim out main floor/.test(f), "newest daily update first");
const fo = R.facts(job, live, { ownersOnly: true, nowIso: now });
ok(/sell \$48,000/.test(fo) && /Whole job: margin so far 43%; sell \$74,000, spent \$42,000/.test(fo), "owners report: dollars included");
const pr = R.prompts({ title: "Job Report", type: "job", content: "# Job Report\nRough 50% used", version: 2, ownersOnly: false }, f, now);
ok(/NO dollar amounts/.test(pr.system) && /THE REPORT AS FILED \(version 2\)/.test(pr.user) && /FRESH FACTS/.test(pr.user), "prompt: foreman rule, old report and facts");
ok(/dollar figures are allowed/.test(R.prompts({ ownersOnly: true }, fo, now).system), "prompt: owners rule");
ok(R.clean("```markdown\n# A\nb\n```") === "# A\nb" && R.clean("  # A ") === "# A", "clean takes off a code fence");
// The callable files the rewrite with key = id minus rep_, so it lands on the same report, version + 1.
const prior = { jobId: "j1", jobNo: "1327", type: "other", title: "Job Report", content: "old", version: 3, filedAt: "2026-11-01T00:00:00Z", ownersOnly: false };
const plan = RP.planFile({ jobId: "j1", type: "other", title: "Job Report", content: "# Job Report\nRough 108% of bid hours", ownersOnly: false, forWho: "", key: "abc123def456abc123def456" },
  { simproNo: "1327", name: "Casten-Vaught Residence" }, prior, now);
ok(plan.id === "rep_abc123def456abc123def456" && plan.doc.version === 4 && plan.doc.filedAt === prior.filedAt, "rewrite files onto the same report as the next version");
const bad = RP.planFile({ jobId: "j1", type: "other", title: "Job Report", content: "Material spent 14,820", ownersOnly: false, key: "abc123def456abc123def456" },
  { simproNo: "1327", name: "x" }, prior, now);
ok(!!bad.refused, "a foreman report rewrite with a cost line is refused");
if (fail) { console.log(fail + " failed"); process.exit(1); }
console.log("report-refresh-test: all passed");
