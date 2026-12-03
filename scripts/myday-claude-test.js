// myday-claude-test.js — src/myDayClaude.js (SW v717, My Day's "From Claude" section).
// Flag shapes copied from the live Needs you list on 2026-12-02 (cc_list_flags open).
"use strict";
const M = require("../src/myDayClaude.js");
let fails = 0;
const ok = (c, m) => { if (!c) { fails++; console.error("FAIL " + m); } else console.log("ok   " + m); };

const flags = [
  { id: "flg_a", key: "1481-S29282+S29283", status: "open", jobNo: "1481", jobName: "Tuhaye Lot 10", title: "1481 Tuhaye Lot 10: two Change Order sections in Simpro, none in Command Center", updatedAt: "2026-12-02T20:15:58.038Z" },
  { id: "flg_b", key: "1481-PO7611", status: "open", jobNo: "1481", jobName: "Tuhaye Lot 10", title: "1481 Tuhaye Lot 10: PO 7611 ready at CED will call, crew today", updatedAt: "2026-12-02T13:28:57.572Z" },
  { id: "flg_c", key: "889-rose-inspection-thu-1203", status: "open", jobNo: "889", jobName: "Rose", title: "889 Rose Residence: inspection Thu 12/3, Keegan wants Rose first half Thu, nothing booked", updatedAt: "2026-12-02T14:16:10.201Z" },
  { id: "flg_d", key: "daegan-text-2026-12-02-meetings", status: "open", jobNo: "", jobName: "", title: "Daegan: double morning meetings won't work while he's in Kamas", updatedAt: "2026-12-02T19:42:51.140Z" },
  { id: "flg_e", key: "trever-text-2026-12-01-spinners", status: "open", jobNo: "", jobName: "", title: "Trever: new spinners", updatedAt: "2026-12-02T13:43:47.115Z" },
  { id: "flg_f", key: "myday-need_1796168922223_qoq23", status: "open", jobNo: "1449", jobName: "Wise Flooring - Draper", title: "Justin: 1449 Wise Flooring - Draper needs a temp pedestal", updatedAt: "2026-12-02T13:43:47.115Z" },
  { id: "flg_g", key: "myday-need_1793227260388_dg205", status: "open", jobNo: "", jobName: "", title: "Justin: remove England temp pedestal (was due Nov 9)", updatedAt: "2026-11-13T21:20:51.681Z" },
  { id: "flg_h", key: "1277-pierce-prefoam-1202", status: "answered", jobNo: "1277", jobName: "Pierce Residence", title: "1277 Pierce: answered already", updatedAt: "2026-12-02T20:15:13.731Z" },
  { id: "flg_i", key: "998-heat-tape", status: "failed", jobNo: "#998", jobName: "Forth Residence", title: "998 Forth: heat tape breakers moved to Thu morning", updatedAt: "2026-12-02T20:15:13.731Z" },
  { id: "flg_j", key: "x-by-id", status: "open", jobNo: "", jobId: "job920", jobName: "Mangum Residence", title: "Mangum: no panel label schedule", updatedAt: "2026-12-01T10:00:00.000Z" },
];
const needs = [
  { id: "need_1796168922223_qoq23", status: "open", text: "1449 needs a temp pedestal" },   // open: flag folds onto it
  { id: "need_1793227260388_dg205", status: "done", text: "England temp ped" },               // done: flag still shows
];

const r = M.fromClaudeCards(flags, needs, { jobNoOf: (f) => (f.jobId === "job920" ? "920" : "") });
const keys = r.cards.map(c => c.key);
ok(M.flagNeedId(flags[5]) === "need_1796168922223_qoq23", "myday- key gives the need id");
ok(M.flagNeedId(flags[0]) === "", "other keys give no need id");
ok(r.mirrored["need_1796168922223_qoq23"] && r.mirrored["need_1796168922223_qoq23"].id === "flg_f", "flag on an open My Day task is folded onto that task");
ok(!r.cards.some(c => c.flags.some(f => f.id === "flg_f")), "folded flag is not shown twice");
ok(r.cards.some(c => c.key === "nojob" && c.flags.some(f => f.id === "flg_g")), "flag on a done My Day task still shows (No job card)");
ok(!r.cards.some(c => c.flags.some(f => f.id === "flg_h")), "answered flags are left out");
ok(r.cards.find(c => c.key === "1481").flags.length === 2, "two 1481 flags make one card");
ok(r.cards.find(c => c.key === "1481").flags[0].id === "flg_a", "newest flag first in its card");
ok(keys.includes("998") && r.cards.find(c => c.key === "998").flags[0].id === "flg_i", "#998 normalised and a failed flag stays open");
ok(keys.includes("920"), "job number from the flag's jobId when it has none");
ok(keys[keys.length - 1] === "nojob", "No job card is last");
ok(r.cards.find(c => c.key === "nojob").flags.length === 3, "No job card holds the three no-number flags");
ok(keys[0] === "1481", "card with the newest news first");
ok(r.count === r.cards.length && r.count === 5, "count is one per card (1481, 998, 889, 920, No job)");
ok(M.flagLine(flags[0]) === "Two Change Order sections in Simpro, none in Command Center", "line drops job number and name");
ok(M.flagLine(flags[3]) === flags[3].title, "line keeps a title with no job");
ok(M.flagLine(flags[2]) === "Inspection Thu 12/3, Keegan wants Rose first half Thu, nothing booked", "line drops the job up to the first colon when the name differs");
ok(M.flagLine({ jobNo: "1449", jobName: "Wise Flooring - Draper", title: "Justin: 1449 Wise Flooring - Draper needs a temp pedestal" }).startsWith("Justin: "), "line keeps who asked");
ok(M.fromClaudeCards([], needs).count === 0, "no flags, no cards");
ok(M.isOpenNeed({ id: "n", status: "open" }) && !M.isOpenNeed({ id: "n", status: "done" }) && !M.isOpenNeed({ id: "n", voidedAt: "x" }), "open need test");

if (fails) { console.error(`myday-claude-test: ${fails} failed`); process.exit(1); }
console.log("myday-claude-test: all passed");
