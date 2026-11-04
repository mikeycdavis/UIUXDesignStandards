// A bounded selector reader for the focus-indicator detector (ST-09).
//
// It replaces the regular expressions that used to decide whether a selector was valid, and the string
// expansion that composed a nested selector with its parents. Two jobs, kept apart:
//
//   SYNTAX     is the text a selector in the frozen grammar (docs/integration-contract.md)?
//   SEMANTICS  is it one of the forms the detector DECIDES? (that list lives in the detector)
//
// Every input falls into exactly one class, and none of them is a finding, a clean pass or an exception:
//
//   malformed     structurally invalid under the frozen grammar              -> selectorMalformed
//   unsupported   valid, but not a form the detector decides                 -> selectorSyntax | selectorFunctional
//                 (an unlisted pseudo name, an unmodelled function, an escape, a placeholder, ...)
//   bound         over a size, depth or branch limit, so it is not read      -> parserBound
//   decided       a form the detector decides
//
// The reader is one iterative pass over text that is at most 4,096 bytes, and composition computes every count and
// length with saturating arithmetic before it builds any text. The only recursion is forgivingRejected, one level
// per `:is(` / `:where(` (at least 5 bytes each), so it is bounded by the 4,096-byte limit.

/** The hard limits. They are part of the contract; changing one is a decision, not a tuning. */
export const LIMITS = Object.freeze({
  headBytes: 4096, // one selector head, and one composed selector
  stylesheetComposedBytes: 65536, // every composed selector the stylesheet needs, in source order
  branches: 256, // composed branches of one rule
  depth: 32, // blocks and functional-argument nesting, one budget
});

/** Stands in for every character of an interpolation whose value is not statically knowable. */
export const UNKNOWN = "";
/** A rule whose composed list is over a limit; any text that holds it is not read. */
export const OVER_CAP = "";
/** A rule nested deeper than LIMITS.depth; any text that holds it is not read. */
export const TOO_DEEP = "";

/** Saturating arithmetic: a result over `cap` is exactly cap + 1, so nothing can overflow or grow past it. */
export function satAdd(a, b, cap) {
  return a > cap || b > cap - a ? cap + 1 : a + b;
}
export function satMul(a, b, cap) {
  if (a === 0 || b === 0) return 0;
  return a > cap || b > Math.floor(cap / a) ? cap + 1 : a * b;
}

/** The byte length of a string, without allocating more than the limit. */
export function byteLength(text, cap = LIMITS.headBytes) {
  if (text.length > cap) return cap + 1;
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    bytes += c < 0x80 ? 1 : c < 0x800 ? 2 : (c >= 0xd800 && c <= 0xdfff ? 2 : 3); // a surrogate pair counts 4 over its two units
  }
  return bytes > cap ? cap + 1 : bytes;
}

// The closed grammar G (docs/integration-contract.md section 4.1, Rule L). P is the whole no-argument pseudo-class table;
// `not` is NOT in it: `:not(` is read only through the `not` production below. Any other pseudo name is valid but unsupported.
const P = new Set(["focus", "focus-visible", "focus-within", "hover", "active"]);
const FORGIVING_OPEN = /:(is|where)\(/i;

// ------------------------------------------------------------------------------------------ positive predicates
// Every character decision at the grammar boundary is one of these. None uses a host-language whitespace or case
// helper (`trim`, `\s`, `\p{...}`, `toLowerCase`): those are Unicode-aware and would admit U+00A0, U+2003, U+2028, U+FEFF and
// the like where the frozen grammar admits only ASCII. A character not named by a predicate is outside G.

/** Grammar whitespace: exactly U+0020, U+0009, U+000A, U+000D, U+000C. */
export const isGrammarSpace = (c) => c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f";
const isSpace = isGrammarSpace;
export const isAlpha = (c) => c !== undefined && c.length === 1 && ((c >= "A" && c <= "Z") || (c >= "a" && c <= "z"));
const isDigit = (c) => c !== undefined && c.length === 1 && c >= "0" && c <= "9";
const isHex = (c) => c !== undefined && (isDigit(c) || (c >= "a" && c <= "f") || (c >= "A" && c <= "F"));
export const isIdentStart = (c) => isAlpha(c) || c === "_";
const isIdentChar = (c) => isAlpha(c) || isDigit(c) || c === "_" || c === "-";
/** An ASCII identifier: (ALPHA | "_") *(ALPHA | DIGIT | "_" | "-"). */
export function isIdent(text) {
  if (text.length === 0 || !isIdentStart(text[0])) return false;
  for (let i = 1; i < text.length; i++) if (!isIdentChar(text[i])) return false;
  return true;
}
/** A character a quoted attribute value may hold: U+0020 to U+007E except `"`, `'`, backslash and `]`. TAB, CR, LF, FF, NUL, DEL and everything non-ASCII are NOT in it. */
export function isQuotedValueChar(c) {
  if (c === undefined || c.length !== 1) return false;
  const code = c.charCodeAt(0);
  return code >= 0x20 && code <= 0x7e && c !== '"' && c !== "'" && c !== "\\" && c !== "]";
}
/** Lower-case ASCII letters only; every other code unit is returned unchanged (no Unicode case mapping). */
export function asciiLower(text) {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    out += c >= "A" && c <= "Z" ? String.fromCharCode(c.charCodeAt(0) + 32) : c;
  }
  return out;
}
export function trimGrammarStart(text) {
  let s = 0;
  while (s < text.length && isGrammarSpace(text[s])) s++;
  return s === 0 ? text : text.slice(s);
}
export function trimGrammarEnd(text) {
  let e = text.length;
  while (e > 0 && isGrammarSpace(text[e - 1])) e--;
  return e === text.length ? text : text.slice(0, e);
}
export const trimGrammar = (text) => trimGrammarEnd(trimGrammarStart(text));
/** Is every character of `text` grammar whitespace (an empty text is)? */
export function isAllGrammarSpace(text) {
  for (let i = 0; i < text.length; i++) if (!isGrammarSpace(text[i])) return false;
  return true;
}
/** The body of `[ident]`: no whitespace anywhere. */
const isAttrBare = (body) => isIdent(body);
/** The body of `[ident=quoted]` in source text: no whitespace around `=`, a value of quoted-value characters between matching quotes. */
function isAttrQuoted(body) {
  const eq = body.indexOf("=");
  if (eq < 1 || !isIdent(body.slice(0, eq))) return false;
  const q = body[eq + 1];
  if ((q !== '"' && q !== "'") || body.length < eq + 3 || body[body.length - 1] !== q) return false;
  for (let i = eq + 2; i < body.length - 1; i++) if (!isQuotedValueChar(body[i])) return false;
  return true;
}
/** The same body in the structure view, where a quoted value (quotes included) is blanked to two or more SPACES (U+0020 only). */
function isAttrBlanked(body) {
  const eq = body.indexOf("=");
  if (eq < 1 || !isIdent(body.slice(0, eq)) || body.length - eq - 1 < 2) return false;
  for (let i = eq + 1; i < body.length; i++) if (body[i] !== " ") return false;
  return true;
}
/** `[a=]`, `[a~=]`: nothing after the operator. Source text allows only grammar whitespace to the end; the structure view at most one space (2+ is a blanked value). */
function isAttrEmptyValue(body, raw) {
  let i = 0;
  while (i < body.length && isGrammarSpace(body[i])) i++;
  const nameStart = i;
  while (i < body.length && (i === nameStart ? isIdentStart(body[i]) : isIdentChar(body[i]))) i++;
  if (i === nameStart) return false;
  while (i < body.length && isGrammarSpace(body[i])) i++;
  if (i < body.length && "~|^$*".includes(body[i]) && body[i + 1] === "=") i++;
  if (body[i] !== "=") return false;
  const rest = body.slice(i + 1);
  return raw ? isAllGrammarSpace(rest) : rest === "" || rest === " ";
}

/**
 * File-type routing. The selector grammar each scanned extension is read under, and which of them interpret `@at-root`
 * as Sass does: `.scss` and `.sass`, and no other. Every other file type treats `@at-root` as an ordinary opaque at-rule
 * (the pinned Less 4.2.0 and native CSS emit it unchanged and every engine discards it), so nothing under it is a finding.
 * Unknown extensions fall to the strictest mode (css), never to Sass. Both the block tree and the detector ask these two
 * predicates; nothing else decides it.
 */
export const GRAMMAR_MODE = Object.freeze({ ".css": "css", ".scss": "sass", ".sass": "sass", ".less": "less" });
export const grammarModeOf = (ext) => (Object.hasOwn(GRAMMAR_MODE, ext) ? GRAMMAR_MODE[ext] : "css");
export const interpretsAtRoot = (mode) => mode === "sass";

/** Trim a selector part, but keep the space an escape owns at the end (`.a\\ ` is a valid class name). */
export function trimPart(text) {
  const t = trimGrammarStart(text);
  let e = t.length;
  while (e > 0 && isSpace(t[e - 1])) e--;
  return e < t.length && t[e - 1] === "\\" ? t.slice(0, e + 1) : t.slice(0, e);
}

/** The index of the `]` that closes the bracket opened just before `from`, or -1. Quotes and escapes are skipped; a `[` inside is just text. */
function skipBracket(t, from) {
  let quote = "";
  for (let k = from; k < t.length; k++) {
    const c = t[k];
    if (c === "\\") k++;
    else if (quote) { if (c === quote) quote = ""; }
    else if (c === '"' || c === "'") quote = c;
    else if (c === "]") return k;
  }
  return -1;
}

/** The index of the character that closes the bracket opened just before `from` (`)` or `]`), or -1. Iterative: an attribute block swallows parentheses. */
function closeOf(t, from, close) {
  if (close === "]") return skipBracket(t, from);
  let depth = 1;
  let quote = "";
  for (let k = from; k < t.length; k++) {
    const c = t[k];
    if (c === "\\") k++;
    else if (quote) { if (c === quote) quote = ""; }
    else if (c === '"' || c === "'") quote = c;
    else if (c === "[") { k = skipBracket(t, k + 1); if (k < 0) return -1; }
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return k;
  }
  return -1;
}

/** One simple selector of G that `:not()` may hold: a type, class, id, attribute or P pseudo-class. No combinator, comma, `&` or function. */
function isNotArgument(arg, raw) {
  const a = trimGrammar(arg);
  if (isIdent(a) || a === "*") return true;
  if ((a[0] === "." || a[0] === "#") && isIdent(a.slice(1))) return true;
  if (a[0] === ":" && a.length > 1) {
    // a pseudo-class name: ASCII letters and hyphens only, then looked up in P
    for (let i = 1; i < a.length; i++) if (!isAlpha(a[i]) && a[i] !== "-") return false;
    return P.has(asciiLower(a.slice(1)));
  }
  if (a[0] === "[" && a[a.length - 1] === "]" && a.length >= 2) {
    const body = a.slice(1, -1);
    return isAttrBare(body) || isAttrQuoted(body) || (!raw && isAttrBlanked(body));
  }
  return false;
}

/**
 * Classify ONE selector (no top-level comma): a composed branch, or with `head` one part of a rule head.
 * Returns null when it is built only from G, else one of
 *   "bound" | "interpolation" | "malformed" | "escape" | "placeholder" | "functional" | "syntax".
 * Only structurally invalid text is "malformed"; valid text outside G is never labeled so.
 *
 * options.head      true for a part of an un-composed rule head: `&` may start a compound and a leading combinator is allowed (a nested rule)
 * options.hasParent false for a head with no parent selector (the stylesheet root, after @at-root)
 * options.mode      "css" | "sass" (default) | "less": the forms the three grammars disagree on
 * options.raw       true for source text, where a quoted value is still quoted; false for the structure view, where it is blanked
 */
export function classifySelector(text, options = {}) {
  return analyzeSelector(text, options).kind;
}

/** classifySelector plus `unmodelled` (a head form whose text cannot be spliced into what is nested under it) and `compilerRejected`. */
export function analyzeSelector(text, options = {}) {
  const found = read(text, options);
  // Dart Sass refuses `:is(,)`, `:where()`, `:where(.a,)` and `:is(.a, 123)` although they are valid CSS: a .scss/.sass file holding one does not compile
  if (options.mode === "sass" && FORGIVING_OPEN.test(text) && forgivingRejected(text)) found.compilerRejected = true;
  return found;
}

/** Does any :is() or :where() argument hold a member Sass cannot read as a selector (empty, or not starting like one), recursively? */
function forgivingRejected(text) {
  for (let i = text.search(FORGIVING_OPEN); i >= 0; ) {
    const open = text.indexOf("(", i) + 1;
    const end = closeOf(text, open, ")");
    if (end < 0) return false;
    const inner = text.slice(open, end);
    for (const [a, b] of splitHead(inner)) {
      const member = inner.slice(a, b);
      // (Dart Sass compiler modelling, not the grammar: it only sets compilerRejected and can never produce a finding)
      const lead = trimGrammarStart(member)[0];
      if (lead === undefined || !(isAlpha(lead) || "_-.#:*&%[\\>+~|".includes(lead) || lead > "\u007f") || forgivingRejected(member)) return true;
    }
    const next = text.slice(end).search(FORGIVING_OPEN);
    i = next < 0 ? -1 : end + next;
  }
  return false;
}

function read(text, o) {
  const head = o.head === true;
  const hasParent = o.hasParent !== false;
  const mode = o.mode ?? "sass";
  const raw = o.raw === true;
  if (text.includes(OVER_CAP) || text.includes(TOO_DEEP) || byteLength(text) > LIMITS.headBytes) return { kind: "bound", unmodelled: false };
  if (text.includes(UNKNOWN)) return { kind: "interpolation", unmodelled: false };
  const f = { malformed: false, escape: false, placeholder: false, functional: false, syntax: false, unmodelled: false };
  const t = trimPart(text);
  const n = t.length;
  if (n === 0) f.malformed = true;
  let inCompound = false; // a simple selector has been read in the current compound
  let comb = false; // a combinator is waiting for its right-hand compound
  let seenCompound = false;
  let leadingComb = false;
  let sawAmp = false;
  const unmodelled = (malformedInSass) => { f.unmodelled = true; if (mode === "sass" && malformedInSass) f.malformed = true; else f.syntax = true; };
  const ident = (i) => { while (i < n && isIdentChar(t[i])) i++; return i; };
  // an identifier tail: an escape (with its hex digits and one space) or a non-ASCII character makes the name valid but outside G
  const tail = (i) => {
    for (;;) {
      if (t[i] === "\\") {
        f.escape = true;
        if (i + 1 >= n) f.malformed = true;
        let j = i + 1;
        if (isHex(t[j])) { for (let k = 0; k < 6 && isHex(t[j]); k++) j++; if (isSpace(t[j])) j++; } else j++;
        i = j;
      } else if (i < n && t[i] > "\u007f") { f.syntax = true; i++; } else return i;
      i = ident(i);
    }
  };
  for (let i = 0; i < n; ) {
    const c = t[i];
    if (isSpace(c)) {
      while (i < n && isSpace(t[i])) i++;
      if (inCompound && i < n && !">+~".includes(t[i])) { comb = true; inCompound = false; }
      continue;
    }
    if (c === ">" || c === "+" || c === "~") {
      if (!inCompound) {
        if (!seenCompound && !comb) { // a leading combinator: allowed only in the head of a nested rule
          leadingComb = true;
          if (!(head && hasParent)) unmodelled(true);
        } else if (mode === "sass") unmodelled(false); // a doubled combinator: Dart Sass omits it
        else f.malformed = true;
      }
      comb = true; inCompound = false; i++;
      continue;
    }
    comb = false;
    const startsCompound = !inCompound;
    seenCompound = true;
    inCompound = true;
    if (c === "*") { if (!startsCompound) f.malformed = true; i++; continue; }
    if (c === "&") {
      sawAmp = true;
      if (!startsCompound || !(head && hasParent)) unmodelled(true); // `.a&`, `&&`, or a parent reference with no parent
      i++;
      if (t[i] === "&") unmodelled(true);
      else if (i < n && (isIdentChar(t[i]) || t[i] === "\\" || t[i] > "\u007f")) { unmodelled(false); i = tail(ident(i)); } // `&-x`
      continue;
    }
    if (isAlpha(c) || c === "_") { if (!startsCompound) f.malformed = true; i = tail(ident(i)); continue; }
    if (c === "-") {
      if (isAlpha(t[i + 1] ?? "") || t[i + 1] === "_" || t[i + 1] === "-") { f.syntax = true; i = tail(ident(i)); } // a vendor or custom name: not in G
      else { f.malformed = true; i++; } // a lone `-`, or `-` before a digit
      continue;
    }
    if (isDigit(c)) { // `50%` is a keyframe selector; anything else cannot start a compound
      const j = ident(i);
      if (t[j] === "%") { f.syntax = true; i = j + 1; } else { f.malformed = true; i = j; }
      continue;
    }
    if (c === "." || c === "#") {
      const d = t[i + 1];
      if (d === "-") { f.syntax = true; i = tail(ident(i + 1)); }
      else if (d !== undefined && (isAlpha(d) || d === "_" || d === "\\" || d > "\u007f")) i = tail(ident(i + 1));
      else { f.malformed = true; i++; }
      continue;
    }
    if (c === "[") {
      const end = closeOf(t, i + 1, "]");
      if (end < 0) { f.malformed = true; break; }
      const body = t.slice(i + 1, end);
      const lead = trimGrammarStart(body)[0];
      if (lead === undefined || lead === "=" || lead === "~" || lead === "^" || lead === "$" || isAttrEmptyValue(body, raw)) f.malformed = true; // `[]`, `[=x]`, `[a=]`
      else if (!(isAttrBare(body) || isAttrQuoted(body) || (!raw && isAttrBlanked(body)))) f.syntax = true; // an operator, a flag, a bare value, a namespace, a nested `[`, whitespace, a character outside the value class
      i = end + 1;
      continue;
    }
    if (c === ":") {
      const pseudoElement = t[i + 1] === ":";
      const start = i + (pseudoElement ? 2 : 1);
      const end = tail(ident(start));
      if (end === start) { f.malformed = true; i = Math.max(end, i + 1); continue; }
      const name = asciiLower(t.slice(start, end));
      i = end;
      let arg = null;
      if (t[i] === "(") {
        const close = closeOf(t, i + 1, ")");
        if (close < 0) { f.malformed = true; break; }
        arg = t.slice(i + 1, close);
        i = close + 1;
      }
      if (pseudoElement) f.syntax = true;
      else if (name === "not" && arg !== null) {
        if (splitHead(arg).some(([a, b]) => isAllGrammarSpace(arg.slice(a, b)))) f.malformed = true; // `:not()`, `:not(,)`, `:not(.a,)`
        else if (!isNotArgument(arg, raw)) f.functional = true;
      } else if (arg !== null || !P.has(name)) f.functional = true;
      continue;
    }
    if (c === "%") {
      if (isAlpha(t[i + 1] ?? "") || t[i + 1] === "_" || t[i + 1] === "-") { f.placeholder = true; i = ident(i + 1); } else { f.syntax = true; i++; }
      continue;
    }
    if (c === "\\") { f.escape = true; i = tail(i); continue; }
    if (c === ")" || c === "]" || c === "(" || c === '"' || c === "'" || c === "{" || c === "}") { f.malformed = true; i++; continue; }
    if (c > "\u007f") { f.syntax = true; i = tail(ident(i)); continue; }
    f.syntax = true; // any other character is valid-looking text outside G
    if (c === "|") inCompound = false; // a namespace separator: a name follows
    i++;
  }
  if (comb && seenCompound) { // a trailing combinator: CSS rejects it; Sass omits it and Less drops it
    if (mode === "css") f.malformed = true; else unmodelled(false);
  }
  if (leadingComb && sawAmp) unmodelled(true); // `> &`: Sass emits invalid CSS, CSS and Less keep it but it is outside G
  const kind = f.malformed ? "malformed" : f.escape ? "escape" : f.placeholder ? "placeholder" : f.functional ? "functional" : f.syntax ? "syntax" : null;
  return { kind, unmodelled: f.unmodelled };
}

// ---------------------------------------------------------------------------------------------- composition

/** Split a head on commas outside parentheses, brackets and quotes. Parts are trimmed; empty ones are kept. */
export function splitHead(head) {
  const parts = [];
  let depth = 0;
  let start = 0;
  let quote = "";
  for (let i = 0; i < head.length; i++) {
    const c = head[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") depth = Math.max(0, depth - 1);
    else if (c === "," && depth === 0) {
      parts.push([start, i]);
      start = i + 1;
    }
  }
  parts.push([start, head.length]);
  return parts;
}

/**
 * Compose a rule head with its parents, lazily and within the limits.
 *
 *   head      the resolved head text
 *   parents   the parent branches (each already within the limits), or [""] at the stylesheet root
 *   reset     true when a plain child is no longer a descendant of the parents (`@at-root`)
 *   budget    { composedBytes } shared by every rule of the stylesheet, updated in source order
 *
 * Every count and length is computed with saturating arithmetic BEFORE any text is built, so a head such as
 * `& &` repeated to any depth is refused at the limit instead of doubling in memory. A refusal returns
 * [OVER_CAP]; a rule that cannot be composed is never partly composed.
 */
export function composeBounded(head, parents, reset, budget) {
  if (parents.some((p) => p.includes(OVER_CAP) || p.includes(TOO_DEEP))) return [OVER_CAP];
  if (byteLength(head) > LIMITS.headBytes) return [OVER_CAP];
  const ranges = splitHead(head)
    .map(([a, b]) => [a, b])
    .filter(([a, b]) => !isAllGrammarSpace(head.slice(a, b)));
  const parts = ranges.map(([a, b]) => trimPart(head.slice(a, b)));
  const total = satMul(parts.length, parents.length, LIMITS.branches);
  if (total > LIMITS.branches) return [OVER_CAP];

  // pass 1: lengths only
  let added = 0;
  const plan = [];
  for (const part of parts) {
    let ampersands = 0;
    for (let i = 0; i < part.length; i++) if (part[i] === "&") ampersands++;
    const partBytes = byteLength(part);
    for (const parent of parents) {
      const parentBytes = byteLength(parent);
      let length;
      let mode;
      if (ampersands > 0) {
        mode = "amp";
        const grown = satMul(ampersands, parent === "" ? 1 : parentBytes, LIMITS.headBytes);
        length = satAdd(partBytes - ampersands, grown, LIMITS.headBytes);
      } else if (parent === "" || reset) {
        mode = "plain";
        length = partBytes;
      } else {
        mode = "descend";
        length = satAdd(satAdd(parentBytes, 1, LIMITS.headBytes), partBytes, LIMITS.headBytes);
      }
      if (length > LIMITS.headBytes) return [OVER_CAP];
      if (parent !== "" && !reset) {
        added = satAdd(added, length, LIMITS.stylesheetComposedBytes);
        if (satAdd(budget.composedBytes, added, LIMITS.stylesheetComposedBytes) > LIMITS.stylesheetComposedBytes) {
          budget.composedBytes = LIMITS.stylesheetComposedBytes + 1; // this rule and every later composing rule is bound
          return [OVER_CAP];
        }
      }
      plan.push([part, parent, mode]);
    }
  }
  budget.composedBytes = satAdd(budget.composedBytes, added, LIMITS.stylesheetComposedBytes);

  // pass 2: every length is within the limits, so building the text is bounded
  return plan.map(([part, parent, mode]) => {
    if (mode === "amp") return part.replaceAll("&", parent === "" ? "&" : parent);
    if (mode === "plain") return part;
    return `${parent} ${part}`;
  });
}
