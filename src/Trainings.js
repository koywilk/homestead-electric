// Trainings.js — the dashboard's Trainings tab (SW v752, Koy 2026-12-08: "make a new trainings tab i think").
// Every training in one list: title, one line on what it's for, and its link. Admins add or remove
// trainings here, so a new one needs no app update. Stored in settings/trainings { list, updatedAt,
// updatedBy } (settings is open to the app like the rest of the office settings). Until the doc
// exists, the six Koy started with show.
import React, { useEffect, useState } from "react";

export const TRAININGS_DEFAULT = [
  { id: "t_builder", title: "Builder training", desc: "For builders: how the whole GC portal and the live plan work.", url: "https://claude.ai/artifact/2koi9sNHBA5F5rbkeRpWS3", who: "Builders" },
  { id: "t_contractor", title: "Contractor live link tutorial", desc: "How a contractor or designer marks up a plan on their live link.", url: "https://claude.ai/artifact/2SD1NL2MPV3PKCYEx6vSk7", who: "Builders and designers" },
  { id: "t_gcportal", title: "GC portal tutorial", desc: "Step by step through the GC portal: jobs, questions, punch, change orders.", url: "https://claude.ai/artifact/RcFe3sGmimgoWNi1VkFyCd", who: "Builders" },
  { id: "t_markup", title: "Crew markup guide", desc: "How the crew marks up plans in FieldInk.", url: "https://claude.ai/artifact/8RJcPGsqFokQ3iTFBuvH41", who: "Crew" },
  { id: "t_admin", title: "Admin dashboard tutorial", desc: "A walk through the Command Center dashboard for the office.", url: "https://claude.ai/artifact/9sQJbd3zVfaun518nocfQC", who: "Office" },
  { id: "t_foreman", title: "Foreman dashboard tutorial", desc: "What foremen see on the dashboard and how to use it.", url: "https://claude.ai/artifact/SVedM4qAPUM4b3ayedZEh6", who: "Foremen" },
];
const K = { blue: "#2F5BD9", navy: "#14213D", ink: "#1B1F24", dim: "#5E6670", line: "#E1E4E9", soft: "#EAF0FC", red: "#C62828", bg: "#F4F6F8" };
const okUrl = (u) => /^https:\/\/[^\s/]+\.[^\s]+$/i.test(String(u || "").trim());
const inp = { fontFamily: "inherit", fontSize: 16, minHeight: 44, borderRadius: 10, border: "1px solid #CDD3DB", padding: "0 10px", background: "#fff", color: K.ink, width: "100%", boxSizing: "border-box" };
const btn = (primary) => ({ minHeight: 44, borderRadius: 10, fontFamily: "inherit", fontSize: 14, fontWeight: 700, cursor: "pointer", padding: "0 16px",
  border: primary ? "none" : "1.5px solid #CDD3DB", background: primary ? K.blue : "#fff", color: primary ? "#fff" : K.ink });

// load() → promise of { list } or null (no doc yet); save(list) → promise.
export function TrainingsTab({ load, save, canEdit = true, who = "" }) {
  const [list, setList] = useState(null);
  const [err, setErr] = useState("");
  const [adding, setAdding] = useState(false);
  const [f, setF] = useState({ title: "", desc: "", url: "", who: "" });
  const [busy, setBusy] = useState(false);
  const [q, setQ] = useState("");
  const [confirmId, setConfirmId] = useState("");
  useEffect(() => {
    let live = true;
    Promise.resolve(load()).then(d => { if (live) setList(d && Array.isArray(d.list) ? d.list : TRAININGS_DEFAULT); }, () => { if (live) { setList(TRAININGS_DEFAULT); setErr("Couldn't load the saved list. Showing the starting list."); } });
    return () => { live = false; };
  }, []);
  const write = async (next, done) => {
    setBusy(true); setErr("");
    try { await save(next); setList(next); if (done) done(); }
    catch (e) { setErr((e && e.message) || "Couldn't save. Try again."); }
    finally { setBusy(false); }
  };
  const add = () => {
    const title = f.title.trim(), url = f.url.trim();
    if (!title) { setErr("Give it a name."); return; }
    if (!okUrl(url)) { setErr("The link has to start with https://"); return; }
    const item = { id: "t" + Date.now().toString(36), title: title.slice(0, 80), desc: f.desc.trim().slice(0, 200), url: url.slice(0, 500), who: f.who.trim().slice(0, 40), addedBy: who, addedAt: new Date().toISOString() };
    write((list || []).concat([item]), () => { setAdding(false); setF({ title: "", desc: "", url: "", who: "" }); });
  };
  if (!list) return <div style={{ padding: 16, color: K.dim }}>Loading…</div>;
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = list.filter(t => words.every(w => `${t.title} ${t.desc} ${t.who || ""}`.toLowerCase().includes(w)));
  return (
    <div style={{ display: "grid", gap: 12, maxWidth: 820 }}>
      <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
        <div style={{ flex: "1 1 240px", minWidth: 0 }}>
          <div style={{ fontSize: 22, fontWeight: 800, color: K.navy }}>Trainings</div>
          <div style={{ fontSize: 14, color: K.dim }}>{list.length} training{list.length === 1 ? "" : "s"}. Tap one to open it.</div>
        </div>
        {list.length > 6 ? <input type="search" value={q} onChange={e => setQ(e.target.value)} placeholder="Search trainings" aria-label="Search trainings" style={{ ...inp, flex: "1 1 200px", width: "auto" }} /> : null}
        {canEdit ? <button type="button" style={btn(true)} onClick={() => { setAdding(a => !a); setErr(""); }} aria-expanded={adding}>{adding ? "Close" : "+ Add training"}</button> : null}
      </div>
      {err ? <div role="alert" style={{ color: K.red, fontSize: 14 }}>{err}</div> : null}
      {adding ? <div style={{ background: K.soft, border: "1px solid #C7D5F5", borderRadius: 12, padding: 14, display: "grid", gap: 10 }}>
        <label style={{ display: "grid", gap: 4, fontSize: 13, color: K.dim }}>Name<input value={f.title} onChange={e => setF({ ...f, title: e.target.value })} style={inp} /></label>
        <label style={{ display: "grid", gap: 4, fontSize: 13, color: K.dim }}>What it's for (one line)<input value={f.desc} onChange={e => setF({ ...f, desc: e.target.value })} style={inp} /></label>
        <label style={{ display: "grid", gap: 4, fontSize: 13, color: K.dim }}>Who it's for (optional)<input value={f.who} onChange={e => setF({ ...f, who: e.target.value })} placeholder="Crew, Foremen, Builders…" style={inp} /></label>
        <label style={{ display: "grid", gap: 4, fontSize: 13, color: K.dim }}>Link<input value={f.url} onChange={e => setF({ ...f, url: e.target.value })} placeholder="https://" inputMode="url" style={inp} /></label>
        <div><button type="button" style={btn(true)} disabled={busy} onClick={add}>{busy ? "Saving…" : "Add it"}</button></div>
      </div> : null}
      <div style={{ background: "#fff", border: `1px solid ${K.line}`, borderRadius: 14, overflow: "hidden" }}>
        {shown.map(t => <div key={t.id} style={{ display: "flex", gap: 12, alignItems: "center", padding: "12px 16px", borderBottom: `1px solid ${K.line}` }}>
          <a href={t.url} target="_blank" rel="noopener noreferrer" style={{ flex: 1, minWidth: 0, textDecoration: "none", color: K.ink, display: "block", minHeight: 44 }}>
            <div style={{ fontSize: 16, fontWeight: 700, color: K.blue }}>{t.title} <span aria-hidden="true">↗</span></div>
            <div style={{ fontSize: 14, color: K.ink, lineHeight: 1.4 }}>{t.desc}</div>
            {t.who ? <div style={{ fontSize: 12.5, color: K.dim, marginTop: 2 }}>For: {t.who}</div> : null}
          </a>
          {canEdit ? (confirmId === t.id
            ? <span style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                <button type="button" style={{ ...btn(false), minHeight: 40 }} onClick={() => setConfirmId("")}>Keep</button>
                <button type="button" style={{ ...btn(true), background: K.red, minHeight: 40 }} disabled={busy} onClick={() => write(list.filter(x => x.id !== t.id), () => setConfirmId(""))}>Remove</button></span>
            : <button type="button" aria-label={`Remove ${t.title}`} style={{ border: "none", background: "none", color: K.dim, fontFamily: "inherit", fontSize: 13.5, cursor: "pointer", minHeight: 44, padding: "0 6px", flexShrink: 0 }} onClick={() => setConfirmId(t.id)}>Remove</button>) : null}
        </div>)}
        {!shown.length ? <div style={{ padding: 16, color: K.dim, fontSize: 14 }}>{list.length ? "No training matches." : "No trainings yet. Add one above."}</div> : null}
      </div>
    </div>
  );
}
