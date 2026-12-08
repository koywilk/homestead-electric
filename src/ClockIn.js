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

export const CLOCK_TESTERS_DEFAULT = ["u_1773780761778"];   // Keegan Wilkinson
const K = { blue: "#2F5BD9", navy: "#14213D", ink: "#1B1F24", dim: "#5E6670", line: "#E1E4E9", soft: "#EAF0FC", softLine: "#C7D5F5", bg: "#F4F6F8", slate: "#56657A", slateBg: "#E8ECF2", red: "#C62828" };
const TZ = "America/Denver";
const tm = (iso) => { const d = new Date(iso); return isNaN(d) ? "" : d.toLocaleTimeString("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit" }); };
const hm = (m) => { const x = Math.max(0, Math.round(m || 0)); return `${Math.floor(x / 60)}h ${String(x % 60).padStart(2, "0")}m`; };
const hrs = (m) => (Math.round((m || 0) / 6) / 10).toFixed(1);
const wd = (day) => { const [y, mo, d] = String(day).split("-").map(Number); return new Date(y, mo - 1, d).toLocaleDateString("en-US", { weekday: "short" }); };
const md = (day) => { const [y, mo, d] = String(day).split("-").map(Number); return new Date(y, mo - 1, d).toLocaleDateString("en-US", { month: "short", day: "numeric" }); };
const clock12 = (hhmm) => { const m = /^(\d{1,2}):(\d{2})/.exec(String(hhmm || "")); if (!m) return ""; const h = +m[1]; return `${((h + 11) % 12) + 1}:${m[2]} ${h < 12 ? "AM" : "PM"}`; };
const jobNoOf = (j) => String((j && (j.simproNo || j.number || j.jobNumber)) || "").trim();
const label = (b) => b.kind === "activity" ? b.activity : `${b.jobNo}${b.jobName ? ` · ${b.jobName}` : ""}`;

const card = { background: "#fff", border: `1px solid ${K.line}`, borderRadius: 14, padding: "14px 16px", marginBottom: 12 };
const btn = (kind) => ({ minHeight: 48, borderRadius: 12, fontFamily: "inherit", fontSize: 16, fontWeight: 700, cursor: "pointer", padding: "0 16px",
  border: kind === "primary" ? "none" : kind === "dark" ? "none" : `1.5px solid ${kind === "blue" ? K.blue : "#CDD3DB"}`,
  background: kind === "primary" ? K.blue : kind === "dark" ? K.navy : "#fff", color: kind === "primary" || kind === "dark" ? "#fff" : kind === "blue" ? K.blue : K.ink });
const chip = { display: "inline-block", background: K.soft, color: K.blue, borderRadius: 6, padding: "2px 8px", fontSize: 12.5, fontWeight: 700 };

// ── The tester's card on My Day ──────────────────────────────────────────────
export function ClockInMyDay({ identity, call, jobs = [], readTesters }) {
  const uid = identity && identity.id;
  const [tester, setTester] = useState(false);
  const [st, setSt] = useState(null);          // server's get answer
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const [pick, setPick] = useState(null);      // { jobNo, jobName, ccs: null|[...], ccKey }
  const [other, setOther] = useState("");
  const [stopNote, setStopNote] = useState(null);
  const [gaps, setGaps] = useState(null);
  const [fill, setFill] = useState("");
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
      if (action !== "costCenters") { setPick(null); setStopNote(null); setGaps(null); setOther(""); }
      if (["stop", "clockOff", "undoClockOff", "deleteBlock"].includes(action)) load();
      return d;
    } catch (e) { setErr((e && e.message) || "That didn't save. Try again."); return null; }
    finally { setBusy(""); }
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
    body = <button type="button" style={{ ...btn("primary"), width: "100%", minHeight: 60, fontSize: 19 }} disabled={!!busy} onClick={() => act("clockOn")}>{busy ? "Clocking on…" : "Clock on"}</button>;
  } else if (t.state === "done") {
    body = <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
      <span style={{ fontSize: 15 }}>Clocked off at <b>{tm(t.clockOff)}</b> · {hm(t.workedMinutes)} on jobs</span>
      <button type="button" style={{ ...btn(), minHeight: 44, fontSize: 14 }} disabled={!!busy} onClick={() => act("undoClockOff")}>Undo clock off</button></div>;
  } else if (run) {
    body = <div style={{ display: "grid", gap: 10 }}>
      <div style={{ textAlign: "center", padding: "6px 0" }}>
        <span style={{ ...chip, background: t.state === "paused" ? K.slateBg : K.blue, color: t.state === "paused" ? K.slate : "#fff" }}>{t.state === "paused" ? "Paused for lunch" : "Working"}</span>
        <div style={{ fontSize: 40, fontWeight: 800, color: K.navy, fontVariantNumeric: "tabular-nums", lineHeight: 1.2 }}>{hm(run.minutes)}</div>
        <div style={{ fontSize: 14, color: K.dim }}>{label(run)}{run.kind === "job" ? ` · ${run.ccName}` : ""} · since {tm(run.start)}</div>
      </div>
      {stopNote !== null ? <div style={{ display: "grid", gap: 8 }}>
        <label style={{ display: "grid", gap: 6, fontSize: 13, color: K.dim }}>Work note (optional)
          <textarea rows={2} value={stopNote} onChange={e => setStopNote(e.target.value)} style={{ fontFamily: "inherit", fontSize: 16, borderRadius: 10, border: "1px solid #CDD3DB", padding: "8px 10px", resize: "vertical" }} /></label>
        <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) minmax(0,2fr)", gap: 8 }}>
          <button type="button" style={btn()} onClick={() => setStopNote(null)}>Back</button>
          <button type="button" style={btn("dark")} disabled={!!busy} onClick={() => act("stop", { note: stopNote })}>{busy === "stop" ? "Stopping…" : "Stop and save"}</button>
        </div></div>
      : <div style={{ display: "grid", gridTemplateColumns: "repeat(2,minmax(0,1fr))", gap: 8 }}>
        {t.state === "paused"
          ? <button type="button" style={btn("primary")} disabled={!!busy} onClick={() => act("resume")}>Back to work</button>
          : <button type="button" style={btn()} disabled={!!busy} onClick={() => act("pause")}>Pause for lunch</button>}
        <button type="button" style={btn("dark")} disabled={!!busy} onClick={() => setStopNote("")}>Stop</button>
      </div>}
    </div>;
  } else {
    body = <div style={{ display: "grid", gap: 10 }}>
      <div style={{ fontSize: 14, color: K.blue, fontWeight: 700 }}>Clocked on at {tm(t.clockOn)}. Pick your job.</div>
      {pick ? pickBody : <>
        {st.booked == null ? <span style={{ fontSize: 13.5, color: K.dim }}>Couldn't read today's schedule from Simpro. Type the job number below.</span>
          : !booked.length ? <span style={{ fontSize: 13.5, color: K.dim }}>Nothing booked for you in Simpro today. Type the job number below.</span> : null}
        {booked.map(b => <button key={`${b.jobNo}-${b.ccId}`} type="button" onClick={() => choose(b.jobNo, nameOf[b.jobNo] || "", b.ccId)} disabled={!!busy}
          style={{ display: "flex", gap: 12, alignItems: "center", textAlign: "left", background: "#fff", border: `1px solid ${K.line}`, borderRadius: 12, padding: "10px 12px", cursor: "pointer", fontFamily: "inherit", color: K.ink }}>
          <span style={{ width: 70, flex: "none", fontWeight: 800, color: K.navy, fontSize: 15, lineHeight: 1.2 }}>{clock12(b.start)}<br /><span style={{ fontSize: 12, fontWeight: 500, color: K.dim }}>to {clock12(b.end)}</span></span>
          <span style={{ flex: 1, minWidth: 0 }}><b style={{ fontSize: 15 }}>{b.jobNo}{nameOf[b.jobNo] ? ` · ${nameOf[b.jobNo]}` : ""}</b><br /><span style={{ fontSize: 13, color: K.blue, fontWeight: 700 }}>Start work ›</span></span>
        </button>)}
        <div style={{ display: "flex", gap: 8 }}>
          <input value={other} onChange={e => setOther(e.target.value.replace(/\D/g, "").slice(0, 8))} inputMode="numeric" placeholder="Other job number" aria-label="Other job number"
            style={{ flex: 1, minWidth: 0, fontFamily: "inherit", fontSize: 16, minHeight: 46, borderRadius: 10, border: "1px solid #CDD3DB", padding: "0 10px" }} />
          <button type="button" style={btn("blue")} disabled={!other || !!busy} onClick={() => choose(other, nameOf[other] || "", 0)}>Pick</button>
        </div>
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
        <button type="button" style={{ ...btn("primary"), opacity: fill ? 1 : .5 }} disabled={!fill || !!busy} onClick={() => act("clockOff", { fill: JSON.parse(fill) })}>Record and clock off</button>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(2,minmax(0,1fr))", gap: 8 }}>
          <button type="button" style={{ ...btn(), fontSize: 14 }} onClick={() => setGaps(null)}>Don't clock off</button>
          <button type="button" style={{ ...btn(), fontSize: 14 }} disabled={!!busy} onClick={() => act("clockOff", { anyway: true })}>Clock off anyway</button>
        </div>
      </div> : !pick ? <button type="button" style={{ ...btn(), width: "100%" }} disabled={!!busy} onClick={() => act("clockOff")}>{busy === "clockOff" ? "Clocking off…" : "Clock off"}</button> : null}
    </div>;
  }

  const done = (t.blocks || []).filter(b => !b.running);
  const w = st.week;
  return (
    <section style={card} aria-label="Clock in (test)">
      {head}
      {body}
      {err ? <div role="alert" style={{ color: K.red, fontSize: 14, marginTop: 8 }}>{err}</div> : null}
      {done.length ? <div style={{ marginTop: 12, borderTop: `1px solid ${K.line}` }}>
        {done.map(b => <div key={b.id} style={{ display: "flex", gap: 10, alignItems: "baseline", padding: "8px 0", borderBottom: `1px solid ${K.line}`, fontSize: 14 }}>
          <span style={{ flex: "none", width: 118, whiteSpace: "nowrap", color: K.dim }}>{tm(b.start)} – {tm(b.end)}</span>
          <span style={{ flex: 1, minWidth: 0 }}>{label(b)}{b.kind === "job" ? <span style={{ color: K.dim }}> · {b.ccName}</span> : null}{b.lunchMinutes ? <span style={{ color: K.dim }}> · {b.lunchMinutes}m lunch</span> : null}</span>
          <b style={{ whiteSpace: "nowrap" }}>{hm(b.minutes)}</b>
        </div>)}
      </div> : null}
      {w ? <details style={{ marginTop: 10 }}>
        <summary style={{ cursor: "pointer", fontSize: 14, fontWeight: 700, minHeight: 32, display: "flex", alignItems: "center" }}>This week · {hrs(w.totalMinutes)} h{w.overtimeMinutes ? ` · ${hrs(w.overtimeMinutes)} h past 40 at 1.5x` : ""}</summary>
        <div style={{ display: "grid", gap: 4, padding: "6px 0" }}>
          {w.days.filter(d => d.workedMinutes || (st.bookedHours && st.bookedHours[d.day])).map(d => <div key={d.day} style={{ display: "flex", justifyContent: "space-between", fontSize: 14 }}>
            <span>{wd(d.day)} {md(d.day)}</span><span><b>{hrs(d.workedMinutes)} h</b>{st.bookedHours && st.bookedHours[d.day] ? <span style={{ color: K.dim }}> of {st.bookedHours[d.day]} booked</span> : null}</span></div>)}
        </div>
        {w.approvedAt ? <div style={{ fontSize: 14, color: K.blue, fontWeight: 700 }}>Approved by {w.approvedBy}</div>
          : w.sentAt ? <div style={{ fontSize: 14, color: K.dim }}>Sent to Justin {new Date(w.sentAt).toLocaleDateString("en-US", { weekday: "short" })} {tm(w.sentAt)}. Waiting on his OK.</div>
          : <button type="button" style={{ ...btn("primary"), width: "100%" }} disabled={!!busy || !w.totalMinutes} onClick={() => act("sendWeek")}>Send week to Justin</button>}
      </details> : null}
    </section>
  );
}

// ── The office's view (Koy, Justin) ──────────────────────────────────────────
export function ClockInAdmin({ identity, call }) {
  const [open, setOpen] = useState(false);
  const [d, setD] = useState(null);
  const [monday, setMonday] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [add, setAdd] = useState("");
  const go = async (payload) => {
    setBusy(true); setErr("");
    try { const r = await call("clockAdmin", identity)({ monday, ...payload }); const x = r && r.data; if (x && x.ok) { setD(x); setMonday(x.monday); } else setErr((x && x.err) || "Couldn't load."); }
    catch (e) { setErr((e && e.message) || "Couldn't load."); }
    finally { setBusy(false); }
  };
  useEffect(() => { if (open && !d) go({ action: "list" }); }, [open]);
  const shift = (n) => { const [y, m, dd] = monday.split("-").map(Number); const t = new Date(Date.UTC(y, m - 1, dd + n * 7, 12)); const iso = t.toISOString().slice(0, 10); setMonday(iso); go({ action: "list", monday: iso }); };
  const team = (d && d.team) || [];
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
          </div>
          {d.people.map(p => <div key={p.uid} style={{ border: `1px solid ${K.line}`, borderRadius: 12, padding: 12 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
              <b style={{ fontSize: 15 }}>{p.name}</b>
              <span style={{ fontSize: 14 }}><b>{hrs(p.week.totalMinutes)} h</b>{p.week.overtimeMinutes ? <span style={{ color: K.blue }}> · {hrs(p.week.overtimeMinutes)} h past 40 at 1.5x</span> : null}</span>
            </div>
            {p.days.filter(x => x.clockOn).map(x => <div key={x.day} style={{ marginTop: 8 }}>
              <div style={{ fontSize: 13.5, fontWeight: 700 }}>{wd(x.day)} {md(x.day)} · on {tm(x.clockOn)}{x.clockOff ? `, off ${tm(x.clockOff)}` : ", still clocked on"} · {hm(x.workedMinutes)} on jobs{x.lunchMinutes ? `, ${x.lunchMinutes}m lunch` : ""}</div>
              {x.blocks.map(b => <div key={b.id} style={{ fontSize: 13.5, color: K.ink, paddingLeft: 10 }}>
                {tm(b.start)} – {b.end ? tm(b.end) : "now"} · {label(b)}{b.kind === "job" ? ` · ${b.ccName}` : ""} · {hm(b.minutes)}{b.filled ? " (filled at clock off)" : ""}{b.note ? <div style={{ color: K.dim, paddingLeft: 10 }}>{b.note}</div> : null}
              </div>)}
              {x.gaps && x.gaps.length ? <div style={{ fontSize: 13, color: K.dim, paddingLeft: 10 }}>Not on anything: {x.gaps.map(g => `${tm(g.start)}–${tm(g.end)}`).join(", ")}</div> : null}
            </div>)}
            {!p.days.some(x => x.clockOn) ? <div style={{ fontSize: 13.5, color: K.dim, marginTop: 6 }}>No clock-ins this week.</div> : null}
            <div style={{ marginTop: 10, display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              {p.week.approvedAt ? <span style={{ fontSize: 14, color: K.blue, fontWeight: 700 }}>Approved by {p.week.approvedBy}</span>
                : <>{p.week.sentAt ? <span style={{ fontSize: 13.5, color: K.dim }}>Sent {wd(p.week.sentAt.slice(0, 10))} {tm(p.week.sentAt)}</span> : <span style={{ fontSize: 13.5, color: K.dim }}>Not sent yet</span>}
                  <button type="button" style={{ ...btn("blue"), minHeight: 40, fontSize: 14 }} disabled={busy} onClick={() => go({ action: "approve", person: p.uid })}>Approve week</button></>}
            </div>
          </div>)}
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
