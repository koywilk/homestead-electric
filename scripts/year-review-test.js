// scripts/year-review-test.js — Year in Review / Crew stats (SW v719). Runs the exact file the
// Cloud Functions ship (functions/yearReview.js) on a small hand-made year.
const assert = require("assert");
const YR = require("../functions/yearReview.js");
let n = 0; const ok = (c, m) => { assert.ok(c, m); n++; };
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); n++; };

eq(YR.ymd("4/22/2026"), "2026-04-22", "M/D/YYYY");
eq(YR.ymd("2026-04-02T10:00:00Z"), "2026-04-02", "ISO");
eq(YR.ymd("junk"), "", "junk");
eq(YR.reviewYear("2027-01-10"), "2026", "January looks back");
eq(YR.reviewYear("2026-12-15"), "2026", "December is this year");
ok(YR.eligible({ id: "koy", name: "Koy" }), "Koy has a year");
ok(!YR.eligible({ id: "j", name: "Josh", title: "admin" }), "office has none");
ok(YR.eligible({ id: "z", name: "Zane", title: "foreman", division: "commercial" }), "commercial gets one too (Koy, Dec 3)");
ok(!YR.eligible({ id: "p", name: "Paul", title: "foreman", access: "contractor" }), "contractors have none");

const users = [
  { id: "koy", name: "Koy Wilkinson" },
  { id: "k", name: "Keegan Wilkinson", title: "foreman" },
  { id: "a", name: "Austin Schut", title: "lead", foremanId: "k" },
  { id: "z", name: "Zane Watkins", title: "foreman", division: "commercial" },
  { id: "x", name: "Old Guy", title: "crew", active: false },
];
const row = (name, Type, Reference, TotalHours, Date) => ({ Type, Reference, TotalHours, Date, Staff: { Name: name } });
const schedules = [
  // Keegan: a 44-hour week on 1438 with Austin, a Friday, lunch and PTO that don't count
  row("Keegan Wilkinson", "job", "1438-1", 11, "2026-03-02"), row("Keegan Wilkinson", "job", "1438-1", 11, "2026-03-03"),
  row("Keegan Wilkinson", "job", "1438-1", 11, "2026-03-04"), row("Keegan Wilkinson", "job", "1438-1", 11, "2026-03-05"),
  row("Keegan Wilkinson", "job", "929-2", 4, "2026-03-06"), row("Keegan Wilkinson", "activity", "42", 1, "2026-03-06"),
  row("Keegan Wilkinson", "activity", "7", 10, "2026-03-09"),
  row("Keegan Wilkinson", "activity", "2", 10, "2026-03-10"), row("Keegan Wilkinson", "activity", "2", 1.5, "2026-03-11"),
  row("Keegan Wilkinson", "activity", "6", 10, "2026-01-01"),
  row("Austin Schut", "job", "1438-1", 10, "2026-03-02"), row("Austin Schut", "job", "1438-1", 10, "2026-03-03"),
  // Koy: office time counts as work, a quote counts, last year and next week don't
  row("Koy Wilkinson", "activity", "41", 6, "2026-03-02"), row("Koy Wilkinson", "job", "929-2", 3, "2026-03-02"),
  row("Koy Wilkinson", "quote", "3172-1", 2, "2026-03-10"),
  row("Koy Wilkinson", "job", "929-2", 9, "2025-12-31"), row("Koy Wilkinson", "job", "929-2", 9, "2026-12-20"),
  // commercial counts, inactive people are skipped
  row("Zane Watkins", "job", "1438-1", 10, "2026-03-02"), row("Old Guy", "job", "1438-1", 10, "2026-03-02"),
];
const jobs = [{
  id: "j1", simproNo: "1438", name: "Miller", foreman: "Keegan Wilkinson", lead: "Austin Schut",
  roughPunch: { main: { general: [
    { done: true, checkedBy: "Keegan Wilkinson", checkedAt: "4/22/2026", photos: ["p"] },
    { done: true, checkedBy: "Keegan", checkedAt: "2026-05-01" },
    { done: true, checkedBy: "Keegan Wilkinson", checkedAt: "12/30/2025" },
    { done: false, checkedBy: "Keegan Wilkinson", checkedAt: "4/22/2026", addedBy: "Koy", addedAt: "2026-04-01" },
  ], rooms: [{ items: [{ done: true, checkedBy: "Austin Schut", checkedAt: "4/23/2026" }] }] },
    extra_ext_1: { general: [{ done: true, checkedBy: "Austin Schut", checkedAt: "4/24/2026" }] } },
  finishPunch: { upper: [], main: [], basement: [] },
  returnTrips: [
    { status: "complete", assignedTo: "Keegan Wilkinson", signedOffDate: "5/13/2026", signedOffBy: "Koy Wilkinson", photos: [1, 2], punch: [{ done: true, checkedBy: "Austin Schut", checkedAt: "5/6/2026" }] },
    { status: "scheduled", assignedTo: "Keegan Wilkinson", statusDate: "5/20/2026" },
  ],
  roughInspectionResult: "pass", roughInspectionDate: "2026-04-30",
  finalInspectionAttempts: [{ result: "fail", date: "2026-10-01" }, { result: "pass", date: "2026-10-08" }],
  changeOrders: [{ createdAt: "8/10/2026", createdBy: "Koy" }, { date: "01/02/25" }],
}];
const doc = YR.build({ year: 2026, today: "2026-12-02", users, schedules, jobs, simJobs: { "1438": { name: "Miller Residence - Alpine", city: "ALPINE" }, "929": { name: "Cowdrey", city: "provo" } }, jobsClosed: 3 });
const K = doc.people.k, A = doc.people.a, Koy = doc.people.koy;
eq(Object.keys(doc.people).sort(), ["a", "k", "koy", "z"], "only eligible people with time");
eq([K.hours, K.jobHours, K.days, K.jobs], [48, 48, 5, 2], "Keegan's hours skip lunch and PTO");
eq([K.otWeeks, K.otHours, K.friSat], [1, 8, 1], "one 48-hour week, one Friday");
eq(K.friSatHours, 4, "Friday hours: the 4 job hours on that Friday, lunch left out (v780)");
eq(A.friSatHours, 0, "no Friday, no Friday hours");
eq(K.daysOff, { total: 2, pto: 1, sick: 1, ptoH: 10, sickH: 11.5 }, "days off: PTO and sick count, a 1.5 h sick visit and the holiday don't");
eq(K.top[0], { n: "1438", name: "Miller Residence - Alpine", h: 44, d: 4 }, "top job with its Simpro name");
eq(K.mates[0], { id: "a", name: "Austin Schut", d: 2 }, "Austin, two days together");
eq(K.cities.map(c => c.c), ["Alpine", "Provo"], "cities in title case, hours order");
eq([K.punch, K.punchPh.rough, K.punchPhotos], [2, 2, 1], "Keegan: 2 this year, short name counted, 2025 skipped");
eq([A.punch, A.punchPh.trip], [3, 1], "Austin: room, extra floor and trip punch");
eq([K.trips, K.tripPhotos, Koy.tripsSigned], [1, 2, 1], "complete trips only; Koy signed it off");
eq(Koy.punchAdded, 1, "items Koy added");
eq(Koy.cosMade, 1, "change order by Koy, this year only");
eq([Koy.hours, Koy.office, Koy.quote, Koy.jobHours], [11, 6, 2, 3], "Koy: office and quote count, other years don't");
eq(K.ran, { jobs: 1, roughPass: 1, finalPass: 1, fails: 1, cos: 1, q: 0 }, "Keegan ran 1438: rough pass, final fail then pass");
eq(A.ran.jobs, 1, "the lead ran it too");
eq(K.crew, "Keegan Wilkinson", "a foreman is his own crew");
eq(A.crew, "Keegan Wilkinson", "a lead sits with his foreman");
eq(doc.team.crewInsp["Keegan Wilkinson"], { roughPass: 1, finalPass: 1, fail: 1 }, "inspections by crew");
eq([doc.team.hours, doc.team.jobsWorked, doc.team.jobsClosed, doc.team.trips, doc.team.cos], [81, 2, 3, 1, 1], "team totals");
eq(doc.team.bigCrewDay.ppl, 3, "three people, one job, one day");
const mine = YR.forMember(doc, "a");
ok(mine.me && mine.me.id === "a" && !("people" in mine), "a member gets his own year, not everyone's");
eq(mine.ranks.jobHours, 2, "Austin is second for hours on jobs");
ok(mine.leaders.punch[0].name === "Austin Schut", "the team page's top three");
const all = YR.forAdmin(doc);
eq(all.people.length, 4, "the office sees everyone");
ok(all.people.every(p => p.ranks && p.ranks.jobHours >= 1), "with every rank");
eq(YR.forMember(null, "a"), { ok: true, ready: false }, "not built yet");
ok(!JSON.stringify(doc).includes("$"), "no dollar figure anywhere");

// Everything else with a name and a date (Koy, Dec 3): updates, assigned punch, materials, tasks...
const job2 = {
  id: "j2", simproNo: "929", name: "Cowdrey", foreman: "Keegan Wilkinson",
  roughUpdates: [{ addedBy: "Keegan Wilkinson", createdAt: "2026-06-01T15:00:00Z" }, { addedBy: "Keegan", date: "2026-06-02" }, { addedBy: "Keegan Wilkinson", createdAt: "2025-06-01T15:00:00Z" }],
  finishUpdates: [{ addedBy: "Austin Schut", createdAt: "2026-09-01T15:00:00Z" }],
  statusUpdateHistory: [{ by: "Koy", at: "2026-07-01T00:00:00Z" }], statusUpdateBy: "Koy", statusUpdateAt: "2026-07-01T00:00:00Z",
  jobNotes: [{ createdBy: "Koy Wilkinson", createdAt: "2026-05-01T00:00:00Z", lines: [{ promoted: { promotedBy: "Koy", promotedAt: "2026-05-02T00:00:00Z" } }, { text: "x" }] }],
  roughQuestions: { main: [{ addedBy: "Austin Schut", addedAt: "2026-03-01T00:00:00Z", answeredBy: "Keegan Wilkinson", answeredAt: "2026-03-02T00:00:00Z" },
    { addedBy: "Austin Schut", addedAt: "2026-03-01T00:00:00Z", answeredBy: "Some Designer", answeredVia: "link", answeredAt: "2026-03-03T00:00:00Z" }] },
  finishPunch: { main: { general: [
    { assignedTo: "Austin Schut", addedAt: "2026-08-01", done: true, checkedBy: "Austin Schut", checkedAt: "8/5/2026" },
    { assignedTo: "Austin Schut", addedAt: "2026-08-01" },
    { assignedTo: "Austin Schut" },
    { voidedBy: "Keegan Wilkinson", voidedAt: "8/9/2026" },
  ] } },
  changeOrders: [{ createdAt: "2026-04-01", submittedBy: "Keegan Wilkinson", submittedAt: "2026-04-02T00:00:00Z", quoteAddedBy: "Koy", quoteAddedAt: "4/3/2026", punchDoneBy: "Austin Schut", punchDoneAt: "2026-04-10T00:00:00Z" }],
  returnTrips: [{ requestedBy: "Keegan Wilkinson", createdAt: "2026-10-01T00:00:00Z", status: "scheduled" }],
  roughInspectionAttempts: [{ result: "pass", date: "5/5/2026", by: "Koy Wilkinson" }],
  roughMaterials: [{ createdBy: "Keegan Wilkinson", createdAt: "2026-02-01T00:00:00Z", orderedBy: "Koy", orderedAt: "2/2/2026", poSentBy: "Koy", poSentAt: "2/2/2026", pickedUpBy: "Austin Schut", pickedUpAt: "2/4/2026", deliveredToShopBy: "Koy", deliveredToShopAt: "2/3/2026" }],
  tempPedReturnedBy: "Austin Schut", tempPedReturnedAt: "6/6/2026",
  homeRuns: { main: [{ status: "Pulled", statusBy: "Austin Schut", statusAt: "3/3/2026" }, { status: "Not pulled", statusBy: "Austin Schut", statusAt: "3/3/2026" }], extraFloors: [{ key: "x" }], x: [{ status: "Pulled", statusBy: "Austin Schut", statusAt: "3/4/2026" }] },
  panelizedLighting: { loads: [{ pulledBy: "Austin Schut", pulledAt: "3/5/2026" }], cp4Loads: { main: [{ pulledBy: "Austin Schut", pulledAt: "3/6/2026" }] },
    lutronRooms: [{ items: [{ addedBy: "Keegan Wilkinson", addedAt: "2026-03-07T00:00:00Z" }] }] },
  tapeLights: [{ driverOrderedBy: "Koy", driverOrderedAt: "3/8/2026", driverInstalledBy: "Austin Schut", driverInstalledAt: "3/9/2026" }],
};
const doc2 = YR.build({ year: 2026, today: "2026-12-02", users, schedules, jobs: [job2], simJobs: {},
  needs: [{ createdBy: "Koy Wilkinson", createdAt: "2026-04-01T00:00:00Z", assignedBy: "Koy Wilkinson", assignedTo: "Keegan Wilkinson", assignedAt: "2026-04-01T00:00:00Z", doneBy: "Keegan Wilkinson", doneAt: "2026-04-03T00:00:00Z" },
    { createdBy: "Keegan Wilkinson", createdAt: "2026-04-01T00:00:00Z", assignedBy: "Keegan Wilkinson", assignedTo: "Keegan Wilkinson" }],
  meetingItems: [{ by: "Austin Schut", at: "2026-11-04T00:00:00Z", doneBy: "Koy", doneAt: "2026-11-05T00:00:00Z" }],
  walks: [{ walkedBy: "Koy Wilkinson", walkDate: "2026-05-05" }], suggestions: [{ submittedBy: "Austin Schut", submittedAt: "2026-07-07T00:00:00Z" }],
  broadcasts: [{ by: "Koy Wilkinson", at: "2026-08-08T00:00:00Z" }],
  qThreads: [{ questionThreads: { rough_main_q1: [{ by: "Keegan Wilkinson", at: "2026-03-02T01:00:00Z" }] } }] });
const K2 = doc2.people.k.act, A2 = doc2.people.a.act, Y2 = doc2.people.koy.act;
eq(K2.updates, 2, "Keegan's daily updates, first name too, last year skipped");
eq(A2.updates, 1, "Austin's finish update");
eq([A2.punchAssigned, A2.punchAssignedDone], [2, 1], "punch assigned to Austin: undated item skipped");
eq(K2.punchVoided, 1, "voided punch");
eq([K2.coSubmitted, Y2.coQuotes, A2.coPunchDone], [1, 1, 1], "change order steps");
eq([K2.tripsRequested, Y2.inspLogged], [1, 1], "trip requested, inspection logged");
eq([A2.qAsked, K2.qAnswered, K2.qReplies], [2, 1, 1], "questions: the designer's link answer isn't counted");
eq([Y2.notes, Y2.notesPromoted, Y2.statusUpdates], [1, 1, 1], "notes and status updates");
eq([K2.matCards, Y2.matOrdered, Y2.poSent, A2.matPickedUp, Y2.matDelivered], [1, 1, 1, 1, 1], "material steps");
eq([A2.tempPeds, A2.homeRuns, A2.loadsPulled, K2.lutron, Y2.tapeOrdered, A2.tapeInstalled], [1, 2, 2, 1, 1, 1], "temp ped, home runs, loads, lighting");
eq([Y2.tasksMade, Y2.tasksGiven, K2.tasksDone, K2.tasksMade, K2.tasksGiven], [1, 1, 1, 1, undefined], "tasks: handing one to yourself doesn't count as given");
eq([A2.meetingAdds, Y2.meetingDone, Y2.walks, A2.ideas, Y2.announcements], [1, 1, 1, 1, 1], "meetings, walks, ideas, announcements");
eq(doc2.team.act.updates, 3, "team total of updates");
eq(doc2.people.a.acts, Object.values(A2).reduce((x, y) => x + y, 0), "one total of everything");
eq(YR.ranksOf(doc2, "a").homeRuns, 1, "ranked on new counts");
ok(YR.leaders(doc2).updates[0].name === "Keegan Wilkinson", "leaders on new counts");

console.log(`year-review-test: ${n} checks passed`);
