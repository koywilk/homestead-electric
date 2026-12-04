// punchLevels.js — take a level off a job's punch lists (v725).
//
// WHY THIS EXISTS (Koy 2026-12-02, after tapping an empty "Upper Level" on
// 1482 Still Branch - Sandlin and 1481 Tuhaye Lot 10 and thinking the FieldInk
// rooms had been wiped: "I think we should just add the option to remove it
// altogether.")
// --------------------------------------------------------------------------
// Every punch tree always shows Upper Level, Main Level and Basement, so a
// ranch house shows an empty Upper Level on Rough, Finish and QC forever. Extra
// floors could already be removed; the three standard ones could not.
//
// The standard floor KEYS stay in the trees (normFloor, the QC walk, the
// FieldInk rooms offers, the scramble and the server all expect them), so
// "remove" is ONE job-level list, job.punchLevelsOff = ["upper"], that the
// punch screens skip. Nothing in a punch tree is deleted or rewritten.
//
// THE RULE: a level can only be taken off while it is EMPTY on every list —
// Rough, Finish and Legacy QC punch (no general / hot-check item, no room, no
// floor photo) and the Rough / Finish questions for that floor. A room with no
// items counts as content (FieldInk-sent rooms are real work). At least one
// standard level always stays. "Add Upper Level back" just takes it off the list.
//
// Pure, CommonJS, no requires — the CRA bundle imports it (App.js) and
// scripts/punch-levels-test.js drives the exact file that ships.
"use strict";

const LEVELS = ["upper", "main", "basement"];
const LEVEL_LABELS = { upper: "Upper Level", main: "Main Level", basement: "Basement" };
const TREES = ["roughPunch", "finishPunch", "qcPunch"];
const QUESTIONS = ["roughQuestions", "finishQuestions"];

const arr = (v) => (Array.isArray(v) ? v : []);
const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);

// The levels this job has taken off, cleaned: only standard keys, no repeats,
// and never all three (a bad write can't hide every level).
function levelsOff(job) {
  const raw = arr(job && job.punchLevelsOff).filter((k) => LEVELS.includes(k));
  const out = [...new Set(raw)];
  return out.length >= LEVELS.length ? [] : out;
}

function isLevelOff(job, key) { return levelsOff(job).includes(key); }

// What is on one level, across every list. A legacy floor stored as a bare
// array (old shape) counts its entries as items.
function levelContent(job, key) {
  const c = { items: 0, rooms: 0, photos: 0, questions: 0 };
  if (!job || !LEVELS.includes(key)) return c;
  for (const t of TREES) {
    const fl = isObj(job[t]) ? job[t][key] : undefined;
    if (Array.isArray(fl)) { c.items += fl.length; continue; }
    if (!isObj(fl)) continue;
    c.items += arr(fl.general).length + arr(fl.hotcheck).length;
    c.rooms += arr(fl.rooms).length;
    for (const r of arr(fl.rooms)) c.items += arr(r && r.items).length;
    c.photos += arr(fl.photos).length;
  }
  for (const q of QUESTIONS) {
    const qs = isObj(job[q]) ? job[q][key] : undefined;
    c.questions += arr(qs).length;
  }
  return c;
}

function levelIsEmpty(job, key) {
  const c = levelContent(job, key);
  return c.items + c.rooms + c.photos + c.questions === 0;
}

// Why a level can't come off, in the app's words, or "" when it can.
function removeBlockReason(job, key) {
  if (!LEVELS.includes(key)) return "Only Upper Level, Main Level or Basement can be removed here.";
  if (isLevelOff(job, key)) return LEVEL_LABELS[key] + " is already removed.";
  if (levelsOff(job).length >= LEVELS.length - 1) return "A job keeps at least one level.";
  const c = levelContent(job, key);
  const parts = [];
  if (c.items) parts.push(c.items + (c.items === 1 ? " item" : " items"));
  if (c.rooms) parts.push(c.rooms + (c.rooms === 1 ? " room" : " rooms"));
  if (c.photos) parts.push(c.photos + (c.photos === 1 ? " photo" : " photos"));
  if (c.questions) parts.push(c.questions + (c.questions === 1 ? " question" : " questions"));
  if (parts.length) return LEVEL_LABELS[key] + " still has " + parts.join(", ") + " on this job, so it can't be removed.";
  return "";
}

// The ONE patch Remove writes, or null when it may not (checked against the
// job at tap time, so an item added on another phone since the screen drew
// still blocks it).
function removeLevelPatch(job, key) {
  if (removeBlockReason(job, key)) return null;
  return { punchLevelsOff: [...levelsOff(job), key] };
}

// The ONE patch "Add … back" writes, or null when it isn't off.
function restoreLevelPatch(job, key) {
  if (!isLevelOff(job, key)) return null;
  return { punchLevelsOff: levelsOff(job).filter((k) => k !== key) };
}

module.exports = { LEVELS, LEVEL_LABELS, levelsOff, isLevelOff, levelContent, levelIsEmpty, removeBlockReason, removeLevelPatch, restoreLevelPatch };
