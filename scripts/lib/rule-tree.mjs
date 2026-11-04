// The block tree of a stylesheet (ST-09): which block owns which text, what each style rule's composed selectors
// are, and which blocks are nested-property blocks. Selector syntax and composition live in selector-parser.mjs.
// Parsing is one iterative pass; nothing here recurses, and depth and composed size are bounded.

import { LIMITS, UNKNOWN, OVER_CAP, TOO_DEEP, composeBounded, splitHead, classifySelector, analyzeSelector, trimGrammar, isAllGrammarSpace, asciiLower, interpretsAtRoot } from "./selector-parser.mjs";

/**
 * ONE small block tree for the static style detectors. Each node carries:
 *
 *   selector    its own selector text (an at-rule's prelude for an at-rule)
 *   atRule      the at-rule name, or null for a style rule. A prelude is not a selector.
 *   composed    the FULL selectors of a style rule, from its ancestors: `&` resolved, a descendant
 *               combinator otherwise, comma lists as a cross product. An at-rule contributes nothing;
 *               its children compose against the nearest style-rule ancestor.
 *   body        the text the block OWNS - child blocks blanked - so a declaration, and an unknown
 *               span within it, belongs to exactly one block.
 */
export function parseBlocks(text, rawText = text, mode = "sass") {
  const budget = { composedBytes: 0 }; // the stylesheet's composed-selector total, spent in source order
  const frames = [];
  const stack = [];
  let boundary = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{") {
      const frame = { selStart: boundary + 1, open: i, close: text.length, children: [], parent: stack[stack.length - 1] ?? null };
      stack.push(frame);
      frames.push(frame);
      boundary = i;
    } else if (ch === "}") {
      const frame = stack.pop();
      if (frame) {
        frame.close = i;
        if (frame.parent) frame.parent.children.push([frame.selStart, i + 1]);
      }
      boundary = i;
    } else if (ch === ";") {
      boundary = i;
    }
  }
  // A block still open at end of input (an unterminated interpolation swallowed its brace) keeps
  // close = end of input, and is still a block. It is also a child of its parent, so the parent's own
  // text does not include it (parsing stays linear however many blocks are left open).
  while (stack.length > 0) {
    const frame = stack.pop();
    frame.close = text.length;
    if (frame.parent) frame.parent.children.push([frame.selStart, text.length]);
  }

  const nodes = new Map();
  const out = [];
  for (const frame of frames) {
    // frames are in source order, so a parent is always built before its children
    const selector = text.slice(frame.selStart, frame.open);
    const trimmed = trimGrammar(selector);
    // At-rule names are ASCII case-insensitive: @MEDIA is @media.
    let atRule = trimmed.startsWith("@") ? asciiLower(/^@([A-Za-z-]+)/.exec(trimmed)?.[1] ?? "") : null;
    // A name that is only partly interpolated (`@-#{$v}-keyframes`, `@med#{$x}`) is not knowable
    // either: it is treated as the unknown name, never as the readable prefix.
    if (atRule !== null && trimmed.slice(1).replace(/^[A-Za-z-]*/, "").startsWith(UNKNOWN)) atRule = "";
    // the text the block OWNS: its own segments between child blocks, joined by one space
    const ownParts = [];
    let pos = frame.open + 1;
    for (const [from, to] of frame.children) {
      const start = Math.max(from, pos);
      if (start > pos) ownParts.push(text.slice(pos, start));
      pos = Math.max(pos, Math.min(to, frame.close));
    }
    if (pos < frame.close) ownParts.push(text.slice(pos, frame.close));
    const parent = frame.parent ? nodes.get(frame.parent) : null;
    const depth = (parent ? parent.depth : 0) + 1;
    // a rule nested deeper than the limit is refused before anything is composed
    const compose = (head, parents, reset) => (depth > LIMITS.depth ? [OVER_CAP] : composeBounded(head, parents, reset, budget));
    // The inherited CONTEXT is what a child composes against: `parents` are the selectors a
    // `&` names, and `reset` says whether a plain child is still a descendant of them. It is
    // carried through every non-rule block, so a reset set by @at-root reaches the first style rule
    // however many group at-rules sit between.
    const ctx = parent ? parent.ctx : { parents: [""], reset: false, reasons: [null] };
    // whether a head has a parent selector (`&` and a leading combinator need one): not at the stylesheet root
    const hasParent = ctx.parents.some((p) => p !== "");
    // why each composed branch is off the closed list because of how its HEAD is written (an interpolation, a
    // comment inside it), carried per branch through nesting: reasons[k] belongs to composed[k]
    let reasons;
    // Selector semantics of an at-rule:
    //   group at-rules       inherit the context, and own declarations bubble to the enclosing rule
    //   @at-root             follows Sass's query semantics (see atRootResets): a query that drops
    //                        rules sets reset for what is inside; one that keeps rules leaves the
    //                        context untouched and its own declarations belong to the enclosing rule.
    //                        `@at-root .sel { }` is itself a style rule with that selector.
    //   control / mixin / include-with-content: the selectors inside depend on code not modelled
    //                        here, so everything inside is opaque and never examined as a finding.
    //   anything else (@keyframes, @font-face, ...) has no selector semantics: the context passes
    //                        through and none of it is focus-relevant.
    // A colon followed by whitespace (or the end) after a property name makes a prelude a declaration;
    // `a:hover` and `:focus` are selectors.
    // A custom property is a declaration whatever follows its colon (`--x:foo {`, `--x:fn({`); an
    // ordinary property needs whitespace or the end, because `a:hover` is a selector.
    const declaration =
      atRule === null ? /^(?:(--[\w-]*)[ \t\n\r\f]*:|([\w\u{E000}-]+)[ \t\n\r\f]*:(?:[ \t\n\r\f]|$))/u.exec(trimmed) : null;
    const declarationName = declaration ? (declaration[1] ?? declaration[2]) : null;
    let opaque = (parent?.opaque ?? false) || (atRule !== null && OPAQUE_AT_RULES.has(atRule));
    let composed;
    let childCtx;
    let rootEmitted = false;
    // `@at-root` has Sass semantics in `.scss`/`.sass` ONLY (interpretsAtRoot, by file type). In every other file type it is
    // an ordinary at-rule outside the conditional group list, so it falls through to the generic branch below: opaque.
    if (atRule === "at-root" && interpretsAtRoot(mode)) {
      const prelude = trimGrammar(trimmed.replace(/^@at-root/i, ""));
      if (prelude === "" || prelude.startsWith("(")) {
        const resets = prelude === "" ? true : atRootResets(prelude);
        if (resets === null) opaque = true; // a query that cannot be read is not guessed at
        const drops = resets !== false;
        composed = drops ? [""] : ctx.reset ? [""] : ctx.parents;
        reasons = drops || ctx.reset ? [null] : ctx.reasons;
        childCtx = { parents: ctx.parents, reset: ctx.reset || drops, reasons: ctx.reasons };
      } else {
        // the head with `@at-root` blanked keeps the offsets of the raw text, so each part lines up with its source
        const head = selector.replace(/@at-root/i, "        ");
        composed = compose(head, ctx.parents, true);
        reasons = composedDefects(composed, branchReasons(composed, head, rawText.slice(frame.selStart, frame.open).replace(/@at-root/i, "        "), ctx.parents.length, [null], depth, hasParent, mode), depth, mode);
        childCtx = { parents: composed, reset: false, reasons };
      }
    } else if (atRule !== null && ROOT_EMITTED_AT_RULES.has(atRule.replace(/^-[a-z]+-/, ""))) {
      // dart-sass: inside a style rule an at-rule is bubbled to the root and its contents are
      // wrapped in the enclosing rule - except in @keyframes and @font-face, whose contents are not.
      rootEmitted = true;
      composed = [""];
      reasons = [null];
      childCtx = { parents: [""], reset: true, reasons: [null] };
    } else if (atRule !== null) {
      // The conditional group at-rules keep the enclosing rule around their declarations. Any other at-rule
      // (@page and the descriptor at-rules, an unknown one) is not decided: its contents are not selector
      // context the list reads. A name that is itself interpolated is not knowable either.
      if (atRule === "" || !GROUP_AT_RULES.has(atRule.replace(/^-[a-z]+-/, ""))) opaque = true;
      composed = ctx.reset ? [""] : ctx.parents;
      reasons = ctx.reset ? [null] : ctx.reasons;
      childCtx = ctx;
    } else if (declaration) {
      // `name: {` or `name: value {`: a block that belongs to a DECLARATION, not a rule. `--x: { }`
      // is a custom property's value (data); `outline: { style: none }` is Sass property nesting.
      composed = ctx.reset ? [""] : ctx.parents;
      reasons = ctx.reset ? [null] : ctx.reasons;
      childCtx = ctx;
    } else {
      composed = compose(selector, ctx.parents, ctx.reset);
      reasons = composedDefects(composed, branchReasons(composed, selector, rawText.slice(frame.selStart, frame.open), ctx.parents.length, ctx.reasons, depth, hasParent, mode), depth, mode);
      childCtx = { parents: composed, reset: false, reasons };
    }
    // work is bounded: a rule nested deeper than the depth limit is not composed at all
    if (depth > LIMITS.depth) {
      composed = [TOO_DEEP];
      reasons = ["bound"];
      childCtx = { parents: [TOO_DEEP], reset: false, reasons: [null] };
    }
    const node = {
      depth,
      selector,
      selectorStart: frame.selStart,
      atRule,
      rootEmitted,
      // dataBlock: a custom property's value; propNest: the property name of a Sass nested property
      // block. Neither is a rule, and nothing inside either is read as one.
      dataBlock: declaration !== null && declarationName.startsWith("--"),
      propNest: declaration !== null && !declarationName.startsWith("--") ? declarationName : null,
      inside: parent !== null && (parent.inside || parent.dataBlock || parent.propNest !== null),
      opaque,
      ctx: childCtx,
      parent,
      body: ownParts.join(" "),
      composed,
      reasons,
    };
    nodes.set(frame, node);
    out.push(node);
  }
  return out;
}


/**
 * Sass `@at-root` query semantics. Returns true when the query excludes style rules (so what is
 * inside is no longer a descendant of the enclosing rule), false when it keeps them, and null when
 * the query cannot be read.
 *
 *   (without: <names>)  excludes what it lists: resets iff the list contains `rule` or `all`
 *   (with: <names>)     excludes everything it does not list: resets iff the list contains neither
 *                       `rule` nor `all`
 *   no query            defaults to (without: rule): resets
 * Names such as `media` and `supports` concern at-rules only and never decide it.
 */
function atRootResets(prelude) {
  const m = /^\([ \t\n\r\f]*(with|without)[ \t\n\r\f]*:[ \t\n\r\f]*([^()]*)\)$/i.exec(prelude);
  if (!m || m[2].includes(UNKNOWN)) return null;
  const names = asciiLower(m[2]).split(/[ \t\n\r\f,]+/).filter(Boolean);
  if (names.length === 0) return null;
  const listsRule = names.includes("rule") || names.includes("all");
  return asciiLower(m[1]) === "without" ? listsRule : !listsRule;
}

/** At-rules whose contents Sass does NOT wrap in the enclosing style rule (vendor prefix ignored). */
const ROOT_EMITTED_AT_RULES = new Set(["keyframes", "font-face"]);
/** The at-rules whose contents are selector context: a conditional group rule wraps its rules and declarations. */
const GROUP_AT_RULES = new Set(["media", "supports", "container", "layer", "document", "starting-style"]);
const OPAQUE_AT_RULES = new Set(["include", "each", "if", "else", "for", "while", "function", "mixin", "content", "return", "scope"]);

/** "interpolation" | "comment" | null for one raw part of a selector head: what makes its text unknowable. */
/** A raw head part without the comments LEADING it: they are not inside it (and may mention anything). */
const withoutLeadingComments = (rawPart) => rawPart.replace(/^(?:[ \t\n\r\f]|\/\*[\s\S]*?\*\/|\/\/[^\n]*(?:\n|$))*/, "");

function headPartReason(rawPart) {
  const inner = withoutLeadingComments(rawPart);
  if (inner.includes("#{") || inner.includes("@{")) return "interpolation";
  // a comment INSIDE the part would be replaced by padding that reads as a combinator;
  // quoted attribute values are data
  const unquoted = inner.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, "");
  return unquoted.includes("/*") || unquoted.includes("//") ? "comment" : null;
}

/**
 * Whether a list with empty members is invalid, by the file's grammar (`empty[k]` says member k is empty). CSS rejects any empty
 * member. Dart Sass drops a trailing or doubled comma and rejects a leading one; Less also drops a trailing one but rejects a
 * leading or doubled one (pinned compilers: docs/integration-contract.md section 4.1).
 */
function emptyMemberInvalid(empty, mode) {
  if (!empty.some(Boolean)) return false;
  if (mode === "css") return true;
  if (empty[0]) return true;
  if (mode === "sass") return false;
  return empty.slice(0, -1).some(Boolean); // less: only the last member may be empty
}

/**
 * The head-written reason of every composed branch: "bound", "malformed", "interpolation", "comment", "syntax" or null.
 * Branch k is part Math.floor(k / parents) crossed with parent k % parents (composeBounded's order), so a part's
 * reason is replicated across its parent compositions and a parent's across its parts.
 *
 * A structurally invalid part (an empty list member, a misplaced `&`, a trailing combinator) is "malformed"; the
 * browser discards a selector list that holds one, so it makes every branch of the rule undecided.
 */
function branchReasons(composed, resolvedHead, rawHead, parentCount, parentReasons, depth, hasParent, mode) {
  if (composed.length === 1 && (composed[0].includes(OVER_CAP) || composed[0].includes(TOO_DEEP))) return ["bound"];
  const members = splitHead(resolvedHead);
  if (!isAllGrammarSpace(resolvedHead) && members.length > 1 && emptyMemberInvalid(members.map(([a, b]) => isAllGrammarSpace(resolvedHead.slice(a, b))), mode)) {
    return composed.map(() => "malformed");
  }
  const ranges = members.filter(([a, b]) => !isAllGrammarSpace(resolvedHead.slice(a, b)));
  const partReasons = ranges.map(([a, b]) => {
    const written = headPartReason(rawHead.slice(a, b));
    // a comment makes the member's meaning unknowable, but not its STRUCTURE: the structure view pads it with spaces,
    // which cannot create a defect, so a defect elsewhere in the same member (`[x=] a/**/b`) is still malformed
    if (written === "comment") {
      const padded = classifySelector(resolvedHead.slice(a, b), { head: true, hasParent, depthUsed: depth, mode });
      return padded === "malformed" ? "malformed" : written;
    }
    if (written !== null) return written;
    // the RAW part: a quoted attribute value is still a quoted value there (the structure view blanks it)
    const shape = analyzeSelector(withoutLeadingComments(rawHead.slice(a, b)), { head: true, hasParent, raw: true, depthUsed: depth, mode });
    if (shape.kind === "malformed" || shape.kind === "bound") return shape.kind;
    // the raw text alone shows a quoted attribute value holding a backslash (the structure view blanks the value): outside G
    if (shape.kind === "syntax" || shape.kind === "functional") return "syntax";
    // a parent reference CSS or Less allows where Sass does not (`&&`, `.a&`, a top-level `&`) cannot be spliced as text: the
    // composed selector would be glued together wrongly, so the branch is valid but not decided, for this rule and what is nested in it
    return shape.unmodelled ? "syntax" : null;
  });
  if (composed.length === ranges.length * parentCount) {
    return composed.map((_, k) => {
      // an invalid or oversized ancestor makes everything under it undecided, whatever else this head says
      const inherited = parentReasons[k % parentCount] ?? null;
      if (inherited === "malformed" || inherited === "bound") return inherited;
      return partReasons[Math.floor(k / parentCount)] ?? inherited;
    });
  }
  const any = partReasons.find((r) => r !== null) ?? parentReasons.find((r) => r !== null) ?? null;
  return composed.map(() => any);
}

/**
 * A defect that only the COMPOSED selector shows (a `&-x` suffix joined to a parent that ends in `)`) belongs to this rule's list and, like
 * a defect written in the head, to every rule nested under it. A branch whose head reason is already set is not read again: its text is
 * unknowable (a comment, an interpolation) or cannot be spliced (a parent reference CSS and Less allow where Sass does not).
 */
function composedDefects(composed, reasons, depth, mode) {
  return reasons.map((reason, k) => {
    if (reason !== null) return reason;
    const kind = analyzeSelector(composed[k], { depthUsed: depth, mode }).kind;
    return kind === "malformed" || kind === "bound" ? kind : null;
  });
}

/**
 * The blocks a nested property block makes undecided: the rule that owns a relevant one (`outline: { style: none }`
 * spells declarations indirectly) AND every block nested under that rule, since the cascade between them is
 * not decided either. `relevant(name)` says whether a property name can decide the focus indicator.
 */
export function propNestOwned(nodes, relevant) {
  const owners = new Set();
  for (const n of nodes) if (n.propNest !== null && n.parent && relevant(n.propNest)) owners.add(n.parent);
  const owned = new Set(owners);
  // nodes are in source order, so a parent is decided before its children
  for (const n of nodes) if (n.parent && owned.has(n.parent)) owned.add(n);
  return owned;
}
