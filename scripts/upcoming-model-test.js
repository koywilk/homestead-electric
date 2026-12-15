// upcoming-model-test.js — src/upcomingModel.js and functions/upcomingPull.js (SW v722, the dashboard's
// Upcoming view, Koy 2026-12-03). Fixtures are shaped like the real Simpro reads of 2026-12-03.
"use strict";
const M = require("../src/upcomingModel.js");
const U = require("../functions/upcomingPull.js");
let fails = 0;
const ok = (c, m) => { if (!c) { fails++; console.error("FAIL " + m); } else console.log("ok   " + m); };
const now = new Date(2026, 11, 3, 20, 0);

// ── upcomingPull pure half ──
ok(U.quoteKind({ ID: 428, Name: "Quote: Won - Verbal" }) === "verbal", "428 = verbal win");
ok(U.quoteKind({ ID: 74, Name: "Quote - Convert to Job" }) === "signed", "74 = signed");
ok(U.quoteKind({ ID: 72, Name: "Quote - Archive Quote" }) === "archived", "72 = archived");
ok(U.quoteKind({ ID: 77, Name: "Quote: Follow Up" }) === "out", "77 = quote out");
ok(U.quoteKind({ ID: 999, Name: "Quote: Won - Verbal" }) === "verbal", "name fallback when the id moves");
ok(U.rowNo("#1331 - Becker Residence") === "1331" && U.rowNo("Fratto Farms") === "", "row number");
// 1331: quote 1331 is Lot 103 River Ridge, job 1331 is Becker → the job wins.
ok(U.pickRecord("becker residence", { name: "Lot 103 River Ridge - Riverton" }, { name: "Becker Residence" }) === "job", "number that is a job, not the quote of the same number");
ok(U.pickRecord("farnsworth residence", { name: "Farnsworth Residence - MIdway" }, null) === "quote", "quote only");
const sj = U.shapeJob({ ID: 1438, Name: "Miller Residence - Alpine", Total: { ExTax: 200500.09 }, Totals: { ResourcesCost: { LaborHours: { Actual: 1077.09, Estimate: 1529.43, Revised: 0 } } }, Technician: { Name: "Keegan Wilkinson" } });
ok(U.hoursLeft(sj) === 452.3 && sj.total === 200500.09 && sj.tech === "Keegan Wilkinson", "job hours left 1529.4 - 1077.1 = 452.3");
const kw = U.shapeJob({ ID: 1107, Name: "Kweller", Totals: { ResourcesCost: { LaborHours: { Actual: 1282.23, Estimate: 888.18, Revised: 888.18 } } } });
ok(U.hoursLeft(kw) < 0, "over bid goes negative");
const b = U.shapeSchedules([{ Staff: { Name: "Keegan Wilkinson" }, Date: "2026-12-04", Reference: "1483-19382", Type: "job" }, { Staff: { Name: "Colby Fogh" }, Date: "2026-12-10", Reference: "7", Type: "activity" }]);
ok(b["Keegan Wilkinson"][0].job === "1483" && b["Colby Fogh"][0].act === "activity", "schedules: job vs activity");

(async () => {
  // runUpcomingPull with a fake Simpro
  const DB = {
    "/quotes/?Status.ID=428": [{ ID: 3205, Name: "Farnsworth Residence - MIdway", Status: { ID: 428, Name: "Quote: Won - Verbal" }, Total: { ExTax: 120664.09 }, Totals: { ResourcesCost: { LaborHours: { Estimate: 922.83 } } }, IsClosed: false, Customer: { CompanyName: "Chatwin Homes" } },
      { ID: 3076, Name: "Fredrick Residence - Holladay", Status: { ID: 428, Name: "Quote: Won - Verbal" }, Total: { ExTax: 130662.92 }, Totals: { ResourcesCost: { LaborHours: { Estimate: 940.39 } } } }],
    "/quotes/2691": { ID: 2691, Name: "Peterson Residence - Midway", Status: { ID: 72, Name: "Quote - Archive Quote" }, IsClosed: true, Total: { ExTax: 293389.45 }, Totals: { ResourcesCost: { LaborHours: { Estimate: 1846.59 } } } },
    "/quotes/2978": { ID: 2978, Name: "Perkes Residence - Springville", Status: { ID: 72, Name: "Quote - Archive Quote" }, IsClosed: false, Total: { ExTax: 77282.9 }, Totals: { ResourcesCost: { LaborHours: { Estimate: 596.6 } } } },
    "/quotes/1331": { ID: 1331, Name: "Lot 103 River Ridge - Riverton", Status: { ID: 74, Name: "Quote - Convert to Job" } },
    "/quotes/9001": { ID: 9001, Name: "Lost House", Status: { ID: 72, Name: "Quote - Archive Quote" }, IsClosed: true, ArchiveReason: { ID: 1, ArchiveReason: "Lost to Competitor" } },
    "/jobs/1331": { ID: 1331, Name: "Becker Residence", Status: { Name: "Job - Plan Prep" }, Total: { ExTax: 107939.47 }, Totals: { ResourcesCost: { LaborHours: { Estimate: 744.66, Actual: 26.03 } } } },
    "/jobs/1456": { ID: 1456, Name: "Peterson Residence - Midway", Status: { Name: "Job - Plan Prep" }, Total: { ExTax: 293389.45 }, Totals: { ResourcesCost: { LaborHours: { Estimate: 1846.59, Actual: 0 } } } },
    "/jobs/1438": { ID: 1438, Name: "Miller Residence - Alpine", Total: { ExTax: 200500.09 }, Totals: { ResourcesCost: { LaborHours: { Actual: 1077.09, Estimate: 1529.43 } } } },
    "/jobs/?Name=%25peterson%25": [{ ID: 1456, Name: "Peterson Residence - Midway", ConvertedFromQuote: { ID: 2691 } }, { ID: 540, Name: "Peterson Residence - Fountain Pump Power", ConvertedFromQuote: { ID: 1092 } }],
    "/jobs/?Name=%25perkes%25": [],
    "/jobs/?Name=%25lost%25": [],
    "/schedules/": [{ Staff: { Name: "Keegan Wilkinson" }, Date: "2026-12-04", Reference: "1483-19382", Type: "job" }],
  };
  const get = async (path) => { const k = Object.keys(DB).sort((a, b) => b.length - a.length).find(k => path.startsWith(k)); return k ? DB[k] : null; };
  const items = [{ id: "a", name: "#1331 - Becker Residence", foreman: "Keegan Wilkinson", projectedStart: "12/1/2026" }, { id: "b", name: "#2691 - Peterson Residence - Midway" },
    { id: "c", name: "#2978 - Perkes Residence - Springville", foreman: "Keegan Wilkinson" }, { id: "d", name: "#3205 - Farnsworth Residence" }, { id: "e", name: "#9001 - Lost House" }, { id: "f", name: "Fratto Farms" }];
  const pull = await U.runUpcomingPull({ get, upcomingItems: items, appJobs: [{ simproNo: "1438", roughStatus: "complete", finishStatus: "waiting_date" }], now });
  ok(pull.board.a && pull.board.a.kind === "job", "1331 read as the Becker job");
  ok(pull.quotes["2691"].converted && pull.quotes["2691"].converted.id === "1456", "2691 converted to job 1456 (ConvertedFromQuote)");
  ok(pull.jobs["1456"] && pull.jobs["1456"].hrsEst === 1846.6, "converted job's hours pulled");
  ok(pull.quotes["2978"].reopened && pull.quotes["2978"].kind === "out", "2978 Perkes: archived name but open again = quote out, not lost");
  ok(pull.quotes["9001"].lost === true, "archived, closed, no job = lost");
  ok(pull.jobs["1438"] && pull.booked["Keegan Wilkinson"].length === 1, "app job hours + Simpro bookings");
  ok(!pull.board.f, "a row with no number matches nothing");

  // ── upcomingModel ──
  const jobs = [
    { id: "j1438", simproNo: "1438", name: "Miller Residence - Alpine", gc: "Robison Build Co", foreman: "Keegan Wilkinson", roughStatus: "complete", finishStatus: "waiting_date", finishProjectedStart: "12/15/2026" },
    { id: "jrough", simproNo: "1500", name: "Rough Next", roughStatus: "waiting_date", foreman: "Daegan Smith" },
    { id: "jgo", simproNo: "1501", name: "Rough Going", roughStatus: "inprogress" },
    { id: "jdone", simproNo: "1502", name: "Finish Going", roughStatus: "complete", finishStatus: "inprogress" },
    { id: "jped", simproNo: "1503", name: "Temp ped", tempPed: true },
  ];
  const v = M.buildUpcoming({ upcoming: items, jobs, pull, now });
  const by = (n) => v.rows.find(r => r.no === n);
  ok(by("1438") && by("1438").phase === "finish" && by("1438").hrsLeft === 452.3, "finish coming, hours left from Simpro");
  ok(by("1500") && by("1500").phase === "rough", "rough not started is upcoming");
  ok(!by("1501") && !by("1502") && !by("1503"), "rough or finish under way leaves Upcoming; temp peds never in");
  ok(by("1456") && by("1456").kind === "signed" && by("1456").fromQuote === "2691", "converted quote shows as its job, signed, from quote 2691");
  ok(v.toLink.some(d => d.quoteNo === "2691" && d.out === "converted" && d.jobNo === "1456") && v.toLink.some(d => d.quoteNo === "9001" && d.out === "lost" && d.reason === "Lost to Competitor"), "v727: converted and lost quotes wait for one tap (link to the job / move to closed)");
  ok(!by("9001"), "a lost quote leaves the main list");
  ok(by("3205").kind === "verbal" && by("2978").kind === "out", "verbal win / quote out");
  ok(by("1331").kind === "signed" && by("1331").passed, "Becker: signed, start 12/1 passed");
  ok(by("3205").isQuote && by("2978").isQuote && !by("1331").isQuote && !by("1438").isQuote, "quote rows flagged isQuote; signed rows and app jobs are not");
  // v723 (Koy 12/4: quotes "dont seem to have the correct status such as won verbally"): no Simpro read yet → unread, never "Quote out".
  const v0 = M.buildUpcoming({ upcoming: items, jobs, pull: null, now });
  ok(v0.rows.filter(r => r.src === "board").every(r => r.kind === "unread" && r.isQuote), "before the first pull every board row is unread, not quote out");
  const vNo = M.buildUpcoming({ upcoming: [{ id: "zz", name: "Fratto Farms" }], jobs: [], pull: { ...pull, board: { ...pull.board } }, now });
  ok(vNo.rows.find(r => r.src === "board").kind === "nomatch", "after a pull, a row Simpro doesn't have (no number) says not found");
  ok(by("1331").booked.startsWith("Keegan elsewhere 1 day"), "booked elsewhere from Simpro: " + by("1331").booked);
  // v723 (Koy 12/4: "These say not in simpro when they all are booked in Simpro"): this job's own bookings, any person.
  const bk = { "Daegan Smith": [{ d: "2026-12-04", job: "1327" }], "Joel Fey": [{ d: "2026-12-04", job: "1327" }], "Braden Davis": [{ d: "2026-12-04", job: "1327" }],
    "Trever Worley": [{ d: "2026-12-04", job: "1327" }, { d: "2026-12-07", job: "1327" }], "Keegan Wilkinson": [{ d: "2026-12-04", job: "1483" }, { d: "2026-12-04", job: "1399" }] };
  const t1327 = M.bookedText(bk, "Daegan Smith", "1327");
  ok(t1327.startsWith("Booked in Simpro Fri 12/4 +1 day · ") && /Daegan/.test(t1327) && /\+1$/.test(t1327) && !/elsewhere/.test(t1327), "1327: its own bookings, everyone on it: " + t1327);
  const t1399 = M.bookedText(bk, "Keegan Wilkinson", "1399");
  ok(t1399.startsWith("Booked in Simpro Fri 12/4 · Keegan") && /Keegan elsewhere 1 day/.test(t1399), "1399: own booking + elsewhere: " + t1399);
  ok(M.bookedText({}, "Keegan Wilkinson", "1399", false) === "Simpro not read yet", "before the first pull: not read yet, never Nothing booked");
  ok(M.bookedText({}, "Keegan Wilkinson", "1399", true) === "Nothing booked in Simpro next 2 weeks", "read and empty: nothing booked");
  ok(M.buildUpcoming({ upcoming: [], jobs: [], allJobs: [{ id: "x", simproNo: "1327", name: "Casten", foreman: "Daegan Smith", roughStatus: "complete", finishStatus: "complete", returnTrips: [{ id: "a", scope: "s", rtStatus: "scheduled", scheduledDate: "12/4/2026" }] }], pull: null, now }).rows[0].booked === "Simpro not read yet", "no pull doc: rows say not read yet");
  ok(v.verbalOff.length === 1 && v.verbalOff[0].id === "3076", "verbal win not on the board listed");
  // v727: every Won - Verbal quote is a row on the list (Simpro's own), its last update the quote's last change.
  { const sq = v.rows.find(r => r.src === "simpro"); ok(sq && sq.no === "3076" && sq.kind === "verbal" && sq.isQuote && !sq.u && !sq.j, "v727: verbal win not on the board is a row"); }
  ok(M.FILTERS.some(f => f[0] === "stale") && M.FILTERS.some(f => f[0] === "hold"), "v727: No update 4+ wks and On hold chips");
  ok(v.rows[0].no === "1331", "closest start first (Becker 12/1, passed, on top)");
  ok(v.rows.findIndex(r => r.no === "1331") < v.rows.findIndex(r => r.no === "1438"), "12/1 before 12/15");
  ok(v.rows.findIndex(r => r.no === "1438") < v.rows.findIndex(r => r.no === "1500"), "dated before no date");
  { const nd = v.rows.filter(r => !r.start); ok(nd.every((r, i) => i === 0 || (nd[i - 1].hrsLeft == null ? -1e9 : nd[i - 1].hrsLeft) >= (r.hrsLeft == null ? -1e9 : r.hrsLeft)), "no date: biggest hours first"); }
  const app2 = M.buildUpcoming({ upcoming: items, jobs: jobs.concat([{ id: "jb", simproNo: "1331", name: "Becker Residence", roughStatus: "waiting_date" }]), pull, now });
  ok(app2.rows.filter(r => r.no === "1331").length === 1 && app2.rows.find(r => r.no === "1331").src === "job", "a board row already in the app shows once, as the job");

  // return trips + quick jobs (Koy 2026-12-04)
  const rtJobs = [
    { id: "jdoneA", simproNo: "1200", name: "Done Job", roughStatus: "complete", finishStatus: "complete", foreman: "Keegan Wilkinson",
      returnTrips: [{ id: "r1", scope: "<p>Swap two cans</p>", rtStatus: "needs" }, { id: "r2", scope: "Past trip", scheduledDate: "11/20/2026", rtStatus: "scheduled" },
        { id: "r3", scope: "Done trip", rtStatus: "complete" }, { id: "r4", scope: "Signed", signedOff: true }, { id: "r5", scope: "By date", rtStatusDate: "12/10/2026", assignedTo: "Daegan Smith" }] },
    { id: "jq1", simproNo: "1700", name: "Quick Panel Swap", quickJob: true, quickJobStatus: "scheduled", quickJobDate: "12/8/2026", foreman: "Daegan Smith" },
    { id: "jq2", simproNo: "1701", name: "Quick Done", quickJob: true, quickJobStatus: "complete" },
    { id: "jped2", name: "Ped", quickJob: true, tempPed: true, quickJobStatus: "new" },
  ];
  const vr = M.buildUpcoming({ upcoming: [], jobs: [], allJobs: rtJobs, pull: null, now });
  const rts = vr.rows.filter(r => r.kind === "rt");
  ok(rts.length === 3 && rts.some(r => r.scope === "Swap two cans" && !r.start) && rts.some(r => r.scope === "Past trip" && r.passed), "open return trips: undated, passed and schedule-by; done and signed off left out");
  ok(rts.find(r => r.scope === "By date").byOnly && rts.find(r => r.scope === "By date").foreman === "Daegan Smith", "schedule-by date + assigned person");
  const qj = vr.rows.filter(r => r.kind === "quick");
  ok(qj.length === 1 && qj[0].no === "1700" && qj[0].confirmed, "quick job not started is in; complete and temp peds out");
  ok(vr.rows[0].scope === "Past trip", "sorted by date with the rest (passed trip first)");
  ok(M.FILTERS.find(f => f[0] === "rt")[2](rts[0]) && M.FILTERS.find(f => f[0] === "quick")[2](qj[0]), "return trip and quick job chips");

  // dates: estimated until confirmed
  const sp = M.startPatch({ roughStatus: "waiting_date" }, "rough", { date: "2026-12-15", confirmed: false });
  ok(sp.roughProjectedStart === "12/15/2026" && sp.roughStartConfirmed === false && !sp.roughStatus, "a date saved under Awaiting Start Date stays estimated");
  const sp2 = M.startPatch({ roughStatus: "waiting_date" }, "rough", { date: "2026-12-15", confirmed: true });
  ok(sp2.roughStartConfirmed === true && sp2.roughStatus === "date_confirmed", "ticking Confirmed confirms it (Start Date Set)");
  const sp3 = M.startPatch({ finishStatus: "date_confirmed", finishStartConfirmed: true }, "finish", { date: "2026-12-20", confirmed: false });
  ok(sp3.finishStatus === "waiting_date" && sp3.finishStartConfirmed === false, "unticking goes back to estimated");
  ok(M.startOf({ roughStatus: "scheduled", roughProjectedStart: "12/9/2026" }, "rough").confirmed, "Scheduled counts as confirmed");
  ok(!M.startOf({ roughStatus: "waiting_date", roughProjectedStart: "12/9/2026" }, "rough").confirmed, "Awaiting Start Date is estimated");
  const st = M.statusPatch({ roughStartConfirmed: true, roughStatusDate: "2026-12-09" }, "rough", "waiting");
  ok(st.roughStatus === "waiting" && st.roughOnHold === true && st.roughStartConfirmed === true && st.roughStatusDate === "", "status change matches the job card (On Hold keeps confirmed, clears status date)");
  ok(M.statusPatch({}, "finish", "scheduled").finishDepositDismissed === false, "Scheduled clears the deposit dismiss like the card");
  ok(M.rowStartPatch({ date: "2026-12-15", confirmed: false }).startConfirmed === false, "board row date stays estimated");

  // GC request: one flow
  ok(M.requestPatch({}, { what: "", wantsOn: "2026-12-15", ready: "ready" }).error, "needs what they want");
  ok(M.requestPatch({}, { what: "Finish", wantsOn: "", ready: "ready" }).error, "needs the date");
  ok(M.requestPatch({}, { what: "Finish", wantsOn: "2026-12-15" }).error, "needs ready / not ready");
  ok(M.requestPatch({}, { what: "Finish", wantsOn: "2026-12-15", ready: "not_ready" }).error, "not ready needs the push-back");
  const rq = M.requestPatch({ gcLog: [] }, { what: "Finish, main floor", wantsOn: "2026-12-15", ready: "not_ready", pushback: "Paint not done", by: "Koy", src: "dashboard", now });
  ok(rq.gcRequest.wantsOn === "2026-12-15" && rq.gcRequest.ready === "not_ready" && rq.gcLog.length === 1 && rq.gcLog[0].kind === "request" && typeof rq.gcLog[0].at === "string" && rq.gcLog[0].at.length > 10, "request saved with its date and one dated log entry");
  const rr = M.readyPatch({ ...rq }, { ready: "ready", by: "Koy", src: "app", now });
  ok(rr.gcRequest.ready === "ready" && rr.gcRequest.pushback === "" && rr.gcLog.length === 2 && rr.gcLog[1].src === "app", "flip to ready, logged from the app");
  const np = M.notePatch({ gcLog: rr.gcLog }, { text: "Called the super", kind: "contact", by: "Koy", now });
  ok(np.gcLog.length === 3 && M.lastTouched({ gcLog: np.gcLog }).what === "Talked to GC", "notes log + last touched");
  let big = { gcLog: [] }; for (let i = 0; i < 90; i++) big = { gcLog: M.notePatch(big, { text: "n" + i, now }).gcLog };
  ok(big.gcLog.length === M.LOG_CAP && big.gcLog[big.gcLog.length - 1].text === "n89", "log capped, newest kept");

  // board, filters, sizes
  const cu = M.crewUpcoming(v.rows, ["Keegan Wilkinson", "Gage Lund"]);
  ok(cu.signed.some(r => r.no === "1331") && cu.pending.some(r => r.no === "2978"), "crew board: Becker upcoming signed, Perkes pending sign");
  ok(M.sizeBand(601000) === "XL" && M.sizeBand(120000) === "L" && M.sizeBand(60000) === "M" && M.sizeBand(30000) === "S", "size bands");
  ok(M.sameName("Keegan Wilkinson", "keegan w.") && !M.sameName("Keegan Wilkinson", "Keegan Jones") && !M.sameName("Keegan", "Keegan Wilkinson"), "name match");
  ok(M.hoursByForeman(v.rows)[0].hrs > 0, "hours by foreman");
  // v727: on hold reads started, never past due; no update in 4 weeks is flagged
  {
    const hj = [{ id: "h1", simproNo: "1260", name: "Colton Residence", roughStatus: "complete", finishStatus: "waiting", finishOnHold: true, finishProjectedStart: "11/16/2026", finishStartConfirmed: true,
      finishUpdates: [{ createdAt: "2026-12-03T00:17:44.503Z", text: "x" }] }];
    const hv = M.buildUpcoming({ upcoming: [{ id: "s1", name: "#1984 - Young Residence", lastFollowUp: "9/17/2026" }, { id: "s2", name: "#3205 - Farnsworth", lastFollowUp: "11/30/2026" }], jobs: hj, pull, now });
    const col = hv.rows.find(r => r.no === "1260");
    ok(col && col.onHold && !col.passed, "v727: on hold finish is not past due");
    ok(col && col.stale && col.last.what === "Daily update", "v727 r4: a daily update shows as last touched but does not clear the GC flag");
    const chk = M.gcCheckPatch(hj[0], { kind: "check", by: "Koy", src: "dashboard", now });
    const sn = M.gcCheckPatch(hj[0], { kind: "snooze", text: "framing", by: "Koy", src: "dashboard", now });
    ok(chk.gcLog.slice(-1)[0].kind === "check" && chk.gcLog.slice(-1)[0].text === "Checked with GC", "v727 r4: Checked with GC logs a dated entry");
    ok(sn.gcLog.slice(-1)[0].text === "Not needed right now: framing", "v727 r4: Not needed right now logs with its note");
    ok(M.gcCheckPatch(hj[0], { kind: "note" }).error, "v727 r4: only the two flag actions");
    const hv2 = M.buildUpcoming({ upcoming: [], jobs: [{ ...hj[0], gcLog: chk.gcLog }], pull, now });
    ok(!hv2.rows.find(r => r.no === "1260").stale, "v727 r4: Checked with GC restarts the 4 weeks");
    const hv3 = M.buildUpcoming({ upcoming: [], jobs: [{ ...hj[0], gcLog: sn.gcLog }], pull, now });
    ok(!hv3.rows.find(r => r.no === "1260").stale && hv3.rows.find(r => r.no === "1260").gcLast.what === "Not needed right now", "v727 r4: Not needed right now restarts the 4 weeks");
    const old = [{ id: "o", at: "2026-10-01T12:00:00.000Z", kind: "contact", text: "x" }, { id: "n", at: "2026-12-02T12:00:00.000Z", kind: "note", text: "office note" }];
    ok(M.buildUpcoming({ upcoming: [], jobs: [{ ...hj[0], gcLog: old }], pull, now }).rows.find(r => r.no === "1260").stale, "v727 r4: an office note alone does not count as a GC check");
    ok(hv.rows.find(r => r.no === "1984").stale, "v727: no update since 9/17 is flagged");
    ok(!hv.rows.find(r => r.no === "3205").stale, "v727: updated 11/30 is not flagged");
  }
  {
    const rec = { gcLog: [{ id: "a1", at: "2026-12-01T12:00:00.000Z", kind: "contact", text: "Talked" }, { id: "a2", at: "2026-11-01T12:00:00.000Z", kind: "note", text: "old" }] };
    const p1 = M.archivePatch(rec, { id: "a1", archived: true, by: "Koy", now });
    ok(p1.gcLog.length === 2 && p1.gcLog[0].archived && p1.gcLog[0].archivedBy === "Koy" && !p1.gcLog[1].archived, "v727: archive keeps the entry, marked");
    ok(M.gcTouched({ gcLog: p1.gcLog }).date == null, "v727: an archived GC contact no longer resets the 4-week clock");
    const p2 = M.archivePatch({ gcLog: p1.gcLog }, { id: "a1", archived: false, now });
    ok(!("archived" in p2.gcLog[0]) && !("archivedAt" in p2.gcLog[0]) && p2.gcLog[0].text === "Talked", "v727: unarchive puts it back as it was");
    ok(M.archivePatch(rec, { id: "zz" }).error, "v727: unknown entry refused");
  }
  // v727 Build list item 3: quote → job link
  {
    const DB2 = {
      "/quotes/?Status.ID=428": [],
      "/quotes/3183": { ID: 3183, Name: "Still Branch - Sandlin Residence - Tuhaye", Status: { ID: 74, Name: "Quote - Convert to Job" }, IsClosed: true, JobNo: 1482 },
      "/quotes/5001": { ID: 5001, Name: "Revised House", Status: { ID: 72, Name: "Quote - Archive Quote" }, IsClosed: true, JobNo: null, ArchiveReason: { ID: 16, ArchiveReason: "Superseded by revision" } },
      "/quotes/5002": { ID: 5002, Name: "Stalled House", Status: { ID: 72, Name: "Quote - Archive Quote" }, IsClosed: true, JobNo: null, ArchiveReason: { ID: 17, ArchiveReason: "No award / project stalled" } },
      "/quotes/5003": { ID: 5003, Name: "Blank House", Status: { ID: 72, Name: "Quote - Archive Quote" }, IsClosed: true, JobNo: null, ArchiveReason: {} },
      "/jobs/1482": { ID: 1482, Name: "Sandlin Residence - Tuhaye", Status: { Name: "Job - Plan Prep" }, Total: { ExTax: 1 }, Totals: { ResourcesCost: { LaborHours: { Estimate: 400, Actual: 0 } } } },
      "/jobs/?Name=": [], "/schedules/": [],
    };
    const get2 = async (path) => { const k = Object.keys(DB2).sort((a, b) => b.length - a.length).find(k => path.startsWith(k)); return k ? DB2[k] : null; };
    const it2 = [{ id: "s", name: "#3183 - Sandlin Residence", foreman: "Keegan Wilkinson", projectedStart: "1/5/2027", startConfirmed: true, notes: "Framing done", customer: "Still Branch",
      gcLog: [{ id: "g1", at: "2026-11-01T12:00:00.000Z", kind: "contact", text: "Talked" }] },
      { id: "r", name: "#5001 - Revised House" }, { id: "t", name: "#5002 - Stalled House" }, { id: "k", name: "#5003 - Blank House" }];
    const p2 = await U.runUpcomingPull({ get: get2, upcomingItems: it2, appJobs: [], now });
    ok(p2.quotes["3183"].converted && p2.quotes["3183"].converted.id === "1482" && p2.quotes["3183"].converted.name === "Sandlin Residence - Tuhaye", "v727: JobNo links quote 3183 to job 1482, no name search needed");
    ok(p2.quotes["5002"].lost && !p2.quotes["5001"].lost && !p2.quotes["5003"].lost, "v727: only a real loss reason is lost (stalled yes; superseded and blank no)");
    const v2 = M.buildUpcoming({ upcoming: it2, jobs: [], pull: p2, now });
    const tl = (q) => v2.toLink.find(x => x.quoteNo === q);
    ok(tl("3183") && tl("3183").out === "converted" && !tl("3183").appJob && v2.rows.find(r => r.key === "us").convert.jobNo === "1482", "v727: converted, no app job yet: row stays (as the job) with Link to job #1482");
    ok(tl("5002") && tl("5002").out === "lost" && !v2.rows.find(r => r.key === "ut"), "v727: lost leaves the list, waits for Move to closed");
    ok(v2.rows.find(r => r.key === "ur").simproStatus === "Archived in Simpro: Superseded by revision" && v2.rows.find(r => r.key === "uk").archNote === "Archived in Simpro: no reason given", "v727: archived for another reason stays on the list, tagged");
    // the inbox made job 1482 already: no duplicate row, the tap merges
    const app = { id: "J", simproNo: "1482", name: "Sandlin Residence - Tuhaye", foreman: "Unassigned", roughStatus: "", finishStatus: "", gcLog: [] };
    const v3 = M.buildUpcoming({ upcoming: it2, jobs: [app], pull: p2, now });
    ok(!v3.rows.some(r => r.key === "us") && v3.rows.filter(r => r.no === "1482").length === 1 && v3.toLink.find(x => x.quoteNo === "3183").appJob === app, "v727: inbox-made job 1482 shows once; the quote row hides and waits to merge");
    ok(M.linkedJobNos({ upcoming: it2, pull: p2 }).has("1482") && M.linkedJobNos({ upcoming: [], closed: [{ jobNo: "1456" }] }).has("1456"), "v727: the inbox hides jobs that came from an Upcoming quote");
    const m = M.linkPlan({ u: it2[0], jobNo: "1482", quoteNo: "3183", appJob: app, now, by: "Koy" });
    ok(m.patch.foreman === "Keegan Wilkinson" && m.patch.roughProjectedStart === "1/5/2027" && m.patch.roughStartConfirmed === true && m.patch.gc === "Still Branch" && m.patch.simproQuoteNo === "3183", "v727: merge fills foreman, start, GC and quote number");
    ok(m.patch.gcLog.some(e => e.text === "From Upcoming: Framing done") && m.patch.gcLog.some(e => e.id === "g1"), "v727: merge carries the notes and the GC log");
    const m2 = M.linkPlan({ u: it2[0], jobNo: "1482", quoteNo: "3183", appJob: { ...app, foreman: "Daegan Smith", gc: "Other GC" }, now });
    ok(!("foreman" in m2.patch) && !("gc" in m2.patch), "v727: merge never overwrites what the job already has");
    const c = M.linkPlan({ u: it2[0], jobNo: "1482", jobName: "Sandlin Residence - Tuhaye", quoteNo: "3183", now });
    ok(c.create.simproNo === "1482" && c.create.name === "Sandlin Residence - Tuhaye" && c.create.foreman === "Keegan Wilkinson" && c.create.roughStartConfirmed, "v727: a new job gets the Simpro job number, its name and the row's details");
    const ce = M.closedEntry({ u: it2[0], out: "converted", quoteNo: "3183", jobNo: "1482", jobName: "Sandlin Residence - Tuhaye", now, by: "Koy" });
    const v4 = M.buildUpcoming({ upcoming: [], jobs: [], pull: null, closed: [ce], now });
    ok(v4.done.length === 1 && v4.done[0].job.id === "1482" && v4.done[0].quoteNo === "3183", "v727: the closed list keeps it to look back at");
  }
  {
    // v732: the job card's status update follows the newest GC note, contact or request; any note can be set by hand.
    const now = new Date(2026, 11, 6, 19, 30), job = { id: "j1", statusUpdate: "Needs a lift", statusUpdateHistory: [{ text: "Needs a lift", by: "Koy", at: "2026-12-01T10:00:00.000Z" }] };
    const c = M.withGcStatus(job, M.notePatch(job, { kind: "contact", text: "Drywall done Friday", by: "Koy", src: "app", now }), { by: "Koy", now });
    ok(c.statusUpdate === "12/6 · Talked to GC: Drywall done Friday" && c.statusUpdateBy === "Koy" && c.statusUpdateAt === now.toISOString(), "v732: Talked to GC becomes the status update, dated");
    ok(c.statusUpdateHistory.length === 2 && c.statusUpdateHistory[1].text === c.statusUpdate, "v732: the old status stays in the history");
    const n = M.withGcStatus(job, M.notePatch(job, { kind: "note", text: "Cabinets in Monday", by: "Josh", src: "dashboard", now }), { by: "Josh", now });
    ok(n.statusUpdate === "12/6 · Cabinets in Monday", "v732: a note becomes the status update");
    const q = M.withGcStatus(job, M.requestPatch(job, { what: "Trim main floor", wantsOn: "2026-12-10", ready: "ready", by: "Koy", src: "app", now }), { by: "Koy", now });
    ok(/^12\/6 · GC request: Trim main floor, wants us 12\/10 · Ready$/.test(q.statusUpdate), "v732: a GC request becomes the status update");
    const k = M.withGcStatus(job, M.gcCheckPatch(job, { kind: "check", by: "Koy", src: "dashboard", now }), { by: "Koy", now });
    ok(!("statusUpdate" in k), "v732: Checked with GC and Not needed right now leave the status alone");
    const ch = M.withGcStatus(job, M.changeEntry(job, { text: "Rough start 12/9", by: "Koy", src: "app", now }), { by: "Koy", now });
    ok(!("statusUpdate" in ch), "v732: a change entry leaves the status alone");
    ok(!Object.keys(c).some(k2 => /Status$|Stage$|ProjectedStart$|StartConfirmed$/.test(k2)), "v732: no stage, rough / finish status or start touched");
    const e = { id: "g1", at: "2026-12-02T23:30:00.000Z", kind: "note", text: "Paint Tuesday", by: "Josh" };
    const set = M.statusFromEntry(job, e, { by: "Koy", now });
    ok(set.statusUpdate.endsWith("Paint Tuesday") && set.statusUpdateBy === "Koy" && M.isStatusOf({ ...job, ...set }, e), "v732: Set as status puts an older note on the card, by who set it");
    ok(M.statusFromEntry(job, { id: "x", kind: "note", text: "  " }).error, "v732: an empty entry can't be the status");
    ok(c.statusUpdateAuto === c.statusUpdate && set.statusUpdateAuto === set.statusUpdate, "v732: an auto-filled or Set as status text is marked, so it sends no push");
    const idx = require("fs").readFileSync(require("path").join(__dirname, "../functions/index.js"), "utf8");
    ok(/const autoStatus = !!after\.statusUpdate && after\.statusUpdateAuto === after\.statusUpdate;\s*if \(\(before\.statusUpdate \|\| ""\) !== \(after\.statusUpdate \|\| ""\) && !autoStatus\)/.test(idx), "v732: onJobUpdate skips the Status Update push for a marked text, pushes typed ones (Koy: \"Typed only\")");
  }
  // ── v760 (Koy, Dec 8: "auto pull should be live"): #2609 Cox added to the board at 2:50 PM read "Not found" until 5:55 AM ──
  {
    const board = [{ id: "x1", name: "#2609", customer: "E-Builders" }, { id: "x2", name: "#3205 - Farnsworth Residence" }, { id: "x3", name: "Fratto Farms" }, { id: "x4", name: "#3105 - Moose", archived: true }];
    ok(JSON.stringify(U.boardNosAdded(board, ["3205"])) === '["2609"]', "v760: a board number the last pull didn't try starts a pull");
    ok(U.boardNosAdded(board, ["2609", "3205"]).length === 0, "v760: notes / foreman edits (no new number) start nothing");
    ok(U.boardNosAdded(board, null).join() === "2609,3205", "v760: no pull yet = every number is new");
    ok(U.triedNos({ boardNos: ["1", "2"] }).join() === "1,2" && U.triedNos({ board: { a: { no: "9" } } }).join() === "9" && U.triedNos(null).length === 0, "v760: tried numbers from boardNos, else the matched board");
    const DB2 = { "/quotes/2609": { ID: 2609, Name: "Cox Residence - Holladay", Status: { ID: 428, Name: "Quote: Won - Verbal" }, IsClosed: false, Total: { ExTax: 1000 }, Totals: { ResourcesCost: { LaborHours: { Estimate: 700 } } }, Customer: { CompanyName: "E Builders" } } };
    const get2 = async (p) => { const k = Object.keys(DB2).find(k => p.startsWith(k)); return k ? DB2[k] : (p.startsWith("/quotes/?") || p.startsWith("/schedules/") ? [] : null); };
    const p2 = await U.runUpcomingPull({ get: get2, upcomingItems: [board[0]], appJobs: [], now });
    ok(Array.isArray(p2.boardNos) && p2.boardNos.includes("2609") && p2.board.x1 && p2.board.x1.kind === "quote", "v760: the pull records the numbers it tried and reads #2609 as the Cox quote");
    const m2 = M.buildUpcoming({ upcoming: [board[0]], jobs: [], pull: p2, now });
    const cox = m2.rows.find(r => r.key === "ux1");
    ok(cox && cox.name === "Cox Residence - Holladay" && cox.kind === "verbal" && cox.isQuote && cox.hrsLeft === 700, "v760: a number-only row takes Simpro's name, shows as a Verbal win quote");
    const stale = { ...p2, board: {}, boardNos: ["3205"] };
    const m3 = M.buildUpcoming({ upcoming: [board[0]], jobs: [], pull: stale, now });
    ok(m3.rows.find(r => r.key === "ux1").kind === "unread", "v760: a number added after the last pull says Simpro not read yet, not Not found");
    const m4 = M.buildUpcoming({ upcoming: [board[2]], jobs: [], pull: stale, now });
    ok(m4.rows.find(r => r.key === "ux3").kind === "nomatch", "v760: a row with no number still says not found after a pull");
    const idx2 = require("fs").readFileSync(require("path").join(__dirname, "../functions/index.js"), "utf8");
    ok(/exports\.upcomingPullDaily = functions[\s\S]{0,120}\.pubsub\.schedule\("\*\/15 5-21 \* \* \*"\)/.test(idx2), "v760: the pull runs every 15 minutes, 5 AM to 9:45 PM");
    ok(/exports\.upcomingPullOnBoard = functions[\s\S]{0,160}\.firestore\.document\("settings\/upcoming_jobs"\)[\s\S]{0,200}\.onWrite/.test(idx2), "v760: a board save that adds a number pulls right away");
  }
  // v779: redline walk scheduled + its date, its own field (never a status or stage).
  {
    const at = new Date(2026, 11, 9, 22, 0);
    const job = { id: "jw", name: "Koplin Residence", simproNo: "1443", roughStatus: "waiting_date", gcLog: [] };
    ok(M.walkOf(job) === null, "v779: no walk set reads none");
    ok(M.walkPatch(job, { date: "", by: "Koy", src: "dashboard", now: at }).error, "v779: a walk needs a date");
    const p = M.walkPatch(job, { date: "2026-12-12", by: "Koy", src: "dashboard", now: at });
    ok(p.redlineWalk && p.redlineWalk.date === "2026-12-12" && p.redlineWalk.by === "Koy" && !("roughStatus" in p) && !Object.keys(p).some(k => /Status|Stage/.test(k)), "v779: the patch writes redlineWalk + the log only, no status or stage");
    ok(p.gcLog.length === 1 && p.gcLog[0].kind === "change" && p.gcLog[0].text === "Redline walk scheduled 12/12", "v779: the walk is logged, dated");
    const j2 = { ...job, ...p };
    ok(M.ymd(M.walkOf(j2).date) === "2026-12-12", "v779: walkOf reads it back");
    const c = M.walkClearPatch(j2, { by: "Koy", src: "app", now: at });
    ok(c.redlineWalk === null && c.gcLog.length === 2 && c.gcLog[1].text === "Redline walk taken off", "v779: taking it off clears the field and logs it");
    const m = M.buildUpcoming({ upcoming: [{ id: "bw", name: "#2701 - Smith Residence", redlineWalk: { date: "2026-12-15", by: "Koy" } }], jobs: [j2], now: at });
    const jr = m.rows.find(r => r.key === "jjw"), br = m.rows.find(r => r.key === "ubw");
    ok(jr && jr.walk && M.ymd(jr.walk.date) === "2026-12-12" && br && br.walk && M.ymd(br.walk.date) === "2026-12-15", "v779: job and board rows carry the walk");
    const f = M.FILTERS.find(x => x[0] === "walk");
    ok(f && f[2](jr) && !f[2]({ walk: null }), "v779: Redline walk filter chip");
    const lp = M.linkPlan({ u: { id: "bw", name: "#3300 - Smith", redlineWalk: { date: "2026-12-15", by: "Koy" } }, jobNo: "1500", now: at });
    ok(lp.create && lp.create.redlineWalk && lp.create.redlineWalk.date === "2026-12-15", "v779: linking a board row to a job carries the walk");
    const lp2 = M.linkPlan({ u: { id: "bw", name: "#3300 - Smith", redlineWalk: { date: "2026-12-15" } }, jobNo: "1500", appJob: { id: "x", redlineWalk: { date: "2026-12-20" } }, now: at });
    ok(!("redlineWalk" in lp2.patch), "v779: never overwrites a walk already on the job");
  }
  // v779: clear or flip "not ready" in one tap (Koy on 1260 Colton).
  {
    const at = new Date(2026, 11, 9, 23, 0);
    const job = { id: "jc", name: "Colton Residence", simproNo: "1260", finishStatus: "waiting", gcRequest: { askedAt: "2026-12-01T10:00:00Z", by: "Koy", what: "Finish", wantsOn: "2026-12-08", ready: "not_ready", pushback: "Paint not done" }, gcLog: [] };
    const r = M.readyPatch(job, { ready: "ready", by: "Koy", src: "dashboard", now: at });
    ok(r.gcRequest.ready === "ready" && r.gcRequest.pushback === "" && r.gcRequest.what === "Finish" && !Object.keys(r).some(k => /Status|Stage/.test(k)), "v779: Mark ready flips the request only, no status");
    ok(M.readyPatch({ ...job, gcRequest: { ...job.gcRequest, ready: "ready" } }, { ready: "not_ready", pushback: "", by: "Koy", src: "dashboard", now: at }).error, "v779: Mark not ready still asks what we push back on");
    const c = M.clearRequestPatch(job, { by: "Koy", src: "app", now: at });
    ok(c.gcRequest === null && c.gcLog.length === 1 && /GC request cleared \(was: Finish, not ready\)/.test(c.gcLog[0].text) && !Object.keys(c).some(k => /Status|Stage/.test(k)), "v779: Clear request takes it off, logged, no status");
    ok(M.clearRequestPatch({ gcLog: [] }, { by: "Koy", src: "app", now: at }).error, "v779: nothing to clear says so");
    const m = M.buildUpcoming({ upcoming: [], jobs: [{ ...job, ...c }], now: at });
    const row = m.rows.find(x => x.key === "jjc");
    ok(row && row.gcRequest === null && !M.FILTERS.find(x => x[0] === "notready")[2](row), "v779: a cleared row leaves the GC not ready chip");
  }
  { // v806: Probably not getting it
    const at = new Date(2026, 11, 15, 14, 0);
    const u = { id: "q1", name: "#2609 - Cox Residence - Holladay", customer: "Robison", projectedStart: "12/20/2026", gcLog: [] };
    const p = M.unlikelyPatch(u, { by: "Koy", src: "dashboard", now: at });
    ok(p.unlikely && p.unlikely.by === "Koy" && p.gcLog.length === 1 && /probably not getting it/i.test(p.gcLog[0].text) && !Object.keys(p).some(k => /Status|Stage/.test(k)), "v806: mark sets unlikely, logs it, no status");
    ok(M.unlikelyPatch({ ...u, ...p }, { by: "Koy", now: at }).error, "v806: marking twice says so");
    const m = M.buildUpcoming({ upcoming: [{ ...u, ...p }], jobs: [], pull: { quotes: { "2609": { id: "2609", kind: "verbal", name: "Cox Residence - Holladay" } }, board: { q1: { kind: "quote", no: "2609" } } }, now: at });
    ok(!m.rows.some(r => r.no === "2609") && m.unlikely.length === 1 && m.unlikely[0].key === "uq1" && m.unlikely[0].no === "2609", "v806: off the list (and its Simpro verbal row stays off), kept under unlikely");
    const back = M.unlikelyPatch({ ...u, ...p }, { on: false, by: "Koy", now: at });
    ok(back.unlikely === null && back.gcLog.length === 2, "v806: Back on clears it, logged");
    ok(M.buildUpcoming({ upcoming: [{ ...u, ...p, ...back }], jobs: [], now: at }).rows.some(r => r.key === "uq1"), "v806: back on the list");
  }
  if (fails) { console.error(`\n${fails} FAILED`); process.exit(1); }
  console.log("\nupcoming-model-test: all passed");
})().catch(e => { console.error(e); process.exit(1); });
