// GC Portal projection unit tests — run: node scripts/gcportal-test.js
// Guards the outbound wall (functions/gcPortal.js). Exit 0 = all pass.
"use strict";
const {
  PROJECTION_VERSION, gcKeyOf, stripHtml, hashOf, makeToken, makeSlug, makeContactId, cleanLogoUrl, cleanSupersPatch, plansView, punchView, jobIdsViewFor, portalManifestFor, portalShortName, portalHtmlFor, portalCardFor, projectJobForPortal, jobBelongsToLink,
  publishHashOf, simproNoKey, customerIdFor, customerFromSimproJob, customerMapTodo, cleanCustomerIds, gcInboxDocFrom, trimRequestStatuses, canRespondToGcRequest, gcRequestCrewNames, changeOrderCounts, completedAtOf, ymdOf, isoOf,
} = require("../functions/gcPortal.js");
const GP = require("../functions/gcPortal.js");

let failures = 0;
function t(name, cond, detail) {
  if (cond) { console.log("  ok  " + name); }
  else { failures++; console.error("  FAIL " + name + (detail ? " — " + detail : "")); }
}

// ── fixture: a job shaped like real docs (incl. everything that must NOT leak)
const FIXTURE = {
  name: "Kwellerish <b>Residence</b>",
  address: "1042 W Skyridge Dr",
  simproNo: "1107",
  updated_at: "2026-07-16T12:00:00.000Z",
  gc: "  Robison  ",
  // ---- plans (v405): folder link + uploaded plan files; only name+url may cross
  planLink: "https://drive.google.com/drive/folders/PLANFOLDER",
  planFiles: [
    { id: "1", name: "<b>Cowdrey</b> lighting schedule.pdf", url: "https://firebasestorage.googleapis.com/v0/b/x/o/jobs%2F1%2Fplans%2F1.pdf?alt=media&token=tok", storagePath: "jobs/1/plans/STORAGEPATH.pdf", type: "application/pdf", size: 275954 },
    { id: "2", name: "insecurefile.pdf", url: "http://firebasestorage.googleapis.com/x.pdf", storagePath: "jobs/1/plans/2.pdf" },
    null,
  ],
  archived: false,
  // ---- forbidden internals (leak-guard targets) ----
  simproMargin: 42.5,
  simproMarginIsEst: false,
  netPL: 129000,
  roughNotes: "SECRET internal note about pricing",
  finishNotes: "SECRET finish note",
  accessNote: "lockbox code 4421",
  statusUpdate: "internal only",
  dailyUpdates: [{ text: "internal daily" }],
  foreman: "Keegan Wilkinson",
  lead: "Gage Lund",
  flagNote: "GC is slow to pay",
  panelBeforeGen: { secret: true },
  // ---- allowed content ----
  roughStage: "60%", roughStatus: "inprogress", roughStatusDate: "",
  roughProjectedStart: "6/4/2026", roughScheduledEnd: "",
  roughInspectionResult: "pass", roughInspectionDate: "7/1/2026",
  finishStage: "0%", finishStatus: "", finishStatusDate: "",
  finishProjectedStart: "9/1/2026", finishScheduledEnd: "",
  finalInspectionResult: "", finalInspectionDate: "",
  qcStatus: "fixed", finishQcStatus: "",
  matterportStatus: "scheduled",
  matterportLink: "https://my.matterport.com/show/?m=abc123",
  matterportLinks: [
    { label: "Rough as-built", url: "https://my.matterport.com/show/?m=abc123" },
    { label: "bad", url: "javascript:alert(1)" },
    { label: "insecure", url: "http://my.matterport.com/show/?m=plain" },
  ],
  changeOrders: [
    { coStatus: "pending", quote: "Q-1", desc: "secret co detail" },
    { coStatus: "completed", desc: "done co" },
  ],
  roughPunch: {
    main: {
      rooms: [{
        name: "Garage",
        items: [
          { id: "1", text: "Outlets <div>different heights</div>&nbsp;", done: true, fromQC: true, checkedBy: "Gage Lund", addedBy: "Koy Wilkinson", checkedAt: "9/14/2026", checkedAtTs: "2026-09-14T18:00:00.000Z", photos: [{ url: "https://x/PHOTOSECRET.jpg" }], note: "PUNCHNOTESECRET" },
          { id: "2", text: "normal crew punch item", done: false, waiting: true, waitingOn: "countertop install by GC" },
          { id: "2b", text: "GC asked for this one", done: false, fromGC: true, addedBy: "Austin" },
        ],
      }],
      general: [{ id: "3", text: "Move wafers&nbsp;closet", done: true, fromQC: true, checkedBy: "Trever Worley" }],
      hotcheck: [],
    },
    upper: { rooms: [], general: [{ id: "4", text: "open general item", done: false }], hotcheck: [] },
  },
  finishPunch: { main: { rooms: [], general: [], hotcheck: [] } },
  returnTrips: [
    {
      id: "rt1",
      scope: "A few outlets need to move for cabinets&nbsp;<div>Locations from Austin&nbsp;</div>",
      material: "SECRET 30' 12/2 material list",
      assignedTo: "Gage Lund",
      rtStatus: "needs", needsSchedule: true, rtScheduled: false,
      scheduledDate: "", rtStatusDate: "7/31/2026",
      needsByStart: "", needsByEnd: "",
      signedOff: false, signedOffDate: "",
      punch: [
        { id: "p1", text: "<p style=\"font-size:17px\">extend laundry outlets</p>", done: false },
        { id: "p2", text: "raise 2 outlets", done: false },
      ],
      photos: [{ url: "https://firebasestorage.example/x.jpg" }],
    },
  ],
  roughQuestions: {
    upper: [
      { id: "q1", question: "Heights for <b>stair lights</b>?", done: false, for: "Haley" },
      { id: "q2", question: "Garage door openers", done: true, for: "Mark Wintzer Team", answer: "side mount SECRET-ish" },
    ],
    main: [
      { id: "q3", question: "Sauna specs", done: false, for: "Mark Wintzer Team" },
      { id: "q4", question: "answered one", done: true },
    ],
    // internal, NEVER shared (not in any share's ids; `for` matches no share
    // name) → must be invisible to the GC (audience gate).
    basement: [
      { id: "qInt", question: "SECRET internal: check margin before quoting Robison extra runs", done: false, for: "Office" },
    ],
  },
  finishQuestions: { upper: [], main: [], basement: [] },
  questionShares: [
    { id: "s1", name: "Haley - Design", ids: ["q1", "q2", "q4"], createdAt: "2026-07-01", updatedAt: "2026-07-07" },
    { id: "s2", name: "Team", ids: ["q3", "zzz-unknown"], createdAt: "2026-07-14" },
  ],
};

console.log("gcKeyOf:");
t("normalizes case+space", gcKeyOf("  Robison  ") === "robison");
t("collapses inner whitespace", gcKeyOf("Mark   Wintzer\tCompany") === "mark wintzer company");
t("empty-safe", gcKeyOf(null) === "");

console.log("stripHtml:");
t("strips tags+entities", stripHtml("Outlets <div>diff</div>&nbsp;heights") === "Outlets diff heights");
t("strips style-heavy p", stripHtml('<p style="x">extend</p>') === "extend");
// XSS regression (Piece 1 review): entity-encoded markup must NOT re-materialize
t("no re-materialized tag", !/[<>]/.test(stripHtml("&lt;img src=x onerror=alert(1)&gt;")), stripHtml("&lt;img src=x onerror=alert(1)&gt;"));
t("no double-encoded script", !/[<>]/.test(stripHtml("&lt;b&gt;&amp;lt;script&amp;gt;alert(1)&amp;lt;/script&amp;gt;&lt;/b&gt;")), stripHtml("&lt;b&gt;&amp;lt;script&amp;gt;alert(1)&amp;lt;/script&amp;gt;&lt;/b&gt;"));
t("drops unterminated trailing tag", !/[<>]/.test(stripHtml("see plans <not closed")), stripHtml("see plans <not closed"));
t("benign angle text survives readably", stripHtml("run 12/2 &lt;- from panel") === "run 12/2 - from panel", stripHtml("run 12/2 &lt;- from panel"));

console.log("hash/token/slug:");
t("hash stable", hashOf({ a: 1, b: [1, 2] }) === hashOf({ b: [1, 2], a: 1 }));
t("hash differs on change", hashOf({ a: 1 }) !== hashOf({ a: 2 }));
t("token unguessable-ish", makeToken().length === 20 && makeToken() !== makeToken());
const slug = makeSlug("Robison Build Co");
t("slug shape", /^robison-build-co-[a-z0-9]{4}$/.test(slug), slug);

console.log("jobBelongsToLink (membership):");
const L = { gcKey: "robison", jobIdsInclude: [], jobIdsExclude: [] };
t("matches by gcKey", jobBelongsToLink("j1", { gc: "Robison " }, L) === true);
t("non-match excluded", jobBelongsToLink("j1", { gc: "Someone Else" }, L) === false);
t("exclude hides a match", jobBelongsToLink("j1", { gc: "Robison" }, { ...L, jobIdsExclude: ["j1"] }) === false);
t("include force-adds a non-match", jobBelongsToLink("j2", { gc: "Other" }, { ...L, jobIdsInclude: ["j2"] }) === true);
t("exclude beats include", jobBelongsToLink("j3", { gc: "Robison" }, { ...L, jobIdsInclude: ["j3"], jobIdsExclude: ["j3"] }) === false);
t("null-safe", jobBelongsToLink("j", null, L) === false && jobBelongsToLink("j", {}, null) === false);

console.log("projection:");
const v = projectJobForPortal("1773092930059", FIXTURE);
t("returns a view", !!v);
t("identity fields", v.id === "1773092930059" && v.name === "Kwellerish Residence" && v.simproNo === "1107");
t("archived excluded", projectJobForPortal("x", { ...FIXTURE, archived: true }) === null);
t("v440: Matterport hidden in Job Sections -> portal gets no status or links", (() => {
  const h = projectJobForPortal("x", { ...FIXTURE, hiddenSections: { matterport: true } });
  return h && h.matterport && h.matterport.status === "" && h.matterport.links.length === 0;
})());
t("v440: Matterport turned back on -> status + links return", (() => {
  const h = projectJobForPortal("x", { ...FIXTURE, hiddenSections: { matterport: false } });
  return h && h.matterport.status === "scheduled" && h.matterport.links.length > 0;
})());

console.log("leak-guard (forbidden content must be absent):");
const json = JSON.stringify(v).toLowerCase();
[
  ["simpromargin", "margin field"], ["netpl", "net P/L"], ["129000", "P/L value"],
  ["42.5", "margin value"], ["secret", "any SECRET string"], ["lockbox", "access note"],
  ["internal", "internal notes"], ["slow to pay", "flag note"], ["material", "RT material list"],
  ["30' 12/2", "material contents"], ["dailyupdates", "daily updates"],
  ["panelbeforegen", "panel snapshot"], ["side mount secret", "answer text (answers not in v1 mirror)"],
  ["storagepath", "plan file storage path"], ["275954", "plan file size"], ["insecurefile", "http plan file"],
  ["photosecret", "punch item photo"], ["punchnotesecret", "punch item note"], ["gage lund", "punch checkedBy (full name)"], ["addedby", "punch addedBy"],
].forEach(([needle, label]) => t("no leak: " + label, !json.includes(needle), "found '" + needle + "'"));
// v6: the foreman's name is shown on purpose, but only in the `foreman` key.
t("no leak: foreman name outside the foreman key", (() => {
  const rest = { ...v }; delete rest.foreman;
  return !JSON.stringify(rest).toLowerCase().includes("keegan");
})());

console.log("allowlist content present:");
t("rough phase", v.rough.stage === "60%" && v.rough.inspection === "pass");
t("punch open counts", v.rough.punchOpen === 3 && v.finish.punchOpen === 0, JSON.stringify([v.rough.punchOpen, v.finish.punchOpen]));
t("qc items = fromQC only", v.qc.items.length === 2 && v.qc.items.every((q) => q.text && !q.text.includes("<")));
t("v5: qc items carry no crew name (no fixedBy)", v.qc.items.every((q) => !("fixedBy" in q)) && Object.keys(v.qc.items[0]).sort().join(",") === "done,text,where" && !json.includes("trever"), JSON.stringify(v.qc.items));
t("matterport keeps https links only", v.matterport.links.length === 1 && v.matterport.links[0].url.startsWith("https://"), JSON.stringify(v.matterport.links));
t("matterport label", v.matterport.links[0].label === "Rough as-built");
t("plans: folder link first, then https files only", v.plans.length === 2 && v.plans[0].kind === "link" && v.plans[0].url.endsWith("PLANFOLDER") && v.plans[1].kind === "file", JSON.stringify(v.plans));
t("plans: file name stripped of tags", v.plans[1].label === "Cowdrey lighting schedule.pdf", v.plans[1].label);
t("plans: only label/kind/url/at cross (v771 at)", Object.keys(v.plans[1]).sort().join(",") === "at,kind,label,url");
t("plans: empty when the job has none", projectJobForPortal("x", { ...FIXTURE, planLink: "", planFiles: [] }).plans.length === 0);
t("plans: http folder link dropped, missing fields safe", plansView({ planLink: "http://drive.google.com/x" }).length === 0 && plansView({}).length === 0);
t("projection shape is stamped: PROJECTION_VERSION must be bumped when the top-level keys change",
  PROJECTION_VERSION === 15 && Object.keys(v).sort().join(",") === "address,asks,changeOrders,completedAt,daily,finish,foreman,hiddenPlanShares,id,matterport,name,plans,punch,qc,questions,quickJob,quickJobStatus,redlineWalk,returnTrips,rough,simproNo,tempPed,updatedAt",
  "keys=" + Object.keys(v).sort().join(",") + " version=" + PROJECTION_VERSION);
t("hiddenPlanShares: string ids only, capped", (() => { const r = projectJobForPortal("x", { ...FIXTURE, hiddenPlanShares: ["s1", 7, null, "s2"] }).hiddenPlanShares; return r.length === 2 && r[0] === "s1" && projectJobForPortal("x", FIXTURE).hiddenPlanShares.length === 0; })());
console.log("punch lists (v407):");
t("punch: counts (open incl. waiting, done, waiting)", v.punch.rough.open === 3 && v.punch.rough.done === 2 && v.punch.rough.waiting === 1, JSON.stringify([v.punch.rough.open, v.punch.rough.done, v.punch.rough.waiting]));
t("punch: item keys are exactly the allowlist", (() => { const keys = "done,doneDate,doneTs,fromGC,text,waiting,waitingOn,where,zone"; return v.punch.rough.items.every((it) => Object.keys(it).sort().join(",") === keys); })(), JSON.stringify(Object.keys(v.punch.rough.items[0]).sort()));
t("punch: waiting item carries its reason; non-waiting carries none", (() => { const w = v.punch.rough.items.find((it) => it.waiting); const o = v.punch.rough.items.find((it) => !it.waiting && !it.done); return w && w.waitingOn === "countertop install by GC" && o && o.waitingOn === ""; })());
t("punch: done item carries date + ts, stripped text, zone label + room", (() => { const d = v.punch.rough.items.find((it) => it.done && it.doneDate === "9/14/2026"); return d && d.doneTs.startsWith("2026-09-14") && d.text === "Outlets different heights" && d.zone === "Main Level" && d.where === "Garage"; })(), JSON.stringify(v.punch.rough.items.filter((it) => it.done)));
t("punch: from-GC marker", v.punch.rough.items.some((it) => it.fromGC && it.text === "GC asked for this one") && !v.punch.rough.items.find((it) => it.text === "normal crew punch item").fromGC);
t("punch: general bucket has empty room, hotcheck labeled", (() => { const g = v.punch.rough.items.find((it) => it.text === "open general item"); return g && g.where === "" && g.zone === "Upper Level"; })());
t("punch: open items first, done sorted newest first", (() => { const its = v.punch.rough.items; const firstDone = its.findIndex((it) => it.done); return its.slice(0, firstDone).every((it) => !it.done) && its.slice(firstDone).every((it) => it.done); })());
t("punch: empty/garbage safe", punchView(null).open === 0 && punchView("x").items.length === 0 && punchView({ main: { rooms: [{ items: [null, { text: "" }] }] } }).items.length === 0);
t("punch: caps (80 open / 60 done)", (() => { const big = { main: { general: Array.from({ length: 200 }, (_, i) => ({ text: "i" + i, done: i % 2 === 0, checkedAtTs: "2026-01-01T00:00:00.000Z" })) } }; const pv = punchView(big); return pv.open === 100 && pv.done === 100 && pv.items.length === 140; })());
t("punch: added floor shows its label, not its key (v740)", (() => { const pv = punchView({ extras: [{ key: "extra_exterior_1792441868924", label: "Exterior" }], extra_exterior_1792441868924: { general: [{ text: "EV charger" }] } }); return pv.items.length === 1 && pv.items[0].zone === "Exterior"; })());
t("punch: added floor with no label drops extra_ and the timestamp (v740)", (() => { const pv = punchView({ extra_pool_house_1776205847625: { general: [{ text: "x" }] } }); return pv.items[0].zone === "Pool house"; })());
t("punch: extras list itself is never read as a floor (v740)", punchView({ extras: [{ key: "extra_a_1700000000000", label: "A" }] }).items.length === 0);
t("punch: waiting ignored on done items", punchView({ main: { general: [{ text: "x", done: true, waiting: true, waitingOn: "y" }] } }).waiting === 0);

console.log("per-link manifest (v409):");
const MLINK = { token: "gcp_test_token_robison", label: "Robison <b>Build</b> Co", accentColor: "#4A5D3A", revoked: false };
const M = portalManifestFor(MLINK);
t("manifest: start_url + id = /p/<token>, scope /p/ (never the crew app's /)", M && M.start_url === "/p/gcp_test_token_robison" && M.id === M.start_url && M.scope === "/p/");
t("manifest: name stripped, icon name says Homestead × GC", M.name === "Robison Build Co · Homestead Electric" && M.short_name === "Homestead × Robison", M.short_name);
t("short name: filler words skipped", portalShortName({ label: "Mark Wintzer Company" }) === "Homestead × Mark Wintzer" && portalShortName({ label: "City Point Homes" }) === "Homestead × City Point");
t("short name: all-filler label falls back to first two words", portalShortName({ label: "The Home Company" }) === "Homestead × The Home");
t("short name: super link uses the company name, not the label", portalShortName({ kind: "super", gc: "Mark Wintzer Company", label: "Mark Wintzer Company — Austin Allen", viewName: "Austin Allen" }) === "Homestead × Mark Wintzer");
t("short name: super link label-only (no gc field) strips the — suffix", portalShortName({ kind: "super", label: "Robison Build Co — Austin Allen", viewName: "Austin Allen" }) === "Homestead × Robison");
t("short name: empty label → Homestead", portalShortName({ label: "" }) === "Homestead");
t("manifest: theme from accent, standalone, icons", M.theme_color === "#4A5D3A" && M.display === "standalone" && M.icons.length === 2 && M.background_color === "#F2F3F6");
t("manifest: bad accent → default blue", portalManifestFor({ ...MLINK, accentColor: "red" }).theme_color === "#3B5BA5");
t("manifest: missing label → Homestead Electric", portalManifestFor({ ...MLINK, label: "" }).name === "Homestead Electric · Homestead Electric".replace(" · Homestead Electric", "") + " · Homestead Electric");
t("manifest: revoked / missing / bad token → null", portalManifestFor({ ...MLINK, revoked: true }) === null && portalManifestFor(null) === null && portalManifestFor({ ...MLINK, token: "" }) === null && portalManifestFor({ ...MLINK, token: "a/b" }) === null);
t("manifest: nothing but identity crosses", Object.keys(M).sort().join(",") === "background_color,description,display,icons,id,name,orientation,scope,short_name,start_url,theme_color");

console.log("portal html (v410):");
const SHELL = '<!doctype html><html><head><meta charset="utf-8"/><meta name="theme-color" content="#09090f"/><meta name="apple-mobile-web-app-title" content="Homestead"/><title>Homestead Electric</title><link rel="manifest" href="/manifest.json"/></head><body><div id="root"></div><script src="/static/js/main.abc.js"></script></body></html>';
const H = portalHtmlFor(SHELL, MLINK);
t("html: manifest link swapped to /gc/manifest/<token>", H.includes('<link rel="manifest" href="/gc/manifest/gcp_test_token_robison">') && !H.includes("/manifest.json"));
t("html: apple title = icon name, theme = accent, title = label", H.includes('content="Homestead × Robison"') && H.includes('content="#4A5D3A"') && H.includes("<title>Robison Build Co · Homestead Electric</title>"));
t("html: body/scripts untouched", H.includes('<div id="root"></div><script src="/static/js/main.abc.js"></script>'));
t("html: revoked / missing link → shell untouched", portalHtmlFor(SHELL, { ...MLINK, revoked: true }) === SHELL && portalHtmlFor(SHELL, null) === SHELL);
t("html: label is escaped", !portalHtmlFor(SHELL, { ...MLINK, label: 'X "<script>" Co' }).includes('<title>X "<script>'));
t("html: preview card tags in <head>", H.includes('<meta property="og:title" content="Robison Build Co · Homestead Electric">') && H.includes('<meta property="og:image" content="https://homestead-electric.vercel.app/og-portal.png?v=1">') && H.includes('summary_large_image') && H.indexOf("og:title") < H.indexOf("</head>"));
t("html: description replaced, builder wording", H.includes('name="description" content="Your builder portal with Homestead Electric'));
t("card: super link shows the company, never the person", portalCardFor({ kind: "super", gc: "Mark Wintzer Company", label: "Mark Wintzer Company — Austin Allen" }).title === "Mark Wintzer Company · Homestead Electric" && portalCardFor({ kind: "super", label: "Robison Build Co — Austin Allen" }).title === "Robison Build Co · Homestead Electric");
t("card: design team wording", /design portal/.test(portalCardFor({ label: "CopperHAUS", audience: "designer" }).description));
t("card: empty label → Homestead Electric", portalCardFor({ label: "" }).title === "Homestead Electric");
t("html: old og tags dropped, one og:title", (() => { const h = portalHtmlFor(SHELL.replace("</head>", '<meta property="og:title" content="old"></head>'), MLINK); return (h.match(/og:title/g) || []).length === 1 && !h.includes('content="old"'); })());
t("html: card text escaped", !portalHtmlFor(SHELL, { ...MLINK, label: 'X "<b>" Co' }).includes('content="X "<b>'));
t("card: a link with a logo gets the drawn Homestead × logo image", /^https:\/\/homestead-electric\.vercel\.app\/gc\/card\/gcp_t1\?v=[0-9a-z]{1,8}$/.test(portalCardFor({ label: "Robison", token: "gcp_t1", logoUrl: "/gc-logo-robison.png" }).image));
t("card: no logo / bad logo / bad token → plain Homestead image", [{ label: "R", token: "gcp_t1" }, { label: "R", token: "gcp_t1", logoUrl: "javascript:x" }, { label: "R", token: "a/b", logoUrl: "/x.png" }].every((l) => portalCardFor(l).image === "https://homestead-electric.vercel.app/og-portal.png?v=1"));
t("card: image address changes when the logo does", portalCardFor({ token: "gcp_t1", logoUrl: "/a.png" }).image !== portalCardFor({ token: "gcp_t1", logoUrl: "/b.png" }).image);
{
  const pc = require("../functions/portalCard.js");
  const px = (r, g, b, a, n) => { const o = []; for (let i = 0; i < n; i++) o.push(r, g, b, a); return Uint8Array.from(o); };
  const join = (...xs) => Uint8Array.from(xs.flatMap((x) => Array.from(x)));
  const wm = (rgba, w, h) => Array.from(pc.whiteMask(Uint8Array.from(rgba), w, h));
  { const m = wm([...px(40, 40, 40, 255, 3), ...px(0, 0, 0, 0, 97)], 10, 10);
    t("logo: see-through logo keeps its shape, all white", m[0] === 255 && m[1] === 255 && m[2] === 255 && m[3] === 255 && m[3 * 4 + 3] === 0); }
  { const W = 10, H = 10, a = []; for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const ink = x >= 4 && x <= 5 && y >= 4 && y <= 5; a.push(...(ink ? [200, 90, 40, 255] : [255, 255, 255, 255])); }
    const m = wm(a, W, H);
    t("logo: solid white background goes see-through, the logo turns white", m[3] === 0 && m[(4 * W + 4) * 4 + 3] === 255 && m[(4 * W + 4) * 4] === 255); }
  { const W = 20, H = 20, a = [];
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const inBox = x >= 2 && x <= 17 && y >= 2 && y <= 17, ink = x >= 8 && x <= 11 && y >= 8 && y <= 11;
      a.push(...(!inBox ? [0, 0, 0, 0] : ink ? [60, 140, 60, 255] : [255, 255, 255, 255]));
    }
    const m = wm(a, W, H);
    t("logo: a white box inside a see-through picture is taken out too (Aspen Lane)", m[(3 * W + 3) * 4 + 3] === 0 && m[(9 * W + 9) * 4 + 3] === 255 && m[0 * 4 + 3] === 0); }
  // v810 (Rakk Construction): a logo that runs off the sides of a white box, so only part of the edge is white
  { const W = 20, H = 20, a = [];
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const ink = y >= 5 && y <= 14 && (x <= 7 || x >= 12);   // two bars touching the left and right edges
      a.push(...(ink ? [40, 40, 50, 255] : [255, 255, 255, 255]));
    }
    const m = wm(a, W, H);
    t("v810: a logo running off the sides of a white box: the white goes see-through, the logo turns white (not a white square)", m[(0 * W + 10) * 4 + 3] === 0 && m[(10 * W + 0) * 4 + 3] === 255 && m[(10 * W + 10) * 4 + 3] === 0); }
  { const W = 10, H = 10, a = []; for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) a.push(x * 25, y * 25, 255 - x * 12 - y * 12, 255);
    const m = wm(a, W, H);
    t("v810: a photo-like picture with no one edge colour is left as it was", m.filter((v, i) => i % 4 === 3).every((v) => v === 255)); }
  // v815 (Mark Wintzer): a white mark on a black circle, the circle on see-through or on a light square
  for (const corner of [[0, 0, 0, 0], [230, 230, 230, 255]]) {
    const W = 120, H = 120, a = [];
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const inDisc = (x - 59.5) ** 2 + (y - 59.5) ** 2 <= 59 ** 2, mark = x >= 35 && x <= 85 && y >= 50 && y <= 62 && x % 4 < 2;   // letter-like strokes
      a.push(...(!inDisc ? corner : mark ? [255, 255, 255, 255] : [0, 0, 0, 255]));
    }
    const m = pc.whiteMask(Uint8Array.from(a), W, H);
    const al = (x, y) => m[(y * W + x) * 4 + 3];
    t("v815: a white mark on a black circle (" + (corner[3] ? "light square" : "see-through") + "): only the mark shows, no white disc", al(60, 56) === 255 && al(62, 56) === 0 && al(60, 30) === 0 && al(60, 95) === 0 && al(2, 2) === 0 && !pc.isPlainShape(m, W, H));
  }
  { const W = 60, H = 60, a = [];
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) a.push(255, 255, 255, (x - 29.5) ** 2 + (y - 29.5) ** 2 <= 29 ** 2 ? 255 : 0);
    t("v815: a logo that drew as a plain white disc counts as failed (next try or the plain card)", pc.isPlainShape(Uint8Array.from(a), W, H) === true); }
  { const W = 60, H = 20, a = [];
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) a.push(255, 255, 255, (y >= 4 && y <= 15 && x % 8 < 3) ? 255 : 0);
    t("v815: a thin word-style logo is not a plain shape", pc.isPlainShape(Uint8Array.from(a), W, H) === false); }
  t("logo: fetch address only https or a bundled path", pc.logoFetchUrl("/gc-logo-robison.png") === "https://homestead-electric.vercel.app/gc-logo-robison.png" && pc.logoFetchUrl("http://x/y.png") === "" && pc.logoFetchUrl("//x/y.png") === "");
}

console.log("per-super link views (v407):");
const LNK = [
  { kind: "company", revoked: false, supersByJob: { j1: ["c_a", "c_b"], j2: ["c_b"] } },
  { kind: "company", revoked: false, supersByJob: { j3: ["c_a"] } },
  { kind: "company", revoked: true,  supersByJob: { j9: ["c_a"] } },
  { kind: "super",   revoked: false, viewContactId: "c_a", supersByJob: { j8: ["c_a"] } },
];
t("union across active company links", jobIdsViewFor(LNK, "c_a").sort().join(",") === "j1,j3");
t("revoked company link and super links never contribute", !jobIdsViewFor(LNK, "c_a").includes("j9") && !jobIdsViewFor(LNK, "c_a").includes("j8"));
t("other contact", jobIdsViewFor(LNK, "c_b").sort().join(",") === "j1,j2");
t("unknown / empty contact → []", jobIdsViewFor(LNK, "c_zzz").length === 0 && jobIdsViewFor(LNK, "").length === 0 && jobIdsViewFor(null, "c_a").length === 0);
t("plans: files capped at 12", plansView({ planFiles: Array.from({ length: 20 }, (_, i) => ({ name: "f" + i, url: "https://x/" + i })) }).length === 12);

console.log("cleanSupersPatch (office per-job super patch, v405):");
t("valid patch passes", JSON.stringify(cleanSupersPatch({ "1772828648934": ["c_a", "c_b"] })) === JSON.stringify({ "1772828648934": ["c_a", "c_b"] }));
t("empty array = clear (kept)", JSON.stringify(cleanSupersPatch({ j1: [] })) === JSON.stringify({ j1: [] }));
t("dedupes, strips tags, caps at 6", (() => { const r = cleanSupersPatch({ j1: ["a", "a", "<b>b</b>", "c", "d", "e", "f", "g"] }); return r.j1.length === 6 && r.j1[1] === "b"; })());
t("id clipped to 40", cleanSupersPatch({ j1: ["x".repeat(80)] }).j1[0].length === 40);
t("bad job ids dropped (dots, slashes, overlong, empty)", cleanSupersPatch({ "a.b": ["c"], "a/b": ["c"], [("x".repeat(65))]: ["c"], "": ["c"] }) === null);
t("non-array value dropped", cleanSupersPatch({ j1: "c_a" }) === null);
t("non-object → null", cleanSupersPatch(null) === null && cleanSupersPatch(["j1"]) === null && cleanSupersPatch("x") === null);
t("falsy ids filtered", JSON.stringify(cleanSupersPatch({ j1: ["", null, "c_a"] })) === JSON.stringify({ j1: ["c_a"] }));
t("matterport statusDate projected when present", (() => {
  const withDate = projectJobForPortal("x", { ...FIXTURE, matterportStatus: "scheduled", matterportStatusDate: "7/22/2026", matterportLinks: [], matterportLink: "" });
  return withDate.matterport.status === "scheduled" && withDate.matterport.statusDate === "7/22/2026" && withDate.matterport.links.length === 0;
})());
t("matterport statusDate empty when unset", v.matterport.statusDate === "" || v.matterport.statusDate == null, JSON.stringify(v.matterport));
t("return trip scope stripped", v.returnTrips[0].scope.indexOf("<") === -1 && v.returnTrips[0].scope.includes("Locations from Austin"));
t("return trip state", v.returnTrips[0].needsSchedule === true && v.returnTrips[0].targetDate === "7/31/2026");
t("rt open items stripped", v.returnTrips[0].openItems[0] === "extend laundry outlets");
t("questions totals (shared-gated: internal q excluded)", v.questions.asked === 4 && v.questions.answered === 2 && v.questions.open === 2, JSON.stringify(v.questions));
t("questions byFor rollup", v.questions.byFor.length === 2 && v.questions.byFor.every((g) => g.openCount === 1));
t("audience gate: unshared internal question absent", !v.questions.byFor.some((g) => g.who === "Office") && !JSON.stringify(v.questions).toLowerCase().includes("check margin"), JSON.stringify(v.questions.byFor));
t("share link tracking", (() => {
  const h = v.questions.links.find((l) => l.name === "Haley - Design");
  return h && h.sent === 3 && h.answered === 2 && h.waiting === 1;
})(), JSON.stringify(v.questions.links));
t("share with unknown id doesn't crash/count", (() => {
  const s2 = v.questions.links.find((l) => l.name === "Team");
  return s2 && s2.sent === 2 && s2.answered === 0 && s2.waiting === 1;
})());
// v767 (Koy 2026-12-09: "copy the link easily ... On both"): each questions link carries its share id for Copy link.
{
  const G = require("../functions/gcPortal.js");
  const job = { roughQuestions: { main: [{ id: "q1", question: "Panel?", for: "Mike" }, { id: "q2", question: "Pendant height?", for: "Designer" }, { id: "q3", question: "Island pendants?", for: "Penny" }] },
    questionShares: [{ id: "s_abc1234", name: "Mike", ids: ["q1"] }, { id: "s_des9999", name: "Designer", ids: ["q2"] }, { id: "s_pen0001", name: "Penny", ids: ["q3"] }, { id: "bad id!", name: "Homeowner", ids: [] }] };
  const b = G.questionsView(job).links, d = G.questionsView(job, { audience: "designer", designerNames: ["Penny Dille"] }).links;
  t("v767: builder links carry their share id", (b.find((l) => l.name === "Mike") || {}).id === "s_abc1234", JSON.stringify(b));
  t("v777: the builder gets every share's id, the designer's too (they copy it to whoever they chase); a bad id is left off", (b.find((l) => l.name === "Designer") || {}).id === "s_des9999" && (b.find((l) => l.name === "Penny") || {}).id === "s_pen0001" && !("id" in (b.find((l) => l.name === "Homeowner") || {})), JSON.stringify(b));
  t("v767: a design team gets only its own shares (designer words or its people), with ids", d.map((l) => l.name + ":" + l.id).join(",") === "Designer:s_des9999,Penny:s_pen0001", JSON.stringify(d));
}
t("CO counts only, no contents", v.changeOrders.count === 2 && v.changeOrders.open === 1 && v.changeOrders.done === 1 && v.changeOrders.awaiting === 1 && !json.includes("q-1"));
t("CO counts: keys are exactly the v5 set", Object.keys(v.changeOrders).sort().join(",") === "approved,awaiting,count,done,open", JSON.stringify(v.changeOrders));

console.log("logo url gate (co-brand header):");
t("https url passes", cleanLogoUrl("https://cdn.example.com/robison.png") === "https://cdn.example.com/robison.png");
t("bundled asset path passes", cleanLogoUrl("/gc-logo-robison.png") === "/gc-logo-robison.png");
t("http rejected", cleanLogoUrl("http://x.com/a.png") === "");
t("javascript: rejected", cleanLogoUrl("javascript:alert(1)") === "");
t("data: rejected", cleanLogoUrl("data:image/png;base64,AAAA") === "");
t("protocol-relative // rejected", cleanLogoUrl("//evil.com/a.png") === "");
t("path traversal chars rejected", cleanLogoUrl("/a b.png") === "" && cleanLogoUrl("/<img>.png") === "");
t("empty/null → empty", cleanLogoUrl("") === "" && cleanLogoUrl(null) === "" && cleanLogoUrl(undefined) === "");
t("overlong rejected", cleanLogoUrl("https://x.com/" + "a".repeat(500)) === "");
t("quote inside https rejected", cleanLogoUrl('https://x.com/"onerror="alert(1)') === "");
t("backtick/control/zwsp rejected", cleanLogoUrl("https://x.com/`a.png") === "" && cleanLogoUrl("https://x.com/a.png") === "" && cleanLogoUrl("https://x.com/a​.png") === "");
t("query string still passes", cleanLogoUrl("https://cdn.example.com/logo.png?v=2&w=300") === "https://cdn.example.com/logo.png?v=2&w=300");

console.log("caps & robustness:");
const big = { ...FIXTURE, returnTrips: Array.from({ length: 99 }, (_, i) => ({ id: String(i), scope: "s", punch: [] })) };
t("returnTrips capped", projectJobForPortal("x", big).returnTrips.length === 15);
t("garbage job safe", projectJobForPortal("x", { name: null, roughPunch: "not-an-object", returnTrips: "nope", roughQuestions: 7 }) !== null);
t("null job -> null", projectJobForPortal("x", null) === null);

console.log("stable contact ids (Phase 0):");
t("makeContactId shape", /^c_[a-f0-9]{12}$/.test(makeContactId()));
t("makeContactId unique per call", makeContactId() !== makeContactId());

// ── Phase 0 (§3.7 completeness-pass finding): multi-GC-per-job cross-
// visibility was never checked by any prior review pass. This proves — at
// the pure-function level shared by BOTH the live publisher and the full
// rebuild — that two different GCs' links, both entitled to the SAME job,
// can never see each other's link-scoped data (supersByJob, jobIdsInclude/
// Exclude) through jobBelongsToLink or the job projection itself.
console.log("multi-GC-per-job cross-visibility (§3.7):");
const SHARED_JOB = { ...FIXTURE, gc: "Robison" }; // gcKey "robison"
const LINK_ROBISON = { gcKey: "robison", jobIdsInclude: [], jobIdsExclude: [] };
// A second, UNRELATED GC (different gcKey) force-included onto the same job —
// the realistic multi-GC scenario (e.g. a mechanical contractor's own portal
// scoped to the same address) — via jobIdsInclude, never a gcKey match.
const LINK_OTHER_GC = { gcKey: "other-mechanical-co", jobIdsInclude: ["job-1"], jobIdsExclude: [] };
t("job belongs to its real GC's link", jobBelongsToLink("job-1", SHARED_JOB, LINK_ROBISON) === true);
t("job also belongs to the unrelated GC's link (force-included)", jobBelongsToLink("job-1", SHARED_JOB, LINK_OTHER_GC) === true);
// The critical guard: Robison's own jobIdsExclude must NEVER affect whether
// the OTHER GC's link sees the job, and vice versa — each link's membership
// is evaluated against ONLY that link's own include/exclude, never a shared
// or merged set. (A regression here would mean revoking/hiding a job for one
// GC could silently also hide — or, worse, expose — it for a completely
// unrelated GC sharing the same job.)
const LINK_ROBISON_EXCLUDED = { gcKey: "robison", jobIdsInclude: [], jobIdsExclude: ["job-1"] };
t("Robison excluding the job doesn't affect the unrelated GC's own membership",
  jobBelongsToLink("job-1", SHARED_JOB, LINK_ROBISON_EXCLUDED) === false &&
  jobBelongsToLink("job-1", SHARED_JOB, LINK_OTHER_GC) === true);
// The projected job content itself carries no per-link data (no supersByJob,
// no contacts, no gcKey) — it's a pure function of the JOB alone, so there is
// no field inside it that could differ (and therefore leak) between two
// different GCs' views of the same job.
const viewForAnyLink = projectJobForPortal("job-1", SHARED_JOB);
t("projected job view carries no link-identifying fields at all",
  !("gcKey" in viewForAnyLink) && !("supersByJob" in viewForAnyLink) && !("contacts" in viewForAnyLink) && !("jobIdsInclude" in viewForAnyLink));

// ── v737 (projection v5 + customer matching + GC requests → crew) ───────────
console.log("customer-id membership (v737):");
{
  const job = { gc: "Robison" };
  const other = { gc: "Someone Else" };
  const LC = { gcKey: "robison", jobIdsInclude: [], jobIdsExclude: [], simproCustomerIds: ["501", "502"] };
  t("custId in the link's list → member (even with another GC's name)", jobBelongsToLink("j1", other, LC, "502") === true);
  t("custId known but NOT in the list → not a member, even when the name matches", jobBelongsToLink("j1", job, LC, "999") === false);
  t("custId as a number still matches", jobBelongsToLink("j1", other, LC, 501) === true);
  t("exclude beats a customer match", jobBelongsToLink("j1", other, { ...LC, jobIdsExclude: ["j1"] }, "501") === false);
  t("include beats a customer miss", jobBelongsToLink("j1", other, { ...LC, jobIdsInclude: ["j1"] }, "999") === true);
  t("exclude beats include + customer", jobBelongsToLink("j1", job, { ...LC, jobIdsInclude: ["j1"], jobIdsExclude: ["j1"] }, "501") === false);
  t("job with no custId (no Simpro #) → name match fallback (match)", jobBelongsToLink("j1", job, LC, "") === true && jobBelongsToLink("j1", job, LC, undefined) === true && jobBelongsToLink("j1", job, LC, null) === true);
  t("job with no custId → name match fallback (no match)", jobBelongsToLink("j1", other, LC, "") === false);
  t("link without customer ids → name match (custId ignored)", jobBelongsToLink("j1", job, { gcKey: "robison" }, "999") === true && jobBelongsToLink("j1", other, { gcKey: "robison", simproCustomerIds: [] }, "501") === false);
  t("old 3-arg calls keep today's behavior", jobBelongsToLink("j1", job, { gcKey: "robison" }) === true && jobBelongsToLink("j1", other, { gcKey: "robison" }) === false);
  t("blank gc never matches a blank-key link", jobBelongsToLink("j1", { gc: "" }, { gcKey: "" }, "") === false);
}

console.log("customer map helpers (v737):");
{
  const MAP = { "1107": { id: "501", name: "Robison Build Co", at: "2026-12-01T00:00:00.000Z" }, "1200": { id: "", name: "", at: "2026-12-01T00:00:00.000Z" } };
  t("simproNoKey: digits only, # stripped", simproNoKey(" #1107 ") === "1107" && simproNoKey("ab12") === "" && simproNoKey("") === "" && simproNoKey(1107) === "1107" && simproNoKey("1107.5") === "");
  t("customerIdFor: hit / blank entry / unknown / no number", customerIdFor({ simproNo: "1107" }, MAP) === "501" && customerIdFor({ simproNo: "1200" }, MAP) === "" && customerIdFor({ simproNo: "9" }, MAP) === "" && customerIdFor({}, MAP) === "" && customerIdFor({ simproNo: "1107" }, null) === "");
  t("customerFromSimproJob: company name", JSON.stringify(customerFromSimproJob({ ID: 1107, Customer: { ID: 501, CompanyName: "Robison <b>Build</b> Co" } })) === JSON.stringify({ id: "501", name: "Robison Build Co" }));
  t("customerFromSimproJob: person name when no company", customerFromSimproJob({ Customer: { ID: "77", GivenName: "Ann", FamilyName: "Lee" } }).name === "Ann Lee");
  t("customerFromSimproJob: no customer → blank id; garbage → null", customerFromSimproJob({ ID: 1 }).id === "" && customerFromSimproJob(null) === null);
  const now = Date.parse("2026-12-07T12:00:00.000Z");
  const jobs = [
    { simproNo: "1107" },                                  // fresh in map → skip
    { simproNo: "1300" },                                  // missing → todo
    { simproNo: "1300" },                                  // dup → once
    { simproNo: "1400", archived: true },                  // archived → skip
    { simproNo: "1401", type: "quote" },                   // quote → skip
    { simproNo: "1402", deleted: true },                   // deleted → skip
    { simproNo: "" },                                      // no number → skip
    { simproNo: "1500" },                                  // old entry → todo
  ];
  const todo = customerMapTodo(jobs, { ...MAP, "1500": { id: "9", name: "x", at: "2026-10-01T00:00:00.000Z" } }, now, 30);
  t("customerMapTodo: missing + older than 30 days, live jobs only, unique", todo.join(",") === "1300,1500", todo.join(","));
  t("cleanCustomerIds: digits, deduped, numbers ok", JSON.stringify(cleanCustomerIds(["501", 501, " 502 "])) === JSON.stringify(["501", "502"]));
  t("cleanCustomerIds: empty list ok (clears)", JSON.stringify(cleanCustomerIds([])) === "[]");
  t("cleanCustomerIds: non-digits / >10 / non-array → null", cleanCustomerIds(["50a"]) === null && cleanCustomerIds([""]) === null && cleanCustomerIds(Array.from({ length: 11 }, (_, i) => String(i + 1))) === null && cleanCustomerIds("501") === null && cleanCustomerIds([null]) === null);
  t("cleanCustomerIds: exactly 10 ok", cleanCustomerIds(Array.from({ length: 10 }, (_, i) => String(i + 1))).length === 10);
}

console.log("change order counts with real statuses (v737):");
{
  const cos = ["approved", "denied", "needs_sending", "pending", "scheduled", "completed", "converted", "simpro_task", "needs", "", "invoiced", "rejected", "pending"].map((s) => ({ coStatus: s }));
  const c = changeOrderCounts(cos.concat([null, { }]));
  t("done = completed|converted|invoiced", c.done === 3, JSON.stringify(c));
  t("approved = approved|scheduled", c.approved === 2, JSON.stringify(c));
  t("awaiting = pending; open = awaiting", c.awaiting === 2 && c.open === 2, JSON.stringify(c));
  t("count = done+approved+awaiting+denied (needs_sending/needs/simpro_task/blank not counted)", c.count === 3 + 2 + 2 + 2, JSON.stringify(c));
  t("internal-only COs → all zero", JSON.stringify(changeOrderCounts([{ coStatus: "needs_sending" }, { coStatus: "needs" }, { coStatus: "simpro_task" }, { coStatus: "" }])) === JSON.stringify({ count: 0, done: 0, approved: 0, awaiting: 0, open: 0 }));
  t("garbage-safe", changeOrderCounts(null).count === 0 && changeOrderCounts("x").count === 0);
  const pv = projectJobForPortal("x", { ...FIXTURE, changeOrders: [{ coStatus: "needs_sending", desc: "secret" }, { coStatus: "approved" }] });
  t("projection: a not-yet-sent CO is invisible, contents never cross", pv.changeOrders.count === 1 && pv.changeOrders.approved === 1 && pv.changeOrders.open === 0 && !JSON.stringify(pv).includes("secret"));
}

console.log("updatedAt + publish hash (v737):");
{
  const a = projectJobForPortal("x", FIXTURE, { updatedAt: "2026-12-07T10:00:00.000Z" });
  const b = projectJobForPortal("x", FIXTURE, { updatedAt: "2026-12-07T11:30:00.000Z" });
  t("updatedAt = the envelope time passed in", a.updatedAt === "2026-12-07T10:00:00.000Z" && b.updatedAt === "2026-12-07T11:30:00.000Z");
  t("publish hash ignores updatedAt (a no-change save writes nothing)", publishHashOf(a) === publishHashOf(b) && hashOf(a) !== hashOf(b));
  const c = projectJobForPortal("x", { ...FIXTURE, roughStage: "70%" }, { updatedAt: "2026-12-07T11:30:00.000Z" });
  t("publish hash changes when the GC's view changes", publishHashOf(c) !== publishHashOf(b));
  t("publishHashOf does not mutate the view", "updatedAt" in a);
  t("Firestore Timestamp envelope → ISO", projectJobForPortal("x", FIXTURE, { updatedAt: { toDate: () => new Date("2026-12-07T09:00:00.000Z") } }).updatedAt === "2026-12-07T09:00:00.000Z");
  t("no opts → inner updated_at (old callers)", projectJobForPortal("x", FIXTURE).updatedAt === "2026-07-16T12:00:00.000Z");
  t("isoOf: garbage → ''", isoOf(null) === "" && isoOf(7) === "" && isoOf({}) === "");
}

console.log("completedAt (v737):");
{
  const base = { ...FIXTURE };
  t("not finished → ''", projectJobForPortal("x", base).completedAt === "" && completedAtOf({ finishStatus: "inprogress", simproSync: { complete: "2026-11-01T13:00:00.000Z" } }) === "");
  t("finished, newest final-inspection PASS wins", completedAtOf({ finishStatus: "complete", finalInspectionAttempts: [{ date: "10/2/2026", result: "fail" }, { date: "10/9/2026", result: "pass" }, { date: "9/30/2026", result: "pass" }], simproSync: { complete: "2026-11-20T13:00:00.000Z" } }) === "2026-10-09");
  t("finished, finalInspectionDate when result pass", completedAtOf({ finishStatus: "complete", finalInspectionResult: "pass", finalInspectionDate: "11/3/2026" }) === "2026-11-03");
  t("finished, Simpro sync complete time", completedAtOf({ finishStatus: "complete", simproSync: { complete: "2026-11-20T13:00:00.000Z" } }) === "2026-11-20");
  t("finished, invoiced-in-full time last", completedAtOf({ finishStatus: "complete", simproSync: { invoiceSent: "2026-11-21T13:00:00.000Z" } }) === "2026-11-21");
  t("finishStage 100 with no status counts as finished", completedAtOf({ finishStage: "100%", simproSync: { complete: "2026-11-20T13:00:00.000Z" } }) === "2026-11-20");
  t("finished, no real date → ''", completedAtOf({ finishStatus: "complete", finishStatusDate: "9/1/2026" }) === "");
  t("quick job: end date, then start date; not done → ''", completedAtOf({ quickJob: true, quickJobStatus: "complete", quickJobEndDate: "2026-11-05", quickJobDate: "2026-11-04" }) === "2026-11-05" && completedAtOf({ quickJob: true, quickJobStatus: "invoice", quickJobDate: "11/4/2026" }) === "2026-11-04" && completedAtOf({ quickJob: true, quickJobStatus: "scheduled", quickJobDate: "11/4/2026" }) === "");
  t("ymdOf: shapes", ymdOf("2026-11-03") === "2026-11-03" && ymdOf("11/3/26") === "2026-11-03" && ymdOf("13/3/2026") === "" && ymdOf("soon") === "" && ymdOf(null) === "");
  t("projection carries completedAt", projectJobForPortal("x", { ...FIXTURE, finishStatus: "complete", simproSync: { complete: "2026-11-20T13:00:00.000Z" } }).completedAt === "2026-11-20");
}

console.log("gc_inbox copy (v737):");
{
  const REQ = {
    token: "TOKENSECRET123", portalId: "PORTALSECRET456", gcKey: "robison", gcLabel: "Robison Build Co",
    type: "date", jobId: "1773092930059", jobName: "Kwellerish Residence", simproNo: "1107", by: "Austin",
    text: "Can we push finish a week?", date: "Dec 14", dateIso: "2026-12-14", timeNote: "AM", dateKind: "suggest",
    itemId: "finish_start", fileName: "", fileUrl: "javascript:alert(1)", attachments: [{ name: "a.pdf", url: "https://firebasestorage.googleapis.com/x" }, { name: "bad", url: "http://x" }],
    status: "new", createdAt: "2026-12-07T15:00:00.000Z", contactsProposed: [{ name: "x" }], revisions: 2,
  };
  const d = gcInboxDocFrom("req1", REQ);
  const dj = JSON.stringify(d);
  t("no token / portalId / gcKey anywhere", !dj.includes("TOKENSECRET") && !dj.includes("PORTALSECRET") && !("token" in d) && !("portalId" in d) && !("gcKey" in d));
  t("keys are exactly the contract", Object.keys(d).sort().join(",") === "attachments,autoSummary,autoUndoneAt,autoUndoneBy,autoWhy,by,canUndo,clearedAt,clearedBy,createdAt,date,dateIso,dateKind,fileName,fileUrl,gcLabel,handledAt,handledBy,id,inspItems,inspResult,inspWhich,itemId,jobId,jobName,landedAt,quoteNo,reply,seenAt,seenBy,simproNo,status,text,timeNote,type,updatedAt", Object.keys(d).sort().join(","));
  t("fields copied, defaults blank", d.id === "req1" && d.jobId === "1773092930059" && d.simproNo === "1107" && d.status === "new" && d.handledBy === "" && d.handledAt === "" && d.reply === "" && d.updatedAt === "2026-12-07T15:00:00.000Z");
  t("non-https file url / attachment dropped", d.fileUrl === "" && d.attachments.length === 1 && d.attachments[0].name === "a.pdf");
  t("handled copy keeps handled fields", (() => { const h = gcInboxDocFrom("r", { ...REQ, status: "applied", handledBy: "Keegan", handledAt: "2026-12-07T16:00:00.000Z", reply: "Works for us" }); return h.status === "applied" && h.handledBy === "Keegan" && h.reply === "Works for us"; })());
  t("unknown status → new; garbage-safe", gcInboxDocFrom("r", { status: "weird" }).status === "new" && gcInboxDocFrom("r", null).id === "r");
}

console.log("requestStatuses trimming (v737):");
{
  const m = {};
  for (let i = 0; i < 70; i++) m["h" + i] = { status: "applied", respondedAt: "2026-11-" + String(1 + (i % 28)).padStart(2, "0") + "T00:00:" + String(i % 60).padStart(2, "0") + ".000Z" };
  m.oldNew = { status: "new", at: "2025-01-01T00:00:00.000Z" };
  m.newestNew = { status: "new", at: "2026-12-07T00:00:00.000Z" };
  const out = trimRequestStatuses(m, 60);
  t("capped at 60", Object.keys(out).length === 60, String(Object.keys(out).length));
  t("an old 'new' entry is never dropped", !!out.oldNew && !!out.newestNew);
  t("newest handled entries kept, oldest dropped", (() => { const kept = Object.keys(out).filter((k) => k[0] === "h"); const minKept = kept.map((k) => out[k].respondedAt).sort()[0]; const dropped = Object.keys(m).filter((k) => k[0] === "h" && !out[k]).map((k) => m[k].respondedAt); return dropped.every((x) => x <= minKept); })());
  const allNew = {}; for (let i = 0; i < 65; i++) allNew["n" + i] = { status: "new", at: "2026-12-0" + (1 + (i % 7)) };
  t("more than 60 'new' entries → all kept (under the hard cap)", Object.keys(trimRequestStatuses(allNew, 60)).length === 65);
  const flood = {}; for (let i = 0; i < 250; i++) flood["f" + String(i).padStart(3, "0")] = { status: "new", at: "2026-12-07T00:" + String(Math.floor(i / 60)).padStart(2, "0") + ":" + String(i % 60).padStart(2, "0") + ".000Z" };
  flood.h = { status: "applied", respondedAt: "2026-12-07T23:00:00.000Z" };
  const fo = trimRequestStatuses(flood, 60);
  t("hard cap: never more than 200 entries, even all 'new'", Object.keys(fo).length === 200, String(Object.keys(fo).length));
  t("hard cap drops the OLDEST 'new' entries", !fo.f000 && !fo.f049 && !!fo.f050 && !!fo.f249);
  t("hard cap: no room left for handled entries", !fo.h);
  t("a max above the hard cap is clamped", Object.keys(trimRequestStatuses(flood, 1000)).length === 200);
  t("under the cap → unchanged copy", (() => { const s = { a: { status: "applied" } }; const r = trimRequestStatuses(s, 60); return r !== s && JSON.stringify(r) === JSON.stringify(s); })());
  t("garbage-safe", JSON.stringify(trimRequestStatuses(null)) === "{}");
}

console.log("gcInboxRespond permission (v737):");
{
  const JOB = { foreman: "Keegan Wilkinson", lead: "Gage", juniorForeman: "Louis Hoffman" };
  t("admin / manager always", canRespondToGcRequest({ name: "Someone" }, "admin", JOB) === true && canRespondToGcRequest({ name: "Someone" }, "manager", null) === true);
  t("job's foreman (full name)", canRespondToGcRequest({ name: "Keegan Wilkinson" }, "standard", JOB) === true);
  const ROSTER = ["Keegan Wilkinson", "Gage Lund", "Louis Hoffman", "Austin Smith", "Koy Wilkinson", "Koy Jensen"];
  t("job's lead (first name on job, full on record, unique on roster)", canRespondToGcRequest({ name: "Gage Lund" }, "limited", JOB, ROSTER) === true);
  t("first name on job without a roster → no (exact only)", canRespondToGcRequest({ name: "Gage Lund" }, "limited", JOB) === false);
  t("first name on job but shared on roster → no", canRespondToGcRequest({ name: "Koy Wilkinson" }, "limited", { lead: "Koy" }, ROSTER) === false);
  t("first name on job, user not on roster → no", canRespondToGcRequest({ name: "Gage Other" }, "limited", JOB, ROSTER) === false);
  t("job's junior foreman", canRespondToGcRequest({ name: "Louis Hoffman" }, "limited", JOB, ROSTER) === true);
  t("case / spacing ignored on exact match", canRespondToGcRequest({ name: "  keegan   WILKINSON " }, "standard", JOB, ROSTER) === true);
  t("first name on record vs full name on job → no (no prefix match)", canRespondToGcRequest({ name: "keegan" }, "standard", JOB, ROSTER) === false);
  t("same first name, different person → no", canRespondToGcRequest({ name: "Keegan Other" }, "standard", JOB, ROSTER.concat("Keegan Other")) === false);
  t("another crew member → no", canRespondToGcRequest({ name: "Austin Smith" }, "limited", JOB, ROSTER) === false);
  t("partial word never matches", canRespondToGcRequest({ name: "Kee" }, "standard", JOB, ROSTER) === false);
  t("deactivated → no, even admin", canRespondToGcRequest({ name: "Keegan Wilkinson", active: false }, "admin", JOB) === false);
  t("no job (deleted) → office only", canRespondToGcRequest({ name: "Keegan Wilkinson" }, "standard", null) === false);
  t("Unassigned never matches", canRespondToGcRequest({ name: "Unassigned" }, "limited", { foreman: "Unassigned" }) === false);
  t("crew names to notify: foreman, lead, jr, unique, no blanks/Unassigned", gcRequestCrewNames({ foreman: "Keegan", lead: "keegan", juniorForeman: "Louis", jrForeman: "" }).join("|") === "Keegan|Louis" && gcRequestCrewNames({ foreman: "Unassigned" }).length === 0 && gcRequestCrewNames(null).length === 0);
}

// v739: our foreman on the portal (name + phone from the Simpro employee book)
{
  const { foremanView: FV } = require("../functions/gcPortal.js");
  const book = { byKey: { "pat crew": { name: "Pat Crew", phone: "000-000-0001" } }, byFirst: { pat: { name: "Pat Crew", phone: "000-000-0001" }, sam: null } };
  t("foreman: a first name resolves through a unique first name", JSON.stringify(FV({ foreman: "Pat" }, book)) === JSON.stringify({ name: "Pat Crew", phone: "000-000-0001" }));
  t("foreman: full name resolves", FV({ foreman: "pat crew" }, book).phone === "000-000-0001");
  t("foreman: shared first name stays as typed, no phone", JSON.stringify(FV({ foreman: "Sam" }, book)) === JSON.stringify({ name: "Sam", phone: "" }));
  t("foreman: Unassigned / blank → empty", FV({ foreman: "Unassigned" }, book).name === "" && FV({}, book).name === "");
  t("foreman: no book → name only", JSON.stringify(FV({ foreman: "Pat" }, null)) === JSON.stringify({ name: "Pat", phone: "" }));
}

console.log("one-tap create: auto Simpro customer (v744):");
{
  const { customerNameMatchesGc: NM, autoCustomerIdsFor: AC } = require("../functions/gcPortal.js");
  t("name: Robison Build Co matches GC robison", NM("Robison Build Co", "robison"));
  t("name: Robison Build Co matches GC robison build co", NM("Robison Build Co", "robison build co"));
  t("name: homeowner does not match", !NM("Smith, John", "robison"));
  t("name: too short never matches", !NM("Ro", "ro"));
  const map = { "929": { id: "78", name: "Robison Build Co" }, "889": { id: "78", name: "Robison Build Co" }, "500": { id: "613", name: "Jones Family" } };
  const a = AC([{ simproNo: "929" }, { simproNo: "889" }, { simproNo: "" }, { simproNo: "77777" }], map, "robison");
  t("auto: builder customer attached once", JSON.stringify(a.ids) === JSON.stringify(["78"]) && a.names["78"] === "Robison Build Co");
  const b = AC([{ simproNo: "929" }, { simproNo: "500" }], map, "robison");
  t("auto: one job billed to someone else → attach none (keeps name match)", b.ids.length === 0 && b.blockedBy === 1);
  t("auto: no known customers → none", AC([{ simproNo: "1" }], map, "robison").ids.length === 0);
  t("auto: bad input safe", AC(null, null, "robison").ids.length === 0);
}

console.log("plan requests and uploads (v749):");
{
  const { asksView: AV, uploadRefusal: UR, safeUploadName: SN, isPdfName: PDF, projectJobForPortal: PJ } = require("../functions/gcPortal.js");
  const job = { gcAsks: [
    { id: "a1", text: "Appliance specs", at: "2026-12-08T01:00:00Z", status: "open", by: "Koy Wilkinson" },
    { id: "a2", text: "Cabinet plans", at: "2026-12-08T02:00:00Z" },
    { id: "a3", text: "old", at: "2026-12-01T00:00:00Z", status: "answered" },
    { id: "a4", text: "gone", status: "withdrawn" },
    { id: "a5", text: "   " },
  ] };
  const av = AV(job);
  t("asks: open only, newest first", av.map(a => a.id).join() === "a2,a1");
  t("asks: no crew name leaves (only id/text/at)", av.every(a => Object.keys(a).sort().join() === "at,id,text"));
  t("asks: on the projection", Array.isArray(PJ("j", { ...FIXTURE, gcAsks: job.gcAsks }).asks) && PJ("j", { ...FIXTURE, gcAsks: job.gcAsks }).asks.length === 2);
  t("upload: a 600 MB plan set is fine", UR("Miller plans rev 4.pdf", 600 * 1024 * 1024) === "");
  t("upload: over the cap refused", UR("big.pdf", 30 * 1024 * 1024 * 1024) !== "");
  t("upload v768: 3 GB now allowed", UR("big.pdf", 3 * 1024 * 1024 * 1024) === "");
  t("upload v768: 20 GB allowed", UR("big.pdf", 20 * 1024 * 1024 * 1024) === "");
  t("upload v768: over 20 GB refused with the cap in words", UR("big.pdf", 21 * 1024 * 1024 * 1024) === "over 20 GB");
  t("upload: empty refused", UR("a.pdf", 0) !== "");
  t("upload: scripts/pages refused", UR("x.html", 10) !== "" && UR("x.exe", 10) !== "" && UR("x.svg", 10) !== "");
  t("upload: name made safe", SN("../../etc/passwd") === "..-..-etc-passwd" && SN("") === "file");
  t("pdf: by name or type", PDF("a.PDF", "") && PDF("scan", "application/pdf") && !PDF("a.jpg", "image/jpeg"));
}

console.log("builder inspection reports (v746):");
{
  const { inspectionRequestFrom: IR, gcInboxDocFrom: IB } = require("../functions/gcPortal.js");
  t("insp: needs rough or final", !IR({ inspResult: "pass" }).ok);
  t("insp: scheduled needs a date", !IR({ inspWhich: "rough", inspResult: "scheduled" }).ok);
  const sch = IR({ inspWhich: "rough", inspResult: "scheduled", dateIso: "2026-12-10" });
  t("insp: scheduled ok, anchored", sch.ok && sch.fields.itemId === "insp_rough" && sch.fields.dateIso === "2026-12-10" && sch.fields.inspItems.length === 0);
  const f = IR({ inspWhich: "final", inspResult: "fail", text: "1. GFCI missing in garage\n- <b>Bond</b> water heater\n\n  smoke det. hall  " });
  t("insp: failed items, one per line, bullets and HTML stripped", f.ok && JSON.stringify(f.fields.inspItems) === JSON.stringify(["GFCI missing in garage", "Bond water heater", "smoke det. hall"]));
  t("insp: fail with nothing → refused", !IR({ inspWhich: "final", inspResult: "fail", text: "  " }).ok);
  t("insp: fail with only the report → ok", IR({ inspWhich: "final", inspResult: "fail", attachments: [{ name: "r.pdf", url: "https://x" }] }).ok);
  t("insp: pass ok", IR({ inspWhich: "final", inspResult: "pass" }).ok);
  const ib = IB("r1", { type: "inspection", inspWhich: "final", inspResult: "fail", inspItems: ["a", "b"], jobId: "1" });
  t("insp: crew copy carries which/result/items", ib.inspWhich === "final" && ib.inspResult === "fail" && ib.inspItems.length === 2);
  t("insp: crew copy drops junk values", IB("r2", { inspWhich: "x", inspResult: "y" }).inspWhich === "" && IB("r2", {}).inspItems.length === 0);
}

console.log("one link per builder (v745):");
{
  const { oldestCompanyLink: OL, duplicateCompanyLinks: DL } = require("../functions/gcPortal.js");
  const L = [
    { token: "b", gcKey: "robison", createdAt: "2026-12-08T05:00:00Z" },
    { token: "a", gcKey: "robison", createdAt: "2026-07-17T00:00:00Z" },
    { token: "c", gcKey: "robison", createdAt: "2026-12-08T05:01:00Z" },
    { token: "s", gcKey: "robison", createdAt: "2026-01-01T00:00:00Z", kind: "super" },
    { token: "r", gcKey: "robison", createdAt: "2026-01-02T00:00:00Z", revoked: true },
    { token: "e", gcKey: "ebuilders", createdAt: "2026-11-01T00:00:00Z" },
    { token: "f", gcKey: "ebuilders", createdAt: "2026-12-01T00:00:00Z" },
    { token: "x", gcKey: "solo", createdAt: "2026-12-01T00:00:00Z" },
  ];
  t("oldest active company link wins (not super, not revoked)", OL(L.filter(l => l.gcKey === "robison")).token === "a");
  t("no active company link → null", OL([{ token: "s", kind: "super" }, { token: "r", revoked: true }]) === null);
  const D = DL(L);
  t("duplicates: two builders, biggest first", D.length === 2 && D[0].gcKey === "robison" && D[1].gcKey === "ebuilders");
  t("duplicates: keep oldest, extras oldest-first", D[0].keep.token === "a" && D[0].extras.map(l => l.token).join() === "b,c");
  t("duplicates: a builder with one link is not listed", !D.some(g => g.gcKey === "solo"));
}

console.log("you said + markups (v749):");
{
  const { requestEcho: RE, markupRequestFrom: MR, gcInboxDocFrom: IB } = require("../functions/gcPortal.js");
  t("echo: message text", RE({ type: "thread", text: "Can you <b>come</b> Tuesday?" }) === "Can you come Tuesday?");
  t("echo: long text cut to 300 or less", (s => s.length <= 300 && s.endsWith("…"))(RE({ type: "thread", text: "x".repeat(500) })));
  t("echo: date", RE({ type: "date", date: "Dec 12", text: "morning" }) === "Suggested Dec 12. morning");
  t("echo: upload names files", RE({ type: "upload", attachments: [{ name: "plans.pdf" }, { name: "a.jpg" }] }) === "Sent 2 files: plans.pdf, a.jpg");
  t("echo: inspection fail items", RE({ type: "inspection", inspWhich: "rough", inspResult: "fail", inspItems: ["GFCI kitchen", "box fill"] }) === "Rough (4-way) inspection failed: GFCI kitchen; box fill");
  t("echo: empty → empty", RE({}) === "");
  const job = { name: "Cougar Moon Lot 84", simproNo: "#1402" };
  const m = MR({ name: "Jordan", role: "gc", marks: 3, changes: 1, notes: 0, pages: [2] }, { ccJobId: "J1", role: "gc", forName: "Harwood", planName: "E1" }, job, "sh_1", "2026-12-08T07:00:00Z");
  t("markup: type, job, label, by", m.type === "markup" && m.jobId === "J1" && m.simproNo === "1402" && m.gcLabel === "Harwood" && m.by === "Jordan");
  t("markup: text says marks, plan, sheet", /Added 3 marks, 1 change on the live plan "E1"\. Sheet 2\./.test(m.text));
  t("markup: new, itemId is the share, no token", m.status === "new" && m.itemId === "sh_1" && !("token" in m) && !("portalId" in m));
  t("markup: no forName → role word", MR({ name: "A", marks: 1, pages: [] }, { ccJobId: "J1", role: "designer" }, job, "s", "t").gcLabel === "Designer");
  t("markup: crew copy keeps it", IB("fi_x", m).type === "markup" && IB("fi_x", m).text === m.text);
}

console.log("GC uploads folder (v750):");
{
  const G = require("../functions/gcPortal.js");
  t("folder is named GC uploads", G.GC_UPLOADS_FOLDER === "GC uploads");
  t("drive name: plain file keeps its name", G.gcUploadDriveName("Kitchen.jpg", "image/jpeg", "") === "Kitchen.jpg");
  t("drive name: pdf content gains .pdf", G.gcUploadDriveName("E-sheets", "application/pdf", "") === "E-sheets.pdf");
  t("drive name: no job folder → job number in front", G.gcUploadDriveName("plans.pdf", "application/pdf", "#1402 Cougar/Moon") === "#1402 Cougar-Moon - plans.pdf");
  const fs = require("fs");
  const src = fs.readdirSync(require("path").join(__dirname, "../functions")).filter(f => /^ind.*\.js$/.test(f)).map(f => fs.readFileSync(require("path").join(__dirname, "../functions", f), "utf8")).join("\n");
  const fn = src.slice(src.indexOf("async function _gcDriveCopyRun"), src.indexOf("exports.gcPortalSubmit"));
  t("gcUploadToDrive: every file to its uploads folder in the job folder", /childFolder\(jobFolder, folderName\)/.test(fn));
  t("gcUploadToDrive: no plan intake drop any more", !/_Plan Inbox|_From GC Portal/.test(fn));
  t("v770: design team files → Design uploads", G.uploadsFolderFor("designer") === "Design uploads" && G.DESIGN_UPLOADS_FOLDER === "Design uploads");
  t("v770: builder files still → GC uploads", G.uploadsFolderFor("") === "GC uploads" && G.uploadsFolderFor(undefined) === "GC uploads");
  t("v770: status says which folder and whether the job had one", G.uploadsStatusFor("designer", true) === "design_uploads" && G.uploadsStatusFor("designer", false) === "design_uploads_nojob" && G.uploadsStatusFor("", true) === "gc_uploads" && G.uploadsStatusFor("", false) === "gc_uploads_nojob");
  t("v770: the copy picks the folder from the request's audience", /gcPortal\.uploadsFolderFor\(req\.audience\)/.test(fn) && /"_" \+ folderName/.test(fn));
}

console.log("design-team portals (v757):");
{
  const DJ = { ...FIXTURE,
    roughQuestions: { main: [
      { id: "d1", question: "Bar outlet height?", for: "Designer", done: false },
      { id: "d2", question: "Sconces centered?", for: "Avery Lane", done: false },
      { id: "d3", question: "Panel location?", for: "Robison", done: false },
      { id: "d4", question: "Old one", for: "designer", done: true, answer: "36in" },
      { id: "d5", question: "No for", done: false },
    ] },
    finishQuestions: {},
    questionShares: [],
    gcAsks: [
      { id: "a1", text: "Updated lighting plan", at: "2026-12-08T10:00:00Z", status: "open", to: "designer" },
      { id: "a2", text: "Appliance specs", at: "2026-12-08T09:00:00Z", status: "open" },
      { id: "a3", text: "Cabinet elevations", at: "2026-12-07T09:00:00Z", status: "answered", to: "designer" },
    ],
  };
  const dv = projectJobForPortal("j1", DJ, { audience: "designer", designerNames: ["CopperHAUS", "Avery Lane"] });
  const gv = projectJobForPortal("j1", DJ, {});
  t("v777: design view = the builder's whole view + audience (punch, inspections, trips, COs, matterport, qc)",
    Object.keys(dv).sort().join(",") === Object.keys(gv).concat(["audience"]).sort().join(","),
    Object.keys(dv).sort().join(","));
  t("v777: design view phases match the builder's", JSON.stringify(dv.rough) === JSON.stringify(gv.rough) && JSON.stringify(dv.punch) === JSON.stringify(gv.punch) && JSON.stringify(dv.changeOrders) === JSON.stringify(gv.changeOrders));
  const dq = (dv.questions.byFor || []).flatMap((g) => g.items.map((x) => x.id)).sort().join(",");
  t("design view: questions for Designer or the team's people, open only", dq === "d1,d2", dq);
  t("design view: no share-link stats", Array.isArray(dv.questions.links) && dv.questions.links.length === 0);
  t("design view: only asks to the designer, open", dv.asks.map((a) => a.id).join(",") === "a1", JSON.stringify(dv.asks));
  t("builder view: asks to the designer stay off the builder portal", gv.asks.map((a) => a.id).join(",") === "a2", JSON.stringify(gv.asks));
  t("builder view: designer questions not shared stay off", (gv.questions.byFor || []).length === 0, JSON.stringify(gv.questions));
  const sup = projectJobForPortal("j1", DJ, { audience: "designer", designerNames: null });
  t("gate (names null): any named for counts", (sup.questions.byFor || []).flatMap((g) => g.items).length === 3);
  t("designKeyOf: prefixed, never a GC name", GP.designKeyOf(" CopperHAUS ") === "design:copperhaus" && GP.isDesignKey("design:copperhaus") && !GP.isDesignKey("copperhaus") && GP.designKeyOf("") === "");
  t("design link: a job's GC name never matches it", jobBelongsToLink("j1", { gc: "CopperHAUS" }, { gcKey: "design:copperhaus" }) === false);
  t("design link: jobs come from include", jobBelongsToLink("j9", { gc: "Robison" }, { gcKey: "design:copperhaus", jobIdsInclude: ["j9"] }) === true);
  t("designerNamesOf: label + contacts, deduped", GP.designerNamesOf([{ label: "CopperHAUS", gc: "CopperHAUS", contacts: [{ name: "Avery Lane" }, { name: "" }] }]).join("|") === "CopperHAUS|Avery Lane");
  t("questionIsForDesigner: first name matches", GP.questionIsForDesigner("Avery", ["Avery Lane"]) && !GP.questionIsForDesigner("Keegan", ["Avery Lane"]) && !GP.questionIsForDesigner("", null));
  t("portalShortName: design team", portalShortName({ label: "CopperHAUS" }) === "Homestead × CopperHAUS", portalShortName({ label: "CopperHAUS" }));
}

// ---- v771: shared builder + designer jobs, plan dates, Your team ----
{
  const GP = require("../functions/gcPortal.js");
  const pv = GP.plansView({ planFiles: [
    { id: "a", name: "Set A.pdf", url: "https://x/a", uploadedAt: "2026-12-09T15:00:00.000Z" },
    { id: "b", name: "Set B.pdf", url: "https://x/b", portalHidden: true, uploadedAt: "2026-12-01T00:00:00Z" },
    { id: "c", name: "Old.pdf", url: "https://x/c" },
    { id: "d", name: "Bad date.pdf", url: "https://x/d", uploadedAt: "<script>" },
  ] });
  t("plan date: at carries the day it went on the job", pv[0].at === "2026-12-09T15:00:00.000Z", JSON.stringify(pv[0]));
  t("plan hide: a file the office hid never crosses", pv.every((p) => p.label !== "Set B.pdf") && pv.length === 3);
  t("plan date: none recorded → empty, junk → empty", pv[1].at === "" && pv[2].at === "");
  const B = { gcKey: "robison", label: "Robison Build Co", portalId: "pB", token: "SECRET_B", createdAt: "2026-12-01", contacts: [{ name: "x", emailAddr: "x@y.co" }], logoUrl: "https://ok.example/logo.png", accentColor: "#123456" };
  const D = { gcKey: "design:copperhaus", audience: "designer", label: "CopperHAUS", portalId: "pD", token: "SECRET_D", createdAt: "2026-12-08", jobIdsInclude: ["j1"] };
  const D2 = { ...D, gcKey: "design:other", label: "Other", jobIdsInclude: ["j2"] };
  const pvw = GP.partnerView(D);
  t("partnerView: label, side, logo only — never the token or contacts", pvw.side === "designer" && pvw.label === "CopperHAUS" && JSON.stringify(pvw).indexOf("SECRET") === -1 && !("contacts" in pvw), JSON.stringify(pvw));
  t("partnerView: a bad logo URL is dropped", GP.partnerView({ ...B, logoUrl: "javascript:x" }).logoUrl === "");
  t("partners for a builder: the design team that holds the job", GP.partnerLinksFor("j1", {}, B, [B, D, D2], "").map((l) => l.gcKey).join(",") === "design:copperhaus");
  t("partners: a design team not on the job is left out", GP.partnerLinksFor("j3", {}, B, [B, D, D2], "").length === 0);
  t("partners: a revoked or super link never counts", GP.partnerLinksFor("j1", {}, B, [{ ...D, revoked: true }, { ...D, kind: "super" }], "").length === 0);
  t("partners for a design team: the builder whose job it is", GP.partnerLinksFor("j1", { gc: "Robison" }, D, [B, D], "").map((l) => l.gcKey).join(",") === "robison");
  t("partners: an excluded job drops the builder", GP.partnerLinksFor("j1", { gc: "Robison" }, D, [{ ...B, jobIdsExclude: ["j1"] }], "").length === 0);
  t("partners: same side is never a partner", GP.partnerLinksFor("j1", { gc: "Robison" }, B, [B, { ...B, gcKey: "other", jobIdsInclude: ["j1"] }], "").length === 0);
  const U = (id, gcKey, at, extra) => ({ id, type: "upload", gcKey, createdAt: at, by: "Sam", attachments: [{ name: id + ".pdf", url: GP.GC_UPLOAD_URL_PREFIX + "p%2F" + id, size: 10 }], ...(extra || {}) });
  const reqs = [U("mine1", "robison", "2026-12-09T10:00:00Z"), U("dz1", "design:copperhaus", "2026-12-09T12:00:00Z"), U("stranger", "design:other", "2026-12-09T13:00:00Z"),
    U("gone", "design:copperhaus", "2026-12-09T14:00:00Z", { deleted: true }), { id: "msg", type: "thread", gcKey: "robison", attachments: [] },
    U("evil", "design:copperhaus", "2026-12-09T15:00:00Z", { attachments: [{ name: "x", url: "https://evil.example/x" }] })];
  const fv = GP.sharedFilesView(reqs, B, [D]);
  t("files: mine + the partner's, newest first", fv.map((f) => f.id).join(",") === "dz1_0,mine1_0", fv.map((f) => f.id).join(","));
  t("files: labeled by who sent them", fv[0].from === "designer" && fv[0].fromName === "CopperHAUS" && !fv[0].mine && fv[1].from === "builder" && fv[1].mine);
  t("files: a stranger's, a deleted one, a message and a foreign URL never show", !fv.some((f) => /stranger|gone|msg|evil/.test(f.id)));
  t("files: no partner → only mine", GP.sharedFilesView(reqs, B, []).map((f) => f.id).join(",") === "mine1_0");
  t("files: the design team sees the builder's", GP.sharedFilesView(reqs, D, [B]).map((f) => f.from).join(",") === "designer,builder");
  const ta = GP.teamAddContact({ name: " Sam <b>Ortega</b> ", email: "SAM@Example.com", role: "Site super", phone: "801-555-0142" }, "Mark", "2026-12-09T21:00:00Z", "c_abc123");
  t("team add: clean contact with email on and who added them", ta.contact && ta.contact.name === "Sam Ortega" && ta.contact.emailAddr === "sam@example.com" && ta.contact.email === true && ta.contact.addedBy.via === "portal" && ta.contact.addedBy.name === "Mark" && ta.contact.id === "c_abc123", JSON.stringify(ta));
  t("team add: needs a name and a real email", !!GP.teamAddContact({ name: "", email: "a@b.co" }).error && !!GP.teamAddContact({ name: "A", email: "nope" }).error);
  t("team remove: only people added on the portal", GP.portalCanRemoveContact(ta.contact) && !GP.portalCanRemoveContact({ name: "Office add" }));
  t("cleanAddedBy: only portal adds keep it", GP.cleanAddedBy({ via: "portal", name: "M", at: "x" }).via === "portal" && GP.cleanAddedBy({ via: "office" }) === null && GP.cleanAddedBy(null) === null);
}

// v773: job card Design team pick — one add / one remove on a link's lists
{
  const a = GP.applyJobLinkChange(["j1"], ["j9"], "j9", null);
  t("job pick: add puts it on and lifts an exclude", a.include.join(",") === "j1,j9" && a.exclude.length === 0 && a.changed);
  const r = GP.applyJobLinkChange(["j1", "j2"], [], null, "j1");
  t("job pick: remove takes only that job off", r.include.join(",") === "j2" && r.changed);
  t("job pick: adding one already on is no change", GP.applyJobLinkChange(["j1"], [], "j1", null).changed === false);
  t("job pick: removing one not on is no change", GP.applyJobLinkChange(["j1"], [], null, "j5").changed === false);
  t("job pick: bad ids refused", GP.applyJobLinkChange([], [], "a/b", null) === null && GP.applyJobLinkChange([], [], "x".repeat(65), null) === null && GP.applyJobLinkChange([], [], null, "a.b") === null);
  t("job pick: missing lists are fine", GP.applyJobLinkChange(undefined, undefined, "1774401797681", null).include.join(",") === "1774401797681");
}

// v786: redline walk date on the portals — date only, never who set it
{
  const rw = (val) => projectJobForPortal("x", { ...FIXTURE, redlineWalk: val });
  t("redline walk: the date crosses as YYYY-MM-DD", rw({ date: "2026-12-17", by: "Koy", at: "2026-12-10T20:00:00Z" }).redlineWalk === "2026-12-17");
  t("redline walk: who set it never crosses", !JSON.stringify(rw({ date: "2026-12-17", by: "Koy Wilkinson", at: "2026-12-10T20:00:00Z" })).includes("Koy Wilkinson"));
  t("redline walk: none, null, junk -> empty", projectJobForPortal("x", FIXTURE).redlineWalk === "" && rw(null).redlineWalk === "" && rw("2026-12-17").redlineWalk === "" && rw({ date: "soon" }).redlineWalk === "");
  t("redline walk: design team view carries it too", projectJobForPortal("x", { ...FIXTURE, redlineWalk: { date: "2026-12-17" } }, { audience: "designer" }).redlineWalk === "2026-12-17");
}

// v792: daily updates + punch closed that day on the builder portal
{
  const DJ = { ...FIXTURE,
    roughUpdates: [
      { id: "u1", date: "2026-12-10", text: "Pulled home runs upstairs, <b>main</b> next", addedBy: "Keegan Wilkinson", createdAt: "2026-12-10T23:00:00Z", photos: [{ url: "https://x/DAILYPHOTO.jpg" }] },
      { id: "u2", date: "", text: "no date, saved today", addedBy: "Gage", createdAt: "2026-12-09T20:00:00.000Z" },
      { id: "u3", date: "2026-12-10", text: "HIDDEN internal remark", portalHidden: true },
      { id: "u4", date: "junk", text: "" },
    ],
    finishUpdates: [{ id: "f1", date: "12/10/2026", text: "Trim started in kitchen" }],
    finishPunch: { main: { rooms: [{ name: "Kitchen", items: [
      { id: "k1", text: "Hang pendants", done: true, checkedAt: "12/10/2026", checkedBy: "Austin Secret", note: "NOTESECRET", photos: [{ url: "https://x/PP.jpg" }] },
      { id: "k2", text: "Voided one", done: true, voided: true, checkedAt: "12/10/2026" },
      { id: "k3", text: "still open", done: false },
    ] }], general: [], hotcheck: [] } },
  };
  const v2 = projectJobForPortal("j", DJ);
  const d = v2.daily;
  const json2 = JSON.stringify(d);
  t("daily: newest day first, one entry per day", d.map((x) => x.date).join(",") === "2026-12-10,2026-12-09,2026-09-14", d.map((x) => x.date).join(","));
  const d10 = d[0];
  t("daily: rough + finish updates on the same day, text only", d10.updates.length === 2 && d10.updates.every((u) => Object.keys(u).sort().join(",") === "phase,text") && d10.updates[0].text === "Pulled home runs upstairs, main next" && d10.updates[1].phase === "finish", JSON.stringify(d10.updates));
  t("daily: an update with no date falls back to the day it was saved", d[1].updates[0].text === "no date, saved today");
  t("daily: an update the office hid never crosses", !json2.includes("HIDDEN internal"));
  t("daily: who wrote it, photos, ids never cross", !json2.includes("Keegan") && !json2.includes("Gage") && !json2.includes("DAILYPHOTO") && !json2.includes("u1"));
  t("daily: punch closed that day, floor/room/text only", d10.closedCount === 1 && d10.closed.length === 1 && Object.keys(d10.closed[0]).sort().join(",") === "phase,text,where,zone" && d10.closed[0].where === "Kitchen" && d10.closed[0].zone === "Main Level", JSON.stringify(d10.closed));
  t("daily: voided and open punch items stay off; who checked it never crosses", !json2.includes("Voided") && !json2.includes("still open") && !json2.includes("Austin Secret") && !json2.includes("NOTESECRET") && !json2.includes("PP.jpg"));
  t("daily: older closed punch shows on its own day (no date, no day)", d[2].closed.length === 1 && d[2].updates.length === 0, JSON.stringify(d[2]));
  t("daily: design team portals get none (builder only)", Array.isArray(projectJobForPortal("j", DJ, { audience: "designer" }).daily) && projectJobForPortal("j", DJ, { audience: "designer" }).daily.length === 0);
  t("daily: no updates and no punch -> empty list", projectJobForPortal("x", { name: "Empty" }).daily.length === 0);
  const many = { roughUpdates: Array.from({ length: 60 }, (_, i) => ({ date: "2026-01-" + String((i % 28) + 1).padStart(2, "0"), text: "u" + i })).concat(Array.from({ length: 30 }, (_, i) => ({ date: "2025-12-" + String(i + 1).padStart(2, "0"), text: "o" + i }))) };
  const dm = GP.dailyView(many);
  t("daily: capped at 40 days, newest kept", dm.length === 40 && dm[0].date === "2026-01-28" && dm[39].date === "2025-12-19" && dm[0].updates.length <= 8, dm.length + " " + (dm[39] && dm[39].date));
  t("daily: hash does not depend on today (no clock read)", JSON.stringify(GP.dailyView(DJ)) === JSON.stringify(GP.dailyView(DJ)));
}

// v793: the Contractors tab's Copy welcome text. An iPhone draws the link card
// only when the message holds ONE link at its start or end, so the portal link
// must be the only link and the last line; the copied link is the Vercel
// address (Firebase Hosting has no /p/ rewrite and so no card).
{
  const fs = require("fs");
  const app = fs.readFileSync(require("path").join(__dirname, "..", "src", "App.js"), "utf8");
  const a = app.indexOf("function gcWelcomeText(");
  const b = app.indexOf("\n}\n", a) + 3;
  const wt = new Function(app.slice(a, b) + ";return gcWelcomeText;")();
  const u = "https://homestead-electric.vercel.app/p/tok123";
  const cases = [{ label: "Robison Build Co" }, { label: "CopperHAUS", audience: "designer" }, { kind: "super", gc: "robison", label: "Robison Build Co — Terrance", viewName: "Terrance" }];
  cases.forEach((link) => {
    const txt = wt({ link, url: u, sender: "Koy Wilkinson" });
    const urls = txt.match(/https?:\/\/\S+/g) || [];
    t("welcome text (" + link.label + "): one link, and it is the last line", urls.length === 1 && urls[0] === u && txt.trimEnd().endsWith("\n" + u), txt);
  });
  t("welcome text: a personal link names the company, not its key", /with Robison Build Co\./.test(wt({ link: cases[2], url: u })) && /^Hi Terrance!/.test(wt({ link: cases[2], url: u })));
  t("welcome text: points to the portal's How it works for the training", /How it works/.test(wt({ link: cases[0], url: u })));
  t("copied portal links use the Vercel address", /const GC_PORTAL_ORIGIN = "https:\/\/homestead-electric\.vercel\.app";/.test(app) && /const urlOf = \(token\) => GC_PORTAL_ORIGIN \+ "\/p\/" \+ token;/.test(app));
}

// v794: a logo the builder's site won't hand the server falls back to the
// site's own icon (Aspen Lane's card showed only Homestead).
{
  const PC = require("../functions/portalCard.js");
  const aspen = PC.logoCandidates("https://www.aspenlanehomes.com/wp-content/uploads/2017/06/cropped-Aspen-Icon-180x180.png");
  t("card logo: own site first, then its icon from Google's icon service", aspen.length === 2 && aspen[1] === "https://www.google.com/s2/favicons?domain=aspenlanehomes.com&sz=256", JSON.stringify(aspen));
  t("card logo: shared image hosts get no icon fallback (their icon isn't the builder's)", PC.logoCandidates("https://images.squarespace-cdn.com/x/logo.png").length === 1);
  t("card logo: a bundled logo and a Google icon address are tried as is", JSON.stringify(PC.logoCandidates("/gc-logo-robison.png")) === JSON.stringify(["https://homestead-electric.vercel.app/gc-logo-robison.png"]) && PC.logoCandidates("https://www.google.com/s2/favicons?domain=x.com&sz=128").length === 1);
  t("card logo: no logo, nothing to try", PC.logoCandidates("").length === 0 && PC.logoCandidates("javascript:alert(1)").length === 0);
}

// v794: pending Simpro quotes on builder portals (Whitaker Farms 27 for Branca Homes).
{
  console.log("pending quotes (v794):");
  const G = require("../functions/gcPortal.js");
  const Q = { ID: 2443, Name: "Whitaker Farms 27", Status: { ID: 77, Name: "Quote: Follow Up" }, IsClosed: false,
    Customer: { ID: 464, CompanyName: "Branca Homes" }, Site: { ID: 6566, Name: "Whitaker Farms 27" }, JobNo: null,
    DateIssued: "2026-01-07", Total: { ExTax: 123456.78 }, Totals: { ResourcesCost: { LaborHours: { Estimate: 300 } } }, Salesperson: { Name: "Justin Cloward" } };
  const M = { gcKey: "branca homes", portalId: "P1", jobIdsInclude: [], jobIdsExclude: [], simproCustomerIds: [] };
  t("quote: open follow-up quote is pending", G.quoteIsPending(Q) === true);
  t("quote: closed, made into a job, archived, convert, change order and our own are not",
    !G.quoteIsPending({ ...Q, IsClosed: true }) && !G.quoteIsPending({ ...Q, JobNo: 1283 }) &&
    !G.quoteIsPending({ ...Q, Status: { ID: 72, Name: "Quote - Archive Quote" } }) && !G.quoteIsPending({ ...Q, Status: { ID: 74, Name: "Quote - Convert to Job" } }) &&
    !G.quoteIsPending({ ...Q, Status: { ID: 395, Name: "Quote: Change Order - Waiting on GC" } }) &&
    !G.quoteIsPending({ ...Q, Status: { ID: 999, Name: "Change Order something" } }) &&
    !G.quoteIsPending({ ...Q, Customer: { ID: 3, CompanyName: "Homestead Electric" } }) && !G.quoteIsPending({ ...Q, Customer: null }) && !G.quoteIsPending(null));
  t("quote: matches the builder by Simpro customer name when the link lists no customers", G.quoteBelongsToLink(Q, M) === true);
  t("quote: the link's customer ids decide when it has some", G.quoteBelongsToLink(Q, { ...M, simproCustomerIds: ["464"] }) && !G.quoteBelongsToLink(Q, { ...M, simproCustomerIds: ["78"] }));
  t("quote: another builder's quote stays off", !G.quoteBelongsToLink({ ...Q, Customer: { ID: 78, CompanyName: "Robison Build Co" } }, M));
  t("quote: hidden by the office stays off, but is still listed for the office", !G.quoteBelongsToLink(Q, { ...M, jobIdsExclude: ["q2443"] }) && G.quoteMatchesLinkIgnoringHide(Q, { ...M, jobIdsExclude: ["q2443"] }));
  t("quote: design team portals get no quotes", !G.quoteBelongsToLink(Q, { ...M, audience: "designer" }) && !G.quoteBelongsToLink(Q, { ...M, gcKey: "design:copperhaus" }));
  const v = G.projectQuoteForPortal(Q);
  t("quote: the portal's copy is the job name only (v827)", JSON.stringify(v) === JSON.stringify({ id: "q2443", kind: "quote", name: "Whitaker Farms 27" }), JSON.stringify(v));
  const W = G.projectQuoteForPortal({ ...Q, Name: "Lot 40", DateIssued: "2026-12-01", Site: { ID: 9, Name: "123 Sample St, Midway", Address: { Address: "123 Sample St" } } });
  t("quote: no site, address, date or number reach the portal besides the id (v827)", JSON.stringify(W) === JSON.stringify({ id: "q2443", kind: "quote", name: "Lot 40" }), JSON.stringify(W));
  const N = G.projectQuoteForPortal({ ...Q, Name: " <b></b> ", Site: { Name: "123 Sample St, Midway" } });
  t("quote: a quote with no name shows a plain label, never the site or the number (v827)", N.name === "Job without a name yet" && !/123|2443|Quote/.test(N.name), JSON.stringify(N));
  const O = G.quoteOfficeRow({ ...Q, Name: "Lot 40", Site: { Name: "Cove 4" } });
  t("quote: the office's row keeps the number and the site (v827)", JSON.stringify(O) === JSON.stringify({ id: "q2443", quoteNo: "2443", name: "Lot 40", address: "Cove 4" }) && G.quoteOfficeRow({ ...Q, Name: "", Site: { Name: "Cove 4" } }).name === "Cove 4" && G.quoteOfficeRow({ ...Q, Name: "", Site: null }).name === "Quote #2443" && G.quoteOfficeRow({}) === null, JSON.stringify(O));
  t("quote: a copy saved before v827 is cleaned; a clean one is left alone", JSON.stringify(G.slimSavedQuote({ id: "q2443", kind: "quote", quoteNo: "2443", name: "Lot 40", address: "Cove 4", issued: "2026-12-01" })) === JSON.stringify({ id: "q2443", kind: "quote", name: "Lot 40" }) &&
    G.slimSavedQuote({ id: "q2443", kind: "quote", name: "Quote #2443" }).name === "Job without a name yet" && G.slimSavedQuote(v) === null && G.slimSavedQuote({ id: "177", name: "a job" }) === null);
  t("quote: no price, hours or salesperson reach the portal", !/123456|300|Justin|ExTax|Total|Status|Follow/i.test(JSON.stringify(v)), JSON.stringify(v));
  t("quote: HTML in a name is stripped", G.projectQuoteForPortal({ ...Q, Name: "<b>Lot 9</b>" }).name === "Lot 9");
  t("quote: mirror ids", G.quoteMirrorId(2443) === "q2443" && G.quoteMirrorId("#2443") === "q2443" && G.quoteMirrorId("x") === "" && G.isQuoteMirrorId("q2443") && !G.isQuoteMirrorId("1776980624572") && G.quoteNoKey("q2443") === "2443");
  t("quote: a page that didn't come back means no list (never a partial one)", G.quotesFromPages([[Q], null]) === null && G.quotesFromPages([[Q], []]).length === 1);
  const ib = G.gcInboxDocFrom("r1", { jobId: "q2443", jobName: "Whitaker Farms 27", quoteNo: "2443", type: "upload" });
  t("quote: the crew copy carries the quote number (digits only)", ib.quoteNo === "2443" && G.gcInboxDocFrom("r2", { quoteNo: "<x>" }).quoteNo === "");
}

// v827: hiding a quote hides its quote card and the other way round (Koy 2026-12-30: 3519
// Whitaker Farms Original Base/Pool House, unticked on Branca Homes' link, still showed as a job).
{
  console.log("hidden quotes and their cards (v827):");
  const G = require("../functions/gcPortal.js");
  const CARD_ID = "1797617708221";
  const CARD = { id: CARD_ID, type: "quote", simproQuoteNo: "3519", simproNo: "", name: "Whitaker Farms Original Base/Pool House", gc: "Branca Homes", customer: "Branca Homes", roughStage: "0%", finishStage: "0%" };
  const LINK = { gcKey: "branca homes", portalId: "P1", jobIdsInclude: [], jobIdsExclude: [], simproCustomerIds: ["464"] };
  const Q = { ID: 3519, Name: CARD.name, Status: { ID: 77, Name: "Quote: Follow Up" }, IsClosed: false, Customer: { ID: 464, CompanyName: "Branca Homes" }, Site: { Name: "Whitaker" }, JobNo: null };
  const asLink = (exclude, over) => ({ ...LINK, jobIdsExclude: exclude, ...(over || {}) });
  // What the page gets, the way the server builds it: the jobs list and the Coming up list.
  const page = (exclude, card) => {
    const m = asLink(G.expandQuoteHides(exclude, { [CARD_ID]: card || CARD }).exclude);
    return { job: G.jobBelongsToLink(CARD_ID, card || CARD, asLink(exclude), ""), quote: G.quoteBelongsToLink(Q, m) };
  };
  t("hiding the quote (q3519) hides its card: the exact Branca link of 4:54 PM", G.jobBelongsToLink(CARD_ID, CARD, asLink(["1776980624572", "q3519"]), "") === false);
  t("hiding the card hides the quote", page([CARD_ID]).quote === false && page([CARD_ID]).job === false);
  t("both on the list (the Branca link since 4:56 PM) hides both", (() => { const p = page(["1776980624572", "q3519", CARD_ID]); return !p.job && !p.quote; })());
  t("not hidden: the quote shows once, under Coming up, and its card is never a job", (() => { const p = page([]); return p.quote === true && p.job === false; })());
  t("a card with no quote number doesn't show as a job either", G.jobBelongsToLink("c1", { type: "quote", gc: "Branca Homes" }, asLink([]), "") === false);
  t("same rule with no Simpro customers on the link (matched by name)", G.jobBelongsToLink(CARD_ID, CARD, asLink([], { simproCustomerIds: [] }), "") === false);
  t("a card the office linked by hand still shows, until its quote is hidden", G.jobBelongsToLink(CARD_ID, CARD, asLink([], { jobIdsInclude: [CARD_ID] }), "") === true &&
    G.jobBelongsToLink(CARD_ID, CARD, asLink(["q3519"], { jobIdsInclude: [CARD_ID] }), "") === false);
  t("hiding one quote leaves the builder's jobs and other quotes alone", G.jobBelongsToLink("1797353110905", { gc: "Branca Homes", simproNo: "1493", simproQuoteNo: "2443" }, asLink(["q3519", CARD_ID]), "464") === true &&
    G.quoteBelongsToLink({ ...Q, ID: 2443 }, asLink(["q3519"])) === true);
  // Signed: the same record becomes the job card (type cleared, Simpro job number set, quote number kept).
  const SIGNED = { ...CARD, type: "", simproNo: "1500" };
  t("signed: the old hide on the quote doesn't hide the job", G.jobBelongsToLink(CARD_ID, SIGNED, asLink(["1776980624572", "q3519"]), "464") === true);
  const after = G.hidesAfterSigned(["1776980624572", "q3519", CARD_ID], CARD_ID, "3519");
  t("signed: a hide on the card is let go, the quote's hide and the others stay", JSON.stringify(after) === JSON.stringify(["1776980624572", "q3519"]) && G.jobBelongsToLink(CARD_ID, SIGNED, asLink(after), "464") === true);
  t("signed: a card hidden on its own leaves its quote's id behind", JSON.stringify(G.hidesAfterSigned([CARD_ID], CARD_ID, "#3519")) === '["q3519"]');
  t("signed: nothing to change → null (no write)", G.hidesAfterSigned(["q3519"], CARD_ID, "3519") === null && G.hidesAfterSigned(null, CARD_ID, "3519") === null);
  t("a signed job hidden on purpose stays hidden", G.jobBelongsToLink(CARD_ID, SIGNED, asLink([CARD_ID]), "464") === false);
  const x = G.expandQuoteHides(["1776980624572", CARD_ID], { "1776980624572": { simproNo: "1283", simproQuoteNo: "2443" }, [CARD_ID]: CARD });
  t("only quote cards add a quote to the list (a hidden job's old quote number doesn't)", JSON.stringify(x) === JSON.stringify({ exclude: ["1776980624572", CARD_ID, "q3519"], hiddenBy: { q3519: [CARD_ID] } }), JSON.stringify(x));
  // Other lists on the same check: shared design links and the instant emails' membership.
  t("shared design links: a builder never counts as sharing a job through a quote card", G.partnerLinksFor(CARD_ID, CARD, { gcKey: "design:copperhaus", audience: "designer" }, [{ ...LINK, token: "b" }], "").length === 0);

  const fs = require("fs"), path = require("path");
  const idx = fs.readFileSync(path.join(__dirname, "..", "functions", "index.js"), "utf8");
  t("server: the quote sync and its list of hidden quotes use the cards on the hide list", /const \{ m, hiddenBy \} = await gcWithQuoteHides\(m0\)/.test(idx) && /hidden, \.\.\.\(hiddenBy\[v\.id\]/.test(idx));
  t("server: signing lets the card's hide go BEFORE the portal copy is worked out", (() => {
    const a = idx.indexOf("if (gcSigned) await gcReleaseSignedHides(jobId, before.simproQuoteNo)"), b = idx.indexOf("[gcPortalGcMembership(gcBeforeKey), gcPortalGcMembership(gcAfterKey)]");
    return a > 0 && b > a && /gcBeforeKey !== gcAfterKey \|\| gcSigned/.test(idx);
  })());
  t("server: the light jobs read carries the quote number", /"data\.type", "data\.simproQuoteNo", "data\.name"\)\.get\(\)/.test(idx));

  // The edit form's one tick per quote, run from the live source.
  const app = fs.readFileSync(path.join(__dirname, "..", "src", "App.js"), "utf8");
  const at = app.indexOf("const _gcQuoteHideIds = "), end = app.indexOf("// v781: the Contractors tab's last answers", at);
  // eslint-disable-next-line no-new-func
  const U = new Function(app.slice(at, end) + "\nreturn { isHidden: _gcQuoteIsHidden, toggle: _gcToggleQuoteHide };")();
  const row = { id: "q3519", hiddenBy: [CARD_ID] };
  t("form: a quote hidden through its card reads as unticked, and ticking it clears both", U.isHidden(row, new Set([CARD_ID])) && [...U.toggle(row, new Set(["x", "q3519", CARD_ID]))].join() === "x");
  t("form: unticking adds the quote's own id only; an older row without hiddenBy works", [...U.toggle(row, new Set(["x"]))].join() === "x,q3519" && [...U.toggle({ id: "q1" }, new Set())].join() === "q1");
  t("form: the tick on screen uses it", /checked=\{!_gcQuoteIsHidden\(q, editDraft\.jobIdsExclude\)\}/.test(app));
}

// v794: the home screen icon is Homestead + their logo when the link has one.
{
  const shell = '<html><head><link rel="apple-touch-icon" href="/icon-192.png"/><link rel="apple-touch-icon" sizes="512x512" href="/icon-512.png"/><title>x</title></head><body></body></html>';
  const withLogo = { token: "tokIcon1", label: "Aspen Lane Homes", logoUrl: "https://www.aspenlanehomes.com/logo.png" };
  const noLogo = { token: "tokIcon2", label: "No Logo Builders" };
  const h1 = GP.portalHtmlFor(shell, withLogo);
  const icons1 = h1.match(/rel="apple-touch-icon"[^>]*>/g) || [];
  t("home icon: a link with a logo gets one apple-touch-icon, its own", icons1.length === 1 && /href="\/gc\/icon\/tokIcon1\?s=180&amp;v=[a-z0-9]+"/.test(icons1[0]), icons1.join(" | "));
  t("home icon: a link with no logo keeps the longhorn icons", (GP.portalHtmlFor(shell, noLogo).match(/apple-touch-icon/g) || []).length === 2 && !/gc\/icon/.test(GP.portalHtmlFor(shell, noLogo)));
  const m1 = GP.portalManifestFor(withLogo).icons, m2 = GP.portalManifestFor(noLogo).icons;
  t("home icon: the manifest lists the 192 and 512 Homestead + logo icons", m1.length === 2 && m1[0].src.startsWith("/gc/icon/tokIcon1?s=192&v=") && m1[1].src.startsWith("/gc/icon/tokIcon1?s=512&v=") && m1.every((i) => i.purpose === "any"));
  t("home icon: no logo, the manifest keeps the longhorn", m2[0].src === "/icon-192.png");
  t("home icon: a bundled logo counts (Robison)", /gc\/icon\/x/.test(GP.portalIconFor({ token: "x", gcKey: "robison" }, 180)));
  t("home icon: a revoked link gets no manifest at all", GP.portalManifestFor(Object.assign({}, withLogo, { revoked: true })) === null);
}

// v795: Report a problem / share an idea from a portal
{
  const { feedbackFrom: FF, feedbackFlagSpec: FS } = require("../functions/gcPortal.js");
  const PFX = "https://firebasestorage.googleapis.com/v0/b/homestead-electric.firebasestorage.app/o/gc_uploads%2F";
  t("feedback: no kind is refused", FF({ text: "the plans won't open" }).ok === false);
  t("feedback: an unknown kind is refused", FF({ kind: "spam", text: "hello there" }).ok === false);
  t("feedback: too short is refused", FF({ kind: "problem", text: " a " }).ok === false);
  const ok = FF({ kind: "problem", text: "  <b>Plans</b> won't open on my iPad  ", by: "Mike <i>R</i>", jobId: "1107",
    attachments: [{ name: "shot.png", url: PFX + "p1%2Fshot.png?alt=media" }, { name: "evil", url: "https://evil.example.com/x.png" }, { name: "a", url: PFX + "2" }, { name: "b", url: PFX + "3" }, { name: "c", url: PFX + "4" }] });
  t("feedback: text is cleaned of tags and trimmed", ok.ok && ok.text === "Plans won't open on my iPad", ok.text);
  t("feedback: name is cleaned", ok.by === "Mike R", ok.by);
  t("feedback: only our own upload addresses pass, at most 3 looked at", ok.photos.length === 2 && ok.photos.every((x) => x.url.startsWith(PFX)), JSON.stringify(ok.photos));
  t("feedback: a bad job id is dropped", FF({ kind: "idea", text: "dark mode please", jobId: "../jobs/x" }).jobId === "");
  t("feedback: text is capped at 2000", FF({ kind: "idea", text: "x".repeat(5000) }).text.length === 2000);
  const sp = FS({ id: "abc", kind: "problem", gcLabel: "Robison Build Co — Mike", by: "Mike", text: "Plans won't open", jobName: "#1107 Kweller", photos: [{ url: PFX + "1" }] });
  t("feedback flag: title names the company, not the person", sp.title === "Robison Build Co says something isn't working", sp.title);
  t("feedback flag: one item per report", sp.key === "portal-feedback-abc" && sp.ask === "done");
  t("feedback flag: detail has who, what, the job and the photo", /Mike wrote: "Plans won't open"/.test(sp.detail) && /About the job: #1107 Kweller\./.test(sp.detail) && /Photo: https/.test(sp.detail), sp.detail);
  const si = FS({ id: "d1", kind: "idea", gcLabel: "CopperHAUS", audience: "designer", by: "Penny", text: "Show cabinet plans", jobName: "Whitaker", onQuote: true });
  t("feedback flag: an idea from a design team says so", si.title === "CopperHAUS has an idea for the portal" && /Penny \(design team\) wrote/.test(si.detail) && /quote, not signed yet/.test(si.detail), si.detail);
  t("feedback flag: no name still reads plainly", /^They wrote: "/.test(FS({ id: "z", kind: "idea", text: "hi there" }).detail));
}

// v798: portal link opens (gc_link_opens)
{
  const { nextPortalOpens: NO, portalOpensView: OV, portalOpenDeviceId: DI } = require("../functions/gcPortal.js");
  const t0 = "2026-12-14T15:00:00.000Z";
  const at = (min) => new Date(Date.parse(t0) + min * 60000).toISOString();
  const a = NO(null, { deviceId: "d_abc123", label: "iPhone · Safari", nowIso: t0 });
  t("opens: first open counts 1 with first and last the same", a && a.opens === 1 && a.firstAt === t0 && a.lastAt === t0, JSON.stringify(a));
  t("opens: the phone is kept with its label", a.devices.d_abc123 && a.devices.d_abc123.label === "iPhone · Safari" && a.devices.d_abc123.opens === 1);
  t("opens: same phone inside 30 minutes is not counted again", NO(a, { deviceId: "d_abc123", label: "iPhone · Safari", nowIso: at(10) }) === null);
  const b = NO(a, { deviceId: "d_abc123", label: "iPhone · Safari", nowIso: at(31) });
  t("opens: same phone after 30 minutes counts again, first stays", b.opens === 2 && b.firstAt === t0 && b.lastAt === at(31) && b.devices.d_abc123.opens === 2);
  const c = NO(b, { deviceId: "d_zzz999", label: "Windows · Chrome", nowIso: at(32) });
  t("opens: a second phone counts at once and is kept apart", c.opens === 3 && Object.keys(c.devices).length === 2 && c.devices.d_zzz999.opens === 1);
  t("opens: a bad device id is filed as unknown", DI("../x") === "d_unknown" && DI("") === "d_unknown" && DI("d_ok12") === "d_ok12");
  t("opens: tags are stripped from the label", NO(null, { deviceId: "d_x1", label: "<b>iPad</b> · Safari", nowIso: t0 }).devices.d_x1.label === "iPad · Safari");
  t("opens: no time, nothing written", NO(null, { deviceId: "d_x1", label: "x", nowIso: "" }) === null);
  let many = null;
  for (let i = 0; i < 40; i++) many = NO(many, { deviceId: "d_dev" + i, label: "Mac · Safari", nowIso: at(i) });
  const over = NO(many, { deviceId: "d_new41", label: "Mac · Safari", nowIso: at(50) });
  t("opens: past 40 phones the rest add up under Other phones", over.opens === 41 && over.devices.d_more && over.devices.d_more.label === "Other phones" && Object.keys(over.devices).length === 41);
  t("opens view: nothing opened reads as null", OV(null) === null && OV({ opens: 0 }) === null);
  const v = OV(Object.assign({}, c, { token: "secret", portalId: "p1" }));
  t("opens view: office gets counts, first, last and phones only", v.opens === 3 && v.firstAt === t0 && !("token" in v) && !("portalId" in v) && Object.keys(v.devices).length === 2);
}

console.log(failures ? "\n" + failures + " FAILURES" : "\nALL PASS");
process.exit(failures ? 1 : 0);
