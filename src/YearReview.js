// YearReview.js — Year in Review (My Day) and Crew stats (dashboard), SW v719, Koy 2026-12-03.
//
// Koy, after the claude.ai mock-up on real data: "Add any and all that you can think of. I want it
// to be as jam-packed with information as possible"; "lets give them a way to get back into it
// after they close it if they wanna see again"; "i also would love a view of all of the stats and
// everyone ranking in the dashboard, that i can always trakc and view"; "for the dashboard view i
// want literally every trackable statistic shown, including for me".
//
// Data: the server-only doc yearReview/<year>, rebuilt every night (functions/yearReview.js).
// A person gets his own year + the team page through myYearReview (his own live PIN); the
// dashboard gets everyone through yearReviewAll (admin PIN, admin access only). Hours and counts
// only; no dollar figure exists in this data. The callables are passed in by App.js.
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

// The crew gets it once Koy turns it on from Crew stats (the server says live); it pops up once per
// phone, then lives on My Day. The office can open it any time, before and after.
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const M1 = ["J", "F", "M", "A", "M", "J", "J", "A", "S", "O", "N", "D"];
const WD = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const fmt = (n) => Number(n || 0).toLocaleString("en-US");
const tidy = (s) => String(s || "").replace(/\s+-\s+/g, ", ");
const job = (n, name) => [n, tidy(name)].filter(Boolean).join(" ");
const first = (name) => String(name || "").split(" ")[0];
const fd = (s) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || "")); return m ? new Date(+m[1], +m[2] - 1, +m[3]).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" }) : ""; };
const denverDay = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Denver", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const ord = (r) => (r === 1 ? "1st" : r === 2 ? "2nd" : r === 3 ? "3rd" : `${r}th`);
const store = { get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }, set(k, v) { try { localStorage.setItem(k, v); } catch (e) {} } };

const CSS = `
.yir{position:fixed;inset:0;z-index:4000;background:#081a36;color:#f3f7ff;display:flex;flex-direction:column;font-family:inherit;
  padding:calc(env(safe-area-inset-top,0px) + 10px) max(14px,env(safe-area-inset-right,0px)) calc(env(safe-area-inset-bottom,0px) + 12px) max(14px,env(safe-area-inset-left,0px))}
.yir-top{display:flex;align-items:center;gap:10px;max-width:460px;width:100%;margin:0 auto 10px}
.yir-top b{flex:1;font-size:15px}
.yir-x{min-width:44px;min-height:44px;border:1px solid rgba(255,255,255,.25);background:none;color:#f3f7ff;border-radius:12px;font:700 14px inherit;cursor:pointer;padding:0 12px}
.yir-seg{display:flex;border:1px solid rgba(255,255,255,.2);border-radius:999px;padding:3px;gap:3px}
.yir-seg button{border:0;background:none;color:#a9bfdf;font:700 13px inherit;padding:7px 12px;border-radius:999px;cursor:pointer;min-height:36px}
.yir-seg button[aria-pressed="true"]{background:#2f7fe6;color:#fff}
.yir-deck{flex:1;min-height:0;display:flex;overflow-x:auto;scroll-snap-type:x mandatory;gap:12px;scrollbar-width:none;max-width:460px;width:100%;margin:0 auto}
.yir-deck::-webkit-scrollbar{display:none}
.yir-c{flex:0 0 100%;min-width:0;scroll-snap-align:center;border-radius:22px;padding:22px 20px;box-sizing:border-box;display:flex;flex-direction:column;overflow:hidden;
  background:radial-gradient(120% 70% at 85% 0%,#2a6fd1 0%,transparent 60%),linear-gradient(160deg,#123a70,#0d2a52)}
.yir-c.alt{background:radial-gradient(110% 60% at 10% 100%,#1f8fff 0%,transparent 55%),linear-gradient(200deg,#0b2347,#163f7a)}
.yir-c.scroll{overflow-y:auto}
.yir-in{display:flex;flex-direction:column;gap:12px;transform-origin:0 0;flex:0 0 auto}
.yir-rows.two{display:grid;grid-template-columns:1fr 1fr;column-gap:16px;row-gap:6px}
.yir-rows.two .yir-row span{font-size:12px}.yir-rows.two .yir-row b{font-size:14px}
.yir-grid.three{grid-template-columns:1fr 1fr 1fr;gap:6px}.yir-grid.three div{padding:7px 8px}
.yir-k{font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#8cc4ff;font-weight:700}
.yir-c h2{font-size:26px;line-height:1.1;margin:0;text-wrap:balance}
.yir-jn{font-size:15px;color:#8cc4ff;font-weight:700}
.yir-big{font-size:60px;line-height:.92;font-weight:800;font-variant-numeric:tabular-nums;letter-spacing:-.02em}
.yir-sub{color:#a9bfdf;font-size:14px;line-height:1.45}
.yir-rows{display:flex;flex-direction:column;gap:8px;margin-top:auto}
.yir-row{display:flex;justify-content:space-between;align-items:baseline;gap:12px;border-top:1px solid rgba(255,255,255,.14);padding-top:7px}
.yir-row span{color:#a9bfdf;font-size:13px;min-width:0}
.yir-row b{font-size:16px;font-variant-numeric:tabular-nums;text-align:right}
.yir-nt{font-size:11px;color:#a9bfdf;border:1px dashed rgba(255,255,255,.3);border-radius:999px;padding:3px 9px;white-space:nowrap}
.yir-bars{display:flex;align-items:flex-end;gap:5px;height:120px;margin-top:auto}
.yir-bars div{flex:1;background:rgba(140,196,255,.35);border-radius:4px 4px 0 0;min-height:2px}
.yir-bars div.hi{background:#8cc4ff}
.yir-mo{display:flex;gap:5px;font-size:10px;color:#a9bfdf}.yir-mo span{flex:1;text-align:center}
.yir-hb{display:flex;flex-direction:column;gap:8px;margin-top:auto}
.yir-hb .l{display:flex;justify-content:space-between;gap:10px;font-size:13px;color:#a9bfdf}.yir-hb .l b{color:#f3f7ff;font-variant-numeric:tabular-nums}
.yir-hb .t{height:8px;border-radius:4px;background:rgba(255,255,255,.1);overflow:hidden}.yir-hb .t i{display:block;height:100%;background:#8cc4ff;border-radius:4px}
.yir-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:auto}
.yir-grid div{background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.12);border-radius:12px;padding:10px;font-size:12px;line-height:1.4}
.yir-grid div b{display:block;font-size:13px}.yir-grid div small{color:#a9bfdf;font-size:11.5px}
.yir-share{margin-top:auto;background:#f3f7ff;color:#0d2a52;border-radius:18px;padding:16px;display:flex;flex-direction:column;gap:8px}
.yir-share .g{display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;font-size:12px}.yir-share .g b{display:block;font-size:19px;font-variant-numeric:tabular-nums}
.yir-nav{display:flex;justify-content:space-between;align-items:center;gap:10px;max-width:460px;width:100%;margin:10px auto 0}
.yir-nav button{min-height:44px;border:1px solid rgba(255,255,255,.25);background:none;color:#f3f7ff;font:700 14px inherit;padding:0 16px;border-radius:12px;cursor:pointer}
.yir-nav span{font-size:13px;color:#a9bfdf}
.yir button:focus-visible,.yir-deck:focus-visible{outline:2px solid #8cc4ff;outline-offset:2px}
@media (prefers-reduced-motion:reduce){.yir-deck{scroll-behavior:auto}}
`;

const Row = ({ l, v }) => <div className="yir-row"><span>{l}</span>{v == null ? <span className="yir-nt">Not tracked yet</span> : <b>{v}</b>}</div>;
const Bars = ({ arr, hi }) => { const m = Math.max(1, ...arr); return <><div className="yir-bars" role="img" aria-label="By month">{arr.map((v, i) => <div key={i} className={i === hi ? "hi" : ""} style={{ height: `${Math.round(v / m * 100)}%` }}/>)}</div><div className="yir-mo">{M1.map((x, i) => <span key={i}>{x}</span>)}</div></>; };
const HBars = ({ items }) => { const m = Math.max(1, ...items.map(x => x[1])); return <div className="yir-hb">{items.map(([l, v, s], i) => <div key={i}><div className="l"><span>{l}</span><b>{s}</b></div><div className="t"><i style={{ width: `${Math.max(2, Math.round(v / m * 100))}%` }}/></div></div>)}</div>; };

const BADGES = [["jobHours", "Workhorse", "hours on jobs"], ["punch", "Punch Closer", "punch items checked off"], ["trips", "Trip Runner", "return trips finished"], ["jobs", "Job Hopper", "jobs worked"],
  ["cityCount", "Road Warrior", "towns worked in"], ["weekStreak", "Iron Streak", "weeks in a row"], ["friSat", "Friday Regular", "Fridays and Saturdays worked"], ["mateCount", "Crew Mixer", "different crewmates"], ["punchAdded", "Eagle Eye", "punch items added"],
  ["acts", "Paper Trail", "things logged in Command Center"], ["updates", "Reporter", "daily updates posted"], ["punchAssignedDone", "Go-To", "assigned punch items closed"],
  ["qAnswered", "Answer Desk", "questions answered"], ["homeRuns", "Home Run Hitter", "home runs pulled"], ["loadsPulled", "Wire Puller", "switch legs and loads pulled"],
  ["matPickedUp", "Parts Runner", "material pickups"], ["notes", "Note Taker", "job notes written"], ["tasksDone", "Closer", "tasks finished"]];
// Every other thing Command Center saves with a name and a date (the server counts them in functions/yearReview.js ACT_KEYS).
const ACT_LABELS = [["updates", "Daily updates posted"], ["statusUpdates", "Job status updates"], ["notes", "Job notes written"], ["notesPromoted", "Note lines turned into COs, trips or material"],
  ["qAsked", "Questions asked"], ["qAnswered", "Questions answered"], ["qReplies", "Question replies"],
  ["punchAssigned", "Punch items assigned to you"], ["punchAssignedDone", "Assigned punch you closed"], ["punchVoided", "Punch items voided"],
  ["tripsRequested", "Return trips requested"], ["coSubmitted", "Change orders sent to the office"], ["coQuotes", "Quote numbers added to COs"], ["coPunchDone", "CO work marked done"],
  ["inspLogged", "Inspection results logged"], ["matCards", "Material cards made"], ["matOrdered", "Material ordered"], ["poSent", "POs sent"], ["matPickedUp", "Material pickups"], ["matDelivered", "Material dropped at the shop"],
  ["tempPeds", "Temp pedestals picked up"], ["homeRuns", "Home runs pulled"], ["loadsPulled", "Switch legs and loads pulled"], ["tapeOrdered", "Tape light drivers ordered"], ["tapeInstalled", "Tape light drivers installed"],
  ["lutron", "Lutron changes logged"], ["tasksMade", "Tasks made"], ["tasksGiven", "Tasks handed to someone"], ["tasksDone", "Tasks finished"],
  ["meetingAdds", "Meeting items added"], ["meetingDone", "Meeting items closed"], ["walks", "Redline walks"], ["ideas", "Ideas sent in"], ["announcements", "Announcements sent"]];
const sv = (p, k) => Number((p && (k in p ? p[k] : p.act && p.act[k])) || 0);
function badgesOf(me, ranks) {
  const out = [];
  for (const [k, name, what] of BADGES) { const r = ranks && ranks[k]; if (sv(me, k) > 0 && r && r <= 3) out.push({ r, name: r > 1 ? `${name} · #${r}` : name, text: `${r === 1 ? "Most" : ord(r) + " most"} ${what} on the team: ${fmt(sv(me, k))}` }); }
  if (me.office >= 100) out.push({ r: 4, name: "Both Sides", text: `${fmt(me.jobHours)} hours on jobs and ${fmt(me.office)} in the office` });
  if (me.ran && me.ran.roughPass + me.ran.finalPass > 0) out.push({ r: 4, name: "Passed It", text: `${me.ran.roughPass + me.ran.finalPass} inspections passed on jobs you ran` });
  if (me.tenPlusDays >= 50) out.push({ r: 5, name: "Long Hauler", text: `${me.tenPlusDays} days of 10 hours or more` });
  out.sort((a, b) => a.r - b.r);
  if (!out.length) out.push({ r: 9, name: "On the Board", text: `${fmt(me.hours)} hours logged this year` });
  return out.slice(0, 6);
}

function personCards(d) {
  const p = d.me, r = d.ranks || {}, n = d.count || 0, cards = [];
  const busy = p.month.indexOf(Math.max(...p.month));
  const stops = p.lastDate && p.lastDate < denverDay().slice(0, 4) + "-11-15" && d.year === denverDay().slice(0, 4);
  cards.push(<><div className="yir-k">Your {d.year}</div><h2>{first(p.name)}, here's your year.</h2><div className="yir-big">{fmt(p.hours)}</div>
    <div className="yir-sub">hours logged over {p.days} days on {p.jobs} jobs.{stops ? ` Simpro has no time from you after ${fd(p.lastDate)}.` : ""}</div>
    <div className="yir-rows"><Row l="On jobs" v={fmt(p.jobHours)}/>{p.office >= 20 ? <Row l="In the office" v={fmt(p.office)}/> : null}{p.quote ? <Row l="On quotes" v={fmt(p.quote)}/> : null}
      <Row l="Days on the clock" v={p.days}/>{p.daysOff ? <Row l="Days off (PTO · sick / personal)" v={`${p.daysOff.total} (${p.daysOff.pto} · ${p.daysOff.sick})`}/> : null}<Row l="Jobs worked" v={p.jobs}/><Row l="Average day" v={`${p.avgDay} h`}/><Row l="Team rank, hours on jobs" v={`#${r.jobHours} of ${n}`}/></div></>);
  cards.push(<><div className="yir-k">Your year by month</div><h2>{MON[busy]} was your big one</h2><div className="yir-sub">{fmt(p.month[busy])} hours in {MON[busy]}. You logged time in {p.month.filter(x => x > 0).length} of 12 months.</div><Bars arr={p.month} hi={busy}/>
    <div className="yir-rows"><Row l="Weeks with time logged" v={p.weeksWorked}/><Row l="Longest run of weeks in a row" v={p.weekStreak}/></div></>);
  const t = p.top || [];
  if (t[0]) cards.push(<><div className="yir-k">Your top job</div><div className="yir-jn">{t[0].n}</div><h2>{tidy(t[0].name) || "Job " + t[0].n}</h2><div className="yir-big">{fmt(t[0].h)}</div>
    <div className="yir-sub">hours there over {t[0].d} days{t[0].h >= 80 ? `. That's about ${Math.round(t[0].h / 40)} weeks of 4-10s.` : "."}</div>
    <div className="yir-rows">{t.slice(1, 5).map((x, i) => <Row key={i} l={["Runner-up", "Third", "Fourth", "Fifth"][i]} v={`${job(x.n, x.name)} · ${fmt(x.h)} h`}/>)}
      {p.firstJob ? <Row l={`First job of ${d.year}`} v={`${job(p.firstJob.n, p.firstJob.name)} · ${fd(p.firstJob.date)}`}/> : null}</div></>);
  cards.push(<><div className="yir-k">Big days</div><h2>Your longest day</h2><div className="yir-big">{p.bigDay.h}</div><div className="yir-sub">hours on {fd(p.bigDay.date)}. Could include a missed clock-out.</div>
    <div className="yir-rows"><Row l="Days of 10 hours or more" v={p.tenPlusDays}/><Row l="Fridays and Saturdays worked" v={p.friSat}/><Row l="Weeks over 40 hours" v={p.otWeeks}/><Row l="Hours past 40 in those weeks" v={fmt(p.otHours)}/>
      {p.longestJob ? <Row l="Most days on one job" v={`${p.longestJob.n} · ${p.longestJob.days} days`}/> : null}<Row l="Days you were the only one on the job" v={p.soloDays}/></div></>);
  const m = p.mates || [];
  if (m[0]) cards.push(<><div className="yir-k">Your partner in crime</div><h2>You and {first(m[0].name)}</h2><div className="yir-big">{m[0].d}</div><div className="yir-sub">days on the same job. More than anyone else.</div>
    <div className="yir-rows">{m.slice(1, 5).map((x, i) => <Row key={i} l={i ? "Then" : "Next most"} v={`${first(x.name)} · ${x.d} days`}/>)}<Row l="Different crewmates" v={`${p.mateCount} of ${Math.max(0, n - 1)}`}/></div></>);
  if (p.cityCount) cards.push(<><div className="yir-k">Where you worked</div><h2>{p.cityCount} town{p.cityCount === 1 ? "" : "s"}</h2><div className="yir-sub">Most of your hours were in {p.cities[0].c}.</div>
    <HBars items={p.cities.map(x => [x.c, x.h, `${fmt(x.h)} h`])}/></>);
  const ph = p.punchPh || {};
  cards.push(<><div className="yir-k">What you got done</div><h2>Things you closed out</h2><div className="yir-big">{fmt(p.punch)}</div>
    <div className="yir-sub">punch items checked off in Command Center{p.punchTop ? `, ${fmt(p.punchTop.c)} of them on ${job(p.punchTop.n, p.punchTop.name)}` : ""}.</div>
    <div className="yir-rows"><Row l="Rough · finish · trip" v={`${fmt(ph.rough)} · ${fmt(ph.finish)} · ${fmt(ph.trip)}`}/>{ph.qc ? <Row l="Legacy QC items" v={ph.qc}/> : null}
      <Row l="Punch items you added" v={fmt(p.punchAdded)}/><Row l="Return trips finished" v={p.trips ? `${p.trips} on ${p.tripJobs} jobs` : "0"}/>{p.tripsSigned ? <Row l="Return trips you signed off" v={p.tripsSigned}/> : null}
      <Row l="Photos on items and trips you closed" v={fmt(p.punchPhotos + p.tripPhotos)}/>{p.cosMade ? <Row l="Change orders you started" v={p.cosMade}/> : null}<Row l="FieldInk marks" v={null}/></div></>);
  if (p.punch > 0) { const pb = p.punchMonth.indexOf(Math.max(...p.punchMonth));
    cards.push(<><div className="yir-k">Punch by month</div><h2>{MON[pb]} was your punch month</h2><div className="yir-sub">{fmt(p.punchMonth[pb])} items checked off in {MON[pb]}. Command Center check-offs start in April 2026.</div><Bars arr={p.punchMonth} hi={pb}/></>); }
  if (p.ran && p.ran.jobs) cards.push(<><div className="yir-k">Jobs you ran</div><h2>Your name on the job</h2><div className="yir-big">{p.ran.jobs}</div><div className="yir-sub">jobs worked this year with you as foreman or lead.</div>
    <div className="yir-rows"><Row l="Rough inspections passed" v={p.ran.roughPass}/><Row l="Final inspections passed" v={p.ran.finalPass}/><Row l="Change orders on those jobs" v={p.ran.cos}/><Row l="Questions answered on those jobs" v={fmt(p.ran.q)}/></div></>);
  const acts = ACT_LABELS.filter(([k]) => p.act && p.act[k]);
  if (acts.length) cards.push(<><div className="yir-k">Behind the scenes</div><h2>What you logged in Command Center</h2><div className="yir-big">{fmt(p.acts)}</div>
    <div className="yir-sub">updates, notes, questions, material, tasks and more, with your name on them.</div>
    <div className={"yir-rows" + (acts.length > 8 ? " two" : "")}>{acts.map(([k, l]) => <Row key={k} l={l} v={fmt(p.act[k])}/>)}</div></>);
  cards.push(<><div className="yir-k">Where you rank</div><h2>Out of {n} on the crews</h2><div className="yir-grid three">{BADGES.map(([k, , what]) => <div key={k}><small>{what}</small><b>#{r[k] || "-"} · {fmt(sv(p, k))}</b></div>)}</div></>);
  const b = badgesOf(p, r);
  cards.push(<><div className="yir-k">Your badges</div><h2>Earned in {d.year}</h2><div className="yir-grid">{b.map((x, i) => <div key={i}><b>{x.name}</b><small>{x.text}</small></div>)}</div></>);
  cards.push(<><div className="yir-k">Share it</div><h2>Your {d.year} card</h2>
    <div className="yir-share"><div style={{ fontSize: 12, letterSpacing: ".08em", textTransform: "uppercase", fontWeight: 700 }}>Homestead Electric · {d.year}</div><div style={{ fontSize: 22, fontWeight: 800 }}>{p.name}</div>
      <div className="g"><div><b>{fmt(p.hours)}</b>hours</div><div><b>{p.jobs}</b>jobs</div><div><b>{p.days}</b>days</div><div><b>{fmt(p.punch)}</b>punch</div><div><b>{p.cityCount}</b>towns</div><div><b>{b.length}</b>badges</div></div>
      {t[0] ? <div style={{ fontSize: 12 }}>Top job: {job(t[0].n, t[0].name)}{m[0] ? <><br/>Most days with: {first(m[0].name)}</> : null}</div> : null}</div>
    <div className="yir-sub" style={{ fontSize: 13 }}>Take a screenshot to save or share it.</div></>);
  return cards;
}

function teamCards(d) {
  const T = d.team, L = d.leaders || {}, cards = [];
  if (!T) return cards;
  const busy = T.month.indexOf(Math.max(...T.month));
  cards.push(<><div className="yir-k">Residential · {d.year}</div><h2>The team's year</h2><div className="yir-big">{fmt(T.hours)}</div><div className="yir-sub">hours on jobs by the {T.people} people on the residential crews.</div>
    <div className="yir-rows"><Row l="Jobs worked on" v={T.jobsWorked}/><Row l="Towns" v={T.cities}/><Row l="Punch items checked off, all crews" v={fmt(T.punch)}/><Row l="Return trips finished" v={T.trips}/>
      <Row l="Change orders" v={fmt(T.cos)}/>{T.jobsClosed != null ? <Row l="Jobs closed in Simpro" v={T.jobsClosed}/> : null}</div></>);
  cards.push(<><div className="yir-k">Busiest month</div><h2>{MON[busy]}</h2><div className="yir-sub">{fmt(T.month[busy])} hours on jobs.</div><Bars arr={T.month} hi={busy}/></>);
  const bd = T.weekday.indexOf(Math.max(...T.weekday));
  cards.push(<><div className="yir-k">The week</div><h2>{WD[bd]} is the big day</h2><div className="yir-sub">Hours on jobs by weekday. Friday is the overtime day on 4-10s.</div><HBars items={T.weekday.map((v, i) => [WD[i], v, `${fmt(v)} h`])}/></>);
  cards.push(<><div className="yir-k">Most hours</div><h2>The top five jobs</h2><HBars items={T.topJobs.map(x => [job(x.n, x.name), x.h, `${fmt(x.h)} h`])}/></>);
  if (T.bigCrewDay) cards.push(<><div className="yir-k">All hands</div><h2>{T.bigCrewDay.ppl} people, one house, one day</h2><div className="yir-sub">{job(T.bigCrewDay.n, T.bigCrewDay.name)} on {fd(T.bigCrewDay.date)}.</div>
    <div className="yir-rows">{T.mostPeople.map((x, i) => <Row key={i} l={i ? "Also" : "Most people on one job"} v={`${job(x.n, x.name)} · ${x.ppl}`}/>)}</div></>);
  if (T.cities) cards.push(<><div className="yir-k">Where we worked</div><h2>{T.cities} towns</h2><div className="yir-sub">{T.topCities[0].c} got the most hours.</div><HBars items={T.topCities.map(x => [x.c, x.h, `${fmt(x.h)} h`])}/></>);
  const pb = T.punchMonth.indexOf(Math.max(...T.punchMonth));
  cards.push(<><div className="yir-k">Punch</div><h2>{fmt(T.punch)} items checked off</h2><div className="yir-sub">{MON[pb]} was the top month. {fmt(T.punchPhotos)} of the items have photos.</div><Bars arr={T.punchMonth} hi={pb}/>
    <div className="yir-rows">{T.punchJobs.map((x, i) => <Row key={i} l={i ? "Then" : "Most on one job"} v={`${x.n} · ${fmt(x.c)}`}/>)}</div></>);
  const crews = Object.entries(T.crewInsp || {});
  if (crews.length) cards.push(<><div className="yir-k">Inspections</div><h2>Passed this year</h2><div className="yir-rows">{crews.map(([c, v]) => <Row key={c} l={`${first(c)}'s crew`} v={`${v.roughPass} rough · ${v.finalPass} final${v.fail ? ` · ${v.fail} failed` : ""}`}/>)}</div></>);
  const tacts = ACT_LABELS.filter(([k]) => k !== "punchAssigned" && T.act && T.act[k]);
  if (tacts.length) cards.push(<><div className="yir-k">Behind the scenes</div><h2>What the team logged</h2><div className={"yir-rows" + (tacts.length > 8 ? " two" : "")}>{tacts.map(([k, l]) => <Row key={k} l={l.replace(" to you", "").replace("you closed", "closed")} v={fmt(T.act[k])}/>)}</div></>);
  cards.push(<><div className="yir-k">Leaderboards</div><h2>Top three</h2><div className="yir-grid three">{BADGES.map(([k, , what]) => (L[k] || []).length ? <div key={k}><small>{what}</small>{L[k].map((x, i) => <b key={i} style={{ fontWeight: i ? 500 : 700 }}>{first(x.name)} {fmt(x.v)}</b>)}</div> : null)}</div></>);
  if ((T.crewBig || []).length) cards.push(<><div className="yir-k">Biggest job by crew</div><h2>Each crew's big one</h2><div className="yir-rows">{T.crewBig.map(x => <Row key={x.crew} l={`${first(x.crew)}'s crew`} v={`${job(x.n, x.name)} · ${fmt(x.h)} h`}/>)}</div></>);
  return cards;
}

// The swipe deck. `data` = { year, count, me, ranks, team, leaders }. me may be null (team only).
// One card, shrunk to fit the screen so nothing needs scrolling (Koy, Dec 4: "i cant see the top and
// bottom without scrolling up and down"). The content is laid out wider by 1/s and scaled by s, so it
// keeps the card's full width; s is searched between 0.45 and 1. If even 0.45 can't fit it, the card
// scrolls as before.
function FitCard({ alt, label, children }) {
  const box = useRef(null), inner = useRef(null);
  const [fit, setFit] = useState({ s: 1, scroll: false });
  useLayoutEffect(() => {
    const run = () => {
      const o = box.current, n = inner.current;
      if (!o || !n) return;
      const cs = window.getComputedStyle(o);
      const availH = o.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
      const availW = o.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
      if (availH <= 0 || availW <= 0) return;
      const fits = (s) => { n.style.width = `${availW / s}px`; n.style.minHeight = "0px"; return n.offsetHeight * s <= availH + 0.5; };
      let s = 1;
      if (!fits(1)) {
        if (!fits(0.45)) s = 0;
        else { let lo = 0.45, hi = 1; for (let i = 0; i < 8; i++) { const m = (lo + hi) / 2; if (fits(m)) lo = m; else hi = m; } s = lo; }
      }
      const use = s || 1;
      n.style.width = `${availW / use}px`; n.style.minHeight = s ? `${availH / use}px` : "0px";
      setFit(f => (f.s === use && f.scroll === !s ? f : { s: use, scroll: !s }));
    };
    run();
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(run) : null;
    if (ro && box.current) ro.observe(box.current);
    window.addEventListener("resize", run);
    return () => { if (ro) ro.disconnect(); window.removeEventListener("resize", run); };
  }, [children]);
  return <section ref={box} className={"yir-c" + (alt ? " alt" : "") + (fit.scroll ? " scroll" : "")} aria-label={label}>
    <div ref={inner} className="yir-in" style={{ transform: fit.s < 1 ? `scale(${fit.s})` : undefined }}>{children}</div>
  </section>;
}

export function YearReviewDeck({ data, onClose, title }) {
  const [view, setView] = useState(data && data.me ? "me" : "team");
  const deck = useRef(null);
  const [at, setAt] = useState(0);
  const cards = useMemo(() => (view === "me" && data.me ? personCards(data) : teamCards(data)), [view, data]);
  useEffect(() => { if (deck.current) deck.current.scrollLeft = 0; setAt(0); }, [view]);
  useEffect(() => { const k = (e) => { if (e.key === "Escape") onClose(); }; window.addEventListener("keydown", k); return () => window.removeEventListener("keydown", k); }, [onClose]);
  const go = (dir) => { const el = deck.current; if (!el) return; const i = Math.max(0, Math.min(cards.length - 1, at + dir)); const c = el.children[i]; if (c) c.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "center" }); };
  return (
    <div className="yir" role="dialog" aria-modal="true" aria-label={`${data.year} Year in Review`}>
      <style>{CSS}</style>
      <div className="yir-top">
        <b>{title || `${data.year} Year in Review`}</b>
        {data.me ? <div className="yir-seg" role="group" aria-label="Whose year">
          <button type="button" aria-pressed={view === "me"} onClick={() => setView("me")}>{data.self === false ? first(data.me.name) : "You"}</button>
          <button type="button" aria-pressed={view === "team"} onClick={() => setView("team")}>Team</button>
        </div> : null}
        <button type="button" className="yir-x" onClick={onClose}>Close</button>
      </div>
      <div className="yir-deck" ref={deck} tabIndex={0} aria-label="Recap cards"
        onScroll={(e) => setAt(Math.round(e.currentTarget.scrollLeft / Math.max(1, e.currentTarget.clientWidth)))}
        onKeyDown={(e) => { if (e.key === "ArrowRight") go(1); if (e.key === "ArrowLeft") go(-1); }}>
        {cards.map((c, i) => <FitCard key={view + i} alt={i % 2 === 1} label={`Card ${i + 1} of ${cards.length}`}>{c}</FitCard>)}
      </div>
      <div className="yir-nav">
        <button type="button" onClick={() => go(-1)} disabled={at <= 0}>Previous</button>
        <span>{Math.min(at + 1, cards.length)} of {cards.length}</span>
        <button type="button" onClick={() => go(1)} disabled={at >= cards.length - 1}>Next</button>
      </div>
    </div>
  );
}

// My Day: the way back in. Shows once Koy turns it on (the office sees it any time), pops up once.
export function YearReviewMyDay({ identity, call, office, accent = "#2F5BD9", soft = "#EAF0FC", text = "#111", dim = "#666" }) {
  const [data, setData] = useState(undefined);
  const [open, setOpen] = useState(false);
  const uid = identity && identity.id;
  useEffect(() => {
    if (!uid) return;
    let live = true;
    call("myYearReview", identity)({}).then(r => { if (live) setData(r && r.data && r.data.ok && r.data.ready && r.data.me ? r.data : null); }, () => { if (live) setData(null); });
    return () => { live = false; };
  }, [uid]); // eslint-disable-line
  const year = data && data.year;
  const live = !!data && (office || !!data.live);
  useEffect(() => {
    if (!live || office || !data.live) return;
    const k = `he_yir_seen_${year}_${uid}`;
    if (!store.get(k)) { store.set(k, "1"); setOpen(true); }
  }, [live]); // eslint-disable-line
  if (!live) return null;
  return (<>
    <button type="button" onClick={() => setOpen(true)} style={{ width: "100%", display: "flex", alignItems: "center", gap: 12, textAlign: "left", cursor: "pointer", fontFamily: "inherit",
      border: `1px solid ${accent}`, background: soft, borderRadius: 14, padding: "12px 14px", marginBottom: 10, minHeight: 56, color: text }}>
      <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke={accent} strokeWidth="2" aria-hidden="true"><path d="m12 2 3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01z"/></svg>
      <span style={{ display: "flex", flexDirection: "column", flex: 1, minWidth: 0 }}>
        <b style={{ fontSize: 15 }}>Your {year} Year in Review</b>
        <small style={{ color: dim, fontSize: 13 }}>{fmt(data.me.hours)} hours · {data.me.jobs} jobs · {fmt(data.me.punch)} punch</small>
      </span>
      <span style={{ color: accent, fontWeight: 700, fontSize: 14 }}>Open</span>
    </button>
    {open ? <YearReviewDeck data={data} onClose={() => setOpen(false)}/> : null}
  </>);
}

// Dashboard › Crew stats: every stat for everyone, sortable, with the team totals, the leaders and
// each person's deck. Admin access only (the server refuses anyone else).
const COLS = [
  ["name", "Name", (p) => p.name, "t"], ["crew", "Crew", (p) => first(p.crew) || (p.id === "koy" ? "Head" : ""), "t"],
  ["hours", "Hours logged"], ["jobHours", "On jobs"], ["office", "In office"], ["quote", "On quotes"], ["toolbox", "Toolbox"],
  ["days", "Days"], ["jobs", "Jobs"], ["avgDay", "Avg day"], ["bigDay", "Longest day", (p) => p.bigDay.h],
  ["off", "Days off", (p) => (p.daysOff ? p.daysOff.total : 0)], ["offPto", "PTO days", (p) => (p.daysOff ? p.daysOff.pto : 0)], ["offSick", "Sick / personal days", (p) => (p.daysOff ? p.daysOff.sick : 0)],
  ["tenPlusDays", "10+ h days"], ["weeksWorked", "Weeks worked"], ["weekStreak", "Weeks in a row"], ["otWeeks", "Weeks over 40"], ["otHours", "Hours past 40"],
  ["friSat", "Fri / Sat days"], ["friSatHours", "Fri / Sat hours"], ["soloDays", "Solo days"], ["mateCount", "Crewmates"], ["cityCount", "Towns"],
  ["punch", "Punch checked"], ["pr", "Rough", (p) => p.punchPh.rough || 0], ["pf", "Finish", (p) => p.punchPh.finish || 0], ["pt", "Trip punch", (p) => p.punchPh.trip || 0], ["pq", "Legacy QC", (p) => p.punchPh.qc || 0],
  ["punchAdded", "Punch added"], ["punchPhotos", "Punch photos"], ["trips", "Trips finished"], ["tripJobs", "Trip jobs"], ["tripPhotos", "Trip photos"], ["tripsSigned", "Trips signed off"],
  ["rj", "Jobs ran", (p) => p.ran.jobs], ["rr", "Rough passed", (p) => p.ran.roughPass], ["rf", "Final passed", (p) => p.ran.finalPass], ["rx", "Insp. fails", (p) => p.ran.fails],
  ["rc", "COs on jobs ran", (p) => p.ran.cos], ["rq", "Questions answered", (p) => p.ran.q], ["cosMade", "COs started"],
  ["acts", "Logged in CC"], ...ACT_LABELS.map(([k, l]) => [k, l.replace(" to you", "").replace("you closed", "closed"), (p) => (p.act && p.act[k]) || 0]),
  ["top", "Top job", (p) => p.top[0] ? `${p.top[0].n} · ${fmt(p.top[0].h)} h` : "", "t"], ["mate", "Most days with", (p) => p.mates[0] ? `${first(p.mates[0].name)} · ${p.mates[0].d}` : "", "t"],
  ["city", "Top town", (p) => (p.cities[0] && p.cities[0].c) || "", "t"], ["first", "First day", (p) => p.firstDate, "t"], ["last", "Last day", (p) => p.lastDate, "t"],
];
const valOf = (p, c) => (c[2] ? c[2](p) : p[c[0]]);
export function CrewStats({ identity, call }) {
  const [d, setD] = useState(undefined);
  const [busy, setBusy] = useState(false);
  const [sort, setSort] = useState(["jobHours", -1]);
  const [deck, setDeck] = useState(null);
  const [err, setErr] = useState("");
  const load = (mode) => {
    setBusy(true); setErr("");
    return call("yearReviewAll", identity)(mode ? { mode } : {}).then(r => { setD(r && r.data && r.data.ok ? r.data : null); setBusy(false); },
      (e) => { setBusy(false); setErr(mode === "rebuild" ? "Refresh didn't finish. Try again in a minute." : mode ? "That didn't save. Try again." : "Couldn't load crew stats. Check your signal."); if (!mode) setD(null); });
  };
  useEffect(() => { load(); }, []); // eslint-disable-line
  const people = useMemo(() => {
    if (!d || !d.people) return [];
    const c = COLS.find(x => x[0] === sort[0]) || COLS[3];
    return d.people.slice().sort((a, b) => { const x = valOf(a, c), y = valOf(b, c); return (typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y))) * sort[1]; });
  }, [d, sort]);
  if (d === undefined) return <div className="od-pad"><div className="od-empty">Loading crew stats…</div></div>;
  if (!d || !d.ready) return <div className="od-pad">
    <div className="od-empty">{d === null ? err || "Couldn't load crew stats." : "Crew stats haven't been built yet. They build every night at 2:30 AM."}</div>
    <button type="button" className="od-btn" disabled={busy} onClick={() => load("rebuild")} style={{ marginTop: 10 }}>{busy ? "Building… about a minute" : "Build now"}</button>
  </div>;
  const T = d.team, L = d.leaders || {};
  const th = { position: "sticky", top: 0, background: "var(--pan, #fff)", textAlign: "left", fontSize: 11.5, padding: "8px 8px", whiteSpace: "nowrap", cursor: "pointer", borderBottom: "1px solid var(--line, #ddd)" };
  const td = { padding: "7px 8px", fontSize: 13, whiteSpace: "nowrap", borderBottom: "1px solid var(--line, #eee)", fontVariantNumeric: "tabular-nums" };
  const tile = (v, l) => <div style={{ border: "1px solid var(--line, #ddd)", borderRadius: 12, padding: "10px 12px", minWidth: 0 }}><div style={{ fontSize: 22, fontWeight: 800, fontVariantNumeric: "tabular-nums" }}>{v}</div><div style={{ fontSize: 12, opacity: .75 }}>{l}</div></div>;
  const liveAt = d.liveAt ? new Date(d.liveAt).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "";
  const built = d.builtAt ? new Date(d.builtAt).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "";
  return (
    <div className="od-pad" style={{ display: "flex", flexDirection: "column", gap: 14, minWidth: 0 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <h3 style={{ margin: 0, fontSize: 17, flex: 1, minWidth: 0 }}>Crew stats · {d.year} so far</h3>
        <span style={{ fontSize: 12, opacity: .7 }}>Updated {built} · every night at 2:30 AM</span>
        <span style={{ fontSize: 12, fontWeight: 700, padding: "4px 9px", borderRadius: 999, border: "1px solid var(--line, #ddd)" }}>{d.live ? `Live for the crew${liveAt ? " since " + liveAt : ""}` : "Hidden from the crew"}</span>
        {d.live
          ? <button type="button" className="od-btn" disabled={busy} style={{ background: "transparent", color: "inherit" }} onClick={() => { if (window.confirm("Hide Year in Review from the crew again? It leaves My Day until you turn it back on.")) load("hide"); }}>Hide from crew</button>
          : <button type="button" className="od-btn" disabled={busy} onClick={() => { if (window.confirm("Turn on Year in Review for the crew? It pops up once for each of them the next time they open the app, and stays on My Day after.")) load("golive"); }}>Turn on for the crew</button>}
        <button type="button" className="od-btn" disabled={busy} onClick={() => load("rebuild")}>{busy ? "Refreshing… about a minute" : "Refresh now"}</button>
      </div>
      {err ? <div role="alert" style={{ fontSize: 13, color: "#C0392B" }}>{err}</div> : null}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill,minmax(130px,1fr))", gap: 8 }}>
        {tile(fmt(T.hours), "hours on jobs")}{tile(T.people, "people")}{tile(T.jobsWorked, "jobs worked")}{tile(fmt(T.punch), "punch checked, all crews")}
        {tile(T.trips, "return trips finished")}{tile(fmt(T.cos), "change orders")}{tile(T.cities, "towns")}{T.jobsClosed != null ? tile(T.jobsClosed, "jobs closed in Simpro") : null}
        {tile(MON[T.month.indexOf(Math.max(...T.month))], "busiest month")}{T.bigCrewDay ? tile(T.bigCrewDay.ppl, `most on one job in a day (${T.bigCrewDay.n})`) : null}
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill,minmax(180px,1fr))", gap: 8 }}>
        {BADGES.map(([k, name, what]) => (L[k] || []).length ? <div key={k} style={{ border: "1px solid var(--line, #ddd)", borderRadius: 12, padding: "9px 11px", fontSize: 13 }}>
          <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: ".06em", textTransform: "uppercase", opacity: .7 }}>{name} · {what}</div>
          {L[k].map((x, i) => <div key={i} style={{ fontWeight: i ? 500 : 700 }}>{i + 1}. {x.name} · {fmt(x.v)}</div>)}</div> : null)}
      </div>
      <div style={{ fontSize: 12, opacity: .75 }}>Tap a column to sort; tap again to flip. Tap a name to open their Year in Review. #n is their rank on the crews.</div>
      <div style={{ overflowX: "auto", maxHeight: "70vh", border: "1px solid var(--line, #ddd)", borderRadius: 12 }}>
        <table style={{ borderCollapse: "collapse", minWidth: "100%" }}>
          <thead><tr>{COLS.map(c => <th key={c[0]} style={th} aria-sort={sort[0] === c[0] ? (sort[1] < 0 ? "descending" : "ascending") : "none"}
            onClick={() => setSort(s => [c[0], s[0] === c[0] ? -s[1] : (c[3] === "t" ? 1 : -1)])}>{c[1]}{sort[0] === c[0] ? (sort[1] < 0 ? " ▼" : " ▲") : ""}</th>)}</tr></thead>
          <tbody>{people.map(p => <tr key={p.id}>{COLS.map(c => {
            const v = valOf(p, c), rk = p.ranks && p.ranks[c[0]];
            if (c[0] === "name") return <td key="name" style={{ ...td, fontWeight: 700 }}><button type="button" onClick={() => setDeck(p)} style={{ border: "none", background: "none", padding: 0, font: "inherit", color: "inherit", textDecoration: "underline", cursor: "pointer" }}>{v}</button></td>;
            return <td key={c[0]} style={td}>{typeof v === "number" ? fmt(v) : v}{rk ? <small style={{ opacity: .6 }}> #{rk}</small> : null}</td>;
          })}</tr>)}</tbody>
        </table>
      </div>
      <details style={{ fontSize: 13 }}><summary style={{ cursor: "pointer", fontWeight: 700 }}>Hours by month, everyone</summary>
        <div style={{ overflowX: "auto", marginTop: 8 }}><table style={{ borderCollapse: "collapse" }}>
          <thead><tr><th style={th}>Name</th>{MON.map(m => <th key={m} style={th}>{m}</th>)}</tr></thead>
          <tbody>{people.map(p => <tr key={p.id}><td style={{ ...td, fontWeight: 700 }}>{p.name}</td>{p.month.map((v, i) => <td key={i} style={td}>{v ? fmt(v) : ""}</td>)}</tr>)}</tbody>
        </table></div></details>
      <details style={{ fontSize: 13 }}><summary style={{ cursor: "pointer", fontWeight: 700 }}>Punch checked off by month, everyone</summary>
        <div style={{ overflowX: "auto", marginTop: 8 }}><table style={{ borderCollapse: "collapse" }}>
          <thead><tr><th style={th}>Name</th>{MON.map(m => <th key={m} style={th}>{m}</th>)}</tr></thead>
          <tbody>{people.map(p => <tr key={p.id}><td style={{ ...td, fontWeight: 700 }}>{p.name}</td>{p.punchMonth.map((v, i) => <td key={i} style={td}>{v ? fmt(v) : ""}</td>)}</tr>)}</tbody>
        </table></div></details>
      <div style={{ fontSize: 12, opacity: .7, lineHeight: 1.5 }}>Hours, days, jobs, crewmates, towns and weeks come from Simpro time. Punch, return trips, inspections and change orders come from Command Center. Punch check-offs there start in April 2026. Updates, notes, questions, material, tasks, meetings and the rest count whatever has a name and a date on it; Claude's own writes count for Koy. Not tracked per person yet: who added photos, who a return trip or punch item was assigned by, QC and CO status changes, FieldInk marks, clock-in accuracy. Hours and counts only.</div>
      {deck ? <YearReviewDeck data={{ year: d.year, count: d.people.length, me: deck, ranks: deck.ranks, team: d.team, leaders: d.leaders, self: false }} onClose={() => setDeck(null)} title={`${deck.name} · ${d.year}`}/> : null}
    </div>
  );
}
