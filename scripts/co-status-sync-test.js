#!/usr/bin/env node
// co-status-sync-test: functions/coStatusSync.js — CO status from a Simpro quote.
// It never creates a CO; it only moves Needs to be Sent / Pending COs, and an archived quote
// only denies a CO when its archive reason is a real decline.
const assert = require("assert");
const C = require("../functions/coStatusSync.js");
const q = (name, reason) => ({ Status: { Name: name }, ArchiveReason: reason === undefined ? null : reason });

assert.strictEqual(C.syncMode(null), "off");
assert.strictEqual(C.syncMode({ enabled: false }), "off");
assert.strictEqual(C.syncMode({ enabled: true }), "live", "the old switch still means live");
assert.strictEqual(C.syncMode({ mode: "dry", enabled: true }), "dry", "mode wins");
assert.strictEqual(C.syncMode({ mode: "nonsense" }), "off");

assert.strictEqual(C.statusFor(q("Quote - Convert to Job")).to, "approved");
assert.strictEqual(C.statusFor(q("Quote: Sent, Pending Response")).to, "pending");
assert.strictEqual(C.statusFor(q("Quote: Change Order - Waiting on GC")).to, "pending");
assert.strictEqual(C.statusFor(q("Quote: Won - Verbal")).to, null, "verbal isn't signed");
assert.strictEqual(C.statusFor(q("Quote - Archive Quote", { ID: 6, ArchiveReason: "Customer Changed Mind" })).to, "denied");
assert.strictEqual(C.statusFor(q("Quote - Archive Quote", { ID: 2, ArchiveReason: "Quote Cancelled/Will not carry out works" })).to, "denied");
assert.strictEqual(C.statusFor(q("Quote - Archive Quote", { ID: 16, ArchiveReason: "Superseded by revision" })).to, null, "a revision isn't a no");
assert.strictEqual(C.statusFor(q("Quote - Archive Quote", { ID: 3, ArchiveReason: "User Error" })).to, null);
assert.strictEqual(C.statusFor(q("Quote - Archive Quote", null)).to, null, "no reason leaves it alone");
assert.strictEqual(C.statusFor(q("Quote - Archive Quote", {})).to, null);

const conv = q("Quote - Convert to Job");
assert.deepStrictEqual(C.planFlip({ coStatus: "needs_sending" }, conv).to, "approved");
assert.deepStrictEqual(C.planFlip({}, conv).from, "needs_sending", "blank status = needs to be sent");
assert.strictEqual(C.planFlip({ coStatus: "pending" }, q("Quote: Sent, Pending Response")), null, "already there, no write");
for (const done of ["approved", "scheduled", "completed", "converted", "denied"]) {
  assert.strictEqual(C.planFlip({ coStatus: done }, q("Quote - Archive Quote", { ID: 1 })), null, done + " is never touched");
}
console.log("co-status-sync-test: ok");
