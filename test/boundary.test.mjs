// ST-09 amendment (owner decision O1, 2026-11-04): the selector boundary is built from positive ASCII predicates.
//   - grammar whitespace is exactly SPACE, TAB, LF, CR, FF (no Unicode whitespace, no trim()/\s)
//   - an identifier is ASCII only
//   - a quoted attribute value holds only U+0020..U+007E except `"`, `'`, backslash and `]`
//   - only .scss and .sass interpret @at-root; every other file type treats it as an opaque at-rule
// Public-path tests: every case runs through runAudit on a real file. Written red-first (see the amendment evidence).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runAudit } from "../scripts/uiux.mjs";
import {
  isGrammarSpace,
  isQuotedValueChar,
  isIdent,
  asciiLower,
  trimGrammar,
  isAllGrammarSpace,
  grammarModeOf,
  interpretsAtRoot,
  analyzeSelector,
} from "../scripts/lib/selector-parser.mjs";

const RULE = "accessibility.no-removed-focus-indicators";
const OPAQUE = /sits inside an @include \/ control directive/;

async function audit(source, file) {
  const dir = await mkdtemp(path.join(tmpdir(), "uiux-bound-"));
  try {
    await writeFile(path.join(dir, file), source);
    const a = await runAudit(dir);
    return { findings: a.findings.filter((f) => f.rule === RULE), unexaminable: a.detectorsUnexaminable.filter((u) => u.rule === RULE).map((u) => u.reason) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const rule = (selector) => `${selector} { outline: none; }\n`;
const EXTS = [".css", ".less", ".scss"];
const show = (s) => JSON.stringify(s);

async function decided(selector, exts = EXTS) {
  for (const ext of exts) {
    const r = await audit(rule(selector), "f" + ext);
    assert.equal(r.findings.length, 1, `${show(selector)} in ${ext}: expected one finding (${r.unexaminable.join("; ")})`);
  }
}
async function undecided(selector, exts = EXTS) {
  for (const ext of exts) {
    const r = await audit(rule(selector), "f" + ext);
    assert.deepEqual(r.findings, [], `${show(selector)} in ${ext}: a finding stood`);
    assert.ok(r.unexaminable.length >= 1, `${show(selector)} in ${ext}: no unexaminable record`);
  }
}
/** The same selector in every position a selector can hold it beside a decided `:focus`. */
const contexts = (x) => [`:focus, ${x}`, `${x}, :focus`, `${x}:focus`, `:focus:not(${x})`, `.p { ${x}:focus`, `${x} { :focus`];
/** Safety property only: no finding. (A lone backslash before a closing quote makes the file scanner treat the rest as one string, so the rule is never read and nothing is recorded; that is not a finding either.) */
async function noFinding(selector, exts = EXTS) {
  for (const ext of exts) {
    const r = await audit(rule(selector), "f" + ext);
    assert.deepEqual(r.findings, [], `${show(selector)} in ${ext}: a finding stood`);
  }
}
async function undecidedEverywhere(x) {
  for (const ext of EXTS) {
    for (const sel of [`:focus, ${x}`, `${x}, :focus`, `${x}:focus`, `:focus:not(${x})`]) {
      const r = await audit(rule(sel), "f" + ext);
      assert.deepEqual(r.findings, [], `${show(sel)} in ${ext}: a finding stood`);
    }
    const nested = await audit(`.p { ${x}:focus { outline: none; } }\n`, "f" + ext);
    assert.deepEqual(nested.findings, [], `nested ${show(x)} in ${ext}`);
    const parent = await audit(`${x} { :focus { outline: none; } }\n`, "f" + ext);
    assert.deepEqual(parent.findings, [], `parent ${show(x)} in ${ext}`);
  }
}

// ----------------------------------------------------------------------------------------------- predicates
test("grammar whitespace is exactly SPACE, TAB, LF, CR, FF over every UTF-16 code unit", () => {
  const admitted = [];
  for (let u = 0; u <= 0xffff; u++) if (isGrammarSpace(String.fromCharCode(u))) admitted.push(u);
  assert.deepEqual(admitted, [0x09, 0x0a, 0x0c, 0x0d, 0x20]);
  assert.equal(trimGrammar(" \t\n\r\fa\f\r\n\t "), "a");
  for (const c of [" ", " ", " ", " ", " ", " ", " ", " ", " ", "　", "﻿", "\u000b", "\u0085"]) {
    assert.equal(trimGrammar(c + "a" + c), c + "a" + c, `U+${c.charCodeAt(0).toString(16)} is not grammar whitespace`);
    assert.equal(isAllGrammarSpace(c), false);
  }
  assert.equal(isAllGrammarSpace(""), true);
  assert.equal(isAllGrammarSpace(" \t\n\r\f"), true);
});

test("a quoted-value character is exactly U+0020..U+007E except `\"`, `'`, backslash and `]` over every UTF-16 code unit", () => {
  const admitted = [];
  for (let u = 0; u <= 0xffff; u++) if (isQuotedValueChar(String.fromCharCode(u))) admitted.push(u);
  const expected = [];
  for (let u = 0x20; u <= 0x7e; u++) if (![0x22, 0x27, 0x5c, 0x5d].includes(u)) expected.push(u);
  assert.deepEqual(admitted, expected);
  assert.equal(expected.length, 91);
  assert.equal(isQuotedValueChar("\u{1F600}"), false); // an astral code point is not one UTF-16 unit
  assert.equal(isQuotedValueChar(""), false);
  assert.equal(isQuotedValueChar(undefined), false);
});

test("an identifier is ASCII only and ASCII case-folding touches only A-Z", () => {
  for (const ok of ["a", "_", "A9", "a-b_c", "_-", "Z"]) assert.equal(isIdent(ok), true, ok);
  for (const bad of ["", "1a", "-a", "--a", "a b", "é", "aé", "a ", "aK", "İ", "a.b", "a\\b"]) assert.equal(isIdent(bad), false, show(bad));
  for (let u = 0; u <= 0xffff; u++) {
    const c = String.fromCharCode(u);
    const lower = asciiLower(c);
    if (u >= 0x41 && u <= 0x5a) assert.equal(lower, String.fromCharCode(u + 32));
    else assert.equal(lower, c, `U+${u.toString(16)} must not be case-mapped`);
  }
  assert.equal(asciiLower("K"), "K"); // KELVIN SIGN does not become `k`
  assert.equal(asciiLower("İ"), "İ");
});

test("file-type routing: only .scss and .sass interpret @at-root; an unknown extension is read as css", () => {
  for (const ext of [".scss", ".sass"]) assert.equal(interpretsAtRoot(grammarModeOf(ext)), true, ext);
  for (const ext of [".css", ".less", ".SCSS", ".Sass", ".scss ", ".styl", ".pcss", ".postcss", ".html", ".vue", ".svelte", ".js", ".jsx", ".tsx", "", ".constructor", ".__proto__", ".toString"]) {
    assert.equal(interpretsAtRoot(grammarModeOf(ext)), false, show(ext));
  }
  assert.equal(grammarModeOf(".less"), "less");
  assert.equal(grammarModeOf(".css"), "css");
  assert.equal(grammarModeOf(".styl"), "css");
  assert.equal(grammarModeOf(".__proto__"), "css");
  // keys of Object.prototype must not reach the table
  for (const key of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"]) assert.equal(grammarModeOf(key), "css", key);
});

// ----------------------------------------------------------------------------------------------- whitespace
test("SPACE, TAB, LF, CR and FF are grammar whitespace in every position the grammar allows it", async () => {
  for (const ws of [" ", "\t", "\n", "\r", "\f"]) {
    await decided(`.a${ws}.b:focus`); // descendant combinator
    await decided(`.a${ws}>${ws}.b:focus`);
    await decided(`:focus${ws},${ws}.a`);
    await decided(`:focus:not(${ws}.a${ws})`);
    await decided(`:focus:not(${ws}[a]${ws})`);
    await decided(`${ws}:focus${ws}`);
  }
});

const NOT_WS = [
  ["NBSP", " "],
  ["thin space", " "],
  ["em space", " "],
  ["ideographic space", "　"],
  ["line separator", " "],
  ["paragraph separator", " "],
  ["BOM", "﻿"],
  ["VT", "\u000b"],
  ["NEL", "\u0085"],
  ["ogham space", " "],
  ["narrow NBSP", " "],
];
test("no Unicode whitespace is grammar whitespace: it never trims, separates or lets a sibling stand (the reported <NBSP>:focus false finding)", async () => {
  for (const [name, ch] of NOT_WS) {
    // the reported false finding: a browser reads `<NBSP>:focus` as a type selector named NBSP, which matches nothing
    for (const sel of [`${ch}:focus`, `:focus${ch}`, `.a${ch}:focus`, `${ch}.a:focus`]) {
      const r = await audit(rule(sel), "f.css");
      assert.deepEqual(r.findings, [], `${name} ${show(sel)}: a finding stood`);
    }
    await undecidedEverywhere(`${ch}.a`);
    await undecidedEverywhere(`.a${ch}`);
    await undecided(`:focus,${ch}.a`);
    await undecided(`:focus:not(${ch}.a)`);
    await undecided(`:focus:not(.a${ch})`);
    await undecided(`:focus:not(${ch}[a])`);
    await undecided(`:focus, [a]${ch}`);
    await undecided(`:focus, [${ch}a]`);
    await undecided(`:focus, [a${ch}]`);
    await undecided(`:focus, [a=${ch}]`);
    await undecided(`:focus, [a${ch}="b"]`);
    await undecided(`:focus, [a=${ch}"b"]`);
    await undecided(`:focus, [a="b"${ch}]`);
    await undecided(`:focus, [a="x${ch}y"]`);
    await undecided(`:focus:not([a="x${ch}y"])`);
  }
});

// ----------------------------------------------------------------------------------------------- characters outside ASCII
test("non-ASCII letters and code points are outside G in every name position and in values", async () => {
  for (const ch of ["é", "ñ", "Ω", "中", "я", "\u{1F600}", "K", "İ", "ſ", "ǅ"]) {
    for (const x of [`.${ch}`, `#${ch}`, `${ch}`, `.a${ch}`, `[${ch}]`, `[a${ch}]`, `[a="${ch}"]`, `[a='${ch}']`, `[${ch}="b"]`]) await undecidedEverywhere(x);
    await undecided(`:focus${ch}`);
    await noFinding(`:foc${ch}us`); // not a focus rule at all: nothing to record
  }
});

test("control characters, NUL and DEL are outside the quoted-value class", async () => {
  for (const code of [0x00, 0x01, 0x08, 0x0b, 0x0e, 0x1f, 0x7f]) {
    const ch = String.fromCharCode(code);
    await undecidedEverywhere(`[a="x${ch}y"]`);
    await undecidedEverywhere(`[a='x${ch}y']`);
  }
});

// ----------------------------------------------------------------------------------------------- quoted values
test("printable ASCII boundaries: U+0020 and U+007E are admitted, U+001F and U+007F are not", async () => {
  await decided(`:focus, [a=" "]`);
  await decided(`:focus, [a="~"]`);
  await decided(`:focus, [a=" x "]`);
  await decided(`:focus, [a='~']`);
  await decided(`:focus:not([a="~"])`);
  await undecided(`:focus, [a="\u001f"]`);
  await undecided(`:focus, [a="\u007f"]`);
});

test("every excluded quoted-value character is outside G, alone and beside admitted ones", async () => {
  const excluded = [
    ['"', "'"], // a double quote inside a single-quoted value
    ["'", '"'], // a single quote inside a double-quoted value
    ["\\", '"'],
    ["\\", "'"],
    ["]", '"'],
    ["]", "'"],
    ["\t", '"'],
    ["\n", '"'],
    ["\r", '"'],
    ["\f", '"'],
  ];
  for (const [ch, q] of excluded) {
    for (const value of [ch, `x${ch}`, `${ch}x`, `x${ch}y`]) {
      const attr = `[a=${q}${value}${q}]`;
      await noFinding(`:focus, ${attr}`);
      await noFinding(`${attr}, :focus`);
      await noFinding(`:focus:not(${attr})`);
    }
  }
  // a doubled same-kind quote inside: `[a="x"y"]` is not one quoted value
  await noFinding(`:focus, [a="x"y"]`);
  await noFinding(`:focus, [a='x'y']`);
});

test("every admitted quoted-value character is decided (the positive class, character by character)", async () => {
  const conservative = []; // admitted by G but not decided for another, documented reason
  for (let code = 0x20; code <= 0x7e; code++) {
    if ([0x22, 0x27, 0x5c, 0x5d].includes(code)) continue;
    const ch = String.fromCharCode(code);
    const r = await audit(rule(`:focus, [a="${ch}"]`), "f.css");
    if (r.findings.length !== 1) conservative.push(ch);
  }
  // `#`, `/`, `{`, `}`, `;`, `@`, `(`, `)` etc. must not reach the scanner as syntax: G admits them inside the quotes
  assert.deepEqual(conservative, [], `admitted characters that were not decided: ${show(conservative.join(""))}`);
});

// ----------------------------------------------------------------------------------------------- attribute grammar
test("bare [ident] and admitted quoted attributes are decided, in a list and under :not", async () => {
  for (const attr of ["[a]", "[_x]", "[A9]", "[a-b_c]", '[a=""]', '[a="b"]', "[a='b']", '[a="x y"]', '[a="[x"]', '[a="(x"]', '[a=")"]', '[a="x,y"]', '[a="x>y"]', '[a="/*"]', '[a="//"]']) {
    await decided(`:focus, ${attr}`);
    await decided(`${attr}, :focus`);
    await decided(`:focus:not(${attr})`);
    await decided(`:focus:not( ${attr} )`);
  }
});

test("every other attribute form is outside G: operators, unquoted values, flags, namespaces, escapes, non-ASCII, whitespace, malformed brackets", async () => {
  const forms = [
    '[a~="b"]', '[a|="b"]', '[a^="b"]', '[a$="b"]', '[a*="b"]', // operators
    "[a=b]", "[a=1]", "[a=b-c]", // unquoted values
    '[a="b" i]', '[a="b"i]', '[a="b" s]', "[a=b i]", // flags
    "[ns|a]", "[*|a]", "[|a]", '[ns|a="b"]', "[a|b|c]", // namespaces
    String.raw`[a\:b]`, String.raw`[\61]`, String.raw`[a="\62"]`, String.raw`[a="b\"c"]`, String.raw`[a\ b]`, // escapes
    "[é]", "[aé]", "[1a]", "[-a]", "[--a]", // names outside the ASCII identifier
    "[ a ]", "[ a]", "[a ]", '[a = "b"]', '[a ="b"]', '[a= "b"]', '[a="b" ]', "[a\t]", "[a\n]", "[a\r]", "[a\f]", // whitespace inside the brackets
    "[]", "[=b]", "[a=]", '[a="b]', "[a", "[a][b", "[a[b]]", '[a="]"]', "[a,b]", '[a="x"y"]',
  ];
  for (const attr of forms) await undecidedEverywhere(attr);
});

// ----------------------------------------------------------------------------------------------- @at-root
const AT_ROOT_SOURCES = [
  "@at-root { :focus { outline: none; } }\n",
  ".p { @at-root { :focus { outline: none; } } }\n",
  ".p { @at-root .q:focus { outline: none; } }\n",
  ".p { @AT-ROOT .q:focus { outline: none; } }\n",
  ".p { @at-root (without: media) { .q:focus { outline: none; } } }\n",
  ".p { @at-root (with: rule) { .q:focus { outline: none; } } }\n",
];
test("@at-root is interpreted in .scss only; in .css and .less it is opaque and nothing under it is decided", async () => {
  for (const src of AT_ROOT_SOURCES.slice(0, 3)) {
    const sass = await audit(src, "f.scss");
    assert.equal(sass.findings.length, 1, `scss reads it: ${src}`);
    for (const ext of [".css", ".less"]) {
      const r = await audit(src, "f" + ext);
      assert.deepEqual(r.findings, [], `${ext}: ${src}`);
      assert.match(r.unexaminable[0] ?? "", OPAQUE, `${ext}: ${src}`);
    }
  }
  for (const src of AT_ROOT_SOURCES) for (const ext of [".css", ".less"]) assert.deepEqual((await audit(src, "f" + ext)).findings, [], `${ext}: ${src}`);
});

test("@at-root in a .sass file and in every other file type contributes nothing (those files are not stylesheets the detector reads, or are read as css)", async () => {
  for (const ext of [".sass", ".html", ".htm", ".vue", ".svelte", ".js", ".mjs", ".ts", ".jsx", ".tsx", ".styl", ".pcss", ".scss.txt", ".LESS", ".CSS"]) {
    for (const src of AT_ROOT_SOURCES) {
      const r = await audit(src, "f" + ext);
      assert.deepEqual(r.findings, [], `${ext}: ${src}`);
    }
  }
});

test("an opaque @at-root in a non-Sass file cannot contribute evidence or let a sibling stand on its account", async () => {
  for (const ext of [".css", ".less"]) {
    // the rule under it never stands; a following top-level rule is judged on its own text only, and stands once
    const sib = await audit("@at-root { .x:focus { outline: none; } }\n.y:focus { outline: none; }\n", "f" + ext);
    assert.equal(sib.findings.length, 1, ext);
    assert.match(sib.findings[0].message, /\.y:focus/, ext);
    assert.doesNotMatch(sib.findings[0].message, /\.x/, ext);
    // a focus rule that holds one is not decided as a whole
    const holds = await audit(".a:focus { outline: none; @at-root { .b { color: red; } } }\n", "f" + ext);
    assert.deepEqual(holds.findings, [], ext);
    // nothing about the opaque block restores or removes evidence for a rule beside it
    const beside = await audit(".a:focus { color: red; }\n@at-root { .b:focus { outline: none; } }\n", "f" + ext);
    assert.deepEqual(beside.findings, [], ext);
  }
});

// ----------------------------------------------------------------------------------------------- unit level
test("classifier unit: every Unicode whitespace code unit is outside G in every spot of a head", () => {
  for (let u = 0x80; u <= 0xffff; u++) {
    const ch = String.fromCharCode(u);
    if (u >= 0xd800 && u <= 0xdfff) continue; // lone surrogates are covered as non-ASCII below
    for (const text of [`${ch}:focus`, `:focus${ch}`, `.a${ch}.b`, `:focus:not(${ch}.a)`]) {
      for (const raw of [true, false]) {
        const kind = analyzeSelector(text, { raw, mode: "css" }).kind;
        assert.notEqual(kind, null, `U+${u.toString(16)} ${show(text)} raw=${raw} was read as inside G`);
      }
    }
  }
  for (const lone of ["\ud800", "\udc00"]) assert.notEqual(analyzeSelector(`.a${lone}`, { mode: "css" }).kind, null);
});

// ----------------------------------------------------------------------------------------------- no host-language shortcut in the boundary
test("the selector boundary files hold no Unicode-aware whitespace, case or normalisation helper", async () => {
  const BANNED = [
    [/\.trim\(/, "trim()"],
    [/\.trimStart\(/, "trimStart()"],
    [/\.trimEnd\(/, "trimEnd()"],
    [/\\s(?![\w])/, "\\s"],
    [/\\S(?![\w])/, "\\S"],
    [/\\[pP]\{/, "\\p{...}"],
    [/\.toLowerCase\(/, "toLowerCase()"],
    [/\.toUpperCase\(/, "toUpperCase()"],
    [/\.toLocale/, "toLocale*"],
    [/localeCompare/, "localeCompare"],
    [/\.normalize\(/, "normalize()"],
    [/\bIntl\./, "Intl"],
  ];
  const ALLOWED_INSIDE = (line) => line.replaceAll("[\\s\\S]", "[ANY]"); // "any character" class: no whitespace decision
  for (const file of ["scripts/lib/selector-parser.mjs", "scripts/lib/rule-tree.mjs"]) {
    const text = await readFile(new URL("../" + file, import.meta.url), "utf8");
    text.split("\n").forEach((raw, n) => {
      const code = ALLOWED_INSIDE(raw.replace(/^\s*(\/\/|\*|\/\*).*$/, "").replace(/\s\/\/\s.*$/, ""));
      for (const [re, name] of BANNED) assert.doesNotMatch(code, re, `${file}:${n + 1} uses ${name}: ${raw.trim()}`);
    });
  }
});

// ----------------------------------------------------------------------------------------------- each view is checked on its own
// The head is read twice: as source text (raw) and as the structure view, where a quoted value is blanked to spaces. A decision needs
// both to agree, so a defect in one predicate can hide behind the other. These tests exercise each view alone.
test("identifier predicate over the whole ASCII table", () => {
  for (let u = 0; u < 0x80; u++) {
    const c = String.fromCharCode(u);
    assert.equal(isIdent(c), /^[A-Za-z_]$/.test(c), `isIdent(U+${u.toString(16)})`);
    assert.equal(isIdent("a" + c), /^[A-Za-z0-9_-]$/.test(c), `isIdent("a"+U+${u.toString(16)})`);
  }
});

test("source view alone: only [ident] and [ident=quoted] with matching quotes and value characters are inside G", () => {
  const kind = (body) => analyzeSelector(`[${body}]`, { raw: true, mode: "css" }).kind;
  for (const ok of ["a", "_x", 'a="b"', "a='b'", 'a=""', 'a="x y"', 'a="~"', 'a=" "']) assert.equal(kind(ok), null, ok);
  const bad = [' a="b"', '\ta="b"', '\na="b"', 'a ="b"', 'a= "b"', 'a = "b"', 'a="b" ', 'a="x"y"', `a='x"y'`, `a="x'y"`, "a=b", "a~=b", " a", "a ", "a ", " a", 'a="é"', 'a="x\\y"'];
  for (const code of [0x00, 0x01, 0x09, 0x0a, 0x0c, 0x0d, 0x1f, 0x7f, 0xa0, 0x2003]) bad.push(`a="x${String.fromCharCode(code)}y"`);
  for (const b of bad) assert.notEqual(kind(b), null, show(b));
});

test("structure view alone: a blanked value is two or more SPACES and nothing else", () => {
  const kind = (body) => analyzeSelector(`[${body}]`, { raw: false, mode: "css" }).kind;
  assert.equal(kind("a=  "), null);
  assert.equal(kind("a=     "), null);
  for (const bad of ["a=\t\t", "a=\n\n", "a=\r\r", "a=\f\f", "a=  ", "a= \t", "a=\t ", " a=  ", "a =  ", "a\t=  ", "é=  "]) assert.notEqual(kind(bad), null, show(bad));
  // one space is `[a= ]`: an empty value, which is malformed, not a blanked value
  assert.equal(kind("a= "), "malformed");
  // the same views under :not()
  const not = (arg, raw) => analyzeSelector(`:focus:not(${arg})`, { raw, mode: "css" }).kind;
  assert.equal(not("[a=  ]", false), null);
  assert.notEqual(not("[a=\t\t]", false), null);
  assert.notEqual(not("[a= ]", false), null); // one space is not a blanked value
  assert.notEqual(not("[a=  ]", true), null); // source text never holds a blanked value
  assert.equal(not(' [a="b"] ', true), null);
  assert.notEqual(not('[ a="b"]', true), null);
});
