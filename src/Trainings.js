// Trainings.js — the dashboard's Trainings tab (SW v752, Koy 2026-12-08: "make a new trainings tab i think").
// v754 (Koy 2026-12-08: "Now make it so I can add these trainings to meetings"): Add to a meeting on each training,
// and which ones the meeting's people can't open (private claude.ai pages).
// Every training in one list: title, one line on what it's for, and its link. Admins add or remove
// trainings here, so a new one needs no app update. Stored in settings/trainings { list, updatedAt,
// updatedBy } (settings is open to the app like the rest of the office settings). Until the doc
// exists, the six Koy started with show.
import React, { useEffect, useState } from "react";

export const TRAININGS_DEFAULT = [
  // v782 (Koy 2026-12-10: "can we make the tutorial a different url", then "can we do that for all the links?"): every
  // training lives in the app now (public/trainings/*.html), so anyone with the link opens it with no sign-in. Each was a
  // claude.ai page: builder 2koi9sNHBA5F5rbkeRpWS3, contractor 2SD1NL2MPV3PKCYEx6vSk7, crew markup 8RJcPGsqFokQ3iTFBuvH41,
  // admin 9sQJbd3zVfaun518nocfQC, foreman SVedM4qAPUM4b3ayedZEh6. The GC portal tutorial (RcFe3sGmimgoWNi1VkFyCd) left the
  // starting list: Koy took it off the saved list on 2026-12-09 (the builder training covers the portal).
  { id: "t_builder", title: "Builder training", desc: "For builders: how the whole GC portal and the live plan work.", url: "/trainings/builder-portal.html", who: "Builders", updatedAt: "2026-12-10T16:40:00Z" },
  { id: "t_contractor", title: "Contractor live link tutorial", desc: "How a contractor or designer marks up a plan on their live link.", url: "/trainings/contractor-live-link.html", who: "Builders and designers", updatedAt: "2026-12-08T07:04:31Z" },
  { id: "t_markup", title: "Crew markup guide", desc: "How the crew marks up plans in FieldInk.", url: "/trainings/crew-markup.html", who: "Crew", updatedAt: "2026-12-08T08:14:04Z" },
  { id: "t_admin", title: "Admin dashboard tutorial", desc: "A walk through the Command Center dashboard for the office.", url: "/trainings/admin-dashboard.html", who: "Office", updatedAt: "2026-12-05T19:29:05Z" },
  { id: "t_foreman", title: "Foreman dashboard tutorial", desc: "What foremen see on the dashboard and how to use it.", url: "/trainings/foreman-dashboard.html", who: "Foremen", updatedAt: "2026-12-05T21:39:27Z" },
  // v754: lives in the app (public/trainings), so anyone with the link can open it. builtin: shows even on a saved
  // list until someone removes it (then its id sits in the doc's removed list).
  { id: "t_clockin", title: "Clock in and out (test)", desc: "Clocking in and out in Command Center, for the crew and the office. In testing with Keegan only.", url: "/trainings/clock-in.html", who: "Crew and office", builtin: true, updatedAt: "2026-12-08T16:38:11Z" },
  // v756 (Koy 2026-12-08: "let's get that the mock-up ... into the training section of the dashboard. So I can show everybody later"):
  // the builder emails as builders see them (welcome, weekday morning, an alert), sample data, drawn by the real email code.
  { id: "t_builder_emails", title: "Builder portal emails", desc: "How the welcome, weekday morning and alert emails look to builders. Sample data.", url: "/trainings/builder-emails.html", who: "Admins", builtin: true, updatedAt: "2026-12-08T16:24:29Z" },
];
// Koy 2026-12-09: "Add all the dates that each [training] was made, so I know for sure which one is the newest and
// most current." Each training shows "Updated <date>" (its updatedAt, set whenever the page behind it changes) or,
// failing that, "Added <date>" (addedAt, set when someone adds it here). Dates in Denver time.
export function trainingDateLine(t) {
  const fmt = (v) => { const ms = Date.parse(String(v || "")); if (!ms) return ""; try { return new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "America/Denver" }); } catch (e) { return new Date(ms).toDateString(); } };
  const u = fmt(t && t.updatedAt); if (u) return "Updated " + u;
  const a = fmt(t && t.addedAt); if (a) return "Added " + a;
  return "";
}
// Who sees each meeting (functions/meetingItems.js), for the "can they open it" line.
export const MEETING_AUDIENCE = { lead: "foremen, leads and crew", foreman: "foremen", scramble: "admins", strategy: "admins" };
// A page on claude.ai/artifact opens only for the person who made it (Koy) and whoever he shares it with.
export const trainingIsPrivate = (url) => /^https:\/\/(www\.)?claude\.ai\/artifact\//i.test(String(url || "").trim());
export const PRIVATE_NOTE = "Private claude.ai page: only Koy and people he shares it with can open it.";
// A training's link as a full address (in-app trainings are saved as /trainings/…).
export const trainingHref = (url) => { const u = String(url || "").trim(); if (!u.startsWith("/")) return u; try { return new URL(u, window.location.origin).href; } catch (e) { return u; } };
// The list to show: the saved one, plus any built-in training it doesn't have and nobody removed.
export function mergeTrainings(saved) {
  if (!saved || !Array.isArray(saved.list)) return TRAININGS_DEFAULT;
  const have = new Set(saved.list.map(t => t && t.id)), gone = new Set(Array.isArray(saved.removed) ? saved.removed : []);
  return saved.list.concat(TRAININGS_DEFAULT.filter(t => t.builtin && !have.has(t.id) && !gone.has(t.id)));
}
const MTG_NAME = { scramble: "Weekly Scramble", lead: "Lead Meeting", foreman: "Foreman Meeting", strategy: "Friday Strategy" };
// Where a training goes on a meeting: its Training section, else Notes (General on the Scramble).
export function trainingSecFor(layout, kind) {
  const secs = (layout && Array.isArray(layout.secs)) ? layout.secs : [];
  const t = secs.find(x => x && (x.key === "training" || /training/i.test(x.title || "")));
  if (t) return { sec: t.key, title: t.title || "Training", fallback: false };
  const n = secs.find(x => x && x.key === (kind === "scramble" ? "general" : "notes"));
  if (n) return { sec: n.key, title: n.title || "Notes", fallback: true };
  return kind === "lead" ? { sec: "training", title: "Training", fallback: false } : { sec: kind === "scramble" ? "general" : "notes", title: kind === "scramble" ? "General" : "Notes", fallback: true };
}
const K = { blue: "#2F5BD9", navy: "#14213D", ink: "#1B1F24", dim: "#5E6670", line: "#E1E4E9", soft: "#EAF0FC", softLine: "#C7D5F5", slate: "#56657A", red: "#C62828", bg: "#F4F6F8" };
const okUrl = (u) => /^https:\/\/[^\s/]+\.[^\s]+$/i.test(String(u || "").trim());
const inp = { fontFamily: "inherit", fontSize: 16, minHeight: 44, borderRadius: 10, border: "1px solid #CDD3DB", padding: "0 10px", background: "#fff", color: K.ink, width: "100%", boxSizing: "border-box" };
const btn = (primary) => ({ minHeight: 44, borderRadius: 10, fontFamily: "inherit", fontSize: 14, fontWeight: 700, cursor: "pointer", padding: "0 16px",
  border: primary ? "none" : "1.5px solid #CDD3DB", background: primary ? K.blue : "#fff", color: primary ? "#fff" : K.ink });

// load() → promise of { list, removed } or null (no doc yet); save(list, removed) → promise.
// meetings (optional): { loaded, kinds, layouts, items } from the meetings list; onAddToMeeting(training, kind, sec) → promise.
export function TrainingsTab({ load, save, canEdit = true, who = "", meetings = null, onAddToMeeting = null }) {
  const [list, setList] = useState(null);
  const [err, setErr] = useState("");
  const [adding, setAdding] = useState(false);
  const [f, setF] = useState({ title: "", desc: "", url: "", who: "" });
  const [busy, setBusy] = useState(false);
  const [q, setQ] = useState("");
  const [confirmId, setConfirmId] = useState("");
  const [removed, setRemoved] = useState([]);
  const [mtgFor, setMtgFor] = useState("");   // training id whose "Add to a meeting" picker is open
  const [mtgBusy, setMtgBusy] = useState("");
  const [mtgMsg, setMtgMsg] = useState(null);   // { id, text, err }
  useEffect(() => {
    let live = true;
    Promise.resolve(load()).then(d => { if (live) { setList(mergeTrainings(d)); setRemoved(d && Array.isArray(d.removed) ? d.removed : []); } }, () => { if (live) { setList(TRAININGS_DEFAULT); setErr("Couldn't load the saved list. Showing the starting list."); } });
    return () => { live = false; };
  }, []);
  const write = async (next, done, nextRemoved) => {
    setBusy(true); setErr("");
    const rm = nextRemoved || removed;
    try { await save(next, rm); setList(next); setRemoved(rm); if (done) done(); }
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
  const addTo = async (t, kind, sec) => {
    if (!onAddToMeeting) return;
    setMtgBusy(kind); setMtgMsg(null);
    try { await onAddToMeeting(t, kind, sec); setMtgMsg({ id: t.id, text: `On the ${MTG_NAME[kind] || "meeting"}.` }); setMtgFor(""); }
    catch (e) { setMtgMsg({ id: t.id, text: (e && e.message) || "Didn't add. Check the connection.", err: true }); }
    setMtgBusy("");
  };
  const onMeetings = (t) => (meetings && Array.isArray(meetings.items) ? meetings.items : [])
    .filter(it => it && it.status === "open" && it.pick === "tr_" + String(t.id).toLowerCase().replace(/[^a-z0-9]+/g, "_")).map(it => it.kind);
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
        {shown.map(t => { const priv = trainingIsPrivate(t.url), on = onMeetings(t), kinds = (meetings && meetings.kinds) || [];
          return <div key={t.id} style={{ borderBottom: `1px solid ${K.line}` }}>
          <div style={{ display: "flex", gap: 12, alignItems: "center", padding: "12px 16px" }}>
          <a href={trainingHref(t.url)} target="_blank" rel="noopener noreferrer" style={{ flex: 1, minWidth: 0, textDecoration: "none", color: K.ink, display: "block", minHeight: 44 }}>
            <div style={{ fontSize: 16, fontWeight: 700, color: K.blue }}>{t.title} <span aria-hidden="true">↗</span></div>
            {trainingDateLine(t) ? <div style={{ fontSize: 13, fontWeight: 700, color: K.ink, marginTop: 1 }}>{trainingDateLine(t)}</div> : null}
            <div style={{ fontSize: 14, color: K.ink, lineHeight: 1.4 }}>{t.desc}</div>
            {t.who ? <div style={{ fontSize: 12.5, color: K.dim, marginTop: 2 }}>For: {t.who}</div> : null}
            {priv ? <div style={{ fontSize: 12.5, color: K.slate || K.dim, marginTop: 2 }}>{PRIVATE_NOTE}</div> : <div style={{ fontSize: 12.5, color: K.dim, marginTop: 2 }}>Anyone with the link can open it.</div>}
            {on.length ? <div style={{ fontSize: 12.5, color: K.blue, fontWeight: 700, marginTop: 2 }}>On the {on.map(k => MTG_NAME[k] || k).join(" and the ")}</div> : null}
          </a>
          {onAddToMeeting && kinds.length ? <button type="button" aria-expanded={mtgFor === t.id} style={{ ...btn(false), minHeight: 40, flexShrink: 0, padding: "0 12px" }} onClick={() => { setMtgFor(mtgFor === t.id ? "" : t.id); setMtgMsg(null); }}>{mtgFor === t.id ? "Close" : "Add to a meeting"}</button> : null}
          {canEdit ? (confirmId === t.id
            ? <span style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                <button type="button" style={{ ...btn(false), minHeight: 40 }} onClick={() => setConfirmId("")}>Keep</button>
                <button type="button" style={{ ...btn(true), background: K.red, minHeight: 40 }} disabled={busy} onClick={() => write(list.filter(x => x.id !== t.id), () => setConfirmId(""), t.builtin ? removed.concat([t.id]) : removed)}>Remove</button></span>
            : <button type="button" aria-label={`Remove ${t.title}`} style={{ border: "none", background: "none", color: K.dim, fontFamily: "inherit", fontSize: 13.5, cursor: "pointer", minHeight: 44, padding: "0 6px", flexShrink: 0 }} onClick={() => setConfirmId(t.id)}>Remove</button>) : null}
          </div>
          {mtgFor === t.id ? <div style={{ margin: "0 16px 12px", background: K.soft, border: `1px solid ${K.softLine || "#C7D5F5"}`, borderRadius: 12, padding: 12, display: "grid", gap: 8 }}>
            <div style={{ fontSize: 14, fontWeight: 700, color: K.navy }}>Add “{t.title}” to which meeting?</div>
            {kinds.map(k => { const where = trainingSecFor(meetings.layouts && meetings.layouts[k], k), already = on.includes(k);
              return <div key={k} style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
                <div style={{ flex: "1 1 220px", minWidth: 0 }}>
                  <div style={{ fontSize: 15, fontWeight: 700, color: K.ink }}>{MTG_NAME[k]} <span style={{ fontWeight: 400, color: K.dim }}>· {where.title}{where.fallback ? " (it has no Training section)" : ""}</span></div>
                  <div style={{ fontSize: 12.5, color: priv ? K.navy : K.dim }}>{priv ? `Seen by ${MEETING_AUDIENCE[k]}. They can't open this page until Koy shares it.` : `Seen by ${MEETING_AUDIENCE[k]}. They can open the link.`}</div>
                </div>
                {already ? <span style={{ fontSize: 13, fontWeight: 700, color: K.blue }}>On it</span>
                  : <button type="button" style={{ ...btn(true), minHeight: 40 }} disabled={!!mtgBusy} onClick={() => addTo(t, k, where.sec)}>{mtgBusy === k ? "Adding…" : "Add"}</button>}
              </div>; })}
            <div style={{ fontSize: 12.5, color: K.dim }}>It goes on the meeting coming up and stays until someone checks it off.</div>
          </div> : null}
          {mtgMsg && mtgMsg.id === t.id ? <div role={mtgMsg.err ? "alert" : "status"} style={{ margin: "0 16px 10px", fontSize: 13.5, fontWeight: 700, color: mtgMsg.err ? K.red : K.blue }}>{mtgMsg.text}</div> : null}
        </div>; })}
        {!shown.length ? <div style={{ padding: 16, color: K.dim, fontSize: 14 }}>{list.length ? "No training matches." : "No trainings yet. Add one above."}</div> : null}
      </div>
    </div>
  );
}
