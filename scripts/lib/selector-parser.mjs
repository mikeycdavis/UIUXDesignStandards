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
// Nothing here recurses on the JavaScript stack and nothing allocates before its size is known: the scanner is
// one pass with an explicit frame stack, and composition computes every count and length with saturating
// arithmetic before it builds any text.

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

/** The pseudo-classes and pseudo-elements the detector decides; any other is valid but unsupported. */
export const DECIDED_PSEUDO_CLASSES = new Set([
  "focus", "focus-visible", "focus-within", "hover", "active", "visited", "link", "disabled", "enabled",
  "checked", "required", "optional", "invalid", "valid", "read-only", "read-write", "placeholder-shown",
  "first-child", "last-child", "only-child", "first-of-type", "last-of-type", "only-of-type", "empty", "target",
]);
export const DECIDED_PSEUDO_ELEMENTS = new Set(["before", "after", "first-line", "first-letter", "placeholder", "selection", "marker"]);
const LEGACY_PSEUDO_ELEMENTS = new Set(["before", "after", "first-line", "first-letter"]);

/** Functional pseudo-classes the grammar validates, by the shape of their argument. */
const SELECTOR_LIST_FUNCTIONS = new Set(["is", "where", "not", "host", "host-context"]);
const NTH_WITH_OF = new Set(["nth-child", "nth-last-child"]);
const NTH_PLAIN = new Set(["nth-of-type", "nth-last-of-type"]);
const KNOWN_FUNCTIONS = new Set([...SELECTOR_LIST_FUNCTIONS, ...NTH_WITH_OF, ...NTH_PLAIN, "has", "lang", "dir"]);

const isSpace = (c) => c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f";
const isDigit = (c) => c >= "0" && c <= "9";
const isIdentStart = (c) => (c >= "A" && c <= "Z") || (c >= "a" && c <= "z") || c === "_" || c === "-";
const isIdentChar = (c) => isIdentStart(c) || isDigit(c);
const isNonAscii = (c) => c > "\u007f";

// ---------------------------------------------------------------------------------------------- scanner

/**
 * Classify ONE selector (no top-level comma): a composed branch, or with `head` one part of a rule head.
 * Returns null when it is a decided form, else one of
 *   "bound" | "interpolation" | "escape" | "placeholder" | "malformed" | "functional" | "syntax".
 * Precedence is the order above: a size problem first (the text was not fully read), then constructs whose value
 * is unknown, then a structural error, then a valid-but-unsupported form.
 *
 * options.head      true for a part of an un-composed rule head: `&` is allowed at the start of a compound and a
 *                   leading combinator is allowed (a nested rule).
 * options.hasParent false for a head with no parent selector (the stylesheet root, or after @at-root): `&` and a leading
 *                   combinator are then invalid.
 * options.mode      the grammar of the file: "css" (native CSS), "sass" (Sass parent-selector grammar, the default) or "less"
 *                   (Less). It decides only the forms the three disagree on (see docs/integration-contract.md section 4.1).
 * options.raw       true for source text, where a quoted value is still a quoted value; false for text from the structure
 *                   view, where it is blanked to two or more spaces.
 * options.depthUsed blocks already open around this selector; functional-argument nesting adds to it.
 */
export function classifySelector(text, options = {}) {
  return analyzeSelector(text, options).kind;
}

/**
 * classifySelector plus `unknownName`: true when the selector names a pseudo-class, pseudo-element or function the
 * grammar does not list, or has an unknowable function argument. The browser discards a list holding an unknown name, so one such member leaves its whole
 * list undecided (the caller's job), without that member being malformed.
 */
export function analyzeSelector(text, options = {}) {
  const found = analyzeForgiven(text, options);
  // Dart Sass refuses `:is(,)`, `:where()`, `:where(.a,)` and `:is(.a, 123)` although they are valid CSS: a .scss/.sass file holding one does not compile
  if (options.mode !== "sass" || !FORGIVING_OPEN.test(text) || !forgivingRejected(text, options)) return found;
  return { ...found, compilerRejected: true };
}

function analyzeForgiven(text, options) {
  const first = analyzeCore(text, options);
  if (first.kind !== "malformed" || !FORGIVING_OPEN.test(text)) return first;
  // :is() and :where() drop a member that does not parse (the argument is a forgiving selector list): repair the text without those members
  // and read it again. Only a defect OUTSIDE every forgiving list stays malformed.
  const repaired = repairForgiving(text, options);
  return repaired === text ? first : analyzeCore(repaired, options);
}

/** Does any :is() or :where() argument hold a member Sass cannot read as a selector (empty, or not starting like one: `123`), recursively? */
function forgivingRejected(text, options) {
  let i = 0;
  for (;;) {
    const open = text.slice(i).search(FORGIVING_OPEN);
    if (open < 0) return false;
    const argStart = i + open + text.slice(i + open).indexOf("(") + 1;
    const argEnd = matchingParen(text, argStart);
    if (argEnd < 0) return false;
    const inner = text.slice(argStart, argEnd);
    for (const [a, b] of splitHead(inner)) {
      const member = inner.slice(a, b);
      if (!/^\s*[A-Za-z_\-.#:*&%\[\\>+~|\u0080-\uffff]/.test(member) || forgivingRejected(member, options)) return true;
    }
    if (inner.trim() === "") return true;
    i = argEnd + 1;
  }
}

const FORGIVING_OPEN = /:(is|where)\(/i;

/** The text with every member that does not parse removed from each :is() and :where() argument (outermost lists, recursively). */
function repairForgiving(text, options) {
  let out = "";
  let i = 0;
  for (;;) {
    const open = text.slice(i).search(FORGIVING_OPEN);
    if (open < 0) return out + text.slice(i);
    const argStart = i + open + text.slice(i + open).indexOf("(") + 1;
    const argEnd = matchingParen(text, argStart);
    if (argEnd < 0) return out + text.slice(i); // unbalanced: leave it to the reader to refuse
    const inner = text.slice(argStart, argEnd);
    const kept = splitHead(inner)
      .map(([a, b]) => repairForgiving(inner.slice(a, b), options))
      .filter((member) => member.trim() === "" || analyzeCore(member, options).kind !== "malformed");
    out += text.slice(i, argStart) + kept.join(",") + ")";
    i = argEnd + 1;
  }
}

/** The index of the parenthesis that closes the one opened just before `from`, or -1. Quotes, escapes and attribute blocks are skipped. */
function matchingParen(text, from) {
  let depth = 1;
  let quote = "";
  for (let k = from; k < text.length; k++) {
    const c = text[k];
    if (c === "\\") k++;
    else if (quote) { if (c === quote) quote = ""; }
    else if (c === '"' || c === "'") quote = c;
    else if (c === "[") {
      // an attribute block swallows parentheses: `[x=)` does not close anything
      let q = "";
      for (k++; k < text.length && (q || text[k] !== "]"); k++) {
        if (text[k] === "\\") k++;
        else if (q) { if (text[k] === q) q = ""; }
        else if (text[k] === '"' || text[k] === "'") q = text[k];
      }
      if (k >= text.length) return -1;
    } else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return k;
  }
  return -1;
}

function analyzeCore(text, options = {}) {
  const head = options.head === true;
  const hasParent = options.hasParent !== false; // a head with no parent selector: `&` and a leading combinator are invalid
  const depthUsed = options.depthUsed ?? 0;
  const mode = options.mode ?? "sass";
  // parentRef: a valid form the detector does not model (a top-level `&` in CSS or Less). `soft` means that is the ONLY reason the
  // selector is unlisted, so it does not make the browser discard the rest of its list.
  const state = { functional: false, syntax: false, misplaced: false, unknownName: false, escape: false, placeholder: false, soft: false, splice: false };
  // hard: it holds syntax a browser rejects or the detector does not list (a namespace, a misplaced pseudo-element, a non-ASCII name), whatever
  // kind wins the precedence; it makes the browser discard the whole list.
  // soft: that is the only reason the selector is unlisted. unmodelled: it holds a parent reference or trailing combinator whose text cannot be spliced into what is nested under it.
  const result = (kind) => ({ kind, unknownName: state.unknownName, soft: kind === "syntax" && state.soft && !state.syntax && !state.misplaced, unmodelled: state.splice, hard: state.syntax || state.misplaced });
  if (text.includes(OVER_CAP) || text.includes(TOO_DEEP) || byteLength(text) > LIMITS.headBytes) return result("bound");
  if (text.includes(UNKNOWN)) {
    state.unknownName = unknownInsideParens(text); // an unknowable function argument may be invalid
    return result("interpolation");
  }
  if (text.trim() === "") return result("malformed");

  const n = text.length;
  // Each frame is one list being read: the top level, or the argument of a functional pseudo-class.
  const frames = [newFrame(null, head && hasParent, "list")];
  // A member a browser rejects discards its whole list, except inside :is() or :where(), which drop only that member (Chromium keeps
  // `:is(::before)` and `:where(:foo)`): there it is valid and unmatched, so it does not undecide the siblings.
  const invalidates = () => {
    if (!frames.some(forgiving)) state.unknownName = true;
  };
  // the argument of :host() and :host-context() is one compound selector: a combinator anywhere inside it (even inside :not()) is invalid
  const complexInHost = () => {
    if (frames.some((f) => f.fn === "host" || f.fn === "host-context")) invalidates();
  };
  let i = 0;
  let space = false; // whitespace seen since the last token

  while (i < n) {
    const c = text[i];
    const frame = frames[frames.length - 1];

    // an unmodelled function: its argument is skipped, balanced, with quotes read as data
    if (frame.kind === "opaque") {
      if (c === "(") {
        if (!push(frames, newFrame(null, false, "opaque"), depthUsed)) return result("bound");
      } else if (c === ")") {
        frames.pop();
        state.functional = true;
        frames[frames.length - 1].compound = true;
      } else if (c === '"' || c === "'") {
        const end = skipString(text, i);
        if (end < 0) return result("malformed");
        i = end;
        continue;
      }
      i++;
      continue;
    }

    if (isSpace(c)) {
      if (frame.kind === "lang") frame.spaces = (frame.spaces ?? 0) + 1; // a quoted string is blanked to spaces in the structure view
      space = true;
      i++;
      continue;
    }
    if (c === ">" || c === "+" || c === "~") {
      complexInHost();
      if (frame.pending) {
        // two combinators in a row: CSS and Less reject it; Dart Sass omits the member from its output (pinned 1.77.8), keeps its siblings
        if (mode !== "sass" || frames.length !== 1) return result("malformed");
        state.soft = state.splice = true;
      }
      if (frame.memberStart && !frame.leadingCombinatorAllowed) return result("malformed"); // a leading combinator
      if (frame.memberStart) frame.leading = true; // a leading combinator may not be combined with `&`
      if (frame.kind === "lang" || frame.kind === "dir") return result("malformed");
      frame.pending = true;
      frame.compound = false;
      frame.memberStart = false;
      space = false;
      i++;
      continue;
    }
    if (c === ",") {
      if (frame.pending) return result("malformed"); // a trailing combinator
      if (frame.memberStart && !forgiving(frame)) return result("malformed"); // an empty member
      if (frames.length === 1 || frame.kind === "dir") return result("malformed"); // a head part or branch is one member
      frame.memberStart = true;
      frame.compound = false;
      frame.sawWord = false;
      frame.leading = false;
      frame.simple = [];
      frame.members++;
      frame.spaces = 0;
      space = false;
      i++;
      continue;
    }
    if (c === ")") {
      if (frames.length === 1) return result("malformed"); // an unbalanced close
      if (frame.pending) return result("malformed"); // `:not(.a >)`
      const blankedLang = frame.kind === "lang" && options.raw !== true && (frame.spaces ?? 0) >= 2;
      if (blankedLang) invalidates(); // a blanked quoted range: undecided, as for the raw string
      if (frame.memberStart && !forgiving(frame) && !blankedLang) return result("malformed"); // `:not()`, `:not(,)`, `:lang(en,)`; `:is(,)` is forgiving
      if (frame.kind === "dir" && !frame.sawWord) return result("malformed");
      const decided = frame.kind === "list" && frame.fn === "not" && frame.members === 1 && frame.simple.length === 1 && frame.simple[0] === ":focus-visible";
      if (!decided) state.functional = true;
      frames.pop();
      const outer = frames[frames.length - 1];
      outer.compound = true;
      space = false;
      i++;
      continue;
    }

    // a simple selector starts here: whitespace between two compounds is a descendant combinator
    if (frame.compound && space && !frame.pending) {
      frame.compound = false;
      complexInHost(); // a descendant combinator
    }
    space = false;
    const startsCompound = !frame.compound;
    frame.pending = false;
    frame.memberStart = false;
    if (frames.length === 1 && startsCompound) {
      if (frame.elementInCompound) frame.elementBefore = true;
      frame.elementInCompound = false;
      if (frame.elementBefore) state.misplaced = true; // a pseudo-element is on the left of a combinator
    }

    if (frame.kind === "lang") {
      // one language range per member: a quoted string (`"*-Latn"`), or an identifier (non-ASCII and escapes are valid); an unquoted `*` is not
      // an identifier, so a browser discards the list
      if (frame.sawWord) return result("malformed");
      if (c === '"' || c === "'") {
        const end = skipString(text, i);
        if (end < 0) return result("malformed");
        invalidates(); // engines disagree on a quoted range (Chromium discards the list): valid grammar, list undecided
        i = end;
      } else if (c === "*") {
        invalidates();
        i++;
        while (i < n && (isIdentChar(text[i]) || isNonAscii(text[i]))) i++;
      } else {
        if (!(isIdentStart(c) || isNonAscii(c) || c === "\\")) return result("malformed");
        const end = readIdent(text, i);
        if (end.bad || badIdentifier(text, i, end.index)) return result("malformed");
        if (end.escape) state.escape = true;
        i = end.index;
      }
      frame.sawWord = true;
      frame.compound = true;
      continue;
    }
    if (frame.kind === "dir") {
      const start = i;
      while (i < n && isIdentChar(text[i])) i++;
      const word = text.slice(start, i).toLowerCase();
      if (frame.sawWord || !isIdentStart(word[0] ?? "")) return result("malformed"); // any one identifier is valid; only ltr and rtl mean something
      frame.sawWord = true;
      frame.compound = true;
      continue;
    }

    const topLevel = frames.length === 1;
    const afterElement = topLevel && frame.elementInCompound;

    if (c === "*") {
      if (frame.compound) return result("malformed"); // `.a*` is not a compound
      if (afterElement) state.misplaced = true;
      frame.compound = true;
      frame.simple.push("*");
      i++;
      continue;
    }
    if (isIdentStart(c) || isNonAscii(c) || c === "\\") {
      if (frame.compound) return result("malformed"); // a type selector only starts a compound
      if (afterElement) state.misplaced = true;
      const end = readIdent(text, i);
      if (end.bad || badIdentifier(text, i, end.index)) return result("malformed");
      if (end.nonAscii) state.soft = true; // a valid non-ASCII name: not decided, and a browser keeps the rest of the list
      if (end.escape) state.escape = true;
      frame.compound = true;
      frame.simple.push(text.slice(i, end.index).toLowerCase());
      i = end.index;
      continue;
    }
    if (c === "#" || c === ".") {
      const start = i + 1;
      if (!(isIdentStart(text[start] ?? "") || isNonAscii(text[start] ?? "") || text[start] === "\\")) return result("malformed"); // `.` and `:focus..x`
      if (text[start] === "-" && !(isIdentStart(text[start + 1] ?? "") || isNonAscii(text[start + 1] ?? ""))) return result("malformed");
      if (afterElement) state.misplaced = true;
      const end = readIdent(text, start);
      if (end.bad) return result("malformed");
      if (end.nonAscii) state.soft = true; // a valid non-ASCII name: not decided, and a browser keeps the rest of the list
      if (end.escape) state.escape = true;
      frame.compound = true;
      frame.simple.push(c + text.slice(start, end.index).toLowerCase());
      i = end.index;
      continue;
    }
    if (c === "&") {
      if (afterElement) state.misplaced = true; // a nesting selector after a pseudo-element
      // the parent selector: only in a head, and only at the start of a compound; `&-suffix` joins an identifier
      if (!head || !hasParent || frame.compound || frame.leading) {
        // no parent to name, not at the start of a compound, or after a leading combinator: an error in Sass, but valid CSS
        // (`:scope`, a nesting selector inside a compound, `> &`) and valid Less, which the detector does not model
        if (mode === "sass") return result("malformed");
        state.soft = state.splice = true;
        // `> &` is valid in CSS nesting (Chromium, Firefox and WebKit keep it) and valid Less, but pinned Less 4.2.0 emits it FLAT, as a selector that
        // starts with a combinator (`> .a`), which a browser discards whole: so in Less it is valid-but-unsupported and the list is undecided
        if (frame.leading && mode === "less") state.syntax = true;
      }
      frame.compound = true;
      frame.simple.push("&");
      i++;
      if (i < n && (isIdentChar(text[i]) || isNonAscii(text[i]) || text[i] === "\\")) {
        if (mode === "css") return result("malformed"); // Chromium drops `&-x` and `&b`: a nesting selector is not joined to an identifier
        const suffix = readIdent(text, i);
        if (suffix.bad) return result("malformed");
        if (suffix.escape) state.escape = true;
        i = suffix.index;
      }
      continue;
    }
    if (c === "[") {
      const end = readAttribute(text, i, options.raw !== true);
      if (end < 0) return result("malformed");
      // a namespace prefix in an attribute selector (`[ns|a]`): an undeclared prefix is rejected by a browser, so the whole list is undecided
      if (/^\[\s*(?:\*|[^\s\]|=~^$*]*)\|(?!=)/.test(text.slice(i, end))) state.syntax = true;
      if (afterElement) state.misplaced = true;
      frame.compound = true;
      frame.simple.push("[]");
      i = end;
      continue;
    }
    if (c === ":") {
      const element = text[i + 1] === ":";
      const nameStart = i + (element ? 2 : 1);
      if (!(isIdentStart(text[nameStart] ?? "") || isNonAscii(text[nameStart] ?? "") || text[nameStart] === "\\")) return result("malformed"); // a non-ASCII name is a valid, unlisted name
      const nameEnd = readIdent(text, nameStart);
      if (nameEnd.bad) return result("malformed");
      if (nameEnd.escape) {
        // an escaped name is never decoded, so it may name nothing a browser knows (`:foo\:b`, `:focus-visible\31 x`): valid, not decided, and the
        // browser may discard the list
        state.escape = true;
        invalidates();
      }
      const name = text.slice(nameStart, nameEnd.index).toLowerCase();
      if (nameEnd.nonAscii) state.syntax = true;
      i = nameEnd.index;
      frame.compound = true;
      const isElement = element || (LEGACY_PSEUDO_ELEMENTS.has(name) && text[i] !== "(");
      if (!topLevel && isElement) invalidates(); // a pseudo-element inside a function argument invalidates the whole list (not in :is/:where)
      if (topLevel) {
        if (isElement) {
          if (frame.elementInCompound) state.misplaced = true; // two pseudo-elements in one compound
          frame.elementInCompound = true;
        } else if (afterElement) {
          state.misplaced = true; // Chromium drops `::before:hover`, `::before:focus` and `::before:first-child` whole
        }
      }
      if (text[i] === "(") {
        frame.simple.push(":" + name + "()");
        if (element) {
          // a functional pseudo-element (::part(x)): valid, not decided; its argument is skipped
          invalidates(); // not modelled, so conservative: Chromium keeps `::part(x):hover`
          if (!push(frames, newFrame(name, false, "opaque"), depthUsed)) return result("bound");
          i++;
          continue;
        }
        const next = openFunction(frames, name, text, i + 1, depthUsed, state);
        if (next === "bound") return result("bound");
        if (next === "malformed") return result("malformed");
        i = next;
        continue;
      }
      if (element) {
        if (!nameEnd.escape && !DECIDED_PSEUDO_ELEMENTS.has(name)) { state.functional = true; invalidates(); }
        frame.simple.push("::" + name);
      } else {
        if (!nameEnd.escape && !DECIDED_PSEUDO_CLASSES.has(name) && !LEGACY_PSEUDO_ELEMENTS.has(name)) { state.functional = true; invalidates(); }
        frame.simple.push(":" + name);
      }
      continue;
    }
    if (c === "|") {
      // a namespace prefix is valid CSS the detector does not model; inside :is() or :where() it only drops that member
      if (frames.some(forgiving)) state.functional = true;
      else state.syntax = true;
      frame.compound = false; // the local name follows
      i++;
      continue;
    }
    if (c === "%" && isIdentStart(text[i + 1] ?? "") && !isDigit(text[i - 1] ?? "") && text[i - 1] !== ".") {
      // a Sass placeholder (`50%` is a keyframe selector, not one): valid, never decided
      const end = readIdent(text, i + 1);
      if (end.bad) return result("malformed");
      state.placeholder = true;
      if (mode === "css") invalidates(); // native CSS has no placeholder: a browser discards the list, whichever kind wins the precedence
      frame.compound = true;
      i = end.index;
      continue;
    }
    return result("malformed"); // any other character cannot start a selector part
  }

  if (frames.length !== 1) return result("malformed"); // an unclosed parenthesis
  const top = frames[0];
  if (top.memberStart) return result("malformed"); // nothing at all
  if (top.pending) {
    // a trailing combinator: invalid CSS; Less drops it (`.a >` compiles to `.a`) and Dart Sass omits the member or joins it to what is nested
    // under it (pinned compilers: probe-r6-output.json), so what is emitted is not modelled
    if (mode === "css") return result("malformed");
    state.soft = state.splice = true;
  }

  if (state.escape) return result("escape");
  if (state.placeholder) return result("placeholder");
  if (state.functional) return result("functional");
  if (state.misplaced || state.syntax || state.soft) return result("syntax");
  return result(null);
}

function unknownInsideParens(text) {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "(") depth++;
    else if (c === ")") depth = Math.max(0, depth - 1);
    else if (c === UNKNOWN && depth > 0) return true;
  }
  return false;
}

/** An argument list that drops an invalid or empty member instead of discarding the whole selector (`:is`, `:where`). */
const forgiving = (frame) => frame.kind === "list" && (frame.fn === "is" || frame.fn === "where");

function newFrame(fn, leadingCombinatorAllowed, kind) {
  return {
    fn,
    kind,
    leadingCombinatorAllowed,
    memberStart: true,
    pending: false,
    compound: false,
    members: 1,
    simple: [],
    sawWord: false,
    leading: false,
    elementInCompound: false,
    elementBefore: false,
  };
}

/** Push a frame, enforcing the one depth budget (blocks and functional nesting together). */
function push(frames, frame, depthUsed) {
  if (frames.length + depthUsed > LIMITS.depth) return false;
  frames.push(frame);
  return true;
}

/**
 * Open the argument of a functional pseudo-class at text[at] (just after the `(`). Reads fixed-grammar arguments
 * (An+B, `of`) here and pushes a frame for list-like arguments. Returns the index to resume at, or
 * "bound" | "malformed".
 */
function openFunction(frames, name, text, at, depthUsed, state) {
  const n = text.length;
  let i = at;
  const skip = () => {
    while (i < n && isSpace(text[i])) i++;
  };
  if (NTH_WITH_OF.has(name) || NTH_PLAIN.has(name)) {
    skip();
    const end = readAnPlusB(text, i);
    if (end < 0) return "malformed";
    i = end;
    skip();
    if (text[i] === ")") {
      state.functional = true; // valid, not decided
      return i + 1;
    }
    if (NTH_PLAIN.has(name)) return "malformed";
    if (text.slice(i, i + 2).toLowerCase() !== "of" || !isSpace(text[i + 2] ?? "")) return "malformed";
    if (!push(frames, newFrame(name, false, "list"), depthUsed)) return "bound";
    return i + 2;
  }
  if (!KNOWN_FUNCTIONS.has(name) && !frames.some(forgiving)) state.unknownName = true;
  if (name === "has" && frames.some((f) => f.fn === "has") && !frames.some(forgiving)) state.unknownName = true; // :has() inside :has() is invalid
  const kind = name === "dir" ? "dir" : name === "lang" ? "lang" : name === "has" ? "relative" : SELECTOR_LIST_FUNCTIONS.has(name) ? "list" : "opaque";
  const frame = newFrame(name, name === "has", kind === "relative" ? "list" : kind);
  if (!push(frames, frame, depthUsed)) return "bound";
  return i;
}

const isAlpha = (c) => (c >= "A" && c <= "Z") || (c >= "a" && c <= "z");
// a lone `-` and `-` followed by a digit are not identifiers
const badIdentifier = (text, from, to) => (to - from === 1 && text[from] === "-") || (text[from] === "-" && isDigit(text[from + 1] ?? ""));

/** The index after an identifier at `from`, and whether it held a non-ASCII character. */
function readIdent(text, from) {
  let i = from;
  let nonAscii = false;
  let escape = false;
  let bad = false;
  while (i < text.length && (isIdentChar(text[i]) || isNonAscii(text[i]) || text[i] === "\\")) {
    if (text[i] === "\\") {
      // an escape is skipped as one token and never decoded: a backslash, then up to six hex digits and one
      // trailing space, or any one other character; a backslash at the end of the text or before a newline is invalid
      escape = true;
      i++;
      const first = text[i] ?? "";
      if (first === "" || first === "\n" || first === "\r" || first === "\f") {
        bad = true;
        break;
      }
      if (/[0-9a-fA-F]/.test(first)) {
        let digits = 0;
        while (digits < 6 && /[0-9a-fA-F]/.test(text[i] ?? "")) {
          i++;
          digits++;
        }
        if (text[i] === " " || text[i] === "\t") i++;
      } else i++;
      continue;
    }
    if (isNonAscii(text[i])) nonAscii = true;
    i++;
  }
  return { index: i, nonAscii, escape, bad };
}

/** The index after an `[attribute]` selector starting at text[from] === "[", or -1 when it is incomplete. */
function readAttribute(text, from, allowBlanked) {
  const n = text.length;
  let i = from + 1;
  const skip = () => {
    while (i < n && isSpace(text[i])) i++;
  };
  skip();
  // an optional namespace prefix (`[*|a]`, `[|a]`, `[ns|a]`): valid syntax; the caller marks it as one it does not decide
  if (text[i] === "*" && text[i + 1] === "|" && text[i + 2] !== "=") i += 2;
  else if (text[i] === "|" && text[i + 1] !== "=") i += 1;
  else if (isIdentStart(text[i] ?? "")) {
    const prefix = readIdent(text, i);
    if (text[prefix.index] === "|" && text[prefix.index + 1] !== "=") i = prefix.index + 1;
  }
  if (!isIdentStart(text[i] ?? "")) return -1;
  i = readIdent(text, i).index;
  skip();
  if (text[i] === "]") return i + 1;
  // an operator
  if ("~|^$*".includes(text[i] ?? "\0")) i++;
  if (text[i] !== "=") return -1;
  i++;
  const before = i;
  skip();
  const blank = allowBlanked && i - before >= 2; // the structure view blanks a quoted value to two or more spaces
  if (text[i] === '"' || text[i] === "'") {
    const end = skipString(text, i);
    if (end < 0) return -1;
    i = end;
  } else if (isIdentStart(text[i] ?? "")) {
    i = readIdent(text, i).index;
  } else if (!(blank && (text[i] === "]" || (i < n && "iIsS".includes(text[i]))))) {
    return -1; // `[foo=]`
  }
  skip();
  if (i < n && "iIsS".includes(text[i])) {
    i++;
    skip();
  }
  return text[i] === "]" ? i + 1 : -1;
}

/** The index after a quoted string starting at text[from], or -1 when it is unterminated. */
function skipString(text, from) {
  const quote = text[from];
  for (let i = from + 1; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === quote) return i + 1;
  }
  return -1;
}

/** The index after an `An+B` expression at text[from], or -1. */
function readAnPlusB(text, from) {
  const n = text.length;
  const lower = (k, len) => text.slice(k, k + len).toLowerCase();
  if (lower(from, 4) === "even" && !isIdentChar(text[from + 4] ?? "")) return from + 4;
  if (lower(from, 3) === "odd" && !isIdentChar(text[from + 3] ?? "")) return from + 3;
  let i = from;
  if (text[i] === "+" || text[i] === "-") i++;
  const digitsStart = i;
  while (i < n && isDigit(text[i])) i++;
  const hasDigits = i > digitsStart;
  if (text[i] === "n" || text[i] === "N") {
    i++;
    // optional `+ B` / `- B`
    let j = i;
    while (j < n && isSpace(text[j])) j++;
    if (text[j] === "+" || text[j] === "-") {
      j++;
      while (j < n && isSpace(text[j])) j++;
      const bStart = j;
      while (j < n && isDigit(text[j])) j++;
      if (j > bStart) return j;
      return -1;
    }
    return i;
  }
  return hasDigits ? i : -1;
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
  const parts = ranges.map(([a, b]) => head.slice(a, b).trim());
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
