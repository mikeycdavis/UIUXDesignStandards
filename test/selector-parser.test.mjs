import test from "node:test";
import assert from "node:assert/strict";
import { analyzeSelector, classifySelector, composeBounded, splitHead, byteLength, LIMITS, OVER_CAP, satAdd, satMul } from "../scripts/lib/selector-parser.mjs";

const cls = (t, o) => classifySelector(t, o);

test("decided forms: only G, P and the restricted not production", () => {
  for (const s of [":focus", "a:focus-visible", ".a > .b:hover", "a:not(:focus-visible)", ":focus-within", "a:active", "*:focus", "#x.y[z]:focus", "a:not( .b )", '[a="b"]:focus']) {
    assert.equal(cls(s, { raw: true }), null, s);
  }
  // outside G, never malformed
  for (const s of ["li:nth-child(2n+1)", "input[type=text]:focus", ":disabled", ":checked", ":visited", ":link", ":first-child", ":empty", ":root", "a:not(.b .c)", "a:not(:disabled)"]) {
    assert.notEqual(cls(s), null, s);
    assert.notEqual(cls(s), "malformed", s);
  }
});

test("malformed", () => {
  for (const s of ["", "> :focus", ":not()", "a[", "a[b=]", ":not(.a", ".a)", ":focus..x", "a::", "&", ":not(,)", ":not(.a,)"]) {
    assert.equal(cls(s), "malformed", s);
  }
  assert.equal(cls("& .a", { head: true }), null);
  assert.equal(cls("> .a", { head: true }), null);
  assert.equal(cls('[a="x', {}), "malformed");
});

test("valid but unsupported is not malformed", () => {
  assert.equal(cls(":foo"), "functional");
  assert.equal(cls(":foo(x)"), "functional");
  assert.equal(cls("ns|a"), "syntax");
  assert.equal(cls(".a\\:b"), "escape");
  assert.equal(cls("%ph"), "placeholder");
  assert.equal(cls("::before"), "syntax");
  assert.equal(cls(".a\\ "), "escape"); // an escaped space is a valid class name (N3)
});

test("bounds", () => {
  assert.equal(cls("a".repeat(4097)), "bound");
  assert.equal(cls("a".repeat(4096)), null);
  // functional arguments are not read, so nesting them costs no depth: they stay functional within the byte bound
  const nest = (d) => ":is(".repeat(d) + "a" + ")".repeat(d);
  for (const d of [31, 32, 33, 500]) assert.equal(cls(nest(d)), "functional", String(d));
  assert.equal(cls(nest(1000)), "bound"); // 4 * 1000 + 1 + 1000 > 4096
});

test("saturating arithmetic", () => {
  assert.equal(satAdd(Number.MAX_SAFE_INTEGER, 5, 10), 11);
  assert.equal(satMul(1e9, 1e9, 10), 11);
  assert.equal(satMul(0, 1e9, 10), 0);
  assert.equal(satMul(3, 3, 10), 9);
});

test("compose: 24-level `& &` is refused fast without expansion", () => {
  let parents = ["a"];
  const budget = { composedBytes: 0 };
  const t0 = Date.now();
  let refused = false;
  for (let i = 0; i < 24; i++) {
    parents = composeBounded("& &", parents, false, budget);
    if (parents.includes(OVER_CAP)) { refused = true; break; }
  }
  assert.ok(refused);
  assert.ok(Date.now() - t0 < 500);
});

test("compose: branches 256 ok, 257 refused", () => {
  const head = (n) => Array.from({ length: n }, (_, i) => `.c${i}`).join(",");
  assert.equal(composeBounded(head(256), ["a"], false, { composedBytes: 0 }).length, 256);
  assert.deepEqual(composeBounded(head(257), ["a"], false, { composedBytes: 0 }), [OVER_CAP]);
  assert.deepEqual(composeBounded(head(16), Array(17).fill("a"), false, { composedBytes: 0 }), [OVER_CAP]);
});

test("compose: basic forms", () => {
  const b = () => ({ composedBytes: 0 });
  assert.deepEqual(composeBounded(".b", [".a"], false, b()), [".a .b"]);
  assert.deepEqual(composeBounded("&:focus", [".a", ".c"], false, b()), [".a:focus", ".c:focus"]);
  assert.deepEqual(composeBounded("&-x", [".a"], false, b()), [".a-x"]);
  assert.deepEqual(composeBounded(".b", [".a"], true, b()), [".b"]);
  assert.deepEqual(composeBounded(".b", [""], false, b()), [".b"]);
});

test("compose: stylesheet budget saturates in source order", () => {
  const budget = { composedBytes: 0 };
  const parent = ["p".repeat(3000)];
  let bound = -1;
  for (let i = 0; i < 40; i++) {
    const r = composeBounded(".x", parent, false, budget);
    if (r[0] === OVER_CAP) { bound = i; break; }
  }
  assert.ok(bound > 0 && bound < 40);
  assert.deepEqual(composeBounded(".y", [".a"], false, budget), [OVER_CAP]);
});

test("1 MB head is bound without scanning cost", () => {
  const t0 = Date.now();
  assert.equal(cls("a,".repeat(500000)), "bound");
  assert.ok(Date.now() - t0 < 200);
});

import { parseBlocks } from "../scripts/lib/rule-tree.mjs";

test("mutation kills: byte length, saturating multiply, exact stylesheet budget", () => {
  assert.equal(byteLength("\u{1F600}"), 4);
  assert.equal(byteLength("é"), 2);
  assert.equal(byteLength("€"), 3);
  assert.equal(satMul(3, 4, 10), 11);
  const room = (spent, parent, head) => composeBounded(head, [parent], false, { composedBytes: spent });
  // ".a .b" is 5 bytes: exactly filling the stylesheet total is read, one byte over is bound
  assert.deepEqual(room(65536 - 5, ".a", ".b"), [".a .b"]);
  assert.deepEqual(room(65536 - 4, ".a", ".b"), [OVER_CAP]);
});

test("mutation kills: argument grammars", () => {
  for (const s of [":not(.a,,.b)", ":not(,.a)", ":not()", ":not(,)", ":not(.a,)", "[a=]", ":foo(\"x)", ":is(.a"]) {
    assert.equal(classifySelector(s), "malformed", s);
  }
  assert.equal(classifySelector(".\u00e9:focus"), "syntax");
  assert.equal(classifySelector("\u00e9:focus"), "syntax");
  // outside G: valid, so never malformed (the parser does not read inside these)
  for (const s of [":lang(en, fr)", ":is(.a,,.b)", ":is(,.a)", ":is(,)", ":is(.a,)", ":where(.a,)", ":dir(x)", ":is()", ":dir()", ":dir(-)", ":has(,)", ":nth-child(2n+)", ":lang(en,)"]) {
    assert.equal(classifySelector(s), "functional", s);
  }
  // the restricted not production: exactly one allowed simple selector
  for (const s of [":not(.a)", ":not( #a )", ":not([x])", ':not([x="y"])', ":not(:hover)", ":not(:focus-visible)", ":not(a)", ":not(*)"]) assert.equal(classifySelector(s, { raw: true }), null, s);
  for (const s of [":not(.a .b)", ":not(.a, .b)", ":not(.a > .b)", ":not(:not(.a))", ":not(&)", ":not(::before)", ":not(:disabled)", ":not(:is(.a))", ":not([x=y])"]) assert.equal(classifySelector(s, { raw: true }), "functional", s);
  assert.equal(classifySelector(":not"), "functional"); // :not is not a no-argument pseudo-class
  assert.equal(classifySelector(":focus(x)"), "functional"); // a P member takes no argument
});

test("grammar modes: & and a trailing combinator", () => {
  const a = (t, o) => analyzeSelector(t, o);
  for (const [mode, kind] of [["sass", "malformed"], ["css", "syntax"], ["less", "syntax"]]) {
    for (const t of ["&:focus", ".a&", "&&"]) {
      const r = a(t, { head: true, hasParent: false, mode });
      assert.equal(r.kind, kind, mode + t);
      assert.equal(r.unmodelled, true, mode + t);
    }
    for (const t of [".a&", "&&"]) assert.equal(a(t, { head: true, hasParent: true, mode }).kind, kind, mode + t);
    assert.equal(a("> &", { head: true, hasParent: true, mode }).kind, kind, mode);
    assert.equal(a("&:focus", { head: true, hasParent: true, mode }).kind, null, mode);
    assert.equal(a("& > a", { head: true, hasParent: true, mode }).kind, null, mode);
    assert.equal(a("&-x", { head: true, hasParent: true, mode }).kind, "syntax", mode); // valid Sass, but a suffix join is outside G
  }
  assert.equal(a(".a >", { mode: "less" }).kind, "syntax");
  assert.equal(a(".a >", { mode: "less" }).unmodelled, true);
  assert.equal(a(".a > > b", { mode: "less" }).kind, "malformed");
  assert.equal(a(".a >", { mode: "css" }).kind, "malformed");
  assert.equal(a(".a > > b", { mode: "css" }).kind, "malformed");
  // Dart Sass omits a trailing or doubled combinator member (pinned compiler): valid-but-unsupported, unmodelled
  for (const t of [".a >", ".a > > b", ".a >> b"]) {
    const r = a(t, { mode: "sass" });
    assert.deepEqual([r.kind, r.unmodelled], ["syntax", true], t);
  }
  // a non-ASCII class name is valid in every engine: outside G, but not a head defect
  for (const mode of ["css", "sass", "less"]) assert.deepEqual([a(".\u00e9", { mode }).kind, a(".\u00e9", { mode }).unmodelled], ["syntax", false], mode);
});

test("mutation kills: a head with no parent, and a leading combinator with &", () => {
  assert.equal(classifySelector("&:focus", { head: true, hasParent: false }), "malformed");
  assert.equal(classifySelector("> .a", { head: true, hasParent: false }), "malformed");
  assert.equal(classifySelector("&:focus", { head: true, hasParent: true }), null);
  assert.equal(classifySelector("> .a &", { head: true, hasParent: true }), "malformed");
  assert.equal(classifySelector("> .a", { head: true, hasParent: true }), null);
});

test("mutation kills: head cap, refused parents, quoted separators", () => {
  const wide = Array.from({ length: 200 }, (_, i) => ".c".padEnd(24, "x") + (i % 10)).join(",");
  assert.equal(wide.length > 4096, true);
  assert.deepEqual(composeBounded(wide, [""], false, { composedBytes: 0 }), [OVER_CAP]);
  assert.deepEqual(composeBounded(".x", [OVER_CAP], false, { composedBytes: 0 }), [OVER_CAP]);
  assert.equal(splitHead('[a=","], :focus').length, 2);
  assert.equal(splitHead('[a="]"], :focus').length, 2);
});

test("mutation kills: the rule tree marks root parents, depth and bound reasons", () => {
  assert.equal(parseBlocks("&:focus{outline:none;}")[0].reasons[0], "malformed");
  assert.equal(parseBlocks("+ .c:focus{outline:none;}")[0].reasons[0], "malformed");
  const deep = parseBlocks("a{".repeat(33) + "}".repeat(33));
  assert.equal(deep[32].reasons[0], "bound");
  assert.equal(deep[31].reasons[0], null);
});

test("escapes and placeholders are scanned, never decoded: malformed beats them, and a lone backslash is malformed", () => {
  assert.equal(classifySelector(".a\\:b [x=]"), "malformed");
  assert.equal(classifySelector("%ph .a&", { head: true }), "malformed");
  assert.equal(classifySelector("%ph [x"), "malformed");
  assert.equal(classifySelector(".a\\"), "malformed");
  assert.equal(classifySelector(".a\\:b"), "escape");
  assert.equal(classifySelector(".\\31 x"), "escape");
  assert.equal(classifySelector(":\\66 ocus"), "escape");
  assert.equal(classifySelector("%ph"), "placeholder");
  assert.equal(classifySelector("a%ph:focus"), "placeholder");
  assert.equal(classifySelector(".a\\:b %ph"), "escape");
});

test("mutation kills: escape in a type selector, percent after a digit, an escaped pseudo name is outside G", () => {
  assert.equal(classifySelector("\\31 x:focus"), "escape");
  assert.equal(classifySelector("a5%b"), "placeholder");
  assert.equal(classifySelector("50%"), "syntax"); // a keyframe selector: outside G, not malformed
  assert.equal(classifySelector(":\\66 ocus"), "escape"); // an escaped name is never decoded
  assert.equal(classifySelector(":foo"), "functional");
});

test("WPT-driven: the parser does not read inside functional arguments; only a defect outside them is malformed", () => {
  const css = (t) => analyzeSelector(t, { mode: "css" });
  for (const t of [":is(.a, 123)", ":where(.a, [x=])", ":has(:is(.a, 123))", ":is(.a, :is(1, .b)) x", ":is(.a, :not())", ":has(.a, 123)", ".a:has(.b:has(.c))", ":host(:not(.a .b))", ":host-context(.a .b)", ":not(.a, 123)"]) {
    assert.equal(css(t).kind, "functional", t);
  }
  for (const t of [":is(.a, 123) >", ":is(.a, 123) [x="]) assert.equal(css(t).kind, "malformed", t);
  // an attribute block swallows parentheses, so this `)` closes nothing
  assert.equal(css(":is(# C4[x=)").kind, "malformed");
  // an attribute namespace prefix or operator is valid syntax outside G
  for (const t of ["[*|att]", "[|att]", "[ns|att]", "[a|=b]", "[a~=b]", "[a=b]", '[a="b" i]']) assert.equal(css(t).kind, "syntax", t);
  // N1: a nested or unterminated `[` inside :is()/:where() cannot make the group look closed - the parser never reads inside it
  for (const t of [":is([x][[x])", ":is([x=[y])", ":where([x][[x])", ":is([[x])"]) assert.equal(css(t).kind, "functional", t);
});

test("mutation kills: quotes in arguments, doubled combinators in arguments, escaped parent suffix", () => {
  const css = (t) => analyzeSelector(t, { mode: "css" });
  // a quoted `)` inside an unmodelled function argument does not close the :is() list
  assert.equal(css(':is(:foo(")"), 123) x').kind, "functional");
  assert.equal(css(':is(:foo(")"), 123) >').kind, "malformed");
  // a doubled combinator inside a function argument is not read (outside G): never decided
  for (const mode of ["css", "sass", "less"]) assert.equal(analyzeSelector(":not(.a > > b)", { mode }).kind, "functional", mode);
  // an escaped suffix of the parent reference is never decoded: valid, not decided
  assert.equal(analyzeSelector("&\\:x", { head: true, hasParent: true, mode: "sass" }).kind, "escape");
  // a valid non-ASCII type, class and id name is outside G
  for (const t of ["\u00e9", ".\u00e9", "#\u00e9", "a.\u00e9"]) assert.equal(css(t).kind, "syntax", t);
});

test("N1-N3 at the unit level: Dart Sass rejection is modelled for the pinned forms only", () => {
  for (const t of [":is(,)", ":where()", ":where(.a,)", ":is(.a, 123)"]) assert.equal(analyzeSelector(t, { mode: "sass" }).compilerRejected, true, t);
  for (const t of [":is(.a)", ":where(.a, .b)", ":is(:dir(1))"]) assert.notEqual(analyzeSelector(t, { mode: "sass" }).compilerRejected, true, t);
  for (const t of [":is(,)", ":where()"]) assert.notEqual(analyzeSelector(t, { mode: "css" }).compilerRejected, true, t);
});
