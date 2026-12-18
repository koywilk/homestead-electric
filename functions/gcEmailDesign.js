// ─── v756: the builder emails' look (Koy 2026-12-08) ──────────────────────────
// "I really, really want it to be very engaging and eye-catching. I want our
// logo in there, like Homestead Times Robison, with the logos ... makes them
// want to click on it and use the portal. Maybe include the tutorial on how it
// works." PURE (no I/O), like gcNotify.js, so the mock-up and the tests render
// exactly what the functions send.
//
// Email-safe on purpose: tables, inline styles, no CSS the big mail apps drop
// (Gmail, Outlook, iPhone Mail), bulletproof buttons, images only as hosted
// https URLs (logos). The "pictures" in tips and steps are small HTML drawings
// of the portal in the portal's colours, so nothing is lost when a mail app
// blocks images. Blue family only: navy header, the link's blue accent.
"use strict";
const N = require("./gcNotify.js");
const esc = N.esc;

const NAVY = "#0E2240";
const INK = "#16202E";
const MUTED = "#5E6A7A";
const LINE = "#E3E8F0";
const SOFT = "#EEF3FB";
const FONT = "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
// Blue family only (Koy: no yellow, no red/green, no brown). A link accent that
// isn't blue falls back to Homestead blue.
function accentOf(a) {
  const m = /^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/.exec(String(a || ""));
  if (!m) return "#2F5BD9";
  const r = parseInt(m[1], 16), g = parseInt(m[2], 16), b = parseInt(m[3], 16);
  return b > r + 30 && b > g ? "#" + m[1] + m[2] + m[3] : "#2F5BD9";
}
function initialsOf(label) {
  const w = String(label || "").replace(/[^A-Za-z0-9 ]+/g, " ").trim().split(/\s+/).filter((x) => !/^(co|inc|llc|build|builders|construction|homes)$/i.test(x));
  return ((w[0] || "?").charAt(0) + (w[1] ? w[1].charAt(0) : "")).toUpperCase();
}
const httpsUrl = (u) => (/^https:\/\/[^\s"'<>]+$/.test(String(u || "")) ? String(u) : "");

// A big, bulletproof button (a link styled as a padded cell).
function button(url, label, accent, full) {
  return '<table role="presentation" cellpadding="0" cellspacing="0" border="0"' + (full ? ' width="100%"' : "") + ' style="margin:18px 0 6px"><tr>' +
    '<td align="center" bgcolor="' + accent + '" style="border-radius:12px;background:' + accent + '">' +
    '<a href="' + esc(url) + '" style="display:block;padding:16px 30px;' + FONT + ';font-size:17px;font-weight:800;color:#ffffff;text-decoration:none;letter-spacing:.2px">' + esc(label) + "</a>" +
    "</td></tr></table>";
}
// Header: Homestead × builder, logos side by side on navy.
function header(b) {
  const hs = httpsUrl(b.hsLogoUrl)
    ? '<img src="' + esc(b.hsLogoUrl) + '" alt="Homestead Electric" height="46" style="display:block;height:46px;width:auto;border:0">'
    : '<span style="' + FONT + ';font-size:20px;font-weight:800;color:#fff">Homestead</span>';
  const gc = httpsUrl(b.logoUrl)
    ? '<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td><img src="' + esc(b.logoUrl) + '" alt="' + esc(b.label) + '" height="46" style="display:block;height:46px;width:auto;max-width:200px;border:0"></td>' +
      "</tr></table>"   // v799 (Koy: no team name beside a logo; the name shows only with the initials badge)
    : '<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td width="46" height="46" align="center" bgcolor="#ffffff" style="width:46px;height:46px;border-radius:23px;background:#ffffff;' + FONT + ';font-size:17px;font-weight:800;color:' + b.accent + '">' + esc(initialsOf(b.label)) + "</td>" +
      '<td style="padding-left:10px;' + FONT + ';font-size:17px;font-weight:800;color:#ffffff">' + esc(b.label) + "</td></tr></table>";
  return '<tr><td bgcolor="' + NAVY + '" style="background:' + NAVY + ';padding:26px 24px 22px" align="center">' +
    '<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>' +
    '<td valign="middle">' + hs + "</td>" +
    '<td valign="middle" style="padding:0 16px;' + FONT + ';font-size:26px;font-weight:300;color:#8FA6CC">&times;</td>' +
    '<td valign="middle">' + gc + "</td></tr></table>" +
    '<div style="' + FONT + ';font-size:12px;letter-spacing:.14em;text-transform:uppercase;color:#8FA6CC;margin-top:14px">' + esc(b.kicker || "Your jobs with Homestead Electric") + "</div>" +   // v757: design emails say projects
    "</td></tr>";
}
function section(title, inner) {
  if (!inner) return "";
  return '<tr><td style="padding:6px 24px 4px">' +
    '<div style="' + FONT + ';font-size:12px;letter-spacing:.12em;text-transform:uppercase;font-weight:800;color:' + MUTED + ';margin:18px 0 10px">' + esc(title) + "</div>" + inner + "</td></tr>";
}
function bar(label, pct, accent) {
  const p = Math.max(0, Math.min(100, Math.round(Number(String(pct || "").replace("%", "")) || 0)));
  return '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:6px 0 0"><tr>' +
    '<td width="52" style="' + FONT + ';font-size:11px;font-weight:800;letter-spacing:.08em;color:' + MUTED + '">' + esc(label) + "</td>" +
    '<td><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>' +
    (p > 0 ? '<td width="' + p + '%" height="8" bgcolor="' + accent + '" style="height:8px;background:' + accent + ';border-radius:4px;font-size:0;line-height:0">&nbsp;</td>' : "") +
    (p < 100 ? '<td height="8" bgcolor="' + LINE + '" style="height:8px;background:' + LINE + ';border-radius:4px;font-size:0;line-height:0">&nbsp;</td>' : "") +
    "</tr></table></td>" +
    '<td width="44" align="right" style="' + FONT + ';font-size:12px;font-weight:700;color:' + INK + '">' + p + "%</td></tr></table>";
}
function chip(text, accent, solid) {
  return '<span style="display:inline-block;margin:6px 6px 0 0;padding:4px 10px;border-radius:999px;' + FONT + ';font-size:12px;font-weight:700;' +
    (solid ? "background:" + accent + ";color:#ffffff" : "background:" + SOFT + ";color:" + NAVY) + '">' + esc(text) + "</span>";
}
// One job as a card: name, bars, a few chips, a link straight to it.
function jobCard(j, portalUrl, accent, needs) {
  const R = j.rough || {}, F = j.finish || {};
  const chips = [];
  if (needs) chips.push(chip(needs + " need" + (needs === 1 ? "s" : "") + " you", accent, true));
  if (R.status) chips.push(chip("Rough: " + N.plainWord(R.status), accent));
  if (!j.quickJob && F.status) chips.push(chip("Finish: " + N.plainWord(F.status), accent));
  if (String(R.inspection).toLowerCase() === "pass") chips.push(chip("Rough inspection passed", accent));
  if (String(F.inspection).toLowerCase() === "pass") chips.push(chip("Final passed", accent));
  const url = portalUrl + (portalUrl.indexOf("?") === -1 ? "?" : "&") + "job=" + encodeURIComponent(String(j.id || ""));
  return '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid ' + LINE + ';border-radius:14px;margin:0 0 10px"><tr><td style="padding:14px 16px">' +
    '<a href="' + esc(url) + '" style="' + FONT + ';font-size:16px;font-weight:800;color:' + INK + ';text-decoration:none">' + esc(j.name || "Job") + ' <span style="color:' + accent + '">&rsaquo;</span></a>' +
    bar("ROUGH", R.stage, accent) + (j.quickJob ? "" : bar("FINISH", F.stage, accent)) +
    (chips.length ? '<div style="margin-top:4px">' + chips.join("") + "</div>" : "") +
    "</td></tr></table>";
}
function rowLine(html, accent) {
  return '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>' +
    '<td width="18" valign="top" style="padding:7px 0 0"><div style="width:8px;height:8px;border-radius:4px;background:' + accent + '"></div></td>' +
    '<td style="padding:4px 0 8px;' + FONT + ';font-size:15px;line-height:1.45;color:' + INK + '">' + html + "</td></tr></table>";
}
function footer(portalUrl, accent, design) {   // v759: design = a design team's email
  return '<tr><td style="padding:22px 24px 26px;border-top:1px solid ' + LINE + '">' +
    '<div style="' + FONT + ';font-size:13px;line-height:1.6;color:' + MUTED + '">' +
    "Questions? Reply to this email, or call or text <b style=\"color:" + INK + '">Koy Wilkinson</b> at <a href="tel:+18017093970" style="color:' + accent + ';font-weight:700;text-decoration:none">801-709-3970</a>.<br>' +
    'This portal was built in-house by Homestead Electric for the ' + (design ? "design teams" : "builders") + ' we work with. To change who gets these emails, send us a message from <a href="' + esc(portalUrl) + '" style="color:' + accent + '">your portal</a>.' +
    "</div></td></tr>";
}
// The page around everything. preheader = the gray line inboxes show after the subject.
function shell(b, preheader, rowsHtml) {
  return '<!doctype html><html><body style="margin:0;padding:0;background:#E9EEF5">' +
    '<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:#E9EEF5">' + esc(preheader || "") + "</div>" +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#E9EEF5" style="background:#E9EEF5"><tr><td align="center" style="padding:18px 10px">' +
    '<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background:#ffffff;border-radius:18px;overflow:hidden">' +
    header(b) + rowsHtml +
    "</table></td></tr></table></body></html>";
}
function hero(big, line1, line2, portalUrl, label, accent, extra) {
  return '<tr><td style="padding:26px 24px 6px" align="center">' +
    '<div style="' + FONT + ';font-size:' + (String(big).length > 3 ? 30 : 64) + 'px;line-height:1.05;font-weight:900;color:' + accent + '">' + esc(big) + "</div>" +
    '<div style="' + FONT + ';font-size:22px;font-weight:800;color:' + INK + ';margin-top:6px">' + esc(line1) + "</div>" +
    (line2 ? '<div style="' + FONT + ';font-size:15px;color:' + MUTED + ';margin-top:6px;line-height:1.45">' + esc(line2) + "</div>" : "") +
    button(portalUrl, label, accent, true) + (extra || "") + "</td></tr>";
}
const safariLine = '<div style="' + FONT + ';font-size:13px;color:' + MUTED + ';line-height:1.45;margin:4px 0 0">Tip: save it to your home screen so it opens like an app. <b style="color:' + INK + '">On an iPhone, open it in Safari</b>, tap Share, then Add to Home Screen.</div>';

// ── Portal tips: one a day, so each morning has something new ────────────────
// pic: a tiny HTML drawing of that part of the portal (blue, no images).
function picBox(inner) {
  return '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:' + SOFT + ';border-radius:12px"><tr><td style="padding:12px">' + inner + "</td></tr></table>";
}
const pill = (t, accent, solid) => '<span style="display:inline-block;margin:3px 4px 3px 0;padding:6px 11px;border-radius:9px;' + FONT + ';font-size:12px;font-weight:800;' +
  (solid ? "background:" + accent + ";color:#fff" : "background:#fff;color:" + NAVY + ";border:1px solid " + LINE) + '">' + esc(t) + "</span>";
const TIPS = [
  { title: "Pick a date in two taps", text: "When a job is ready for its next step, Needs your input has a date box. Pick the day and Send date. We confirm it right there.",
    pic: (a) => picBox('<div style="' + FONT + ';font-size:13px;font-weight:800;color:' + INK + '">Ready to plan your finish start</div>' + pill("Any time that day", a, true) + pill("Morning", a) + pill("Afternoon", a)) },
  { title: "Message the crew on any job", text: "Open a job and tap Message the crew. It goes straight to our office and the crew lead on that job, and our reply shows under what you sent.",
    pic: (a) => picBox(pill("Message the crew", a, true) + pill("+ Add an item", a)) },
  { title: "Send us plans and photos, any size", text: "Big plan sets too. Tap Send us files on a job and they land with our crew and in the job's folder.",
    pic: (a) => picBox(pill("Send us files", a, true) + '<div style="' + FONT + ';font-size:12px;color:' + MUTED + ';margin-top:4px">E-sheets.pdf · 84 MB</div>') },
  { title: "Report an inspection", text: "Got the inspector's result? Tap Inspection on the job: the date, passed, or the failed items with the report. It lands on our side right away.",
    pic: (a) => picBox(pill("Rough (4-way)", a, true) + pill("Final", a) + pill("Passed", a) + pill("Failed items", a)) },
  { title: "See our punch list as it shrinks", text: "Every open item, what we're waiting on, and what's done, room by room.",
    pic: (a) => picBox(bar("PUNCH", "80", a) + '<div style="' + FONT + ';font-size:12px;color:' + MUTED + ';margin-top:4px">3 open · 12 done</div>') },
  { title: "Your live electrical plan", text: "Each job's Links row opens the live plan, the plans folder and the 3D walkthrough when we have them.",
    pic: (a) => picBox(pill("Live plan", a, true) + pill("Plans folder", a) + pill("3D walkthrough", a)) },
  { title: "Approve change orders in one place", text: "Change orders waiting on your OK are counted on the job, next to the ones already done.",
    pic: (a) => picBox(pill("2 waiting on your OK", a, true) + pill("9 done", a)) },
  // 2026-12-09 (Koy, "Yes, do both"): tips for the v771 shared jobs features (functions only, no SW change).
  { title: "Every plan and file in one place", text: "Open a job, then Plans and files: our live plan, our plans with the date each was added, and every file sent on the job. Tap one and it opens right in the portal.",
    pic: (a) => picBox('<div style="' + FONT + ';font-size:13px;font-weight:800;color:' + INK + '">Lighting plan Rev 2.pdf</div><div style="' + FONT + ';font-size:12px;color:' + MUTED + ';margin-top:2px">Added Dec 9, 2026</div>' + pill("Open", a, true) + pill("Download", a)) },
  { title: "Send it once, your designer sees it too", text: "When your designer is on the same job, the files you send show on their portal and theirs show on yours, labeled by who sent them.",
    pic: (a) => picBox(pill("Builder", a, true) + pill("Designer", a) + pill("Homestead", a)) },
  { title: "Add your team", text: "At the bottom of the portal, tap + Add a person. Your super or PM gets our emails and alerts right away. You can take off anyone you added.",
    pic: (a) => picBox(pill("+ Add a person", a, true)) },
];
function tipFor(dayIndex) { const n = TIPS.length; return TIPS[((Number(dayIndex) || 0) % n + n) % n]; }
function tipBlock(tip, accent, portalUrl) {
  return section("Portal tip of the day",
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid ' + LINE + ';border-radius:14px"><tr><td style="padding:16px">' +
    tip.pic(accent) +
    '<div style="' + FONT + ';font-size:17px;font-weight:800;color:' + INK + ';margin-top:12px">' + esc(tip.title) + "</div>" +
    '<div style="' + FONT + ';font-size:14.5px;line-height:1.5;color:' + MUTED + ';margin-top:4px">' + esc(tip.text) + "</div>" +
    '<a href="' + esc(portalUrl) + '" style="display:inline-block;margin-top:10px;' + FONT + ';font-size:14.5px;font-weight:800;color:' + accent + ';text-decoration:none">Try it on your portal &rsaquo;</a>' +
    "</td></tr></table>");
}

// ── The three emails ──────────────────────────────────────────────────────────
// brand: { label, accentColor, logoUrl, hsLogoUrl }. Each returns { subject, preheader, html }.
function brandOf(b) { const x = b || {}; return { label: String(x.label || "Your company").slice(0, 60), accent: accentOf(x.accentColor), logoUrl: x.logoUrl || "", hsLogoUrl: x.hsLogoUrl || "", kicker: x.kicker ? String(x.kicker).slice(0, 60) : "", withName: !!x.withName }; }

// The weekday morning email. dg = gcNotify.digestSections(jobs, {link, since}).
function dailyEmail(brand, jobs, dg, portalUrl, dayIndex) {
  const b = brandOf(brand), a = b.accent;
  const active = (Array.isArray(jobs) ? jobs : []).filter((j) => j && !N.isComplete(j));
  const big = dg.waitingCount ? String(dg.waitingCount) : "All set";
  const line1 = dg.waitingCount ? (dg.waitingCount === 1 ? "thing needs you today" : "things need you today") : "Nothing needs you today";
  const line2 = active.length + " job" + (active.length === 1 ? "" : "s") + " moving with Homestead Electric" + (dg.newCount ? " · " + dg.newCount + " new since your last email" : "");
  const items = (dg.lists || {});
  const news = (items.news || []).map((h) => rowLine(h, a)).join("");
  const needs = (items.waiting || []).map((h) => rowLine(h, a)).join("");
  const others = (items.others || []).map((h) => rowLine(h, a)).join("");
  const needCount = (items.needByJob || {});
  const cards = active.slice(0, 12).map((j) => jobCard(j, portalUrl, a, needCount[String(j.id)] || 0)).join("");
  const rows =
    hero(big, line1, line2, portalUrl, "Open your portal  ›", a, safariLine) +
    section("New since your last email", news) +
    section("Needs you", needs) +
    section("Your jobs", cards) +
    section("Waiting on others", others) +
    tipBlock(tipFor(dayIndex), a, portalUrl) +
    '<tr><td style="padding:0 24px 8px" align="center">' + button(portalUrl, "See all your jobs  ›", a, true) + "</td></tr>" +
    footer(portalUrl, a);
  return { subject: N.digestSubject(b.label, dg), preheader: line2, html: shell(b, (dg.waitingCount ? big + " " + line1 + ". " : "") + line2, rows) };
}

// The one-time welcome email, with the 3-step how-to and a link that opens the
// portal. v791: the button opens the newest full training (trainingUrlFor).
// v791 (Koy 2026-12-11: "Yes. New training."): the welcome emails' button opens
// the newest full training on the Homestead site, not the portal's short guide.
// Keep in step with GC_TRAINING_PATH in src/App.js.
const TRAINING_PATH = { builder: "/trainings/builder-portal.html", designer: "/trainings/designer-tutorial.html" };
function trainingUrlFor(portalUrl, side) {
  const m = /^(https:\/\/[^/]+)/i.exec(String(portalUrl || ""));
  const origin = m ? m[1] : "https://homestead-electric.vercel.app";
  return origin + TRAINING_PATH[side === "designer" ? "designer" : "builder"];
}
function welcomeEmail(brand, jobCount, portalUrl) {
  const b = brandOf(brand), a = b.accent;
  const n = Number(jobCount) || 0;
  const step = (num, title, text, pic) => '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 14px"><tr>' +
    '<td width="44" valign="top"><div style="width:34px;height:34px;border-radius:17px;background:' + a + ';color:#fff;' + FONT + ';font-size:16px;font-weight:900;text-align:center;line-height:34px">' + num + "</div></td>" +
    '<td valign="top"><div style="' + FONT + ';font-size:17px;font-weight:800;color:' + INK + '">' + esc(title) + "</div>" +
    '<div style="' + FONT + ';font-size:14.5px;line-height:1.5;color:' + MUTED + ';margin:3px 0 8px">' + text + "</div>" + (pic || "") + "</td></tr></table>";
  const tiles = picBox('<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>' +
    [["5", "Jobs with us"], ["2", "Need your input"], ["3", "We're waiting on"]].map(([v, l]) =>
      '<td width="33%" style="padding:3px"><div style="background:#fff;border:1px solid ' + LINE + ';border-radius:10px;padding:10px"><div style="' + FONT + ';font-size:22px;font-weight:900;color:' + INK + '">' + v + '</div><div style="' + FONT + ';font-size:10.5px;font-weight:800;letter-spacing:.06em;text-transform:uppercase;color:' + MUTED + '">' + l + "</div></div></td>").join("") +
    "</tr></table>");
  const homePic = picBox('<div style="' + FONT + ';font-size:13px;color:' + INK + '"><b>Safari</b> &rsaquo; Share <span style="display:inline-block;border:1px solid ' + NAVY + ';border-radius:4px;padding:0 4px;font-size:11px">&uarr;</span> &rsaquo; <b>Add to Home Screen</b></div>');
  const jobPic = picBox('<div style="' + FONT + ';font-size:14px;font-weight:800;color:' + INK + '">Rose Residence</div>' + bar("ROUGH", "100", a) + bar("FINISH", "20", a) + '<div style="margin-top:4px">' + pill("Needs you · 2", a, true) + pill("Punch · 3 open", a) + "</div>");
  const howUrl = trainingUrlFor(portalUrl, "builder");
  const rows =
    hero("Welcome", "Your jobs, all in one place", "We built " + b.label + " its own portal so you can see where every Homestead Electric job stands, any time" + (n ? ". " + n + " active job" + (n === 1 ? " is" : "s are") + " on it now." : "."), portalUrl, "Open your portal  ›", a) +
    section("How it works, in 3 steps",
      step(1, "Open your portal", "No password. The link is yours, so keep this email. The front page shows what needs you first.", tiles) +
      step(2, "Save it to your home screen", "It opens like an app. <b style=\"color:" + INK + "\">On an iPhone it has to be Safari:</b> tap Share, then Add to Home Screen. On Android, tap Install or the &#8942; menu.", homePic) +
      step(3, "Tap a job", "Progress, dates, inspections, our punch list, change orders and the live plan. Message the crew, send us files or pick a date right there.", jobPic)) +
    '<tr><td style="padding:0 24px 10px" align="center">' + button(howUrl, "See how it works  ›", NAVY, true) + "</td></tr>" +
    section("You'll hear from us", rowLine("<b>Every weekday morning:</b> what's new and what needs you, with the link right on top.", a) +
      rowLine("<b>Right away:</b> new dates, inspection results and finished phases.", a)) +
    footer(portalUrl, a);
  const subject = b.label + " × Homestead Electric — your job portal";
  return { subject, preheader: "Every job we're wiring for you, live, in one place.", html: shell(b, "Every job we're wiring for you, live, in one place.", rows) };
}

// ── v757: the design team's emails (CopperHAUS etc.) ─────────────────────────
// Same look as the builder's. Simple status words only: no bars, no %s, no
// inspections. What needs them: our questions and the plans we asked for.
function designJobCard(j, portalUrl, accent, needs) {
  const R = j.rough || {}, F = j.finish || {};
  const chips = [];
  if (needs) chips.push(chip(needs + " need" + (needs === 1 ? "s" : "") + " you", accent, true));
  if (R.status) chips.push(chip("Rough wiring: " + N.plainWord(R.status), accent));
  if (!j.quickJob && F.status) chips.push(chip("Finish: " + N.plainWord(F.status), accent));
  const url = portalUrl + (portalUrl.indexOf("?") === -1 ? "?" : "&") + "job=" + encodeURIComponent(String(j.id || ""));
  return '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid ' + LINE + ';border-radius:14px;margin:0 0 10px"><tr><td style="padding:14px 16px">' +
    '<a href="' + esc(url) + '" style="' + FONT + ';font-size:16px;font-weight:800;color:' + INK + ';text-decoration:none">' + esc(j.name || "Project") + ' <span style="color:' + accent + '">&rsaquo;</span></a>' +
    (j.address ? '<div style="' + FONT + ';font-size:13px;color:' + MUTED + ';margin-top:2px">' + esc(String(j.address).slice(0, 90)) + "</div>" : "") +
    (chips.length ? '<div style="margin-top:4px">' + chips.join("") + "</div>" : "") +
    "</td></tr></table>";
}
const DESIGN_TIPS = [
  { title: "Answer a question in one tap", text: "Questions from our crew show at the top of your portal. Type your answer and send it. It lands with the crew on that job right away.",
    pic: (a) => picBox('<div style="' + FONT + ';font-size:13px;font-weight:800;color:' + INK + '">Pendant height over the island?</div>' + pill("Answer", a, true)) },
  { title: "Send updated plans, any size", text: "New lighting or elevations? Tap Send us plans on the project. Big sets too. They go straight into the job's folder.",
    pic: (a) => picBox(pill("Send us plans", a, true) + '<div style="' + FONT + ';font-size:12px;color:' + MUTED + ';margin-top:4px">Lighting-plan-rev3.pdf · 42 MB</div>') },
  { title: "When we ask for plans", text: "If we need something from you, it shows under Needs you with an upload box right there.",
    pic: (a) => picBox('<div style="' + FONT + ';font-size:13px;font-weight:800;color:' + INK + '">We asked for: kitchen elevations</div>' + pill("Upload", a, true)) },
  { title: "The live electrical plan", text: "Each project's live plan shows our layout as it changes, labeled for your team.",
    pic: (a) => picBox(pill("Live plan", a, true) + pill("Plans folder", a)) },
  // 2026-12-09: tips for the v771 shared jobs features.
  { title: "Every plan and file in one place", text: "Open a project, then Plans and files: our live plan, our plans with the date each was added, and every file sent on it. Tap one and it opens right in the portal.",
    pic: (a) => picBox('<div style="' + FONT + ';font-size:13px;font-weight:800;color:' + INK + '">Lighting plan Rev 2.pdf</div><div style="' + FONT + ';font-size:12px;color:' + MUTED + ';margin-top:2px">Added Dec 9, 2026</div>' + pill("Open", a, true) + pill("Download", a)) },
  { title: "Send it once, the builder sees it too", text: "When a builder is on the same project, the plans you send show on their portal and theirs show on yours, labeled by who sent them.",
    pic: (a) => picBox(pill("Designer", a, true) + pill("Builder", a) + pill("Homestead", a)) },
  { title: "Add your team", text: "At the bottom of your portal, tap + Add a person. They get our emails right away. You can take off anyone you added.",
    pic: (a) => picBox(pill("+ Add a person", a, true)) },
];
function designTipFor(dayIndex) { const n = DESIGN_TIPS.length; return DESIGN_TIPS[((Number(dayIndex) || 0) % n + n) % n]; }
function designDailyEmail(brand, jobs, dg, portalUrl, dayIndex) {
  const b = brandOf({ kicker: "Your projects with Homestead Electric", withName: true, ...brand }), a = b.accent;
  const active = (Array.isArray(jobs) ? jobs : []).filter((j) => j && !N.isComplete(j));
  const big = dg.waitingCount ? String(dg.waitingCount) : "All set";
  const line1 = dg.waitingCount ? (dg.waitingCount === 1 ? "thing needs you today" : "things need you today") : "Nothing needs you today";
  const line2 = active.length + " project" + (active.length === 1 ? "" : "s") + " with Homestead Electric" + (dg.newCount ? " · " + dg.newCount + " new since your last email" : "");
  const items = (dg.lists || {});
  const news = (items.news || []).map((h) => rowLine(h, a)).join("");
  const needs = (items.waiting || []).map((h) => rowLine(h, a)).join("");
  const needCount = (items.needByJob || {});
  const cards = active.slice(0, 12).map((j) => designJobCard(j, portalUrl, a, needCount[String(j.id)] || 0)).join("");
  const rows =
    hero(big, line1, line2, portalUrl, "Open your portal  ›", a, safariLine) +
    section("New since your last email", news) +
    section("Needs you", needs) +
    section("Your projects", cards) +
    tipBlock(designTipFor(dayIndex), a, portalUrl) +
    footer(portalUrl, a, true);
  return { subject: N.designSubject(b.label, dg), preheader: line2, html: shell(b, (dg.waitingCount ? big + " " + line1 + ". " : "") + line2, rows) };
}
function designWelcomeEmail(brand, jobCount, portalUrl) {
  const b = brandOf({ kicker: "Your projects with Homestead Electric", withName: true, ...brand }), a = b.accent;
  const n = Number(jobCount) || 0;
  const step = (num, title, text, pic) => '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 14px"><tr>' +
    '<td width="44" valign="top"><div style="width:34px;height:34px;border-radius:17px;background:' + a + ';color:#fff;' + FONT + ';font-size:16px;font-weight:900;text-align:center;line-height:34px">' + num + "</div></td>" +
    '<td valign="top"><div style="' + FONT + ';font-size:17px;font-weight:800;color:' + INK + '">' + esc(title) + "</div>" +
    '<div style="' + FONT + ';font-size:14.5px;line-height:1.5;color:' + MUTED + ';margin:3px 0 8px">' + text + "</div>" + (pic || "") + "</td></tr></table>";
  const namePic = picBox('<div style="' + FONT + ';font-size:13px;color:' + INK + '"><b>Your name</b> · <b>Your email</b></div><div style="' + FONT + ';font-size:12px;color:' + MUTED + ';margin-top:3px">Once per phone, so our crew knows who answered.</div>');
  const homePic = picBox('<div style="' + FONT + ';font-size:13px;color:' + INK + '"><b>Safari</b> &rsaquo; Share <span style="display:inline-block;border:1px solid ' + NAVY + ';border-radius:4px;padding:0 4px;font-size:11px">&uarr;</span> &rsaquo; <b>Add to Home Screen</b></div>');
  const qPic = picBox('<div style="' + FONT + ';font-size:13px;font-weight:800;color:' + INK + '">Pendant height over the island?</div>' + pill("Answer", a, true) + pill("Send us plans", a));
  const howUrl = trainingUrlFor(portalUrl, "designer");
  const rows =
    hero("Welcome", "Your projects, all in one place", "We built " + b.label + " its own portal: our crew's questions for you, the plans we need, and where each project stands" + (n ? ". " + n + " active project" + (n === 1 ? " is" : "s are") + " on it now." : "."), portalUrl, "Open your portal  ›", a) +
    section("How it works, in 3 steps",
      step(1, "Open it and say who you are", "No password. Type your name and email once on each phone, so our crew knows who they're talking to.", namePic) +
      step(2, "Save it to your home screen", "It opens like an app. <b style=\"color:" + INK + "\">On an iPhone it has to be Safari:</b> tap Share, then Add to Home Screen.", homePic) +
      step(3, "Answer questions, send plans", "Questions from our crew are at the top. Answer them right there, and send us updated plans any time, big sets too.", qPic)) +
    '<tr><td style="padding:0 24px 10px" align="center">' + button(howUrl, "See how it works  ›", NAVY, true) + "</td></tr>" +
    section("You'll hear from us", rowLine("<b>Every weekday morning:</b> what's new and what needs you, with the link right on top.", a)) +
    footer(portalUrl, a, true);
  const subject = b.label + " × Homestead Electric — your design portal";
  return { subject, preheader: "Our crew's questions and your projects, in one place.", html: shell(b, "Our crew's questions and your projects, in one place.", rows) };
}

// An instant alert (gcNotify.instantContent's subject + words) in the same look.
function alertEmail(brand, subject, headline, detail, portalUrl) {
  const b = brandOf(brand), a = b.accent;
  const rows = hero("Update", headline, detail, portalUrl, "See the job  ›", a) + footer(portalUrl, a);
  return { subject, preheader: headline, html: shell(b, headline + (detail ? ". " + detail : ""), rows) };
}

// The plain headline + detail for an instant alert (same payload as
// gcNotify.instantContent, which still makes the subject).
function alertWords(type, p) {
  const x = p || {};
  const job = String(x.jobName || "your job").slice(0, 80);
  switch (type) {
    case "schedule": return { headline: (x.what || "A date") + " is now " + (x.date || "set"), detail: job };
    case "inspection": {
      const passed = String(x.result || "").toLowerCase().startsWith("pass");
      return { headline: (x.phase || "Inspection") + " inspection " + (passed ? "passed ✓" : "needs corrections"), detail: job + (!passed && x.fix ? ". " + String(x.fix).slice(0, 120) : "") };
    }
    case "milestone": return { headline: String(x.label || "Milestone reached"), detail: job };
    case "returntrip": return { headline: "Return trip set" + (x.date ? " for " + x.date : ""), detail: job + (x.scope ? ": " + String(x.scope).slice(0, 120) : "") };
    case "matterport": return { headline: "Your 3D walkthrough is ready", detail: job };
    case "added": return { headline: "New job on your portal", detail: job };
    default: return { headline: "There's an update", detail: job };
  }
}
// The builder's logo for the email header. v799: our own cleaned-up copies win
// (Robison's stored logo is its site's favicon, which showed as a garbled
// square), then the link's own (https, or a path on our site). Same order as
// cardLogoFor in gcPortal.js.
const BUNDLED_LOGOS = { robison: "/gc-logo-robison.png", "robison build co": "/gc-logo-robison.png",
  "design:copperhaus": "/gc-logo-copperhaus-white.png", "design:copperhaus design": "/gc-logo-copperhaus-white.png", "design:copper haus": "/gc-logo-copperhaus-white.png",
  // v801 (Koy 2026-12-14: "Are you fixing the other logos still?"): our own see-through white copies, so every logo reads on the navy header
  "aspen lane homes": "/gc-logo-aspen-lane.png", "design:aspen lane homes design": "/gc-logo-aspen-lane.png",
  "design:iconic home studio": "/gc-logo-iconic.png", "design:styled life design co": "/gc-logo-styled-life.png",
  "design:bri duncan designs": "/gc-logo-bri-duncan.png", "jorgenson builders": "/gc-logo-jorgenson.png",
  "design:jorgenson builders design": "/gc-logo-jorgenson.png", "ebuilders": "/gc-logo-ebuilders.png",
  "design:wentworth interiors": "/gc-logo-wentworth.png",
  // v810 (Koy 2026-12-15: "fix Rakks logo on the live link text preview"): their stored logo ran off a white box, so it drew as a white square
  // v815 (Koy 2026-12-18: "fix mark wintzer companys logo on the text preview"): their logo is a black circle, which drew as a blank white disc
  "mark wintzer company": "/gc-logo-wintzer.png", "mark wintzer": "/gc-logo-wintzer.png",
  "rakk construction": "/gc-logo-rakk.png", "rakk": "/gc-logo-rakk.png" };   // v757
function logoFor(link, origin) {
  const o = String(origin || "").replace(/\/+$/, "");
  const u = BUNDLED_LOGOS[String((link && link.gcKey) || "").trim().toLowerCase()] || String((link && link.logoUrl) || "").trim() || "";
  if (/^https:\/\//.test(u)) return u;
  if (/^\/[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(u) && /^https:\/\//.test(o)) return o + u;
  return "";
}
function brandFor(link, origin) {
  const o = String(origin || "").replace(/\/+$/, "");
  const design = !!(link && link.audience === "designer");   // v757
  return { label: (link && link.label) || "", accentColor: link && link.accentColor, logoUrl: logoFor(link, o), hsLogoUrl: /^https:\/\//.test(o) ? o + "/hs-logo-white.png" : "",
    kicker: design ? "Your projects with Homestead Electric" : "", withName: design };
}

module.exports = { accentOf, initialsOf, dailyEmail, welcomeEmail, alertEmail, alertWords, logoFor, brandFor, tipFor, TIPS,
  designDailyEmail, designWelcomeEmail, designTipFor, DESIGN_TIPS };   // v757
