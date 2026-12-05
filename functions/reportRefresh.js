"use strict";
// reportRefresh.js — SW v729. Koy, 2026-12-04: "when i pull a new report on jobs tab i want the whole report brought
// up to date". The refreshReport callable (functions/index.js) reads the job live from Simpro (the Job Costs tab's
// own pcJob read) and from Command Center, hands the filed report plus those fresh facts to Claude, and files the
// rewrite as the report's next version. PURE pieces here (no Firestore, no network) so
// scripts/report-refresh-test.js can drive them:
//   facts(job, live, { ownersOnly, nowIso }) → the fresh-facts text Claude gets. A report that isn't owners-only gets
//     NO dollar or cost amount at all (percentages, hours and counts only), so the rewrite can't leak one.
//   prompts(report, factsText, nowIso) → { system, user }
//   clean(text) → the markdown Claude sent back, trimmed, a stray code fence taken off.
// The filing checks are reports.js planFile's own (dollar guard, cost-word guard, size), run by the callable.
const { openPunchItems } = require("./punchListStage.js");

const P = ["rough", "finish", "other"];
const n = (x) => (Number.isFinite(Number(x)) ? Number(x) : 0);
const r1 = (x) => Math.round(n(x) * 10) / 10;
const pct = (a, b) => (n(b) > 0 ? `${Math.round((n(a) / n(b)) * 100)}%` : "n/a");
const money = (x) => `$${Math.round(n(x)).toLocaleString("en-US")}`;
const strip = (t) => String(t == null ? "" : t).replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const cut = (t, k) => { const s = strip(t); return s.length > k ? s.slice(0, k - 1) + "…" : s; };
const STATUS = { "": "not set", waiting_date: "Awaiting Start Date", date_set: "Start Date Set", scheduled: "Scheduled", on_hold: "On Hold",
  inprogress: "In Progress", complete: "Complete", invoice: "Ready to Invoice", invoiced: "Invoiced" };
const st = (v) => STATUS[String(v || "")] || String(v);

// One phase's numbers from the live row (row: the Job Costs tab's row; p: rough | finish | other).
function phaseLines(row, p, ownersOnly) {
  const hE = n(row[p + "_hrsEst"]), hU = n(row[p + "_hrsUsed"]), mE = n(row[p + "_matEst"]), mA = n(row[p + "_matAct"]);
  const lE = n(row[p + "_labEst"]), lA = n(row[p + "_labAct"]), sell = n(row[p + "_sell"]);
  if (!hE && !hU && !mE && !mA && !sell) return [];
  const spent = mA + lA, left = hE - hU;
  const out = [`${p[0].toUpperCase() + p.slice(1)}: hours ${r1(hU)} used of ${r1(hE)} bid (${pct(hU, hE)}), ${left >= 0 ? r1(left) + " left" : r1(-left) + " over"}; ` +
    `material ${pct(mA, mE)} of estimate used; labor ${pct(lA, lE)} of estimate used; ` +
    `margin so far ${sell > 0 && spent > 0 ? pct(sell - spent, sell) : "n/a (nothing spent yet)"}; margin bid ${sell > 0 ? pct(sell - mE - lE, sell) : "n/a"}`];
  if (ownersOnly) out.push(`  ${p} dollars: sell ${money(sell)}, material est ${money(mE)} / actual ${money(mA)}, labor est ${money(lE)} / actual ${money(lA)}, spent ${money(spent)}`);
  return out;
}

function facts(job, live, opts) {
  const o = opts || {}, owners = !!o.ownersOnly, j = job || {}, L = live || {};
  const row = L.row || {}, ccs = Array.isArray(L.ccs) ? L.ccs : [];
  const out = [];
  out.push(`READ AT: ${o.nowIso || ""} (Simpro job costs read live just now; Command Center read just now)`);
  out.push(`JOB: #${String(j.simproNo || "").replace(/^#/, "")} ${strip(j.name)}${j.gc ? " · GC " + strip(j.gc) : ""}`);
  out.push(`PEOPLE: foreman ${strip(j.foreman) || "none"}${j.lead ? " · lead " + strip(j.lead) : ""}`);
  out.push(`STATUS IN COMMAND CENTER: rough ${st(j.roughStatus)}${j.roughStage ? " (" + j.roughStage + "%)" : ""}${j.roughProjectedStart ? ", start " + j.roughProjectedStart + (j.roughStartConfirmed ? " confirmed" : " estimated") : ""}; ` +
    `finish ${st(j.finishStatus)}${j.finishStage ? " (" + j.finishStage + "%)" : ""}${j.finishProjectedStart ? ", start " + j.finishProjectedStart + (j.finishStartConfirmed ? " confirmed" : " estimated") : ""}`);
  out.push("");
  out.push("SIMPRO JOB COSTS (live):");
  const ph = P.flatMap(p => phaseLines(row, p, owners));
  out.push(...(ph.length ? ph : ["(Simpro has no hours, material or sell on this job yet)"]));
  const sell = P.reduce((a, p) => a + n(row[p + "_sell"]), 0), spent = P.reduce((a, p) => a + n(row[p + "_matAct"]) + n(row[p + "_labAct"]), 0);
  out.push(`Whole job: margin so far ${sell > 0 && spent > 0 ? pct(sell - spent, sell) : "n/a"}` + (owners ? `; sell ${money(sell)}, spent ${money(spent)}` : ""));
  if (ccs.length) {
    out.push("Cost centers (section · cost center · type: hours used / bid, margin so far):");
    ccs.slice(0, 40).forEach(c => {
      const cSell = n(c.sell), cSpent = n(c.matAct) + n(c.labAct);
      out.push(`- ${strip(c.s)} · ${strip(c.cc)} · ${c.type || ""}: ${r1(c.hrsUsed)} / ${r1(c.hrsEst)} hrs, margin ${cSell > 0 && cSpent > 0 ? pct(cSell - cSpent, cSell) : "n/a"}` +
        (owners ? `, sell ${money(cSell)}, spent ${money(cSpent)}` : ""));
    });
    if (ccs.length > 40) out.push(`- (${ccs.length - 40} more cost centers not listed)`);
  }
  out.push("");
  const open = (ph2) => openPunchItems(j[ph2 + "Punch"] || {});
  ["rough", "finish", "qc"].forEach(p => { const it = open(p); if (!it.length) return;
    out.push(`OPEN ${p.toUpperCase()} PUNCH (${it.length}): ` + it.slice(0, 15).map(x => cut(x.text || x.label || x.title || "", 70)).filter(Boolean).join(" | ") + (it.length > 15 ? ` | +${it.length - 15} more` : "")); });
  const cos = (Array.isArray(j.changeOrders) ? j.changeOrders : []).filter(c => c && !c.deleted);
  if (cos.length) out.push(`CHANGE ORDERS (${cos.length}): ` + cos.slice(0, 20).map(c => `${cut(c.desc || c.description || "", 60)} [${c.coStatus || "no status"}${c.quoteNumber ? ", quote " + c.quoteNumber : ""}]`).join(" | "));
  const rts = (Array.isArray(j.returnTrips) ? j.returnTrips : []).filter(t => t && !t.signedOff && t.rtStatus !== "complete");
  if (rts.length) out.push(`OPEN RETURN TRIPS (${rts.length}): ` + rts.slice(0, 15).map(t => `${cut(t.scope, 60)} [${t.rtStatus || "needs scheduling"}${t.scheduledDate ? " " + t.scheduledDate : ""}${t.assignedTo ? ", " + strip(t.assignedTo) : ""}]`).join(" | "));
  ["rough", "finish"].forEach(p => {
    const m = (Array.isArray(j[p + "Materials"]) ? j[p + "Materials"] : []).filter(Boolean);
    if (m.length) out.push(`${p.toUpperCase()} MATERIAL CARDS (${m.length}): ` + m.slice(0, 15).map(x => `${cut(x.items || x.source || "card", 60)} [${x.pickedUp ? "picked up" : x.ordered ? "ordered" : x.needsOrder ? "needs ordering" : "open"}${x.po ? ", PO " + strip(x.po) : ""}${x.source ? ", " + strip(x.source) : ""}]`).join(" | "));
    // the app keeps daily updates newest first
    const u = (Array.isArray(j[p + "Updates"]) ? j[p + "Updates"] : []).filter(Boolean).slice(0, 3);
    if (u.length) out.push(`LATEST ${p.toUpperCase()} DAILY UPDATES: ` + u.map(x => `${x.date || ""} ${strip(x.addedBy || "")}: ${cut(x.text || "", 160)}`).join(" | "));
  });
  return out.join("\n");
}

function prompts(report, factsText, nowIso) {
  const r = report || {}, owners = !!r.ownersOnly;
  const system = [
    "You update an existing job report for Homestead Electric, a residential electrical contractor. The report was written earlier; the job has moved since.",
    "Rewrite the WHOLE report so every number, status, date and count matches the FRESH FACTS. Keep the report's title, purpose, headings, order and tone; keep its audience in mind.",
    "Use only the fresh facts and what the report already says. Never invent a number, name, date or item.",
    "Where a sentence or section rests on something the fresh facts don't cover (a plan sheet, a conversation, a site walk), keep it as written and end that section with \"(not rechecked " + String(nowIso || "").slice(0, 10) + ")\".",
    "Where the fresh facts show that something in the report is now done, changed or wrong, say what it is now. Drop recommendations that no longer apply; add a short line for anything new the fresh facts show that the report's purpose would care about (a phase now over its bid hours, a margin dropping, new open punch).",
    "Start the report with one line: \"Updated " + String(nowIso || "").slice(0, 16).replace("T", " ") + " UTC from Simpro and Command Center.\" (replace any earlier \"Updated …\" line).",
    owners
      ? "This report is for owners and admins: dollar figures are allowed."
      : "This report is read by foremen: write NO dollar amounts and NO cost, sell, price, budget or spent amounts at all. Percentages, hours, days and counts only. If the old report had a money line, give that line as a percentage or leave it out.",
    "Write markdown only: headings, short paragraphs, bullet lists and simple tables. No preamble, no closing note to the reader, no code fences.",
  ].join("\n");
  const user = `REPORT TITLE: ${r.title || ""}\nREPORT TYPE: ${r.typeLabel || r.type || ""}${r.forWho ? "\nWRITTEN FOR: " + r.forWho : ""}\n\n` +
    `=== THE REPORT AS FILED (version ${r.version || 1}) ===\n${String(r.content || "")}\n=== END OF REPORT ===\n\n` +
    `=== FRESH FACTS ===\n${factsText}\n=== END OF FRESH FACTS ===\n\nWrite the updated report now.`;
  return { system, user };
}

function clean(text) {
  let s = String(text || "").trim();
  const m = /^```(?:markdown|md)?\s*\n([\s\S]*?)\n```\s*$/i.exec(s);
  if (m) s = m[1].trim();
  return s;
}

module.exports = { facts, prompts, clean, phaseLines };
