// AppTime.js — the dashboard's App time view (SW v787, Koy 2026-12-10: "Just track what the usage
// of the Fieldink and Command Center apps is. Admins only see it.").
// Reads usageAdmin (admin PIN + admin access; foremen and managers are refused by the server and
// the tab is hidden from them and in Foreman view). One week at a time: each person's open and
// touch time in Command Center and FieldInk, then a person's days with each sitting drawn on the
// day and where the minutes went. Read only; nothing here writes anything.
import React, { useEffect, useMemo, useState } from "react";

const TZ = "America/Denver";
const B = { navy: "#14213D", blue: "#2F5BD9", sky: "#7FA0EA", soft: "#EAF0FC", line: "#E1E4E9", dim: "#56657A", ink: "#1B1F24" };
const ymdOf = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
const addDays = (ymd, n) => { const [y, m, d] = ymd.split("-").map(Number); const t = new Date(Date.UTC(y, m - 1, d + n)); return t.toISOString().slice(0, 10); };
const mondayOf = (ymd) => { const [y, m, d] = ymd.split("-").map(Number); const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); return addDays(ymd, -((wd + 6) % 7)); };
const dayLabel = (ymd) => { const [y, m, d] = ymd.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" }); };
export const hm = (ms) => { const m = Math.round((ms || 0) / 60000); if (!m) return ms > 0 ? "<1m" : "0m"; const h = Math.floor(m / 60); return h ? `${h}h ${String(m % 60).padStart(2, "0")}m` : `${m}m`; };
const clock = (ms) => new Date(ms).toLocaleTimeString("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit" });
const hourOf = (ms) => { const p = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(ms)).split(":").map(Number); return p[0] + p[1] / 60; };

// Per person for the week: totals by app, days used, top place; people with nothing still listed.
export function weekRows(days, roster) {
  const by = {};
  const row = (uid, name) => by[uid] || (by[uid] = { uid, name, cc: 0, fi: 0, touch: 0, days: new Set(), places: {}, claimed: false });
  (roster || []).forEach(r => row(r.uid, r.name));
  (days || []).forEach(d => {
    const r = row(d.uid, d.name || d.uid);
    if (d.claimed) r.claimed = true;
    r.cc += d.apps.cc.o; r.fi += d.apps.fi.o; r.touch += d.apps.cc.t + d.apps.fi.t;
    if (d.apps.cc.o + d.apps.fi.o > 0) r.days.add(d.ymd);
    d.places.forEach(p => { const k = (p.app === "fi" ? "FieldInk · " : "") + p.place; r.places[k] = (r.places[k] || 0) + p.o; });
  });
  return Object.values(by).map(r => {
    const top = Object.keys(r.places).sort((a, b) => r.places[b] - r.places[a])[0] || "";
    return { ...r, open: r.cc + r.fi, nDays: r.days.size, perDay: r.days.size ? (r.cc + r.fi) / r.days.size : 0, top };
  });
}

const COLS = [["name", "Person"], ["open", "Open"], ["cc", "Command Center"], ["fi", "FieldInk"], ["touch", "Touch"], ["nDays", "Days used"], ["perDay", "Per day used"], ["top", "Most time in"]];

function DayBar({ sessions }) {
  const pct = (h) => Math.max(0, Math.min(100, (h - 5) / 17 * 100));
  return (
    <div style={{ position: "relative", height: 46 }}>
      <div style={{ position: "absolute", left: 0, right: 0, top: 0, height: 26, background: "#F7F9FC", border: `1px solid ${B.line}`, borderRadius: 6 }}>
        {[7, 12, 17].map(h => <div key={h} style={{ position: "absolute", top: 0, bottom: 0, left: pct(h) + "%", width: 1, background: B.line }} />)}
        {sessions.map((s, i) => {
          const a = hourOf(s.s), z = Math.max(hourOf(s.e), a + 0.05);
          return <div key={i} title={`${s.app === "fi" ? "FieldInk" : "Command Center"} · ${clock(s.s)} to ${clock(s.e)} · open ${hm(s.o)}, touch ${hm(s.t)}`}
            style={{ position: "absolute", top: 4, bottom: 4, left: pct(a) + "%", width: Math.max(pct(z) - pct(a), 0.5) + "%", background: s.app === "fi" ? B.sky : B.blue, borderRadius: 3 }} />;
        })}
      </div>
      {[[6, "6a"], [9, "9a"], [12, "12p"], [15, "3p"], [18, "6p"], [21, "9p"]].map(([h, l]) =>
        <div key={l} style={{ position: "absolute", top: 30, left: pct(h) + "%", transform: "translateX(-50%)", fontSize: 11, color: B.dim }}>{l}</div>)}
    </div>
  );
}

function PersonWeek({ person, days, week, onBack }) {
  const mine = days.filter(d => d.uid === person.uid).sort((a, b) => a.ymd.localeCompare(b.ymd));
  const [pick, setPick] = useState(mine.length ? mine[mine.length - 1].ymd : "");
  const sel = mine.find(d => d.ymd === pick);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12, minWidth: 0 }}>
      <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
        <button type="button" className="od-btn" style={{ background: "transparent", color: "inherit" }} onClick={onBack}>All people</button>
        <h3 style={{ margin: 0, fontSize: 17, flex: 1, minWidth: 0 }}>{person.name} · week of {dayLabel(week)}</h3>
        <span style={{ fontSize: 13, color: B.dim }}>Open {hm(person.open)} · touch {hm(person.touch)}</span>
      </div>
      {!mine.length ? <div className="od-empty">No time in either app this week.</div> : null}
      {mine.map(d => {
        const o = d.apps.cc.o + d.apps.fi.o, t = d.apps.cc.t + d.apps.fi.t;
        const first = d.sessions[0], last = d.sessions[d.sessions.length - 1];
        return (
          <button type="button" key={d.ymd} onClick={() => setPick(d.ymd)}
            style={{ textAlign: "left", font: "inherit", color: "inherit", background: d.ymd === pick ? B.soft : "var(--pan, #fff)", border: `1px solid ${d.ymd === pick ? "#C7D5F5" : B.line}`, borderRadius: 12, padding: "10px 12px", cursor: "pointer", display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "baseline" }}>
              <b style={{ fontSize: 14, minWidth: 110 }}>{dayLabel(d.ymd)}</b>
              <span style={{ fontSize: 13 }}>Open <b>{hm(o)}</b> · touch {hm(t)}</span>
              <span style={{ fontSize: 13, color: B.dim }}>CC {hm(d.apps.cc.o)} · FieldInk {hm(d.apps.fi.o)} · {d.sessions.length} sitting{d.sessions.length === 1 ? "" : "s"}{first ? ` · first ${clock(first.s)}, last ${clock(last.e)}` : ""}</span>
            </div>
            <DayBar sessions={d.sessions} />
          </button>
        );
      })}
      {sel ? (
        <div style={{ border: `1px solid ${B.line}`, borderRadius: 12, padding: "10px 12px" }}>
          <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 8 }}>Where the time went · {dayLabel(sel.ymd)}</div>
          {sel.places.length ? sel.places.map((p, i) => {
            const max = sel.places[0].o || 1;
            return (
              <div key={i} style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) auto", gap: "3px 12px", marginBottom: 8 }}>
                <span style={{ fontSize: 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{p.app === "fi" ? "FieldInk · " : ""}{p.place}</span>
                <span style={{ fontSize: 13, fontVariantNumeric: "tabular-nums" }}>{hm(p.o)} <span style={{ color: B.dim }}>({hm(p.t)} touch)</span></span>
                <div style={{ gridColumn: "1 / span 2", height: 6, background: B.soft, borderRadius: 3 }}><div style={{ height: 6, width: Math.max(2, p.o / max * 100) + "%", background: p.app === "fi" ? B.sky : B.blue, borderRadius: 3 }} /></div>
              </div>
            );
          }) : <div style={{ fontSize: 13, color: B.dim }}>Nothing recorded.</div>}
        </div>
      ) : null}
    </div>
  );
}

export function AppTime({ identity, call }) {
  const [week, setWeek] = useState(() => mondayOf(ymdOf(new Date())));
  const [d, setD] = useState(undefined);
  const [err, setErr] = useState("");
  const [sort, setSort] = useState(["open", -1]);
  const [crew, setCrew] = useState("");
  const [person, setPerson] = useState(null);
  useEffect(() => {
    let live = true;
    setD(undefined); setErr("");
    call("usageAdmin", identity)({ from: week, to: addDays(week, 6) }).then(r => { if (live) setD(r && r.data && r.data.ok ? r.data : null); },
      (e) => { if (!live) return; setD(null); setErr(e && /admin/i.test(String(e.message)) ? "App time is for admins only." : "Couldn't load app time. Check your signal."); });
    return () => { live = false; };
  }, [week]);   // eslint-disable-line
  const rows = useMemo(() => {
    if (!d) return [];
    let r = weekRows(d.days, d.roster);
    if (crew) { const ids = new Set(d.roster.filter(x => x.uid === crew || x.foremanId === crew).map(x => x.uid)); r = r.filter(x => ids.has(x.uid)); }
    const [k, dir] = sort;
    return r.sort((a, b) => (typeof a[k] === "number" ? a[k] - b[k] : String(a[k]).localeCompare(String(b[k]))) * dir);
  }, [d, sort, crew]);
  const thisWeek = mondayOf(ymdOf(new Date()));
  const foremen = d ? d.roster.filter(x => /foreman/i.test(x.title) && !/jr/i.test(x.title)) : [];
  const nav = (
    <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
      <button type="button" className="od-btn" style={{ background: "transparent", color: "inherit" }} onClick={() => { setPerson(null); setWeek(addDays(week, -7)); }}>Previous week</button>
      <span style={{ fontSize: 14, fontWeight: 600 }}>{dayLabel(week)} to {dayLabel(addDays(week, 6))}</span>
      <button type="button" className="od-btn" style={{ background: "transparent", color: "inherit" }} disabled={week >= thisWeek} onClick={() => { setPerson(null); setWeek(addDays(week, 7)); }}>Next week</button>
    </div>
  );
  if (d === undefined) return <div className="od-pad">{nav}<div className="od-empty" style={{ marginTop: 10 }}>Loading app time…</div></div>;
  if (!d) return <div className="od-pad">{nav}<div className="od-empty" role="alert" style={{ marginTop: 10 }}>{err || "Couldn't load app time."}</div></div>;
  if (person) return <div className="od-pad"><PersonWeek person={person} days={d.days} week={week} onBack={() => setPerson(null)} /></div>;
  const totOpen = rows.reduce((a, r) => a + r.open, 0), totTouch = rows.reduce((a, r) => a + r.touch, 0), used = rows.filter(r => r.open > 0).length;
  const tile = (v, l) => <div style={{ border: `1px solid ${B.line}`, borderRadius: 12, padding: "10px 12px", minWidth: 0 }}><div style={{ fontSize: 22, fontWeight: 800, color: B.navy, fontVariantNumeric: "tabular-nums" }}>{v}</div><div style={{ fontSize: 12, color: B.dim }}>{l}</div></div>;
  const th = { textAlign: "left", fontSize: 11.5, padding: "8px", whiteSpace: "nowrap", cursor: "pointer", borderBottom: `1px solid ${B.line}`, background: "var(--pan, #fff)" };
  const td = { padding: "8px", fontSize: 13, whiteSpace: "nowrap", borderBottom: `1px solid ${B.line}`, fontVariantNumeric: "tabular-nums" };
  return (
    <div className="od-pad" style={{ display: "flex", flexDirection: "column", gap: 14, minWidth: 0 }}>
      <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
        <h3 style={{ margin: 0, fontSize: 17, flex: 1, minWidth: 0 }}>App time</h3>
        <label style={{ fontSize: 13, display: "flex", gap: 6, alignItems: "center" }}>Crew
          <select value={crew} onChange={e => setCrew(e.target.value)} style={{ font: "inherit", fontSize: 14, minHeight: 36, borderRadius: 8, border: `1px solid ${B.line}`, padding: "0 8px" }}>
            <option value="">Everyone</option>
            {foremen.map(f => <option key={f.uid} value={f.uid}>{f.name}'s crew</option>)}
          </select>
        </label>
      </div>
      {nav}
      <div style={{ fontSize: 12.5, color: B.dim }}>Open = the app on screen. Touch = a tap, scroll or pen stroke in the last 2 minutes. Only time inside Command Center and FieldInk is counted. Kept {d.keepDays} days.</div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill,minmax(150px,1fr))", gap: 8 }}>
        {tile(hm(totOpen), "open, everyone")}
        {tile(hm(totTouch), "touch, everyone")}
        {tile(used, "people who used an app")}
      </div>
      <div style={{ overflowX: "auto", border: `1px solid ${B.line}`, borderRadius: 12 }}>
        <table style={{ width: "100%", borderCollapse: "separate", borderSpacing: 0, minWidth: 820 }}>
          <thead><tr>{COLS.map(([k, l]) => <th key={k} scope="col" style={{ ...th, textAlign: k === "name" || k === "top" ? "left" : "right", color: sort[0] === k ? B.blue : undefined }}
            onClick={() => setSort(sort[0] === k ? [k, -sort[1]] : [k, k === "name" || k === "top" ? 1 : -1])}>{l}{sort[0] === k ? (sort[1] < 0 ? " ↓" : " ↑") : ""}</th>)}</tr></thead>
          <tbody>
            {rows.map(r => (
              <tr key={r.uid}>
                <th scope="row" style={{ ...td, textAlign: "left", fontWeight: 600 }}>
                  <button type="button" onClick={() => setPerson(r)} style={{ font: "inherit", fontWeight: 600, color: B.blue, background: "none", border: 0, padding: 0, cursor: "pointer" }}>{r.name}</button>
                  {r.claimed ? <span title="Name from a FieldInk profile on a shared iPad" style={{ fontSize: 11, color: B.dim, marginLeft: 6 }}>FieldInk name</span> : null}
                </th>
                <td style={{ ...td, textAlign: "right", fontWeight: 700 }}>{hm(r.open)}</td>
                <td style={{ ...td, textAlign: "right" }}>{hm(r.cc)}</td>
                <td style={{ ...td, textAlign: "right" }}>{hm(r.fi)}</td>
                <td style={{ ...td, textAlign: "right" }}>{hm(r.touch)}</td>
                <td style={{ ...td, textAlign: "right" }}>{r.nDays}</td>
                <td style={{ ...td, textAlign: "right" }}>{hm(r.perDay)}</td>
                <td style={{ ...td, maxWidth: 260, overflow: "hidden", textOverflow: "ellipsis" }}>{r.top}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
