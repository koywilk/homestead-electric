// coStatusSync.js — the pure half of scheduledSimproCoStatusSync (functions/index.js).
//
// History: shipped 2026-06-08 reading the quote's Stage. Stage reads "Approved" early in a quote's
// life, so on 2026-06-09 it approved nearly every eligible CO. The same day it was moved to the
// quote's Status.Name and put behind a kill switch (settings/simproCoSyncStatus.enabled). The switch
// went back on by 2026-06-10 and the sync has run hourly since (CO stamps through 2026-12-02).
// 2026-12-04: an archived quote denies a CO only for a real "no"; Waiting on GC counts as pending.
//
// It never creates a CO, so it can't duplicate one: it only changes the status of a CO already in
// the app that carries a Quote #, and only while that CO is Needs to be Sent or Pending.
//
// Modes (settings/simproCoSyncStatus.mode): "off" (default), "dry" (writes the list of what it
// would change to settings/simproCoSyncStatus.preview, touches no job), "live". The old
// enabled:true still means live.
"use strict";

// Simpro quote archive reasons (GET /setup/archiveReasons/quotes/, read 2026-12-04). Only these mean
// the customer said no to the work; User Error (3), Superseded by revision (16) and a blank reason
// leave the CO alone.
const DENY_REASON_IDS = new Set([1, 2, 4, 5, 6, 17]);

function syncMode(cfg) {
  const c = cfg || {};
  const m = String(c.mode || "").toLowerCase();
  if (m === "live" || m === "dry" || m === "off") return m;
  return c.enabled === true ? "live" : "off";
}

// Quote → the CO status it means, or null to leave the CO alone. `why` explains a null.
function statusFor(quote) {
  const q = quote || {};
  const s = String((q.Status && q.Status.Name) || q.statusName || "").trim().toLowerCase();
  if (s === "quote - convert to job") return { to: "approved" };
  if (s === "quote: sent, pending response" || s === "quote: change order - waiting on gc") return { to: "pending" };
  if (s === "quote - archive quote") {
    const r = q.ArchiveReason || q.archiveReason;
    const id = r && typeof r === "object" ? Number(r.ID) : NaN;
    if (DENY_REASON_IDS.has(id)) return { to: "denied", reason: r.ArchiveReason || "" };
    return { to: null, why: "archived, not a decline (" + ((r && r.ArchiveReason) || "no reason") + ")" };
  }
  return { to: null, why: "status not mapped" };
}

function eligible(coStatus) {
  const cur = String(coStatus || "needs_sending");
  return cur === "needs_sending" || cur === "pending";
}

// What one CO should become, or null.
function planFlip(co, quote) {
  if (!co || !eligible(co.coStatus)) return null;
  const r = statusFor(quote);
  if (!r.to) return null;
  const from = co.coStatus || "needs_sending";
  if (r.to === from) return null;
  return { from, to: r.to, statusLabel: (quote && quote.Status && quote.Status.Name) || "", reason: r.reason || "" };
}

module.exports = { DENY_REASON_IDS, syncMode, statusFor, eligible, planFlip };
