// ST-09 replacement (owner decisions D1-D6, 2026-11-04): Rule L and the closed grammar G, through the real detector.
// A finding may stand only when every member of the emitted selector list is built from G. These tests were written
// before the stopped parser was replaced (red first).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runAudit } from "../scripts/uiux.mjs";

const FOCUS_RULE = "accessibility.no-removed-focus-indicators";
const REASON = {
  malformed: /malformed under the frozen grammar/,
  bound: /size, depth or branch bound/,
  nestedProperty: /nested property block spells/,
  syntax: /closed list does not positively recognise/,
  functional: /functional or unlisted pseudo-class/,
  escape: /CSS escape in the selector/,
  compilerRejected: /pinned Sass compiler rejects/,
  opaque: /sits inside an @include \/ control directive/,
};

async function audit(source, file) {
  const dir = await mkdtemp(path.join(tmpdir(), "uiux-allow-"));
  try {
    await writeFile(path.join(dir, file), source);
    const a = await runAudit(dir);
    return {
      findings: a.findings.filter((f) => f.rule === FOCUS_RULE),
      unexaminable: a.detectorsUnexaminable.filter((u) => u.rule === FOCUS_RULE).map((u) => u.reason),
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const rule = (selector) => `${selector} { outline: none; }\n`;

async function decided(selector, file = "f.css") {
  const r = await audit(rule(selector), file);
  assert.equal(r.findings.length, 1, `${selector}: expected one finding, got ${r.findings.length} (${r.unexaminable.join("; ")})`);
}
async function undecided(selector, reason, file = "f.css", source = rule(selector)) {
  const r = await audit(source, file);
  assert.deepEqual(r.findings, [], `${selector}: a finding stood`);
  assert.ok(r.unexaminable.length >= 1, `${selector}: no unexaminable record`);
  assert.match(r.unexaminable[0], reason, `${selector}: wrong reason ${r.unexaminable[0]}`);
}

test("P members: each of the five pseudo-classes is decided, alone and beside another member of G", async () => {
  for (const p of ["focus", "focus-visible", "focus-within"]) {
    await decided(`:${p}`);
    await decided(`a:${p}`);
    await decided(`:${p}, .a:hover`);
    await decided(`.a:hover, :${p}`);
    await decided(`.a > b:${p}`);
  }
  // hover and active are in P: a rule that names only them is not a focus rule, and a focus member beside them decides
  await decided(`:focus:hover`);
  await decided(`:focus:active`);
  await decided(`:focus, .a:active`);
});

test("G: type, universal, class, id and the two attribute forms decide beside a focus member", async () => {
  for (const m of ["*", "div", ".a", "#a", "[x]", '[x="y"]', "[x='y']", "a.b#c[d]", ".a + .b", ".a ~ .b", ".a > .b"]) {
    await decided(`:focus, ${m}`);
  }
});

test("not production: exactly one allowed simple selector, optional whitespace", async () => {
  for (const arg of [".a", "#a", "[x]", '[x="y"]', ":hover", ":active", ":focus-within", "span", "*"]) {
    await decided(`:focus:not(${arg})`);
    await decided(`:focus:not( ${arg} )`);
  }
  // the mouse-only exemption stays: it is a decided form that hides nothing from keyboard users
  const exempt = await audit(rule(":focus:not(:focus-visible)"), "f.css");
  assert.deepEqual(exempt.findings, []);
});

test("not production: every other argument is outside G and the whole rule is unexaminable", async () => {
  for (const arg of [".a .b", ".a > .b", ".a, .b", ":not(.a)", ":is(.a)", ":disabled", "::before", "&"]) {
    await undecided(`:focus:not(${arg})`, /closed list does not positively recognise|functional or unlisted/);
  }
  for (const arg of ["", "   ", ","]) await undecided(`:focus:not(${arg})`, REASON.malformed);
  // :not is not a no-argument pseudo-class
  await undecided(`:focus:not`, /closed list does not positively recognise|functional or unlisted|malformed/);
});

test("valid-but-unsupported pseudo-classes outside P make the whole rule unexaminable, not malformed", async () => {
  for (const p of ["disabled", "enabled", "checked", "visited", "link", "first-child", "last-child", "only-child", "empty", "root", "target", "required"]) {
    await undecided(`:focus, :${p}`, /closed list does not positively recognise|functional or unlisted/);
    await undecided(`:focus:${p}`, /closed list does not positively recognise|functional or unlisted/);
  }
});

test("functional pseudo-classes, pseudo-elements and other forms outside G are unexaminable in an ordinary list", async () => {
  const outside = [
    ":is(.a, .b)", ":where(.a)", ":has(.a)", ":nth-child(2)", ":nth-of-type(2n+1)", ":lang(en)", ":dir(ltr)", ":host(.a)",
    "::before", "::after", ":hover::before", "::selection", "::part(x)", "::slotted(a)", ":-webkit-any(a)", ":matches(a)",
    "ns|a", "[x~=y]", "[x|=y]", "[x^=y]", "[x=y]", '[x="y" i]', ".é", "é", ".a\\:b",
  ];
  for (const m of outside) await undecided(`:focus, ${m}`, /closed list does not positively recognise|functional or unlisted|CSS escape/);
});

test("the Reviewer's N1, N2 and N3 repros produce no finding", async () => {
  // N1: a nested or unterminated `[` inside :is()/:where() must not make the group look closed
  for (const m of [":is([x][[x])", ":is([x=[y])", ":where([x][[x])", ":is([[x])"]) {
    await undecided(`:focus, ${m}`, /closed list does not positively recognise|functional or unlisted|malformed/);
  }
  // N2
  await undecided(":focus, :dir(-)", /functional or unlisted|closed list does not positively recognise/);
  // N3: engine gaps
  await undecided(":focus, [x=v s]", /closed list does not positively recognise|functional or unlisted|malformed/);
  await undecided(":focus, :lang(en, fr)", /functional or unlisted|closed list does not positively recognise/);
  // `.a\ ` is a valid escape, never malformed
  const r = await audit(rule(":focus, .a\\ "), "f.css");
  assert.deepEqual(r.findings, []);
  assert.ok(r.unexaminable.length >= 1);
  assert.doesNotMatch(r.unexaminable[0], REASON.malformed);
});

test("the live P2 regressions on main", async () => {
  // P2a: a relevant nested property block makes its owner and what is nested under it unexaminable
  await undecided(
    ".a { border: { width: 2px; style: solid; color: red; } &:focus { outline: none; } }",
    REASON.nestedProperty,
    "f.scss",
    ".a { border: { width: 2px; style: solid; color: red; } &:focus { outline: none; } }\n",
  );
  // P2b: a trailing combinator is outside G; it must not be read as dropped
  await undecided(":focus, :not(.a) >", REASON.malformed, "f.css", ":focus, :not(.a) > { outline: none; }\n");
  await undecided(":focus, :not(.a) >", /closed list does not positively recognise|malformed/, "f.scss", ":focus, :not(.a) > { outline: none; }\n");
  await undecided(":focus, :not(.a) >", /closed list does not positively recognise|malformed/, "f.less", ":focus, :not(.a) > { outline: none; }\n");
});

test("leading, trailing and doubled combinators are outside G", async () => {
  await undecided(":focus, .a >", /malformed|closed list/, "f.css");
  await undecided(":focus, .a > > .b", /malformed|closed list/, "f.css");
  await undecided(":focus, > .a", /malformed|closed list/, "f.css");
});

test("nesting `&`: in G only first in a compound with a parent; every other form is outside G", async () => {
  const ok = (s, f) => audit(s, f);
  for (const file of ["f.scss", "f.less"]) {
    assert.equal((await ok(".p { &:focus { outline: none; } }\n", file)).findings.length, 1, file);
    assert.equal((await ok(".p { & > a:focus { outline: none; } }\n", file)).findings.length, 1, file);
    assert.equal((await ok(":focus { &.danger { outline: none; } }\n", file)).findings.length, 1, file);
    assert.equal((await ok(".p { &-x:focus { outline: none; } }\n", file)).findings.length, 0, `${file} suffix join`);
  }
  assert.equal((await ok(".p { &:focus { outline: none; } }\n", "f.css")).findings.length, 1);
  assert.equal((await ok("&:focus { outline: none; }\n", "f.css")).findings.length, 0, "top-level & in CSS");
  assert.equal((await ok("&:focus { outline: none; }\n", "f.less")).findings.length, 0, "top-level & in Less");
  assert.equal((await ok(".p { .a& { outline: none; } }\n:focus { outline: none; }\n", "f.scss")).findings.length, 0, "Sass rejects .a&: whole file");
  // the pinned Less emits `> a` for `> &`: the whole emitted list is unexaminable, siblings are too
  assert.equal((await ok(".a { :focus, > & { outline: none; } }\n", "f.less")).findings.length, 0);
});

test("whole-file compilerRejected: a pinned Dart Sass rejection leaves no rule in the file decided", async () => {
  for (const bad of [":is(,)", ":where()", ":where(.a,)", ":is(.a, 123)"]) {
    const r = await audit(`.x ${bad} { color: red; }\n:focus { outline: none; }\n`, "f.scss");
    assert.deepEqual(r.findings, [], bad);
    assert.ok(r.unexaminable.some((u) => REASON.compilerRejected.test(u)), `${bad}: ${r.unexaminable.join(" | ")}`);
  }
  // the same sources in .css and .less are not Sass; the focus rule beside them is still decided
  const css = await audit(`.x :is(,) { color: red; }\n:focus { outline: none; }\n`, "f.css");
  assert.equal(css.findings.length, 1);
});

test("the bound is a rule of its own and wins the precedence", async () => {
  const long = "a".repeat(4097);
  await undecided(`:focus, .${long}`, REASON.bound);
  await undecided(`.${long}:focus`, REASON.bound);
  // the head reaches exactly 4,096 UTF-8 bytes and is still read
  const exact = await audit(`.${"a".repeat(4096 - 7)}:focus{ outline: none; }\n`, "f.css");
  assert.equal(exact.findings.length, 1);
});

test("@at-root outside Sass: the pinned Less emits it as a native at-rule that browsers discard, so no rule under it is decided", async () => {
  for (const src of ["@at-root { :focus { outline: none; } }\n", ".p { @at-root { :focus { outline: none; } } }\n", ".p { @at-root .q:focus { outline: none; } }\n"]) {
    await undecided(":focus", REASON.opaque, "f.less", src);
  }
  // Sass reads it as before
  const sass = await audit(".p { @at-root .q:focus { outline: none; } }\n", "f.scss");
  assert.equal(sass.findings.length, 1);
});

test("attribute values and names stay inside G: a backslash in a quoted value, and a digit-led name, are outside it", async () => {
  // a quoted value holding a backslash is valid CSS but not in G: the structure view blanks it, so only the raw text shows it
  for (const m of [String.raw`[a="b\\c"]`, String.raw`[a="b\"c"]`, String.raw`[a='b\\c']`, String.raw`[a="b\c"]`]) {
    await undecided(`:focus, ${m}`, /closed list does not positively recognise/);
    await undecided(`:focus:not(${m})`, /closed list does not positively recognise|functional or unlisted/);
  }
  // a `[` inside a quoted value is in G, in a list and in :not() alike
  await decided(`:focus, [a="[x"]`);
  await decided(`:focus:not([a="[x"])`);
  await undecided(":focus:not([a[b])", /closed list does not positively recognise|functional or unlisted|malformed/);
  // a name, an id, a class or a type must start with a letter or an underscore; the attribute forms too
  await undecided(":focus, [1a]", /closed list does not positively recognise|malformed/);
  await undecided(":focus:not([1a])", /closed list does not positively recognise|functional or unlisted|malformed/);
  await undecided(":focus:not(1a)", /closed list does not positively recognise|functional or unlisted|malformed/);
  // `&&` is outside G
  await undecided(".p { &&:focus", /closed list does not positively recognise/, "f.css", ".p { &&:focus { outline: none; } }\n");
  await undecided(".p { &&:focus", REASON.malformed, "f.scss", ".p { &&:focus { outline: none; } }\n");
});

test("attr is exactly `[ident]` or `[ident=quoted]`: no whitespace inside the brackets, no quote of either kind inside the value", async () => {
  for (const m of ["[ a ]", "[a ]", "[ a]", '[a = "b"]', '[a= "b"]', '[a ="b"]', "[a = 'b']", `[a="x'y"]`, `[a='x"y']`]) {
    await undecided(`:focus, ${m}`, /closed list does not positively recognise/);
    await undecided(`:focus:not(${m})`, /closed list does not positively recognise|functional or unlisted/);
  }
  // spaces inside the value are in G
  await decided(`:focus, [a="x y"]`);
  await decided(`:focus:not( [a='x y'] )`);
});
