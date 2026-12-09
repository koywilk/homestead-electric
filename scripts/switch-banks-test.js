// v765 RA3 switch banks: runs the CURRENT model bodies from src/App.js
// (between "// ── RA3 SWITCH BANKS (v765" and "// ── end RA3 SWITCH BANKS model").
const fs = require("fs"), vm = require("vm"), path = require("path");
const src = fs.readFileSync(path.join(__dirname, "..", "src", "App.js"), "utf8");
const a = src.indexOf("// ── RA3 SWITCH BANKS (v765"), b = src.indexOf("// ── end RA3 SWITCH BANKS model");
if (a < 0 || b < 0) { console.error("switch-banks-test: markers not found"); process.exit(1); }
const ctx = {};
vm.createContext(ctx);
vm.runInContext(src.slice(a, b) + "\nObject.assign(this, { SB_MAX, sbBanks, sbSlots, sbIsOn, sbNextNum, sbBankName, sbModel, sbSaveBank, sbRemoveBank, sbToggle, sbFind, sbSheetHtml });", ctx);
let fails = 0, n = 0;
const ok = (name, cond) => { n++; if (!cond) { fails++; console.error("FAIL", name); } };
let id = 0; const mk = () => "x" + (++id);
const rows = (...names) => [0, 1, 2, 3].map(i => ({ name: names[i] || "", room: names[i] ? "Room" : "", device: i === 1 ? "Switch" : "Dimmer" }));

ok("max is 4", ctx.SB_MAX === 4);
ok("off on an empty job", !ctx.sbIsOn({}));
ok("off on plain RA3", !ctx.sbIsOn({ lutronLine: "ra3" }));
ok("on for RA3 with keypads", ctx.sbIsOn({ lutronLine: "ra3kp" }));
ok("off for HomeWorks even with banks", !ctx.sbIsOn({ lutronLine: "homeworks", switchBanks: [{ id: "a" }] }));
ok("on when banks exist and no line picked", ctx.sbIsOn({ switchBanks: [{ id: "a" }] }));
ok("off for plain RA3 even with banks", !ctx.sbIsOn({ lutronLine: "ra3", switchBanks: [{ id: "a" }] }));

let r = ctx.sbSaveBank([], [], { spot: "Primary closet", where: "Behind door", feed: "14", rows: rows("Cans", "Sconces") }, mk);
ok("first bank in a spot is 1", r.bank.num === 1 && r.banks.length === 1);
ok("two named slots saved", r.slots.length === 2 && r.slots[0].n === 1 && r.slots[1].n === 2);
ok("device kept", r.slots[1].device === "Switch" && r.slots[0].device === "Dimmer");
ok("ticks start empty", r.slots.every(s => s.leg === null && s.installed === null && s.works === null) && r.bank.boxSet === null);
let banks = r.banks, slots = r.slots;
r = ctx.sbSaveBank(banks, slots, { spot: " primary CLOSET ", rows: rows("Fan") }, mk);
ok("second bank in same spot (case/space) is 2", r.bank.num === 2);
banks = r.banks; slots = r.slots;
r = ctx.sbSaveBank(banks, slots, { spot: "Mech room", rows: rows("Gym") }, mk);
ok("another spot starts at 1", r.bank.num === 1);
banks = r.banks; slots = r.slots;
ok("bank name", ctx.sbBankName(banks[1]) === "primary CLOSET · Bank 2");

// tick a slot, then edit the bank: ticks stay on the slot kept by position
const b1 = banks[0];
slots = ctx.sbToggle(slots, slots.find(s => s.bankId === b1.id && s.n === 1).id, "leg", "Gage");
ok("tick stamps who", slots.find(s => s.bankId === b1.id && s.n === 1).leg.by === "Gage");
r = ctx.sbSaveBank(banks, slots, { id: b1.id, spot: "Primary closet", where: "x", feed: "", rows: rows("Cans renamed", "", "New load") }, mk);
const mine = r.slots.filter(s => s.bankId === b1.id);
ok("edit keeps number", r.bank.num === 1);
ok("edit keeps slot 1 tick", mine.find(s => s.n === 1).leg && mine.find(s => s.n === 1).name === "Cans renamed");
ok("cleared slot 2 removed, slot 3 added", mine.length === 2 && !mine.some(s => s.n === 2) && mine.some(s => s.n === 3 && s.leg === null));
ok("other banks' slots untouched", r.slots.filter(s => s.bankId !== b1.id).length === slots.filter(s => s.bankId !== b1.id).length);
banks = r.banks; slots = r.slots;
ok("untick clears", ctx.sbToggle(slots, mine.find(s => s.n === 1).id, "leg", "G").find(s => s.id === mine.find(x => x.n === 1).id).leg === null);
// moving a bank to another spot renumbers it there
r = ctx.sbSaveBank(banks, slots, { id: b1.id, spot: "Mech room", rows: rows("Cans renamed") }, mk);
ok("moved bank renumbered in new spot", r.bank.num === 2);
ok("never more than 4 slots", ctx.sbSaveBank([], [], { spot: "S", rows: [...rows("a", "b", "c", "d"), { name: "e" }] }, mk).slots.length === 4);
ok("no spot name still saves as No spot label", ctx.sbBankName({ spot: "", num: 1 }) === "No spot · Bank 1");

// model + find
const m = ctx.sbModel({ switchBanks: banks, switchBankSlots: slots });
ok("model groups spots in order", m.spots.map(s => s.name).join("|") === "Primary closet|Mech room");
ok("model counts named slots", m.n === slots.length && m.legs === 1);
const hits = ctx.sbFind(m, "renamed");
ok("find gives bank and slot", hits.length === 1 && hits[0].where === "Primary closet · Bank 1 · slot 1");
ok("empty find", ctx.sbFind(m, "  ").length === 0);
// remove
const rm = ctx.sbRemoveBank(banks, slots, b1.id);
ok("remove drops bank and its slots only", rm.banks.length === banks.length - 1 && !rm.slots.some(s => s.bankId === b1.id) && rm.slots.length === slots.filter(s => s.bankId !== b1.id).length);
ok("next number after delete skips the gap", ctx.sbNextNum(rm.banks, "Primary closet") === 3);

// v766 Download PDF sheet
const sheet = ctx.sbSheetHtml({ model: m, head: "<div id='H'></div>", foot: "<div id='F'></div>", keypads: [{ name: "KP-1 <b>", room: "Kitchen", floor: "Main Level", buttons: 4, status: "Pulled" }, { name: "  " }] });
ok("sheet has head and foot", sheet.includes("id='H'") && sheet.includes("id='F'"));
ok("sheet lists every spot and bank", m.spots.every(sp => sheet.includes(sp.name)) && sheet.includes("Bank 2"));
ok("sheet prints 4 rows per bank, open slots as Open", (sheet.match(/<tr class="open">/g) || []).length === m.spots.reduce((a, sp) => a + sp.banks.reduce((b, bk) => b + (4 - bk.slots.length), 0), 0));
ok("sheet shows a tick as who", sheet.includes("Gage"));
ok("sheet escapes text", sheet.includes("KP-1 &lt;b&gt;") && !sheet.includes("KP-1 <b>"));
ok("sheet skips unnamed keypads", (sheet.match(/<td class="ld">KP/g) || []).length === 1);
ok("sheet has no yellow or brown", !/#(eab308|facc15|fde047|ca8a04|a16207|92400e|78350f|b45309|8b4513)/i.test(sheet));
ok("empty job sheet", ctx.sbSheetHtml({ model: ctx.sbModel({}), head: "", foot: "" }).includes("No switch banks on this job yet."));

if (fails) { console.error(`switch-banks-test: ${fails} of ${n} failed`); process.exit(1); }
console.log(`switch-banks-test: ${n} checks passed`);
