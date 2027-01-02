/**
 * The plan breakdown states the figures its verification commands are expected to print. Those
 * figures went stale as the project grew (UIUX #54: scripts 18 vs 11, ADRs 18 vs 14, owner
 * decisions 8 vs 7, plan files 18 vs 17), and nothing noticed, because nothing re-measured them.
 *
 * This test re-measures the figures listed below (script count, ADR counts, owner-decision count,
 * plan-file counts, and the --evidence wording in the integration contract) and compares each with
 * the number the plan states, so drift in THOSE fails here instead of waiting for an audit. It does
 * not check the per-test-file "# → N pass" figures, the whole-suite "# → N pass" figure, the
 * fixture counts or the falsifier count in the plan files. Those were re-measured by hand, each by
 * running its own command, during the #54 correction rounds of PR 55, and nothing guards them, so
 * they can drift again. It reads the stated figure from the document, never from a constant
 * in this file: the plan is what is being held to account.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");

/** The figure a verification command's `# → N` comment states, found by a fragment of the command. */
function stated(rel, commandFragment) {
  const line = read(rel).split("\n").find((l) => l.includes(commandFragment));
  assert.ok(line, `${rel} no longer contains a verification line with "${commandFragment}"`);
  const match = line.match(/# → (\d+)/);
  assert.ok(match, `${rel}: "${commandFragment}" carries no stated figure`);
  return Number(match[1]);
}

const OVERVIEW = "artifacts/project-plan-breakdown/00-overview.md";

test("the plan's stated package.json script count matches package.json", () => {
  const actual = Object.keys(JSON.parse(read("package.json")).scripts).length;
  assert.equal(stated("artifacts/project-plan-breakdown/01-repo-skeleton-and-vendored-core.md", "Object.keys(p.scripts).length"), actual);
});

test("the plan's stated ADR counts match artifacts/adr", () => {
  const adrs = readdirSync(path.join(ROOT, "artifacts/adr")).filter((f) => f.endsWith(".md"));
  assert.equal(stated(OVERVIEW, "ls artifacts/adr/*.md | wc -l"), adrs.length);
  const withAlternatives = adrs.filter((f) => /^## Alternatives considered/m.test(read(`artifacts/adr/${f}`))).length;
  assert.equal(stated(OVERVIEW, "grep -c \"^## Alternatives considered\""), withAlternatives);
});

test("the plan's stated owner-decision count matches owner-decisions.md", () => {
  const actual = (read("artifacts/prompts/owner-decisions.md").match(/CONFIRMED_BY_OWNER \(2026-08-10\)/g) ?? []).length;
  assert.equal(stated(OVERVIEW, "grep -c \"CONFIRMED_BY_OWNER (2026-08-10)\""), actual);
});

test("the plan's stated plan-file count and verification-less count match the directory", () => {
  const files = readdirSync(path.join(ROOT, "artifacts/project-plan-breakdown")).filter((f) => f.endsWith(".md"));
  assert.equal(stated(OVERVIEW, "ls artifacts/project-plan-breakdown/*.md | wc -l"), files.length);
  const withoutVerification = files.filter((f) => /^\d\d-/.test(f) && !/^- \*\*Verification:\*\*/m.test(read(`artifacts/project-plan-breakdown/${f}`))).length;
  assert.equal(stated(OVERVIEW, "grep -L \"^- \\*\\*Verification:\\*\\*\""), withoutVerification);
});

test("the integration contract does not say --evidence is rejected, because validate ingests it", () => {
  const text = read("docs/integration-contract.md");
  assert.doesNotMatch(text, /`--evidence=<file>` is accepted by the parser and \*\*rejected at exit 2\*\*/);
  assert.match(text, /`--evidence=<file>`[^\n]*ingest/i, "the contract must say what validate does with --evidence");
});

test("the contract's claims about --evidence are what the commands do", () => {
  // Behaviour, not wording: run both commands the paragraph describes.
  const run = (...args) => spawnSync(process.execPath, ["scripts/uiux.mjs", ...args], { cwd: ROOT, encoding: "utf8" });
  const audit = run("audit", "--evidence=x");
  assert.equal(audit.status, 2);
  assert.match(audit.stderr, /audit reaches no verdict/);
  const validate = run("validate", "--evidence=definitely-missing-record.json");
  assert.equal(validate.status, 2);
  assert.match(validate.stderr, /no verdict was reached/);
  const text = read("docs/integration-contract.md");
  assert.match(text, /ends the run at exit 2 with no verdict/);
  assert.match(text, /`audit` reaches no verdict and rejects\s+`--evidence` at exit 2/);
});
