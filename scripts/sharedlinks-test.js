// Dashboard → Shared links — extracts the shipped helpers VERBATIM from src/App.js
// (the Link opens helpers, effectiveShareIds and the Shared links helpers) and
// checks row building, answered counts, the generator line, filter buckets,
// sort order, and that the tab is read-only and batched.
"use strict";
const fs = require("fs"), vm = require("vm"), path = require("path"), assert = require("assert");
const src = fs.readFileSync(path.join(__dirname, "..", "src", "App.js"), "utf8");
const cut = (a, b, what) => {
  const i = src.indexOf(a), j = src.indexOf(b, i + 1);
  if (i < 0 || j < 0) { console.error("sharedlinks-test: markers not found for " + what); process.exit(1); }
  return src.slice(i, j);
};
const linkOpens = cut("// ── Link opens helpers", "// ── end Link opens helpers", "link opens helpers");
const effIds = cut("const effectiveShareIds = ", "const computeEffectiveSharedIds = ", "effectiveShareIds");
const rejected = cut("const gcAnswerRejected = ", "\n};", "gcAnswerRejected") + "\n};\n";
const shared = cut("// ── Shared links helpers", "// ── end Shared links helpers", "shared links helpers");
const ctx = vm.createContext({ URLSearchParams });
vm.runInContext(linkOpens + effIds + rejected + shared + `
this.T = { SL_CHIPS, SL_KIND_LABEL, slJobRows, slAnswerOf, slPendingAnswers, slQuestionAnswers, slGeneratorLine, slLightingLine,
  slIsDone, slBucket, slFilter, slSort, slCounts, slChunks, slBuildRows, slJobNo, odJobNoNum, odByJobNoDesc, slGroupByJob, slGroupSummary };`, ctx);
const T = ctx.T;
const deq = (x, y) => assert.strictEqual(JSON.stringify(x), JSON.stringify(y));
let n = 0; const ok = (m) => { n++; console.log("  ok  " + m); };
console.log("── shared links ──");

const now = new Date(2026, 10, 30, 10, 0).getTime();          // Nov 30 2026, 10:00 local
const iso = (daysAgo, h = 9) => { const d = new Date(now); d.setDate(d.getDate() - daysAgo); d.setHours(h, 0, 0, 0); return d.toISOString(); };
const q = (id, question, extra = {}) => ({ id, question, answer: "", done: false, ...extra });

// ── A job with a named question link, a base question filter, a named punch link, a shared note.
const kweller = {
  id: "j1", name: "Kweller Residence", simproNo: "1406",
  roughQuestions: {
    upper: [q("q1", "Tub filler height?", { done: true, answer: "36", answeredBy: "Haley", answeredVia: "link", answeredAt: iso(1, 14) })],
    main: [q("q2", "Island pendants: how many?"), q("q3", "Pantry light switch side?", { for: "Haley - Design" })],
    basement: [],
  },
  finishQuestions: { upper: [], main: [q("q4", "Bar fridge circuit?", { gcRejected: { answer: "no" } }), q("q5", "Exterior sconce color?")], basement: [] },
  questionShares: [
    { id: "s_haley", name: "Haley - Design", ids: ["q1", "q2", "q4"], createdAt: iso(6) },
    { id: "s_old", name: "  ", ids: [], createdAt: iso(1) },
  ],
  questionsFilter: ["q5"],
  roughPunchShares: [{ id: "s_gc", name: "Brady (GC)", createdAt: iso(2) }],
  finishPunchFilter: null,
  jobNotes: [
    { id: "n1", title: "Gate opener notes", phase: "finish", shareToken: "abc", sharedAt: iso(4) },
    { id: "n2", title: "Revoked", shareToken: null, sharedAt: null },
    { id: "n3", title: "Archived", shareToken: "x", archived: true },
  ],
};
const kwOpens = {
  "questions:s_haley": { opens: 3, firstAt: iso(5), lastAt: iso(1, 13), devices: { d_a: { label: "iPhone · Safari", opens: 3, lastAt: iso(1, 13) } } },
  "roughpunch:s_gc": { opens: 1, firstAt: iso(2), lastAt: iso(2, 11), devices: { d_b: { label: "Mac · Chrome", opens: 1, lastAt: iso(2, 11) } } },
};
// The Haley link answer for q2 is on the side doc, not applied to the job yet; q4's was turned back.
const kwHr = { questionAnswers: { answeredBy: "Haley", answeredAt: iso(0, 8),
  rough: { upper: [{ id: "q1", answer: "36" }], main: [{ id: "q2", answer: "Three" }, { id: "q3", answer: "" }], basement: [] },
  finish: { upper: [], main: [{ id: "q4", answer: "no" }], basement: [] } } };

const kwRows = T.slJobRows(kweller, kwOpens, kwHr, now);
const byKey = Object.fromEntries(kwRows.map(r => [r.key, r]));
deq(kwRows.map(r => r.key), ["questions:s_haley", "questions:s_old", "questions:base", "roughpunch:s_gc", "jobnote:n1"]); ok("rows: named + unnamed question links, filtered base, named punch, shared note only");
const haley = byKey["questions:s_haley"];
assert.strictEqual(haley.jobNo, "1406"); assert.strictEqual(haley.jobName, "Kweller Residence"); ok("row carries job number and name");
assert.strictEqual(haley.typeLabel, "Question link"); assert.strictEqual(haley.sentTo, "Haley - Design"); ok("named link: type in words, sent to the share's name");
assert.strictEqual(byKey["questions:base"].sentTo, "Everyone"); ok("base link is sent to Everyone");
assert.strictEqual(byKey["questions:s_old"].sentTo, "Unnamed link"); ok("blank share name reads Unnamed link");
deq(haley.answers.list.map(x => x.id), ["q1", "q2", "q3", "q4"]); ok("named link questions = picks + its For: name (effectiveShareIds)");
assert.strictEqual(haley.answers.total, 4); assert.strictEqual(haley.answers.answered, 2); ok("answered count: done on the job + link answer not applied yet; turned-back answer not counted");
const a1 = haley.answers.list[0], a2 = haley.answers.list[1], a4 = haley.answers.list[3];
deq([a1.by, a1.via, a1.pending || false], ["Haley", "link", false]); ok("done question keeps its own answeredBy / via");
deq([a2.answered, a2.by, a2.via, a2.pending], [true, "Haley", "link", true]); ok("pending side-doc answer: batch name, flagged pending");
assert.strictEqual(a4.answered, false); ok("gcRejected question with a side-doc answer stays unanswered");
// A draft (autosave) leaves answeredAt as it was: not an answer yet.
const draftHr = { questionAnswers: { ...kwHr.questionAnswers, answeredBy: "Haley - Design", answeredAt: null } };
const draft = T.slJobRows(kweller, kwOpens, draftHr, now).find(r => r.key === "questions:s_haley");
assert.strictEqual(draft.answers.answered, 1); assert.strictEqual(draft.answers.list[1].answered, false); ok("unsubmitted draft on the link is not counted as answered");
// The office turned back "no"; the recipient then submits "yes": a new answer counts.
const reHr = { questionAnswers: { ...kwHr.questionAnswers, finish: { upper: [], main: [{ id: "q4", answer: "yes" }], basement: [] } } };
const re = T.slJobRows(kweller, kwOpens, reHr, now).find(r => r.key === "questions:s_haley");
assert.strictEqual(re.answers.list[3].answered, true); assert.strictEqual(re.answers.answered, 3); ok("a different answer after a turn-back counts (gcAnswerRejected rule)");
deq(byKey["questions:base"].answers.list.map(x => x.id), ["q5"]); ok("base link with a saved filter counts only the filtered questions");
assert.strictEqual(byKey["questions:s_haley"].tab, "Questions"); assert.strictEqual(byKey["roughpunch:s_gc"].tab, "Rough"); assert.strictEqual(byKey["jobnote:n1"].tab, "Finish"); ok("tap opens the tab that holds the link list");
assert.strictEqual(byKey["jobnote:n1"].typeLabel, "Job note link · Gate opener notes"); assert.strictEqual(byKey["jobnote:n1"].createdAt, kweller.jobNotes[0].sharedAt); ok("job note: titled, dated by sharedAt");
assert.strictEqual(byKey["roughpunch:s_gc"].answers, null); ok("punch link is view only");

// ── Base question link with no filter but opened: counts every question.
const open1 = { "questions:base": { opens: 1, lastAt: iso(0, 7), devices: {} } };
const baseAll = T.slJobRows({ ...kweller, questionShares: [], questionsFilter: null, roughPunchShares: [], jobNotes: [] }, open1, null, now);
deq(baseAll.map(r => r.key), ["questions:base"]); assert.strictEqual(baseAll[0].answers.total, 5); ok("opened base link with no filter covers every question");
deq(T.slJobRows({ ...kweller, questionShares: [], questionsFilter: [], roughPunchShares: [], jobNotes: [] }, {}, null, now), []); ok("no shares, empty filter, no opens: no rows");

// ── Generator link.
deq(T.slGeneratorLine({ submitted: true, signature: "Dana Miller", submittedAt: new Date(2026, 10, 3, 15).toISOString() }), { kind: "line", done: true, text: "Submitted by Dana Miller on Nov 3" }); ok("generator submitted line");
deq(T.slGeneratorLine({ submitted: true, signature: "Dana", submittedAt: null, signedDate: "11/03/2026" }), { kind: "line", done: true, text: "Submitted by Dana on 11/03/2026" }); ok("falls back to the signed date");
deq(T.slGeneratorLine({ submitted: false, signature: "", sentAt: iso(2) }), { kind: "line", done: false, text: "Not submitted" }); ok("sent, not submitted");
deq(T.slGeneratorLine(null), { kind: "line", done: false, text: "Not submitted" }); ok("no side doc: not submitted");
assert.strictEqual(T.slGeneratorLine({ submitted: true, signature: "  " }).done, false); ok("submitted with a blank signature is not counted");
const miller = { id: "j2", name: "Miller", number: "1390" };
const genLate = T.slJobRows(miller, {}, { sentAt: iso(5), submitted: false }, now);
deq(genLate.map(r => r.key), ["homeowner:base"]); assert.strictEqual(genLate[0].open.state, "late"); assert.strictEqual(T.slBucket(genLate[0]), "late"); ok("generator sent 5 days ago, never opened: red");
assert.strictEqual(genLate[0].jobNo, "1390"); ok("job number falls back to number");
const genDone = T.slJobRows(miller, { "homeowner:base": { opens: 2, lastAt: iso(3), devices: { a: {}, b: {} } } }, { sentAt: iso(9), submitted: true, signature: "Dana", submittedAt: iso(3) }, now);
assert.strictEqual(T.slBucket(genDone[0]), "done"); ok("submitted generator link is Done");
const genFresh = T.slJobRows(miller, {}, { sentAt: iso(1), submitted: false }, now);
assert.strictEqual(T.slBucket(genFresh[0]), "other"); ok("sent yesterday, not opened: All only");
// The question share page also stamps submittedAt on the side doc; that alone is not a generator send.
deq(T.slJobRows(miller, {}, { submittedAt: iso(2), questionAnswers: {} }, now), []); ok("question-link submittedAt alone does not list a generator link");

// ── Lighting, view-only kinds, QC punch.
const lit = T.slJobRows({ id: "j3", name: "Pierce" }, {}, { lightingCollab: { submittedBy: "Tech Lighting – Sam" } }, now);
deq(lit.map(r => [r.key, r.answers.text]), [["lighting:base", "Filled in by Tech Lighting – Sam"]]); assert.strictEqual(T.slBucket(lit[0]), "done"); ok("lighting collab submittedBy shows and is Done");
const litOpen = T.slJobRows({ id: "j3", name: "Pierce" }, { "lighting:base": { opens: 1, lastAt: iso(1), devices: {} } }, { lightingCollab: { submittedBy: "" } }, now);
assert.strictEqual(litOpen[0].answers.text, "Not filled in yet"); assert.strictEqual(T.slBucket(litOpen[0]), "waiting"); ok("opened lighting link, nobody named: opened, not answered");
const vo = T.slJobRows({ id: "j4", name: "Ashcraft" }, { "homeruns:base": { opens: 1, lastAt: iso(0), devices: {} }, "loads:base": { opens: 2, lastAt: iso(8), devices: {} }, "lutronshare:base": { opens: 1, lastAt: iso(2), devices: {} }, "qcpunch:base": { opens: 1, lastAt: iso(1), devices: {} }, "gcportal:base": { opens: 9, lastAt: iso(0) } }, null, now);
deq(vo.map(r => r.key), ["qcpunch:base", "homeruns:base", "loads:base", "lutronshare:base"]); ok("view-only kinds listed only once opened; untracked kinds never listed");
assert.ok(vo.every(r => T.slBucket(r) === "done" && r.answers === null)); ok("opened view-only link is Done, shows View only");
deq(vo.map(r => r.typeLabel), ["QC punch link", "Home runs live view", "Panelized loads link", "Lutron plan changes link"]); ok("link types in plain words");

// ── Buckets on question links.
const qJob = (shareAt, opened, doneIds) => ({ id: "j5", name: "Koplin",
  roughQuestions: { upper: [q("a", "A", doneIds.includes("a") ? { done: true } : {}), q("b", "B", doneIds.includes("b") ? { done: true } : {})], main: [], basement: [] },
  questionShares: [{ id: "s1", name: "GC", ids: ["a", "b"], createdAt: shareAt }] });
const bucketOf = (shareAt, opens, doneIds) => T.slBucket(T.slJobRows(qJob(shareAt, opens, doneIds), opens ? { "questions:s1": { opens: 1, lastAt: iso(1), devices: {} } } : {}, null, now)[0]);
assert.strictEqual(bucketOf(iso(4), false, []), "late"); ok("named link, 4 days, never opened: Not opened 3+ days");
assert.strictEqual(bucketOf(iso(4), true, ["a"]), "waiting"); ok("opened, 1 of 2 answered: Opened, not answered");
assert.strictEqual(bucketOf(iso(4), true, ["a", "b"]), "done"); ok("all answered: Done");
assert.strictEqual(bucketOf(iso(4), false, ["a", "b"]), "done"); ok("all answered in the app, link never opened: Done, not red");
assert.strictEqual(bucketOf(iso(1), false, []), "other"); ok("sent yesterday: All only");
assert.strictEqual(bucketOf("2026-09-01T09:00:00.000Z", false, []), "other"); ok("sent before tracking started: never red");
const emptyLink = T.slJobRows({ id: "j6", name: "Forth", questionShares: [{ id: "s9", name: "Owner", ids: [], createdAt: iso(5) }] }, { "questions:s9": { opens: 1, lastAt: iso(1), devices: {} } }, null, now)[0];
assert.strictEqual(emptyLink.answers.total, 0); assert.strictEqual(T.slBucket(emptyLink), "done"); ok("opened link with no questions on it is Done, not waiting");

// ── Filter, counts, sort.
const mk = (id, state, lastAt, createdAt, opens, kind = "homeruns", answers = null) => ({ id, jobName: id, typeLabel: kind, sentTo: "Everyone", kind, lastAt, createdAt, answers, open: { state, opens } });
const rows = [
  mk("opened-new", "on", iso(0), null, 1),
  mk("late-young", "late", "", iso(4), 0, "questions", { kind: "count", total: 2, answered: 0, list: [] }),
  mk("waiting-old", "once", iso(6), iso(9), 1, "questions", { kind: "count", total: 2, answered: 1, list: [] }),
  mk("late-old", "late", "", iso(10), 0, "homeowner", { kind: "line", done: false, text: "Not submitted" }),
  mk("fresh", "none", "", iso(1), 0, "questions", { kind: "count", total: 1, answered: 0, list: [] }),
];
deq(T.slSort(rows).map(r => r.id), ["late-old", "late-young", "waiting-old", "opened-new", "fresh"]); ok("sort: red first (oldest sent first), then oldest last-opened, never-opened last");
deq(T.slFilter(rows, "late").map(r => r.id), ["late-young", "late-old"]); ok("filter Not opened 3+ days");
deq(T.slFilter(rows, "waiting").map(r => r.id), ["waiting-old"]); ok("filter Opened, not answered");
deq(T.slFilter(rows, "done").map(r => r.id), ["opened-new"]); ok("filter Done");
assert.strictEqual(T.slFilter(rows, "all").length, 5); ok("filter All keeps every row");
deq(T.slCounts(rows), { late: 2, waiting: 1, done: 1, other: 1, all: 5 }); ok("chip counts");
deq(T.SL_CHIPS.map(c => c[1]), ["Not opened 3+ days", "Opened, not answered", "Done", "All"]); ok("chip labels and order");

// ── Batching + build.
deq(T.slChunks(Array.from({ length: 65 }, (_, i) => i)).map(c => c.length), [30, 30, 5]); ok("ids read in chunks of 30");
deq(T.slChunks([]), []); ok("no jobs: no reads");
const built = T.slBuildRows([kweller, miller, { id: "j9", name: "Not read yet", questionShares: [{ id: "s", name: "X", ids: [], createdAt: iso(9) }] }],
  { j1: kwOpens, j2: {} }, { j1: kwHr, j2: { sentAt: iso(5) } }, now);
assert.ok(!built.some(r => r.jobId === "j9")); ok("a job missing from the read is left out, never shown as Not opened");
assert.strictEqual(built[0].key, "homeowner:base"); assert.strictEqual(built[0].jobId, "j2"); ok("build sorts across jobs: the red generator link first");
deq(T.slBuildRows([kweller], null, null, now), []); ok("nothing read yet: no rows");

// ── Grouped by job: highest job number (newest) first, every job folded.
assert.strictEqual(T.odJobNoNum("1406"), 1406); assert.strictEqual(T.odJobNoNum("#889"), 889); assert.strictEqual(T.odJobNoNum(""), -1); assert.strictEqual(T.odJobNoNum(null), -1); ok("job number read as a number (# and blanks handled)");
const gRow = (jobId, jobNo, jobName, id, state, opens, lastAt, createdAt) => ({ id, jobId, job: { id: jobId }, jobNo, jobName, typeLabel: id, sentTo: "Everyone", kind: "homeruns", lastAt, createdAt, answers: null, open: { state, opens } });
const grows = [
  gRow("a", "889", "Rose", "a1", "on", 1, iso(0), null),
  gRow("b", "1406", "Barry", "b1", "on", 1, iso(2), null),
  gRow("c", "", "No number job", "c1", "on", 1, iso(1), null),
  gRow("b", "1406", "Barry", "b2", "late", 0, "", iso(5)),
  gRow("d", "1443", "Koplin", "d1", "on", 1, iso(3), null),
  gRow("e", "99", "Old job", "e1", "on", 1, iso(3), null),
];
const groups = T.slGroupByJob(grows);
deq(groups.map(g => g.jobNo || "none"), ["1443", "1406", "889", "99", "none"]); ok("jobs sort by number, highest at the top (numeric, not text); no number at the bottom");
deq(groups[1].rows.map(r => r.id), ["b2", "b1"]); ok("inside a job the red link comes first");
deq([groups[1].late, groups[1].done, groups[1].rows.length], [1, 1, 2]); ok("job group counts its buckets");
assert.strictEqual(T.slGroupSummary(groups[1]), "2 links · 1 not opened 3+ days · 1 done"); assert.strictEqual(T.slGroupSummary(groups[0]), "1 link · 1 done"); ok("folded job line says what is inside");
assert.ok(T.odByJobNoDesc("1500", "A", "1499", "B") < 0 && T.odByJobNoDesc("", "A", "2", "B") > 0 && T.odByJobNoDesc("7", "Alpha", "7", "Beta") < 0); ok("job-number comparator: higher first, blank last, ties by name");

// ── Wiring: read-only, batched, in prebuild, on the dashboard.
const comp = cut("function OdSharedLinks(", "\n// Who usage is counted for", "OdSharedLinks");
assert.ok(!/\b(setDoc|updateDoc|deleteDoc|addDoc|runTransaction|writeBatch|saveHomeownerRequest)\s*\(/.test(comp + shared), "Shared links must not write"); ok("no writes anywhere in the section");
assert.ok(!/onSnapshot\s*\(|useLinkOpens\s*\(/.test(comp + shared), "no per-job listeners"); ok("no live listener per job");
assert.ok(/where\(documentId\(\), "in", ch\)/.test(comp) && /slChunks\(want, 30\)/.test(comp), "batched documentId() in reads"); ok("reads are documentId() in, chunks of 30");
assert.ok(comp.includes('readAll("link_opens")') && comp.includes('readAll("homeowner_requests")')); ok("reads link_opens and homeowner_requests");
assert.ok(/import \{[^}]*\bdocumentId\b[^}]*\} from "firebase\/firestore"/.test(src)); ok("documentId is imported");
assert.ok(!/odMoney|moneyOf|billedPct|simTotals|\bMargin\b|\$\d/.test(comp + shared)); ok("no dollar or margin figures in the section");
assert.ok(/\["links","Shared links"\]/.test(src) && /tab === "links"\) \{\s*\n[^\n]*\n\s*main = <OdSharedLinks jobs=\{d\.active\}/.test(src)); ok("Shared links tab on the dashboard, fed the active jobs");
assert.ok(comp.includes('tone="blue"') && /LINK_OPEN_DOT_BLUE = \{ on: OD_B, once: OD_SLATE, late: C\.red \}/.test(src)); ok("opens line in the blue family; red only for the 3+ day flag");
assert.ok(/const \[openJobs, setOpenJobs\] = useState\(\(\) => new Set\(\)\)/.test(comp) && comp.includes("const groups = slGroupByJob(shown)") && /open \? g\.rows\.map/.test(comp)); ok("Shared links: one fold per job, all folded when the tab opens");
assert.ok(/const \[repJobOpen, setRepJobOpen\] = useState\(\(\) => new Set\(\)\)/.test(src) && src.includes("repJobs.sort((a, b) => odByJobNoDesc(a.no, a.label, b.no, b.label))") && /open \? g\.types\.map/.test(src)); ok("Claude tab Reports: one fold per job, folded, highest job number first");
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
assert.ok(pkg.scripts.prebuild.includes("node scripts/sharedlinks-test.js")); ok("wired into prebuild");

console.log(`sharedlinks-test: ${n} checks passed`);
