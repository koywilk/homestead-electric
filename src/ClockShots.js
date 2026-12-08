// TEMPORARY screenshot harness for the clock in/out training (removed in the next commit). Sample data only;
// the fake `call` never reaches a server. Open with ?clockshots=<scene>.
import React, { useState } from "react";
import { ClockInMyDay, ClockInAdmin } from "./ClockIn";

const pad = (n) => String(n).padStart(2, "0");
const now = new Date();
const ymd = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
const at = (hhmm, day = ymd) => new Date(`${day}T${hhmm}:00-07:00`).toISOString();
const mondayOf = (() => { const d = new Date(now); const k = (d.getDay() + 6) % 7; d.setDate(d.getDate() - k); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; })();
const dayN = (n) => { const [y, m, d] = mondayOf.split("-").map(Number); const t = new Date(y, m - 1, d + n); return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`; };
const JOBS = [
  { id: "j1", simproNo: "1001", name: "1001 Sample Residence - Lehi" },
  { id: "j2", simproNo: "1002", name: "1002 Demo Basement - Orem" },
  { id: "j3", simproNo: "1003", name: "1003 Test Lot 4 - Heber City" },
  { id: "j4", simproNo: "1004", name: "1004 Example Remodel - Provo" },
];
const CCS = [
  { id: 11, sectionId: 1, name: "Base Rough In", sectionName: "Base" },
  { id: 12, sectionId: 1, name: "Base Finish", sectionName: "Base" },
  { id: 13, sectionId: 2, name: "CO 3 Shop outlets", sectionName: "Change orders" },
];
const blk = (id, s, e, jobNo, ccName, mins, extra) => ({ id, kind: "job", start: at(s), end: e ? at(e) : null, jobNo, jobName: JOBS.find(j => j.simproNo === jobNo).name, ccId: 11, ccSectionId: 1, ccName, minutes: mins, ...(extra || {}) });
const WEEK = { totalMinutes: 1890, overtimeMinutes: 0, days: [0, 1, 2, 3].map(i => ({ day: dayN(i), workedMinutes: [600, 570, 300, 420][i] })) };
const BOOKED = [{ jobNo: "1001", start: "07:00", ccId: 11 }, { jobNo: "1003", start: "12:30", ccId: 12 }];
const SCENES = {
  off: { state: "off", blocks: [] },
  on: { state: "on", clockOn: at("06:58"), blocks: [] },
  working: { state: "working", clockOn: at("06:58"), blocks: [blk("b1", "07:02", null, "1001", "Base Rough In", 194, { running: true })] },
  paused: { state: "paused", clockOn: at("06:58"), blocks: [blk("b1", "07:02", null, "1001", "Base Rough In", 238, { running: true })] },
  day: { state: "on", clockOn: at("06:58"), blocks: [blk("b1", "07:02", "11:30", "1001", "Base Rough In", 238, { lunchMinutes: 30 }), blk("b2", "12:05", "15:40", "1003", "Base Finish", 215)] },
  done: { state: "done", clockOn: at("06:58"), clockOff: at("16:02"), workedMinutes: 453, blocks: [blk("b1", "07:02", "11:30", "1001", "Base Rough In", 238, { lunchMinutes: 30 }), blk("b2", "12:05", "15:40", "1003", "Base Finish", 215)] },
};
const fakeCrew = (scene) => () => async (args) => {
  const a = args.action;
  const today = SCENES[scene] || SCENES.off;
  if (a === "get") return { data: { ok: true, today, week: WEEK, booked: BOOKED, bookedHours: { [dayN(0)]: 10, [dayN(1)]: 10, [dayN(2)]: 5, [dayN(3)]: 10 }, activities: ["Shop", "Store run", "Training", "Meeting"] } };
  if (a === "costCenters") return { data: { ok: true, costCenters: CCS } };
  if (a === "clockOff") return { data: { ok: false, gaps: [{ start: at("11:30"), end: at("12:05"), minutes: 35 }, { start: at("15:40"), end: at("16:02"), minutes: 22 }] } };
  return { data: { ok: false, err: "Sample only: nothing saves here." } };
};
const LOG = [{ at: at("16:20", dayN(1)), by: "Office", what: "clock off 15:30 → 16:00", note: "forgot to clock off" }];
const ADMIN = {
  ok: true, monday: mondayOf, testers: ["u_s1"], team: [{ id: "u_s1", name: "Sample Crew" }, { id: "u_s2", name: "Test Foreman" }, { id: "u_s3", name: "Demo Apprentice" }],
  people: [{ uid: "u_s1", name: "Sample Crew", week: { totalMinutes: 1110, overtimeMinutes: 0, days: [], sentAt: at("16:10", dayN(1)) }, days: [
    { day: dayN(0), clockOn: at("06:55", dayN(0)), clockOff: at("17:05", dayN(0)), workedMinutes: 600, lunchMinutes: 0, blocks: [
      { id: "a1", kind: "job", start: at("07:00", dayN(0)), end: at("17:00", dayN(0)), jobNo: "1001", jobName: JOBS[0].name, ccId: 11, ccSectionId: 1, ccName: "Base Rough In", minutes: 600, note: "Pulled wire to the kitchen" }], log: [], gaps: [] },
    { day: dayN(1), clockOn: at("06:58", dayN(1)), clockOff: at("16:00", dayN(1)), workedMinutes: 510, lunchMinutes: 30, officeEdited: { by: "Office" }, blocks: [
      { id: "a2", kind: "job", start: at("07:00", dayN(1)), end: at("11:30", dayN(1)), jobNo: "1003", jobName: JOBS[2].name, ccId: 12, ccSectionId: 1, ccName: "Base Finish", minutes: 270 },
      { id: "a3", kind: "activity", activity: "Store run", start: at("12:00", dayN(1)), end: at("13:00", dayN(1)), minutes: 60 },
      { id: "a4", kind: "job", start: at("13:00", dayN(1)), end: at("16:00", dayN(1)), jobNo: "1003", jobName: JOBS[2].name, ccId: 12, ccSectionId: 1, ccName: "Base Finish", minutes: 180, filled: false }], log: LOG, gaps: [{ start: at("11:30", dayN(1)), end: at("12:00", dayN(1)) }] },
  ] }],
};
const fakeAdmin = () => async (args) => {
  if (args.action === "list") return { data: ADMIN };
  if (args.action === "costCenters") return { data: { ok: true, costCenters: CCS } };
  return { data: { ok: false, err: "Sample only: nothing saves here." } };
};
export default function ClockShots() {
  const scene = new URLSearchParams(window.location.search).get("clockshots") || "off";
  const [k] = useState(scene);
  const office = k === "admin";
  return (
    <div style={{ background: "#F4F6F8", minHeight: "100vh", padding: 16, fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif", color: "#1B1F24" }}>
      <div id="shot" style={{ width: 400, padding: 12, background: "#F4F6F8" }}>
        {office ? <ClockInAdmin identity={{ id: "u_admin", name: "Office" }} call={fakeAdmin} jobs={JOBS} />
          : <ClockInMyDay identity={{ id: "u_s1", name: "Sample Crew" }} call={fakeCrew(k)} jobs={JOBS} readTesters={() => Promise.resolve(["u_s1"])} />}
      </div>
    </div>
  );
}
