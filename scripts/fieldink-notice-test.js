// fieldink-notice-test.js — functions/fieldinkNotice.js (SW v741): grouped GC / designer
// mark notices from FieldInk contractor links. Run: node scripts/fieldink-notice-test.js
"use strict";
const fs = require("fs");
const path = require("path");
const N = require("../functions/fieldinkNotice.js");
const CW = require("../functions/duetWrites/claudeWork.js");

let fails = 0;
const ok = (c, m) => { if (!c) { fails++; console.error("FAIL " + m); } else console.log("ok   " + m); };

const GOOD = { shareId: "AbC123_xyz-0987654321abcdef", session: "s3ss10n_ABCDEFGH1234", name: "Jordan Pratt", role: "gc", marks: 12, changes: 3, notes: 9, pages: [2, 1, 2] };

console.log("body parsing:");
ok(N.parseBody({ a: 1 }).body.a === 1, "object body used as is");
ok(N.parseBody(JSON.stringify(GOOD)).body.name === "Jordan Pratt", "text/plain JSON string (sendBeacon) parsed");
ok(N.parseBody({}, Buffer.from(JSON.stringify(GOOD))).body.marks === 12, "empty parsed body falls back to rawBody");
ok(N.parseBody(Buffer.from(JSON.stringify(GOOD))).body.role === "gc", "Buffer body parsed");
ok(!!N.parseBody("not json").error, "bad JSON refused");
ok(!!N.parseBody("[1,2]").error, "JSON array refused");
ok(!!N.parseBody("").error && !!N.parseBody(undefined, undefined).error, "empty body refused");
ok(!!N.parseBody("x".repeat(N.MAX_BODY + 1)).error, "oversized body refused");

console.log("body checks:");
const c = N.checkBody(GOOD);
ok(c.ok && c.v.marks === 12 && c.v.changes === 3 && c.v.notes === 9, "good body passes");
ok(c.ok && c.v.pages.join(",") === "1,2", "pages de-duplicated and sorted");
const bad = (patch, m) => ok(!!N.checkBody({ ...GOOD, ...patch }).error, m);
bad({ shareId: "" }, "empty shareId refused");
bad({ shareId: "a/b" }, "shareId with a slash refused");
bad({ shareId: "x".repeat(65) }, "shareId over 64 refused");
bad({ session: "short" }, "session under 8 refused");
bad({ session: "x".repeat(41) }, "session over 40 refused");
bad({ session: "has space1" }, "session with a space refused");
bad({ name: "" }, "empty name refused");
bad({ name: "   " }, "blank name refused");
bad({ name: "x".repeat(61) }, "name over 60 refused");
bad({ name: 5 }, "non-text name refused");
bad({ role: "crew" }, "role other than gc / designer refused");
bad({ marks: 0 }, "0 marks refused");
bad({ marks: 2001 }, "over 2000 marks refused");
bad({ marks: 1.5 }, "fractional marks refused");
bad({ marks: "12" }, "marks as text refused");
bad({ changes: -1 }, "negative changes refused");
bad({ notes: 2.2 }, "fractional notes refused");
bad({ pages: new Array(21).fill(1) }, "over 20 pages refused");
bad({ pages: ["1"] }, "page as text refused");
bad({ pages: 3 }, "pages not a list refused");
bad({ extra: 1 }, "unknown field refused");
ok(N.checkBody({ ...GOOD, changes: undefined, notes: undefined, pages: undefined }).ok, "changes, notes, pages optional");
ok(N.checkBody({ ...GOOD, role: "designer" }).ok, "designer role ok");
ok(N.checkBody({ ...GOOD, name: "Jo $500 https://evil.example" }).v.name === "Jo 500", "name stripped of links and $");

console.log("Firestore REST decode:");
const restDoc = { name: "projects/field-ink/databases/(default)/documents/shares/X", fields: {
  kind: { stringValue: "contractor" }, role: { stringValue: "gc" }, forName: { stringValue: "Wasatch Builders" },
  baseShareId: { stringValue: "base1" }, ccJobId: { stringValue: "1712345678901" }, planName: { stringValue: "Sandlin E1.pdf" },
  revoked: { booleanValue: false }, notify: { booleanValue: true }, createdAt: { timestampValue: "2026-12-07T18:00:00Z" },
  version: { integerValue: "4" }, tags: { arrayValue: { values: [{ stringValue: "a" }, { integerValue: "2" }] } },
  m: { mapValue: { fields: { x: { doubleValue: 1.5 }, n: { nullValue: null } } } }, emptyArr: { arrayValue: {} } } };
const sd = N.decodeDoc(restDoc);
ok(sd.kind === "contractor" && sd.revoked === false && sd.notify === true && sd.version === 4, "strings, booleans, integers decoded");
ok(sd.tags[0] === "a" && sd.tags[1] === 2 && sd.m.x === 1.5 && sd.m.n === null && Array.isArray(sd.emptyArr) && sd.emptyArr.length === 0, "arrays, maps, doubles, null decoded");
ok(sd.createdAt === "2026-12-07T18:00:00Z", "timestamps kept as ISO text");
ok(JSON.stringify(N.decodeDoc(null)) === "{}" && JSON.stringify(N.decodeDoc({})) === "{}", "missing doc decodes to {}");

console.log("share checks:");
const sc = N.checkShare(sd);
ok(sc.ok && sc.share.ccJobId === "1712345678901" && sc.share.role === "gc" && sc.share.forName === "Wasatch Builders" && sc.share.planName === "Sandlin E1", "live contractor share passes (.pdf dropped)");
ok(!N.checkShare({ ...sd, kind: undefined }).ok, "crew share (no kind) refused");
ok(!N.checkShare({ ...sd, revoked: true }).ok, "revoked share refused");
ok(!N.checkShare({ ...sd, notify: false }).ok, "notify:false refused");
ok(N.checkShare({ ...sd, notify: undefined }).ok, "notify missing = on (default true)");
ok(!N.checkShare({ ...sd, ccJobId: "" }).ok && !N.checkShare({ ...sd, ccJobId: undefined }).ok, "share with no job refused");
ok(!N.checkShare({ ...sd, ccJobId: "../x" }).ok, "share with a bad job id refused");
ok(!N.checkShare(null).ok, "missing share refused");
ok(["not found", "not a contractor link", "link is off", "notices are off", "no job"].includes(N.checkShare({ ...sd, revoked: true }).why), "refusals give a short reason only");

console.log("sitting key + flag:");
const key = N.sittingKey(GOOD.shareId, GOOD.session);
ok(key === "fi-ext-AbC123_xyz-098765432-s3ss10n_ABCDEFGH", "key = fi-ext-<20 of share>-<16 of session>: " + key);
ok(N.flagIdFor(GOOD.shareId, GOOD.session) === CW.flagId(key) && CW.FLAG_ID.test(CW.flagId(key)), "flag id uses claudeWork's flagId scheme");
const job = { name: "Sandlin Residence", simproNo: "1480" };
const NOW = "2026-12-07T20:00:00.000Z";
const n1 = N.buildNotice(c.v, sc.share, job, null, NOW);
ok(!n1.why && n1.first === true && n1.result === "new", "first post makes a new flag");
const d1 = n1.flag.doc;
ok(n1.flag.id === CW.flagId(key) && n1.flag.patch === false, "new flag is a whole doc at the sitting's id");
ok(d1.title === "Jordan Pratt (GC · Wasatch Builders) added 12 marks", "title: " + d1.title);
ok(d1.detail === 'On the live plan "Sandlin E1": 3 changes, 9 notes. Sheets 1, 2. Open the plan in FieldInk to see their layer.', "detail: " + d1.detail);
ok(d1.routine === "FieldInk contractor link" && d1.kind === "other" && d1.ask === "done" && d1.status === "open", "routine, kind, ask, status");
ok(d1.jobId === "1712345678901" && d1.jobNo === "1480" && d1.jobName === "Sandlin Residence", "job id, number and name from the CC job");
ok(d1.key === key && d1.seen === 1 && d1.firstSeen === NOW && d1.lastSeen === NOW && d1.updatedAt === NOW && Array.isArray(d1.history) && d1.answer === null, "flag.post's new-flag fields");
ok(!CW.hasDollars(d1.title) && !CW.hasDollars(d1.detail), "no dollar figures");
ok(!Object.values(d1).some(x => x === undefined), "no undefined values (Firestore refuses them)");
ok(n1.push.title === d1.title && n1.push.body === "#1480 Sandlin Residence · Sandlin E1 · open FieldInk to see their layer.", "push text names the job number and name: " + n1.push.body);
const later = N.checkBody({ ...GOOD, marks: 20, changes: 1, notes: 0, pages: [3] }).v;
const n2 = N.buildNotice(later, sc.share, job, d1, "2026-12-07T20:05:00.000Z");
ok(!n2.why && n2.first === false && n2.result === "updated" && n2.flag.id === n1.flag.id, "later post in the same sitting updates the same flag, not first");
ok(n2.flag.doc.title.endsWith("added 20 marks") && n2.flag.doc.detail === 'On the live plan "Sandlin E1": 1 change. Sheet 3. Open the plan in FieldInk to see their layer.', "count and detail updated: " + n2.flag.doc.detail);
ok(n2.flag.doc.seen === 2 && n2.flag.doc.firstSeen === NOW, "seen bumped, firstSeen kept");
const done = { ...d1, status: "done", answer: { choice: "done", at: NOW } };
const n3 = N.buildNotice(later, sc.share, job, done, "2026-12-07T20:06:00.000Z");
ok(!n3.why && n3.flag.patch === true && n3.result === "alreadyAnswered" && !("status" in n3.flag.doc), "a sitting Koy already marked done is not reopened");
const one = N.buildNotice(N.checkBody({ ...GOOD, marks: 1, changes: 0, notes: 0, pages: [] }).v, { ...sc.share, forName: "", planName: "" }, job, null, NOW);
ok(one.flag.doc.title === "Jordan Pratt (GC) added 1 mark" && one.flag.doc.detail === "On the live plan. Open the plan in FieldInk to see their layer.", "singular, no company, no plan name: " + one.flag.doc.detail);
const des = N.buildNotice(N.checkBody({ ...GOOD, role: "gc" }).v, { ...sc.share, role: "designer", forName: "Studio K" }, job, null, NOW);
ok(des.flag.doc.title.startsWith("Jordan Pratt (Designer · Studio K)"), "the share's role wins over the body's");
const noNo = N.buildNotice(c.v, sc.share, { name: "Quick Job" }, null, NOW);
ok(noNo.push.body.startsWith("Quick Job · "), "job with no Simpro number still named");
ok(!!N.buildNotice(c.v, sc.share, null, null, NOW).why, "no CC job refused");

console.log("rate limit:");
const T0 = Date.UTC(2026, 11, 7, 20, 0, 0);
let st = null, pushes = 0;
const r1 = N.rateDecision(st, T0, true);
ok(r1.allowSitting && r1.push && r1.next.pushes.length === 1 && r1.next.sittings.length === 1, "first sitting pushes");
const r2 = N.rateDecision(r1.next, T0 + 60 * 1000, true);
ok(r2.allowSitting && !r2.push, "second sitting a minute later: flag yes, push no (1 per 3 minutes)");
const r3 = N.rateDecision(r2.next, T0 + 3 * 60 * 1000, true);
ok(r3.push, "3 minutes after the last push: push again");
ok(!N.rateDecision(r3.next, T0 + 4 * 60 * 1000, false).push && N.rateDecision(r3.next, T0 + 4 * 60 * 1000, false).allowSitting, "a later post in a sitting never pushes");
st = null;
for (let i = 0; i < 12; i++) { const r = N.rateDecision(st, T0 + i * 4 * 60 * 1000, true); if (r.push) pushes++; st = r.next; }
ok(pushes === N.PUSH_PER_HOUR, "at most 6 pushes in a rolling hour (got " + pushes + ")");
const r13 = N.rateDecision(st, T0 + 50 * 60 * 1000, true);
ok(!r13.allowSitting && !r13.push, "13th new sitting in an hour refused");
const rLater = N.rateDecision(st, T0 + 2 * 60 * 60 * 1000, true);
ok(rLater.allowSitting && rLater.push && rLater.next.pushes.length === 1 && rLater.next.sittings.length === 1, "old times drop out after an hour");
ok(N.rateDecision({ pushes: "junk", sittings: [null, "x"] }, T0, true).push, "junk state treated as empty");

console.log("wiring:");
const idx = fs.readFileSync(path.join(__dirname, "../functions/index.js"), "utf8");
ok(/exports\.fieldinkContractorNotice = functions\.https\.onRequest\(/.test(idx), "fieldinkContractorNotice is an onRequest function");
const fnStart = idx.indexOf("exports.fieldinkContractorNotice");
const fn = idx.slice(fnStart, idx.indexOf("\n});", fnStart));
ok(/Access-Control-Allow-Origin", "\*"/.test(fn) && /req\.method === "OPTIONS"/.test(fn) && /req\.method !== "POST"/.test(fn), "CORS *, OPTIONS answered, POST only");
ok(/_fiNotice\.parseBody\(req\.body, req\.rawBody\)/.test(fn) && /_fiNotice\.checkBody/.test(fn) && /_fiNotice\.checkShare/.test(fn), "uses the pure module's parse and checks");
ok(/firestore\.googleapis\.com\/v1\/projects\/field-ink\/databases\/\(default\)\/documents\/shares\//.test(fn), "reads the share from field-ink over REST");
// v749: a sitting is one GC request (gc_requests + its gc_inbox copy), not a claude_flags flag.
ok(!/\.(set|update|add|delete)\(/.test(fn.replace(/tx\.set\(reqRef|tx\.set\(rateRef|res\.set\(/g, "")), "writes only the request and the rate doc");
ok(/collection\("gc_requests"\)/.test(fn) && /collection\("fieldink_ext_notices"\)/.test(fn) && !/collection\("claude_flags"\)/.test(fn), "gc_requests + fieldink_ext_notices, no flag");
ok(/gcPortal\.markupRequestFrom\(/.test(fn) && /gcWriteInboxCopy\(reqRef\.id, out\.req\)/.test(fn), "request built by markupRequestFrom, crew copy written");
ok(/sendToName\("Koy", \{[^}]*section: "GC Requests"/.test(fn) && /out\.push/.test(fn), "push to Koy only when the decision says so, opens GC Requests");
const app = fs.readFileSync(path.join(__dirname, "../src/App.js"), "utf8");
const key2 = (app.match(/const fieldinkApp = initializeApp\(\{\s*apiKey: "([^"]+)"/) || [])[1];
ok(key2 && idx.includes(`FIELDINK_REST_KEY = "${key2}"`), "REST key is field-ink's own web apiKey from App.js");

console.log("v776 crew mark alert:");
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const TOK = "eyJhbGciOiJSUzI1NiJ9." + b64({ aud: "field-ink", sub: "crewUid123456" }) + ".c2ln";
const CREW = { shareId: "AbC123_xyz-0987654321abcdef", session: "s3ss10n_ABCDEFGH1234", idToken: TOK, marks: 6, changes: 0, notes: 6, pages: [3, 1] };
const cb = N.checkCrewBody(CREW);
ok(cb.ok && cb.v.marks === 6 && cb.v.idToken === TOK && cb.v.pages.join() === "1,3" && !("name" in cb.v), "crew body checked; no name taken from the phone");
ok(!!N.checkCrewBody({ ...CREW, name: "Fake" }).error, "a name in the body is refused (the roster names them)");
ok(!!N.checkCrewBody({ ...CREW, idToken: "nope" }).error, "no sign-in token: refused");
ok(!!N.checkCrewBody({ ...CREW, marks: 0 }).error, "zero marks refused");
ok(N.tokenUid(TOK) === "crewUid123456", "uid read from a field-ink token");
ok(N.tokenUid("x." + b64({ aud: "other-project", sub: "crewUid123456" }) + ".y") === "", "a token for another project gives no uid");
ok(N.checkCrewIdentity({ crewId: "u1", crewName: "T" }, { name: "Trever Worley", role: "editor", active: true }).name === "Trever Worley", "the roster row names the person");
ok(!!N.checkCrewIdentity({ crewId: "u1" }, { name: "T", role: "viewer", active: true }).why, "a Viewer gets no alert sent");
ok(!!N.checkCrewIdentity(null, null).why && !!N.checkCrewIdentity({ crewId: "u1" }, null).why, "no binding or no roster row: nothing");
ok(N.checkCrewShare({ ccJobId: "j1", planName: "Perkes Redlines.pdf" }).share.planName === "Perkes Redlines", "a plan's live link with a job");
ok(!!N.checkCrewShare({ kind: "contractor", ccJobId: "j1" }).why && !!N.checkCrewShare({ ccJobId: "j1", revoked: true }).why && !!N.checkCrewShare({}).why, "contractor link, turned-off link, no job: nothing");
const cn = N.buildCrewNotice(cb.v, { name: "Trever Worley" }, { ccJobId: "j1", planName: "Perkes Redlines" }, { name: "Perkes Residence", simproNo: "1484" }, null, "2026-12-09T16:00:00.000Z");
ok(cn.flag && /^flg_/.test(cn.flag.id) && cn.first && cn.push.title === "Trever Worley added 6 marks", "one My Day item per sitting, alert says who and how many");
ok(/#1484 Perkes Residence/.test(cn.push.body) && /Crew — Trever Worley/.test(cn.flag.doc.detail || JSON.stringify(cn.flag.doc)), "alert names the job by number and name; item names their layer");
ok(!/\$/.test(JSON.stringify(cn)), "no dollar figures");
const fnStart2 = idx.indexOf("exports.fieldinkCrewNotice");
const fn2 = idx.slice(fnStart2, idx.indexOf("\n});", fnStart2));
ok(fnStart2 > 0 && /authorization: "Bearer " \+ v\.idToken/.test(fn2) && /crewdevices\//.test(fn2) && /crewroster\//.test(fn2), "identity read from field-ink WITH the phone's token");
ok(/collection\("claude_flags"\)/.test(fn2) && /collection\("fieldink_crew_notices"\)/.test(fn2) && /sendToName\("Koy"/.test(fn2), "writes the My Day item + rate doc, pushes to Koy");
ok(!/\.(update|add|delete)\(/.test(fn2), "no other writes");

if (fails) { console.error(`\n${fails} failure(s)`); process.exit(1); }
console.log("\nfieldink-notice-test: all passed");
