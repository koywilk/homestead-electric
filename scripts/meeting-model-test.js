// meeting-model-test.js — src/meetingModel.js (SW v648, the Weekly Scramble on /dashboard › Meetings).
// Real-shaped rows from 2026-11-17: Ashcraft #1291 finish booked Mon/Tue, Pierce #1277 rough with
// nothing booked, Hightower #1421 trip with no crew or date, Stratton #959 CO pending 148 days.
"use strict";
const M = require("../src/meetingModel.js");
let fails = 0;
const ok = (c, m) => { if (!c) { fails++; console.error("FAIL " + m); } else console.log("ok   " + m); };
const today = new Date(2026, 10, 17, 14);
ok(M.meetingDate(today) === "2026-11-17", "Tuesday 11/17 is its own meeting");
ok(M.meetingDate(new Date(2026, 10, 16, 9)) === "2026-11-17", "Monday belongs to that week's Tuesday");
ok(M.meetingDate(new Date(2026, 10, 22, 9)) === "2026-11-17", "Sunday still the same week");
ok(M.prevMeetingDate("2026-11-17") === "2026-11-10", "last week is 11/10");
ok(M.weekRange("2026-11-17").from === "2026-11-16" && M.weekRange("2026-11-17").to === "2026-11-22", "week runs Mon–Sun");
ok(M.safeKey("a.b/c d") === "a_b_c_d", "keys are field-path safe");
const sched = [
  { Type: "job", Reference: "1291-17551", Date: "2026-11-16", Staff: { Name: "James Livingston" } },
  { Type: "job", Reference: "1291-17551", Date: "2026-11-16", Staff: { Name: "James Coleman Christen" } },
  { Type: "job", Reference: "1291-17551", Date: "2026-11-17", Staff: { Name: "Louis Hoffman" } },
  { Type: "job", Reference: "1291-17551", Date: "2026-11-17", Staff: { Name: "Louis Hoffman" } },
  { Type: "activity", Reference: "41", Date: "2026-11-17", Staff: { Name: "Jeromy Cloward" } },
];
const b = M.bookingsByJob(sched);
ok(b["1291"] && b["1291"].length === 2, "two booked days on 1291");
ok(b["1291"][0].d === "Mon 11/16" && b["1291"][0].who.join() === "James L.,James C.", "same first names get last initials");
ok(b["1291"][1].who.join() === "Louis", "a person shows once per day");
ok(!b["41"], "activities are not jobs");
const eff = (k) => (j) => j[k] || "";
const jobs = [
  { id: "j1291", simproNo: "1291", name: "Ashcraft", roughStatus: "complete", finishStatus: "inprogress", finishStage: "15%" },
  { id: "j1277", simproNo: "1277", name: "Pierce Residence", roughStatus: "inprogress", roughStage: "80%" },
  { id: "j1421", simproNo: "1421", name: "Hightower Remodel", roughStatus: "complete", finishStatus: "complete", returnTrips: [{ id: "rt1", scope: "From Owusu<br>7 lights" }] },
  { id: "j959", simproNo: "959", name: "Stratton Residence", roughStatus: "waiting", changeOrders: [{ id: "c5", number: 5, coStatus: "pending", coStatusDate: "6/22/2026", description: "Post drywall additions", quoteNumber: "2983" }],
    finishMaterials: [{ id: "m1", needsOrder: true, source: "CED", items: "- 1x 4 gang blank<br>- 4x RAB 1&#39;x4&#39; lights" }, { id: "m2", needsOrder: true, items: "" }] },
  { id: "jA", simproNo: "1999", name: "Old", archived: true, roughStatus: "inprogress" },
];
const flags = { open: [{ id: "f1", routine: "Job issues watch", status: "open", jobNo: "1291", title: "quote not in CC" }, { id: "f2", routine: "Asks watch", status: "open", title: "skip me" }] };
const S = M.buildSections({ jobs, upcoming: [{ id: "u1", name: "#2386 - Skyridge Lot 211", projectedStart: "11/19/2026" }, { id: "u2", name: "Far", projectedStart: "6/1/2027" }],
  flags: flags.open, schedules: sched, today, effRS: eff("roughStatus"), effFS: eff("finishStatus") });
const ash = S.schedule.find(r => r.no === "1291"), pie = S.schedule.find(r => r.no === "1277");
ok(ash && ash.tag === "Finish" && ash.pct === 15 && ash.days.length === 2, "Ashcraft: finish 15% with its two days");
ok(pie && pie.tag === "Rough" && pie.detail === "Nothing booked in Simpro this week", "Pierce: rough, nothing booked");
ok(!S.schedule.some(r => r.no === "1999"), "archived jobs never show");
ok(S.trips.length === 1 && S.trips[0].tag === "Needs crew + date" && S.trips[0].detail === "From Owusu 7 lights", "Hightower trip needs a crew and date, tags stripped");
const co = S.waiting.find(r => r.tag === "CO waiting on GC");
ok(co && co.pct === 148, "Stratton CO #5 waiting 148 days");
ok(S.waiting.some(r => r.tag === "On hold · Rough"), "Stratton rough on hold");
ok(S.upcoming.length === 1 && S.upcoming[0].date === "11/19", "only starts in the next six weeks");
ok(S.watches.length === 1 && S.watches[0].jobId === "j1291", "only the two watches, linked to the job");
ok(S.material.length === 1 && S.material[0].detail === "CED: 1x 4 gang blank, 4x RAB 1'x4' lights", "card lines read plain; empty cards skipped");
const prefs = { hidden: { schedule: { [pie.key]: { by: "Koy" } } }, added: { x1: { sec: "schedule", text: "Perkes walk", by: "Koy Wilkinson", at: "2026-11-17T22:00:00Z" }, x2: { sec: "trips", text: "elsewhere" } } };
const ap = M.applyPrefs(S.schedule, "schedule", prefs);
ok(ap.hiddenCount === 1 && !ap.rows.some(r => r.key === pie.key), "a hidden row stays hidden");
ok(ap.rows.some(r => r.addedId === "x1" && r.tag === "Added" && r.detail === "Added by Koy"), "an added item joins its own section only");
ok(!ap.rows.some(r => r.addedId === "x2"), "an add for another section stays there");
const steps = M.carriedSteps(M.SEED_2026_11_10, "2026-11-10", { carried: { "2026_11_10__s2": "done" } });
ok(steps.length === 5 && steps[1].status === "done" && steps[0].status === "", "Nov 10 next steps carry, with this week's marks");
ok(M.needIdFor("scramble_2026-11-17", "abc") === M.needIdFor("scramble_2026-11-17", "abc"), "one task id per action (no doubles)");

// ── Lead Meeting (v649, reworked v650 to match Koy's Nov 11 Doc) ──
ok(M.meetingDate(today, "lead") === "2026-11-18" && M.meetingId("2026-11-18", "lead") === "lead_2026-11-18", "Lead Meeting is the week's Wednesday, lead_<date>");
ok(M.meetingId("2026-11-17") === "scramble_2026-11-17", "Scramble ids unchanged");
ok(M.LEAD_SECS.map(x => x[0]).join() === "notes,highlight,lowlight,training,schedule,upcoming,hours,crewout,nextsteps", "Doc order: typed sections first, Action items last");
ok(M.leadRange("2026-11-18").from === "2026-11-18" && M.leadRange("2026-11-18").to === "2026-11-20", "schedule runs the meeting day to Friday");
const lsched = [
  { Type: "job", Reference: "1291-17551", Date: "2026-11-17", Staff: { Name: "Louis Hoffman" } },             // Tuesday: before the meeting, left out
  { Type: "job", Reference: "1291-17551", Date: "2026-11-18", Staff: { Name: "Daegan Smith" } },
  { Type: "job", Reference: "1291-17551", Date: "2026-11-18", Staff: { Name: "Louis Hoffman" } },
  { Type: "job", Reference: "1412-18586", Date: "2026-11-18", Staff: { Name: "Braden Davis" } },
  { Type: "job", Reference: "945-19230", Date: "2026-11-19", Staff: { Name: "Noah Davis" } },
  { Type: "job", Reference: "1291-17551", Date: "2026-11-23", Staff: { Name: "Louis Hoffman" } },             // next week: left out
];
const ljobs = jobs.concat([
  { id: "j1430", simproNo: "1430", name: "Brandt Residence", foreman: "Gage Lund", roughStatus: "complete", finishStatus: "waiting_date" },
  { id: "j1107", simproNo: "1107", name: "Kweller", foreman: "Keegan Wilkinson", roughStatus: "complete", finishStatus: "" },
  { id: "j535", simproNo: "535", name: "D32 Payne", foreman: "Colby Fogh", roughStatus: "complete", finishStatus: "inprogress" },
  { id: "j989", simproNo: "989", name: "Bohannan", foreman: "Abraham Tristan", roughStatus: "complete", finishStatus: "" },
  { id: "j1412", simproNo: "1412", name: "Battle Creek", division: "commercial", roughStatus: "inprogress" },
  { id: "j1402", simproNo: "1402", name: "Cougar Moon Lot 84 - Kamas", roughStatus: "complete", finishStatus: "date_confirmed", finishProjectedStart: "11/16/2026", finishStartConfirmed: true },
]);
ljobs[0].foreman = "Louis Hoffman";   // Ashcraft: Louis is a jr. foreman under Daegan
const users = [
  { id: "keegan", name: "Keegan Wilkinson", title: "foreman", active: true }, { id: "daegan", name: "Daegan Smith", title: "foreman", active: true },
  { id: "colby", name: "Colby Fogh", title: "foreman", active: true }, { id: "abe", name: "Abraham Tristan", title: "foreman", active: true },
  { id: "gage", name: "Gage Lund", title: "jrforeman", foremanId: "keegan", active: true }, { id: "louis", name: "Louis Hoffman", title: "jrforeman", foremanId: "daegan", active: true },
  { id: "justin1", name: "Justin Cloward", active: true }, { id: "justin2", name: "Justin Cloward", title: "crew", active: true },
  { id: "james", name: "James Livingston", title: "crew", foremanId: "daegan", active: true }, { id: "noah", name: "Noah Davis", title: "crew", active: true },
  { id: "bailey", name: "Bailey Smith", title: "crew", active: false },
];
const costs = [
  // Brandt: rough way over; finish 6 of 233 h, so "not started" (it read 99% before)
  { no: "1430", name: "Brandt Residence", rough_hrsEst: 342, rough_hrsUsed: 580, rough_sell: 100, rough_matEst: 30, rough_matAct: 45, rough_labEst: 50, rough_labAct: 74,
    finish_hrsEst: 233, finish_hrsUsed: 6, finish_sell: 80, finish_matAct: 0, finish_labAct: 1 },
  { no: "1107", name: "Kweller", rough_hrsEst: 394, rough_hrsUsed: 1248, rough_sell: 100, rough_matAct: 60, rough_labAct: 104, rough_matEst: 40, rough_labEst: 47, finish_hrsEst: 411, finish_hrsUsed: 29 },
  { no: "1291", name: "Ashcraft", rough_hrsEst: 556, rough_hrsUsed: 920, rough_sell: 100, rough_matAct: 40, rough_labAct: 50, rough_matEst: 45, rough_labEst: 43,
    finish_hrsEst: 478, finish_hrsUsed: 573, finish_sell: 100, finish_matAct: 20, finish_labAct: 28, finish_matEst: 21, finish_labEst: 24 },
  { no: "535", name: "D32 Payne", rough_hrsEst: 729, rough_hrsUsed: 1611, rough_sell: 100, rough_matAct: 50, rough_labAct: 74, finish_hrsEst: 840, finish_hrsUsed: 209, finish_sell: 100, finish_matAct: 10, finish_labAct: 9 },
  { no: "989", name: "Bohannan", rough_hrsEst: 274, rough_hrsUsed: 312, rough_sell: 100, rough_matAct: 30, rough_labAct: 30 },
  { no: "1412", name: "Battle Creek Plaza A&B - Lindon", rough_hrsEst: 2014, rough_hrsUsed: 116, rough_sell: 100 },
  { no: "1421", name: "Hightower Remodel", finish_hrsEst: 10, finish_hrsUsed: 30 },
  { no: "1277", name: "Pierce Residence", rough_hrsEst: 0, rough_hrsUsed: 0 },
];
const totals = { "1430": { margin: 28.64, status: "Job - Rough-In Complete", stage: "Progress" }, "1107": { margin: 24.38, status: "Job - Rough-In Complete", stage: "Progress" },
  "1291": { margin: 20.94, status: "Job - Finish", stage: "Progress" }, "535": { margin: 35.78, status: "Job - Rough-In Complete", stage: "Progress" }, "989": { margin: 46.75, status: "Job - Rough-In Complete", stage: "Progress" } };
const L = M.buildLeadSections({ jobs: ljobs, today, meeting: "2026-11-18", effRS: eff("roughStatus"), effFS: eff("finishStatus"), schedules: lsched, users, costs, totals,
  names: { "945": "Maddox Residence" },
  upcoming: [{ id: "u1", name: "#2547 - Peterson Residence - Provo", projectedStart: "10/26/2026" }, { id: "u2", name: "#1402 - Cougar Moon", projectedStart: "12/1/2026" },
             { id: "u3", name: "#2386 - Skyridge Lot 211", projectedStart: "11/19/2026", startConfirmed: true }],
  requests: [{ id: "to_1", name: "Treycen Rollene", start: "11/25/2026", end: "12/1/2026", status: "pending", note: "Thanksgiving" }, { id: "to_2", name: "Zane Watkins", start: "11/19/2026", status: "denied" }],
  pto: [{ id: "p1", name: "James Livingston", start: "11/20/2026", end: "11/27/2026", note: "Family vacation" }, { id: "p2", name: "Noah Davis", start: "11/23/2026", end: "11/23/2026" },
        { id: "p3", name: "Justin Cloward", start: "11/25/2026", end: "11/27/2026" }, { id: "p4", name: "Colby Fogh", start: "12/10/2026", end: "12/10/2026" },
        { id: "p5", name: "Noah Davis", start: "12/10/2026", end: "12/10/2026" }, { id: "p6", name: "Old", start: "10/01/2026", end: "10/02/2026" },
        { id: "p7", name: "Bailey Smith", start: "11/24/2026" }] });
// Schedule
const heads = Array.from(new Set(L.schedule.map(r => r.group)));
ok(heads.join("|") === "Wed Nov 18|Thu Nov 19|Fri Nov 20", "schedule: one heading a day, meeting day to Friday, no past days, no next week");
const wed = L.schedule.filter(r => r.group === "Wed Nov 18");
ok(wed[0].no === "1291" && wed[0].title === "Ashcraft" && wed[0].detail === "Daegan, Louis", "Wednesday: Ashcraft with its crew, biggest crew first");
ok(wed.some(r => r.no === "1412" && r.title === "Battle Creek"), "a commercial job booked shows by number and name");
ok(L.schedule.some(r => r.no === "945" && r.title === "Maddox Residence" && !r.jobId), "a booked job not in CC takes its name from Simpro");
ok(L.schedule.some(r => r.group === "Fri Nov 20" && r.empty), "an empty day says nothing is booked yet");
ok(new Set(L.schedule.map(r => r.key)).size === L.schedule.length, "every schedule row has its own key (one note per job per day)");
// Upcoming
const pete = L.upcoming.find(r => /Peterson/.test(r.title));
ok(pete && pete.no === "2547" && pete.title === "Peterson Residence - Provo" && pete.tag === "22d past" && /^Oct 26 projected/.test(pete.detail), "Upcoming list rows carry their number; past due reads Nd past");
const cm = L.upcoming.filter(r => r.no === "1402");
ok(cm.length === 1 && cm[0].tag === "1d past" && /Nov 16 confirmed/.test(cm[0].detail), "a CC start wins over its Upcoming-list copy; confirmed reads confirmed");
ok(L.upcoming.find(r => r.no === "2386").tag === "" && /confirmed/.test(L.upcoming.find(r => r.no === "2386").detail), "a future start has no past tag");
// Hours and margin
const H = L.hours, h = (no) => H.find(r => r.no === no);
ok(H.map(r => r.no).join() === "1107,1430,1291,535,989", "every active residential job, by foreman (Keegan, Daegan, Colby, the rest), worst total first");
ok(h("1430").group === "Keegan Wilkinson" && h("1291").group === "Daegan Smith", "a jr. foreman's job sits with their foreman");
ok(h("1430").rough.m === -19 && h("1430").finish.state === "not started", "Brandt: rough net margin -19%, finish not started at 3% of its hours");
ok(h("1430").total === 29 && h("1430").status === "Rough-In Complete", "total margin and status straight from Simpro, 'Job - ' dropped");
ok(h("1430").flags[0].over && h("1430").flags[0].text === "Rough over: hours 170%, labor 148%, materials 150%", "flags read like the Doc: phase, over, each measure");
ok(h("1291").flags.some(f => !f.over && f.text === "Rough close: materials 89%") === false && h("1291").flags.some(f => !f.over && /Finish close: materials 95%/.test(f.text)), "close is 90–100% of bid; under 90% is not flagged");
ok(h("1291").finish.m === 52, "finish net margin = (sell − material − labor) ÷ sell");
ok(!h("1412") && !h("1421") && !h("1277"), "commercial, finished and not-started jobs are left out");
ok(JSON.stringify(H).indexOf("sell") === -1, "no dollar figure leaves the model");
// Crew out
const cout = L.crewout.map(r => r.title + " " + r.detail);
ok(cout.join("|") === "James Livingston Nov 20–Nov 27|Noah Davis Nov 23|Treycen Rollene Nov 25–Dec 1|Colby Fogh, Noah Davis Dec 10", "crew out: field crew names and dates, same days on one line, pending included, office and former crew left out");
ok(L.crewout.every(r => !r.tag && !/Thanksgiving|vacation/.test(r.detail)), "no approval tags and no personal notes");
ok(Array.isArray(L.notes) && L.notes.length === 0, "typed sections start empty");
ok(M.secHasContent({ notes: { hiring: "References" } }, "hiring") && !M.secHasContent({ notes: { hiring: " " } }, "hiring") && M.secHasContent({ added: { a: { sec: "needs" } } }, "needs"), "a cut section shows only for a week that has something typed in it");
ok(M.seedFor("lead", "2026-11-11").notes.notes.split("\n").length === 5 && !M.seedFor("lead", "2026-11-18"), "Nov 11's five notes stand in for that week");
const cs = M.carriedSteps({ actions: { a1: { text: "Call GC", who: "Koy Wilkinson", sec: "notes", at: "1", carriedFrom: "2026-11-04" } } }, "2026-11-11", {});
ok(cs[0].sec === "notes" && cs[0].from === "2026-11-04", "a carried item keeps its section and how long it's been open");
// ── Foreman Meeting (v652) ──
ok(M.meetingDate(today, "foreman") === "2026-11-18" && M.meetingId("2026-11-18", "foreman") === "foreman_2026-11-18", "Foreman Meeting is the week's Wednesday, foreman_<date>");
ok(M.FOREMAN_SECS.map(x => x[0]).join() === "team,jobs,guys,nextsteps", "Team check, Jobs, Guys, Action items");
ok(M.TYPED.includes("team"), "Team check items belong to their week (start empty each week)");
const F = M.buildForemanSections({ jobs: ljobs, users: users.concat([{ id: "callen", name: "Callen Jakeman", title: "crew", foremanId: "daegan", active: true }, { id: "jose", name: "Jose Sanchez", title: "crew", foremanId: "abe", active: true }]),
  costs, totals, effFS: eff("finishStatus") });
ok(F.jobs.map(r => r.no).join() === H.map(r => r.no).join(), "Jobs is the same table as the Lead Meeting's Hours and margin");
ok(F.jobs.find(r => r.no === "1430").rough.hrsPct === 170 && F.jobs.find(r => r.no === "1430").rough.matPct === 150, "rough hours % and material % of bid");
ok(F.jobs.find(r => r.no === "1430").finish.state === "not started" && F.jobs.find(r => r.no === "1430").finish.hrsPct === 3, "not started still shows its hours %");
ok(M.isMainGroup("Keegan Wilkinson") && !M.isMainGroup("Abraham Tristan") && !M.isMainGroup("No foreman"), "Keegan, Daegan, Colby up front; the rest fold under Others");
const gd = F.guys.map(r => r.group.split(" ")[0] + ":" + r.title).join("|");
ok(gd === "Keegan:Gage Lund|Daegan:Louis Hoffman|Daegan:Callen Jakeman|Daegan:James Livingston", "Guys: each of the three foremen's active crew, jr. foremen first; other crews and former crew left out");
ok(F.guys.every(r => /^g_/.test(r.key) && r.uid), "each guy has a stable key for this week's line");
ok(F.team.length === 0, "Team check starts empty");

// ── v666: prefills for the Scramble, Lead and Foreman Meetings; training ideas, field and app ──
{
  const T = new Date(2026, 10, 20, 9);   // Friday 11/20; the Lead Meeting was Wed 11/18, last one 11/11
  const pj = [
    { id: "a", simproNo: "1291", name: "Ashcraft", foreman: "Keegan Wilkinson", roughStatus: "complete", roughStatusDate: "2026-11-16", finishStatus: "inprogress", finishUpdates: [{ date: "2026-11-05", text: "x" }],
      roughInspectionAttempts: [{ date: "11/18/2026", result: "fail", items: [{ text: "Missing <b>GFCI</b> in garage" }] }, { date: "11/19/2026", result: "pass" }],
      qcPunch: { main: { general: [{ text: "Plate missing kitchen", addedAt: "2026-11-17" }, { text: "Customer wants an added outlet", addedAt: "2026-11-17" }] } },
      finishPunch: { upper: { rooms: [{ items: [{ text: "cover plate crooked", addedAt: "2026-11-16" }, { text: "old one", addedAt: "2026-11-01" }] }] } },
      returnTrips: [{ id: "t1", date: "2026-11-12", scope: "Swap plate on island", signedOff: true, signedOffDate: "2026-11-17" }, { id: "t2", date: "2026-11-10", scope: "Fan not working" }] },
    { id: "b", simproNo: "1277", name: "Pierce", finishPunch: { main: { general: [{ text: "Plate cracked", addedAt: "2026-11-15" }] } } },
  ];
  const L = M.leadSuggestions({ jobs: pj, today: T, meeting: "2026-11-18", briefs: [], users: [] });
  ok(L.highlight.some(r => r.tag === "Passed rough" && r.no === "1291") && L.highlight.some(r => r.tag === "Rough-in done") && L.highlight.some(r => r.tag === "Trip done"), "Highlight: passed inspection, phase done, trip done since last meeting");
  ok(L.lowlight.some(r => r.tag === "Failed rough" && /GFCI in garage/.test(r.detail) && !/<b>/.test(r.detail)), "Lowlight: a failed inspection with its items, HTML stripped");
  ok(L.lowlight.some(r => r.tag === "Trip past its date" && /trip 2/.test(r.title)), "Lowlight: a return trip past its date, not finished");
  const tr = L.training;
  ok(tr.some(r => r.title === "Inspection: GFCI protection" && /#1291 Ashcraft/.test(r.detail)), "Training: what a failed inspection called out, with the job number and name");
  ok(tr.some(r => r.title === "Repeat fix: Cover plates and trim" && /2 jobs/.test(r.detail)), "Training: the same fix on 3+ items across 2+ jobs");
  ok(tr.some(r => /^QC walk/.test(r.title)) && tr.some(r => r.title === "Catching change orders"), "Training: QC walk issues and work that reads like a change order");
  ok(tr.filter(r => r.tag === "Standard").length === 1 && tr.find(r => r.tag === "Standard").sop, "Training: this week's standard, one crew guide, always there");
  ok(tr.filter(r => r.tag !== "App").length <= 5 && tr.every(r => r.key && !/\$/.test(r.detail || "")), "Training: five field ideas at most, keyed, no dollars");
  const A = M.appIdeas({ jobs: pj, needs: [{ status: "open", dueDate: "2026-11-10" }, { status: "done", dueDate: "2026-11-10" }],
    briefs: [{ v: 660, heads: [{ h: "NEW on the crew calendar", first: "x" }, { h: "NEW on My Day (everyone)", first: "Team phone list" }] }, { v: 650, heads: [{ h: "NEW on Rough", first: "old" }] }], sinceVersion: 655, today: T });
  ok(A.length <= 3 && A.every(r => r.tag === "App" && /^App: /.test(r.title)), "App ideas: three at most, marked App");
  ok(A[0].title === "App: My Day" && /v660/.test(A[0].detail), "App ideas: what shipped for the field since last week's version, office-only sections left out");
  ok(!A.some(r => /old/.test(r.detail)), "App ideas: briefs at or before last week's version are left out");
  ok(A.some(r => r.key === "ta_upd" && /#1291 Ashcraft/.test(r.detail)), "App ideas: a job in progress with no daily update in a week");
  ok(M.appIdeas({ jobs: [], briefs: [{ v: 1, heads: [{ h: "FIXED", first: "y" }] }], today: T })[0].title === "App: What changed in v1", "App ideas: a bare FIXED heading still reads");
  const Pf = M.buildPrefill("lead", { jobs: pj, today: T, meeting: "2026-11-18", users: [], schedules: [], upcoming: [] });
  ok(["schedule", "upcoming", "hours", "crewout"].every(k => Array.isArray(Pf.rows[k])), "Lead prefill saves its live sections' rows");
  ok(JSON.stringify(Pf).indexOf("undefined") < 0, "prefill rows are plain data for Firestore");
  // v699 (Koy: "dont prefill highlight and lowlights"): no suggestion rows saved on any meeting; Team check is gone.
  ok(!("highlight" in Pf.rows) && !("lowlight" in Pf.rows) && !("training" in Pf.rows), "v699: Lead prefill saves no Highlight, Lowlight or Training suggestions");
  ok(M.PREFILL_SECS.lead.length === 0 && M.PREFILL_SECS.foreman.length === 0 && M.PREFILL_SECS.scramble.length === 0, "v699: no suggestion sections on any meeting");
  ok(!("team" in M.buildPrefill("foreman", { jobs: pj, today: T, meeting: "2026-11-18", users: [], requests: [], pto: [], costs: [], totals: {} }).rows), "v699: Foreman prefill has no Team check");
  // v701 (Koy: "need to show leads in charge of the jobs as well"): who runs a job, with Crew Board titles.
  const pu = [{ name: "Louis Hoffman", title: "jrforeman" }, { name: "Gage Lund", title: "lead" }, { name: "Keegan Wilkinson", title: "foreman" }];
  ok(M.peopleText(M.jobPeople({ foreman: "Louis", lead: "Gage Lund" }, pu)) === "Louis (jr. foreman) · Gage (lead)", "v701 job people: the foreman on the job (a jr. foreman says so) and the lead");
  ok(M.jobPeople({ foreman: "Keegan Wilkinson", lead: "" }, pu).length === 1 && M.jobPeople({ foreman: "Unassigned", lead: "Gage" }, pu).map(p => p.label).join() === "Lead", "v701 job people: no blank or Unassigned, no one twice");
  ok(M.jobPeople({ foreman: "Sam New", lead: "Pat Temp" }, []).map(p => p.label).join() === "Foreman,Lead", "v701 job people: someone not on the Crew Board keeps the job's own label");
  const mr = M.marginRows({ jobs: [{ id: "j1", simproNo: "1291", name: "1291 Ashcraft", foreman: "Louis", lead: "Gage" }], costs: [{ no: "1291", rough_hrsUsed: 10, rough_hrsEst: 100 }], totals: {}, users: pu });
  ok(mr.length === 1 && M.peopleText(mr[0].people) === "Louis (jr. foreman) · Gage (lead)", "v701 Hours and margin rows carry the job's foreman and lead");
  // v699: Training pick list from the crew briefs, newest first, office sections left out, 15 at most.
  const tb = [{ v: 700, items: [{ h: "OFFICE (CREW CALENDAR)", t: "Office thing", d: "x" }, { h: "FOR FOREMEN", t: "Field thing", d: "Tap it" }] },
    { v: 699, items: Array.from({ length: 20 }, (_, i) => ({ h: "EVERYONE", t: "Item " + i, d: "" })) }, { v: 698, heads: [] }];
  const tp = M.trainingPicks(tb);
  ok(tp.length === 15 && tp[0].title === "Field thing" && tp[0].v === 700 && !tp.some(x => x.title === "Office thing"), "v699 Training picks: 15 newest crew-facing lines, office ones left out");
  ok(new Set(tp.map(x => x.key)).size === tp.length && tp.every(x => /^tp_\d+_/.test(x.key)), "v699 Training picks: each keyed once");
  ok(M.trainingPicks(require("../src/crewBriefsIndex.json")).length >= 10, "v699 Training picks: the real crew briefs give at least 10");
  const Sp = M.buildPrefill("scramble", { jobs: pj, today: T, schedules: [], upcoming: [] });
  ok(["schedule", "trips", "waiting", "upcoming", "watches", "material"].every(k => Array.isArray(Sp.rows[k])), "Scramble prefill saves its sections");
  const fu = [{ id: "keegan", name: "Keegan Wilkinson", title: "foreman", active: true }, { id: "gage", name: "Gage Lund", title: "lead", foremanId: "keegan", active: true }];
  const Fs = M.foremanSuggestions({ jobs: pj, users: fu, today: T, meeting: "2026-11-18", pto: [{ name: "Gage Lund", start: "11/23/2026", end: "11/24/2026" }], requests: [], costs: [], totals: {} });
  ok(Fs.team.length === 1 && /Out: Gage Nov 23–Nov 24/.test(Fs.team[0].detail) && /1 failed inspection/.test(Fs.team[0].detail), "Team check: a line per crew, who's out and failed inspections");
  ok((Fs.guyNotes.gage || [])[0] === "Out Nov 23–Nov 24", "Guys: time off under the guy's name");
}
{ // v684: job reports on the Foreman Meeting
  const reps = [
    { id: "rep_a", jobNo: "1438", title: "1438 Miller Residence - Alpine: Margin Watch", updatedAt: "2026-11-17T10:00:00Z" },
    { id: "rep_b", jobNo: "1438", title: "1438 Miller Residence - Alpine: Job Report", updatedAt: "2026-11-12T10:00:00Z" },
    { id: "rep_c", jobNo: "1438", title: "1438 Miller Residence - Alpine: Job Report (week 2)", updatedAt: "2026-11-19T10:00:00Z" },
    { id: "rep_d", jobNo: "1438", title: "Post-rough-in review", updatedAt: "2026-11-18T10:00:00Z" },
    { id: "rep_e", jobNo: "1438", title: "Game plan", updatedAt: "2026-11-20T10:00:00Z" },
    { id: "rep_f", jobNo: "1438", title: "Owner margin math", updatedAt: "2026-11-21T10:00:00Z", ownersOnly: true },
    { id: "rep_g", jobNo: "1438", title: "Shared off", updatedAt: "2026-11-21T10:00:00Z", shareOff: true },
    { id: "rep_h", jobNo: "14380", title: "Other job: Job Report", updatedAt: "2026-11-21T10:00:00Z" },
  ];
  const r = M.reportsForJob(reps, "1438").map(x => x.id).join();
  ok(r === "rep_c,rep_b,rep_d,rep_a,rep_e", "job reports: newest Job Report first, then Margin Watch / post-rough-in, then the rest");
  ok(!/rep_f|rep_g|rep_h/.test(r), "job reports: no owners-only, no sharing-off, exact job number only");
  ok(M.reportsForJob(reps, "#1438").length === 5 && M.reportsForJob(null, "1438").length === 0 && M.reportsForJob(reps, "").length === 0, "job reports: # prefix, empty input");
}
{ // v806: Schedule this week shows the latest update and the job's dates
  const now = new Date(2026, 11, 15, 14);
  const j = { statusUpdate: "Waiting on paint", statusUpdateBy: "Koy Wilkinson", statusUpdateAt: "2026-12-10T20:00:00Z",
    finishUpdates: [{ text: "<p>Trimmed kitchen</p>", addedBy: "Louis Hoffman", createdAt: "2026-12-14T23:00:00Z", date: "2026-12-14" }],
    gcRequest: { wantsOn: "2026-12-28", ready: "not_ready" }, finishStatus: "date_confirmed", finishProjectedStart: "12/17/2026", finalInspectionTargetDate: "2026-12-22",
    returnTrips: [{ number: 2, scheduledDate: "2026-12-18" }, { number: 3, scheduledDate: "2026-12-01" }], jobNotes: [{ title: "Walk", lines: [{ text: "12/23 meet homeowner" }, { text: "no date" }] }] };
  const g = M.jobGlance(j, now);
  ok(g.latest && g.latest.text === "Trimmed kitchen" && g.latest.by === "Louis" && g.latest.what === "Finish update", "v806: latest = newest of status and daily updates, with who");
  ok(g.dates.join(" | ") === "Finish start 12/17 | Trip 2 12/18 | Final insp. 12/22 | 12/23 meet homeowner" && g.more === 1, "v806: dates soonest first, past trip left off, four then +N more");
  ok(M.jobGlance({ gcRequest: { wantsOn: "2026-12-28", ready: "not_ready" } }, now).dates[0] === "GC wants us 12/28 · Not ready" && M.jobGlance(null).latest === null, "v806: GC request date with Ready / Not ready; empty job safe");
}
if (fails) { console.error(fails + " failed"); process.exit(1); }
console.log("meeting-model-test: all passed");
