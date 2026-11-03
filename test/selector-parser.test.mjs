import test from "node:test";
import assert from "node:assert/strict";
import { analyzeSelector, classifySelector, composeBounded, splitHead, byteLength, LIMITS, OVER_CAP, satAdd, satMul } from "../scripts/lib/selector-parser.mjs";

const cls = (t, o) => classifySelector(t, o);

test("decided forms", () => {
  for (const s of [":focus", "a:focus-visible", ".a > .b:hover", "input[type=text]:focus", "a:not(:focus-visible)", ":focus-within", "li:nth-child(2n+1)"]) {
    const r = cls(s);
    assert.ok(r === null || r === "functional", `${s} -> ${r}`);
  }
  assert.equal(cls(":focus"), null);
  assert.equal(cls("a:not(:focus-visible)"), null);
});

test("malformed", () => {
  for (const s of ["", "> :focus", ":not()", "a[", "a[b=]", ":not(.a", ".a)", ":focus..x", "a::", "&"]) {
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
});

test("bounds", () => {
  assert.equal(cls("a".repeat(4097)), "bound");
  assert.equal(cls("a".repeat(4096)), null);
  const nest = (d) => ":is(".repeat(d) + "a" + ")".repeat(d);
  assert.equal(cls(nest(31)), "functional");
  assert.equal(cls(nest(32)), "functional");
  assert.equal(cls(nest(33)), "bound");
  assert.equal(cls(nest(33), { depthUsed: 0 }), "bound");
  assert.equal(cls(nest(5), { depthUsed: 30 }), "bound");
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
  for (const s of [":not(.a,,.b)", ":not(,.a)", ":lang(n odd)", ":lang(en,)", ":dir()", ":nth-of-type(2n of .a)", "[a~b]", "[a~bc]", "[a^]", ":foo(\"x)", ":nth-child(2n+)"]) {
    assert.equal(classifySelector(s), "malformed", s);
  }
  assert.equal(classifySelector(".\u00e9:focus"), "syntax");
  assert.equal(classifySelector("\u00e9:focus"), "syntax");
  assert.equal(classifySelector(":lang(en, fr)"), "functional");
  for (const s of [":is(.a,,.b)", ":is(,.a)", ":is(,)", ":is(.a,)", ":where(.a,)", ":dir(x)", ":is()"]) assert.equal(classifySelector(s), "functional", s);
  for (const s of [":not(,)", ":not(.a,)", ":has(,)", ":dir()", ":dir(1)", ":dir(a b)"]) assert.equal(classifySelector(s), "malformed", s);
  assert.equal(analyzeSelector(":lang(*)").unknownName, true);
  assert.equal(analyzeSelector(":lang(*-en)").unknownName, true); // an unquoted wildcard is not an identifier
  assert.equal(analyzeSelector(':lang("*-en")', { raw: true }).unknownName, true); // engines disagree on a quoted range
  for (const t of [":lang(\u00e9)", ":lang(-x)", ':lang("en")']) assert.notEqual(analyzeSelector(t, { raw: true }).kind, "malformed", t);
  for (const t of [":lang(1)", ":lang(-)", ":lang(-1)", ":lang(en fr)"]) assert.equal(analyzeSelector(t, { raw: true }).kind, "malformed", t);
  assert.equal(analyzeSelector(":not(::before)").unknownName, true);
  assert.equal(analyzeSelector(":is(::before)").unknownName, false); // :is() and :where() drop only the member
  assert.equal(analyzeSelector(":where(:not(:foo))").unknownName, false);
  assert.equal(analyzeSelector(":is(:foo) :not(:foo)").unknownName, true);
});

test("grammar modes: & and a trailing combinator", () => {
  const a = (t, o) => analyzeSelector(t, o);
  for (const [mode, kind, soft] of [["sass", "malformed", false], ["css", "syntax", true], ["less", "syntax", true]]) {
    for (const t of ["&:focus", ".a&", "&&"]) {
      const r = a(t, { head: true, hasParent: false, mode });
      assert.equal(r.kind, kind, mode + t);
      assert.equal(r.soft, soft, mode + t);
      assert.equal(r.unmodelled, soft, mode + t);
    }
    assert.equal(a("> &", { head: true, hasParent: true, mode }).kind, kind, mode);
    assert.equal(a("&:focus", { head: true, hasParent: true, mode }).kind, null, mode);
  }
  assert.equal(a(".a >", { mode: "less" }).kind, "syntax");
  assert.equal(a(".a >", { mode: "less" }).soft, true);
  assert.equal(a(".a > > b", { mode: "less" }).kind, "malformed");
  assert.equal(a(".a >", { mode: "css" }).kind, "malformed");
  assert.equal(a(".a > > b", { mode: "css" }).kind, "malformed");
  // Dart Sass omits a trailing or doubled combinator member (pinned compiler): valid-but-unsupported, list-safe, unmodelled
  for (const t of [".a >", ".a > > b", ".a >> b"]) {
    const r = a(t, { mode: "sass" });
    assert.deepEqual([r.kind, r.soft, r.unmodelled], ["syntax", true, true], t);
  }
  assert.equal(a(":not(.a) >", { mode: "sass" }).unmodelled, true);
  // a non-ASCII class name is valid in every engine: unsupported but list-safe
  for (const mode of ["css", "sass", "less"]) {
    const r = a(".\u00e9", { mode });
    assert.deepEqual([r.kind, r.soft, r.hard], ["syntax", true, false], mode);
  }
  assert.equal(a(".a:foo &", { head: true, hasParent: false, mode: "css" }).soft, false); // another unlisted form: not list-safe
  assert.equal(a("ns|a", {}).soft, false);
  assert.equal(a("ns|a &", { head: true, hasParent: false, mode: "css" }).soft, false); // a hard member beside it
  assert.equal(a("ns|a &", { head: true, hasParent: false, mode: "css" }).unmodelled, true);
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

test("mutation kills: escape in a type selector, percent after a digit, escaped pseudo name is not an unknown name", () => {
  assert.equal(classifySelector("\\31 x:focus"), "escape");
  assert.equal(classifySelector("a5%b"), "malformed");
  assert.equal(classifySelector("50%"), "malformed");
  assert.equal(analyzeSelector(":\\66 ocus").unknownName, true); // an escaped name is never decoded, so it may name nothing a browser knows
  assert.equal(analyzeSelector(":foo").unknownName, true);
});

test("WPT-driven: forgiving lists drop a member that does not parse; attribute namespaces; :has in :has; one compound in :host()", () => {
  const css = (t) => analyzeSelector(t, { mode: "css" });
  // :is() and :where() drop an unparseable member, however it fails; a defect outside the forgiving list stays malformed
  for (const t of [":is(.a, 123)", ":where(.a, [x=])", ":has(:is(.a, 123))", ":is(.a, :is(1, .b)) x", ":is(.a, :not())"]) assert.equal(css(t).kind, "functional", t);
  for (const t of [":is(.a, 123) >", ":is(.a, 123) [x=", ":not(.a, 123)", ":has(.a, 123)"]) assert.equal(css(t).kind, "malformed", t);
  // an attribute block swallows parentheses, so this `)` closes nothing
  assert.equal(css(":is(# C4[x=)").kind, "malformed");
  // an attribute namespace prefix is valid syntax the detector does not decide, and a browser rejects an undeclared one: the list is undecided
  for (const t of ["[*|att]", "[|att]", "[ns|att]"]) assert.deepEqual([css(t).kind, css(t).hard], ["syntax", true], t);
  assert.equal(css("[a|=b]").kind, null);
  // :has() inside :has() and a complex selector in :host() make the whole list invalid
  for (const t of [".a:has(.b:has(.c))", ":host(:not(.a .b))", ":host(.a > .b)"]) assert.equal(css(t).unknownName, true, t);
  for (const t of [".a:has(.b)", ":host(:is(.a .b))", ":host(:not(.a))"]) assert.equal(css(t).unknownName, false, t);
});

test("mutation kills (Q3-Q19): recursive repair keeps evidence, quotes in arguments, has-in-has under :is, host-context, doubled combinators in arguments", () => {
  const css = (t) => analyzeSelector(t, { mode: "css" });
  // the repair is recursive: the kept member keeps its own kind (an escape), where dropping the whole member would read as plain functional
  assert.equal(css(":is(:is(1, .a\\:b))").kind, "escape");
  // a quoted `)` inside an unmodelled function argument does not close the :is() list
  assert.equal(css(':is(:foo(")"), 123) x').kind, "functional");
  assert.equal(css(':is(:foo(")"), 123) >').kind, "malformed");
  // :has() inside :has() is only dropped, not list-invalidating, when it sits in a forgiving list
  assert.equal(css(":is(:has(:has(.a)))").unknownName, false);
  assert.equal(css(":has(:has(.a))").unknownName, true);
  // :host-context() takes one compound, like :host()
  assert.equal(css(":host-context(.a .b)").unknownName, true);
  assert.equal(css(":host-context(.a)").unknownName, false);
  // a doubled combinator inside a function argument is malformed in every grammar (Dart Sass omits only a whole top-level member)
  for (const mode of ["css", "sass", "less"]) assert.equal(analyzeSelector(":not(.a > > b)", { mode }).kind, "malformed", mode);
  // an escaped suffix of the parent reference is never decoded: valid, not decided
  assert.equal(analyzeSelector("&\\:x", { head: true, hasParent: true, mode: "sass" }).kind, "escape");
  // a valid non-ASCII type, class and id name is list-safe
  for (const t of ["é", ".é", "#é", "a.é"]) assert.deepEqual([css(t).soft, css(t).hard], [true, false], t);
});
