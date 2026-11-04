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
const IDENT = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const ATTR_QUOTED = /^\s*[A-Za-z_][A-Za-z0-9_-]*\s*=\s*(?:"[^"\\\]\n]*"|'[^'\\\]\n]*')\s*$/;
const ATTR_BLANKED = /^\s*[A-Za-z_][A-Za-z0-9_-]*\s*=\s{2,}$/; // the structure view blanks a quoted value (quotes included) to 2+ spaces
const ATTR_BARE = /^\s*[A-Za-z_][A-Za-z0-9_-]*\s*$/;
const ATTR_EMPTY_RAW = /^\s*[A-Za-z_][A-Za-z0-9_-]*\s*[~|^$*]?=\s*$/; // `[a=]` in source text
const ATTR_EMPTY_VIEW = /^\s*[A-Za-z_][A-Za-z0-9_-]*\s*[~|^$*]?=\s?$/; // `[a=]` in the structure view, where a quoted value is 2+ spaces
const FORGIVING_OPEN = /:(is|where)\(/i;

const isSpace = (c) => c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f";
const isAlpha = (c) => (c >= "A" && c <= "Z") || (c >= "a" && c <= "z");
const isDigit = (c) => c >= "0" && c <= "9";
const isHex = (c) => c !== undefined && (isDigit(c) || (c >= "a" && c <= "f") || (c >= "A" && c <= "F"));
const isIdentChar = (c) => isAlpha(c) || isDigit(c) || c === "_" || c === "-";

/** Trim a selector part, but keep the space an escape owns at the end (`.a\\ ` is a valid class name). */
export function trimPart(text) {
  const t = text.trimStart();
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
  const a = arg.trim();
  if (IDENT.test(a) || a === "*") return true;
  if (/^[.#][A-Za-z_][A-Za-z0-9_-]*$/.test(a)) return true;
  if (/^:[A-Za-z-]+$/.test(a)) return P.has(a.slice(1).toLowerCase());
  const m = /^\[(.*)\]$/s.exec(a);
  return m !== null && !m[1].includes("[") && !m[1].includes("]") && (ATTR_BARE.test(m[1]) || ATTR_QUOTED.test(m[1]) || (!raw && ATTR_BLANKED.test(m[1])));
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
      if (!/^\s*[A-Za-z_\-.#:*&%\[\\>+~|\u0080-￿]/.test(member) || forgivingRejected(member)) return true;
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
      if (body.trim() === "" || /^\s*[=~^$]/.test(body) || (raw ? ATTR_EMPTY_RAW : ATTR_EMPTY_VIEW).test(body)) f.malformed = true; // `[]`, `[=x]`, `[a=]`
      else if (!(ATTR_BARE.test(body) || ATTR_QUOTED.test(body) || (!raw && ATTR_BLANKED.test(body)))) f.syntax = true; // an operator, a flag, a bare value, a namespace, a nested `[`
      i = end + 1;
      continue;
    }
    if (c === ":") {
      const pseudoElement = t[i + 1] === ":";
      const start = i + (pseudoElement ? 2 : 1);
      const end = tail(ident(start));
      if (end === start) { f.malformed = true; i = Math.max(end, i + 1); continue; }
      const name = t.slice(start, end).toLowerCase();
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
        if (splitHead(arg).some(([a, b]) => arg.slice(a, b).trim() === "")) f.malformed = true; // `:not()`, `:not(,)`, `:not(.a,)`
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
    .filter(([a, b]) => head.slice(a, b).trim().length > 0);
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
