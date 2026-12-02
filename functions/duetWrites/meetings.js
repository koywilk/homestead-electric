"use strict";
// meetings.js — Claude adds ONE item to a meeting's running list on the
// Meetings tab (SW v706; first built v676 on the old weekly records).
//
// v706 (Koy 2026-12-02, "Why have we not built that yet?"): since v699 every
// meeting is ONE running list (meeting_items/<id>, functions/meetingItems.js):
// an item stays until someone checks it off at the meeting. Claude's add now
// lands there too, as one new meeting_items doc built by the app's own
// planAdd (same shape, same money rule, same job tag), "Added by Claude",
// via "claude". The old weekly records (meetings/<kind>_<date>) are no longer
// written. `week` is accepted for old callers and ignored: items don't belong
// to a week any more.
//
// Pure: no Firebase import. api.js reads meeting_layouts/<kind> (so renamed
// and added sections count), the open items (so the same words aren't added
// twice) and the named job in ONE transaction, creates the one doc and audits
// it in the same transaction; undo.js marks it removed (the app's own remove)
// while it is still open with the words this call left.
//
// Sections: every section on that meeting's page, by its title on the page
// or its key, all four meetings including the Weekly Scramble (an item no
// longer sticks to every week). A section an admin removed is refused. who /
// due only on Action items. Lead / Foreman / Scramble text with a dollar
// figure or a money word with an amount is refused (foremen, leads and crew
// see the Lead Meeting; the Friday Strategy is owners only).
const RP = require("./reports.js");
const MI = require("../meetingItems.js");
const { matchUserByName } = require("../nameMatch.js");

const MEETING_ACTIONS = ["meeting.addItem"];
const BY = "Claude";
const SAVED_BY = "Duet (Koy)";
// The item's author: Claude, adding as an admin would (every meeting, any section). No byId: only admins
// (and nobody named Claude) can edit or remove it in the app; anyone on the meeting can check it off.
const CLAUDE = { id: "", name: BY, access: "admin", title: "admin", active: true };
const LABEL = { scramble: "Weekly Scramble", lead: "Weekly Lead Meeting", foreman: "Weekly Resi Foreman Meeting", strategy: "Friday Strategy" };
const DOW = { scramble: 2, lead: 3, foreman: 3, strategy: 5 };
const MAX_TEXT = MI.MAX_TEXT;
const ACT_WORDS = ["action", "actions", "action item", "action items", "next steps", "todo", "to do"];

const refuse = (why, status) => ({ refused: why, status: status || 400 });
const pad = (n) => String(n).padStart(2, "0");
const ymdOf = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const parseYmd = (s) => { const m = /^(\d{4})-(\d\d)-(\d\d)$/.exec(String(s || "")); if (!m) return null; const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])); return ymdOf(d) === s ? d : null; };
const addDays = (d, n) => { const x = new Date(d.getTime()); x.setUTCDate(x.getUTCDate() + n); return x; };
// The meeting week runs Monday to Sunday (meetingModel.weekStart); the meeting is that week's dow. Kept for
// the next meeting date in the answer ("on the list for Wed 12/9").
function meetingYmd(anyYmd, kind) {
  const d = parseYmd(anyYmd); if (!d || !DOW[kind]) return "";
  const mon = addDays(d, -((d.getUTCDay() + 6) % 7));
  return ymdOf(addDays(mon, DOW[kind] - 1));
}
// The next time the meeting meets, today included.
function nextMeeting(todayYmd, kind) {
  const m = meetingYmd(todayYmd, kind);
  return m && m < todayYmd ? meetingYmd(ymdOf(addDays(parseYmd(todayYmd), 7)), kind) : m;
}
const norm = (s) => String(s == null ? "" : s).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const line = (v, n) => String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s{2,}/g, " ").trim().slice(0, n);
const firstOf = (n) => String(n || "").trim().split(/\s+/)[0] || "";

function kindOf(v) {
  const k = norm(v).replace(/\s+/g, "");
  if (["lead", "leadmeeting", "weeklyleadmeeting", "leads"].includes(k)) return "lead";
  if (["foreman", "foremanmeeting", "resiforeman", "weeklyresiforemanmeeting", "foremen"].includes(k)) return "foreman";
  if (["strategy", "fridaystrategy", "friday"].includes(k)) return "strategy";
  if (["scramble", "weeklyscramble"].includes(k)) return "scramble";
  return "";
}
const defaultSec = (kind) => (kind === "scramble" ? "general" : "notes");

// The section on the meeting's page (layoutFor: defaults + custom, renamed, minus removed) by title or key.
// → { sec, label } | { removed: title } | null
function secOf(kind, savedLayout, v) {
  const lay = MI.layoutFor(kind, savedLayout, "admin");
  const n = norm(v);
  if (!n) return null;
  const all = lay.secs.map(s => ({ ...s, gone: false })).concat(lay.removed.map(s => ({ ...s, gone: true })));
  const defTitle = (k) => ((MI.DEFAULT_LAYOUT[kind] || []).find(d => d[0] === k) || [])[1] || "";
  let hit = all.find(s => n === norm(s.key) || n === norm(s.title)) || all.find(s => n === norm(defTitle(s.key)));
  if (!hit && ACT_WORDS.includes(n)) hit = all.find(s => s.key === "nextsteps");
  if (!hit && n === "team check" && kind === "foreman") hit = all.find(s => s.key === "notes");   // the old Foreman section, folded into Notes in v699
  if (!hit) return null;
  return hit.gone ? { removed: hit.title } : { sec: hit.key, label: hit.title };
}

// The checks that need no read: meeting, words, who / due shapes, job id shape.
function check(args) {
  const a = args && typeof args === "object" ? args : {};
  const kind = kindOf(a.meeting);
  if (!kind) return refuse("meeting must be lead, foreman, strategy or scramble. Nothing was written.");
  const text = line(a.text, MAX_TEXT);
  if (!text) return refuse("text is empty. Nothing was written.");
  if (String(a.text || "").trim().length > MAX_TEXT) return refuse(`text is over ${MAX_TEXT} characters — one item at a time. Nothing was written.`);
  if (kind !== "strategy" && (RP.hasDollars(text) || RP.moneyText(text))) return refuse(`Foremen, leads and crew see the meetings, so the ${LABEL[kind]} can't carry dollar or cost figures. Take them out (margin % and hours are fine). Nothing was written.`);
  const due = String(a.due || "").trim();
  if (due && !parseYmd(due)) return refuse("due must be a date, YYYY-MM-DD. Nothing was written.");
  const jobId = String(a.jobId || "").trim();
  if (jobId && !/^\d{10,15}$/.test(jobId)) return refuse("jobId must be the job's Command Center id. Nothing was written.");
  return { kind, section: String(a.section || "").trim() || defaultSec(kind), text, due, who: String(a.who || "").trim(), jobId, preview: a.preview === true };
}

// c: check() output; layout: meeting_layouts/<kind> or null; open: that meeting's open items; job: io.getJob() or
// null; ctx: { nowIso, todayYmd, users }; itemId: mi_… → { item, result } | refused
function planAdd(c, layout, open, job, ctx, itemId) {
  if (!MI.ITEM_ID.test(itemId)) return refuse("bad item id");
  if (c.jobId && (!job || job.deleted)) return refuse("That job isn't in Command Center. Nothing was written.", 404);
  const s = secOf(c.kind, layout, c.section);
  if (s && s.removed) return refuse(`${s.removed} was taken off the ${LABEL[c.kind]}. Pick another section. Nothing was written.`);
  if (!s) return refuse(`On the ${LABEL[c.kind]} the sections are: ${MI.layoutFor(c.kind, layout, "admin").secs.map(x => x.title).join(", ")}. Nothing was written.`);
  const isAct = s.sec === "nextsteps";
  if ((c.who || c.due) && !isAct) return refuse(`${c.who ? "who" : "due"} is only for an action item (section Action items). Nothing was written.`);
  let who = "";
  if (c.who) {
    const m = matchUserByName((ctx.users || []).filter(u => u && u.access !== "contractor"), c.who);
    if (!m.user) return refuse(`${c.who} isn't an active name on the Team list. Nothing was written.`, 404);
    if (m.ambiguous) return refuse(`${c.who} matches more than one person on the Team list — use the full name. Nothing was written.`);
    who = m.user.name;
  }
  // Same words already open in that section (anyone's) → not twice.
  if ((open || []).some(x => x && x.kind === c.kind && x.status === "open" && x.sec === s.sec && norm(x.text) === norm(c.text))) {
    return refuse(`“${c.text.slice(0, 80)}” is already open in ${s.label} on the ${LABEL[c.kind]}. Nothing was written.`, 409);
  }
  const p = MI.planAdd({ kind: c.kind, id: itemId, sec: s.sec, text: c.text, jobId: c.jobId, who, due: c.due, via: "claude" }, CLAUDE, job, ctx.nowIso);
  if (p.refused) return refuse(`${p.refused} Nothing was written.`);
  const item = p.item;
  const next = nextMeeting(ctx.todayYmd, c.kind);
  const result = { meeting: LABEL[c.kind], kind: c.kind, section: s.label, sec: s.sec, itemId, text: item.text,
    ...(who ? { who } : {}), ...(c.due ? { due: c.due } : {}), ...(item.jobId ? { jobId: item.jobId, jobNo: item.jobNo, jobName: item.jobName } : {}),
    ...(next ? { nextMeeting: next } : {}),
    shows: `On the Meetings tab, ${LABEL[c.kind]} → ${s.label}, "Added by Claude"${isAct && who ? `, for ${firstOf(who)}` : ""}. It stays until someone checks it off.` };
  return { item, result };
}

module.exports = { MEETING_ACTIONS, LABEL, BY, SAVED_BY, CLAUDE, kindOf, secOf, meetingYmd, nextMeeting, check, planAdd };
