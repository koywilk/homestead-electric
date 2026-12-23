// GC notify email-composition tests — run: node scripts/gcnotify-test.js
"use strict";
const N = require("../functions/gcNotify.js");

let failures = 0;
function t(name, cond, detail) {
  if (cond) console.log("  ok  " + name);
  else { failures++; console.error("  FAIL " + name + (detail ? " — " + detail : "")); }
}

// Projected jobs (shape = gcPortal.projectJobForPortal output)
const JOBS = [
  { id: "1", name: "Rose Residence", quickJob: false,
    rough: { stage: "60%", status: "inprogress", inspection: "pass" },
    finish: { stage: "0%", status: "" },
    questions: { byFor: [{ who: "Haley", openCount: 2, items: [] }] },
    returnTrips: [{ id: "rt1", needsSchedule: true, signedOff: false, scope: "outlets for cabinets" }],
    changeOrders: { count: 2, open: 1 } },
  { id: "2", name: "Done House", quickJob: false,
    rough: { stage: "100%", status: "complete" }, finish: { stage: "100%", status: "complete" },
    questions: { byFor: [] }, returnTrips: [], changeOrders: { count: 0, open: 0 } },
];

console.log("escaping (XSS-safe email):");
t("esc neutralizes markup", N.esc('<img src=x onerror=alert(1)>"') === "&lt;img src=x onerror=alert(1)&gt;&quot;");
t("accentOf validates hex", N.accentOf("#4A5D3A") === "#4A5D3A" && N.accentOf("red") === "#3B5BA5" && N.accentOf("javascript:") === "#3B5BA5");

console.log("digest:");
const d = N.digestSections(JOBS);
t("only active jobs counted", d.activeCount === 1, "activeCount=" + d.activeCount);
t("has content", d.hasContent === true);
t("waiting rollup counts questions+RT+CO", d.waitingCount === 3, "waitingCount=" + d.waitingCount);
t("standing section names the job", d.sectionsHtml.includes("Rose Residence"));
t("completed job excluded from standing", !d.sectionsHtml.includes("Done House"));
t("summary line", /1 active job/.test(d.summary) && /3 items waiting/.test(d.summary), d.summary);
const empty = N.digestSections([{ id: "x", name: "C", rough: { stage: "100%", status: "complete" }, finish: { stage: "100%", status: "complete" } }]);
t("all-complete → no content (no-email night)", empty.hasContent === false);

console.log("digest with v5 change-order counts (v737):");
{
  const P = require("../functions/gcPortal.js");
  const co = P.changeOrderCounts([{ coStatus: "pending" }, { coStatus: "approved" }, { coStatus: "scheduled" }, { coStatus: "needs_sending" }, { coStatus: "completed" }]);
  const j5 = [{ ...JOBS[0], questions: { byFor: [] }, returnTrips: [], changeOrders: co }];
  const d5 = N.digestSections(j5);
  t("only the one waiting on the GC (pending) is 'awaiting your OK'", d5.waitingCount === 1 && /1 change order awaiting your OK/.test(d5.sectionsHtml), d5.sectionsHtml);
  const none = N.digestSections([{ ...j5[0], changeOrders: P.changeOrderCounts([{ coStatus: "approved" }, { coStatus: "needs_sending" }]) }]);
  t("approved / not-sent COs never ask the GC for an OK", none.waitingCount === 0 && !/awaiting your OK/.test(none.sectionsHtml));
}

console.log("isComplete:");
t("quick job complete on invoice", N.isComplete({ quickJob: true, quickJobStatus: "invoice", rough: {}, finish: {} }) === true);
t("full job needs both phases", N.isComplete({ rough: { stage: "100%" }, finish: { stage: "0%" } }) === false);

console.log("instant triggers:");
const sch = N.instantContent("schedule", { jobName: "Rose", what: "Finish start", date: "Sep 8" });
t("schedule subject+body", /Rose — new date/.test(sch.subject) && sch.sectionsHtml.includes("Sep 8"));
const insFail = N.instantContent("inspection", { jobName: "Rose", phase: "Rough", result: "fail", fix: "fix crew Wed" });
t("failed inspection → corrections subject", /needs corrections/.test(insFail.subject) && insFail.sectionsHtml.includes("fix crew Wed"));
const insPass = N.instantContent("inspection", { jobName: "Rose", phase: "Rough", result: "pass" });
t("passed inspection subject", /passed/.test(insPass.subject));
t("instant escapes job name in HTML body", N.instantContent("added", { jobName: '<b>x</b>' }).sectionsHtml.includes("&lt;b&gt;x&lt;/b&gt;"));
t("subject stays plain text (no double-escape)", N.instantContent("schedule", { jobName: "Smith & Sons", what: "Finish start", date: "Sep 8" }).subject === "Smith & Sons — new date", N.instantContent("schedule", { jobName: "Smith & Sons" }).subject);
t("esc'd title renders single-escaped in email body", (() => {
  const html = N.renderGcEmail({ gcLabel: "X", accent: "#3B5BA5", title: "Smith & Sons — new date", sectionsHtml: "", portalUrl: "https://x" });
  return html.includes("Smith &amp; Sons") && !html.includes("&amp;amp;");
})());
t("TEXT_ALLOWED = only 3 interrupt triggers", N.TEXT_ALLOWED.has("schedule") && N.TEXT_ALLOWED.has("inspection") && N.TEXT_ALLOWED.has("milestone") && !N.TEXT_ALLOWED.has("needs") && !N.TEXT_ALLOWED.has("matterport"));

console.log("full email render:");
const html = N.renderGcEmail({ gcLabel: "Robison", accent: "#4A5D3A", title: "Tonight's update", intro: "Here's where things stand.", sectionsHtml: d.sectionsHtml, portalUrl: "https://x/?gcportal=tok" });
t("renders accent header", html.includes("#4A5D3A") && html.includes("Robison"));
t("portal link appears twice (top+bottom)", (html.match(/gcportal=tok/g) || []).length >= 2, "count=" + ((html.match(/gcportal=tok/g) || []).length));
t("built-in-house provenance present", html.includes("built in-house") || html.toLowerCase().includes("built in-house"));

console.log("trigger detection (raw before/after diff):");
t("schedule date change fires", (() => {
  const tr = N.detectTriggers({ name: "Rose", finishStart: "Sep 1" }, { name: "Rose", finishStart: "Sep 8" });
  return tr.some((x) => x.type === "schedule" && x.payload.date === "Sep 8");
})());
t("inspection result fires once entered", (() => {
  const tr = N.detectTriggers({ name: "Rose", roughInspectionResult: "" }, { name: "Rose", roughInspectionResult: "pass" });
  return tr.some((x) => x.type === "inspection" && x.payload.result === "pass");
})());
t("a repeat fail fires when only the attempts list grows", (() => {
  const tr = N.detectTriggers(
    { name: "Rose", finalInspectionResult: "fail", finalInspectionAttempts: [{ result: "fail" }] },
    { name: "Rose", finalInspectionResult: "fail", finalInspectionAttempts: [{ result: "fail" }, { result: "fail", repeat: true }] });
  return tr.filter((x) => x.type === "inspection").length === 1 && tr.some((x) => x.payload.phase === "Final" && x.payload.result === "fail");
})());
t("a first fail fires once, not twice", (() => {
  const tr = N.detectTriggers(
    { name: "Rose", roughInspectionResult: "", roughInspectionAttempts: [] },
    { name: "Rose", roughInspectionResult: "fail", roughInspectionAttempts: [{ result: "fail" }] });
  return tr.filter((x) => x.type === "inspection").length === 1;
})());
t("v800: a first fail logged with Don't email the GC sends no GC email", (() => {
  const tr = N.detectTriggers(
    { name: "Rose", roughInspectionResult: "", roughInspectionAttempts: [{ id: "a1", result: "pass" }] },
    { name: "Rose", roughInspectionResult: "fail", roughInspectionAttempts: [{ id: "a1", result: "pass" }, { id: "a2", result: "fail", noGcEmail: true }] });
  return !tr.some((x) => x.type === "inspection");
})());
t("v800: a pass corrected to a quiet fail the same day (replaced attempt) stays quiet", (() => {
  const tr = N.detectTriggers(
    { name: "Rose", finalInspectionResult: "pass", finalInspectionAttempts: [{ id: "a1", result: "pass" }] },
    { name: "Rose", finalInspectionResult: "fail", finalInspectionAttempts: [{ id: "a2", result: "fail", noGcEmail: true }] });
  return !tr.some((x) => x.type === "inspection");
})());
t("v800: a quiet Failed again sends no GC email", (() => {
  const tr = N.detectTriggers(
    { name: "Rose", finalInspectionResult: "fail", finalInspectionAttempts: [{ id: "a1", result: "fail" }] },
    { name: "Rose", finalInspectionResult: "fail", finalInspectionAttempts: [{ id: "a1", result: "fail" }, { id: "a2", result: "fail", repeat: true, noGcEmail: true }] });
  return !tr.some((x) => x.type === "inspection");
})());
t("v800: an unmarked Failed again still emails", (() => {
  const tr = N.detectTriggers(
    { name: "Rose", finalInspectionResult: "fail", finalInspectionAttempts: [{ id: "a1", result: "fail", noGcEmail: true }] },
    { name: "Rose", finalInspectionResult: "fail", finalInspectionAttempts: [{ id: "a1", result: "fail", noGcEmail: true }, { id: "a2", result: "fail", repeat: true }] });
  return tr.filter((x) => x.type === "inspection").length === 1;
})());
t("v800: a fail with no new attempt still emails (connector field write)", (() => {
  const tr = N.detectTriggers({ name: "Rose", roughInspectionResult: "" }, { name: "Rose", roughInspectionResult: "fail" });
  return tr.filter((x) => x.type === "inspection").length === 1;
})());
t("v800: a quiet rough fail leaves the final's pass email alone", (() => {
  const tr = N.detectTriggers(
    { name: "Rose", roughInspectionResult: "", finalInspectionResult: "", roughInspectionAttempts: [], finalInspectionAttempts: [] },
    { name: "Rose", roughInspectionResult: "fail", finalInspectionResult: "pass", roughInspectionAttempts: [{ id: "r1", result: "fail", noGcEmail: true }], finalInspectionAttempts: [{ id: "f1", result: "pass" }] });
  const ins = tr.filter((x) => x.type === "inspection");
  return ins.length === 1 && ins[0].payload.phase === "Final";
})());
t("editing a failed job with no new attempt stays quiet", (() => {
  const atts = [{ result: "fail" }];
  const tr = N.detectTriggers({ name: "Rose", roughInspectionResult: "fail", roughInspectionAttempts: atts }, { name: "Rose", roughInspectionResult: "fail", roughInspectionAttempts: atts });
  return !tr.some((x) => x.type === "inspection");
})());
t("rough-complete milestone fires on 100%", (() => {
  const tr = N.detectTriggers({ name: "R", roughStage: "80%" }, { name: "R", roughStage: "100%" });
  return tr.some((x) => x.type === "milestone" && /Rough complete/.test(x.payload.label));
})());
t("house-hot milestone fires", (() => {
  const tr = N.detectTriggers({ name: "R", isHot: false }, { name: "R", isHot: true });
  return tr.some((x) => x.type === "milestone" && /hot/i.test(x.payload.label));
})());
t("matterport-ready fires when link appears", (() => {
  const tr = N.detectTriggers({ name: "R" }, { name: "R", matterportLink: "https://my.matterport.com/x" });
  return tr.some((x) => x.type === "matterport");
})());
t("v440: matterport-ready suppressed when Matterport hidden in Job Sections", (() => {
  const tr = N.detectTriggers({ name: "R" }, { name: "R", matterportLink: "https://my.matterport.com/x", hiddenSections: { matterport: true } });
  return !tr.some((x) => x.type === "matterport");
})());
t("return-trip scheduled fires false→true", (() => {
  const tr = N.detectTriggers({ name: "R", returnTrips: [{ id: "1", rtScheduled: false }] }, { name: "R", returnTrips: [{ id: "1", rtScheduled: true, scheduledDate: "7/22" }] });
  return tr.some((x) => x.type === "returntrip" && x.payload.date === "7/22");
})());
t("no change → no triggers", N.detectTriggers({ name: "R", roughStage: "60%" }, { name: "R", roughStage: "60%" }).length === 0);
t("detection payload never carries notes/financials", (() => {
  const tr = N.detectTriggers({ name: "R", finishStart: "a" }, { name: "R", finishStart: "b", roughNotes: "SECRET", simproMargin: 42 });
  return JSON.stringify(tr).indexOf("SECRET") === -1 && JSON.stringify(tr).indexOf("42") === -1;
})());

console.log("contact routing:");
// Phase 0: routing keys off contact ID, not name — fixtures below use ids
// exactly like normalizeGcContacts() would stamp onto a real contact.
const LINK = { contacts: [
  { id: "c_austin", name: "Austin", email: true }, { id: "c_bex", name: "Bex", email: true },
  { id: "c_owner", name: "Owner", email: true }, { id: "c_textonly", name: "TextOnly", email: false },
], supersByJob: { jobA: ["c_austin"], jobB: ["c_bex"] } };
t("assigned super gets their job", N.emailRecipients(LINK, "jobA").some((c) => c.name === "Austin"));
t("other-job super excluded", !N.emailRecipients(LINK, "jobA").some((c) => c.name === "Bex"));
t("unassigned contact gets everything", N.emailRecipients(LINK, "jobA").some((c) => c.name === "Owner"));
t("email:false excluded", !N.emailRecipients(LINK, "jobA").some((c) => c.name === "TextOnly"));
// Regression guard for the Phase 0 fix itself: renaming a contact (same id,
// different display name) must NOT orphan their job assignment or routing —
// this is exactly the bug that existed when matching was done by raw name.
const RENAMED_LINK = { contacts: [
  { id: "c_austin", name: "Austin B. Smith (was just Austin)", email: true },
], supersByJob: { jobA: ["c_austin"] } };
t("renaming a contact doesn't orphan their assignment (matched by id)",
  N.emailRecipients(RENAMED_LINK, "jobA").some((c) => c.id === "c_austin"));

console.log("quiet hours:");
t("9pm–7am is quiet", N.inQuietHours(22) && N.inQuietHours(3) && N.inQuietHours(6));
t("daytime not quiet", !N.inQuietHours(8) && !N.inQuietHours(20));

console.log("svix webhook signature (Resend bounce webhook):");
{
  const { createHmac, randomBytes } = require("crypto");
  const rawSecret = randomBytes(24);
  const secret = "whsec_" + rawSecret.toString("base64");
  const msgId = "msg_test123";
  const body = JSON.stringify({ type: "email.bounced", data: { to: ["gc@example.com"] } });
  const now = Date.now();
  const ts = String(Math.floor(now / 1000));
  const sig = createHmac("sha256", rawSecret).update(msgId + "." + ts + "." + body).digest("base64");
  t("valid signature passes", N.verifySvixSignature(secret, msgId, ts, body, "v1," + sig, now));
  t("multiple entries: any valid one passes (secret rotation)",
    N.verifySvixSignature(secret, msgId, ts, body, "v1,AAAAinvalid v1," + sig, now));
  t("tampered body fails", !N.verifySvixSignature(secret, msgId, ts, body + "x", "v1," + sig, now));
  t("wrong secret fails", !N.verifySvixSignature("whsec_" + randomBytes(24).toString("base64"), msgId, ts, body, "v1," + sig, now));
  t("stale timestamp fails (replay guard)", !N.verifySvixSignature(secret, msgId, String(Math.floor(now / 1000) - 3600), body,
    "v1," + createHmac("sha256", rawSecret).update(msgId + "." + String(Math.floor(now / 1000) - 3600) + "." + body).digest("base64"), now));
  t("missing header fails closed", !N.verifySvixSignature(secret, msgId, ts, body, "", now));
  t("non-v1 scheme entries ignored", !N.verifySvixSignature(secret, msgId, ts, body, "v2," + sig, now));
}

// quietSchedule: an estimated start saved quietly skips the GC's schedule email for that one write only
{
  t("quiet write: the mark is this write's own tab and the stamp changed", N.quietSchedule({ w: "1.a", tab: "x" }, { w: "1.b", tab: "duet-1234", gc_quiet: "duet-1234" }));
  t("a later write by anyone: the old mark no longer matches the tab", !N.quietSchedule({ w: "1.b", tab: "duet-1234", gc_quiet: "duet-1234" }, { w: "1.c", tab: "phone-9", gc_quiet: "duet-1234" }));
  t("no mark: not quiet", !N.quietSchedule({ w: "1.a" }, { w: "1.b", tab: "duet-1" }));
  t("same stamp (not a new write): not quiet", !N.quietSchedule({ w: "1.b", tab: "duet-1", gc_quiet: "duet-1" }, { w: "1.b", tab: "duet-1", gc_quiet: "duet-1" }));
  t("a non-string mark is ignored", !N.quietSchedule({ w: "1.a" }, { w: "1.b", tab: true, gc_quiet: true }));
}

console.log("digest as the builder's daily reason to open the portal (v755):");
{
  const link = { label: "Robison Build Co", contacts: [{ name: "Jordan Pratt" }],
    requestStatuses: {
      r1: { jobId: "J1", itemId: "rt1", type: "date", status: "new", at: "2026-12-07T10:00:00Z" },
      r2: { jobId: "J1", itemId: "x", type: "thread", status: "applied", at: "2026-12-07T09:00:00Z", respondedAt: "2026-12-08T15:00:00Z", reply: "Crew is there Tuesday", said: "When is finish?" },
    } };
  const job = { id: "J1", name: "Rose Residence", updatedAt: "2026-12-08T14:00:00Z",
    rough: { stage: "100%", status: "complete" }, finish: { stage: "20%", status: "inprogress" },
    questions: { byFor: [{ who: "Jordan", openCount: 1 }, { who: "Designer Dana", openCount: 2 }] },
    returnTrips: [{ id: "rt1", needsSchedule: true, scope: "GFCI" }, { id: "rt2", needsSchedule: true, scope: "Fan" }],
    asks: [{ id: "a1", text: "appliance specs", at: "2026-12-08T12:00:00Z" }],
    changeOrders: { open: 0 } };
  const dg = N.digestSections([job], { link, since: "2026-12-08T03:00:00Z" });
  t("needs you: own question + unsent trip + our ask (not the designer's, not the trip already sent)", dg.waitingCount === 3, "waitingCount=" + dg.waitingCount);
  t("designer's questions show as waiting on others", /Waiting on others/.test(dg.sectionsHtml) && /waiting on Designer Dana/.test(dg.sectionsHtml));
  t("new: job updated, our reply with what they said, our ask", dg.newCount === 3 && /Crew is there Tuesday/.test(dg.sectionsHtml) && /you said: "When is finish\?/.test(dg.sectionsHtml), dg.sectionsHtml);
  t("plain words, no status codes", /In progress/.test(dg.sectionsHtml) && !/inprogress/.test(dg.sectionsHtml));
  t("new section comes first", dg.sectionsHtml.indexOf("New since your last email") < dg.sectionsHtml.indexOf("Needs you"));
  t("subject gives the reason", N.digestSubject("Robison Build Co", dg) === "Robison Build Co — 3 things need you");
  t("subject: news but nothing needed", N.digestSubject("R", { waitingCount: 0, newCount: 2 }) === "R — updates on your jobs today");
  t("no since → no new section", !/New since/.test(N.digestSections([job], { link }).sectionsHtml));
  const html = N.renderGcEmail({ gcLabel: "R", accent: "#3B5BA5", title: "t", sectionsHtml: dg.sectionsHtml, portalUrl: "https://x/p/tok" });
  t("email: Safari line and Koy's phone", /On an iPhone, open it in Safari/.test(html) && /801-709-3970/.test(html) && /Koy Wilkinson/.test(html));
  t("email: open-portal button first", html.indexOf("Open your portal") < html.indexOf("Where your jobs stand"));
}

console.log("weekday email + welcome (v756):");
{
  const a = { id: "c1", name: "Jordan", emailAddr: "j@b.com" }, off = { id: "c2", name: "Sam", emailAddr: "s@b.com", email: false };
  const on2 = { ...off, email: true }, bad = { id: "c3", name: "X", emailAddr: "nope" };
  t("button: every contact with email on and a real address", N.welcomeTargets(null, [a, off, bad], {}).map(c => c.id).join() === "c1");
  t("button: already welcomed are skipped", N.welcomeTargets(null, [a], { c1: "2026-12-08" }).length === 0);
  t("edit: switched on → welcomed", N.welcomeTargets([a, off], [a, on2], {}).map(c => c.id).join() === "c2");
  t("edit: new contact with email on → welcomed", N.welcomeTargets([], [a], {}).map(c => c.id).join() === "c1");
  t("edit: unchanged contact → not again", N.welcomeTargets([a], [a], {}).length === 0);
  t("edit: changed address → welcomed at the new one", N.welcomeTargets([a], [{ ...a, emailAddr: "new@b.com" }], {}).length === 1);
  const w = N.welcomeContent("Robison Build Co", 2);
  t("welcome: subject + Safari step + job count", w.subject === "Robison Build Co — your Homestead Electric portal" && /it has to be Safari/.test(w.sectionsHtml) && /2 active jobs/.test(w.intro));
  t("weekday subject on a quiet day", N.digestSubject("R", { waitingCount: 0, newCount: 0 }) === "R — your jobs today");
  const fs = require("fs"), path = require("path");
  const src = fs.readdirSync(path.join(__dirname, "../functions")).filter(f => /^ind.*\.js$/.test(f)).map(f => fs.readFileSync(path.join(__dirname, "../functions", f), "utf8")).join("\n");
  const dig = src.slice(src.indexOf("exports.gcPortalDailyDigest"), src.indexOf("exports.gcPortalDailyDigest") + 4000);
  t("digest runs weekdays 6:30 AM", /schedule\("30 6 \* \* 1-5"\)/.test(dig));
  t("digest has no change-gate", !/meta\.updatedAt <= meta\.lastDigestAt/.test(dig));
  t("welcome marks only on a real send (not test mode)", /if \(!cfg\.soakTo\) marks\["welcomed\."/.test(src));
}

console.log("designed builder emails (v756):");
{
  const D = require("../functions/gcEmailDesign.js");
  const brand = D.brandFor({ label: "Robison Build Co", gcKey: "robison", accentColor: "#4A5D3A" }, "https://app.example.com");
  t("bundled builder logo, absolute", brand.logoUrl === "https://app.example.com/gc-logo-robison.png" && brand.hsLogoUrl === "https://app.example.com/hs-logo-white.png");
  t("non-blue accent falls back to Homestead blue", D.accentOf("#4A5D3A") === "#2F5BD9" && D.accentOf("#2E477D") === "#2E477D");
  t("no logo → initials badge", D.initialsOf("Robison Build Co") === "R" && D.initialsOf("Wasatch Peak Homes") === "WP");
  const jobs = [{ id: "J1", name: "Rose <b>", rough: { stage: "100%", status: "complete" }, finish: { stage: "20%", status: "inprogress" }, questions: { byFor: [{ who: "Jordan", openCount: 1 }] }, returnTrips: [], asks: [], changeOrders: { open: 0 } }];
  const dg = N.digestSections(jobs, { link: { contacts: [{ name: "Jordan" }] } });
  const d = D.dailyEmail(brand, jobs, dg, "https://x/p/tok", 3);
  t("daily: both logos, × between", d.html.includes("gc-logo-robison.png") && d.html.includes("hs-logo-white.png") && d.html.includes("&times;"));
  t("daily: big number + open button first", /1<\/div>/.test(d.html) && d.html.indexOf("Open your portal") < d.html.indexOf("Your jobs</div>"));
  t("daily: job card escapes the name, deep-links the job", d.html.includes("Rose &lt;b&gt;") && d.html.includes("https://x/p/tok?job=J1"));
  t("daily: a tip of the day, rotates", d.html.includes(D.tipFor(3).title) && D.tipFor(3).title !== D.tipFor(4).title);
  t("Dec 9 tips: builder tips cover Plans and files and Your team", D.TIPS.some(x => /Plans and files/.test(x.text)) && D.TIPS.some(x => x.title === "Add your team") && D.TIPS.every(x => typeof x.pic("#123456") === "string"));
  t("daily: Koy's phone in the footer", d.html.includes("801-709-3970"));
  t("daily: no green, yellow or brown in the colours", !/#(2C5C40|4A5D3A|B23A3A|[Ff][Ff][Cc]|8[Bb]4)/.test(d.html));
  const w = D.welcomeEmail(brand, 3, "https://x/p/tok");
  t("welcome: 3 steps, Safari, guide link", /How it works, in 3 steps/.test(w.html) && /it has to be Safari/.test(w.html) && w.html.includes("https://x/trainings/builder-portal.html"));
  const a = D.alertEmail(brand, "Rose — inspection passed ✓", D.alertWords("inspection", { jobName: "Rose", phase: "Rough", result: "pass" }).headline, "Rose", "https://x/p/tok?job=J1");
  t("alert: headline + See the job", a.html.includes("Rough inspection passed") && a.html.includes("See the job"));
  const fs = require("fs"), path = require("path");
  const src = fs.readdirSync(path.join(__dirname, "../functions")).filter(f => /^ind.*\.js$/.test(f)).map(f => fs.readFileSync(path.join(__dirname, "../functions", f), "utf8")).join("\n");
  t("digest, test send, welcome and alerts all use the design", (src.match(/gcEmail\.(dailyEmail|welcomeEmail|alertEmail)\(/g) || []).length >= 4);
}

// v757: design team emails (CopperHAUS)
{
  const D = require("../functions/gcEmailDesign.js");
  const link = { label: "CopperHAUS", gcKey: "design:copperhaus", audience: "designer", requestStatuses: {} };
  const jobs = [
    { id: "J1", name: "1443 Koplin", address: "1443 Koplin Dr", rough: { status: "inprogress" }, finish: { status: "waiting_date" },
      questions: { byFor: [{ who: "CopperHAUS", openCount: 2 }] }, asks: [{ id: "a1", text: "kitchen elevations", at: "2026-12-08T10:00:00Z" }], updatedAt: "2026-12-08T11:00:00Z" },
    { id: "J2", name: "Done job", rough: { status: "complete" }, finish: { status: "complete" } },
  ];
  const dg = N.designDigestSections(jobs, { link, since: "2026-12-07T00:00:00Z" });
  t("design digest: questions + the ask count as needs you", dg.waitingCount === 2 && dg.lists.waiting[0].includes("2 questions for you"));
  t("design digest: completed projects left out", dg.activeCount === 1);
  t("design digest: an ask already sent drops off", N.designDigestSections(jobs, { link: { ...link, requestStatuses: { r1: { jobId: "J1", itemId: "a1", status: "new" } } } }).waitingCount === 1);
  const b = D.brandFor(link, "https://site.example");
  t("design brand: bundled CopperHAUS logo + projects kicker", b.logoUrl === "https://site.example/gc-logo-copperhaus-white.png" && /projects/.test(b.kicker));
  const em = D.designDailyEmail(b, jobs, dg, "https://x/p/tok", 1);
  t("design daily: subject has the count", em.subject === "CopperHAUS — 2 things need you");
  t("design daily: no % bars, no inspections", !/ROUGH<\/td>|%<\/td>|inspection/i.test(em.html));
  t("design daily: simple status words", em.html.includes("Rough wiring: In progress") && em.html.includes("Finish: Waiting on a start date"));
  t("design daily: no brown/copper colours in the page", !/#(B8733|A0522D|8B4513|B87333)/i.test(em.html));
  const w = D.designWelcomeEmail(b, 1, "https://x/p/tok");
  t("welcomes: the guide button says See how it works (no video, Koy 2026-12-08)", /See how it works/.test(w.html) && /See how it works/.test(D.welcomeEmail(b, 1, "https://x/p/tok").html) && !/1-minute/.test(w.html + D.welcomeEmail(b, 1, "https://x/p/tok").html));
  t("design emails: footer says design teams; builder emails still say builders", /for the design teams we work with/.test(w.html + em.html) && !/for the builders we work with/.test(w.html + em.html) && /for the builders we work with/.test(D.welcomeEmail(b, 1, "https://x/p/tok").html));
  t("design welcome: name + email step, Safari, guide link", /name and email once/.test(w.html) && /it has to be Safari/.test(w.html) && w.html.includes("/trainings/designer-tutorial.html"));
  t("v799: bundled logo beats the link's stored one (Robison favicon)", D.logoFor({ gcKey: "robison", logoUrl: "https://www.robisonbuildco.com/favicon.svg" }, "https://site.example") === "https://site.example/gc-logo-robison.png");
  t("v799: other builders keep their own logo", D.logoFor({ gcKey: "harwood", logoUrl: "https://h.example/logo.png" }, "https://site.example") === "https://h.example/logo.png");
  t("v799: no team name beside a design team's logo", !w.html.includes('font-size:19px;font-weight:800;color:#ffffff">CopperHAUS'));
  t("v799: name still shows with the initials badge", D.designWelcomeEmail(D.brandFor({ label: "Zire Design Co", gcKey: "design:zire design co", audience: "designer" }, "https://site.example"), 1, "https://x/p/tok").html.includes(">Zire Design Co</td>"));
  {
    const fs = require("fs"), path = require("path");
    const keys = ["aspen lane homes", "design:aspen lane homes design", "design:iconic home studio", "design:styled life design co", "design:bri duncan designs", "jorgenson builders", "design:jorgenson builders design", "ebuilders", "design:wentworth interiors", "design:copperhaus", "rakk construction", "mark wintzer company"];   // v810: Rakk Construction, v815: Mark Wintzer
    const urls = keys.map(k => D.logoFor({ gcKey: k, logoUrl: "https://x.example/old.svg" }, "https://site.example"));
    t("v801: the 10 fixed logos use our white copies over their stored ones", urls.every(u => /^https:\/\/site\.example\/gc-logo-[a-z-]+\.png$/.test(u)));
    t("v801: every bundled logo file exists", urls.every(u => fs.existsSync(path.join(__dirname, "../public", u.replace("https://site.example/", "")))));
    const G = require("../functions/gcPortal.js");
    t("v801: link card uses the same copies", keys.every((k, i) => "https://site.example" + G.cardLogoFor({ gcKey: k, logoUrl: "https://x.example/old.svg" }) === urls[i]));
    const app = fs.readFileSync(path.join(__dirname, "../src/App.js"), "utf8");
    t("v801: portal header uses the same copies, bundled first", keys.every((k, i) => app.includes('"' + k + '": "' + urls[i].replace("https://site.example", "") + '"')) && /if \(builtin\) out\.push\(builtin\);\n  if \(link\.logoUrl/.test(app));
  }
}

console.log(failures ? "\n" + failures + " FAILURES" : "\nALL PASS");
process.exit(failures ? 1 : 0);
