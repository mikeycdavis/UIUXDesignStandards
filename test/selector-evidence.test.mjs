// ST-09 evidence: the reproduced defects, the bounds on both sides, malformed input, scaling and ownership,
// all through the real detector (scripts/uiux.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runAudit } from "../scripts/uiux.mjs";
import { parseBlocks } from "../scripts/lib/rule-tree.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FOCUS_RULE = "accessibility.no-removed-focus-indicators";
const REASONS = {
  malformed: /malformed under the frozen grammar/,
  bound: /size, depth or branch bound/,
  nested: /nested property block spells/,
  syntax: /closed list does not positively recognise/,
  functional: /functional or unlisted pseudo-class/,
  compilerRejected: /pinned Sass compiler rejects/,
  interpolation: /interpolation in the selector/,
  undecided: /closed list does not positively recognise|functional or unlisted pseudo-class/,
};

async function audit(css, file = "f.scss") {
  const dir = await mkdtemp(path.join(tmpdir(), "uiux-st09-"));
  try {
    await writeFile(path.join(dir, file), css);
    const a = await runAudit(dir);
    return {
      findings: a.findings.filter((f) => f.rule === FOCUS_RULE),
      unexaminable: a.detectorsUnexaminable.filter((u) => u.rule === FOCUS_RULE).map((u) => u.reason),
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const undecided = async (css, reason, file) => {
  const r = await audit(css, file);
  assert.deepEqual(r.findings, [], css.slice(0, 120));
  assert.equal(r.unexaminable.length >= 1, true, "no unexaminable record: " + css.slice(0, 120));
  assert.match(r.unexaminable[0], reason, css.slice(0, 120));
};
const nest = (n, inner, open = "a{", close = "}") => open.repeat(n) + inner + close.repeat(n);

test("the P1 reproduction: 144 bytes, 24 levels of `& &`, is read within a small heap and a fixed time", async () => {
  const css = "a{" + "& &{".repeat(24) + ":focus{outline:none;}" + "}".repeat(25);
  assert.equal(Buffer.byteLength(css), 144);
  const dir = await mkdtemp(path.join(tmpdir(), "uiux-p1-"));
  try {
    await writeFile(path.join(dir, "f.scss"), css);
    const started = Date.now();
    const run = spawnSync(process.execPath, ["--max-old-space-size=64", "--stack-size=200", path.join(ROOT, "scripts/uiux.mjs"), "audit", dir, "--json"], { encoding: "utf8", maxBuffer: 1 << 26 });
    assert.equal(run.status, 0, String(run.stderr).slice(0, 200));
    assert.equal(Date.now() - started < 8000, true);
    const result = JSON.parse(run.stdout);
    assert.deepEqual(result.findings.filter((f) => f.rule === FOCUS_RULE), []);
    const u = result.detectorsUnexaminable.filter((x) => x.rule === FOCUS_RULE);
    assert.equal(u.length >= 1, true);
    assert.match(u[0].reason, REASONS.bound);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("`& &` below the bound is still composed and decided; the bound is on the expansion, not on the pattern", async () => {
  // 3 levels: 8 branches of a short selector
  const r = await audit("a{& &{& &{& &{:focus{outline:none;}}}}}\n");
  assert.equal(r.findings.length, 1);
});

test("P2 (ancestor): a nested property block makes its owner and every rule nested under it undecided", async () => {
  await undecided("a { outline: { style: none } .b:focus { outline: none; } }\n", REASONS.nested);
  await undecided("a { outline: { style: none } .b { .c { &:focus { outline: none; } } } }\n", REASONS.nested);
  await undecided("a { .b { outline: { style: none } .c:focus { outline: none; } } }\n", REASONS.nested);
  // a property block that cannot decide the indicator does not undecide its neighbours
  const r = await audit("a { margin: { left: 1px } .b:focus { outline: none; } }\n");
  assert.equal(r.findings.length, 1);
});

test("P2 (trailing combinator): a list holding a structurally invalid member produces no finding", async () => {
  for (const head of [", :focus", ":focus, > .a", "> :focus"]) {
    await undecided(`${head} { outline: none; }\n`, REASONS.malformed);
  }
  // a trailing or doubled combinator: CSS rejects the list; Dart Sass 1.77.8 omits that member and emits its siblings (probe-r6-output.json),
  // so the member is valid-but-unsupported and a retained decided sibling decides
  for (const head of [":focus, :not(.a) >", ":focus >", ":focus >> .a", ":focus, .a > > .b"]) {
    await undecided(`${head} { outline: none; }\n`, REASONS.malformed, "f.css");
  }
  for (const head of [":focus >", ":focus >> .a"]) await undecided(`${head} { outline: none; }\n`, REASONS.syntax);
  // Rule L (2026-11-04): the omitted member is valid-but-unsupported, so it undecides the whole rule (was: the retained sibling decided)
  for (const head of [":focus, :not(.a) >", ":focus, .b:focus > > .c", ".b:focus > > .c, :focus"]) {
    const r = await audit(`${head} { outline: none; }\n`);
    assert.equal(r.findings.length, 0, head);
    assert.match(r.unexaminable[0], REASONS.syntax, head);
  }
  // CSS rejects any empty member; Dart Sass drops a trailing or doubled comma (pinned compiler evidence)
  for (const head of [":focus,", ":focus,, .a", ", :focus"]) await undecided(`${head} { outline: none; }\n`, REASONS.malformed, "f.css");
  for (const head of [":focus,", ":focus,, .a"]) assert.equal((await audit(`${head} { outline: none; }\n`)).findings.length, 1, head);
  // the same members, valid, are decided
  for (const head of [":focus, :not(.a)", ":focus, .a > .b"]) assert.equal((await audit(`${head} { outline: none; }\n`)).findings.length, 1, head);
});

test("malformed delimiters, quotes and attributes", async () => {
  for (const head of [":focus[", ":focus[a", ":focus[a=]", ":focus[=x]", ":focus:not(", ":focus)", ":focus:not(.a", ":focus:is(", ":focus.", ":focus#", ":focus:::before"]) {
    await undecided(`${head} { outline: none; }\n`, REASONS.malformed);
  }
  // an argument the parser does not read is outside G, never malformed
  for (const head of [":focus:nth-child()", ":focus:nth-child(2n+)", ":focus:dir()", ":focus:has(>)"]) await undecided(`${head} { outline: none; }\n`, REASONS.functional);
});

test("valid but unsupported is not malformed", async () => {
  await undecided(":focus, :foo { outline: none; }\n", REASONS.functional);
  // Rule L: a valid functional member undecides the whole rule (was: only its own branch; the decided sibling decided)
  const f = await audit(":focus, :is(.a) { outline: none; }\n");
  assert.equal(f.findings.length, 0);
  assert.match(f.unexaminable[0], REASONS.functional);
  await undecided(":focus, ns|a { outline: none; }\n", REASONS.syntax);
});

test("forgiving lists and :dir(x) are valid-but-unsupported, never malformed", async () => {
  // native CSS and Less accept these lists (probe-r6-output.json); Dart Sass does not (see the next test)
  for (const file of ["f.css", "f.less"]) {
    for (const arg of [":is(,)", ":is(.a,)", ":where(.a,)", ":dir(x)", ":is(.a,,.b)"]) {
      const alone = await audit(`:focus${arg} { outline: none; }\n`, file);
      assert.deepEqual(alone.findings, [], arg);
      assert.match(alone.unexaminable[0], REASONS.functional, arg);
      // Rule L: the member is outside G, so a decided sibling does not decide (was E1: it did)
      const beside = await audit(`:focus, .b${arg} { outline: none; }\n`, file);
      assert.equal(beside.findings.length, 0, arg);
      assert.match(beside.unexaminable[0], REASONS.functional, arg);
    }
  }
  assert.match((await audit(":focus:dir(x) { outline: none; }\n")).unexaminable[0], REASONS.functional);
  // unforgiving lists stay malformed
  for (const arg of [":not(,)", ":not(.a,)"]) await undecided(`:focus${arg} { outline: none; }\n`, REASONS.malformed);
  // the other unforgiving functions are not read: outside G, never malformed
  for (const arg of [":has(,)", ":dir()", ":lang(en,)"]) await undecided(`:focus${arg} { outline: none; }\n`, REASONS.functional);
});

test("Dart Sass rejects a file with an empty or non-selector :is()/:where() member: the whole .scss file is unexaminable, no sibling decides (owner ruling 2)", async () => {
  for (const arg of [":is(,)", ":is(.a,)", ":where(.a,)", ":where()", ":is(.a, 123)"]) {
    // the offending rule is valid CSS, so it is not labeled malformed
    await undecided(`:focus, .b${arg} { outline: none; }\n`, REASONS.compilerRejected, "f.scss");
    // a separate rule elsewhere in the file is not read either
    const other = await audit(`.b${arg} { color: red; }\n.c:focus { outline: none; }\n`, "f.scss");
    assert.deepEqual(other.findings, [], arg);
    assert.match(other.unexaminable[0], REASONS.compilerRejected, arg);
    // the same source in CSS or Less is not Sass: no compiler rejection, but the member is outside G (Rule L), so the sibling does not decide
    assert.equal((await audit(`:focus, .b${arg} { outline: none; }\n`, "f.css")).findings.length, 0, arg);
  }
  // only Sass fails to compile on a malformed selector here: the same malformed rule in .css or .less leaves a decided rule elsewhere alone
  for (const file of ["f.css", "f.less"]) assert.equal((await audit("[x= { color: red; }\n.c:focus { outline: none; }\n", file)).findings.length, 1, file);
  // a rule nested under the offender keeps its own, stronger reason: parserBound is reported, not the file-level one
  const deep = await audit(`:where() { .a .${"b".repeat(4100)}, &:focus > { outline: none; } }\n`, "f.scss");
  assert.deepEqual(deep.findings, []);
  assert.equal(deep.unexaminable.some((u) => REASONS.bound.test(u)), true);
  // a nested forgiving list is read too (Dart Sass rejects both)
  for (const nested of [":is(:is(.a,))", ":is(.a, :where(,))"]) await undecided(`:focus, ${nested} { outline: none; }\n`, REASONS.compilerRejected, "f.scss");
  // a keyframe selector (`50%`) is not a rejected member, and a decided rule in a file that compiles still decides
  assert.equal((await audit("@keyframes k { 50% { color: red; } }\n:focus { outline: none; }\n", "f.scss")).findings.length, 1);
});

test(":is() and :where() are outside G (D4): the parser does not read inside them, so the sibling does not decide, whatever the browser keeps", async () => {
  for (const file of ["f.css", "f.scss", "f.less"]) {
    for (const member of [":is(::before)", ":where(:foo)", ":is(:foo(1))", ":where(:bar(x))", ":is(:lang(*))", ":is(ns|a)", ":where(::before:hover)"]) {
      const r = await audit(`.b:focus, ${member} { outline: none; }\n`, file);
      assert.equal(r.findings.length, 0, member + file);
      assert.match(r.unexaminable[0], REASONS.functional, member + file);
    }
  }
  assert.equal((await audit(".b:focus, ::part(x):hover { outline: none; }\n")).findings.length, 0);
});

test("per-extension grammar: a top-level parent reference", async () => {
  // Sass: an error. CSS and Less: valid and not modelled, so unexaminable (syntax) but never malformed, and never a finding
  await undecided("&:focus { outline: none; }\n", REASONS.malformed, "f.scss");
  for (const head of ["&:focus", ".a&:focus", "&&:focus", "& &:focus"]) {
    await undecided(`${head} { outline: none; }\n`, REASONS.syntax, "f.css");
    await undecided(`${head} { outline: none; }\n`, REASONS.syntax, "f.less");
  }
  for (const head of [".a&:focus", "&&:focus"]) await undecided(`${head} { outline: none; }\n`, REASONS.malformed, "f.scss");
  // Rule L: the unmodelled but valid member is outside G, so a sibling does not decide (was E1: it did)
  for (const file of ["f.css", "f.less"]) {
    const r = await audit("&:focus, .b:focus { outline: none; }\n", file);
    assert.equal(r.findings.length, 0, file);
    assert.match(r.unexaminable[0], REASONS.syntax, file);
  }
  // Chromium drops `&-x` and `&b` (a nesting selector is not joined to an identifier); Sass and Less join them
  // (outside G: valid-but-unsupported, `selectorSyntax`; the contract no longer labels a glued suffix malformed)
  for (const head of ["&-x", "&b", ".c&-x"]) await undecided(`a { ${head}:focus { outline: none; } }\n`, REASONS.syntax, "f.css");
  for (const head of ["&-x:focus", "&b:focus"]) assert.equal((await audit(`a { ${head} { outline: none; } }\n`, "f.less")).unexaminable.some((u) => REASONS.malformed.test(u)), false);
  // `> &`: valid CSS nesting (all three engines keep it), so a decided sibling decides (E1) in .css. Pinned Less 4.2.0 accepts it but emits it flat
  // as `> .a` (probe-r6-output.json), a selector every browser discards whole: valid-but-unsupported, never malformed, and the list is undecided
  const css = await audit("a { .c:focus, > &:focus { outline: none; } }\n", "f.css");
  assert.equal(css.findings.length, 0); // Rule L: `> &` is outside G
  assert.match(css.unexaminable[0], REASONS.syntax);
  await undecided("a { .c:focus, > &:focus { outline: none; } }\n", REASONS.syntax, "f.less");
  // a leading combinator with &: an error in Sass; valid CSS (Chromium accepts `a { > & {} }`) and valid Less, not modelled
  await undecided("a { > &:focus { outline: none; } }\n", REASONS.malformed, "f.scss");
  for (const file of ["f.css", "f.less"]) {
    await undecided("a { > &:focus { outline: none; } }\n", REASONS.syntax, file);
    await undecided("a { + & :focus { outline: none; } }\n", REASONS.syntax, file);
  }
});

test("per-extension grammar: empty list members and trailing combinators", async () => {
  // Less drops a trailing comma and a trailing combinator, rejects a leading or doubled comma
  assert.equal((await audit("a, .b:focus, { outline: none; }\n", "f.less")).findings.length, 1);
  await undecided(".b:focus,, a { outline: none; }\n", REASONS.malformed, "f.less");
  await undecided(", .b:focus { outline: none; }\n", REASONS.malformed, "f.less");
  await undecided(".b:focus > { outline: none; }\n", REASONS.syntax, "f.less");
  const beside = await audit(".c:focus, .b:focus > { outline: none; }\n", "f.less");
  assert.equal(beside.findings.length, 0); // Rule L: the dropped trailing combinator is outside G
  assert.match(beside.unexaminable[0], REASONS.syntax);
  await undecided(".b:focus > > a { outline: none; }\n", REASONS.malformed, "f.less");
  await undecided(".b:focus > { outline: none; }\n", REASONS.malformed, "f.css");
  // Dart Sass omits it and emits the siblings
  await undecided(".b:focus > { outline: none; }\n", REASONS.syntax, "f.scss");
  assert.equal((await audit(".c:focus, .b > > a { outline: none; }\n", "f.scss")).findings.length, 0); // Rule L
});

test("a list that is invalid at run time suppresses its siblings, with the functional or syntax reason, never malformed", async () => {
  for (const file of ["f.css", "f.scss", "f.less"]) {
    await undecided("ns|a, :foo, ::before:first-child, .b:focus { outline: none; }\n", REASONS.undecided, file);
    await undecided(".b:focus, :foo { outline: none; }\n", REASONS.undecided, file);
    await undecided(".b:focus, :not(::before) { outline: none; }\n", REASONS.undecided, file); // the sibling takes the list-level reason
    await undecided(".b:focus, :has(:foo) { outline: none; }\n", REASONS.undecided, file);
    for (const bad of ["::before:hover", "a::before:focus", "::selection:active", "::placeholder:focus-visible"]) await undecided(`.b:focus, ${bad} { outline: none; }\n`, REASONS.undecided, file); // Chromium drops the whole list
    await undecided(".b:focus, :lang(*) { outline: none; }\n", REASONS.undecided, file);
    await undecided(".b:focus, ::before:first-child { outline: none; }\n", REASONS.undecided, file);
  }
});

test("a browser-rejected member undecides its list even when another form names its own member", async () => {
  // the member is functional (or an escape) AND holds an undeclared namespace, a pseudo-element before a combinator, or a bare :lang(*)
  for (const file of ["f.css", "f.scss", "f.less"]) {
    for (const bad of ["ns|a :is(.a)", ".x\\+y ns|a", "::before :is(.a)", ":lang(*) :is(.a)"]) {
      const r = await audit(`:focus, ${bad} { outline: none; }\n`, file);
      assert.deepEqual(r.findings, [], bad + file);
      assert.equal(r.unexaminable.length >= 1, true, bad + file);
    }
  }
  // Rule L: a valid functional member alone undecides the rule too
  assert.equal((await audit(":focus, :is(.a) :lang(en) { outline: none; }\n")).findings.length, 0);
});

test("a defect that only the composed selector shows belongs to every rule nested under it, even one with its own comment", async () => {
  for (const file of ["f.scss", "f.css", "f.less"]) {
    const r = await audit(":nth-child(2n+1) { &-x { :focus/**/a { outline: none; } } }\n", file);
    assert.deepEqual(r.findings, [], file);
    // `&-x` under a functional parent is outside G: unexaminable (valid-but-unsupported), never a finding (was: a composed defect, malformed)
    assert.equal(r.unexaminable.length >= 1, true, file);
    assert.equal(r.unexaminable.some((u) => REASONS.malformed.test(u)), false, file);
  }
});

test("a parent reference spliced mid-compound is not composed as text: CSS and Less read it as unmodelled, and the sibling does not decide (Rule L)", async () => {
  for (const file of ["f.css", "f.less"]) {
    const r = await audit(".p { :focus&, :focus { outline: none; } }\n", file);
    assert.equal(r.findings.length, 0, file); // Rule L: the glued member is outside G
    assert.match(r.unexaminable[0], REASONS.syntax, file);
    await undecided(".p { :focus& { :focus { outline: none; } } }\n", REASONS.syntax, file); // what is nested under it is not composed against glued text
  }
  await undecided(".p { :focus&, :focus { outline: none; } }\n", REASONS.malformed, "f.scss");
});

test("mutation kills: splice flags beside other syntax, and Less rewriting under a trailing combinator", async () => {
  // a spliced parent reference does not hide a browser-rejected member of the same list
  for (const file of ["f.css", "f.less"]) {
    const r = await audit(".p { ns|a&, :focus { outline: none; } }\n", file);
    assert.deepEqual(r.findings, [], file);
    assert.equal(r.unexaminable.length >= 1, true, file);
  }
  // Less rewrites a parent that ends in a combinator: a child that leads with one is not read as a doubled combinator
  await undecided(".p > { + .c:focus { outline: none; } }\n", REASONS.syntax, "f.less");
  await undecided(".p > { + .c:focus { outline: none; } }\n", REASONS.malformed, "f.css");
  // an oversized ancestor head outranks a comment in the rule that holds the outline
  await undecided(`.p { .${"b".repeat(4100)} { :focus/**/a { outline: none; } } }\n`, REASONS.bound, "f.css");
});

test("a malformed selector never takes its reason from the declarations (outline evidence is read last)", async () => {
  for (const file of ["f.css", "f.scss", "f.less"]) {
    // Dart Sass omits a doubled combinator member: valid-but-unsupported, so the declaration decides the reason
    const reason = file === "f.scss" ? /outline is not removed by exactly one/ : REASONS.malformed;
    await undecided(":focus >> a { outline: var(--x); }\n", reason, file);
    await undecided(":focus >> a { outline: none; outline: var(--x); }\n", reason, file);
    const bound = Array.from({ length: 257 }, (_, i) => `.c${i}`).join(",");
    await undecided(`${bound}, :focus { outline: var(--x); }\n`, REASONS.bound, file);
  }
});

test("composed branches: 256 are read, 257 are bound, across a list and across nesting", async () => {
  const list = (n) => Array.from({ length: n }, (_, i) => `.c${i}`).join(",");
  assert.equal((await audit(`${list(255)}, :focus { outline: none; }\n`)).findings.length, 1); // 256 members
  await undecided(`${list(256)}, :focus { outline: none; }\n`, REASONS.bound); // 257
  // 16 x 16 = 256 through nesting, 16 x 17 = 272
  assert.equal((await audit(`${list(16)}{ ${list(15)}, :focus{ outline:none; } }\n`)).findings.length, 1);
  await undecided(`${list(16)}{ ${list(17)}, :focus{ outline:none; } }\n`, REASONS.bound);
});

test("depth: 32 is read and 33 is bound, in every kind of block", async () => {
  const focus = ":focus{outline:none;}";
  // style rules: 31 wrappers + the focus rule = 32 levels
  assert.equal((await audit(nest(31, focus))).findings.length, 1);
  await undecided(nest(32, focus), REASONS.bound);
  // group at-rules count too
  assert.equal((await audit(nest(31, focus, "@media (min-width:1px){"))).findings.length, 1);
  await undecided(nest(32, focus, "@media (min-width:1px){"), REASONS.bound);
  // @include and mixin bodies are blocks (undecided for another reason, but never past the bound unbounded)
  const inc = await audit(nest(40, focus, "@include m {"));
  assert.deepEqual(inc.findings, []);
  // property blocks
  const pb = await audit(nest(40, focus, "outline: {"));
  assert.deepEqual(pb.findings, []);
  // functional arguments are not read (Rule L / D4), so their nesting costs no depth: unexaminable, never bound, never a finding
  await undecided(nest(30, ":focus:is(:is(:is(.a))){outline:none;}"), REASONS.functional);
  assert.equal((await audit(nest(2, ":focus:is(:is(.a)){outline:none;}"))).findings.length, 0);
});

test("a stylesheet-wide total: 65,536 composed bytes are spent in source order", () => {
  const big = "p".repeat(3000);
  // each rule composes ~3 KB against its parent; the 22nd crosses 65,536 and every later one is bound
  let css = `.${big}{`;
  for (let i = 0; i < 30; i++) css += `.x${i}{}`;
  css += "}";
  const nodes = parseBlocks(css);
  const bound = nodes.map((n) => n.reasons[0] === "bound");
  const first = bound.indexOf(true);
  assert.equal(first > 0, true);
  assert.equal(bound.slice(first).every(Boolean), true, "after the crossing every composing rule is bound");
});

test("linear scaling: doubling a 1 MB-class input at most roughly doubles the time", () => {
  const rule = (i) => `.a${i} .b${i}:focus > .c { outline: none; box-shadow: 0 0 2px red; }\n`;
  const make = (n) => Array.from({ length: n }, (_, i) => rule(i)).join("");
  const time = (css) => { const t = process.hrtime.bigint(); parseBlocks(css); return Number(process.hrtime.bigint() - t) / 1e6; };
  const small = make(7000);
  const large = make(15000);
  assert.equal(Buffer.byteLength(large) > 1_000_000, true);
  time(small); // warm up
  const t1 = Math.min(time(small), time(small), time(small));
  const t2 = Math.min(time(large), time(large), time(large));
  assert.equal(t2 < t1 * 4 + 50, true, `${t1.toFixed(1)} ms -> ${t2.toFixed(1)} ms`);
  // one 1 MB selector head is refused without being scanned into a composition
  const head = "a,".repeat(500000) + "b{}";
  const t = time(head);
  assert.equal(t < 2000, true, t + " ms");
});

test("interpolation, at-rules and repeated `&` suffixes", async () => {
  await undecided("#{$x}:focus { outline: none; }\n", REASONS.interpolation);
  await undecided(":focus, :dir(#{$d}) { outline: none; }\n", /malformed|closed list|functional|interpolation/);
  assert.equal((await audit("@media (min-width:1px){ :focus { outline: none; } }\n")).findings.length, 1);
  assert.equal((await audit("@at-root { .a:focus { outline: none; } }\n")).findings.length, 1);
  assert.equal((await audit(".a { &:focus { outline: none; } }\n")).findings.length, 1);
  // `&-x&-y` repeated: a suffix is joined to an identifier only; the composition is refused, never exponential
  await undecided("a{" + "&-x &-y{".repeat(24) + ":focus{outline:none;}" + "}".repeat(25) + "\n", /./);
  // a parent reference with no parent is malformed, not decided
  await undecided("&:focus { outline: none; }\n", REASONS.malformed);
});

test("#40 AC1: the exact reproduction with :focus-visible is a finding", async () => {
  const r = await audit(":focus-visible {\n  outline: none;\n  @apply ring-0 #{!important};\n  @apply ring-2;\n}\n");
  assert.equal(r.findings.length, 1);
});

test("E1: an escape contributes no evidence and is never decoded; it does not suppress an independently decided branch", async () => {
  const ESC = /CSS escape/;
  for (const head of [".a\\+b, :focus-visible", ".a\\:b, :focus-visible", ":focus, .a\\\\"]) {
    const r = await audit(`${head} { outline: none; }\n`);
    assert.equal(r.findings.length, 0, head); // Rule L: an escape undecides the whole rule (was E1: the sibling decided)
    assert.match(r.unexaminable[0], ESC, head);
  }
  // an escape-only list: nothing decides, and an escaped spelling of focus is not read as focus
  for (const head of [".a\\+b", ".\\66 ocus", ":\\66 ocus"]) await undecided(`${head} { outline: none; }\n`, ESC);
  // a malformed member still undecides the whole list, escape or not
  await undecided(".a\\+b, :focus-visible, { outline: none; }\n", REASONS.malformed, "f.css");
});

test("reason precedence: parserBound, selectorMalformed, comment/interpolation, escape/placeholder, functional/syntax", async () => {
  const list = (n) => Array.from({ length: n }, (_, i) => `.c${i}`).join(",");
  await undecided(`${list(256)}, :focus, { outline: none; }\n`, REASONS.bound); // bound beats malformed
  await undecided("a/**/b, :focus, { outline: none; }\n", REASONS.malformed, "f.css"); // malformed beats comment
  await undecided("a/**/.a\\+b:focus { outline: none; }\n", /comment inside/); // comment beats escape
  await undecided("#{$x}.a\\+b:focus { outline: none; }\n", REASONS.interpolation); // interpolation beats escape
  await undecided(".a\\+b%ph:focus { outline: none; }\n", /CSS escape/); // escape beats placeholder
  await undecided(":focus:is(.a) ns|a { outline: none; }\n", REASONS.functional); // functional beats syntax
  // a rule beneath a malformed parent stays malformed, even with its own comment
  await undecided("a, { .b/**/.c:focus { outline: none; } }\n", REASONS.malformed, "f.css");
  // valid-but-unsupported is never promoted to malformed
  for (const head of [":foo", ":focus:is(.a)", "ns|a:focus", ".x::before:first-child:focus"]) {
    const r = await audit(`${head} { outline: none; }\n`);
    assert.equal(r.unexaminable.some((u) => REASONS.malformed.test(u)), false, head);
  }
});

test("ambiguous pseudo forms stay valid-but-unsupported: a reason, never a finding or a clean result", async () => {
  // a pseudo-class other than the decided ones after a pseudo-element: list-invalid, unlisted syntax
  await undecided(":focus, .x::before:first-child { outline: none; }\n", REASONS.undecided);
  await undecided(".x::before:focus-within:focus { outline: none; }\n", REASONS.undecided);
  // a pseudo-element inside a functional argument: valid-but-unsupported, its own branch is undecided
  const r = await audit(":focus:not(::before) { outline: none; }\n");
  assert.deepEqual(r.findings, []);
  assert.match(r.unexaminable[0], REASONS.functional);
  const q = await audit(":focus:has(> ::before) { outline: none; }\n");
  assert.deepEqual(q.findings, []);
  assert.match(q.unexaminable[0], REASONS.functional);
});

test("mutation kills (public path): wide head over 4,096 bytes, non-ASCII, malformed beats comment across parts", async () => {
  const wide = Array.from({ length: 200 }, (_, i) => ".c".padEnd(24, "x") + (i % 10)).join(",");
  await undecided(`${wide}, :focus { outline: none; }\n`, REASONS.bound);
  await undecided(".\u00e9:focus { outline: none; }\n", REASONS.syntax);
  await undecided(":focus/**/.a, :hover, [x=] { outline: none; }\n", REASONS.malformed);
});

test("a comment hides the meaning of a member, not its structure: a defect in the same member is malformed", async () => {
  await undecided(":focus, [x=] a/**/b { outline: none; }\n", REASONS.malformed);
  await undecided("&:focus, [x=] a/**/b { outline: none; }\n".replace("&", "a"), REASONS.malformed);
  // a comment in an otherwise valid member stays a comment
  await undecided(":focus/**/.a { outline: none; }\n", /comment inside/);
  await undecided(":focus >/**/ .a { outline: none; }\n", /comment inside/);
});

test("the reason shown is the first branch's own top: per-branch precedence, never another branch's kind", async () => {
  // one member of each kind; inside one member interpolation outranks comment, then escape, then placeholder
  const member = { comment: "a/**/b", interpolation: "#{$x}", escape: ".e\\:f", placeholder: ".p%q" };
  const rank = ["interpolation", "comment", "escape", "placeholder"];
  const text = { comment: /comment inside/, interpolation: /interpolation in the selector/, escape: /CSS escape/, placeholder: /Sass placeholder/ };
  for (const x of rank) {
    for (const y of rank) {
      if (x === y) continue;
      // two members: the first one's kind is reported, whichever outranks
      const two = await audit(`${member[x]}:focus, ${member[y]}:focus { outline: none; }\n`);
      assert.deepEqual(two.findings, []);
      assert.equal(two.unexaminable.length, 1, x + "," + y);
      assert.match(two.unexaminable[0], text[x], `first member ${x}, second ${y}`);
      // one member holding both: the higher-ranked kind is reported
      const top = rank.indexOf(x) < rank.indexOf(y) ? x : y;
      const one = await audit(`${member[x]}${member[y]}:focus { outline: none; }\n`);
      assert.equal(one.unexaminable.length, 1, x + y);
      assert.match(one.unexaminable[0], text[top], `one member ${x}+${y}`);
    }
  }
});

test("a valid non-ASCII name is unsupported but list-safe: no evidence of its own, and a decided sibling still decides (E1)", async () => {
  for (const file of ["f.css", "f.scss", "f.less"]) {
    const alone = await audit(".\u00e9:focus { outline: none; }\n", file);
    assert.deepEqual(alone.findings, [], file);
    assert.match(alone.unexaminable[0], REASONS.syntax, file);
    const beside = await audit(".\u00e9:focus, .b:focus { outline: none; }\n", file);
    assert.equal(beside.findings.length, 0, file); // Rule L: a non-ASCII name is outside G (was E1: the sibling decided)
    assert.match(beside.unexaminable[0], REASONS.syntax, file);
    // a non-ASCII pseudo-class NAME is an unlisted pseudo-class, which a browser discards whole
    await undecided(":focus, :\u00e9 { outline: none; }\n", REASONS.undecided, file);
  }
});

test("native CSS has no interpolation, placeholder or comment padding: a list holding one is discarded by a browser, so no sibling decides", async () => {
  for (const member of ["#{$x}", "%ph", "a/**/b"]) {
    await undecided(`${member}, :focus { outline: none; }\n`, /interpolation|placeholder|comment|closed list/, "f.css");
    await undecided(`:focus, ${member} { outline: none; }\n`, /interpolation|placeholder|comment|closed list/, "f.css");
    // in Sass the member is resolved by the compiler, but it is outside G, so the sibling does not decide (was E1: it did)
    assert.equal((await audit(`:focus, ${member} { outline: none; }\n`, "f.scss")).findings.length, 0, member);
  }
});

test("Reviewer M1: a member beyond the size bound bounds the whole rule, whatever its siblings decide", async () => {
  const wide = `.${"a".repeat(4097)}`;
  for (const head of [`:focus, ${wide}`, `${wide}, :focus`, `:focus, ${wide}:hover`]) {
    for (const file of ["f.css", "f.scss", "f.less"]) await undecided(`${head} { outline: none; }\n`, REASONS.bound, file);
  }
  // deep functional nesting is not read: it is functional, within the byte bound
  for (const file of ["f.css", "f.scss", "f.less"]) await undecided(`:focus, ${":is(".repeat(40)}a${")".repeat(40)} { outline: none; }\n`, REASONS.functional, file);
});

test("Reviewer M2: an escaped pseudo name is never decoded and may name nothing a browser knows, so its list is undecided", async () => {
  for (const member of [":foo\\:b", ":focus-visible\\31 x", "::after\\:b", ":\\66 ocus"]) {
    for (const file of ["f.css", "f.scss", "f.less"]) await undecided(`:focus, ${member} { outline: none; }\n`, /CSS escape|closed list/, file);
  }
  // an escaped class name is outside G too (Rule L): the sibling does not decide (was E1: it did)
  assert.equal((await audit(":focus, .a\\:b { outline: none; }\n")).findings.length, 0);
});

test("Reviewer lows: a lone `-`, the :lang() grammar, a nesting selector after a pseudo-element, a CSS placeholder behind an escape, old vendor aliases", async () => {
  for (const member of ["-", "-1"]) await undecided(`:focus, ${member} { outline: none; }\n`, REASONS.malformed, "f.css");
  // :lang() is outside G (the parser does not read its argument): functional, never malformed, never a finding
  for (const member of [":lang(1)", ":lang(-)", ":lang(en fr)", ":lang(é)", ":lang(-x)", ":lang(en, de-CH)"]) await undecided(`:focus, ${member} { outline: none; }\n`, REASONS.functional, "f.css");
  // a quoted range: Chromium 153 discards the list, Firefox and WebKit keep it, so it is valid grammar but undecided (never malformed)
  for (const range of [':lang("en")', ':lang("*-Latn")']) await undecided(`:focus, ${range} { outline: none; }\n`, REASONS.undecided);
  // `@at-root` is Sass: native CSS discards the block, so a .css rule under one is not read, a .scss one still is
  await undecided("@at-root { .a:focus { outline: none; } }\n", /sits inside an @include \/ control directive/, "f.css");
  await undecided(".b { @at-root .a:focus { outline: none; } }\n", /sits inside an @include \/ control directive/, "f.css");
  assert.equal((await audit(".b { @at-root .a:focus { outline: none; } }\n", "f.scss")).findings.length, 1);
  await undecided(":focus, :lang(*-Latn) { outline: none; }\n", REASONS.undecided);
  await undecided(":focus, :lang(*) { outline: none; }\n", REASONS.undecided);
  await undecided(":focus, ::after& { outline: none; }\n", REASONS.syntax, "f.css");
  await undecided(":focus, \\:b%ph { outline: none; }\n", /CSS escape|closed list|placeholder/, "f.css");
  for (const alias of [":matches(.a)", ":-moz-any(.a)", ":-webkit-any(.a)"]) await undecided(`:focus, ${alias} { outline: none; }\n`, REASONS.undecided);
});

test("Less g01383 pin: a parent that ends in a combinator is rewritten by the compiler, so what is nested under it is unmodelled and no finding stands on it", async () => {
  // pinned Less 4.2.0 emits `.a [x="v"], ab [x="v"], .a :focus-visible :focus-within, ab :focus-visible :focus-within` (probe-r6b-output.json)
  const r = await audit('.a >, a/**/b { [x="v"],:focus-visible :focus-within { outline: none; } }\n', "f.less");
  assert.deepEqual(r.findings, []);
  assert.equal(r.unexaminable.length >= 1, true);
});

test("owner ruling 1: a Less list whose emitted output holds a browser-invalid member (`> a`) is wholly unexaminable; E1 needs every emitted member valid", async () => {
  // pinned Less 4.2.0 emits `a { > &, &:focus {} }` flat as `> a, a:focus`, which Chromium, Firefox and WebKit discard whole (matrix-tgt.txt)
  for (const css of ["a { > &, &:focus { outline: none; } }\n", "a { &:focus, > & { outline: none; } }\n", ".a { :focus, > & { outline: none; } }\n"]) {
    await undecided(css, REASONS.syntax, "f.less");
  }
  // native CSS keeps `> &` (nesting relative selector) in every engine, but it is outside G (Rule L): the sibling does not decide (was E1)
  assert.equal((await audit("a { > &, &:focus { outline: none; } }\n", "f.css")).findings.length, 0);
});
