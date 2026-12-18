// "Change order signed" email: which CO changes send, who gets it, material lines as "3x item", the money guard.
// Run by prebuild. Pure: functions/coSignedMail.js.
const assert = require("assert");
const M = require("../functions/coSignedMail.js");

// config: a missing doc is TEST (only Koy's work inbox)
assert.strictEqual(M.configOf(null, {}).mode, "live", "missing doc = live (Koy, Dec 17 PM: turn co emails on)");
assert.strictEqual(M.configOf({ mode: "test" }, {}).mode, "test");
assert.strictEqual(M.configOf({ mode: "live" }, {}).mode, "live");
assert.strictEqual(M.configOf({ mode: "off" }, {}).mode, "off");
assert.strictEqual(M.configOf({ mode: "nonsense" }, {}).mode, "live");
assert.strictEqual(M.configOf(null, {}).testTo, "koy@homesteadelectric.net");

// which changes count
const co = (id, coStatus, o = {}) => ({ id, coStatus, desc: "Porch lights", ...o });
const ns = (b, a) => M.newlySigned(b, a).map(x => x.key);
assert.deepStrictEqual(ns([co("a", "pending")], [co("a", "approved")]), ["id_a"], "pending → approved sends");
assert.deepStrictEqual(ns([co("a", "needs_sending")], [co("a", "scheduled")]), ["id_a"], "straight to scheduled sends");
assert.deepStrictEqual(ns([co("a", "pending")], [co("a", "converted", { convertedToTrip: true })]), ["id_a"], "straight to a return trip sends");
assert.deepStrictEqual(ns([co("a", undefined)], [co("a", "approved")]), ["id_a"], "blank status counts as not signed");
assert.deepStrictEqual(ns([co("a", "approved")], [co("a", "scheduled")]), [], "already signed: no second email");
assert.deepStrictEqual(ns([co("a", "approved")], [co("a", "converted")]), [], "approved → converted: no second email");
assert.deepStrictEqual(ns([co("a", "pending")], [co("a", "denied")]), [], "denied never sends");
assert.deepStrictEqual(ns([co("a", "pending")], [co("a", "pending", { desc: "edited" })]), [], "an edit isn't a signing");
assert.deepStrictEqual(ns([], [co("a", "approved")]), [], "a CO that arrives new is skipped (restores, re-saves)");
assert.deepStrictEqual(ns([co("a", "pending"), co("b", "pending")], [co("b", "approved"), co("a", "pending")]), ["id_b"], "matched by id, not position");
assert.deepStrictEqual(ns([{ coStatus: "pending" }], [{ coStatus: "approved" }]), ["i0"], "no id: matched by position");
assert.deepStrictEqual(ns([co("a", "pending")], [co("a", "approved", { deleted: true })]), [], "deleted CO: nothing");
assert.strictEqual(M.newlySigned([co("x", "pending"), co("a", "pending")], [co("x", "pending"), co("a", "approved")])[0].index, 1, "CO number comes from its place");

// lines
const c = {
  desc: "Add 3 soffit lights and a switch on the front porch", time: "6 hrs", quoteNumber: "3512",
  task: "- Provide and Install 3x 4\" soffit cans on the front porch<div>- Provide and Install 1x switch at the front door</div>",
  material: "- Provide and Install 3x 4\" exterior-rated wafer lights<br>- 2 3-way switches<br>(1) fan-rated box<br>4\" wafer trim<br>12/2 wire 50ft<br>4 inch cans<br>Install 1x 20A breaker",
};
assert.deepStrictEqual(M.taskLines(c), ["- Provide and Install 3x 4\" soffit cans on the front porch", "- Provide and Install 1x switch at the front door"], "task lines stay as typed, one per line");
assert.deepStrictEqual(M.materialLines(c), ["3x 4\" exterior-rated wafer lights", "2x 3-way switches", "1x fan-rated box", "4\" wafer trim", "12/2 wire 50ft", "4 inch cans", "1x 20A breaker"],
  "material: quantity and item only (Koy, Dec 17); a size is never read as a count");

// recipients: the job's foreman and lead
const contacts = [{ name: "Keegan Wilkinson", email: "keegan@x.com" }, { name: "Austin Schut", email: "austin@x.com" }, { name: "Koy Wilkinson", email: "koy.personal@gmail.com" }, { name: "Noah Davis", email: "" }];
let r = M.recipientsFor({ foreman: "Keegan Wilkinson", lead: "Austin Schut" }, contacts);
assert.deepStrictEqual(r.to, ["keegan@x.com", "austin@x.com"], "foreman and lead");
r = M.recipientsFor({ foreman: "Keegan Wilkinson", lead: "Unassigned" }, contacts);
assert.deepStrictEqual(r.to, ["keegan@x.com"], "Unassigned lead skipped");
r = M.recipientsFor({ foreman: "Koy Wilkinson", lead: "Noah Davis" }, contacts);
assert.deepStrictEqual(r.to, ["koy@homesteadelectric.net"], "Koy always at his work inbox");
assert.strictEqual(r.missing.length, 1, "no email in Simpro is reported, not guessed");
r = M.recipientsFor({ foreman: "Keegan Wilkinson", lead: "Keegan Wilkinson" }, contacts);
assert.strictEqual(r.to.length, 1, "same person once");

// the email
const job = { name: "Forth Residence", simproNo: "998", foreman: "Keegan Wilkinson", lead: "Austin Schut" };
const rcpt = M.recipientsFor(job, contacts);
let e = M.renderEmail({ job, co: c, index: 7, jobId: "1772809181439", origin: "https://app.homesteadelectric.net", logoUrl: "", now: new Date("2026-12-17T20:00:00Z"), rcpt });
assert.strictEqual(e.subject, "CO #8 signed: 998 Forth Residence", "subject has CO number, job number and name");
assert.ok(e.html.includes("998 · Forth Residence"), "job number and name");
assert.ok(e.html.includes("3x 4&quot; exterior-rated wafer lights"), "material line in the html");
assert.ok(e.html.includes("6 hrs") && e.html.includes("#3512") && e.html.includes("Dec 17"), "time, quote, signed date");
assert.ok(e.html.includes("/?jobId=1772809181439&amp;section=Change%20Orders"), "button opens the job's Change Orders");
assert.ok(!/Provide and Install 3x 4&quot; exterior/.test(e.html), "no Provide and Install on material");
assert.ok(M.looksSafe(e), "no dollar figures");
assert.ok(e.text.includes("MATERIAL\n3x 4\" exterior-rated wafer lights"), "plain-text copy too");
assert.ok(!/#[0-9a-f]{0,2}(ff|ee|dd)[0-9a-f]{0,2}00\b|yellow|#c8a|brown/i.test(e.html), "no yellow or brown");

// money: a typed dollar amount never leaves
e = M.renderEmail({ job, co: { ...c, task: "Swap fixture, owner pays $120", material: "2x pendants $45 ea" }, index: 0, jobId: "j", now: new Date(), rcpt });
assert.ok(!/\$\s?\d/.test(e.html + e.text + e.subject), "dollar amounts left out");
assert.ok(e.html.includes("[$ left out]"));
assert.ok(M.looksSafe(e));

// nothing on the CO yet
e = M.renderEmail({ job, co: { desc: "Heater" }, index: 0, jobId: "j", now: new Date(), rcpt });
assert.ok(e.html.includes("No material lines on the CO yet."));

console.log("co-signed-mail-test: ok");
