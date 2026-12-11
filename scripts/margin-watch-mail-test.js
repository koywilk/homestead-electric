// Nightly Margin Watch email (v788): which jobs count, who gets it, the money guard, and the email.
// Run by prebuild. Pure: functions/marginWatchMail.js.
const assert = require("assert");
const M = require("../functions/marginWatchMail.js");

const NOW = new Date("2026-12-11T02:00:00Z");
const ASH = ["**1291 Ashcraft: Margin Watch** (Dec 10)", "", "**Now:** 14.5% total margin (Simpro). Can't hit 15% without the pending COs.",
  "- 100% invoiced, Punch List", "- Hours: 1,638 vs 1,042 bid (157%)", "- Material: 101% of bid"].join("\n");
const rep = (o) => ({ type: "margin", title: "1291 Ashcraft: Margin Watch", jobId: "j1291", jobNo: "1291", jobName: "Ashcraft", content: ASH,
  ownersOnly: false, shareOff: false, archived: false, version: 3, updatedAt: "2026-12-11T01:00:00Z", ...o });
const jobs = { j1291: { name: "Ashcraft", simproNo: "1291", foreman: "Daegan Smith", lead: "Louis Hoffman" },
  j889: { name: "Rose", simproNo: "889", foreman: "Keegan Wilkinson", lead: "Keegan Wilkinson" } };
const pick = (reports, o = {}) => M.pickWatched({ reports, jobsById: jobs, stageByNo: o.stage || {}, sent: o.sent || {}, now: NOW });

// config
assert.strictEqual(M.configOf(null, {}).mode, "test", "a missing doc is test mode");
assert.strictEqual(M.configOf({ mode: "nonsense" }, {}).mode, "test");
assert.strictEqual(M.configOf({ mode: "live" }, {}).mode, "live");
assert.deepStrictEqual(M.configOf(null, {}).always, ["Koy", "Josh", "Brady"]);
assert.strictEqual(M.configOf(null, { soakTo: "soak@example.com" }).testTo, "soak@example.com", "test inbox falls back to the GC soak inbox");
assert.strictEqual(M.configOf({ testTo: "t@example.com" }, { soakTo: "soak@example.com" }).testTo, "t@example.com");

// which jobs count
let p = pick([["rep_a", rep()]]);
assert.deepStrictEqual(p.send.map(x => x.id), ["rep_a"], "a fresh Margin Watch report on a live job counts");
assert.strictEqual(pick([["rep_a", rep({ archived: true })]]).send.length, 0, "archived report: no");
assert.strictEqual(pick([["rep_a", rep({ type: "plan" })]]).send.length, 0, "not a margin report: no");
assert.strictEqual(pick([["rep_a", rep({ title: "1291 Ashcraft: Post-Rough-In" })]]).send.length, 0, "a margin report that isn't Margin Watch: no");
assert.strictEqual(pick([["rep_a", rep({ updatedAt: "2026-11-30T01:00:00Z" })]]).send.length, 0, "older than 7 days: no");
p = pick([["rep_a", rep()]], { stage: { 1291: "Invoiced" } });
assert.strictEqual(p.send.length, 0, "Simpro Invoiced: off the watch");
assert.match(p.skipped[0].why, /off the watch/);
assert.strictEqual(pick([["rep_a", rep()]], { stage: { 1291: "Progress" } }).send.length, 1, "Progress stays on");
assert.strictEqual(pick([["rep_a", rep()]], { sent: { rep_a: 3 } }).send.length, 0, "the same version is never sent twice");
assert.strictEqual(pick([["rep_a", rep()]], { sent: { rep_a: 2 } }).send.length, 1, "a newer version goes out");
assert.strictEqual(pick([["rep_a", rep({ jobId: "gone" })]]).send.length, 0, "no CC job: no");
// two reports on one job: newest only
p = pick([["rep_a", rep({ updatedAt: "2026-12-09T01:00:00Z" })], ["rep_b", rep({ title: "Ashcraft Margin Watch (old)", updatedAt: "2026-12-10T22:00:00Z" })]]);
assert.deepStrictEqual(p.send.map(x => x.id), ["rep_b"]);

// money guard
p = pick([["rep_a", rep({ ownersOnly: true })]]);
assert.strictEqual(p.send.length, 0); assert.match(p.skipped[0].why, /owners-only/);
assert.strictEqual(pick([["rep_a", rep({ shareOff: true })]]).send.length, 0, "sharing off: no");
p = pick([["rep_a", rep({ content: ASH + "\n- Profit so far: $12,400" })]]);
assert.strictEqual(p.send.length, 0, "a dollar line skips the whole report"); assert.match(p.skipped[0].why, /dollar or cost/);
assert.strictEqual(pick([["rep_a", rep({ content: ASH + "\n- Material spent 14,820" })]]).send.length, 0, "a cost figure with no $ skips it too");
assert.strictEqual(pick([["rep_a", rep({ content: ASH + "\n1. #18 Guest hall fixture swap (quote 3440): 3.8 h quoted" })]]).send.length, 1, "quote numbers and hours are fine");

// recipients
const contacts = [
  { name: "Koy Wilkinson", email: "koy@example.com" }, { name: "Josh Cloward", email: "josh@example.com" }, { name: "Brady Example", email: "brady@example.com" },
  { name: "Daegan Smith", email: "daegan@example.com" }, { name: "Louis Hoffman", email: "" }, { name: "Keegan Wilkinson", email: "keegan@example.com" },
];
const cfg = M.configOf(null, {});
let r = M.recipientsFor(jobs.j1291, cfg, contacts);
assert.deepStrictEqual(r.to, ["koy@homesteadelectric.net", "josh@example.com", "brady@example.com", "daegan@example.com"]);
assert.deepStrictEqual(r.missing, ["lead Louis Hoffman: no email in Simpro"]);
r = M.recipientsFor(jobs.j889, cfg, contacts);
assert.strictEqual(r.to.filter(e => e === "keegan@example.com").length, 1, "foreman and lead the same person: one email");
r = M.recipientsFor({ foreman: "", lead: "" }, cfg, contacts);
assert.deepStrictEqual(r.missing, ["no foreman on the job card", "no lead on the job card"]);
r = M.recipientsFor({}, cfg, contacts.concat([{ name: "Josh Other", email: "j2@example.com" }]));
assert.ok(r.missing.includes("Josh: not one person in Simpro's employee list") && !r.to.includes("j2@example.com") && !r.to.includes("josh@example.com"), "a shared first name is never guessed");

// owners vs crew
r = M.recipientsFor(jobs.j1291, cfg, contacts);
assert.deepStrictEqual(r.owners.to, ["koy@homesteadelectric.net", "josh@example.com", "brady@example.com"]);
assert.deepStrictEqual(r.crew.to, ["daegan@example.com"]);
r = M.recipientsFor({ foreman: "Koy Wilkinson", lead: "Daegan Smith" }, cfg, contacts);
assert.deepStrictEqual(r.crew.to, ["daegan@example.com"], "an owner running a job gets the owners' copy only");

// v788b: the crew copy has no labor-rate comparison (Koy: "Cut that line")
const RATE_MD = [ASH, "", "**If all three get signed** (labor at the crew's real cost per hour, about 25% under the quoted rate):",
  "- At quoted hours (27 h): 14.9%", "- 25% faster (20 h): 15.1%",
  "Simpro shows the crew's actual hourly cost is about 25% lower than what the COs are priced at.",
  "**If #8 gets signed** (labor at the crew's real cost per hour, about 20% under the quoted rate):"].join("\n");
const cc = M.crewCopy(RATE_MD);
assert.ok(cc.cut >= 3);
assert.ok(cc.content.includes("**If all three get signed**:") && cc.content.includes("**If #8 gets signed**:"), "the heading stays, only the aside goes");
assert.ok(cc.content.includes("- At quoted hours (27 h): 14.9%") && cc.content.includes("- 25% faster (20 h): 15.1%"), "margin results stay");
assert.ok(!/real cost|hourly cost|quoted rate|priced at/i.test(cc.content), cc.content);
assert.strictEqual(M.crewCopy(ASH).cut, 0, "a report with no rate talk is untouched");
assert.ok(M.RATE.test("labor cost") && M.RATE.test("cost per hour") && M.RATE.test("our billing rate") && !M.RATE.test("1,638 vs 1,042 bid (157%)"));
let parts = M.emailsFor({ report: rep({ content: RATE_MD }), job: jobs.j1291, rcpt: M.recipientsFor(jobs.j1291, cfg, contacts) });
assert.deepStrictEqual(parts.map(p => p.who), ["owners", "crew"]);
assert.deepStrictEqual(parts[1].to, ["daegan@example.com"]);
assert.ok(parts[0].email.text.includes("25% under the quoted rate"), "owners keep the line");
assert.ok(!/quoted rate|real cost|hourly cost/i.test(parts[1].email.text + parts[1].email.html), "foreman and lead never see it");
assert.ok(!parts[1].refused && parts[1].email.html.includes("To: Daegan (foreman).") && !parts[1].email.html.includes("Josh"), "the crew copy's footer lists only its own people");
parts = M.emailsFor({ report: rep(), job: jobs.j1291, rcpt: M.recipientsFor(jobs.j1291, cfg, contacts) });
assert.deepStrictEqual(parts.map(p => p.who), ["all"], "same copy for everyone: one email");
assert.strictEqual(parts[0].to.length, 4);

// the email
const e = M.renderEmail({ report: rep(), job: jobs.j1291, rcpt: M.recipientsFor(jobs.j1291, cfg, contacts) });
assert.strictEqual(e.subject, "Margin Watch: 1291 Ashcraft (Dec 10)");
assert.ok(!e.html.includes("1291 Ashcraft: Margin Watch"), "the first line that repeats the header goes");
assert.ok(e.html.includes("14.5% total margin") && e.html.includes("Daegan (foreman)") && e.html.includes("Not sent: lead Louis Hoffman"));
assert.ok(!/#FFC|yellow/i.test(e.html), "no yellow");
assert.ok(M.looksSafe(e));
assert.ok(!M.looksSafe({ ...e, text: e.text + " $5" }), "the last check catches a dollar sign");
const x = M.renderEmail({ report: rep({ content: "<script>alert(1)</script>" }), job: jobs.j1291, rcpt: { people: [], missing: [] } });
assert.ok(!x.html.includes("<script>"), "report text is escaped");

if (process.argv[2] === "--mockup") require("fs").writeFileSync(process.argv[3], JSON.stringify(e));
console.log("margin-watch-mail-test: all passed");
// Koy, 2026-12-11: his copy always goes to his work inbox.
{
  const r = M.recipientsFor({ name: "Ashcraft", foreman: "Daegan Smith", lead: "" }, M.configOf(null, {}),
    [{ name: "Koy Wilkinson", email: "koy.personal@example.com" }, { name: "Josh Cloward", email: "josh@x.com" }, { name: "Brady Nelson", email: "b@x.com" }, { name: "Daegan Smith", email: "d@x.com" }]);
  assert.strictEqual(r.owners.to[0], "koy@homesteadelectric.net");
  console.log("margin-watch-mail-test: work inbox ok");
}
