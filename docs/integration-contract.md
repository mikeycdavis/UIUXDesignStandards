# Integration contract

What a governance tool may read out of this framework's output, and what it may conclude from it.

This document exists so that an adapter — in StandardsOrchestrator, in StandardsEnforcer, or
anywhere else — can be authored
from a specification rather than by reverse-engineering command output. Where a section says
*specified, not implemented*, the shape is fixed but no command emits it yet; an adapter written
against it will compile and will have nothing to read.

**Consumers read JSON. Consumers never read the exit code for the classification.** The exit code
says whether a verdict was reached; the envelope says what it was.

---

## 1. Exit codes

| Code | Meaning | An adapter should |
|---|---|---|
| `0` | The command ran and the condition it checks holds. | Read the envelope. |
| `1` | The tool worked, and the project has problems. | Read the envelope; it explains them. |
| `2` | No verdict was reached — bad invocation, unreadable input, unimplemented path. | Treat as infrastructure failure. **Never** as a pass, and never as a project finding. |

`1` and `2` are never collapsed. A consumer that maps both to "failed" makes breaking the tool an
equally effective way to change a red result into an amber one.

---

## 2. `uiux-standards applicability` — Gate 1

**Implemented.** `node scripts/uiux.mjs applicability [path] [--json] [--self]`

### 2.1 Envelope

```json
{
  "schemaVersion": "1.0",
  "tool": { "name": "uiux-standards", "version": "1.0.0" },
  "classifiedAt": "2026-08-10T00:00:00.000Z",
  "target": "/abs/path",
  "classification": "APPLICABLE | NOT_APPLICABLE | INDETERMINATE",
  "applicabilityClasses": ["web-ui"],
  "classResolution": "resolved | unresolved | not-established",
  "scan": {
    "complete": true,
    "filesExamined": 120,
    "capHit": false,
    "unreadable": [],
    "excluded": ["test/fixtures"],
    "manifestParsed": true
  },
  "signals": [{ "id": "html-documents", "detected": true, "label": "OBSERVED", "evidence": ["index.html"], "implies": ["web-ui"] }],
  "declaredPolicy": { "present": true, "class": "no-ui", "reason": null },
  "agreement": "match | conflict | undeclared | indeterminate",
  "reasons": ["…"]
}
```

Every one of the ten signal families is always present in `signals`, detected or not. An empty
result is not an absent one: a family omitted when it does not fire would make "we looked and found
nothing" indistinguishable from "we never looked".

### 2.2 Non-execution

When the classifier could not execute — target missing, target not a directory, target unlistable —
the envelope is different in kind, not merely in value:

```json
{
  "schemaVersion": "1.0",
  "tool": { "name": "uiux-standards", "version": "1.0.0" },
  "target": "…",
  "error": { "code": "CLASSIFIER_DID_NOT_EXECUTE", "message": "…" }
}
```

**There is no `classification` key, no `scan`, and no `signals`.** An adapter cannot accidentally
read a verdict out of a failure, because there is nothing there to read. This is the mechanical
distinction between *"I measured and could not establish it"* (`INDETERMINATE`, exit 0, full
envelope) and *"I could not measure"* (exit 2, error envelope).

### 2.3 Classification, and how it is reached

The precedence is fixed and ordered. The first matching rule wins.

| # | Condition | Classification | `agreement` |
|---|---|---|---|
| 0 | The classifier cannot execute | *(none — error envelope)* | — |
| 1 | `no-ui` declared, and ≥1 UI signal | `INDETERMINATE` | `conflict` |
| 2 | ≥1 UI signal | `APPLICABLE` | `match`, `conflict`, or `undeclared` |
| 3 | No signal, `no-ui` declared, scan complete | `NOT_APPLICABLE` | `match` |
| 4 | No signal, `no-ui` declared, scan incomplete | `INDETERMINATE` | `indeterminate` |
| 5 | No signal, a UI class declared | `INDETERMINATE` | `indeterminate` |
| 6 | No signal, nothing declared | `INDETERMINATE` | `undeclared` |

Two properties of that ordering are load-bearing:

**Rule 2 sits above scan completeness.** Incompleteness threatens a claim of *absence*, never a
signal already witnessed. An unreadable subtree blocks the exemption (rule 4) and leaves
`APPLICABLE` alone.

**`NOT_APPLICABLE` requires all three conditions.** One credible positive signal establishes
`APPLICABLE`; absence requires a declaration, a complete search, and zero contradicting evidence.
Presence can be witnessed. Absence has to be justified over a search surface — and a complete scan
establishes only that *the signals this classifier supports* were not present, which is a smaller
claim than "there is no interface here". The declaration carries the rest, which is why it is
required.

**The vendored pack is not part of the search surface.** The reusable workflow checks the pack out to
`<consumer>/.uiux-standards`, and that directory is excluded by name at any depth. The pack's own
`test/fixtures` contain deliberate UI markup; scanned from the consumer's root they would make a
genuinely no-UI consumer `INDETERMINATE` forever. The exclusion is recorded in `scan.excluded` and named in
`reasons` like every other one, and it is by directory name only, so a consumer's own
`src/fixtures` is still searched.

### 2.4 `agreement` is a separate axis from `classification`

`classification` is what the evidence supports. `agreement` is how the project's declaration relates
to it. They are independent, and an adapter that folds one into the other will get the common cases
wrong:

| Situation | `classification` | `agreement` |
|---|---|---|
| React app, no policy file | `APPLICABLE` | `undeclared` |
| React app, policy declares `web-ui` | `APPLICABLE` | `match` |
| React Native app, policy declares `web-ui` | `APPLICABLE` | `conflict` |
| Library, policy declares `no-ui` | `NOT_APPLICABLE` | `match` |
| Library, no policy file | `INDETERMINATE` | `undeclared` |

A missing declaration is a governance gap. It does not erase evidence that a UI exists.

### 2.5 `applicabilityClasses` and `classResolution`

`applicabilityClasses` contains only classes a signal *proves*. A `.tsx` file containing markup
proves a component tree exists; it does not prove the platform it renders on. That case is
`APPLICABLE` with `applicabilityClasses: []` and `classResolution: "unresolved"` — a real state, and
an honest one. An adapter must not treat an unresolved class as "no UI", and must not default it to
`web-ui`.

`classResolution` is `not-established` whenever the classification is not `APPLICABLE`.

### 2.6 Suggested mapping for a governance consumer

Vocabulary below is StandardsEnforcer's; the mapping is a recommendation, not part of this
framework:

```text
APPLICABLE                     → IN_SCOPE
NOT_APPLICABLE                 → OUT_OF_SCOPE_EVIDENCED
INDETERMINATE                  → SCOPE_REVIEW_REQUIRED
exit 2 / error envelope        → infrastructure failure (never a scope decision)
```

`agreement: conflict` and `agreement: undeclared` are governance facts worth surfacing on their own,
independently of the classification they accompany.

---

## 3. `uiux-standards validate` — the full gate

**Implemented.** `node scripts/uiux.mjs validate [path] [--json]`

`--evidence=<file>` is accepted by the parser and **rejected at exit 2**: browser-evidence ingestion
arrives with section 07, and reading a verdict from a run that silently ignored the evidence supplied
to it would misstate what was examined.

### 3.1 Gate order

```text
Gate 0   policy validity        invalid shape or semantics → exit 2, no evaluation
Gate 1   applicability          INDETERMINATE → no UI verdict, exit 1
Gate 2   rule evaluation        over the rules the classification admits
```

The gates run in that order and the order is observable: when Gate 0 or Gate 1 fails, **no compliance
block is emitted at all**. The static detectors do not run unless Gate 1 returned `APPLICABLE`, so a
UI result cannot exist before something established that UI rules have a subject here.

A policy that is *absent* is not a policy that is *broken*. A project with no `project-policy.yml`
runs all three gates, evaluates nothing, and reports `NOT_EVALUATED` at exit 1. Exit 2 is reserved
for a policy that exists and cannot be believed — otherwise deleting the file and corrupting it would
be indistinguishable.

### 3.2 The three-block envelope

```json
{
  "schemaVersion": "1.0",
  "standardVersion": "1.0.0",
  "project": "…",
  "applicability": { "…": "the Gate 1 envelope, verbatim" },
  "uiCompliance": null,
  "frameworkCompliance": { "status": "COMPLIANT", "…": "…" },
  "evidenceSurface": { "…": "…" },
  "auditedAt": "…"
}
```

`uiCompliance` is `null` in exactly the cases where the classification is not `APPLICABLE`.
`frameworkCompliance` — the evaluation of `appliesTo: ["process"]` rules — is never null, whatever
the classification. **No field changes meaning by context.** An adapter can reason about each block
without knowing anything about the other.

### 3.3 Exit behavior

| Classification | `uiCompliance` | Exit |
|---|---|---|
| `APPLICABLE` | populated | the ordinary verdict rules |
| `NOT_APPLICABLE`, `agreement: match` | `null` | `0` if `frameworkCompliance` passes |
| `INDETERMINATE`, any cause | `null` | `1` |

`INDETERMINATE` never produces a compliant UI verdict and never exits 0. **A passing
`frameworkCompliance` does not rescue it**: the two blocks answer different questions, and the
process rules being satisfied says nothing about whether the UI rules were ever reachable. The
top-level exit is not the framework-process verdict.

### 3.3a Identity refusal — a record, and deliberately not an envelope

When Gate 0b refuses — the executing framework is not the release the policy names — `validate
--json` emits a record of the refusal rather than a compliance envelope:

```json
{
  "schemaVersion": "1.0",
  "tool": { "name": "uiux-standards", "version": "1.0.0" },
  "target": "…",
  "error": { "code": "EXECUTED_TREE_IS_NOT_THE_RELEASE", "message": "…" },
  "versionIdentity": { "identity": "EXECUTED_TREE_IS_NOT_THE_RELEASE", "blocking": true, "…": "…" }
}
```

`error.code` is the identity state itself — one of `VERSION_MISMATCH` or
`EXECUTED_TREE_IS_NOT_THE_RELEASE` — so **an adapter reads a key and never parses a message.**
`versionIdentity` is the same block a successful run carries, so one shape is parsed either way.

**There is no `status`, no `score`, no `applicability`, no `uiCompliance`, and no
`frameworkCompliance` — not even set to `null`.** A compliance envelope answering `null` is still a
compliance envelope answering, and the whole point of the refusal is that this run may not answer.
This is §2.2's argument on the other side of the gate: *"I could not measure"* must not be
reachable as *"I measured"*.

The refusal still exits 2, and it establishes nothing about the project. Without `--json` the record
is not written at all, because stdout is then addressed to a person.

Through the reusable workflow the record lands in the same `envelope.json` artifact a verdict would
have used, because the redirect is chosen before the outcome is known. **An adapter must therefore
discriminate on keys, not on the file name:** `status` present means a compliance envelope, `error`
present means a refusal. Both files are non-empty, so an empty one still means the step never ran.

Exit 2 by any **other** route — an unreadable policy, an invalid evidence document, an unknown rule
id in ingested evidence — writes nothing to stdout today. An adapter must therefore treat *absence*
of a record as a non-identity configuration failure, and read `validate.err` for it.

### 3.4 Per-rule dispositions an adapter will meet

| Disposition | Status | What it means |
|---|---|---|
| `evaluated` | `passed`/`failed`/`warning` | A check ran and reached a conclusion. |
| `not-applicable` | `skipped` | The policy declared this rule has no subject here, with a reason. |
| `not-applicable-by-class` | `skipped` | The rule governs a UI class this project declares it is not, and the evidence corroborates the declaration. |
| `class-unresolved` | `skipped` | The rule governs a specific UI class, and the evidence established an interface **without** establishing its class. Not a pass and not an exclusion. |
| `evidenced` | `passed`/`failed`/`warning` | Ingested browser or visual evidence reached a conclusion. |
| `partial-coverage` | `skipped` | Every conclusive check passed, over a surface that was not fully exercised. Not a pass. |
| `evidence-unavailable` | `skipped` | An evidence attempt was made and established nothing — the run failed, or its identity could not be reconstructed. |
| `stale-evidence` | `skipped` | The evidence describes a different revision of the reviewed paths. |
| `not-evaluated` | `skipped` | Nothing established it: no detector, no evidence supplied, no attestation, an expired review, or a detector that met no instance of its subject. |
| `attested` | `passed` | A recorded human review established it. |
| `attested-rejected` | `failed` | A human reviewed it and found it unmet. |
| `contradicted-attestation` | `failed` | A review approved it and a check or a run witnessed it failing. |
| `invalid-attestation` | `failed` | A review was recorded for a rule the catalog does not make attestable. |
| `unscoped-review` | `skipped` | A review exists and the policy declares no subject for it to cover. |
| `partial-review` | `skipped` | The review covered part of the declared subject. Not a pass. |
| `contradicted-applicability` | `failed` | The policy said the subject is absent; a check found it. |

`not-applicable` and `not-applicable-by-class` leave the applicable denominator. `class-unresolved`
does **not** — "we do not know whether this rule applies" is not "this rule does not apply". On a
`forbidden` rule, each of `not-evaluated`, `evidence-unavailable`, `stale-evidence`,
`class-unresolved`, `partial-coverage`, `unscoped-review`, and `partial-review` joins
`unestablishedProhibitions` and caps the verdict.

`stale-evidence` and `evidence-unavailable` are reached from **both** the browser surface and the
human one. The disposition says why a rule was not established; `validationType` on the same result
says which surface failed to establish it. An adapter that needs the distinction reads two fields, and
never has to infer one from prose.

An `attested` result carries `validationType: "manual-review"` even when the rule's declared type is
`visual-analysis`, and it is counted in the `manualReview` assurance bucket. The bucket follows the
surface that established THIS result, not the surface the rule could in principle use: filing a
human-established result under `visualAnalysis` would claim a machine looked.

**`evidence-unavailable` is not the same as no evidence.** It means an attempt was made and
established nothing. A project that supplied no `--evidence` reports `not-evaluated`, which is the
ordinary state of a project that has not adopted the surface — not a fault, and an adapter must not
render it as one.

### 3.5 Class scoping

`appliesTo` on a rule is matched against the classes Gate 1 **proved**, never against the class the
project declared:

```text
appliesTo includes any-ui                              → evaluated
a proven class is in appliesTo                         → evaluated
declaration corroborated by evidence, and it excludes
  every class in appliesTo                             → not-applicable-by-class
anything else                                          → class-unresolved
```

A declaration alone never scopes a rule in. Resolving the class needs evidence of it — a web
framework dependency, an HTML document, a mobile project layout — which is a real cost and the honest
one. An adapter must not read `class-unresolved` as either a pass or an exclusion.

### 3.6 What the static layer can establish

Twelve static detectors exist, each bound to exactly one catalog rule id. Eleven can gate `validate`;
`interaction.duplicate-component-signals` is audit-only and is never an input to a verdict. Every
other rule in the catalog reports `not-evaluated` until its own evidence surface supplies something —
a browser run (section 07) or a recorded human review (section 08).

A detector contributes its rule to the evaluated set **only when it met an instance of its subject**.
A project with no images has not satisfied the alt-text rule; nothing looked at anything. That is
`not-evaluated` with the reason recorded, never `passed`.

---

## 4. `uiux-standards audit` — evidence discovery

**Implemented.** `node scripts/uiux.mjs audit [path] [--json] [--strict]`

`audit` consults no policy, evaluates no rule, and emits **no `status` and no `score`**. An adapter
that wants a verdict must call `validate`; there is deliberately nothing in the audit envelope to
mistake for one.

```json
{
  "schemaVersion": "1.0",
  "repo": "/abs/path",
  "auditedAt": "…",
  "evidenceSurface": { "…": "see below" },
  "detectorsExamined": ["accessibility.img-alt-text"],
  "detectorsWithoutSubject": [{ "rule": "…", "detector": "…", "reason": "…" }],
  "detectorsUnexaminable": [{ "rule": "…", "detector": "…", "evidence": ["styles.scss:12"], "reason": "…" }],
  "findings": [{ "id": "img-alt", "rule": "accessibility.img-alt-text", "category": "accessibility", "severity": "error", "label": "OBSERVED", "evidence": ["index.html:17"], "message": "…", "standardRef": null }]
}
```

It exits 0 even with findings. `--strict` exits 1 instead, for a consumer that wants discovery to
break a build — the default does not, because a discovery command that fails is a command people stop
running.

`detectorsUnexaminable` lists spans a detector met but could not read statically (for example a SCSS interpolation whose value is a variable in an outline or ring declaration). A span is never counted as examined-clean: a rule with any such span and no established finding is not in `detectorsExamined` and appears in `detectorsWithoutSubject`. The one exception is a rule for which the detector also established a definite violation: it stays in `detectorsExamined` (so validation reports the failure) and is omitted from `detectorsWithoutSubject`, while the unreadable span is still listed in `detectorsUnexaminable`.

**Line anchor.** In `findings[].evidence` and `detectorsUnexaminable[].evidence` an entry `path:line` names the line containing the first non-whitespace character of the construct's head: for a style rule, the first character of its selector (the rule head), not the line of any declaration inside it and not the end of the preceding rule. A declaration line is not reported; a multi-line rule reports the line it starts on. For a one-line rule the two coincide. (Owner decision on ST-05, option A.)

**Fail-closed rule (owner decision, option A, 2026-11-02).** The table below is the whole of what the detector decides;
it is exhaustive, not illustrative. Every construct it does not positively model is unexaminable by default: it yields no
finding and no examined-clean pass, only a `detectorsUnexaminable` entry whose `reason` is one of the texts in the second table.
Those texts are stable: changing one is a contract change. The detector never recovers part of an unreadable construct
and never guesses: a rule is decided in full by the closed list or not at all. A form is added to the list only with a
decision and a test that pins both the form and the nearest off-list neighbour.

**A selector list is valid or undecided as a whole.** A browser discards a selector list that holds an invalid member, so
uncertainty about ONE member leaves the whole list undecided and no branch of it establishes a finding. Known valid but
off-list members (for example `:is(.a)`) do not make the list uncertain: the decided branches decide and the off-list branch is
recorded. A member is valid only when it is positively recognised: a listed pseudo-class or pseudo-element; or a functional
pseudo-class whose argument fits its grammar: `:nth-*()` an `An+B` expression (optionally `of <selector list>`, whose members must themselves be valid), `:dir()`
one identifier, `:lang()` a comma list of identifiers (non-ASCII and a leading hyphen are valid) or quoted strings (`"*-Latn"`; engines disagree on a quoted range, Chromium 153 discards the list, so it is valid but leaves the list undecided), and `:is() :where() :not() :has()
:host() :host-context()` a comma list of selectors in the recognised syntax with no empty member
(`:has()` members may start with a combinator). Any other argument, an empty argument, or a
pseudo-class or pseudo-element outside the lists, leaves the list undecided.

**Decided forms of `accessibility.no-removed-focus-indicators` (a closed list).** The detector decides the
forms below and routes everything else to `detectorsUnexaminable` with a named reason. An unexaminable form is never an
exemption and never a pass: a rule with one and no established finding is not in `detectorsExamined`. The detector does
not model the CSS cascade (importance, specificity, source order, layers, `all`, custom properties, Sass variables,
functional selectors, cross-rule interaction). A form is added to this list only with a decision and a test, never in passing.

| Decided (one block, plain literal values) | Rule |
| --- | --- |
| Selector | a style rule whose branches are simple selectors (type, class, id, attribute, universal, combinators) with pseudo-classes from `:focus :focus-visible :focus-within :hover :active :visited :link :disabled :enabled :checked :required :optional :invalid :valid :read-only :read-write :placeholder-shown :first-child :last-child :only-child :first-of-type :last-of-type :only-of-type :empty :target`, pseudo-elements from `::before ::after ::first-line ::first-letter ::placeholder ::selection ::marker` (only the first four may be written with a single colon), and `:not(:focus-visible)`; the focus pseudo-class must be on the rule's subject (its last compound: `.btn:focus .icon` styles the icon and is not a focus rule; a pseudo-element subject such as `:focus::before` is not the focused element either); nesting whose enclosing rules declare nothing the nested rule could inherit |
| Removal | exactly one `outline` declaration in the block, whose value is `none` or `0` |
| Not a removal | exactly one `outline` declaration of a non-zero literal width (`2px`, `0.5em`; never `auto` without one), a style from `dotted dashed solid double groove ridge inset outset auto`, and exactly one more token, which must be a colour (an omitted colour is `currentcolor`, which cannot be shown to paint) (a hex, a colour function such as `rgb()`, a colour name, or `var()`/`env()`); a zero width, `thin`/`medium`/`thick`, `none`, `0` or any other token in the colour place is not a colour |
| Replacement indicator | a declaration of `box-shadow`, `border` (or a physical/logical side shorthand of it, which must carry a drawn style and a non-zero literal width: `border-top: 2px red` draws nothing), `background`, `background-color`, or `text-decoration` with a value that fits THAT property's grammar and can be shown to paint (`box-shadow`: comma layers of two to four contiguous lengths (zero, or a number with a length unit; never a percentage or a bare non-zero number), at most one `inset`, a non-negative blur (the third length), some area (a non-zero offset, a positive blur or a positive spread; a negative spread is off the list, its effect depending on the box), and exactly one opaque colour; `background`/`background-color`: one opaque colour; `text-decoration`: a unique line keyword plus an optional style keyword and length and exactly one opaque colour (`text-decoration-line` alone defaults to `currentcolor` and is off the list); opaque colour = a 3- or 6-digit hex, `rgb()`/`hsl()` without alpha, or a CSS named colour other than `transparent`/`currentcolor`; a gradient, `url()`, `rgba()`, a 4- or 8-digit hex, an unknown identifier, or a keyword the property does not accept is off the list, as is `background-image` on its own), or an `@apply` of `ring`/`ring-1`/`ring-2`/`ring-4`/`ring-8` (`ring-0` and `!important` as in the ring model), in the same block |
| Exemption | `:focus:not(:focus-visible)` |
| Interpolation | SCSS interpolation in a declaration whose value is statically readable (`#{none}`, a quoted literal); an unknown span, or any interpolation in a selector head (even a readable one, because resolving it pads it with spaces that would read as a combinator), is off the list; a top-level selector list is judged branch by branch |

**Decided nesting.** A nested rule is decided under its composed selector: each comma branch of the rule joined with each
branch of its enclosing rules, as a descendant by default and with an explicit `&` replaced by the parent, so `.a { .b {} }`,
`&.x`, `&:hover`, `&-y`, `& > .x` and `.a &` are decided (a top-level `&` has no parent and is not). A rule's declarations are
its own: an enclosing rule's declarations are never merged into it, so an enclosing rule that declares an outline, an
indicator or `@apply`, or, when the nested rule declares an indicator or `@apply`, any paint-affecting property, makes the
nested rule unexaminable. The conditional group at-rules `@media @supports @container @document @starting-style` (names
read ASCII case-insensitively; `@-moz-document` too) keep the enclosing selector, and an at-rule prelude is never a selector
(`@supports selector(:focus)` does not make a focus rule). `@at-root <selector>` emits at the stylesheet root and inherits nothing;
`@at-root (with: ...)` and `(without: ...)` follow Sass's query semantics (a query that excludes style rules resets
the inherited selector, one that keeps them preserves it); inside `@at-root` a literal `&` still names the enclosing rule.
`@keyframes`, `@-webkit-keyframes` and `@font-face` are emitted at the root: their frames are not selectors and inherit nothing.
Every other at-rule is in the second table.

| Off the list: `detectorsUnexaminable[].reason` | Forms |
| --- | --- |
| a functional or unlisted pseudo-class selector is outside the decided list of selector forms | `:is() :where() :not()` other than `:not(:focus-visible)`, `:has() :host() :nth-*()`, any other pseudo-class or functional selector, an unresolved `&` (a top-level `&` has no parent and is invalid Sass) |
| an interpolation in the selector may make it a focus rule | an unknown interpolation anywhere in a selector, or any interpolation in a selector head |
| a comment inside the selector may split or join its compounds | a `/* */` or `//` comment between the parts of a selector head (a comment before the head is not inside it) |
| a selector the closed list does not positively recognise (unlisted syntax) | valid selector syntax the detector does not decide: a pseudo-element before a combinator or followed by a class, id, attribute, another pseudo-element or a pseudo-class other than `:hover :active :focus :focus-visible`, a namespace (`ns\|a`), and a selector LIST that names a pseudo-class, pseudo-element or function the grammar does not list, which a browser discards whole, so every branch of the list is undecided. A valid non-ASCII class, id or type name (`.é`) is also here: it contributes no evidence, and under Rule L (section 4.1) its whole rule is unexaminable |
| the selector is malformed under the frozen grammar, so no finding can be established | a structurally invalid selector (section 4.1): an empty list member where the file's grammar rejects one (`:focus,` in `.css`, `, :focus` in every grammar), a leading combinator at the top level, or a trailing or adjacent combinator in `.css` (`:focus >`, `:focus >> a`; in `.scss` and `.less` a trailing combinator is valid-but-unsupported, and in `.less` an adjacent one is malformed), unbalanced delimiters or quotes (`[`, `(`, `)`, `"`), an incomplete attribute (`[a=]`), an invalid argument to a known functional pseudo-class (`:not()`, `:dir()`, `:nth-child()`, `:has(>)`), an invalid `&` (in `.scss`: not at the start of a compound, after a leading combinator, or in a rule with no parent); one such member makes every branch of its list, and of every rule nested under it, undecided |
| a CSS escape in the selector may spell a focus pseudo-class | a backslash escape anywhere in a selector (for example the escaped spelling of focus) |
| a Sass placeholder selector emits nothing unless it is extended, and an @extend may be in another file | `%name` anywhere in a selector |
| the outline is not removed by exactly one plain 'outline: none\|0' declaration (several declarations, a longhand, all:, an important or unresolved value are not decided) | several `outline` declarations, `outline-style`, `outline-width`, `all`, `!important`, `var()`, `env()`, a Sass variable, an interpolation or a calculation in the outline, or an outline that is neither the removal nor the not-a-removal form |
| a replacement indicator is not a plain literal in this block (an unresolved, calculated, disabled, important or repeated value is not decided) | an unresolved, calculated (`calc() min() max() clamp()`), disabled (`none`, `0`, `transparent`, `initial`, `unset`, `revert`, `inherit`) or `!important` value of an indicator property, an unknown `@apply` token, a border built from style/width longhands without a shorthand, a repeated indicator property, and any of `opacity`, `visibility`, `display`, `clip`, `clip-path`, `mask*`, `filter`, `backdrop-filter`, `mix-blend-mode`, `forced-color-adjust`, `content-visibility`, `border-image*` beside an indicator (they can hide what it paints) |
| a nested rule inherits declarations of an enclosing rule or layer, and the cascade between them is not decided | a rule nested under a rule or group at-rule that declares an indicator, outline or `@apply`; a rule that declares an indicator or `@apply` nested under any ancestor that declares `opacity`, `visibility`, `display`, `clip`, `clip-path`, `mask*`, `filter`, `backdrop-filter`, `mix-blend-mode`, `forced-color-adjust`, `content-visibility` or `border-image*` (the ancestor can hide what the nested rule paints); any rule inside `@layer` |
| an interpolation or a CSS escape in a property name may be outline or an indicator property; an interpolation outside a property: value declaration | an unknown property name or declaration shape |
| the selector or its expansion exceeds the parser's size, depth or branch bound, so it is not read | a head or composed selector over 4,096 bytes; composed selectors over 65,536 bytes in one stylesheet (spent in source order, the crossing rule and every later composing rule are bound); a rule composing more than 256 branches; nesting over 32 levels, counted across every block kind and functional-argument nesting; none of these is read, expanded or allocated (section 4.1) |
| a control directive, @include, @extend or mixin call in the rule may change its declarations, which are not modelled | a block-less `@include`, `@extend` or Less mixin call (`.ring();`) in the rule's own text, or a control directive / `@include` block inside it |
| it sits inside an @include / control directive / mixin whose selector semantics are not modelled | `@include`, `@each`, `@if`, `@else`, `@for`, `@while`, `@mixin`, `@function`, `@scope`, and every at-rule other than the conditional group rules `@media @supports @container @layer @document @starting-style` (`@page`, `@property`, an unknown one) |
| a nested property block spells its declarations indirectly | `outline: { style: none }` under a focus rule; the owning rule is undecided too, because the block may restore or remove what its flat declarations show |

### 4.1 The selector grammar (frozen, ST-09: closed allowlist)

The detector reads a selector with a small in-repository parser (`scripts/lib/selector-parser.mjs`, with the block tree in
`scripts/lib/rule-tree.mjs`), not with regular expressions. Owner decisions of 2026-11-04 (packet 28, D1 to D6) replace the earlier
design that tried to decide everything a browser decides. The rule is now an allowlist:

**Rule L.** A style rule yields a finding only if every member of its emitted selector list is built only from the closed grammar G
below, the source file's compiler accepts the file (`compilerRejected` below), and the emitted list is valid in the target runtime.
Otherwise the whole rule is unexaminable with a stable reason. A construct outside G never contributes evidence, never suppresses
evidence and never lets a sibling produce a finding. A gap between this parser and a browser can therefore only turn into
"unexaminable", never into a false finding. The earlier exception that let a valid-but-unsupported member leave a decided sibling
standing (E1) no longer holds in general; it holds only beside members that are themselves in G.

**Valid but unsupported is not malformed.** The two are different classes. A construct that CSS, Sass or Less accepts but G does not
list (an unlisted pseudo-class or pseudo-element, a functional pseudo-class, an escape, a namespace, an attribute operator, a
non-ASCII name, a top-level `&` in CSS or Less) is `selectorSyntax`, `selectorFunctional`, or the escape or placeholder reason. Only
text that is structurally invalid is `selectorMalformed`. No input is labeled malformed for being outside G.

**Grammar G** (ASCII only; `ws` and `ws1` are built from the five whitespace characters defined below):

```
list        = member *( ws "," ws member )
member      = compound *( combinator compound )          ; never leading or trailing
combinator  = ws1 | ws ">" ws | ws "+" ws | ws "~" ws
compound    = ( type | "*" | nesting ) *simple | 1*simple
simple      = class | id | attr | pseudo | not
type        = ident
class       = "." ident
id          = "#" ident
ident       = ( ALPHA | "_" ) *( ALPHA | DIGIT | "_" | "-" )   ; no escape, no leading "-" or digit, no non-ASCII
attr        = "[" ident "]" | "[" ident "=" quoted "]"          ; no whitespace anywhere inside the brackets
quoted      = DQUOTE 0*vchar DQUOTE | SQUOTE 0*vchar SQUOTE      ; matching quotes; vchar is defined below
vchar       = %x20-21 / %x23-26 / %x28-5B / %x5E-7E              ; U+0020 to U+007E except " ' backslash ]
pseudo      = ":" pname                                          ; pname is a member of P, no argument
not         = ":not(" ws simple-not ws ")"                       ; exactly one simple selector, see below
nesting     = "&"                                                ; see "Nesting" below
wschar      = %x20 / %x09 / %x0A / %x0D / %x0C                   ; the only whitespace; see "Character classes"
ws          = *wschar
ws1         = 1*wschar
```

**Character classes (frozen, owner decision O1, 2026-11-04).** Each is a positive list; a character that is not named is outside G.
- *Whitespace* means exactly these five characters: U+0020 SPACE, U+0009 TAB, U+000A LF, U+000D CR, U+000C FF. No other code point is whitespace in the selector grammar: not NBSP (U+00A0), not U+0085, U+1680, U+2000 to U+200A, U+2028, U+2029, U+202F, U+205F, U+3000, U+FEFF, and not VT (U+000B). The same five characters are the only whitespace that separates compounds, surrounds a comma, surrounds the argument of `:not(`, or precedes or follows a head. A selector part that holds any other whitespace-like code point is outside G.
- *Identifier characters* are ASCII only (ALPHA, DIGIT, `_`, `-`, as in `ident`).
- *Quoted-value characters* (`vchar`) are the printable ASCII code points U+0020 through U+007E excluding the double quote, the single quote, the backslash and the closing bracket `]`. NUL, the other C0 controls, TAB, LF, CR, FF, DEL (U+007F) and every non-ASCII code point are not quoted-value characters. TAB, LF, CR and FF are whitespace tokens where the grammar permits whitespace; inside a quoted value they are outside G. A value that holds a character outside this class is a valid-but-unsupported attribute (`selectorSyntax`), never a decided one.
- *Implementation rule.* The boundary is implemented by explicit predicates over these classes (grammar whitespace, ASCII identifier, quoted-value character, file-type routing). It must not use a host-language whitespace, case-folding or Unicode-property facility (`trim`, `s`, `p{...}`, `toLowerCase`, locale functions), and it must not accept a character by merely excluding a short blacklist.

**P, the no-argument pseudo-class table, is closed:** `focus`, `focus-visible`, `focus-within`, `hover`, `active`. `not` is not
in P and is not read as a no-argument pseudo-class. `:not(` is admitted only through the separately frozen `not` production:
`:not(` + optional whitespace + exactly one allowed simple selector + optional whitespace + `)`. The allowed simple selector is
one `class`, `id`, `attr`, a `pseudo` from P, or a `type`. It holds no combinator, no comma, no `&`, no nested `:not(` and no
other function. `disabled`, `enabled`, `checked`, `visited`, `link`, `first-child`, `last-child`, `only-child`, `empty` and
`root` are valid but unsupported and therefore unexaminable until evidence supports a separately reviewed expansion of this
contract. An adoption-repository usage count does not by itself broaden P.

**Outside G** (each is valid-but-unsupported unless it is structurally invalid): `:is() :where() :has() :nth-*() :lang() :dir()
:host*() ::slotted() ::part()` and every other functional pseudo-class, every pseudo-element, vendor prefixes, any pseudo-class
name not in P, namespaces, escapes, non-ASCII names, attribute operators and flags and unquoted values, interpolation,
placeholders, comments inside a selector, a leading, trailing or doubled combinator, and the `&` forms listed under Nesting.
`:is()` and `:where()` remain outside the boundary: a member holding one is `selectorFunctional` and the parser does not read
inside them. A restricted admission is a separately approved future increment.

**Outcomes and reasons.** Every input falls into exactly one class; none is a finding, a clean pass or an exception. Precedence,
applied per rule: `parserBound`, then `selectorMalformed`, then `compilerRejected` (file level, below), then an unknowable value
(comment, interpolation), then escape and placeholder, then `selectorFunctional` / `selectorSyntax`, then decided. A rule that is
itself malformed keeps `selectorMalformed` and a rule that is itself bounded keeps `parserBound`, even in a rejected file.

| Reason | When | Finding possible |
| --- | --- | --- |
| `parserBound` | a limit below is reached by the rule, a member or an ancestor | no, for the whole rule |
| `selectorMalformed` | structurally invalid: an unbalanced delimiter, an unterminated string, `[a=]`, an empty or leading-comma member where the file's grammar rejects it, a misplaced `*` or type | no |
| `compilerRejected` | the pinned compiler rejects the file | no, for every other rule in the file |
| interpolation, comment | `#{}` or a comment inside the selector | no |
| escape, placeholder | a CSS escape or a `%name` | no |
| `selectorFunctional` | a functional pseudo-class outside G | no |
| `selectorSyntax` | any other valid syntax outside G | no |
| decided | every member in G | yes, by the existing declaration model |

**Ordinary (unforgiving) lists.** A structurally invalid member makes the whole list invalid, as in a browser: `selectorMalformed`.
A valid member outside G leaves the rule unexaminable. `:focus, .a:hover` is decided; `:focus, :is(.a, .b)` and
`:focus, :disabled` are unexaminable.

**Nesting (`&`).** `&` is in G only as the first token of a compound in a rule that has a parent, followed only by simple selectors
(`&:focus`, `& > a`, `& &`). Anything else is outside G:

| Form | `.css` | `.scss`, `.sass` | `.less` |
| --- | --- | --- | --- |
| `&` first in a compound, with a parent | in G | in G | in G |
| `&` with no parent (stylesheet root, after `@at-root`) | valid, means `:scope`: `selectorSyntax` | rejected by Dart Sass: `selectorMalformed` for the rule, `compilerRejected` for the rest of the file | valid, names nothing: `selectorSyntax` |
| suffix or glued forms (`&-x`, `.a&`, `&&`) | `&-x`, `&b` discarded by Chromium; not in G: `selectorSyntax` | `.a&`, `&&` rejected: `selectorMalformed`, `compilerRejected` for the file; `&-x` is valid Sass but not in G: `selectorSyntax` | not in G: `selectorSyntax` |
| leading combinator with `&` (`> &`) | valid, not in G: `selectorSyntax` | invalid CSS emitted: `selectorMalformed` | the pinned Less emits `> a`, which every browser discards: `selectorSyntax` for the whole emitted list |

**Extension to grammar.** The detector scans `.css`, `.scss` and `.less` (`STYLE_EXTENSIONS`). `.sass` uses the Sass grammar but is not scanned.
Empty list members: `.css` rejects any empty member (`selectorMalformed`); Dart Sass rejects a leading one and drops a trailing or
doubled one; Less rejects a leading or doubled one and drops a trailing one. A trailing or doubled combinator is `selectorMalformed`
in `.css` and `.less`-rejected forms; where the pinned compiler omits or normalizes it, the member is `selectorSyntax`. The table is
pinned to Dart Sass 1.77.8 and Less 4.2.0 by the probes in the ST-09 evidence; behavior that is ambiguous or differs between
versions is valid-but-unsupported. In native CSS an interpolation, a placeholder or a comment between selector parts leaves the
list undecided (three engines discard it whole). `@at-root` in a `.css` file is discarded by every browser: `selectorSyntax`.

**`compilerRejected`.** The detector never runs Sass or Less. When the pinned Dart Sass rejects a `.scss`/`.sass` file, the whole file
is unexaminable and no other rule in it produces a finding, because no CSS is emitted. The detector models this for the forms pinned
by probe: an empty or non-selector `:is()`/`:where()` argument or member (`:is(,)`, `:where(.a,)`, `:where()`, `:is(.a, 123)`), and a
selector that is malformed. A rejection for a reason outside selectors (an undefined variable, a missing mixin) cannot be detected
without the compiler and is a stated residual risk. In `.css` no compiler applies; a parse failure is `selectorMalformed`. In
`.less`, a source Less rejects is unexaminable as a file only for the forms pinned by probe; where Less emits an invalid list instead
(`> &` emitting `> a`), the rule is `selectorSyntax` for that whole list and other rules are unaffected.

**Escapes, placeholders and unknowable members.** A CSS escape and a Sass placeholder are scanned as single tokens and never
decoded: the member is valid but not decided, and under Rule L its whole rule is unexaminable. A structurally invalid member
anywhere in the list still makes it `selectorMalformed`. A member containing an interpolation or a comment is not scanned.

**Reason order against the declarations.** A selector-level `parserBound` or `selectorMalformed` is reported before anything the
declarations say; malformed input never takes its reason from outline evidence and never becomes a finding.

**Limits** (a change to any of them is a decision, not a tuning): 4,096 UTF-8 bytes per rule head or composed selector; 65,536
composed bytes per stylesheet, spent in source order; 256 composed branches per rule; depth 32, counting every recursively parsed
block (style rules, group and other at-rules, property blocks, directive and mixin bodies). Every count and length is computed with
a remaining-budget check (checked or saturating arithmetic) and refused at the bound before any addition, multiplication, join,
substitution, recursion or allocation, so a hostile input (`a{` then `& &{` repeated 24 times) is read in linear time and memory
and yields `parserBound`, never an exception, a hang or a partial finding.

**Module limits.** `selector-parser.mjs` stays under 500 lines and `rule-tree.mjs` under 300; no affected file exceeds the
800-line escalation threshold; no dependency is added; no compiler runs during an audit.

**Stop triggers** (a design reassessment, never another repair round): a real Medium-or-higher defect in the parser or the allowlist
predicate; a finding on a rule any required engine drops; a decided construct outside G; an allowlisted construct classified
malformed; a fresh-seed unclassified difference or invariant violation; a module or file over its limit; a need for a dependency or
for compiler execution at audit time; a required change to a bound, a stable reason or an approved decision.

**Residual risks.** Fewer findings on exotic lists (accepted). A file the pinned compiler rejects for a non-selector reason is not
detected as `compilerRejected`. `ident` is stricter than CSS, so valid non-ASCII names are unexaminable. The engines disagree on some
forms, and the allowlist avoids those forms; the check that a finding implies every engine keeps the rule is only as good as the
corpora. P is a minimal, deliberately conservative list.

**Nested property blocks.** A relevant nested property block (`outline: { style: none }`) makes the rule that owns it, and
every rule nested under that rule, undecided (`a nested property block spells its declarations indirectly`).

**The `var()` assumption, stated once.** A custom property is decided in exactly one place: the colour token of a
restoring outline whose width and style are literal (a literal width and style with a `var()` colour, the form the compliant fixture
uses), where it is assumed to resolve to a colour. Everywhere else `var()`, `env()`, a Sass variable or an interpolation is
unresolved: in the outline's width, style or whole value, and in any replacement indicator's value, it makes the rule
unexaminable (a `box-shadow` declared through `var()` is not decided as an indicator).

**Deliberate widenings and narrowings against main (for owner awareness).** These forms changed by design:
a replacement indicator that main did not count (`border-top`, `text-decoration`,
logical borders) now compensates an `outline: none`, while a bare `border-color` (which draws nothing without a style), `outline-offset` and `outline-color` (an `outline: none` leaves no style for them to act on) no longer do; a rule whose subject is not focused (`input:focus + label`,
`.btn:focus .icon`, `:focus &`) now produces no record (main reported `.btn:focus .icon`); and every form that
main decided but the closed list does not (functional selectors, `all:`, `!important`, `var()`, disabled or repeated indicator
values, nested inheritance, `@layer`, directives, placeholders, escapes, selector interpolation) is now
unexaminable, so `validate` moves from failed to not-evaluated for those rules.

A selector list is read as a whole (Rule L, section 4.1): a decided focus branch establishes a finding only when every other member of the
list is also in the closed grammar G; an off-list member makes the whole rule unexaminable. Cross-rule interaction (an indicator declared by another rule) is not part of the decided model, as on main.

`evidenceSurface` is present on both commands, always, with not-attempted defaults:

```json
{
  "sourceRead": { "files": 22, "filesSeen": 124, "capHit": false, "unread": [], "unreadable": [], "excluded": ["test/fixtures"], "selfExcluded": [] },
  "routesDiscovered": [],
  "storybook": "available | unavailable | not-detected",
  "tokenSystem": { "detected": false, "evidence": [] },
  "viewportQueries": [],
  "browserRun": { "status": "not-attempted", "runAt": null, "viewportsTested": [], "routesTested": [], "routesFailed": [], "screenshotsCaptured": 0, "evidenceFreshness": "n/a" },
  "designArtifactsFound": []
}
```

An empty surface is reported as empty, never omitted: `browserRun.status: "not-attempted"` and an
absent `browserRun` key are different claims, and only one of them is honest about what happened.
`excluded` and `selfExcluded` name what was deliberately not searched.

## 5. Browser evidence — the producer's contract

**Implemented (ingestion only).** `node scripts/uiux.mjs validate [path] --evidence=<file>`

This framework defines and verifies the evidence contract; it does not produce browser evidence
(ADR 0002). Schema: [`schemas/browser-evidence.schema.json`](../schemas/browser-evidence.schema.json).

### 5.1 Four axes, none of which implies another

```text
run completion   did the producer finish?
freshness        does the record describe the source as it stands now?
coverage         was the subject exercised — every route, every declared viewport class?
check outcome    what did the producer observe about THIS rule, at THIS route and viewport?
```

A rule is established as **passing** only when all four hold. A rule is established as **failing** on
one conclusive failure, whatever coverage says: a failure witnessed at one route is a fact about the
interface, while a pass is a claim that a defect is absent and needs the surface to have been
covered. Presence can be witnessed; absence has to be justified over a search surface.

The precedence, first match wins:

```text
a static finding exists              → failed              evidence outranks silence
no evidence was supplied             → not-evaluated
the run did not complete             → evidence-unavailable
the identity is stale                → stale-evidence
the identity is unreconstructable    → evidence-unavailable
any conclusive failure               → failed
no conclusive pass                   → not-evaluated
coverage incomplete, or any
  inconclusive check for this rule   → partial-coverage
otherwise                            → evidenced / passed
```

There is no majority vote anywhere in it. A `passed` check recorded on a route the run did not finish
contributes nothing; a `failed` one on the same route still counts.

### 5.2 Coverage

Assessed against declarations and observations the producer does not control, so that narrowing a run
cannot widen its claim:

- every enumerated route reached `tested` — a `failed` or `skipped` route was not exercised;
- every class in the policy's `ui.viewportClasses` was tested;
- the run enumerated at least as many routes as the source scan found route modules. This one is
  INFERRED — route modules and URL routes do not correspond one to one — so it is reported with both
  numbers and can only ever make coverage incomplete.

`evidenceSurface.browserRun.coverage` carries the whole assessment, including the reasons.

### 5.3 What makes a record invalid — exit 2, never a finding

```text
unreadable, unparseable, or schema-invalid
a rule id the catalog does not define
a rule whose validationType is not browser-analysis or visual-analysis
a check on a viewport the record does not declare
an identity over paths other than the policy's declared ui.evidencePaths
```

Each is a defect in a producer, not a fact about a project. A producer may not establish a
`code-analysis` or `manual-review` rule through a browser merely because the rule id exists — the
surface a rule is established through is the one its `validationType` names.

`ui.evidencePaths` is optional. Declaring it binds the producer to the project's subject; leaving it
absent means the producer's own declared paths are used, and the identity covers only what it says it
covers.

## 6. Attestations — the human evidence surface

An attestation lives in the project policy under `attestations.<ruleId>`. It is evidence, not a
waiver: it says the rule applies and a person reviewed it and found it satisfied.

### 6.1 Precedence, in order

```text
the rule is not attestable                  → invalid-attestation      failed
a check or a run witnessed a failure        → contradicted-attestation failed
the review recorded a rejection             → attested-rejected        failed
the attestation has expired                 → not-evaluated
the content identity is STALE               → stale-evidence
the content identity is EVIDENCE_UNAVAILABLE→ evidence-unavailable
no review subject is declared               → unscoped-review
the review did not cover the subject        → partial-review
fresh, approved, covering the subject       → attested                 passed
```

Rows 1–3 above row 9 is the whole ordering: **evidence outranks assertion.** A fresh approved review
never erases a witnessed failure, and that is also why an attestation cannot clear a `nonExemptible`
rule — the failure survives the review rather than being separately prohibited.

Rows 4–8 are unestablished, and none of them is a failure. A review that has expired or gone stale is
not a project doing something wrong; it is a project that stopped having current evidence.

### 6.2 Scope is declared by the project, not by the reviewer

A browser producer enumerates the routes it visited, and that list can be checked against what the
source scan found. A reviewer's account of what they read has no independent counterpart. So the
required subject is declared in the policy, ahead of and apart from any review:

```text
ui.reviewPaths              the material a review must cover
ui.reviewScopes.<ruleId>    a per-rule narrowing of it
```

Coverage is by containment — naming a directory covers what is inside it; naming a file inside a
required directory does not cover the directory. Reviewing more than required is not an error.

A policy that records an attestation and declares no subject for it is a configuration error at
exit 2. Freshness is checked over `reviewedAgainst.paths` and is path-scoped: work outside the
reviewed material never stales a review.

### 6.3 What makes an attestation invalid — exit 2, never a finding

```text
a rule id the catalog does not define
a missing reviewedAgainst block
a revision that is not a full 40-character commit SHA
a contentIdentity that is not the 32 hex characters the primitive produces
an attestation recorded with no declared review subject
```

An attestation on a rule the catalog does not make attestable is deliberately **not** in this list. It
is a policy error the run reports as `invalid-attestation` — a fact about a project's configuration,
observable alongside everything else, rather than a reason to produce no verdict at all.

## 7. Versioning

Three versions travel independently and mean different things:

- `tool.version` — the release of this framework.
- `standardVersion` — the framework version a project declares it is evaluated against.
- `schemaVersion` — the shape of the envelope itself. An adapter pins this.

A consumer pinning this repository should pin a commit sha rather than a tag. Tags are mutable; the
sha is the guarantee.

**`@at-root` in native CSS.** `@at-root` is Sass. A `.css` file that holds one is discarded by every browser, and the pinned Less (4.2.0) emits it unchanged as a native at-rule that every browser discards (probe: `@at-root { :focus { outline: none; } }` and `.p { @at-root .q:focus { } }` compile to themselves), so in `.css` and `.less` a rule under one (or an `@at-root <selector>` rule) is never a finding (the file-type boundary below records the opaque-directive reason). In `.scss`/`.sass` it is read as before.

**File-type boundary for `@at-root` (frozen, owner decision 2026-11-04).** Only `.scss` and `.sass` files interpret `@at-root`. Every other supported file type (`.css`, `.less`, and any file type not named here, which is read under the css grammar) treats `@at-root` as an ordinary at-rule outside the conditional group list, which is opaque: nothing under it contributes selector evidence, no rule under it produces a finding, and a rule that encloses one is not decided. This is one predicate over the file type (`interpretsAtRoot` on `grammarModeOf(extension)`), not a per-token exception: an at-rule with Sass-only selector semantics may be given meaning only by adding its file types to that same predicate. The reason recorded for such a rule is the opaque-directive reason.

**Owner rulings (2026-11-03), frozen.**
1. *Less emitted list.* When the pinned Less compiler (4.2.0) emits an ordinary selector list holding a member a browser discards (`> a`, from `> &`), the whole emitted list is unexaminable (`selectorSyntax`) and no sibling finding is allowed. E1 (a valid-but-unsupported member does not suppress a decided sibling) applies only when the source compiles and every relevant emitted member stays valid (narrowed by Rule L, 2026-11-04). The `g01383` case is pinned from the exact compiler output (`compilers/probe-r6-output.json`, `probe-r6b-output.json`) and the three-engine matrix.
2. *Sass compile failure.* When the pinned Dart Sass (1.77.8) rejects a `.scss`/`.sass` file, the whole file is unexaminable: no sibling in the list and no other rule in the file produces a finding, because no CSS is emitted. The reason is `compilerRejected`; the construct is not relabeled malformed when it is valid CSS. The detector models this for the forms pinned by probe: an empty `:is()`/`:where()` argument or member (`:is(,)`, `:where(.a,)`, `:where()`), a member that does not start like a selector (`:is(.a, 123)`), and a selector that is malformed under the grammar. A rule that is itself malformed keeps `selectorMalformed`. The same sources in `.css` and `.less` are not Sass; under Rule L they are still unexaminable, because they are outside G.

**Owner decisions (2026-11-04), frozen.** D1 adopt Rule L and G; D2 re-scope ST-09 (#45) and ST-08 (#43) to the allowlist, preserving their other criteria, with closure a separate audit; D3 P is `focus`, `focus-visible`, `focus-within`, `hover`, `active`, with `:not(` only through the `not` production; D4 `:is()`/`:where()` stay outside G; D5 classifier v15 frozen before fresh seeds; D6 the preserved ST-09 lineage continues and integrates main by a normal merge commit (no rebase, force-push, cherry-pick rewrite or history deletion). Not authorized: releases, tags, VERSION changes, dependencies, compiler execution at audit time, policy exceptions, branch deletion, changes to PR #42 or #44.
