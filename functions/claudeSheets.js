"use strict";
// claudeSheets.js — the Sheets panel in the dashboard's Claude section (SW v718).
// Koy, 2026-12-02: "i dont want everyone able to access my bonus tracker as example", then
// 2026-12-03: "lets just make it so i paste every link i guess and so i can paste nore links in the
// futre without having to update the dashboard and re deploy".
//
// Koy pastes his own links. They are kept in one server-only doc, claude_sheets/koy (firestore.rules
// closes the collection to every browser), and read or changed only through the claudeSheets callable,
// which takes a live admin PIN and then Koy's own record (id "koy"). No link is in the app or this
// repo, so nobody else can find them; each sheet keeps its own Google sharing on top.
// Pure: no Firebase import, so scripts/claude-sheets-test.js runs it under plain node.

const MAX_ITEMS = 200;
const MAX_TITLE = 120;
const MAX_LINK = 600;
const HOSTS = new Set(["docs.google.com", "drive.google.com", "mail.google.com"]);
const ID_RE = /^sh_[a-z0-9]{6,24}$/;

const clean = (v, n) => String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, n);

// A pasted link → its https Google address, or "" when it isn't a Google Docs / Drive / Gmail link.
function cleanLink(raw) {
  const s = String(raw || "").trim();
  if (!s || s.length > MAX_LINK) return "";
  let u;
  try { u = new URL(s); } catch (_) { return ""; }
  if (u.protocol !== "https:" || u.username || u.password || u.port || !HOSTS.has(u.hostname)) return "";
  return u.href;
}

// What kind of file the link opens, from its address (for the row's icon and label).
function kindOf(link) {
  if (/^https:\/\/mail\.google\.com\//.test(link)) return "email";
  if (/\/spreadsheets\//.test(link)) return "sheet";
  if (/\/document\//.test(link)) return "doc";
  if (/\/presentation\//.test(link)) return "slides";
  if (/\/folders\//.test(link)) return "folder";
  return "file";
}
const KIND_NAME = { sheet: "Google Sheet", doc: "Google Doc", slides: "Google Slides", folder: "Drive folder", email: "Gmail", file: "Drive file" };

// The same file twice is one row: compare by Google's file id when the link has one.
function fileKey(link) {
  const m = String(link).match(/\/d\/([A-Za-z0-9_-]{10,})/) || String(link).match(/\/folders\/([A-Za-z0-9_-]{10,})/);
  return m ? m[1] : link;
}

// One pasted line: "Name | link", "Name, link", "Name link" or a bare link.
function parseLine(line) {
  const s = String(line || "").trim();
  if (!s) return null;
  const m = s.match(/https:\/\/\S+/);
  if (!m) return { bad: s.slice(0, 80) };
  const link = cleanLink(m[0].replace(/[),.;]+$/, ""));
  if (!link) return { bad: s.slice(0, 80) };
  const title = clean(s.replace(m[0], "").replace(/^[\s|,:\-]+|[\s|,:\-]+$/g, ""), MAX_TITLE);
  return { link, title };
}

// v727 (Friday strategy meeting, Dec 4): the Sheets tab is on every admin's dashboard, matching Koy's, but his bonus tracker
// and personal sheets stay his. A link is Koy's only when he marked it so ("only": true), or, until he marks it either
// way, when its name says bonus, profit share or personal.
const ONLY_RE = /\b(bonus|profit\s*share|personal|private)\b/i;
const isOnly = (it) => typeof (it && it.only) === "boolean" ? it.only : ONLY_RE.test(String((it && it.title) || ""));
function rowOut(it) { return { id: it.id, title: it.title, link: it.link, kind: kindOf(it.link), addedAt: it.addedAt || "", updatedAt: it.updatedAt || "", only: isOnly(it), onlySet: typeof it.only === "boolean" }; }
function listOf(doc) { return (doc && Array.isArray(doc.items) ? doc.items : []).filter(it => it && ID_RE.test(it.id || "") && cleanLink(it.link)).map(rowOut); }
// What one admin sees: Koy every link; any other admin only the shared ones (never a Koy-only link, not even its name).
function listFor(doc, user) { const all = listOf(doc); return isKoy(user) ? all : all.filter(it => !it.only).map(it => ({ ...it, onlySet: undefined })); }

// add: { text } (one or more lines) and an optional { title } that names a single link.
// Returns { items, added, skipped, bad } or { refused }.
function planAdd(doc, data, nowIso, newId) {
  const items = listOf(doc);
  const lines = String((data && data.text) || "").split(/\r?\n/).slice(0, 100);
  const parsed = lines.map(parseLine).filter(Boolean);
  if (!parsed.length) return { refused: "Paste a Google Sheets, Docs, Drive or Gmail link." };
  const one = parsed.filter(p => !p.bad).length === 1 ? clean(data && data.title, MAX_TITLE) : "";
  const have = new Set(items.map(it => fileKey(it.link)));
  let added = 0, skipped = 0;
  const bad = [];
  for (const p of parsed) {
    if (p.bad) { bad.push(p.bad); continue; }
    const k = fileKey(p.link);
    if (have.has(k)) { skipped++; continue; }
    if (items.length >= MAX_ITEMS) return { refused: `The list holds ${MAX_ITEMS} links. Remove some first.` };
    have.add(k);
    items.push({ id: newId(), title: one || p.title || KIND_NAME[kindOf(p.link)], link: p.link, kind: kindOf(p.link), addedAt: nowIso, updatedAt: nowIso });
    added++;
  }
  if (!added && !skipped) return { refused: "Those aren't Google Sheets, Docs, Drive or Gmail links." };
  return { items, added, skipped, bad };
}

function planRename(doc, data, nowIso) {
  const id = String((data && data.id) || ""), title = clean(data && data.title, MAX_TITLE);
  if (!ID_RE.test(id)) return { refused: "Bad link id." };
  if (!title) return { refused: "Type a name." };
  const items = listOf(doc);
  const it = items.find(x => x.id === id);
  if (!it) return { refused: "That link is gone. Refresh." };
  it.title = title; it.updatedAt = nowIso;
  return { items };
}

// Koy marks a link his alone, or shares it with the other admins.
function planOnly(doc, data, nowIso) {
  const id = String((data && data.id) || "");
  if (!ID_RE.test(id)) return { refused: "Bad link id." };
  const items = listOf(doc);
  const it = items.find(x => x.id === id);
  if (!it) return { refused: "That link is gone. Refresh." };
  it.only = !!(data && data.only); it.onlySet = true; it.updatedAt = nowIso;
  return { items };
}

function planRemove(doc, data) {
  const id = String((data && data.id) || "");
  if (!ID_RE.test(id)) return { refused: "Bad link id." };
  const items = listOf(doc);
  if (!items.some(x => x.id === id)) return { refused: "That link is gone. Refresh." };
  return { items: items.filter(x => x.id !== id) };
}

// Only Koy's own record may change the list (claudeSheets checks the live admin PIN first); v727: any admin may read it.
const isKoy = (user) => !!user && user.id === "koy" && user.active !== false;
const mayUse = isKoy;
const mayRead = (user) => !!user && user.active !== false;

// What is saved: the fields above and nothing else.
const toDoc = (items, nowIso, by) => ({ items: items.map(it => ({ id: it.id, title: it.title, link: it.link, ...(it.onlySet ? { only: !!it.only } : {}), addedAt: it.addedAt || nowIso, updatedAt: it.updatedAt || nowIso })), updatedAt: nowIso, updatedBy: clean(by, 60) });

module.exports = { cleanLink, kindOf, fileKey, parseLine, listOf, listFor, isOnly, planAdd, planRename, planOnly, planRemove, mayUse, mayRead, isKoy, toDoc, MAX_ITEMS, ID_RE };
