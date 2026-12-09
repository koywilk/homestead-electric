// Stale-copy guard tests (Miller panel-loads rollback, 2026-09-30).
//
// Runs the CURRENT bodies extracted from src/App.js — the three-way merge
// (between the "Three-way merge" and "v338 scalar-conflict telemetry" markers)
// and the stale-copy guard helpers (between the "Stale-copy guards" markers) —
// so it can never test a stale copy. Runs in `prebuild`, so a regression fails
// the build (and the pre-push hook).
//
// What it pins down:
//   1. The MECHANISM of the Miller rollback: a device whose merge baseline is
//      fresher than its on-screen copy takes the merge's "server == base →
//      client verbatim" fast path and rolls the whole loads list back (renames
//      revert, a removed load returns, a load added elsewhere vanishes).
//   2. The INVARIANT that prevents it: when the baseline is what the local copy
//      actually derives from, the same merge keeps every server change and
//      applies only the one local edit.
//   3. The guard helpers that keep the invariant true and trip when it isn't:
//      jobContentEquals (adopt an echo that carries content we don't have),
//      baselineAdvanceKeys (advance only keys the local copy already holds),
//      plBumpRev / plWriteIsStale (a panel-loads write from a copy older than
//      the baseline is refused instead of written).
const fs = require("fs");
const vm = require("vm");
const path = require("path");

const src = fs.readFileSync(path.join(__dirname, "..", "src", "App.js"), "utf8");
const slice = (startMarker, endMarker) => {
  const a = src.indexOf(startMarker), b = src.indexOf(endMarker);
  if (a === -1 || b === -1 || b < a) { console.error(`panel-loads-merge-test: markers not found: ${startMarker}`); process.exit(1); }
  return src.slice(a, b);
};
const mergeSrc = slice("// ── Three-way merge (Cougar Moon data-loss fix", "// ── Stale-copy guards (Miller panel-loads rollback");
const guardSrc = slice("// ── Stale-copy guards (Miller panel-loads rollback", "// ── end Stale-copy guards");
const ctx = {};
vm.createContext(ctx);
vm.runInContext(mergeSrc + "\n" + guardSrc + "\nthis._jeq = _jeq; this._threeWayMerge = _threeWayMerge; this.jobContentEquals = jobContentEquals; this.baselineAdvanceKeys = baselineAdvanceKeys; this.plBumpRev = plBumpRev; this.plWriteIsStale = plWriteIsStale; this.plDiffIntent = plDiffIntent; this.plMergeIntents = plMergeIntents; this.plApplyIntent = plApplyIntent; this.plMergedRev = plMergedRev; this.plRepairUnticks = plRepairUnticks;", ctx);
const { _jeq, _threeWayMerge, jobContentEquals, baselineAdvanceKeys, plBumpRev, plWriteIsStale, plDiffIntent, plMergeIntents, plApplyIntent, plMergedRev, plRepairUnticks } = ctx;

let fails = 0, n = 0;
const eq = (name, got, want) => {
  n++;
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g !== w) { fails++; console.error(`  FAIL ${name}\n    got  ${g}\n    want ${w}`); }
};
const ok = (name, cond) => { n++; if (!cond) { fails++; console.error(`  FAIL ${name}`); } };

// ── fixtures: Miller-shaped loads list ──────────────────────────────────────
const A = { panelId: "pnl_1", moduleId: "mod_4", zone: 1 };
const old = [
  { id: "L1", name: "Stairway Cans", room: "Main Stairway", assign: null },
  { id: "L2", name: "Primary Bath 2 Vanity Sconces", room: "Primary Bath 2", assign: null },
  { id: "L3", name: "Exterior coach Sconce", room: "Exterior", assign: null },
];
// What another device did since: renamed + placed L1 and L2, removed L3, imported + placed L4.
const fresh = [
  { id: "L1", name: "Main Stairway Cans", room: "Main Stairway", assign: A },
  { id: "L2", name: "Primary Bath 2 North Vanity Sconces", room: "Primary Bath 2", assign: { panelId: "pnl_3", moduleId: "mod_5", zone: 2 } },
  { id: "L4", name: "East Stair Case Main Level Night lights going down", room: "East Stair", assign: { panelId: "pnl_1", moduleId: "mod_4", zone: 3 } },
];
const names = (arr) => arr.map(l => l.id + ":" + l.name + (l.assign ? "@" + l.assign.zone : ""));

// ── 1. the rollback mechanism (base fresher than the on-screen copy) ────────
{
  // The stale device taps one load (L2 → zone 4) on its OLD copy while its
  // baseline already holds the fresh server state.
  const client = old.map(l => l.id === "L2" ? { ...l, assign: { panelId: "pnl_3", moduleId: "mod_5", zone: 4 } } : l);
  const out = _threeWayMerge(fresh, client, fresh);
  eq("MECHANISM: fresh baseline + stale copy = verbatim rollback (renames revert, L3 returns, L4 vanishes)",
    names(out), names(client));
}

// ── 2. the invariant (base == what the local copy derives from) ─────────────
{
  const client = old.map(l => l.id === "L2" ? { ...l, assign: { panelId: "pnl_3", moduleId: "mod_5", zone: 4 } } : l);
  const out = _threeWayMerge(old, client, fresh);
  const byId = Object.fromEntries(out.map(l => [l.id, l]));
  eq("INVARIANT: L1 keeps the server's rename + zone", [byId.L1.name, byId.L1.assign], ["Main Stairway Cans", A]);
  eq("INVARIANT: L2 takes the server's rename, keeps the local zone tap", [byId.L2.name, byId.L2.assign.zone], ["Primary Bath 2 North Vanity Sconces", 4]);
  ok("INVARIANT: removed load stays removed", !byId.L3);
  ok("INVARIANT: load added elsewhere survives", !!byId.L4 && byId.L4.assign.zone === 3);
}

// ── 3a. jobContentEquals — own echo with only meta changed is skippable ─────
{
  const local = { id: "j1", name: "Miller", panelizedLighting: { loads: fresh, baseline: null }, updated_at: "2026-09-30T10:00:00.000Z", _tab: "tab_a" };
  const echoSame = { id: "j1", name: "Miller", panelizedLighting: { loads: fresh, baseline: null }, updated_at: "2026-09-30T10:00:01.000Z", _tab: "tab_a", _saved_by: "Koy", lastActivityAt: { seconds: 1 } };
  const echoForeign = { ...echoSame, panelizedLighting: { loads: old, baseline: null } };
  const echoNewKey = { ...echoSame, presence: { Josh: "2026-09-30T10:00:01.000Z" } };
  ok("jobContentEquals: same data, different meta → equal", jobContentEquals(local, echoSame));
  ok("jobContentEquals: foreign change inside panelizedLighting → not equal", !jobContentEquals(local, echoForeign));
  ok("jobContentEquals: key only on the echo → not equal", !jobContentEquals(local, echoNewKey));
  ok("jobContentEquals: null-safe", !jobContentEquals(null, echoSame) && jobContentEquals(null, null));
}

// ── 3b. baselineAdvanceKeys — advance only what the local copy already holds ─
{
  const prev = { id: "j1", roughPunch: { main: [] }, panelizedLighting: { loads: old }, updated_at: "2026-09-30T09:00:00.000Z" };
  const local = { id: "j1", roughPunch: { main: [{ id: "p1" }] }, panelizedLighting: { loads: old }, updated_at: "2026-09-30T09:00:00.000Z" };
  const echo = { id: "j1", roughPunch: { main: [{ id: "p1" }] }, panelizedLighting: { loads: fresh }, updated_at: "2026-09-30T10:00:00.000Z", _tab: "tab_a", _saved_by: "Koy" };
  const next = baselineAdvanceKeys(prev, echo, local, (x) => x);
  eq("baselineAdvanceKeys: key the local copy already holds → advanced", next.roughPunch, echo.roughPunch);
  eq("baselineAdvanceKeys: key the local copy lacks → kept at the old baseline", next.panelizedLighting, prev.panelizedLighting);
  eq("baselineAdvanceKeys: updated_at follows the echo", next.updated_at, echo.updated_at);
  ok("baselineAdvanceKeys: meta keys are not copied as data", !("_saved_by" in next) || next._saved_by === undefined);
  const nb = baselineAdvanceKeys(prev, echo, local, (x) => ({ ...x, panelizedLighting: { ...x.panelizedLighting, baseline: null } }));
  eq("baselineAdvanceKeys: compares through the normalizer, stores the raw echo value", nb.roughPunch, echo.roughPunch);
}

// ── 3c. plBumpRev / plWriteIsStale — the tripwire ───────────────────────────
{
  eq("plBumpRev: legacy (no rev) → 1", plBumpRev({ loads: [] }).plRev, 1);
  eq("plBumpRev: 15 → 16, siblings kept", plBumpRev({ plRev: 15, loads: old, lutronRooms: [1] }), { plRev: 16, loads: old, lutronRooms: [1] });
  eq("plBumpRev: null-safe", plBumpRev(null).plRev, 1);
  const base15 = { plRev: 15, loads: fresh }, srv15 = { plRev: 15, loads: fresh };
  ok("fresh copy (local 15 → write 16) against base 15 → not stale", !plWriteIsStale(plBumpRev({ plRev: 15 }), base15, srv15));
  ok("burst (local 15 → 16 → 17) against base 15 → not stale", !plWriteIsStale(plBumpRev(plBumpRev({ plRev: 15 })), base15, srv15));
  ok("stale copy (local 10 → write 11) against base 15 → STALE", plWriteIsStale(plBumpRev({ plRev: 10 }), base15, srv15));
  ok("copy equal to base but unbumped (11 vs 11) → STALE", plWriteIsStale({ plRev: 11 }, { plRev: 11 }, srv15));
  ok("legacy base (no rev) → never stale", !plWriteIsStale(plBumpRev({}), { loads: old }, { loads: old }));
  ok("no baseline: replayed old patch (11) against server 15 → STALE", plWriteIsStale({ plRev: 11 }, undefined, srv15));
  ok("no baseline: fresh write (16) against server 15 → not stale", !plWriteIsStale({ plRev: 16 }, undefined, srv15));
  ok("no baseline, legacy server → not stale", !plWriteIsStale(plBumpRev({}), undefined, { loads: old }));
  ok("no baseline, no server doc → not stale", !plWriteIsStale(plBumpRev({}), undefined, undefined));
  ok("concurrent: local 15 → 16 while server already at 16 but base still 15 → not stale (structural merge handles it)", !plWriteIsStale({ plRev: 16 }, base15, { plRev: 16 }));
  ok("client with no rev at all → not stale", !plWriteIsStale({ loads: [] }, base15, srv15));
}

// ── 4. Intent merge (Miller 2026-10-01): the two rollbacks v471 missed ──────
{
  const L = (id, name, extra) => ({ id, name, room: "R", pulled: false, ...extra });
  const tick = (who) => ({ pulled: true, pulledBy: who, pulledAt: "10/1/2026" });
  const untick = { pulled: false, pulledBy: "", pulledAt: "" };
  // Noah 10/1 5:12 pm: the server holds five ticks by others; the phone's copy predates
  // them (un-ticked), then ticks L9 and un-ticks its own L7.
  const srv = { plRev: 2097, loads: [L("L1", "WAFER", tick("Braden")), L("L2", "Tape", tick("Austin")), L("L3", "Exercise", tick("Keegan")), L("L4", "Chand", tick("Austin")), L("L5", "Bath", tick("Braden")), L("L7", "Patio", tick("Noah")), L("L9", "Family")] };
  const phonePrev = { plRev: 2092, loads: [L("L1", "WAFER"), L("L2", "Tape"), L("L3", "Exercise"), L("L4", "Chand"), L("L5", "Bath"), L("L7", "Patio", tick("Noah")), L("L9", "Family")] };
  const phoneNext = { plRev: 2094, loads: phonePrev.loads.map(l => l.id === "L9" ? { ...l, ...tick("Noah") } : l.id === "L7" ? { ...l, ...untick } : l) };
  const intent = plDiffIntent(phonePrev, phoneNext);
  eq("plDiffIntent: only the two loads the phone touched, field by field", intent, { changed: { L7: ["pulled", "pulledBy", "pulledAt"], L9: ["pulled", "pulledBy", "pulledAt"] }, added: [], removed: [], keys: [], untracked: false });
  const out = plMergedRev(plApplyIntent(srv, phoneNext, intent, phonePrev), phoneNext, srv);
  eq("MILLER 10/1 5:12 pm: the five foreign ticks survive, the phone's own tick and un-tick land", out.loads.map(l => l.id + ":" + l.pulled + ":" + (l.pulledBy || "")), ["L1:true:Braden", "L2:true:Austin", "L3:true:Keegan", "L4:true:Austin", "L5:true:Braden", "L7:false:", "L9:true:Noah"]);
  eq("…and plRev lands above the server (2094 vs 2097 → 2098)", out.plRev, 2098);
  // Austin 9/30 3:57 pm: the server renamed loads the phone never touched; the phone ticks one.
  const srv2 = { plRev: 2050, loads: [L("L1", "Primary Hallway by Closet Cans"), L("L2", "Primary Hallway Sconce"), L("L3", "Upper Office Cans")] };
  const ph2 = { plRev: 38, loads: [L("L1", "Primary Hall Cans"), L("L2", "Primary Hall Sconce"), L("L3", "Upper Office Cans")] };
  const ph2n = { plRev: 39, loads: ph2.loads.map(l => l.id === "L3" ? { ...l, ...tick("Austin") } : l) };
  const out2 = plMergedRev(plApplyIntent(srv2, ph2n, plDiffIntent(ph2, ph2n), ph2), ph2n, srv2);
  eq("MILLER 9/30 3:57 pm: the renames survive, the tick lands, rev 2051", [out2.loads.map(l => l.name).join("|"), out2.loads[2].pulled, out2.plRev], ["Primary Hallway by Closet Cans|Primary Hallway Sconce|Upper Office Cans", true, 2051]);
  // add / remove / server-side add + delete / edit-vs-delete
  const base3 = { plRev: 5, loads: [L("A", "a"), L("B", "b"), L("C", "c"), L("D", "d")] };
  const srv3 = { plRev: 7, loads: [L("A", "a"), L("B", "b-server"), L("E", "e-added-elsewhere")] };   // server removed C + D, renamed B, added E
  const cli3 = { plRev: 6, loads: [L("A", "a"), L("B", "b"), L("D", "d-edited-here"), L("F", "f-added-here")] };   // client removed C, edited D, added F
  const i3 = plDiffIntent(base3, cli3);
  eq("plDiffIntent: removed / changed / added", [i3.removed, Object.keys(i3.changed), i3.added], [["C"], ["D"], ["F"]]);
  eq("apply: server rename kept, client delete honored, client edit of a server-deleted load kept, both adds kept", plApplyIntent(srv3, cli3, i3, base3).loads.map(l => l.id + ":" + l.name), ["A:a", "B:b-server", "D:d-edited-here", "F:f-added-here", "E:e-added-elsewhere"]);
  // other panelizedLighting keys: a client change goes through the baseline merge; untouched keys come from the server
  const srv4 = { plRev: 3, loads: [], panels: [{ id: "p1", modules: [{ id: "m1", num: 1 }] }], mainKeypad: "server" };
  const base4 = { plRev: 3, loads: [], panels: [{ id: "p1", modules: [{ id: "m1", num: 1 }] }], mainKeypad: "old" };
  const cli4 = { plRev: 4, loads: [], panels: [{ id: "p1", modules: [{ id: "m1", num: 1 }, { id: "m2", num: 2 }] }], mainKeypad: "old" };
  const i4 = plDiffIntent(base4, cli4);
  eq("plDiffIntent: other panelizedLighting keys", i4.keys, ["panels"]);
  const out4 = plApplyIntent(srv4, cli4, i4, base4);
  eq("apply: changed key merged (module added), untouched key from the server", [out4.panels[0].modules.map(m => m.id), out4.mainKeypad], [["m1", "m2"], "server"]);
  ok("plDiffIntent: a load with no id marks the intent untracked (caller falls back to the baseline merge)", plDiffIntent({ loads: [{ name: "x" }] }, { loads: [{ name: "y" }] }).untracked);
  // bursts: union; add-then-remove = remove; remove-then-add = add
  eq("plMergeIntents: union of fields + keys, add-then-remove drops the add", plMergeIntents({ changed: { A: ["pulled"] }, added: ["N1"], removed: [], keys: [] }, { changed: { A: ["name"], B: ["room"] }, added: [], removed: ["N1"], keys: ["panels"] }), { changed: { A: ["pulled", "name"], B: ["room"] }, added: [], removed: ["N1"], keys: ["panels"], untracked: false });
  eq("plMergeIntents: remove-then-add keeps the add", plMergeIntents({ changed: {}, added: [], removed: ["X"], keys: [] }, { changed: {}, added: ["X"], removed: [], keys: [] }), { changed: {}, added: ["X"], removed: [], keys: [], untracked: false });
  eq("plMergeIntents: null-safe", plMergeIntents(null, { changed: {}, added: [], removed: [], keys: [] }), { changed: {}, added: [], removed: [], keys: [] });
  // plMergedRev — the rev never goes backwards through a merge
  eq("plMergedRev: copy behind the server → server + 1 (2094 vs 2097 → 2098)", plMergedRev({ plRev: 2094 }, { plRev: 2094 }, { plRev: 2097 }).plRev, 2098);
  eq("plMergedRev: copy ahead keeps its rev (2096 vs 2094)", plMergedRev({ plRev: 2096 }, { plRev: 2096 }, { plRev: 2094 }).plRev, 2096);
  eq("plMergedRev: restored server 1042 vs a copy at 45 → 1043, never 46", plMergedRev({ plRev: 45 }, { plRev: 45 }, { plRev: 1042 }).plRev, 1043);
  { const same = { plRev: 9 }; ok("plMergedRev: already right → same object", plMergedRev(same, { plRev: 9 }, { plRev: 8 }) === same); }
  // plRepairUnticks (baseline-merge path only)
  const srv5 = { loads: [L("L1", "a", tick("Braden")), L("L2", "b", tick("Austin")), L("L3", "c")] };
  const bad5 = { loads: [{ ...L("L1", "a"), pulled: false, pulledBy: "Braden", pulledAt: "10/1/2026" }, { ...L("L2", "b"), ...untick }, L("L3", "c")] };
  const r5 = plRepairUnticks(bad5, srv5);
  eq("plRepairUnticks: pulled:false with someone's pulledBy = merge damage → server tick restored; a real un-tick (cleared stamp) stands", [r5.repaired, r5.pl.loads.map(l => l.id + ":" + l.pulled)], [["a"], ["L1:true", "L2:false", "L3:false"]]);
  ok("plRepairUnticks: nothing to repair → same object", plRepairUnticks(srv5, srv5).pl === srv5);
}

// ── v554: wallboxDevices get the same per-row intent as loads ────────────────
{
  const W0 = [{ id: "w1", name: "Entry Sconces", device: "Dimmer", pulled: false }, { id: "w2", name: "Garage Cans", device: "Switch", pulled: false }];
  const base = { loads: [{ id: "L1", name: "Cans" }], wallboxDevices: W0, plRev: 5 };
  // A stale phone ticks w1 Ran on its old copy.
  const client = { ...base, wallboxDevices: W0.map(w => w.id === "w1" ? { ...w, pulled: true, pulledBy: "Noah", pulledAt: "10/18/2026" } : w) };
  const intent = plDiffIntent(base, client);
  eq("diff: only w1's tick fields, under rows.wallboxDevices; loads untouched; nothing whole-key", [intent.rows.wallboxDevices.changed, Object.keys(intent.changed), intent.keys], [{ w1: ["pulled", "pulledBy", "pulledAt"] }, [], []]);
  // Meanwhile the office renamed w1, Keegan ticked w2, and a new device w3 was imported.
  const server = { ...base, plRev: 9, wallboxDevices: [{ ...W0[0], name: "Foyer Sconces" }, { ...W0[1], pulled: true, pulledBy: "Keegan", pulledAt: "10/17/2026" }, { id: "w3", name: "Mud Cans", device: "Switch" }] };
  const out = plApplyIntent(server, client, intent, base);
  eq("apply: w1 keeps the office's rename AND gets the tick; Keegan's w2 tick stays; w3 survives", out.wallboxDevices.map(w => [w.id, w.name, !!w.pulled, w.pulledBy || ""]), [["w1", "Foyer Sconces", true, "Noah"], ["w2", "Garage Cans", true, "Keegan"], ["w3", "Mud Cans", false, ""]]);
  eq("apply: loads untouched by a wallbox tick", out.loads, server.loads);
  // remove honored, add kept
  const c2 = { ...base, wallboxDevices: [W0[0], { id: "w9", name: "New", device: "Dimmer" }] };
  const i2 = plDiffIntent(base, c2);
  eq("remove here is honored, add here is kept, server-only rows kept", plApplyIntent(server, c2, i2, base).wallboxDevices.map(w => w.id), ["w1", "w9", "w3"]);
  // bursts union
  const i3 = plMergeIntents(intent, plDiffIntent(client, { ...client, wallboxDevices: client.wallboxDevices.map(w => w.id === "w2" ? { ...w, device: "Dimmer" } : w) }));
  eq("burst: wallbox intents union like loads", i3.rows.wallboxDevices.changed, { w1: ["pulled", "pulledBy", "pulledAt"], w2: ["device"] });
  eq("burst with an old intent (no rows) keeps the new rows", plMergeIntents({ changed: {}, added: [], removed: [], keys: [] }, intent).rows.wallboxDevices.changed, { w1: ["pulled", "pulledBy", "pulledAt"] });
  // a job with no wallboxDevices: intent shape unchanged from v496
  eq("no wallbox array on either side → no `rows` in the intent", "rows" in plDiffIntent({ loads: [] }, { loads: [] }), false);
  // an old queued intent (no rows) that changed wallboxDevices whole-key still applies through the keys path
  const legacy = { changed: {}, added: [], removed: [], keys: ["wallboxDevices"] };
  eq("old queued intent → whole-key three-way path, as before", plApplyIntent(server, client, legacy, base).wallboxDevices.length, 3);
  // un-tick repair covers wallbox rows
  const merged = { ...server, wallboxDevices: server.wallboxDevices.map(w => w.id === "w2" ? { ...w, pulled: false } : w) };
  const rep = plRepairUnticks(merged, server);
  eq("plRepairUnticks: a merge-un-ticked wallbox row gets the server's tick back", [rep.repaired, rep.pl.wallboxDevices.find(w => w.id === "w2").pulled], [["Garage Cans"], true]);
}

// v555: removing a FieldInk load must archive concurrent office work.
{
  const row = { id: "fi1", origin: "fieldink", fieldLoadId: "rec", name: "Rec Room Perimeter Cans", watts: 100, pulled: false, assign: null };
  const base = { loads: [row], panels: [{ id: "p1" }] };
  const serverRow = { ...row, watts: 240, pulled: true, pulledBy: "Crew", assign: { panelId: "p1", moduleId: "m1", zone: 3 } };
  const server = { ...base, loads: [serverRow, { id: "foreign", name: "Added elsewhere" }] };
  const client = { ...base, loads: [], fieldRemovedLoads: { fi1: { load: row, removedAt: 100, fieldUpdatedAt: 100 } } };
  const intent = plDiffIntent(base, client);
  const out = plApplyIntent(server, client, intent, base);
  eq("FieldInk removal preserves server-only loads", out.loads, [{ id: "foreign", name: "Added elsewhere" }]);
  eq("archive captures the server's latest watts / tick / assignment", out.fieldRemovedLoads.fi1.load, serverRow);
  eq("removal keeps panel definitions", out.panels, server.panels);
  const remoteArchive = { untouched: { load: { id: "untouched" }, removedAt: 50, fieldUpdatedAt: 50 } };
  const merged = plApplyIntent({ ...server, fieldRemovedLoads: remoteArchive }, client, intent, base);
  eq("another device's archive entry survives", merged.fieldRemovedLoads.untouched, remoteArchive.untouched);
}

// Restore races must not discard a fresher archive or occupy a reused zone.
{
  const row = { id: "fi1", origin: "fieldink", fieldLoadId: "rec", name: "Rec Cans", watts: 100, assign: { panelId: "p", moduleId: "m", zone: 1 } };
  const entry = { load: row, removedAt: 100, fieldUpdatedAt: 100 };
  const base = { loads: [], fieldRemovedLoads: { fi1: entry } };
  const client = { loads: [row], fieldRemovedLoads: { fi1: { ...entry, removedAt: null, fieldUpdatedAt: 200 } } };
  const intent = plDiffIntent(base, client);
  const newer = { ...entry, load: { ...row, watts: 240, pulled: true, pulledBy: "Crew" } };
  const occupant = { id: "other", name: "New load", assign: row.assign };
  const server = { loads: [occupant], fieldRemovedLoads: { fi1: newer } };
  const before = JSON.stringify(server);
  const out = plApplyIntent(server, client, intent, base);
  const restored = out.loads.find(l => l.id === "fi1");
  eq("restore takes the freshest archived office fields", [restored.watts, restored.pulled, restored.pulledBy], [240, true, "Crew"]);
  eq("restore parks when a zone was occupied after the local snapshot", restored.assign, { panelId: "p", moduleId: null, zone: null });
  eq("restore does not mutate the server input", JSON.stringify(server), before);
  const alreadyActive = { ...server, loads: [occupant, { ...row, notes: "Restored elsewhere" }] };
  const activeBefore = JSON.stringify(alreadyActive);
  plApplyIntent(alreadyActive, client, intent, base);
  eq("a concurrent restore never mutates an already active server row", JSON.stringify(alreadyActive), activeBefore);
  const laterRemoval = { ...newer, removedAt: 300, fieldUpdatedAt: 300 };
  const late = plApplyIntent({ ...server, fieldRemovedLoads: { fi1: laterRemoval } }, client, intent, base);
  eq("older restore cannot override a later FieldInk deletion", late.loads, [occupant]);
  eq("later removal archive remains recoverable", late.fieldRemovedLoads.fi1, laterRemoval);
}

// v555: Wallbox archiving uses v554's per-row intent, preserving concurrent work.
{
  const row = { id: "wb1", origin: "fieldink", fieldLoadId: "fw", device: "Dimmer", pulled: false };
  const base = { loads: [], wallboxDevices: [row] };
  const client = { ...base, wallboxDevices: [], fieldRemovedWallboxDevices: { wb1: { load: row, removedAt: 10, fieldUpdatedAt: 10 } } };
  const latest = { ...row, pulled: true, pulledBy: "Crew", notes: "Keep" };
  const server = { ...base, wallboxDevices: [latest, { id: "wb2", name: "Added elsewhere" }] };
  const out = plApplyIntent(server, client, plDiffIntent(base, client), base);
  eq("wallbox removal preserves other device's new row", out.wallboxDevices, [{ id: "wb2", name: "Added elsewhere" }]);
  eq("wallbox archive captures latest server office work", out.fieldRemovedWallboxDevices.wb1.load, latest);
}

// v765: switch bank slots ride the same per-row intent: a phone ticking one
// slot never undoes another device's tick on a different slot or bank.
{
  const S0 = [{ id: "s1", bankId: "b1", n: 1, name: "Cans", leg: null }, { id: "s2", bankId: "b1", n: 2, name: "Pendants", leg: null }];
  const B0 = [{ id: "b1", spot: "Pantry closet", num: 1, boxSet: null, feedPulled: null }];
  const base = { loads: [], switchBanks: B0, switchBankSlots: S0, plRev: 3 };
  const client = { ...base, switchBankSlots: S0.map(s => s.id === "s1" ? { ...s, leg: { by: "Noah", at: "12/9/2026" } } : s) };
  const intent = plDiffIntent(base, client);
  eq("slot tick is a row change, not a whole key", [intent.rows.switchBankSlots.changed, intent.keys], [{ s1: ["leg"] }, []]);
  const server = { ...base, plRev: 6, switchBanks: [{ ...B0[0], boxSet: { by: "Gage", at: "12/9/2026" } }], switchBankSlots: [S0[0], { ...S0[1], leg: { by: "Gage", at: "12/9/2026" } }] };
  const out = plApplyIntent(server, client, intent, base);
  eq("both slot ticks kept", out.switchBankSlots.map(s => s.leg && s.leg.by), ["Noah", "Gage"]);
  eq("other device's bank tick kept", out.switchBanks[0].boxSet, { by: "Gage", at: "12/9/2026" });
}

if (fails) { console.error(`panel-loads-merge-test: ${fails} of ${n} checks failed`); process.exit(1); }
console.log(`panel-loads-merge-test: ${n} checks passed`);
