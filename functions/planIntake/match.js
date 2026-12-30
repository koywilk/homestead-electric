// planIntake/match.js — PURE rules for "which job or quote could this plan belong to?"
// (Koy 2026-12-30). No I/O. The watcher feeds it a queued item and the candidate list;
// it returns leads, best first. A lead is where the Routine looks first, never a decision:
// the Routine still opens the PDF and files only when exactly one fits.
//
// What the old rule missed: "Cox" (three letters) never matched anything; "2026" and "tape"
// matched everything; a quote number in the subject ("Quote 2370") was ignored once the
// quote became a job.
"use strict";
const { extractAddress, sameAddress } = require("./walks.js");
const { terms } = require("./review.js");

// Work that shares a house with the main job but never owns the house's plans.
const SIDE = [
  ["temp", /\btemp(orary)?\.?\s*(ped|pedestal|power)\b/i],
  ["floor", /\bfloor\s*(box|boxes|outlets?|plugs?|receptacles?)\b/i],
  ["heat", /\bheat(ed)?\s*(tape|trace|cable)\b/i],
  ["generator", /\bgenerators?\b/i],
  ["service", /\bmeter\s*(disconnect|upgrade|main)\b|\bservice\s*upgrade\b/i],
  ["controls", /\blighting\s*control|\blutron\b.*\bshades?\b/i],
];
const sideKind = (name) => { const h = SIDE.find(([, re]) => re.test(String(name || ""))); return h ? h[0] : ""; };

const digits = (s) => String(s || "").replace(/\D/g, "");
const street = (a) => String(a || "").split(",")[0];

// Every "number + street" in a text, not just the first.
function addressesIn(text) {
  const out = [];
  const s = String(text || "");
  for (const m of s.matchAll(/\b\d{2,6}\s+[A-Za-z0-9]/g)) {
    const a = extractAddress(s.slice(m.index));
    if (a && a.number === (s.slice(m.index).match(/^\d+/) || [])[0]) out.push(a);
  }
  return out;
}

// "#1454", "Job 1454", "Quote 2370", "Q2609". A bare number is not a reference.
function numbersIn(text) {
  const out = [];
  for (const m of String(text || "").matchAll(/(\bquote\s*(?:no\.?|number|#)?\s*#?\s*|\bq\s*#?\s*|\bjob\s*(?:no\.?|number|#)?\s*#?\s*|#\s*)(\d{3,5})\b/gi)) {
    const w = m[1].toLowerCase();
    out.push({ kind: w.startsWith("q") ? "quote" : w.startsWith("j") ? "job" : "", number: m[2] });
  }
  return out;
}
const quoteNumbersIn = (item) => [...new Set(numbersIn(itemText(item)).filter(x => x.kind !== "job").map(x => x.number))];

function lotsIn(text) {
  const out = new Set();
  for (const m of String(text || "").matchAll(/\blots?\s*#?\s*(\d{1,4})(?:\s*(?:or|and|&|,|\/)\s*#?\s*(\d{1,4}))?/gi)) { out.add(String(Number(m[1]))); if (m[2]) out.add(String(Number(m[2]))); }
  return out;
}

// The file's name and the email's subject, then what the Routine guessed last time: its guess is
// a hint about the name ("Musil, 659 S Sunset Dr"), but a number in it is only the old guess.
const givenText = (item) => [item && item.filename, item && item.subject].filter(Boolean).join(" \n ");
const guessText = (item) => String(((item && item.decision) || {}).bestGuess || "");
const itemText = (item) => `${givenText(item)} \n ${guessText(item)}`;

// One list: jobs, app quote cards and Simpro quotes, one row per number. A quote that has
// become a job is only that job.
function records(cand = {}) {
  const conv = cand.converted || {};
  const by = new Map();
  const jobNos = new Set((cand.jobs || []).map(j => String(j.number)));
  const add = (kind, r) => {
    const number = String(r.number);
    if (kind === "quote" && conv[number] && jobNos.has(String(conv[number]))) return;
    const key = `${kind === "quote" ? "Q" : "#"}${number}`;
    const old = by.get(key) || {};
    by.set(key, { key, kind, number, name: r.name || old.name || "", site: r.site || old.site || "", address: r.address || old.address || "", hasFolder: !!(r.hasFolder || old.hasFolder) });
  };
  for (const j of cand.jobs || []) add("job", j);
  for (const q of cand.quotes || []) add("quote", q);
  for (const q of cand.appQuotes || []) add("quote", q);
  return [...by.values()].map(r => ({ ...r, side: sideKind(r.name), addr: extractAddress(street(r.address)), lots: lotsIn(`${r.name} ${r.site}`), words: nameWords(`${r.name} ${r.site}`) }));
}
const nameWords = (s) => new Set([...terms(s)].filter(w => !/^\d+$/.test(w)));
const placeOf = (r) => (r.addr ? `${r.addr.number} ${r.addr.tokens.join(" ")}` : [...r.words].sort().join(" ") || r.key);

// How many different places use a word. A word on many places ("tuhaye") names none of them.
const MAX_PLACES = 2;
function rarity(recs) {
  const n = new Map();
  for (const r of recs) for (const w of r.words) { if (!n.has(w)) n.set(w, new Set()); n.get(w).add(placeOf(r)); }
  return (w) => (n.get(w) || new Set()).size;
}

const RANK = { thread: 5, number: 4, address: 3, lot: 2, name: 1, guess: 1 };
const MAX_LEADS = 6;

// leadsFor(item, cand, { threadTo }) → [{ key, kind, number, name, how, why, hasFolder, side }]
// threadTo: the numbers other files from the same email thread were filed to (["#1454"]).
function leadsFor(item, cand, { threadTo = [] } = {}) {
  const recs = records(cand);
  const conv = (cand && cand.converted) || {};
  const text = itemText(item);
  const reason = String(((item && item.decision) || {}).reason || "");
  const nums = numbersIn(givenText(item)), guessed = numbersIn(guessText(item)), addrs = addressesIn(`${text} \n ${reason}`), lots = lotsIn(text), words = nameWords(text);
  const places = rarity(recs);
  const itemSide = sideKind(text);
  const out = [];
  for (const r of recs) {
    let how = "", why = "";
    const num = nums.find(n => (n.kind ? n.kind === r.kind : true) && n.number === r.number);
    const was = r.kind === "job" ? nums.find(n => n.kind !== "job" && String(conv[n.number] || "") === r.number) : null;
    const shared = [...r.words].filter(w => words.has(w));
    const rare = shared.filter(w => places(w) <= MAX_PLACES);
    const lot = [...r.lots].find(l => lots.has(l));
    if (threadTo.includes(r.key)) { how = "thread"; why = "another file from the same email went there"; }
    else if (num) { how = "number"; why = `${r.key} is named`; }
    else if (was) { how = "number"; why = `Quote #${was.number} became ${r.key}`; }
    else if (r.addr && addrs.some(a => sameAddress(a, r.addr))) { how = "address"; why = `same address, ${street(r.address).trim()}`; }
    else if (lot && shared.length) { how = "lot"; why = `Lot ${lot} and "${shared[0]}"`; }
    else if (rare.length && !(lots.size && r.lots.size && !lot)) { how = "name"; why = `"${rare[0]}" is in the name`; }
    else if (guessed.some(n => n.number === r.number && (!n.kind || n.kind === r.kind))) { how = "guess"; why = "the last best guess"; }
    if (!how) continue;
    out.push({ key: r.key, kind: r.kind, number: r.number, name: r.name || r.site, how, why, hasFolder: r.hasFolder, side: r.side && r.side !== itemSide ? r.side : "", place: placeOf(r) });
  }
  // The main job at a place comes before its temp power, floor boxes and the like; a job before a quote.
  out.sort((a, b) => !!a.side - !!b.side || RANK[b.how] - RANK[a.how] || (a.kind === b.kind ? 0 : a.kind === "job" ? -1 : 1) || Number(b.number) - Number(a.number));
  return out.slice(0, MAX_LEADS);
}

// What the leads come to: "one" clear place to check, "several" to pick from, or "none".
function verdict(leads) {
  const main = (leads || []).filter(l => !l.side);
  const pool = main.length ? main : (leads || []);
  if (!pool.length) return { result: "none", picks: [] };
  const top = pool.filter(l => RANK[l.how] === RANK[pool[0].how]);
  return top.length === 1 ? { result: "one", picks: top } : { result: "several", picks: top };
}

// ── May a stuck plan be looked at again because of its leads? ──
// Each lead buys one look, once. It doesn't expire and doesn't touch the three looks the
// weaker "looks related" rule has.
const MAX_LEAD_LOOKS = 8;
function newLeads(item, leads) {
  if (!item || item.type !== "email_pdf" || !item.inboxFileId || item.waitingFor) return [];
  if ((item.leadLooks || 0) >= MAX_LEAD_LOOKS) return [];
  const tried = new Set(item.leadsTried || []);
  return (leads || []).filter(l => l.how !== "guess" && !tried.has(l.key));   // its own last guess is not news
}

// ── Is a file sitting on the wrong job? ──
// own = the job it sits on ("#1438"). Says yes only when the name points at another job and
// nothing in it points at its own. A yes sends the PDF to the Routine to open, nothing more.
function wrongPlace(filename, own, cand) {
  const leads = leadsFor({ filename }, cand).filter(l => l.how !== "lot");
  if (!leads.length) return null;
  const recs = records(cand);
  const mine = recs.find(r => r.key === own);
  if (!mine) return null;
  if (leads.some(l => l.key === own || (l.place && l.place === placeOf(mine)))) return null;
  const words = nameWords(filename);
  if ([...mine.words].some(w => words.has(w))) return null;
  return leads.find(l => !l.side) || null;
}

// A first guess at the category from the file's name, for the File it form.
function guessCategory(filename) {
  const s = String(filename || "").replace(/[_-]+/g, " ");
  if (/\bred\s*lines?\b|\bmark\s*ups?\b/i.test(s)) return "redlines";
  if (/\bapplianc|^PL\d{5}\b|\bwolf\b|sub\s*zero|\bmiele\b|\bthermador\b|mountain\s*land/i.test(s)) return "appliance";
  if (/\bcabinet|\bmill\s*work|\bcasework|\bmwc\b/i.test(s)) return "cabinet";
  if (/\bspecs?\b|spec\s*sheet|cut\s*sheet|data\s*sheet|\bfixture|\bschedule\b/i.test(s)) return "specs";
  if (/\bdesign|\bfinish(es)?\b|\binterior|\bselections?\b/i.test(s)) return "design";
  return "plans";
}

module.exports = { leadsFor, verdict, newLeads, wrongPlace, guessCategory, quoteNumbersIn, numbersIn, addressesIn, sideKind, records, digits, MAX_LEAD_LOOKS };
