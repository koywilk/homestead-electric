// upcomingPull.js — the Simpro side of the dashboard's Upcoming view (SW v722, Koy 2026-12-03).
//
// Koy on the call: biggest upcoming roughs and finishes ranked by hours left with contract size
// beside it ("those kind of go hand in hand"), who's running each and whether that crew is booked
// elsewhere ("The book should just go strictly off of what's scheduled in Simpro"), and the quote
// statuses in Simpro "so we can see if we have verbally won a job but don't necessarily have it yet".
// An archived quote is either "converted to a job" (Simpro has a job made from it) or "lost".
//
// READ-ONLY on Simpro. Writes ONE doc, settings/upcomingSimpro, and nothing else. The app reads it
// with the Upcoming board (settings/upcoming_jobs) and the jobs it already holds.
//
// The pure half (no Firebase, no fetch) is exported for scripts/upcoming-pull-test.js; runUpcomingPull
// takes its reads as functions so the test can drive it with fixtures.
"use strict";

// Simpro project status codes (GET /setup/statusCodes/projects/, read 2026-12-03). Names are the
// fallback when an ID changes.
const Q_VERBAL = 428, Q_CONVERT = 74, Q_ARCHIVE = 72;
function quoteKind(status) {
  const id = status && Number(status.ID), name = String((status && status.Name) || "");
  if (id === Q_VERBAL || /won\s*-?\s*verbal/i.test(name)) return "verbal";
  if (id === Q_CONVERT || /convert to job/i.test(name)) return "signed";
  if (id === Q_ARCHIVE || /archive/i.test(name)) return "archived";
  return "out";
}

// v804: builders whose every open quote is upcoming work (Simpro customer ID → name).
const ALWAYS_CUSTOMERS = { 78: "Robison Build Co" };
// A Simpro quote's Business Group custom field ("Residential" / "Commercial" / "Multifamily"; blank on older quotes).
function businessGroupOf(q) {
  const f = (q && Array.isArray(q.CustomFields) ? q.CustomFields : []).find(x => x && x.CustomField && /^business\s*group$/i.test(String(x.CustomField.Name || "").trim()));
  return f && f.Value != null ? String(f.Value).trim() : "";
}
const isCommercialGroup = (bg) => /commercial|multi\s*-?\s*family/i.test(String(bg || ""));
// A change-order quote (IsVariation, or the Change Order - Waiting on GC status) belongs to a job, not the Upcoming list.
const Q_CO_WAITING = 395;
const isCoQuote = (q) => !!(q && (q.IsVariation === true || (q.Status && Number(q.Status.ID) === Q_CO_WAITING) || (q.CreatedFromJob && q.CreatedFromJob.ID)));
const alwaysQuoteOk = (q) => !!q && q.ID && q.IsClosed !== true && !q.JobNo && !isCoQuote(q) && !isCommercialGroup(businessGroupOf(q));

// The number at the front of an Upcoming row's name ("#1331 - Becker Residence" → "1331").
function rowNo(name) {
  const m = String(name || "").trim().match(/^#?\s*(\d{3,6})\b/);
  return m ? m[1] : "";
}
// The name after the number, lower case, for matching ("#2691 - Peterson Residence - Midway" → "peterson residence - midway").
function rowName(name) {
  return String(name || "").trim().replace(/^#?\s*\d{3,6}\s*[-–:]?\s*/, "").toLowerCase();
}
// Words that say which house it is (drop city-ish tails and filler), for matching a row to a Simpro name.
const FILLER = new Set(["residence", "res", "the", "and", "lot", "home", "house", "remodel", "addition", "-", "–"]);
function keyWords(s) {
  return String(s || "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter(w => w.length > 1 && !FILLER.has(w));
}
// How well a Simpro record's name fits an Upcoming row's name (shared key words).
function nameScore(a, b) {
  const A = new Set(keyWords(a)), B = keyWords(b);
  return B.filter(w => A.has(w)).length;
}

const num = (v) => (typeof v === "number" && isFinite(v) ? v : null);
const r1 = (v) => (v == null ? null : Math.round(v * 10) / 10);

// One Simpro quote → what the dashboard needs. Contract total ex tax (what Simpro shows as the quote),
// estimated labor hours.
function shapeQuote(q) {
  if (!q || typeof q !== "object") return null;
  const t = q.Totals || {}, hrs = t.ResourcesCost && t.ResourcesCost.LaborHours ? num(t.ResourcesCost.LaborHours.Estimate) : null;
  const cust = q.Customer ? String(q.Customer.CompanyName || [q.Customer.GivenName, q.Customer.FamilyName].filter(Boolean).join(" ") || "").trim() : "";
  return {
    id: String(q.ID), name: String(q.Name || "").trim(), kind: quoteKind(q.Status), status: String((q.Status && q.Status.Name) || ""),
    closed: q.IsClosed === true, total: num(q.Total && q.Total.ExTax), hrs: r1(hrs), gc: cust,
    // v727: the job a converted quote became (Simpro's JobNo), and why an archived quote was archived.
    jobNo: q.JobNo ? String(q.JobNo) : "",
    archive: q.ArchiveReason && q.ArchiveReason.ID ? { id: Number(q.ArchiveReason.ID), name: String(q.ArchiveReason.ArchiveReason || "") } : null,
    modified: String(q.DateModified || "").slice(0, 10), issued: String(q.DateIssued || "").slice(0, 10),
  };
}
// One Simpro job → hours estimate / used and the contract total.
function shapeJob(j) {
  if (!j || typeof j !== "object") return null;
  const t = j.Totals || {}, lh = (t.ResourcesCost && t.ResourcesCost.LaborHours) || {};
  const est = num(lh.Revised) > 0 ? num(lh.Revised) : num(lh.Estimate);
  return {
    id: String(j.ID), name: String(j.Name || "").trim(), status: String((j.Status && j.Status.Name) || ""), stage: String(j.Stage || ""),
    total: num(j.Total && j.Total.ExTax), hrsEst: r1(est), hrsUsed: r1(num(lh.Actual)),
    tech: String((j.Technician && j.Technician.Name) || "").trim(),
  };
}
// Hours left on a job: estimate − used (negative = over its bid).
function hoursLeft(sj) {
  if (!sj || sj.hrsEst == null) return null;
  return r1(sj.hrsEst - (sj.hrsUsed || 0));
}

// Which Upcoming-board number is a quote and which is a job. "#1331 - Becker Residence" is job 1331
// (quote 1331 is a different house), so the record whose name fits the row wins; a tie keeps the quote.
function pickRecord(rowNameText, quote, job) {
  if (quote && !job) return "quote";
  if (job && !quote) return "job";
  if (!quote && !job) return "";
  const qs = nameScore(quote.name, rowNameText), js = nameScore(job.name, rowNameText);
  return js > qs ? "job" : "quote";
}

// Schedules → each person's booked days (next 14 days), "booked elsewhere" on the dashboard.
// Reference "1327-19378" is job 1327 (cost center after the dash); a bare number is an activity
// (time off, office, etc.).
function shapeSchedules(rows) {
  const by = {};
  (Array.isArray(rows) ? rows : []).forEach(s => {
    const who = String((s && s.Staff && s.Staff.Name) || "").trim(), d = String((s && s.Date) || "").slice(0, 10);
    if (!who || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return;
    const ref = String((s && s.Reference) || ""), isJob = s.Type === "job" || /^\d+-\d+$/.test(ref);
    (by[who] = by[who] || []).push({ d, job: isJob ? ref.split("-")[0] : "", act: isJob ? "" : "activity" });
  });
  Object.values(by).forEach(a => a.sort((x, y) => (x.d < y.d ? -1 : x.d > y.d ? 1 : 0)));
  return by;
}

// v760 (Koy, Dec 8: "auto pull should be live"): the Upcoming board numbers a save added. A row typed in at 2:50pm
// ("#2609", Cox) used to wait for the next 5:55am pull and read "Not found in Simpro" all afternoon; now a board save
// that adds a number the last pull didn't try (its boardNos) starts a pull right away. Returns the added numbers (sorted).
function boardNosAdded(items, tried) {
  const have = new Set((Array.isArray(tried) ? tried : []).map(String));
  const nos = new Set((Array.isArray(items) ? items : []).filter(u => u && !u.archived).map(u => rowNo(u.name)).filter(Boolean));
  return [...nos].filter(n => !have.has(n)).sort();
}
// The numbers the last pull tried (v760 docs carry boardNos; an older doc only has the rows it matched).
function triedNos(pull) {
  if (!pull || typeof pull !== "object") return [];
  if (Array.isArray(pull.boardNos)) return pull.boardNos;
  return Object.values(pull.board || {}).map(b => b && b.no).filter(Boolean);
}

function ymd(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; }

// The run. deps: { get(path) → parsed JSON or null, upcomingItems, appJobs, now }.
// appJobs: the app's live jobs ({ simproNo, roughStatus, finishStatus, ... }) — only those whose rough or
// finish has not started are pulled (the rest are not "upcoming").
async function runUpcomingPull({ get, upcomingItems = [], appJobs = [], now = new Date() }) {
  const errors = [];
  const quotes = {}, jobs = {};
  const CH = 5;
  const each = async (list, fn) => { for (let i = 0; i < list.length; i += CH) await Promise.all(list.slice(i, i + CH).map(x => fn(x).catch(e => errors.push(String(e && e.message || e).slice(0, 120))))); };

  // 1. Every quote Simpro marks verbally won.
  const verbal = await get(`/quotes/?Status.ID=${Q_VERBAL}&pageSize=250&columns=ID,Name,Status,Stage,Total,Totals,IsClosed,DateModified,DateIssued,Customer,JobNo,ArchiveReason`);
  (Array.isArray(verbal) ? verbal : []).forEach(q => { const s = shapeQuote(q); if (s) quotes[s.id] = s; });
  if (!Array.isArray(verbal)) errors.push("verbal quotes unreadable");

  // 1b. v804 (Koy, Dec 15: "Pretty much any Robinson job should be on the upcoming. We get all of their work."): every open
  // quote for a builder in ALWAYS_CUSTOMERS (Robison Build Co, Simpro customer 78) is upcoming work like a verbal win, whatever
  // its Simpro status (3272 Jones Residence - Alpine sat at Follow Up). Change-order quotes and commercial ones are left out.
  // Simpro is only read; no status is changed there.
  for (const cid of Object.keys(ALWAYS_CUSTOMERS)) {
    const list = await get(`/quotes/?Customer.ID=${cid}&IsClosed=false&pageSize=250&columns=ID,Name,Status,Stage,Total,Totals,IsClosed,DateModified,DateIssued,Customer,JobNo,ArchiveReason,IsVariation,CustomFields`);
    if (!Array.isArray(list)) { errors.push(`${ALWAYS_CUSTOMERS[cid]} quotes unreadable`); continue; }
    list.filter(alwaysQuoteOk).forEach(q => { const s = shapeQuote(q); if (!s) return; const prev = quotes[s.id]; quotes[s.id] = { ...(prev || s), always: ALWAYS_CUSTOMERS[cid] }; });
  }

  // 2. Every number on the Upcoming board: read it as a quote AND as a job, keep the one whose name fits.
  const rows = (Array.isArray(upcomingItems) ? upcomingItems : []).filter(u => u && !u.archived);
  const rowNos = [...new Set(rows.map(u => rowNo(u.name)).filter(Boolean))];
  const asQuote = {}, asJob = {};
  await each(rowNos.filter(n => !quotes[n]), async (n) => { const q = await get(`/quotes/${n}?columns=ID,Name,Status,Stage,Total,Totals,IsClosed,DateModified,DateIssued,Customer,JobNo,ArchiveReason`); if (q && !Array.isArray(q) && q.ID) asQuote[n] = shapeQuote(q); });
  await each(rowNos, async (n) => { const j = await get(`/jobs/${n}?columns=ID,Name,Status,Stage,Total,Totals,Technician`); if (j && !Array.isArray(j) && j.ID) asJob[n] = shapeJob(j); });
  const board = {};
  rows.forEach(u => {
    const n = rowNo(u.name); if (!n) return;
    const q = quotes[n] || asQuote[n], j = asJob[n];
    const pick = pickRecord(rowName(u.name), q, j);
    if (pick === "quote") { quotes[n] = q; board[u.id] = { kind: "quote", no: n }; }
    else if (pick === "job") { jobs[n] = j; board[u.id] = { kind: "job", no: n }; }
  });

  // 3. Archived quotes: converted to a job (Simpro job whose ConvertedFromQuote is the quote) or lost.
  // The API can't filter on ConvertedFromQuote, so search jobs by the quote's key words and check the field.
  // v727: Simpro's JobNo says it outright (quote 2691 → job 1456); the name search below is for a quote with none.
  Object.values(quotes).forEach(q => { if (q.jobNo) q.converted = { id: q.jobNo, name: "" }; });
  const LOSS = [1, 4, 5, 6, 17];   // Lost to Competitor, Response Time, Winning Contractor Unknown, Customer Changed Mind, No award / project stalled
  const archived = Object.values(quotes).filter(q => q.kind === "archived" && !q.converted);
  await each(archived, async (q) => {
    const w = keyWords(q.name).sort((a, b) => b.length - a.length)[0];
    if (!w) return;
    const hits = await get(`/jobs/?Name=%25${encodeURIComponent(w)}%25&pageSize=50&columns=ID,Name,ConvertedFromQuote`);
    const hit = (Array.isArray(hits) ? hits : []).find(x => x && x.ConvertedFromQuote && String(x.ConvertedFromQuote.ID) === q.id);
    if (hit) q.converted = { id: String(hit.ID), name: String(hit.Name || "").trim() };
    // Archived and still closed with no job = lost. Archived but open again (2978 Perkes, 12/3) = back out.
    else if (q.closed && q.archive && LOSS.includes(q.archive.id)) { q.lost = true; q.lostReason = q.archive.name; }
    else if (q.closed) q.closedNotLost = q.archive ? q.archive.name : "no reason given";   // archived, but not a loss
    else { q.reopened = true; q.kind = "out"; }
  });
  // A converted quote's job is upcoming work: pull its hours too.
  await each(Object.values(quotes).filter(q => q.converted && !jobs[q.converted.id]), async (q) => { const j = await get(`/jobs/${q.converted.id}?columns=ID,Name,Status,Stage,Total,Totals,Technician`); if (j && j.ID) jobs[String(j.ID)] = shapeJob(j); });
  Object.values(quotes).forEach(q => { if (q.converted && !q.converted.name && jobs[q.converted.id]) q.converted.name = jobs[q.converted.id].name; });

  // 4. The app's own jobs whose rough or finish has not started.
  const started = new Set(["inprogress", "complete", "invoice"]);
  const wantJobs = [...new Set((Array.isArray(appJobs) ? appJobs : [])
    .filter(j => j && !j.archived && !j.deleted && j.type !== "quote" && String(j.simproNo || "").trim()
      && !(started.has(j.finishStatus || "")))
    .map(j => String(j.simproNo).replace(/^#/, "").trim()))].filter(n => !jobs[n]).slice(0, 200);
  await each(wantJobs, async (n) => { const j = await get(`/jobs/${n}?columns=ID,Name,Status,Stage,Total,Totals,Technician`); if (j && j.ID) jobs[n] = shapeJob(j); });

  // 5. Simpro bookings, today through the next 14 days.
  const from = ymd(now), to = ymd(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 14));
  const sched = await get(`/schedules/?Date=between(${from},${to})&pageSize=250&columns=Staff,Date,Reference,Type`);
  if (!Array.isArray(sched)) errors.push("schedules unreadable");

  return {
    at: now.toISOString(), source: "upcomingPull", from, to,
    quotes, jobs, board, boardNos: rowNos, booked: shapeSchedules(sched),
    counts: { quotes: Object.keys(quotes).length, verbal: Object.values(quotes).filter(q => q.kind === "verbal").length, always: Object.values(quotes).filter(q => q.always).length, jobs: Object.keys(jobs).length, boardRows: rows.length, matched: Object.keys(board).length },
    errors: errors.slice(0, 20),
  };
}

module.exports = { ALWAYS_CUSTOMERS, businessGroupOf, isCommercialGroup, isCoQuote, alwaysQuoteOk, boardNosAdded, triedNos, quoteKind, rowNo, rowName, keyWords, nameScore, shapeQuote, shapeJob, hoursLeft, pickRecord, shapeSchedules, runUpcomingPull, Q_VERBAL, Q_CONVERT, Q_ARCHIVE };
