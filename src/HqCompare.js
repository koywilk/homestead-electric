// HqCompare.js — "HQ check": HQ's job costs, POs, invoices and crew schedule next to Simpro's (SW v820, Koy 2026-12-28).
// Read-only. Owners and admins only: the card shows only for Koy or admin access, and the hqRead callable refuses
// everyone else on the server (live PIN), so the numbers never reach anyone else. Nothing is saved.
// Josh, 2026-12-28: "HQ doesn't send actual labor cost or margin. Some of the invoiced percentages are still
// estimates, so don't start finish plans from HQ's numbers yet." Simpro stays the source of truth.
import React, { useState } from "react";

const K = { blue: "#2F5BD9", navy: "#14213D", ink: "#1B1F24", dim: "#5E6670", line: "#E1E4E9", soft: "#EAF0FC", slate: "#56657A", slateBg: "#E8ECF2", red: "#C62828" };
const card = { background: "#fff", border: `1px solid ${K.line}`, borderRadius: 14, padding: "14px 16px", marginBottom: 12 };
const chip = { display: "inline-block", background: K.soft, color: K.blue, borderRadius: 6, padding: "2px 8px", fontSize: 12.5, fontWeight: 700 };
const btn = (blue) => ({ minHeight: 44, borderRadius: 12, fontFamily: "inherit", fontSize: 14, fontWeight: 700, cursor: "pointer", padding: "0 14px",
  border: blue ? "none" : "1.5px solid #CDD3DB", background: blue ? K.blue : "#fff", color: blue ? "#fff" : K.ink });
const inp = { fontFamily: "inherit", fontSize: 16, minHeight: 44, borderRadius: 10, border: "1px solid #CDD3DB", padding: "0 10px", background: "#fff", color: K.ink, boxSizing: "border-box" };
const th = { textAlign: "left", fontSize: 12, color: K.dim, fontWeight: 700, padding: "4px 6px", borderBottom: `1px solid ${K.line}`, whiteSpace: "nowrap" };
const td = { fontSize: 13, padding: "4px 6px", borderBottom: `1px solid ${K.line}`, verticalAlign: "top" };
const money = (v) => v == null ? "–" : `$${Math.round(Number(v)).toLocaleString("en-US")}`;
const hrs = (v) => v == null ? "–" : `${Math.round(Number(v) * 10) / 10}`;
const pct = (v) => v == null ? "–" : `${Math.round(Number(v))}%`;
const MATCH = { both: "In both", "simpro-only": "Simpro only", "hq-only": "HQ only" };
const LIST_NAMES = { costs: "Job costs", pos: "Purchase orders", invoices: "Invoices", schedule: "Crew schedule" };

export const canSeeHq = (identity, accessOf) => !!identity && (identity.id === "koy" || accessOf(identity) === "admin");

function Pair({ s, h, fmt, differs }) {
  return <span><span>{fmt(s)}</span><span style={{ color: K.dim }}> / </span><span style={differs ? { color: K.blue, fontWeight: 800 } : null}>{fmt(h)}</span></span>;
}
function Table({ head, children }) {
  return <div style={{ overflowX: "auto" }}><table style={{ borderCollapse: "collapse", width: "100%" }}><thead><tr>{head.map(h => <th key={h} style={th}>{h}</th>)}</tr></thead><tbody>{children}</tbody></table></div>;
}
const status = (st) => !st ? null : st.ok ? (st.more ? " (more pages HQ didn't send yet)" : "") : ` · HQ: ${st.err}`;

export function HqCompare({ identity, call, jobs = [] }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [check, setCheck] = useState(null);
  const [no, setNo] = useState("");
  const [d, setD] = useState(null);
  const run = async (payload, after) => {
    setBusy(true); setErr("");
    try { const r = await call("hqRead", identity)(payload); const x = r && r.data; if (x && x.ok) after(x); else setErr((x && x.err) || "Couldn't read HQ."); }
    catch (e) { setErr((e && e.message) || "Couldn't read HQ."); }
    finally { setBusy(false); }
  };
  const jobName = (n) => { const j = jobs.find(x => x && String(x.simproNo || "") === String(n)); return j ? j.name || "" : ""; };
  const picks = jobs.filter(j => j && j.simproNo && !j.archived && !j.deleted && j.type !== "quote").slice(0, 400);
  const diffN = d ? d.costs.filter(r => r.diffs.length).length : 0;
  return <section style={card} aria-label="HQ check, owners and admins">
    <button type="button" onClick={() => setOpen(o => !o)} aria-expanded={open} style={{ all: "unset", cursor: "pointer", display: "flex", justifyContent: "space-between", width: "100%", minHeight: 32, alignItems: "center" }}>
      <b style={{ fontSize: 16 }}>HQ check <span style={{ ...chip, background: K.slateBg, color: K.slate, marginLeft: 4 }}>Owners and admins</span></b>
      <span style={{ fontSize: 13, color: K.dim }}>{open ? "Hide" : "Show"}</span>
    </button>
    {open ? <div style={{ marginTop: 10, display: "grid", gap: 12 }}>
      <span style={{ fontSize: 13, color: K.dim }}>HQ's numbers next to Simpro's, read only. Simpro stays the source of truth: Job Costs, Margin Watch, finish plans, PO pickups and the crew schedule all keep reading Simpro.</span>
      {err ? <div role="alert" style={{ color: K.red, fontSize: 14 }}>{err}</div> : null}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <input list="hq-jobs" value={no} onChange={e => setNo(e.target.value.replace(/\D/g, "").slice(0, 8))} placeholder="Job number" inputMode="numeric" aria-label="Job number" style={{ ...inp, width: 140 }} />
        <datalist id="hq-jobs">{picks.map(j => <option key={j.id || j.simproNo} value={j.simproNo}>{j.name}</option>)}</datalist>
        <button type="button" style={btn(true)} disabled={!no || busy} onClick={() => run({ action: "job", jobNo: no }, setD)}>Compare</button>
        <button type="button" style={btn(false)} disabled={busy} onClick={() => run({ action: "check" }, setCheck)}>Check HQ's lists</button>
      </div>
      {busy ? <span style={{ fontSize: 13.5, color: K.dim }}>Reading HQ and Simpro…</span> : null}
      {check ? <div style={{ display: "grid", gap: 4 }}>
        <b style={{ fontSize: 14 }}>What HQ sends</b>
        {Object.entries(check.lists).map(([k, v]) => <details key={k} style={{ fontSize: 13 }}>
          <summary style={{ cursor: "pointer", minHeight: 28 }}>{LIST_NAMES[k]}: {v.ok ? `${v.rows} rows${v.more ? ", more pages not read" : ""}` : v.err}</summary>
          {v.ok ? <div style={{ color: K.dim, paddingLeft: 12 }}>Fields: {(v.keys || []).join(", ") || "none"}{(v.notTaken || []).length ? <div>Not taken from HQ: {v.notTaken.join(", ")}</div> : null}</div> : null}
        </details>)}
      </div> : null}
      {d ? <div style={{ display: "grid", gap: 14 }}>
        <b style={{ fontSize: 15 }}>#{d.jobNo} {jobName(d.jobNo)}</b>
        <div style={{ fontSize: 12.5, color: K.dim }}>Each cell reads Simpro / HQ. Blue = they don't match. Simpro's hours and material are from the last Job Costs pull{d.simproPulledAt ? ` (${new Date(d.simproPulledAt).toLocaleString("en-US", { timeZone: "America/Denver", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })})` : ""}.</div>
        <div style={{ display: "grid", gap: 6 }}>
          <b style={{ fontSize: 14 }}>Cost centers{diffN ? <span style={{ ...chip, marginLeft: 6 }}>{diffN} differ</span> : null}<span style={{ fontWeight: 400, fontSize: 12.5, color: K.dim }}>{status(d.hq.costs)}</span></b>
          <div style={{ fontSize: 13 }}><b>Labor cost and margin:</b> Not sent by HQ. Job Costs keeps Simpro's.</div>
          <Table head={["Cost center", "Bid hours", "Hours used", "Bid material", "Material spent", "Sell", "Invoiced %", ""]}>
            {d.costs.map((r, i) => { const s = r.simpro || {}, h = r.hq || {}, df = (x) => r.diffs.includes(x); return <tr key={i}>
              <td style={td}>{r.name}{r.section ? <div style={{ color: K.dim, fontSize: 12 }}>{r.section}</div> : null}</td>
              <td style={td}><Pair s={s.hrsEst} h={h.hrsEst} fmt={hrs} differs={df("Bid hours")} /></td>
              <td style={td}><Pair s={s.hrsUsed} h={h.hrsUsed} fmt={hrs} differs={df("Hours used")} /></td>
              <td style={td}><Pair s={s.matEst} h={h.matEst} fmt={money} differs={df("Bid material")} /></td>
              <td style={td}><Pair s={s.matAct} h={h.matAct} fmt={money} differs={df("Material spent")} /></td>
              <td style={td}><Pair s={s.sell} h={h.sell} fmt={money} differs={df("Sell")} /></td>
              <td style={td}><Pair s={s.invoicedPct} h={h.invoicedPct} fmt={pct} differs={df("Invoiced %")} />{r.hq && h.invoicedPct != null ? <div style={{ color: K.dim, fontSize: 12 }}>HQ's is an estimate</div> : null}</td>
              <td style={{ ...td, color: K.dim, whiteSpace: "nowrap" }}>{MATCH[r.match]}</td>
            </tr>; })}
          </Table>
          <span style={{ fontSize: 12.5, color: K.dim }}>Finish plans still start from Simpro's invoiced %, never HQ's.</span>
        </div>
        <div style={{ display: "grid", gap: 6 }}>
          <b style={{ fontSize: 14 }}>Purchase orders<span style={{ fontWeight: 400, fontSize: 12.5, color: K.dim }}>{status(d.hq.pos)}</span></b>
          {d.pos.length ? <Table head={["PO", "Vendor", "Simpro", "HQ", ""]}>{d.pos.map((r, i) => <tr key={i}>
            <td style={td}>{r.number}</td><td style={td}>{(r.simpro && r.simpro.vendor) || (r.hq && r.hq.vendor) || ""}</td>
            <td style={td}>{r.simpro ? `${r.simpro.stage}${r.simpro.date ? ` · ${r.simpro.date}` : ""}` : "–"}</td>
            <td style={td}>{r.hq ? `${r.hq.status || "–"}${r.hq.total != null ? ` · ${money(r.hq.total)}` : ""}` : "–"}</td>
            <td style={{ ...td, color: K.dim }}>{MATCH[r.match]}</td></tr>)}</Table> : <span style={{ fontSize: 13, color: K.dim }}>No POs on this job in either.</span>}
        </div>
        <div style={{ display: "grid", gap: 6 }}>
          <b style={{ fontSize: 14 }}>Invoices in HQ<span style={{ fontWeight: 400, fontSize: 12.5, color: K.dim }}>{status(d.hq.invoices)}</span></b>
          {d.invoices.length ? <Table head={["Invoice", "Date", "Total", "Percent", "Status"]}>{d.invoices.map((r, i) => <tr key={i}>
            <td style={td}>{r.number || r.id}</td><td style={td}>{r.date || "–"}</td><td style={td}>{money(r.total)}</td>
            <td style={td}>{r.percent != null ? `${pct(r.percent)} (estimate)` : "–"}</td><td style={td}>{r.status || "–"}</td></tr>)}</Table> : <span style={{ fontSize: 13, color: K.dim }}>None in HQ for this job.</span>}
        </div>
        <div style={{ display: "grid", gap: 6 }}>
          <b style={{ fontSize: 14 }}>Crew schedule, {d.from} to {d.to}<span style={{ fontWeight: 400, fontSize: 12.5, color: K.dim }}>{status(d.hq.schedule)}</span></b>
          {d.schedule.length ? <Table head={["Day", "Who", "Simpro", "HQ", ""]}>{d.schedule.map((r, i) => <tr key={i}>
            <td style={td}>{r.date}</td><td style={td}>{r.staffName || "–"}</td>
            <td style={td}>{r.simpro ? `${r.simpro.start}–${r.simpro.end}` : "–"}</td>
            <td style={{ ...td, ...(r.diff ? { color: K.blue, fontWeight: 800 } : null) }}>{r.hq ? `${r.hq.start || "?"}–${r.hq.end || "?"}` : "–"}</td>
            <td style={{ ...td, color: K.dim }}>{MATCH[r.match]}</td></tr>)}</Table> : <span style={{ fontSize: 13, color: K.dim }}>Nobody booked on this job in these days in either.</span>}
        </div>
      </div> : null}
    </div> : null}
  </section>;
}
