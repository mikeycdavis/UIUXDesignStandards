// Mutation check for the ST-09 selector boundary (owner decision O1). Not part of `npm test`.
//   node test/support/boundary-mutation.mjs <root-of-a-scratch-checkout>
// Each mutant edits ONE source file of the scratch checkout, runs the boundary-related tests there, and restores the file.
// A mutant is KILLED when the tests fail. Mutants marked `equivalent` change no observable behaviour and are reported as such.
import { readFile, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";

const root = path.resolve(process.argv[2] ?? ".");
const P = "scripts/lib/selector-parser.mjs";
const T = "scripts/lib/rule-tree.mjs";
const U = "scripts/uiux.mjs";
const TESTS = ["test/boundary.test.mjs", "test/allowlist.test.mjs", "test/selector-parser.test.mjs", "test/selector-evidence.test.mjs", "test/audit.test.mjs"];

const BS = "\\"; // one backslash
const M = (name, file, from, to, extra = {}) => ({ name, file, from, to, ...extra });
const mutants = [
  // grammar whitespace: drop each of the five, add U+00A0 / VT
  M("whitespace: drop SPACE", P, 'c === " " || c === "\\t"', 'c === "\\t"'),
  M("whitespace: drop TAB", P, '|| c === "\\t" ||', "||"),
  M("whitespace: drop LF", P, '|| c === "\\n" ||', "||"),
  M("whitespace: drop CR", P, '|| c === "\\r" ||', "||"),
  M("whitespace: drop FF", P, '|| c === "\\f";', ";"),
  M("whitespace: admit NBSP", P, 'c === "\\f";', 'c === "\\f" || c === "\\u00a0";'),
  M("whitespace: admit VT", P, 'c === "\\f";', 'c === "\\f" || c === "\\v";'),
  // quoted-value class: each bound by one, each excluded character, non-ASCII
  M("value: lower bound U+0020 -> U+001F", P, "code >= 0x20 && code <= 0x7e", "code >= 0x1f && code <= 0x7e"),
  M("value: lower bound U+0020 -> U+0021", P, "code >= 0x20 && code <= 0x7e", "code >= 0x21 && code <= 0x7e"),
  M("value: upper bound U+007E -> U+007F", P, "code >= 0x20 && code <= 0x7e", "code >= 0x20 && code <= 0x7f"),
  M("value: upper bound U+007E -> U+007D", P, "code >= 0x20 && code <= 0x7e", "code >= 0x20 && code <= 0x7d"),
  M("value: admit every non-ASCII code unit", P, "code >= 0x20 && code <= 0x7e", "code >= 0x20 && code <= 0xffff"),
  M("value: admit double quote", P, ` && c !== '"' && c !== "'" && c !== "${BS}${BS}" && c !== "]"`, ` && c !== "'" && c !== "${BS}${BS}" && c !== "]"`),
  M("value: admit single quote", P, ` && c !== "'" && c !== "${BS}${BS}" && c !== "]"`, ` && c !== "${BS}${BS}" && c !== "]"`),
  M("value: admit backslash", P, ` && c !== "${BS}${BS}" && c !== "]"`, ` && c !== "]"`),
  M("value: admit closing bracket", P, ` && c !== "]";`, ";"),
  M("value: single-unit guard removed", P, "if (c === undefined || c.length !== 1) return false;", "if (c === undefined) return false;", { equivalent: "an astral code point's first unit is a surrogate above U+007E, so the range test still rejects it" }),
  M("attr quoted: no per-character check", P, "for (let i = eq + 2; i < body.length - 1; i++) if (!isQuotedValueChar(body[i])) return false;", ""),
  M("attr quoted: closing quote not required to match", P, "body[body.length - 1] !== q", "false", { equivalent: "unreachable through any caller: the body only reaches this predicate when the bracket scanner found the closing bracket outside an open quote, and the characters between the quotes are all checked, so a last character that is not the opening quote cannot occur" }),
  M("attr quoted: allow whitespace before the name", P, "if (eq < 1 || !isIdent(body.slice(0, eq))) return false;\n  const q", "if (eq < 1 || !isIdent(trimGrammar(body.slice(0, eq)))) return false;\n  const q"),
  M("attr blanked: any grammar whitespace blanks", P, 'if (body[i] !== " ") return false;', "if (!isGrammarSpace(body[i])) return false;"),
  M("attr blanked: one space suffices", P, "body.length - eq - 1 < 2", "body.length - eq - 1 < 1"),
  // identifier and case predicates
  M("ident: letters up to '['", P, '(c >= "A" && c <= "Z")', '(c >= "A" && c <= "[")'),
  M("ident: letters from '`'", P, '(c >= "a" && c <= "z")', '(c >= "`" && c <= "z")'),
  M("ident: underscore not a start", P, "isAlpha(c) || c === \"_\";", "isAlpha(c);"),
  M("ident: hyphen not a continuation", P, 'c === "_" || c === "-";', 'c === "_";'),
  M("ident: digit range widened", P, 'c >= "0" && c <= "9"', 'c >= "0" && c <= ":"'),
  M("ident: any char length accepted", P, "c !== undefined && c.length === 1 && ((c >= \"A\"", "c !== undefined && ((c >= \"A\"", { equivalent: "isAlpha on a multi-unit string: the range tests compare lexicographically and a longer string starting with a letter would pass, but every caller indexes one UTF-16 unit, so no caller can pass one" }),
  M("case: fold past Z", P, 'c >= "A" && c <= "Z" ? String.fromCharCode', 'c >= "A" && c <= "[" ? String.fromCharCode'),
  M("case: Unicode case mapping", P, "const c = text[i];\n    out += c >= \"A\" && c <= \"Z\" ? String.fromCharCode(c.charCodeAt(0) + 32) : c;", "out += text[i].toLowerCase();"),
  // host-language helpers restored
  M("restore trimStart in trimGrammarStart", P, "export function trimGrammarStart(text) {", "export function trimGrammarStart(text) {\n  return text.trimStart();"),
  M("restore trimEnd in trimGrammarEnd", P, "export function trimGrammarEnd(text) {", "export function trimGrammarEnd(text) {\n  return text.trimEnd();"),
  M("restore trim() in isAllGrammarSpace", P, "export function isAllGrammarSpace(text) {", 'export function isAllGrammarSpace(text) {\n  return text.trim() === "";'),
  M("restore trim() in :not argument", P, "const a = trimGrammar(arg);", "const a = arg.trim();"),
  M("restore trimStart in trimPart", P, "const t = trimGrammarStart(text);", "const t = text.trimStart();"),
  M("restore \\s in isAttrBlanked", P, 'if (body[i] !== " ") return false;', `if (!/${BS}s/.test(body[i])) return false;`),
  M("restore \\s in empty-value test", P, "const rest = body.slice(i + 1);\n  return raw ? isAllGrammarSpace(rest)", `const rest = body.slice(i + 1);\n  return raw ? /^${BS}s*$/.test(rest)`),
  M("restore toLowerCase on the pseudo name", P, "const name = asciiLower(t.slice(start, end));", "const name = t.slice(start, end).toLowerCase();"),
  M("restore trim() in a head lead test", P, "const lead = trimGrammarStart(body)[0];", "const lead = body.trim()[0];"),
  M("restore trim() in tree: selector", T, "const trimmed = trimGrammar(selector);", "const trimmed = selector.trim();"),
  M("restore \\s before leading comments", T, "rawPart.replace(/^(?:[ \\t\\n\\r\\f]|", `rawPart.replace(/^(?:${BS}s|`),
  M("restore trim() on empty head member", T, "members.map(([a, b]) => isAllGrammarSpace(resolvedHead.slice(a, b)))", 'members.map(([a, b]) => resolvedHead.slice(a, b).trim() === "")'),
  M("restore trim() on head ranges", T, "const ranges = members.filter(([a, b]) => !isAllGrammarSpace(resolvedHead.slice(a, b)));", "const ranges = members.filter(([a, b]) => resolvedHead.slice(a, b).trim().length > 0);"),
  // file-type routing
  M("routing: Less also interprets @at-root", P, 'export const interpretsAtRoot = (mode) => mode === "sass";', 'export const interpretsAtRoot = (mode) => mode === "sass" || mode === "less";'),
  M("routing: native CSS also interprets @at-root", P, 'export const interpretsAtRoot = (mode) => mode === "sass";', 'export const interpretsAtRoot = (mode) => mode !== "less";'),
  M("routing: unknown extension falls to Sass", P, ': "css");\nexport const interpretsAtRoot', ': "sass");\nexport const interpretsAtRoot'),
  M("routing: .less mapped to sass", P, '".less": "less"', '".less": "sass"'),
  M("routing: .css mapped to sass", P, '".css": "css"', '".css": "sass"'),
  M("routing: .sass mapped to css", P, '".sass": "sass"', '".sass": "css"'),
  M("routing: .scss mapped to css", P, '".scss": "sass"', '".scss": "css"'),
  M("routing: prototype key reaches the table", P, "Object.hasOwn(GRAMMAR_MODE, ext) ? GRAMMAR_MODE[ext] : \"css\"", "GRAMMAR_MODE[ext] ?? \"css\""),
  M("routing: tree ignores the predicate (token special case)", T, 'atRule === "at-root" && interpretsAtRoot(mode)', 'atRule === "at-root"', { equivalent: false, note: "the tree then models Sass semantics for every file type; the opaque reason is lost" }),
  M("routing: detector reads every file as Sass", U, "const mode = grammarModeOf(file.ext);", 'const mode = "sass";'),
  M("routing: detector reads .less as css", U, "const mode = grammarModeOf(file.ext);", 'const mode = file.ext === ".scss" ? "sass" : "css";', { equivalent: "css and less differ only in list/trailing-combinator tolerance; @at-root is opaque in both, and the existing Less-specific tests kill it when they differ" }),
];

const run = () => spawnSync(process.execPath, ["--test", ...TESTS], { cwd: root, encoding: "utf8", timeout: 280000 });
const baseline = run();
if (baseline.status !== 0) {
  console.log("BASELINE FAILS; fix before mutating");
  console.log(baseline.stdout.split("\n").filter((l) => l.startsWith("✖")).join("\n"));
  process.exit(2);
}
const rows = [];
for (const m of mutants) {
  const file = path.join(root, m.file);
  const original = await readFile(file, "utf8");
  if (!original.includes(m.from)) {
    rows.push({ name: m.name, result: "NOT-APPLIED", note: "pattern not found" });
    continue;
  }
  await writeFile(file, original.replace(m.from, () => m.to));
  let result;
  try {
    const r = run();
    const failed = r.stdout.split("\n").filter((l) => l.startsWith("✖")).length;
    result = r.status === 0 ? "SURVIVED" : r.status === null ? "KILLED(timeout)" : "KILLED";
    rows.push({ name: m.name, result, failingTests: failed, equivalent: m.equivalent ?? false });
  } finally {
    await writeFile(file, original);
  }
}
const survived = rows.filter((r) => r.result === "SURVIVED");
console.log(JSON.stringify(rows, null, 1));
console.log(`mutants: ${rows.length}; killed: ${rows.filter((r) => r.result.startsWith("KILLED")).length}; survived: ${survived.length}; not applied: ${rows.filter((r) => r.result === "NOT-APPLIED").length}`);
process.exit(survived.some((r) => !r.equivalent) || rows.some((r) => r.result === "NOT-APPLIED") ? 1 : 0);
