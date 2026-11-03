import test from "node:test";
import assert from "node:assert/strict";
import { classifySelector, composeBounded, LIMITS, OVER_CAP, satAdd, satMul } from "../scripts/lib/selector-parser.mjs";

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
  for (const s of ["", ":focus >", "> :focus", ":focus >> .a", ":not(.a) >", ":not()", "a[", "a[b=]", ":not(.a", ".a)", ":focus..x", "a::", "&"]) {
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
