// Phones: the + Meeting button steps out of the way (Koy 2026-12-02: "this meeting
// pop up blocks things in the app on a phone"). SW v709.
// Run: node scripts/meeting-fab-tuck-test.js   Exit 0 = all pass. Wired into `prebuild`.
//
// mtgIsTypingEl / mtgFabTuckOn / useMtgFabTuck are extracted LIVE from src/App.js
// and run in jsdom with the real React, so the test can't drift from the button.
//
// Pinned:
//  1. Phone: focus a text box, a textarea or a rich editor (contenteditable) -> hidden;
//     focus leaves -> back. A checkbox or a button never hides it.
//  2. Phone: scroll a list down -> hidden; scroll up a little -> back; back at the top -> back.
//  3. Scrolling inside the open Add to a meeting sheet never hides it.
//  4. Computer (no touch, wide window) -> never hides.
//  5. Hidden means not tappable (pointer-events:none) and the button reads its tuck flag.
"use strict";
const fs = require("fs");
const path = require("path");
const assert = require("assert");
const { JSDOM } = require("jsdom");

const src = fs.readFileSync(path.join(__dirname, "..", "src", "App.js"), "utf8");
function extractFn(name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`could not find function ${name} in src/App.js`);
  let depth = 0, seen = false;
  for (let i = src.indexOf("{", start); i < src.length; i++) {
    const c = src[i];
    if (c === "{") { depth++; seen = true; } else if (c === "}") { depth--; if (seen && depth === 0) return src.slice(start, i + 1); }
  }
  throw new Error(`unterminated ${name}`);
}
const code = [extractFn("mtgIsTypingEl"), extractFn("mtgFabTuckOn"), extractFn("useMtgFabTuck")].join("\n");

let pass = 0;
const t = (name, fn) => { fn(); pass++; console.log("  ok  " + name); };

function setup({ mobile, width, coarse }) {
  const dom = new JSDOM(`<!doctype html><body><div id="root"></div><div id="list" style="overflow:auto"></div><div class="mi-sheet"><div id="inner"></div></div>
    <input id="txt" type="text"><input id="cb" type="checkbox"><textarea id="ta"></textarea><div id="ce" contenteditable="true"></div><button id="btn">x</button></body>`, { pretendToBeVisual: true });
  const w = dom.window;
  global.window = w; global.document = w.document;
  global.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(w, "innerWidth", { value: width, configurable: true });
  w.matchMedia = q => ({ matches: /coarse/.test(q) ? coarse : false });
  // jsdom has no layout: give the sticky contentEditable the real browser behavior.
  Object.defineProperty(w.document.getElementById("ce"), "isContentEditable", { value: true });
  delete require.cache[require.resolve("react")]; delete require.cache[require.resolve("react-dom/client")];
  const React = require("react");
  const { createRoot } = require("react-dom/client");
  const { act } = React;
  const factory = new Function("React", "useState", "useEffect", "ON_MOBILE", code + "\nreturn { mtgIsTypingEl, mtgFabTuckOn, useMtgFabTuck };");
  const fns = factory(React, React.useState, React.useEffect, mobile);
  let tucked = null;
  function Probe() { tucked = fns.useMtgFabTuck(); return React.createElement("i"); }
  const root = createRoot(w.document.getElementById("root"));
  act(() => { root.render(React.createElement(Probe)); });
  const flush = () => act(() => { w.document.body.offsetHeight; }); // settle state
  const wait0 = () => new Promise(r => setTimeout(r, 5));
  const scrollTo = (el, top) => act(() => {
    Object.defineProperty(el, "scrollTop", { value: top, configurable: true, writable: true });
    el.dispatchEvent(new w.Event("scroll"));
  });
  const $ = id => w.document.getElementById(id);
  return { w, act, $, get tucked() { return tucked; }, flush, wait0, scrollTo, root, fns };
}

(async () => {
  // 1 + 2 + 3 on a phone
  const p = setup({ mobile: true, width: 390, coarse: true });
  t("phone: shows at rest", () => assert.strictEqual(p.tucked, false));
  for (const id of ["txt", "ta", "ce"]) {
    p.act(() => { p.$(id).focus(); });
    t(`phone: typing in #${id} hides it`, () => assert.strictEqual(p.tucked, true));
    p.act(() => { p.$(id).blur(); });
    await p.act(async () => { await p.wait0(); });
    t(`phone: leaving #${id} brings it back`, () => assert.strictEqual(p.tucked, false));
  }
  for (const id of ["cb", "btn"]) {
    p.act(() => { p.$(id).focus(); });
    t(`phone: focusing #${id} keeps it showing`, () => assert.strictEqual(p.tucked, false));
    p.act(() => { p.$(id).blur(); });
  }
  const list = p.$("list");
  p.scrollTo(list, 100); p.scrollTo(list, 160);
  t("phone: scrolling a list down hides it", () => assert.strictEqual(p.tucked, true));
  p.scrollTo(list, 140);
  t("phone: scrolling up a little brings it back", () => assert.strictEqual(p.tucked, false));
  p.scrollTo(list, 300);
  t("phone: down again hides it", () => assert.strictEqual(p.tucked, true));
  p.scrollTo(list, 0);
  t("phone: back at the top shows it", () => assert.strictEqual(p.tucked, false));
  p.scrollTo(list, 50); p.scrollTo(list, 30); p.scrollTo(list, 34);
  t("phone: a tiny wiggle does nothing", () => assert.strictEqual(p.tucked, false));
  const inner = p.$("inner");
  p.scrollTo(inner, 100); p.scrollTo(inner, 400);
  t("phone: scrolling inside the Add to a meeting sheet never hides it", () => assert.strictEqual(p.tucked, false));
  p.act(() => { p.$("txt").focus(); }); p.scrollTo(list, 50); p.scrollTo(list, 10);
  t("phone: scrolling up while still typing stays hidden", () => assert.strictEqual(p.tucked, true));
  p.act(() => { p.$("txt").blur(); }); await p.act(async () => { await p.wait0(); });
  p.act(() => p.root.unmount());

  // narrow window with no touch (a squeezed laptop window) still counts as a phone
  const n = setup({ mobile: false, width: 600, coarse: false });
  n.act(() => { n.$("txt").focus(); });
  t("narrow window: typing hides it", () => assert.strictEqual(n.tucked, true));
  n.act(() => n.root.unmount());

  // 4 computer
  const c = setup({ mobile: false, width: 1400, coarse: false });
  c.act(() => { c.$("txt").focus(); });
  t("computer: typing never hides it", () => assert.strictEqual(c.tucked, false));
  c.scrollTo(c.$("list"), 100); c.scrollTo(c.$("list"), 500);
  t("computer: scrolling never hides it", () => assert.strictEqual(c.tucked, false));
  c.act(() => c.root.unmount());

  // 5 wiring in the real button
  const qa = src.slice(src.indexOf("function MtgQuickAdd("), src.indexOf("function MtgQuickAddBody("));
  t("MtgQuickAdd uses the tuck hook before its early return", () => {
    const h = qa.indexOf("useMtgFabTuck()"), r = qa.indexOf("if (!kinds.length) return null;");
    assert.ok(h > 0 && r > h);
  });
  t("hidden button is not tappable and not in the tab order", () => {
    assert.ok(/\.mi-fab\.tuck\{[^}]*pointer-events:none/.test(qa));
    assert.ok(/className=\{"mi-fab" \+ \(tucked && !open \? " tuck" : ""\)\}/.test(qa));
    assert.ok(/tabIndex=\{tucked && !open \? -1 : undefined\}/.test(qa));
  });
  console.log(`meeting-fab-tuck-test: ${pass} passed`);
  process.exit(0);
})().catch(e => { console.error("meeting-fab-tuck-test FAILED:", e && e.stack || e); process.exit(1); });
