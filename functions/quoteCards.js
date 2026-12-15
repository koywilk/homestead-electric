// quoteCards.js — every Simpro quote gets its own Command Center quote card (SW v804, Koy 2026-12-15).
//
// Koy, on a voice call: "quotes need to have their own job cards, so they should automatically create a quote card
// And instead of like the quote zero zero one ... it should be quote whatever number it is in Simpro" and "Then it
// will just convert to a job card from there, right?"
//
// READ-ONLY on Simpro. Writes only:
//   • jobs/<id>   create-only (a new quote card), or a dotted patch on a quote card it already knows
//                 (link its Simpro quote #, turn it into the job card when Simpro made the job, or archive it when
//                 that job is already on the board). Never a stage, a rough / finish status or anything in Simpro.
//   • settings/quoteCards   what it made (so a card someone deletes never comes back) and the last run's counts.
//
// The pure half (no Firebase, no fetch) is exported for scripts/quote-cards-test.js.
"use strict";

const Q_CO_WAITING = 395;   // "Quote: Change Order - Waiting on GC": a change order on a job, not a new job
const MAX_CREATES = 60;     // per run; the first runs catch up in a few 15-minute passes

// The house a name points at, for matching an old card to its quote: lower case, letters and digits only.
const normName = (s) => String(s || "").toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();
const live = (j) => !!j && !j.archived && !j.deleted && !j.archivedAt;
const noOf = (v) => String(v == null ? "" : v).replace(/^#/, "").trim();

function businessGroupOf(q) {
  const f = (q && Array.isArray(q.CustomFields) ? q.CustomFields : []).find(x => x && x.CustomField && /^business\s*group$/i.test(String(x.CustomField.Name || "").trim()));
  return f && f.Value != null ? String(f.Value).trim() : "";
}
const isCommercialGroup = (bg) => /commercial|multi\s*-?\s*family/i.test(String(bg || ""));
const isCoQuote = (q) => !!(q && (q.IsVariation === true || (q.Status && Number(q.Status.ID) === Q_CO_WAITING) || (q.CreatedFromJob && q.CreatedFromJob.ID)));

// One Simpro quote (list row) → what a card needs.
function shapeQuote(q) {
  if (!q || !q.ID) return null;
  const c = q.Customer || {};
  const customer = String(c.CompanyName || [c.GivenName, c.FamilyName].filter(Boolean).join(" ") || "").trim();
  const bg = businessGroupOf(q);
  return {
    id: String(q.ID), name: String(q.Name || "").trim() || `Simpro quote ${q.ID}`, customer,
    siteId: q.Site && q.Site.ID ? String(q.Site.ID) : "", status: String((q.Status && q.Status.Name) || "").replace(/^Quote\s*[:-]\s*/i, ""),
    businessGroup: bg, commercial: isCommercialGroup(bg), co: isCoQuote(q), jobNo: q.JobNo ? String(q.JobNo) : "", closed: q.IsClosed === true,
  };
}

// What to do with the open quotes. quotes: shapeQuote rows (open in Simpro). appJobs: every job doc's data ({id,...}),
// archived and deleted too. made: settings/quoteCards.made { quoteId: jobId }.
// Returns { create: [quote], link: [{ jobId, quoteId, name }], skipped: { reason: n } }.
function planNewCards({ quotes = [], appJobs = [], made = {}, commercial = false }) {
  const skipped = {};
  const skip = (why) => { skipped[why] = (skipped[why] || 0) + 1; };
  const jobs = (appJobs || []).filter(Boolean);
  const cardQ = new Set(jobs.map(j => noOf(j.simproQuoteNo)).filter(Boolean));                 // any card or job already carrying the quote #
  const liveJobNos = new Set(jobs.filter(j => live(j) && j.type !== "quote").map(j => noOf(j.simproNo)).filter(Boolean));
  const liveJobNames = new Set(jobs.filter(j => live(j) && j.type !== "quote").map(j => normName(j.name)).filter(Boolean));
  // Old quote cards with no Simpro quote # yet (the app's own Q-001 numbering), by name.
  const unlinked = {};
  jobs.filter(j => live(j) && j.type === "quote" && !noOf(j.simproQuoteNo)).forEach(j => { const n = normName(j.name); if (n) (unlinked[n] = unlinked[n] || []).push(j); });
  const want = [];
  (quotes || []).filter(Boolean).forEach(q => {
    if (q.closed) return skip("closed in Simpro");
    if (q.co) return skip("change order quote");
    if (q.commercial && !commercial) return skip("commercial");
    if (made[q.id]) return skip("card already made");
    if (cardQ.has(q.id)) return skip("card already has this quote #");
    if (q.jobNo && liveJobNos.has(q.jobNo)) return skip("already a job");
    if (liveJobNames.has(normName(q.name))) return skip("a job with this name is on the board");
    want.push(q);
  });
  // Link an old card only when its name fits exactly one quote and that quote fits exactly one card.
  const byName = {};
  want.forEach(q => { const n = normName(q.name); (byName[n] = byName[n] || []).push(q); });
  const link = [], create = [];
  want.forEach(q => {
    const n = normName(q.name), cards = unlinked[n] || [];
    if (cards.length === 1 && byName[n].length === 1) link.push({ jobId: String(cards[0].id), quoteId: q.id, name: q.name });
    else if (cards.length > 1) skip("more than one old card with this name");
    else create.push(q);
  });
  return { create, link, skipped };
}

// Quote cards Simpro turned into a job. cards: live quote cards with a Simpro quote #. info: { quoteId: { jobNo } }
// read from Simpro. Returns [{ jobId, quoteId, jobNo, action: "convert" | "archive", why }].
function planConversions({ cards = [], info = {}, appJobs = [] }) {
  const jobNos = {};
  (appJobs || []).filter(j => live(j) && j.type !== "quote").forEach(j => { const n = noOf(j.simproNo); if (n) jobNos[n] = j; });
  const out = [];
  (cards || []).forEach(c => {
    const qn = noOf(c.simproQuoteNo), i = info[qn];
    if (!i || !i.jobNo) return;
    const on = jobNos[i.jobNo];
    if (on) out.push({ jobId: String(c.id), quoteId: qn, jobNo: i.jobNo, action: "archive", why: `Quote ${qn} became job #${i.jobNo}, which is already on the board (${String(on.name || "").trim()})` });
    else out.push({ jobId: String(c.id), quoteId: qn, jobNo: i.jobNo, action: "convert" });
  });
  return out;
}

// A new card, the app's blankJob() plus what the Simpro quote says. JS = jobShape.js; uid = id minter.
function newCard(JS, uid, q, nowIso) {
  const j = JS.blankJob(uid);
  delete j.division;
  if (q.commercial) j.division = "commercial";
  j.type = "quote";
  j.quoteNumber = "";                       // v804: the app's own Q-001 counter is retired; the card reads "Quote <Simpro #>"
  j.simproQuoteNo = q.id;
  j.name = q.name;
  j.gc = q.customer || "";
  j.customer = q.customer || "";
  if (q.address) j.address = q.address;
  if (q.businessGroup) j.simproBusinessGroup = q.businessGroup;
  j.foreman = "Unassigned";
  j._fromSimproQuote = true;
  j.imported_at = nowIso;
  return j;
}

module.exports = { Q_CO_WAITING, MAX_CREATES, normName, businessGroupOf, isCommercialGroup, isCoQuote, shapeQuote, planNewCards, planConversions, newCard };
