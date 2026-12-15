// Morning Daily Job Updates email: which jobs show, what counts as new, who gets it, the money and size guards.
// Run by prebuild. Pure: functions/dailyJobsMail.js.
const assert = require("assert");
const M = require("../functions/dailyJobsMail.js");

const NOW = new Date("2026-12-11T13:00:00Z");            // Fri 6:00 AM Denver
const SINCE = Date.parse("2026-12-10T13:00:00Z");        // last email Thu 6:00 AM
const upd = (text, at, o = {}) => ({ id: at, text, addedBy: "Daegan Smith", createdAt: at, date: at.slice(0, 10), ...o });
const job = (o) => ({ name: "Ashcraft", simproNo: "1291", foreman: "Daegan Smith", lead: "Louis Hoffman", roughStage: 100, finishStage: 90, ...o });

// config
assert.strictEqual(M.configOf(null, {}).mode, "live", "a missing doc is live (Koy, Dec 11)");
assert.strictEqual(M.configOf({ mode: "test" }, {}).mode, "test");
assert.strictEqual(M.configOf({ mode: "off" }, {}).mode, "off");
assert.strictEqual(M.configOf({ mode: "live" }, {}).mode, "live");
assert.deepStrictEqual(M.configOf(null, {}).always, ["Koy Wilkinson", "Josh Cloward", "Brady Nelson", "Justin Cloward"], "Koy, Josh, Brady, Justin: no foremen or leads");
assert.strictEqual(M.configOf(null, {}).testTo, "koy@homesteadelectric.net");

// what shows
const plan = (jobs, since = SINCE) => M.planDigest({ jobs, since, now: NOW });
let p = plan([["a", job({ roughUpdates: [upd("Pulled home runs", "2026-12-10T22:00:00Z")], finishUpdates: [upd("Hung heater", "2026-12-09T22:00:00Z")] })]]);
assert.strictEqual(p.news.length, 1, "an update after the last email is news");
assert.strictEqual(p.news[0].newUpdates.length, 1);
assert.strictEqual(p.news[0].older.length, 1, "the older update rides along under it");
p = plan([["a", job({ finishUpdates: [upd("Hung heater", "2026-12-09T22:00:00Z")], statusUpdate: "Waiting on GC", statusUpdateAt: "2026-12-01T00:00:00Z" })]]);
assert.strictEqual(p.news.length, 0); assert.strictEqual(p.quiet.length, 1, "no news: under Every other job");
p = plan([["a", job({ statusUpdate: "Owner moving in Saturday", statusUpdateBy: "Koy Wilkinson", statusUpdateAt: "2026-12-10T20:00:00Z",
  statusUpdateHistory: [{ text: "Owner moving in Saturday", by: "Koy Wilkinson", at: "2026-12-10T20:00:00Z" }] })]]);
assert.strictEqual(p.news.length, 1, "a new status note is news"); assert.strictEqual(p.news[0].newStatus.length, 1, "counted once, not twice");
p = plan([["a", job({})]]);
assert.deepStrictEqual(p.empty.map(e => e.jobNo), ["1291"], "a live job with nothing: the bottom line");
assert.strictEqual(plan([["a", job({ type: "quote", roughUpdates: [upd("x", "2026-12-10T22:00:00Z")] })]]).news.length, 0, "quotes: never");
assert.strictEqual(plan([["a", job({ archived: true, roughUpdates: [upd("x", "2026-12-10T22:00:00Z")] })]]).news.length, 0, "archived: never");
p = plan([["a", job({ finishStage: 100, finishUpdates: [upd("old", "2026-12-01T22:00:00Z")] })]]);
assert.strictEqual(p.quiet.length + p.empty.length + p.news.length, 0, "a finished job with no news: left out");
assert.strictEqual(plan([["a", job({ finishStage: 100, finishUpdates: [upd("final walk done", "2026-12-10T22:00:00Z")] })]]).news.length, 1, "a finished job with news still shows");
assert.strictEqual(plan([["a", job({ roughUpdates: [upd("x", "2026-12-10T22:00:00Z", { deleted: true })] })]]).news.length, 0, "deleted updates: no");
// no last email: the last day counts as new; a long gap is capped at 7 days
assert.strictEqual(plan([["a", job({ roughUpdates: [upd("x", "2026-12-10T22:00:00Z")] })]], null).news.length, 1);
assert.strictEqual(plan([["a", job({ roughUpdates: [upd("x", "2026-11-20T22:00:00Z")] })]], Date.parse("2026-11-01T00:00:00Z")).news.length, 0, "lookback capped at 7 days");
// order by job number
p = plan([["b", job({ simproNo: "889", name: "Rose", roughUpdates: [upd("x", "2026-12-10T22:00:00Z")] })], ["a", job({ roughUpdates: [upd("y", "2026-12-10T22:00:00Z")] })]]);
assert.deepStrictEqual(p.news.map(r => r.jobNo), ["889", "1291"]);

// money guard
assert.strictEqual(M.cleanText("CO for $1,250 signed"), "CO for [$ left out] signed");
assert.strictEqual(M.cleanText("<p>Line one</p><p>Line two</p>"), "Line one\nLine two", "HTML from the old editor turns into lines");
// recipients
const contacts = [{ name: "Koy Wilkinson", email: "koy@x.com" }, { name: "Josh Cloward", email: "josh@x.com" }, { name: "Brady Nelson", email: "brady@x.com" },
  { name: "Justin Cloward", email: "" }, { name: "Daegan Smith", email: "d@x.com" }];
let r = M.recipientsFor(M.configOf(null, {}), contacts);
assert.deepStrictEqual(r.to, ["koy@homesteadelectric.net", "josh@x.com", "brady@x.com"]);
assert.match(r.missing.join(";"), /Justin Cloward: no email/);
assert.ok(!r.to.includes("d@x.com"), "foreman never added");

// the email
p = plan([["a", job({ roughUpdates: [upd("Change order $900 approved & done <b>today</b>", "2026-12-10T22:00:00Z")], statusUpdate: "Final Tuesday", statusUpdateAt: "2026-12-05T00:00:00Z" })]]);
let e = M.renderDigest(p, { now: NOW, rcpt: r });
assert.match(e.subject, /^Daily job updates: Friday, Dec 11 \(1 job with news\)$/);
assert.ok(M.looksSafe(e), "no dollar figure leaves");
assert.ok(e.html.includes("1291 Ashcraft") && e.text.includes("1291 Ashcraft"), "job number and name");
assert.ok(e.html.includes("&lt;b&gt;today&lt;/b&gt;") === false && !/<b>today<\/b>/.test(e.html), "typed HTML is stripped, never rendered");
assert.ok(!/#FFC|#FFD|#F5B|yellow/i.test(e.html), "no yellow");
// size guard: lots of jobs with long histories still fit
const many = [];
for (let i = 0; i < 45; i++) many.push(["j" + i, job({ simproNo: String(1000 + i), name: "Job " + i, statusUpdate: "Status ".repeat(20),
  finishUpdates: Array.from({ length: 30 }, (_, k) => upd("Long update text about the work done today. ".repeat(6), new Date(Date.parse("2026-12-09T20:00:00Z") - k * 864e5).toISOString())) })]);
e = M.renderDigest(plan(many), { now: NOW, rcpt: r });
assert.ok(e.olderN < 3, "older updates shrink when the email runs long");
console.log("daily-jobs-mail-test: ok");
// logo: https only
const p1 = M.planDigest({ jobs: [], since: SINCE, now: NOW });
assert.ok(M.renderDigest(p1, { now: NOW, rcpt: r, logoUrl: "https://app.homesteadelectric.net/hs-logo-white.png" }).html.includes('src="https://app.homesteadelectric.net/hs-logo-white.png"'));
assert.ok(!M.renderDigest(p1, { now: NOW, rcpt: r, logoUrl: "javascript:x" }).html.includes("<img"), "no logo unless https");
console.log("daily-jobs-mail-test: logo ok");
// Koy's copy always goes to his work inbox
const r2 = M.recipientsFor(M.configOf(null, {}), [{ name: "Koy Wilkinson", email: "koy.personal@example.com" }, { name: "Josh Cloward", email: "josh@x.com" }]);
assert.strictEqual(r2.to[0], "koy@homesteadelectric.net", "Koy: work inbox, not the Simpro address");
assert.strictEqual(M.configOf(null, {}).testTo, "koy@homesteadelectric.net");
console.log("daily-jobs-mail-test: work inbox ok");
// 8 PM switch (Koy, 2026-12-15): the first evening run picks up from that morning's 6 AM email, so nothing is skipped
// or sent twice; the evening schedule is weekdays 8 PM Denver.
{
  const morning = Date.parse("2026-12-15T13:00:00Z");      // Tue 6:00 AM Denver, the last morning email
  const evening = new Date("2026-12-16T03:00:00Z");        // Tue 8:00 PM Denver
  const pe = M.planDigest({ jobs: [["a", job({ roughUpdates: [upd("Before the morning email", "2026-12-15T12:00:00Z"), upd("Pulled wire after lunch", "2026-12-15T19:00:00Z")] })]], since: morning, now: evening });
  assert.strictEqual(pe.news.length, 1, "the day's work is news at 8 PM");
  assert.deepStrictEqual(pe.news[0].newUpdates.map(u => u.text), ["Pulled wire after lunch"], "what the 6 AM email already sent is not sent again");
  const ee = M.renderDigest(pe, { now: evening, rcpt: r });
  assert.match(ee.subject, /^Daily job updates: Tuesday, Dec 15 /, "an 8 PM email is dated that day in Denver");
  assert.ok(ee.html.includes("Sent weekday evenings at 8:00."), "footer says evenings");
  const src = require("fs").readFileSync(require("path").join(__dirname, "../functions/index.js"), "utf8");
  assert.ok(/exports\.dailyJobsMailMorning[\s\S]{0,200}schedule\("0 20 \* \* 1-5"\)\.timeZone\(TZ\)/.test(src), "weekdays 8 PM, Denver time zone");
  console.log("daily-jobs-mail-test: 8 PM ok");
}
