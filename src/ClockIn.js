// ClockIn.js — clock in / out, TEST ONLY (SW v747, Koy 2026-12-08).
//
// Copies Simpro Mobile's flow with Koy's changes (mock-up claude.ai/artifact/CwhQoa5vFxyCCiGQQZaTxD):
// "clock on and then start job", "pause for lunch, tap to go back to work", "no travel time",
// "justin approves i beleive". Koy: "the clock in and out should be tested by a couple of people
// before it's available ... Let's use Keegan as a test dummy."
//
// ClockInMyDay shows only for testers (clockTestConfig/main, default Keegan); everyone else never
// even calls the server. Entries are kept in the app only (server-only collections through the
// clockMine callable, his own live PIN). Nothing goes to Simpro; Simpro still runs payroll.
// ClockInAdmin is the office's view of every tester's week (clockAdmin, office PIN).
import React, { useEffect, useMemo, useState } from "react";
import CU from "./clockUpdate";   // v819: "No daily update today" pop-up at Stop (leads, jr. foremen, foremen)

export const CLOCK_TESTERS_DEFAULT = ["u_1773780761778"];   // Keegan Wilkinson
const K = { blue: "#2F5BD9", navy: "#14213D", ink: "#1B1F24", dim: "#5E6670", line: "#E1E4E9", soft: "#EAF0FC", softLine: "#C7D5F5", bg: "#F4F6F8", slate: "#56657A", slateBg: "#E8ECF2", red: "#C62828", green: "#1E7E34", orange: "#C2570C", orangeBg: "#FBE9DC" };
const TZ = "America/Denver";
const tm = (iso) => { const d = new Date(iso); return isNaN(d) ? "" : d.toLocaleTimeString("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit" }); };
const hm = (m) => { const x = Math.max(0, Math.round(m || 0)); return `${Math.floor(x / 60)}h ${String(x % 60).padStart(2, "0")}m`; };
const hrs = (m) => (Math.round((m || 0) / 6) / 10).toFixed(1);
const wd = (day) => { const [y, mo, d] = String(day).split("-").map(Number); return new Date(y, mo - 1, d).toLocaleDateString("en-US", { weekday: "short" }); };
const md = (day) => { const [y, mo, d] = String(day).split("-").map(Number); return new Date(y, mo - 1, d).toLocaleDateString("en-US", { month: "short", day: "numeric" }); };
const clock12 = (hhmm) => { const m = /^(\d{1,2}):(\d{2})/.exec(String(hhmm || "")); if (!m) return ""; const h = +m[1]; return `${((h + 11) % 12) + 1}:${m[2]} ${h < 12 ? "AM" : "PM"}`; };
const hhmm = (iso) => { const d = new Date(iso); return isNaN(d) ? "" : new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d); };
const inp = { fontFamily: "inherit", fontSize: 16, minHeight: 44, borderRadius: 10, border: "1px solid #CDD3DB", padding: "0 10px", background: "#fff", color: "#1B1F24", width: "100%", boxSizing: "border-box" };

// One block's (or one clock time's) editor. kind "block" | "clockOn" | "clockOff"; loadCcs(jobNo) → promise of cost centers.
function BlockEditor({ kind, block, at, office, busy, onSave, onDelete, onCancel, loadCcs, jobs = [], weekMinutes = null }) {
  const [a, setA] = useState(kind === "block" ? hhmm(block.start) : hhmm(at));
  const [z, setZ] = useState(kind === "block" && block.end ? hhmm(block.end) : "");
  const [ccs, setCcs] = useState(null);
  const [cc, setCc] = useState("");
  const [why, setWhy] = useState("");
  const [job, setJob] = useState(kind === "block" ? { no: block.jobNo, name: block.jobName || "" } : null);
  const [pickJob, setPickJob] = useState(false);
  const moved = !!(job && block && job.no !== block.jobNo);
  // v819: what the week's 1.5x becomes with this fix, before Save (times only; lunch stays as it was).
  const toMin = (v) => { const m = /^(\d{1,2}):(\d{2})/.exec(String(v || "")); return m ? (+m[1]) * 60 + (+m[2]) : NaN; };
  let otPreview = "";
  if (kind === "block" && block && block.end && weekMinutes != null) {
    const len = toMin(z) - toMin(a);
    if (Number.isFinite(len) && len > 0) {
      const nextTotal = weekMinutes - (block.minutes || 0) + Math.max(0, len - (block.lunchMinutes || 0));
      const before = Math.max(0, weekMinutes - 2400), after = Math.max(0, nextTotal - 2400);
      otPreview = `Week after this fix: ${hm(nextTotal)}, ${hm(after)} at 1.5x (now ${hm(before)}).`;
    }
  }
  useEffect(() => {
    if (kind !== "block" || block.kind !== "job" || !loadCcs || !job) return;
    let live = true;
    setCcs(null);
    loadCcs(job.no).then(list => { if (!live) return; setCcs(list || []); const hit = moved ? ((list || []).length === 1 ? list[0] : null) : ((list || []).find(c => c.id === block.ccId) || (list || []).find(c => c.name === block.ccName)); setCc(hit ? `${hit.sectionId}:${hit.id}` : ""); }, () => { if (live) setCcs([]); });
    return () => { live = false; };
  }, [job && job.no]);
  const save = () => {
    if (kind !== "block") return onSave({ time: a, why });
    const c = ccs && ccs.find(x => `${x.sectionId}:${x.id}` === cc);
    onSave({ start: a, ...(block.end ? { end: z } : {}), ...(moved ? { jobNo: job.no, jobName: job.name } : {}), ...(c ? { ccId: c.id, ccSectionId: c.sectionId, ccName: c.name } : {}), why });
  };
  return (
    <div style={{ border: `1px solid ${K.softLine}`, background: K.soft, borderRadius: 12, padding: 12, display: "grid", gap: 8, margin: "6px 0" }}>
      {kind === "block" ? <div style={{ display: "grid", gridTemplateColumns: "repeat(2,minmax(0,1fr))", gap: 8 }}>
        <label style={{ display: "grid", gap: 4, fontSize: 13, color: K.dim }}>Start<input type="time" value={a} onChange={e => setA(e.target.value)} style={inp} /></label>
        <label style={{ display: "grid", gap: 4, fontSize: 13, color: K.dim }}>End{block.end ? <input type="time" value={z} onChange={e => setZ(e.target.value)} style={inp} /> : <span style={{ ...inp, display: "flex", alignItems: "center", color: K.dim }}>Running</span>}</label>
      </div> : <label style={{ display: "grid", gap: 4, fontSize: 13, color: K.dim }}>{kind === "clockOn" ? "Clock on" : "Clock off (empty = still clocked on)"}<input type="time" value={a} onChange={e => setA(e.target.value)} style={inp} /></label>}
      {kind === "block" && block.kind === "job" ? <div style={{ display: "grid", gap: 4, fontSize: 13, color: K.dim }}>Job
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}><b style={{ flex: 1, minWidth: 0, fontSize: 15, color: K.ink }}>{job.no}{job.name ? ` · ${job.name}` : ""}</b>
          <button type="button" style={{ ...btn(), minHeight: 40, fontSize: 13.5 }} onClick={() => setPickJob(v => !v)}>{pickJob ? "Close" : "Change job"}</button></div>
        {pickJob ? <JobPicker jobs={jobs} busy={busy} onPick={(no, name) => { setJob({ no, name }); setPickJob(false); }} /> : null}
      </div> : null}
      {kind === "block" && block.kind === "job" ? <label style={{ display: "grid", gap: 4, fontSize: 13, color: K.dim }}>Cost center
        {ccs === null ? <span style={{ fontSize: 14 }}>Getting cost centers…</span> : <select value={cc} onChange={e => setCc(e.target.value)} style={inp}>
          <option value="">{moved ? "Pick one" : `${block.ccName} (keep)`}</option>
          {ccs.map(c => <option key={`${c.sectionId}:${c.id}`} value={`${c.sectionId}:${c.id}`}>{c.name}{c.sectionName && !/^\s*base\s*$/i.test(c.sectionName) ? ` (${c.sectionName})` : ""}</option>)}
        </select>}</label> : null}
      {otPreview ? <div style={{ background: "#fff", border: `1px solid ${K.softLine}`, borderRadius: 10, padding: "8px 10px", fontSize: 14, color: K.navy }}>{otPreview}</div> : null}
      {office ? <label style={{ display: "grid", gap: 4, fontSize: 13, color: K.dim }}>Why (optional, saved with the change)<input value={why} onChange={e => setWhy(e.target.value)} style={inp} /></label> : null}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button type="button" style={{ ...btn(), minHeight: 44, fontSize: 14 }} onClick={onCancel}>Cancel</button>
        {onDelete ? <button type="button" style={{ ...btn(), minHeight: 44, fontSize: 14, color: K.red }} disabled={busy} onClick={() => onDelete(why)}>Delete</button> : null}
        <button type="button" style={{ ...btn("primary"), minHeight: 44, fontSize: 14, flex: 1 }} disabled={busy || (kind === "clockOn" && !a) || (moved && !cc)} onClick={save}>{busy ? "Saving…" : "Save"}</button>
      </div>
    </div>
  );
}

// Every job, number and name, with a search box (Koy: "search by either pulling up a list of all the jobs or searching by
// job name, not just job number"). top = today's scheduled jobs, listed first. onPick(jobNo, jobName).
function JobPicker({ jobs = [], top = [], onPick, busy }) {
  const [q, setQ] = useState("");
  const all = useMemo(() => {
    const seen = new Set(), out = [];
    (jobs || []).forEach(j => { const n = jobNoOf(j); if (!n || seen.has(n) || j.type === "quote" || j.deleted) return; seen.add(n); out.push({ no: n, name: String(j.name || ""), archived: !!(j.archived || j.archivedAt) }); });
    return out.sort((a, b) => (a.archived - b.archived) || (Number(b.no) - Number(a.no)));
  }, [jobs]);
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const hits = all.filter(j => words.every(w => j.no.includes(w) || j.name.toLowerCase().includes(w)));
  const topNos = new Set((top || []).map(t => String(t.no)));
  const list = words.length ? hits : hits.filter(j => !topNos.has(j.no) && !j.archived);
  const typedNo = /^\d{1,8}$/.test(q.trim()) && !all.some(j => j.no === q.trim()) ? q.trim() : "";
  const row = (j, extra) => <button key={j.no + (extra ? "t" : "")} type="button" disabled={busy} onClick={() => onPick(j.no, j.name)}
    style={{ display: "flex", gap: 10, alignItems: "center", width: "100%", textAlign: "left", background: "#fff", border: "none", borderBottom: `1px solid ${K.line}`, padding: "10px 12px", minHeight: 48, cursor: "pointer", fontFamily: "inherit", color: K.ink, fontSize: 15 }}>
    {extra ? <span style={{ width: 70, flex: "none", fontWeight: 800, color: K.navy, fontSize: 14, lineHeight: 1.2 }}>{extra}</span> : null}
    <span style={{ flex: 1, minWidth: 0 }}><b>{j.no}</b>{j.name ? ` · ${j.name}` : ""}{j.archived ? <span style={{ color: K.dim }}> · archived</span> : null}</span>
    <span style={{ color: K.blue, fontWeight: 700, fontSize: 13 }}>Pick ›</span></button>;
  return (
    <div style={{ display: "grid", gap: 8 }}>
      <input type="search" value={q} onChange={e => setQ(e.target.value)} placeholder="Search job name or number" aria-label="Search job name or number" style={inp} />
      <div style={{ border: `1px solid ${K.line}`, borderRadius: 12, overflow: "hidden" }}>
        {!words.length && (top || []).length ? <div style={{ background: K.bg, fontSize: 12.5, fontWeight: 700, color: K.dim, padding: "6px 12px" }}>Booked for you today</div> : null}
        {!words.length ? (top || []).map(t => row({ no: String(t.no), name: t.name || "" }, t.when)) : null}
        <div style={{ background: K.bg, fontSize: 12.5, fontWeight: 700, color: K.dim, padding: "6px 12px" }}>{words.length ? `${hits.length} job${hits.length === 1 ? "" : "s"} found` : "All jobs"}</div>
        <div style={{ maxHeight: 280, overflowY: "auto" }}>
          {list.slice(0, 200).map(j => row(j))}
          {typedNo ? row({ no: typedNo, name: "" }) : null}
          {!list.length && !typedNo ? <div style={{ padding: "10px 12px", fontSize: 14, color: K.dim }}>No job matches. Try part of the name, or the number.</div> : null}
        </div>
      </div>
    </div>
  );
}

const jobNoOf = (j) => String((j && (j.simproNo || j.number || j.jobNumber)) || "").trim();
const label = (b) => b.kind === "activity" ? b.activity : `${b.jobNo}${b.jobName ? ` · ${b.jobName}` : ""}`;

const card = { background: "#fff", border: `1px solid ${K.line}`, borderRadius: 14, padding: "14px 16px", marginBottom: 12 };
// Keegan's ask (v758): clock on / back to work = solid green, clock off = solid red, lunch pause = solid orange.
const SOLID = { go: "#1E7E34", stop: "#C62828", pause: "#C2570C" };
const btn = (kind) => SOLID[kind] ? ({ minHeight: 48, borderRadius: 12, fontFamily: "inherit", fontSize: 16, fontWeight: 800, cursor: "pointer", padding: "0 16px", border: "none", background: SOLID[kind], color: "#fff" }) : ({ minHeight: 48, borderRadius: 12, fontFamily: "inherit", fontSize: 16, fontWeight: 700, cursor: "pointer", padding: "0 16px",
  border: kind === "primary" ? "none" : kind === "dark" ? "none" : `1.5px solid ${kind === "blue" ? K.blue : "#CDD3DB"}`,
  background: kind === "primary" ? K.blue : kind === "dark" ? K.navy : "#fff", color: kind === "primary" || kind === "dark" ? "#fff" : kind === "blue" ? K.blue : K.ink });
const chip = { display: "inline-block", background: K.soft, color: K.blue, borderRadius: 6, padding: "2px 8px", fontSize: 12.5, fontWeight: 700 };
// v819 (Koy 2026-12-13): 1.5x past hour 40, shown on the job it lands on. w = the week summary (split, byJob, crossAt).
const OT = { bg: K.navy, fg: "#fff" };
const otChip = { display: "inline-block", background: OT.bg, color: OT.fg, borderRadius: 6, padding: "1px 7px", fontSize: 12, fontWeight: 800, whiteSpace: "nowrap" };
const otOf = (w, b) => (w && w.split && b && w.split[b.id]) || null;
const crossLine = (w) => w && w.crossAt ? `Hour 40: ${wd(w.crossDay || "")} ${tm(w.crossAt)}` : "";
function OtBlockNote({ w, b }) {
  const o = otOf(w, b);
  if (!o || !o.ot) return null;
  return <span style={{ marginLeft: 6 }}><span style={otChip}>{hm(o.ot)} at 1.5x</span>{o.crossAt ? <span style={{ color: K.dim, fontSize: 12.5 }}> · from {tm(o.crossAt)}</span> : null}</span>;
}
function WeekBar({ w }) {
  if (!w || !w.totalMinutes) return null;
  const width = Math.max(w.totalMinutes, 40 * 60 + 120);
  const reg = Math.min(w.totalMinutes, 40 * 60), ot = Math.max(0, w.totalMinutes - 40 * 60);
  return <div aria-hidden="true" style={{ position: "relative", height: 12, borderRadius: 6, overflow: "hidden", background: "#EEF0F3", display: "flex", margin: "6px 0" }}>
    <div style={{ width: `${reg / width * 100}%`, background: "#7FA0EE" }} />
    {ot ? <div style={{ width: `${ot / width * 100}%`, background: K.navy }} /> : null}
    <div style={{ position: "absolute", top: 0, bottom: 0, left: `${(40 * 60) / width * 100}%`, width: 3, background: K.orange }} />
  </div>;
}
function ByJob({ w }) {
  const g = (w && w.byJob) || [];
  if (!g.length) return null;
  return <div style={{ display: "grid", gap: 4, fontSize: 13.5, marginTop: 6 }}>
    {g.map((x, i) => <div key={i} style={{ display: "flex", justifyContent: "space-between", gap: 8, borderBottom: `1px solid ${K.line}`, padding: "3px 0" }}>
      <span style={{ minWidth: 0 }}>{x.kind === "activity" ? x.activity : <><b>{x.jobNo}</b>{x.jobName ? ` · ${x.jobName}` : ""}<span style={{ color: K.dim }}> · {x.ccName}</span></>}</span>
      <span style={{ whiteSpace: "nowrap" }}>{hm(x.reg)}{x.ot ? <> · <span style={otChip}>{hm(x.ot)} at 1.5x</span></> : null}</span></div>)}
  </div>;
}

// ── The tester's card on My Day ──────────────────────────────────────────────
export function ClockInMyDay({ identity, call, jobs = [], readTesters, title = "", onAddDailyUpdate }) {
  const uid = identity && identity.id;
  const [tester, setTester] = useState(false);
  const [st, setSt] = useState(null);          // server's get answer
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const [pick, setPick] = useState(null);      // { jobNo, jobName, ccs: null|[...], ccKey }
  const [stopNote, setStopNote] = useState(null);
  const [gaps, setGaps] = useState(null);
  const [fill, setFill] = useState("");
  const [editId, setEditId] = useState("");
  const [ask, setAsk] = useState(null);       // v819: { jobId, jobNo, jobName, phase, text } — no daily update today on the job they just left
  const [, tick] = useState(0);
  const nameOf = useMemo(() => { const m = {}; (jobs || []).forEach(j => { const n = jobNoOf(j); if (n && j.name && !m[n]) m[n] = j.name; }); return m; }, [jobs]);

  useEffect(() => {
    if (!uid) return;
    let live = true;
    Promise.resolve(readTesters ? readTesters() : null).then(list => {
      const ids = Array.isArray(list) ? list : CLOCK_TESTERS_DEFAULT;
      if (live) setTester(ids.includes(uid));
    }, () => { if (live) setTester(CLOCK_TESTERS_DEFAULT.includes(uid)); });
    return () => { live = false; };
  }, [uid]);
  const load = () => call("clockMine", identity)({ action: "get" }).then(r => { const d = r && r.data; if (d && d.tester === false) setTester(false); else if (d && d.ok) setSt(d); }, e => setErr((e && e.message) || "Couldn't load. Pull to refresh."));
  useEffect(() => { if (tester) load(); }, [tester]);
  useEffect(() => { if (!st || !st.today || !["working", "paused", "on"].includes(st.today.state)) return; const t = setInterval(() => tick(x => x + 1), 30000); return () => clearInterval(t); }, [st && st.today && st.today.state]);
  if (!tester) return null;

  const act = async (action, args = {}) => {
    if (busy) return;
    setBusy(action); setErr("");
    try {
      const r = await call("clockMine", identity)({ action, ...args });
      const d = r && r.data;
      if (d && d.gaps && d.gaps.length && !d.ok) { setGaps(d.gaps); return d; }
      if (!d || !d.ok) { setErr((d && d.err) || "That didn't save. Try again."); return d; }
      setSt(s => ({ ...(s || {}), today: d.today || (s && s.today), week: d.week || (s && s.week) }));
      if (action !== "costCenters") { setPick(null); setStopNote(null); setGaps(null); setEditId(""); }
      if (["stop", "clockOff", "undoClockOff", "deleteBlock"].includes(action)) load();
      return d;
    } catch (e) { setErr((e && e.message) || "That didn't save. Try again."); return null; }
    finally { setBusy(""); }
  };
  // v819 (Koy 2026-12-13): a lead, jr. foreman or foreman who stops work on a job that has no daily
  // update today gets a pop-up to add one right there (their work note filled in), or Skip.
  const stopJob = async (block, note) => {
    const d = await act("stop", { note });
    if (!d || !d.ok || !onAddDailyUpdate) return;
    const job = CU.findJob(jobs, block && block.jobNo);
    if (!CU.shouldPrompt({ title, block, job, today: CU.denverDay(new Date()) })) return;
    setAsk({ jobId: job.id, jobNo: block.jobNo, jobName: job.name || block.jobName || "", phase: CU.phaseFor(block, job), text: String(note || "").trim() });
  };
  const choose = async (jobNo, jobName, ccId) => {
    setPick({ jobNo, jobName, ccs: null, ccKey: "" });
    const d = await act("costCenters", { jobNo });
    const ccs = (d && d.costCenters) || [];
    const pre = ccs.find(c => c.id === ccId) || (ccs.length === 1 ? ccs[0] : null);
    setPick({ jobNo, jobName, ccs, ccKey: pre ? `${pre.sectionId}:${pre.id}` : "" });
  };

  const head = (
    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 8, marginBottom: 10 }}>
      <b style={{ fontSize: 16 }}>Clock in <span style={{ ...chip, background: K.slateBg, color: K.slate, marginLeft: 4 }}>Test</span></b>
      <span style={{ fontSize: 12.5, color: K.dim }}>Keep clocking in Simpro too</span>
    </div>
  );
  if (!st) return <section style={card}>{head}<div style={{ color: err ? K.red : K.dim, fontSize: 14 }}>{err || "Loading…"}</div></section>;

  const t = st.today || { state: "off", blocks: [] };
  const run = (t.blocks || []).find(b => b.running);
  const booked = st.booked || [];
  const pickBody = pick && (
    <div style={{ border: `1px solid ${K.softLine}`, background: K.soft, borderRadius: 12, padding: 12, display: "grid", gap: 10 }}>
      <b style={{ fontSize: 15 }}>{pick.jobNo}{pick.jobName ? ` · ${pick.jobName}` : ""}</b>
      {pick.ccs === null ? <span style={{ fontSize: 14, color: K.dim }}>Getting cost centers from Simpro…</span>
        : !pick.ccs.length ? <span style={{ fontSize: 14, color: K.red }}>No open cost centers found on this job.</span>
        : <label style={{ display: "grid", gap: 6, fontSize: 13, color: K.dim }}>Cost center
            <select value={pick.ccKey} onChange={e => setPick(p => ({ ...p, ccKey: e.target.value }))} style={{ fontFamily: "inherit", fontSize: 16, minHeight: 46, borderRadius: 10, border: "1px solid #CDD3DB", padding: "0 10px", background: "#fff", color: K.ink }}>
              <option value="">Pick one</option>
              {pick.ccs.map(c => <option key={`${c.sectionId}:${c.id}`} value={`${c.sectionId}:${c.id}`}>{c.name}{c.sectionName && !/^\s*base\s*$/i.test(c.sectionName) ? ` (${c.sectionName})` : ""}</option>)}
            </select></label>}
      <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) minmax(0,2fr)", gap: 8 }}>
        <button type="button" style={btn()} onClick={() => setPick(null)}>Cancel</button>
        <button type="button" style={{ ...btn("primary"), opacity: pick.ccKey ? 1 : .5 }} disabled={!pick.ccKey || !!busy} onClick={() => {
          const c = pick.ccs.find(x => `${x.sectionId}:${x.id}` === pick.ccKey);
          act("start", { jobNo: pick.jobNo, jobName: pick.jobName, ccId: c.id, ccSectionId: c.sectionId, ccName: c.name });
        }}>{busy === "start" ? "Starting…" : "Start work"}</button>
      </div>
    </div>
  );

  let body;
  if (t.state === "off") {
    body = <button type="button" style={{ ...btn("go"), width: "100%", minHeight: 60, fontSize: 19 }} disabled={!!busy} onClick={() => act("clockOn")}>{busy ? "Clocking on…" : "Clock on"}</button>;
  } else if (t.state === "done") {
    body = <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
      <span style={{ fontSize: 15 }}>Clocked off at <b>{tm(t.clockOff)}</b> · {hm(t.workedMinutes)} on jobs</span>
      <button type="button" style={{ ...btn(), minHeight: 44, fontSize: 14 }} disabled={!!busy} onClick={() => act("undoClockOff")}>Undo clock off</button></div>;
  } else if (run) {
    body = <div style={{ display: "grid", gap: 10 }}>
      <div style={{ textAlign: "center", padding: "6px 0" }}>
        <span style={{ ...chip, background: t.state === "paused" ? K.orangeBg : K.green, color: t.state === "paused" ? K.orange : "#fff" }}>{t.state === "paused" ? "Paused for lunch" : "Working"}</span>
        <div style={{ fontSize: 40, fontWeight: 800, color: K.navy, fontVariantNumeric: "tabular-nums", lineHeight: 1.2 }}>{hm(run.minutes)}</div>
        <div style={{ fontSize: 14, color: K.dim }}>{label(run)}{run.kind === "job" ? ` · ${run.ccName}` : ""} · since {tm(run.start)}</div>
      </div>
      {stopNote !== null ? <div style={{ display: "grid", gap: 8 }}>
        <label style={{ display: "grid", gap: 6, fontSize: 13, color: K.dim }}>Work note (optional)
          <textarea rows={2} value={stopNote} onChange={e => setStopNote(e.target.value)} style={{ fontFamily: "inherit", fontSize: 16, borderRadius: 10, border: "1px solid #CDD3DB", padding: "8px 10px", resize: "vertical" }} /></label>
        <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) minmax(0,2fr)", gap: 8 }}>
          <button type="button" style={btn()} onClick={() => setStopNote(null)}>Back</button>
          <button type="button" style={btn("dark")} disabled={!!busy} onClick={() => stopJob(run, stopNote)}>{busy === "stop" ? "Stopping…" : "Stop and save"}</button>
        </div></div>
      : <div style={{ display: "grid", gridTemplateColumns: "repeat(2,minmax(0,1fr))", gap: 8 }}>
        {t.state === "paused"
          ? <button type="button" style={btn("go")} disabled={!!busy} onClick={() => act("resume")}>Back to work</button>
          : <button type="button" style={btn("pause")} disabled={!!busy} onClick={() => act("pause")}>Pause for lunch</button>}
        <button type="button" style={btn("dark")} disabled={!!busy} onClick={() => setStopNote("")}>Stop</button>
      </div>}
    </div>;
  } else {
    body = <div style={{ display: "grid", gap: 10 }}>
      <div style={{ fontSize: 14, color: K.blue, fontWeight: 700 }}>Clocked on at {tm(t.clockOn)}. Pick your job.</div>
      {pick ? pickBody : <>
        {st.booked == null ? <span style={{ fontSize: 13.5, color: K.dim }}>Couldn't read today's schedule from Simpro. Find your job below.</span>
          : !booked.length ? <span style={{ fontSize: 13.5, color: K.dim }}>Nothing booked for you in Simpro today. Find your job below.</span> : null}
        <JobPicker jobs={jobs} busy={!!busy} top={booked.map(b => ({ no: b.jobNo, name: nameOf[b.jobNo] || "", when: `${clock12(b.start)}`, ccId: b.ccId }))}
          onPick={(no, name) => { const b = booked.find(x => x.jobNo === no); choose(no, name || nameOf[no] || "", b ? b.ccId : 0); }} />
        <div style={{ display: "grid", gridTemplateColumns: "repeat(2,minmax(0,1fr))", gap: 8 }}>
          {(st.activities || ["Shop", "Store run", "Training", "Meeting"]).map(a => <button key={a} type="button" style={{ ...btn(), minHeight: 44, fontSize: 14, background: K.bg }} disabled={!!busy} onClick={() => act("start", { activity: a })}>{a}</button>)}
        </div>
      </>}
      {gaps ? <div style={{ border: `1px solid ${K.line}`, borderRadius: 12, padding: 12, display: "grid", gap: 8 }}>
        <b style={{ fontSize: 15 }}>{gaps.length === 1 ? "1 gap isn't" : `${gaps.length} gaps aren't`} on anything</b>
        {gaps.map(g => <span key={g.start} style={{ fontSize: 14 }}>{tm(g.start)} – {tm(g.end)} · {hm(g.minutes)}</span>)}
        <label style={{ display: "grid", gap: 6, fontSize: 13, color: K.dim }}>Record all as
          <select value={fill} onChange={e => setFill(e.target.value)} style={{ fontFamily: "inherit", fontSize: 16, minHeight: 46, borderRadius: 10, border: "1px solid #CDD3DB", padding: "0 10px", background: "#fff", color: K.ink }}>
            <option value="">Pick one</option>
            {(t.blocks || []).filter(b => b.kind === "job").reduce((a, b) => a.some(x => x.jobNo === b.jobNo && x.ccName === b.ccName) ? a : a.concat([b]), []).map(b => <option key={`j${b.jobNo}${b.ccName}`} value={JSON.stringify({ jobNo: b.jobNo, jobName: b.jobName, ccId: b.ccId, ccSectionId: b.ccSectionId, ccName: b.ccName })}>{b.jobNo} · {b.ccName}</option>)}
            {(st.activities || []).map(a => <option key={a} value={JSON.stringify({ activity: a })}>{a}</option>)}
          </select></label>
        <button type="button" style={{ ...btn("stop"), opacity: fill ? 1 : .5 }} disabled={!fill || !!busy} onClick={() => act("clockOff", { fill: JSON.parse(fill) })}>Record and clock off</button>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(2,minmax(0,1fr))", gap: 8 }}>
          <button type="button" style={{ ...btn(), fontSize: 14 }} onClick={() => setGaps(null)}>Don't clock off</button>
          <button type="button" style={{ ...btn("stop"), fontSize: 14 }} disabled={!!busy} onClick={() => act("clockOff", { anyway: true })}>Clock off anyway</button>
        </div>
      </div> : !pick ? <button type="button" style={{ ...btn("stop"), width: "100%", minHeight: 56, fontSize: 18 }} disabled={!!busy} onClick={() => act("clockOff")}>{busy === "clockOff" ? "Clocking off…" : "Clock off"}</button> : null}
    </div>;
  }

  const done = (t.blocks || []).filter(b => !b.running);
  const loadCcs = (jobNo) => call("clockMine", identity)({ action: "costCenters", jobNo }).then(r => (r && r.data && r.data.costCenters) || []);
  const w = st.week;
  return (
    <section style={card} aria-label="Clock in (test)">
      {ask ? <DailyUpdateAsk ask={ask} onSave={onAddDailyUpdate} onDone={() => setAsk(null)} /> : null}
      {head}
      {body}
      {err ? <div role="alert" style={{ color: K.red, fontSize: 14, marginTop: 8 }}>{err}</div> : null}
      {done.length ? <div style={{ marginTop: 12, borderTop: `1px solid ${K.line}` }}>
        {done.map(b => editId === b.id ? <BlockEditor key={b.id} kind="block" block={b} jobs={jobs} busy={!!busy} loadCcs={loadCcs} onCancel={() => setEditId("")}
            onSave={(v) => act("editBlock", { id: b.id, ...v })} /> : <div key={b.id} style={{ display: "flex", gap: 10, alignItems: "center", padding: "6px 0", borderBottom: `1px solid ${K.line}`, fontSize: 14 }}>
          <span style={{ flex: "none", width: 72, color: K.dim, lineHeight: 1.3 }}>{tm(b.start)}<br/>– {tm(b.end)}</span>
          <span style={{ flex: 1, minWidth: 0 }}>{label(b)}{b.kind === "job" ? <span style={{ color: K.dim }}> · {b.ccName}</span> : null}{b.lunchMinutes ? <span style={{ color: K.dim }}> · {b.lunchMinutes}m lunch</span> : null}{b.edited ? <span style={{ color: K.dim }}> · edited{b.edited.office ? ` by ${b.edited.by}` : ""}</span> : null}{otOf(st.week, b) && otOf(st.week, b).ot ? <div style={{ marginTop: 2 }}><OtBlockNote w={st.week} b={b} /></div> : null}</span>
          <b style={{ whiteSpace: "nowrap" }}>{hm(b.minutes)}</b>
          <button type="button" aria-label={`Edit ${tm(b.start)} block`} style={{ border: "none", background: "none", color: K.blue, fontFamily: "inherit", fontSize: 14, fontWeight: 700, cursor: "pointer", minHeight: 40, padding: "0 4px" }} onClick={() => setEditId(b.id)}>Edit</button>
        </div>)}
        <div style={{ fontSize: 12.5, color: K.dim, paddingTop: 6 }}>You can fix a job's times and cost center. Clock on and clock off can only be changed by the office.{t.officeEdited ? ` The office changed this day (${t.officeEdited.by}).` : ""}</div>
      </div> : null}
      {w ? <details style={{ marginTop: 10 }}>
        <summary style={{ cursor: "pointer", fontSize: 14, fontWeight: 700, minHeight: 32, display: "flex", alignItems: "center" }}>This week · {hrs(w.totalMinutes)} h{w.overtimeMinutes ? ` · ${hrs(w.overtimeMinutes)} h past 40 at 1.5x` : ""}</summary>
        <WeekBar w={w} />
        <div style={{ fontSize: 13.5, color: K.dim }}>{hm(w.regularMinutes != null ? w.regularMinutes : Math.min(w.totalMinutes, 2400))} regular{w.overtimeMinutes ? ` · ${hm(w.overtimeMinutes)} at 1.5x` : ""}{w.crossAt ? ` · ${crossLine(w)}` : " · 1.5x starts after 40 hours"}</div>
        <ByJob w={w} />
        <div style={{ display: "grid", gap: 4, padding: "6px 0" }}>
          {w.days.filter(d => d.workedMinutes || (st.bookedHours && st.bookedHours[d.day])).map(d => <div key={d.day} style={{ display: "flex", justifyContent: "space-between", fontSize: 14 }}>
            <span>{wd(d.day)} {md(d.day)}</span><span><b>{hrs(d.workedMinutes)} h</b>{st.bookedHours && st.bookedHours[d.day] ? <span style={{ color: K.dim }}> of {st.bookedHours[d.day]} booked</span> : null}</span></div>)}
        </div>
        {w.approvedAt ? <div style={{ fontSize: 14, color: K.blue, fontWeight: 700 }}>Approved by {w.approvedBy}</div>
          : w.closed ? <div style={{ fontSize: 14, color: K.dim }}>This week went to the office Sunday night. Waiting on the OK.</div>
          : <div style={{ fontSize: 14, color: K.dim }}>Goes to the office on its own Sunday night. Fix any times before then.</div>}
      </details> : null}
    </section>
  );
}

// ── v819: "No daily update today" pop-up ─────────────────────────────────────
// onSave(jobId, phase, text) → true when the update was added to the job (the job's own save).
function DailyUpdateAsk({ ask, onSave, onDone }) {
  const [phase, setPhase] = useState(ask.phase);
  const [text, setText] = useState(ask.text || "");
  const [err, setErr] = useState("");
  const [saving, setSaving] = useState(false);
  const save = async () => {
    if (!text.trim() || saving) return;
    setSaving(true); setErr("");
    try { const ok = await onSave(ask.jobId, phase, text.trim()); if (ok === false) setErr("Couldn't find this job in the app. Add the update on the job's page."); else onDone(); }
    catch (e) { setErr((e && e.message) || "That didn't save. Try again."); }
    finally { setSaving(false); }
  };
  const seg = (k, l) => <button key={k} type="button" aria-pressed={phase === k} onClick={() => setPhase(k)}
    style={{ flex: 1, minHeight: 44, border: "none", borderRadius: 9, fontFamily: "inherit", fontSize: 15, fontWeight: 700, cursor: "pointer", background: phase === k ? K.blue : "transparent", color: phase === k ? "#fff" : K.ink }}>{l}</button>;
  return (
    <div role="dialog" aria-modal="true" aria-label="No daily update today" style={{ position: "fixed", inset: 0, zIndex: 1000, background: "rgba(20,33,61,.45)", display: "flex", alignItems: "flex-end", justifyContent: "center", padding: 12 }}>
      <div style={{ background: "#fff", borderRadius: 16, padding: 16, width: "100%", maxWidth: 480, display: "grid", gap: 10, boxShadow: "0 10px 30px rgba(0,0,0,.25)", marginBottom: "env(safe-area-inset-bottom)" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <span aria-hidden="true" style={{ width: 10, height: 10, borderRadius: 5, background: K.blue, flex: "none" }} />
          <b style={{ fontSize: 17, color: K.navy }}>No daily update today</b>
        </div>
        <div style={{ fontSize: 15, color: K.ink }}><b>{ask.jobNo}</b>{ask.jobName ? ` · ${ask.jobName}` : ""}</div>
        <div style={{ fontSize: 14, color: K.dim }}>You just left this job. Add what got done today so the office and the builder see it.</div>
        <div style={{ display: "flex", gap: 4, background: K.bg, borderRadius: 11, padding: 3 }}>{seg("rough", "Rough")}{seg("finish", "Finish")}</div>
        <textarea rows={4} value={text} onChange={e => setText(e.target.value)} placeholder="What got done, what's next, anything holding it up" aria-label="Daily update"
          style={{ fontFamily: "inherit", fontSize: 16, borderRadius: 10, border: "1px solid #CDD3DB", padding: "8px 10px", resize: "vertical", color: K.ink }} />
        {err ? <div role="alert" style={{ color: K.red, fontSize: 14 }}>{err}</div> : null}
        <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) minmax(0,2fr)", gap: 8 }}>
          <button type="button" style={btn()} disabled={saving} onClick={onDone}>Skip</button>
          <button type="button" style={{ ...btn("primary"), opacity: text.trim() ? 1 : .5 }} disabled={!text.trim() || saving} onClick={save}>{saving ? "Saving…" : "Save update"}</button>
        </div>
      </div>
    </div>
  );
}

function ClearDay({ busy, onCancel, onClear }) {
  const [why, setWhy] = useState("");
  return <div style={{ border: `1px solid ${K.line}`, background: "#FBE9E8", borderRadius: 12, padding: 12, display: "grid", gap: 8, margin: "6px 0" }}>
    <b style={{ fontSize: 14 }}>Delete this whole day? Clock on, clock off and every job come off. The change log stays.</b>
    <label style={{ display: "grid", gap: 4, fontSize: 13, color: K.dim }}>Why (optional)<input value={why} onChange={e => setWhy(e.target.value)} style={inp} /></label>
    <div style={{ display: "flex", gap: 8 }}><button type="button" style={{ ...btn(), minHeight: 44, fontSize: 14 }} onClick={onCancel}>Cancel</button>
      <button type="button" style={{ ...btn("primary"), background: K.red, minHeight: 44, fontSize: 14, flex: 1 }} disabled={busy} onClick={() => onClear(why)}>{busy ? "Deleting…" : "Delete day"}</button></div>
  </div>;
}

// ── v819: the office week grid — one row per person, one box per day ───────
const flagChip = (k) => ({ display: "inline-block", borderRadius: 6, padding: "1px 7px", fontSize: 12, fontWeight: 700,
  ...(["missed", "open", "late"].includes(k) ? { background: "#FBE9DC", color: "#8A3A08" } : k === "look" ? { background: K.slateBg, color: K.slate } : { background: K.soft, color: K.blue }) });
function WeekGrid({ d, onPick }) {
  const days = CTdays(d.monday);
  const show = days.filter((day, i) => i < 5 || d.people.some(p => { const x = p.days.find(y => y.day === day); return x && (x.clockOn || (x.flags || []).length || x.booked); }));
  return <div style={{ overflowX: "auto", border: `1px solid ${K.line}`, borderRadius: 12 }}>
    <table style={{ borderCollapse: "collapse", width: "100%", minWidth: 120 + show.length * 130, fontSize: 13 }}>
      <thead><tr style={{ background: K.bg, color: K.dim, textAlign: "left", fontSize: 12.5 }}>
        <th style={{ padding: "8px 10px" }}>Person</th>{show.map(day => <th key={day} style={{ padding: "8px 6px" }}>{wd(day)} {md(day)}</th>)}<th style={{ padding: "8px 10px" }}>Week</th></tr></thead>
      <tbody>{d.people.map(p => <tr key={p.uid} style={{ borderTop: `1px solid ${K.line}`, verticalAlign: "top" }}>
        <td style={{ padding: "8px 10px" }}><b>{p.name}</b>{p.title ? <div style={{ color: K.dim, fontSize: 12 }}>{titleName(p.title)}</div> : null}</td>
        {show.map(day => { const x = p.days.find(y => y.day === day) || { day, flags: [] }; const bad = (x.flags || []).some(f => ["missed", "open", "late"].includes(f.k));
          const any = x.clockOn || (x.blocks || []).length;
          return <td key={day} style={{ padding: 4 }}>
            <button type="button" disabled={!any} onClick={() => onPick(p.uid, day)} aria-label={`${p.name} ${wd(day)}`}
              style={{ all: "unset", boxSizing: "border-box", display: "block", width: "100%", minHeight: 72, borderRadius: 10, padding: 7, cursor: any ? "pointer" : "default",
                border: bad ? `2px solid ${K.orange}` : any ? `1px solid ${K.line}` : `1px dashed #CDD3DB`, background: bad ? K.orangeBg : any ? "#fff" : K.bg }}>
              {any ? <><b style={{ color: K.navy, fontSize: 14 }}>{hm(x.workedMinutes)}</b>
                <div>{tm(x.clockOn)} – {x.clockOff ? tm(x.clockOff) : "still on"}</div>
                {x.lunchMinutes ? <div style={{ color: K.dim }}>{x.lunchMinutes}m lunch</div> : null}</>
                : <span style={{ color: K.dim }}>{x.booked ? `Booked ${x.booked} h` : "Off"}</span>}
              {(x.flags || []).length ? <div style={{ display: "flex", flexWrap: "wrap", gap: 3, marginTop: 4 }}>{x.flags.map(f => <span key={f.k} style={flagChip(f.k)}>{f.t}</span>)}</div> : null}
            </button></td>; })}
        <td style={{ padding: "8px 10px", whiteSpace: "nowrap" }}><b style={{ fontSize: 15, color: K.navy }}>{hm(p.week.totalMinutes)}</b>
          {p.week.overtimeMinutes ? <div><span style={otChip}>{hm(p.week.overtimeMinutes)} at 1.5x</span></div> : null}
          <div style={{ fontSize: 12, color: p.week.approvedAt ? K.blue : K.dim, fontWeight: 700 }}>{p.week.approvedAt ? "Approved" : p.week.closed ? "Week done" : "Open"}</div></td>
      </tr>)}</tbody>
    </table>
    {d.bookedRead === false ? <div style={{ fontSize: 12.5, color: K.dim, padding: "6px 10px" }}>Couldn't read Simpro bookings, so missed clock-ins aren't flagged this time.</div> : null}
  </div>;
}
const CTdays = (monday) => { if (!monday) return []; const [y, m, dd] = monday.split("-").map(Number); return [0, 1, 2, 3, 4, 5, 6].map(i => new Date(Date.UTC(y, m - 1, dd + i, 12)).toISOString().slice(0, 10)); };

// ── v819: clock-in lock settings (office) ─────────────────────────────────
const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
function LockSettings({ lock, form, setForm, busy, onSave }) {
  const l = lock || { on: false, days: [1, 2, 3, 4], bookedDays: true, from: "06:30", to: "18:00" };
  const f = form || l;
  const set = (k, v) => setForm({ ...f, [k]: v });
  const desc = `${l.on ? "On" : "Off"} · ${clock12(l.from)} to ${clock12(l.to)} · ${l.days.map(i => DAY_NAMES[i]).join(", ") || "no set days"}${l.bookedDays ? ", plus any day they're booked" : ""}`;
  return <div style={{ display: "grid", gap: 8, border: `1px solid ${K.line}`, borderRadius: 12, padding: 12 }}>
    <div style={{ display: "flex", justifyContent: "space-between", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
      <b style={{ fontSize: 14 }}>Clock-in lock</b><span style={{ fontSize: 13, color: K.dim }}>{desc}</span></div>
    <span style={{ fontSize: 12.5, color: K.dim }}>When it's on, testers who haven't clocked in see a full-screen Clock on page during these hours. "Off the clock, just looking" opens the app anyway and shows here as a flag.</span>
    {!form ? <button type="button" style={{ ...btn("blue"), minHeight: 44, fontSize: 14, justifySelf: "start" }} onClick={() => setForm({ ...l })}>Change</button> : <>
      <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 14, minHeight: 40 }}><input type="checkbox" checked={!!f.on} onChange={e => set("on", e.target.checked)} style={{ width: 22, height: 22 }} /> Lock is on</label>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>{DAY_NAMES.map((n, i) => { const onDay = f.days.includes(i); return <button key={n} type="button" aria-pressed={onDay}
        onClick={() => set("days", onDay ? f.days.filter(x => x !== i) : f.days.concat([i]).sort())}
        style={{ minHeight: 40, minWidth: 48, borderRadius: 10, fontFamily: "inherit", fontSize: 14, fontWeight: 700, cursor: "pointer", border: onDay ? "none" : "1.5px solid #CDD3DB", background: onDay ? K.blue : "#fff", color: onDay ? "#fff" : K.ink }}>{n}</button>; })}</div>
      <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 14, minHeight: 40 }}><input type="checkbox" checked={!!f.bookedDays} onChange={e => set("bookedDays", e.target.checked)} style={{ width: 22, height: 22 }} /> Also any other day they're booked in Simpro</label>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(2,minmax(0,1fr))", gap: 8 }}>
        <label style={{ display: "grid", gap: 4, fontSize: 13, color: K.dim }}>From<input type="time" value={f.from} onChange={e => set("from", e.target.value)} style={inp} /></label>
        <label style={{ display: "grid", gap: 4, fontSize: 13, color: K.dim }}>Until<input type="time" value={f.to} onChange={e => set("to", e.target.value)} style={inp} /></label>
      </div>
      <div style={{ display: "flex", gap: 8 }}>
        <button type="button" style={{ ...btn(), minHeight: 44, fontSize: 14 }} onClick={() => setForm(null)}>Cancel</button>
        <button type="button" style={{ ...btn("primary"), minHeight: 44, fontSize: 14, flex: 1 }} disabled={busy || !(f.from < f.to)} onClick={() => onSave(f)}>Save lock settings</button>
      </div></>}
  </div>;
}

// ── v819: the clock-in lock screen (whole app) ────────────────────────────
// Koy 2026-12-13: "does it make you or have the clock in from 6:30am -6 on the app? With the small bypass" → "Build v819".
// Shows only for testers, only when the office has turned the lock on, between its hours on a work day (or a booked day),
// and only before they clock on. "Off the clock, just looking" opens the app for this visit and is logged for the office.
export function ClockLock({ identity, call, jobs = [], readTesters }) {
  const uid = identity && identity.id;
  const [st, setSt] = useState(null);
  const [looked, setLooked] = useState(false);
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const nameOf = useMemo(() => { const m = {}; (jobs || []).forEach(j => { const n = jobNoOf(j); if (n && j.name && !m[n]) m[n] = j.name; }); return m; }, [jobs]);
  const load = () => call("clockMine", identity)({ action: "get" }).then(r => { const d = r && r.data; if (d && d.ok && d.tester !== false) setSt(d); else setSt(null); }, () => {});
  useEffect(() => {
    if (!uid) return;
    let live = true;
    Promise.resolve(readTesters ? readTesters() : null).then(list => {
      const ids = Array.isArray(list) ? list : CLOCK_TESTERS_DEFAULT;
      if (live && ids.includes(uid)) load();
    }, () => {});
    const onVis = () => { if (typeof document !== "undefined" && document.visibilityState === "visible") Promise.resolve(readTesters ? readTesters() : null).then(list => { const ids = Array.isArray(list) ? list : CLOCK_TESTERS_DEFAULT; if (ids.includes(uid)) load(); }); };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVis);
    return () => { live = false; if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVis); };
  }, [uid]);
  if (!st || !st.lockNow || looked) return null;
  const go = async (action) => {
    if (busy) return;
    setBusy(action); setErr("");
    try {
      const r = await call("clockMine", identity)({ action });
      const d = r && r.data;
      if (!d || !d.ok) { setErr((d && d.err) || "That didn't save. Try again."); return; }
      if (action === "look") setLooked(true); else await load();
    } catch (e) { setErr((e && e.message) || "That didn't save. Try again."); }
    finally { setBusy(""); }
  };
  const b = (st.booked || [])[0];
  return (
    <div role="dialog" aria-modal="true" aria-label="Clock in to start your day" style={{ position: "fixed", inset: 0, zIndex: 3000, background: K.navy, color: "#fff", display: "flex", flexDirection: "column", padding: "48px 24px 28px", boxSizing: "border-box", overflowY: "auto" }}>
      <div style={{ maxWidth: 480, width: "100%", margin: "0 auto", flex: 1, display: "flex", flexDirection: "column" }}>
        <div style={{ fontSize: 14, color: "#C7D5F5" }}>{new Date().toLocaleDateString("en-US", { timeZone: TZ, weekday: "long", month: "short", day: "numeric" })}</div>
        <h1 style={{ margin: "8px 0 0", fontSize: 32, lineHeight: 1.1, fontWeight: 800 }}>Clock in to start your day</h1>
        <p style={{ margin: "12px 0 0", fontSize: 16, color: "#C7D5F5" }}>The app opens once you're clocked on. {clock12(st.lock.from)} to {clock12(st.lock.to)} on work days.</p>
        {b ? <div style={{ marginTop: 24, background: "#1F2F55", borderRadius: 14, padding: "14px 16px" }}>
          <div style={{ fontSize: 13, color: "#C7D5F5" }}>Booked for you today</div>
          <div style={{ fontSize: 17, fontWeight: 800, marginTop: 2 }}>{b.jobNo}{nameOf[b.jobNo] ? ` · ${nameOf[b.jobNo]}` : ""}</div>
          <div style={{ fontSize: 14, color: "#C7D5F5" }}>{clock12(b.start)} – {clock12(b.end)}</div></div> : null}
        <div style={{ flex: 1, minHeight: 24 }} />
        {err ? <div role="alert" style={{ background: "#fff", color: K.red, borderRadius: 10, padding: "8px 12px", fontSize: 14, marginBottom: 10 }}>{err}</div> : null}
        <button type="button" style={{ ...btn("go"), width: "100%", minHeight: 64, fontSize: 20 }} disabled={!!busy} onClick={() => go("clockOn")}>{busy === "clockOn" ? "Clocking on…" : "Clock on"}</button>
        <button type="button" disabled={!!busy} onClick={() => go("look")} style={{ marginTop: 14, minHeight: 44, border: "none", background: "none", color: "#C7D5F5", fontFamily: "inherit", fontSize: 15, textDecoration: "underline", cursor: "pointer" }}>Off the clock, just looking</button>
        <div style={{ textAlign: "center", fontSize: 12.5, color: "#9FB0D6" }}>Opens the app without clocking in. The office sees each one.</div>
      </div>
    </div>
  );
}


// ── v819: the office timesheet (Koy: "the office would need a more detailed breakdown of each
// person's job cards and timesheets") — every job card of the week as a row, day totals, the week by
// job and cost center, and one download for payroll. Worked out from the same week data; nothing new saved.
const titleName = (t) => ({ crew: "Crew", lead: "Lead", jrforeman: "Jr. Foreman", foreman: "Foreman", admin: "Admin" })[t] || t || "";
const h2 = (m) => (Math.round((m || 0) / 60 * 100) / 100).toFixed(2);
export function timesheetRows(p, jobs) {
  const rows = [];
  (p.days || []).forEach(x => (x.blocks || []).forEach(b => {
    const o = otOf(p.week, b) || { reg: b.minutes || 0, ot: 0 };
    const job = b.kind === "job" ? CU.findJob(jobs, b.jobNo) : null;
    rows.push({ day: x.day, clockOn: x.clockOn, clockOff: x.clockOff, b, reg: o.reg, ot: o.ot,
      update: b.kind !== "job" ? "" : job ? (CU.hasUpdateToday(job, x.day) ? "Yes" : "No") : "" });
  }));
  return rows;
}
const csvCell = (v) => { const t = String(v == null ? "" : v); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
export function timesheetCsv(d, jobs) {
  const head = ["Person", "Title", "Day", "Clock on", "Clock off", "Job #", "Job name", "Cost center / activity", "Start", "End", "Lunch (min)", "Hours", "Regular hours", "1.5x hours", "Daily update that day", "Work note", "Changed by", "Week status"];
  const out = [head];
  (d.people || []).forEach(p => {
    const st = p.week.approvedAt ? `Approved by ${p.week.approvedBy}` : p.week.closed ? "Week done" : "Open";
    timesheetRows(p, jobs).forEach(r => out.push([p.name, titleName(p.title), r.day, tm(r.clockOn), r.clockOff ? tm(r.clockOff) : "", r.b.kind === "job" ? r.b.jobNo : "", r.b.kind === "job" ? (r.b.jobName || "") : "",
      r.b.kind === "job" ? (r.b.ccName || "") : r.b.activity, tm(r.b.start), r.b.end ? tm(r.b.end) : "", r.b.lunchMinutes || 0, h2(r.b.minutes), h2(r.reg), h2(r.ot), r.update, r.b.note || "", (r.b.edited && r.b.edited.by) || "", st]));
  });
  return out.map(r => r.map(csvCell).join(",")).join("\n");
}
function downloadCsv(name, text) {
  if (typeof document === "undefined") return;
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv" }));
  const a = document.createElement("a"); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
function Timesheet({ p, jobs }) {
  const rows = timesheetRows(p, jobs);
  if (!rows.length) return null;
  const th = { textAlign: "left", fontSize: 12, color: K.dim, fontWeight: 700, padding: "6px 8px", borderBottom: `1px solid ${K.line}`, whiteSpace: "nowrap" };
  const td = { fontSize: 13.5, padding: "6px 8px", borderBottom: `1px solid ${K.line}`, verticalAlign: "top" };
  const num = { ...td, textAlign: "right", whiteSpace: "nowrap" };
  const days = [...new Set(rows.map(r => r.day))];
  const tot = (rs, k) => rs.reduce((t, r) => t + (k === "lunch" ? (r.b.lunchMinutes || 0) : k === "all" ? (r.b.minutes || 0) : r[k]), 0);
  return <details open style={{ marginTop: 8 }}>
    <summary style={{ cursor: "pointer", fontSize: 14, fontWeight: 700, minHeight: 32 }}>Timesheet</summary>
    <div style={{ overflowX: "auto", border: `1px solid ${K.line}`, borderRadius: 10, marginTop: 4 }}>
      <table style={{ width: "100%", borderCollapse: "collapse", minWidth: 1000 }}>
        <thead><tr style={{ background: "#F4F6F8" }}>{["Day", "Job", "Cost center", "Start", "End", "Lunch", "Hours", "Regular", "1.5x", "Daily update", "Work note"].map(h => <th key={h} style={["Lunch", "Hours", "Regular", "1.5x"].includes(h) ? { ...th, textAlign: "right" } : th}>{h}</th>)}</tr></thead>
        <tbody>{days.map(day => { const rs = rows.filter(r => r.day === day); const x = rs[0]; return <React.Fragment key={day}>
          {rs.map((r, i) => <tr key={r.b.id}>
            <td style={{ ...td, whiteSpace: "nowrap" }}>{i === 0 ? <><b>{wd(day)} {md(day)}</b><div style={{ fontSize: 12, color: K.dim }}>In {tm(x.clockOn)}{x.clockOff ? ` · Out ${tm(x.clockOff)}` : ""}</div></> : null}</td>
            <td style={{ ...td, minWidth: 210 }}>{r.b.kind === "job" ? <><b>{r.b.jobNo}</b>{r.b.jobName ? ` · ${r.b.jobName}` : ""}</> : r.b.activity}</td>
            <td style={td}>{r.b.kind === "job" ? r.b.ccName : ""}</td>
            <td style={{ ...td, whiteSpace: "nowrap" }}>{tm(r.b.start)}</td>
            <td style={{ ...td, whiteSpace: "nowrap" }}>{r.b.end ? tm(r.b.end) : "now"}</td>
            <td style={num}>{r.b.lunchMinutes ? `${r.b.lunchMinutes}m` : ""}</td>
            <td style={num}><b>{hm(r.b.minutes)}</b></td>
            <td style={num}>{hm(r.reg)}</td>
            <td style={num}>{r.ot ? <span style={otChip}>{hm(r.ot)}</span> : ""}</td>
            <td style={{ ...td, color: r.update === "No" ? K.orange : K.ink, fontWeight: r.update === "No" ? 700 : 400 }}>{r.update}</td>
            <td style={{ ...td, color: K.dim, minWidth: 160 }}>{r.b.note || ""}{r.b.edited ? <div style={{ fontSize: 12 }}>Changed by {r.b.edited.by}</div> : null}</td>
          </tr>)}
          <tr style={{ background: "#F7F9FC" }}><td style={td} colSpan={5}><b>{wd(day)} total</b></td><td style={num}>{tot(rs, "lunch") ? `${tot(rs, "lunch")}m` : ""}</td><td style={num}><b>{hm(tot(rs, "all"))}</b></td><td style={num}>{hm(tot(rs, "reg"))}</td><td style={num}>{tot(rs, "ot") ? <span style={otChip}>{hm(tot(rs, "ot"))}</span> : ""}</td><td style={td} colSpan={2}></td></tr>
        </React.Fragment>; })}
          <tr style={{ background: "#EAF0FA" }}><td style={td} colSpan={5}><b>Week</b></td><td style={num}>{tot(rows, "lunch") ? `${tot(rows, "lunch")}m` : ""}</td><td style={num}><b>{hm(tot(rows, "all"))}</b></td><td style={num}><b>{hm(tot(rows, "reg"))}</b></td><td style={num}>{tot(rows, "ot") ? <span style={otChip}>{hm(tot(rows, "ot"))}</span> : ""}</td><td style={td} colSpan={2}></td></tr>
        </tbody>
      </table>
    </div>
  </details>;
}

// ── The office's view (Koy, Justin) ──────────────────────────────────────────
// ── v819: send hours to Josh's HQ (Koy 2026-12-16, "Yes, use Keegan") ─────────
// Josh: "Can we start with one person for one day? I'll check it against SimPro before we turn on the rest."
// Off (nothing goes) / Test (the office sends one person-day by hand) / On (each stopped job goes on its own,
// with a 9 PM catch-up). The key is a server secret (hqAdmin); the app never sees it.
const HQ_MARK = { Sent: { bg: K.soft, fg: K.blue }, Held: { bg: K.slateBg, fg: K.slate }, Failed: { bg: "#FCE8E8", fg: K.red }, Locked: { bg: K.slateBg, fg: K.navy } };
const hqChip = (m) => ({ ...chip, background: (HQ_MARK[m] || HQ_MARK.Held).bg, color: (HQ_MARK[m] || HQ_MARK.Held).fg });
const hhmm12 = clock12;
function HqDayNote({ hq }) {
  if (!hq) return null;
  const bad = (hq.rows || []).filter(r => !r.ok);
  return <div style={{ paddingLeft: 10, fontSize: 12.5, color: K.dim }}>
    <span style={hqChip(hq.mark)}>HQ: {hq.mark}</span> {hq.at ? `${tm(hq.at)}${hq.by ? ` by ${hq.by}` : ""}` : ""}
    {bad.map(r => <div key={r.id}>{r.label}{r.starts_at ? ` ${hhmm12(r.starts_at)}–${hhmm12(r.ends_at)}` : ""}: {r.locked ? "already sent to Simpro, fix it in Simpro" : r.error}</div>)}
    {(hq.held || []).map(h => <div key={h.blockId}>Held, {h.label}: {h.why}</div>)}
  </div>;
}
// Days worth testing: clocked off, every block a stopped job (no Shop/Training/Meeting).
const jobOnly = (x) => !!x.clockOff && (x.blocks || []).length > 0 && x.blocks.every(b => b.kind === "job" && b.end);
function HqPanel({ identity, call, people = [], onSent }) {
  const [s, setS] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [pick, setPick] = useState("");   // "<uid>|<day>"
  const [prev, setPrev] = useState(null);
  const [sent, setSent] = useState(null);
  const run = async (payload, after) => {
    setBusy(true); setErr("");
    try { const r = await call("hqAdmin", identity)(payload); const x = r && r.data; if (x && x.ok) after(x); else setErr((x && x.err) || "Couldn't reach HQ."); }
    catch (e) { setErr((e && e.message) || "Couldn't reach HQ."); }
    finally { setBusy(false); }
  };
  const load = () => run({ action: "status" }, setS);
  useEffect(() => { load(); }, []);
  const days = [];
  people.forEach(p => p.days.filter(x => x.clockOn && (x.blocks || []).length).forEach(x => days.push({ key: `${p.uid}|${x.day}`, p, x, jobOnly: jobOnly(x) })));
  const [uid, day] = pick.split("|");
  const modeBtn = (m, t) => <button key={m} type="button" aria-pressed={s && s.mode === m} disabled={busy}
    onClick={() => run({ action: "setMode", mode: m }, setS)}
    style={{ minHeight: 40, minWidth: 64, borderRadius: 10, fontFamily: "inherit", fontSize: 14, fontWeight: 700, cursor: "pointer", border: s && s.mode === m ? "none" : "1.5px solid #CDD3DB", background: s && s.mode === m ? K.blue : "#fff", color: s && s.mode === m ? "#fff" : K.ink }}>{t}</button>;
  return <div style={{ display: "grid", gap: 8, border: `1px solid ${K.line}`, borderRadius: 12, padding: 12 }} aria-label="Send hours to HQ">
    <div style={{ display: "flex", justifyContent: "space-between", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
      <b style={{ fontSize: 14 }}>Send hours to HQ</b>
      <div style={{ display: "flex", gap: 6 }}>{modeBtn("off", "Off")}{modeBtn("test", "Test")}{modeBtn("on", "On")}</div>
    </div>
    <span style={{ fontSize: 12.5, color: K.dim }}>Off: nothing goes. Test: you send one person's day by hand below. On: each job goes to HQ when it's stopped, and again when it's fixed. Everything goes at normal time; HQ does the overtime.</span>
    {err ? <div role="alert" style={{ color: K.red, fontSize: 13.5 }}>{err}</div> : null}
    {!s ? <span style={{ fontSize: 13.5, color: K.dim }}>{busy ? "Checking HQ…" : ""}</span> : <>
      <div style={{ fontSize: 13.5 }}>Key: <b style={{ color: s.me && s.me.ok ? K.blue : K.red }}>{(s.me && s.me.text) || "Not checked"}</b></div>
      {s.people.map(p => <div key={p.uid} style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", fontSize: 13.5 }}>
        <b>{p.name}</b> in HQ: {p.staffId ? <span>{p.staffName || p.staffId}</span> : <span style={{ color: K.red }}>not matched</span>}
        {!p.staffId && p.suggest ? <button type="button" style={{ ...btn("blue"), minHeight: 36, fontSize: 13 }} disabled={busy} onClick={() => run({ action: "setStaff", person: p.uid, staffId: p.suggest.id }, () => load())}>Use {p.suggest.name}</button> : null}
        {(s.staff || []).length ? <select aria-label={`HQ person for ${p.name}`} value={p.staffId} disabled={busy} onChange={e => run({ action: "setStaff", person: p.uid, staffId: e.target.value }, () => load())} style={{ ...inp, width: "auto", minHeight: 36, fontSize: 14 }}>
          <option value="">Pick…</option>{s.staff.map(x => <option key={x.id} value={x.id}>{x.name}</option>)}</select> : null}
      </div>)}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <select aria-label="Day to send" value={pick} onChange={e => { setPick(e.target.value); setPrev(null); setSent(null); }} style={{ ...inp, flex: 1, minWidth: 200 }}>
          <option value="">Pick a day to send…</option>
          {days.map(o => <option key={o.key} value={o.key}>{o.p.name} · {wd(o.x.day)} {md(o.x.day)} · {hm(o.x.workedMinutes)}{o.jobOnly ? " · job work only" : ""}{o.x.hq ? ` · HQ: ${o.x.hq.mark}` : ""}</option>)}
        </select>
        <button type="button" style={{ ...btn(), minHeight: 44, fontSize: 14 }} disabled={!pick || busy} onClick={() => run({ action: "preview", person: uid, day }, (x) => { setPrev(x); setSent(null); })}>Preview</button>
        <button type="button" style={{ ...btn("blue"), minHeight: 44, fontSize: 14 }} disabled={!prev || busy || s.mode === "off" || !prev.lines.length && !prev.deletes}
          onClick={() => run({ action: "send", person: uid, day }, (x) => { setSent(x.hq); if (onSent) onSent(); })}>Send to HQ</button>
        {(() => { const o = days.find(z => z.key === pick); return o && o.x.hq && o.x.hq.mark ? <button type="button" style={{ ...btn(), minHeight: 44, fontSize: 14, color: K.red }} disabled={busy || s.mode === "off"}
          onClick={() => run({ action: "remove", person: uid, day }, (x) => { setSent(x.hq); setPrev(null); if (onSent) onSent(); })}>Remove from HQ</button> : null; })()}
      </div>
      {s.mode === "off" ? <span style={{ fontSize: 12.5, color: K.dim }}>Switch to Test to send.</span>
        : s.mode === "test" ? <span style={{ fontSize: 12.5, color: K.dim }}>Test days are already in Simpro, so each entry's note starts "TEST, already in Simpro". Tell Josh the day, so HQ's office checks it and doesn't send it on to Simpro. Remove from HQ takes the day back out after.</span> : null}
      {prev ? <div style={{ fontSize: 13.5, display: "grid", gap: 2 }}>
        <b>{prev.lines.length} {prev.lines.length === 1 ? "entry" : "entries"} would go{prev.deletes ? `, ${prev.deletes} removed` : ""}</b>
        {prev.lines.map(l => <div key={l.id}>{l.label} · {hhmm12(l.starts_at)}–{hhmm12(l.ends_at)} · {hm(l.minutes)}</div>)}
        {prev.held.map(h => <div key={h.blockId} style={{ color: K.dim }}>Held, {h.label}: {h.why}</div>)}
      </div> : null}
      {sent ? <div style={{ fontSize: 13.5, display: "grid", gap: 2 }}>
        <b><span style={hqChip(sent.failed ? "Failed" : sent.locked ? "Locked" : sent.heldCount ? "Held" : "Sent")}>{sent.failed ? `${sent.failed} didn't go` : "Sent"}</span></b>
        {sent.rows.map(r => <div key={r.id} style={{ color: r.ok ? K.ink : K.red }}>{r.label}{r.starts_at ? ` · ${hhmm12(r.starts_at)}–${hhmm12(r.ends_at)}` : ""} · {r.ok ? "in HQ" : r.locked ? "already sent to Simpro" : r.error}</div>)}
      </div> : null}
    </>}
  </div>;
}

export function ClockInAdmin({ identity, call, jobs = [] }) {
  const [open, setOpen] = useState(false);
  const [d, setD] = useState(null);
  const [monday, setMonday] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [add, setAdd] = useState("");
  const [ed, setEd] = useState("");   // "<uid>|<day>|<clockOn|clockOff|blockId>"
  const [lockForm, setLockForm] = useState(null);   // v819: clock-in lock settings being edited
  const jump = (uid, day) => { const el = typeof document !== "undefined" && document.getElementById(`ci-${uid}-${day}`); if (el && el.scrollIntoView) el.scrollIntoView({ behavior: "smooth", block: "center" }); };
  const go = async (payload) => {
    setBusy(true); setErr("");
    try { const r = await call("clockAdmin", identity)({ monday, ...payload }); const x = r && r.data; if (x && x.ok) { setD(x); setMonday(x.monday); } else setErr((x && x.err) || "Couldn't load."); }
    catch (e) { setErr((e && e.message) || "Couldn't load."); }
    finally { setBusy(false); }
  };
  useEffect(() => { if (open && !d) go({ action: "list" }); }, [open]);
  const shift = (n) => { const [y, m, dd] = monday.split("-").map(Number); const t = new Date(Date.UTC(y, m - 1, dd + n * 7, 12)); const iso = t.toISOString().slice(0, 10); setMonday(iso); go({ action: "list", monday: iso }); };
  const team = (d && d.team) || [];
  const loadCcs = (jobNo) => call("clockAdmin", identity)({ action: "costCenters", jobNo }).then(r => (r && r.data && r.data.costCenters) || []);
  const edit = async (payload) => { await go(payload); setEd(""); };
  const lnk = { border: "none", background: "none", color: K.blue, fontFamily: "inherit", fontSize: 13.5, fontWeight: 700, cursor: "pointer", minHeight: 36, padding: "0 4px" };
  return (
    <section style={card} aria-label="Clock-in test, office view">
      <button type="button" onClick={() => setOpen(o => !o)} aria-expanded={open} style={{ all: "unset", cursor: "pointer", display: "flex", justifyContent: "space-between", width: "100%", minHeight: 32, alignItems: "center" }}>
        <b style={{ fontSize: 16 }}>Clock-in test <span style={{ ...chip, background: K.slateBg, color: K.slate, marginLeft: 4 }}>Office</span></b>
        <span style={{ fontSize: 13, color: K.dim }}>{open ? "Hide" : "Show"}</span>
      </button>
      {open ? <div style={{ marginTop: 10, display: "grid", gap: 12 }}>
        {err ? <div role="alert" style={{ color: K.red, fontSize: 14 }}>{err}</div> : null}
        {!d ? <span style={{ fontSize: 14, color: K.dim }}>{busy ? "Loading…" : ""}</span> : <>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <button type="button" aria-label="Week before" style={{ ...btn(), minHeight: 40, padding: "0 12px" }} disabled={busy} onClick={() => shift(-1)}>‹</button>
            <b style={{ flex: 1, textAlign: "center", fontSize: 15 }}>Week of {md(d.monday)}</b>
            <button type="button" aria-label="Week after" style={{ ...btn(), minHeight: 40, padding: "0 12px" }} disabled={busy} onClick={() => shift(1)}>›</button>
            <button type="button" style={{ ...btn(), minHeight: 40, fontSize: 14 }} disabled={busy} onClick={() => go({ action: "list" })}>Refresh</button>
            <button type="button" style={{ ...btn("blue"), minHeight: 40, fontSize: 14 }} disabled={busy || !d.people.length} onClick={() => downloadCsv(`timesheets-week-of-${d.monday}.csv`, timesheetCsv(d, jobs))}>Download timesheets</button>
          </div>
          <WeekGrid d={d} onPick={jump} />
          {d.people.map(p => <div key={p.uid} style={{ border: `1px solid ${K.line}`, borderRadius: 12, padding: 12 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
              <b style={{ fontSize: 15 }}>{p.name}</b>
              <span style={{ fontSize: 14 }}><b>{hrs(p.week.totalMinutes)} h</b>{p.week.overtimeMinutes ? <span style={{ color: K.blue }}> · {hrs(p.week.overtimeMinutes)} h past 40 at 1.5x</span> : null}</span>
            </div>
            <WeekBar w={p.week} />
            <div style={{ fontSize: 13, color: K.dim }}>{hm(p.week.regularMinutes != null ? p.week.regularMinutes : Math.min(p.week.totalMinutes, 2400))} regular{p.week.overtimeMinutes ? ` · ${hm(p.week.overtimeMinutes)} at 1.5x · ${crossLine(p.week)}` : ""}</div>
            <ByJob w={p.week} />
            <Timesheet p={p} jobs={jobs} />
            <div style={{ fontSize: 13.5, fontWeight: 700, marginTop: 10 }}>Day by day (fix times here)</div>
            {p.days.filter(x => x.clockOn || (x.officeEdited && x.officeEdited.cleared) || (x.blocks || []).length).map(x => { const k = (w) => `${p.uid}|${x.day}|${w}`; return <div key={x.day} id={`ci-${p.uid}-${x.day}`} style={{ marginTop: 8, scrollMarginTop: 80 }}>
              <div style={{ fontSize: 13.5, fontWeight: 700, display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>{wd(x.day)} {md(x.day)} · {x.clockOn || x.blocks.length ? `${hm(x.workedMinutes)} on jobs${x.lunchMinutes ? `, ${x.lunchMinutes}m lunch` : ""}` : `deleted by ${x.officeEdited.by}`}
                {x.clockOn || x.blocks.length ? <button type="button" style={{ ...lnk, color: K.red }} onClick={() => setEd(ed === k("clear") ? "" : k("clear"))}>Delete day</button> : null}</div>
              {(x.flags || []).length ? <div style={{ display: "flex", flexWrap: "wrap", gap: 4, paddingLeft: 10, margin: "2px 0" }}>{x.flags.map(f => <span key={f.k} style={flagChip(f.k)}>{f.t}</span>)}</div> : null}
              <HqDayNote hq={x.hq} />
              {ed === k("clear") ? <ClearDay busy={busy} onCancel={() => setEd("")} onClear={(why) => edit({ action: "clearDay", person: p.uid, day: x.day, why })} /> : null}
              <div style={{ fontSize: 13.5, paddingLeft: 10, display: "flex", flexWrap: "wrap", alignItems: "center", gap: 4 }}>
                On {tm(x.clockOn)}<button type="button" style={lnk} onClick={() => setEd(k("clockOn"))}>Edit</button>
                · {x.clockOff ? `Off ${tm(x.clockOff)}` : "Still clocked on"}<button type="button" style={lnk} onClick={() => setEd(k("clockOff"))}>Edit</button>
              </div>
              {ed === k("clockOn") || ed === k("clockOff") ? <BlockEditor kind={ed.endsWith("clockOn") ? "clockOn" : "clockOff"} at={ed.endsWith("clockOn") ? x.clockOn : x.clockOff} office busy={busy} onCancel={() => setEd("")}
                onSave={(v) => edit({ action: "setClock", person: p.uid, day: x.day, which: ed.endsWith("clockOn") ? "clockOn" : "clockOff", ...v })} /> : null}
              {x.blocks.map(b => ed === k(b.id) ? <BlockEditor key={b.id} kind="block" block={b} jobs={jobs} office busy={busy} loadCcs={loadCcs} weekMinutes={p.week.totalMinutes} onCancel={() => setEd("")}
                  onSave={(v) => edit({ action: "editBlock", person: p.uid, day: x.day, id: b.id, ...v })} onDelete={(why) => edit({ action: "deleteBlock", person: p.uid, day: x.day, id: b.id, why })} />
                : <div key={b.id} style={{ fontSize: 13.5, color: K.ink, paddingLeft: 10 }}>
                {tm(b.start)} – {b.end ? tm(b.end) : "now"} · {label(b)}{b.kind === "job" ? ` · ${b.ccName}` : ""} · {hm(b.minutes)}<OtBlockNote w={p.week} b={b} />{b.filled ? " (filled at clock off)" : ""}{b.edited ? ` (edited by ${b.edited.by})` : ""}
                <button type="button" style={lnk} onClick={() => setEd(k(b.id))}>Edit</button>
                {b.note ? <div style={{ color: K.dim, paddingLeft: 10 }}>{b.note}</div> : null}
              </div>)}
              {(x.log || []).length ? <details style={{ paddingLeft: 10, fontSize: 12.5, color: K.dim }}><summary style={{ cursor: "pointer" }}>Changes ({x.log.length})</summary>
                {x.log.map((l, i) => <div key={i}>{tm(l.at)} · {l.by}: {l.what.replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, m => tm(m))}{l.note ? ` · "${l.note}"` : ""}</div>)}</details> : null}
              {x.gaps && x.gaps.length ? <div style={{ fontSize: 13, color: K.dim, paddingLeft: 10 }}>Not on anything: {x.gaps.map(g => `${tm(g.start)}–${tm(g.end)}`).join(", ")}</div> : null}
            </div>; })}
            {!p.days.some(x => x.clockOn) ? <div style={{ fontSize: 13.5, color: K.dim, marginTop: 6 }}>No clock-ins this week.</div> : null}
            <div style={{ marginTop: 10, display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              {p.week.approvedAt ? <span style={{ fontSize: 14, color: K.blue, fontWeight: 700 }}>Approved by {p.week.approvedBy}</span>
                : <>{p.week.closed ? <span style={{ fontSize: 13.5, color: K.dim }}>Week done Sunday night</span> : <span style={{ fontSize: 13.5, color: K.dim }}>Week still open, goes in Sunday night</span>}
                  <button type="button" style={{ ...btn("blue"), minHeight: 40, fontSize: 14 }} disabled={busy} onClick={() => go({ action: "approve", person: p.uid })}>Approve week</button></>}
            </div>
          </div>)}
          <HqPanel identity={identity} call={call} people={d.people} onSent={() => go({ action: "list" })} />
          <LockSettings lock={d.lock} form={lockForm} setForm={setLockForm} busy={busy} onSave={(l) => { go({ action: "setLock", lock: l }); setLockForm(null); }} />
          <div style={{ display: "grid", gap: 8 }}>
            <b style={{ fontSize: 14 }}>Testers</b>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {d.testers.map(id => { const u = team.find(x => x.id === id); return <span key={id} style={{ ...chip, display: "inline-flex", alignItems: "center", gap: 6, padding: "4px 4px 4px 10px" }}>{u ? u.name : id}
                {d.testers.length > 1 ? <button type="button" aria-label={`Remove ${u ? u.name : id}`} style={{ border: "none", background: "none", color: K.blue, cursor: "pointer", fontSize: 16, minWidth: 28, minHeight: 28 }} disabled={busy} onClick={() => go({ action: "setTesters", testers: d.testers.filter(x => x !== id) })}>×</button> : null}</span>; })}
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <select value={add} onChange={e => setAdd(e.target.value)} aria-label="Add a tester" style={{ flex: 1, minWidth: 0, fontFamily: "inherit", fontSize: 16, minHeight: 44, borderRadius: 10, border: "1px solid #CDD3DB", padding: "0 10px", background: "#fff", color: K.ink }}>
                <option value="">Add a tester…</option>
                {team.filter(u => !d.testers.includes(u.id)).map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
              </select>
              <button type="button" style={{ ...btn("blue"), minHeight: 44, fontSize: 14 }} disabled={!add || busy} onClick={() => { go({ action: "setTesters", testers: d.testers.concat([add]) }); setAdd(""); }}>Add</button>
            </div>
            <span style={{ fontSize: 12.5, color: K.dim }}>Only testers see Clock in on My Day. Nothing here goes to Simpro.</span>
          </div>
        </>}
      </div> : null}
    </section>
  );
}
