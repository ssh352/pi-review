// The prose report renderer is upstream's `qt` (chunk-00828.js:1372-1402): a
// numbered `` `file:line`: summary `` list under an "N findings, most severe
// first" heading, the scenario as a "Failure scenario:" paragraph. Upstream's
// recovery schema has no verdict field, so no verdict label is ever rendered.
import assert from "node:assert/strict";
import test from "node:test";
import { formatFindings } from "../src/parse.js";

const row = (file, line, summary, scenario) => ({ file, line, summary, failure_scenario: scenario });

test("the prose report renders upstream's numbered form", () => {
  const text = formatFindings([
    row("src/a.js", 12, "Guard removed.", "A null ends up dereferenced."),
    row("src/b.js", null, "Duplicate read.", "The same file is parsed twice."),
  ]);
  assert.equal(text,
    "2 findings, most severe first:\n\n" +
    "1. `src/a.js:12`: Guard removed.\n\n   Failure scenario: A null ends up dereferenced.\n\n" +
    "2. `src/b.js`: Duplicate read.\n\n   Failure scenario: The same file is parsed twice.");
});

test("a single finding has no severity suffix, and an empty review says so", () => {
  assert.equal(formatFindings([row("src/a.js", 3, "Off by one.", undefined)]), "1 finding:\n\n1. `src/a.js:3`: Off by one.");
  assert.equal(formatFindings([]), "No findings.");
});

test("a verdict or outcome is never rendered as a label", () => {
  const text = formatFindings([{ ...row("src/a.js", 1, "Off by one.", undefined), verdict: "refuted", outcome: "skipped" }]);
  assert.doesNotMatch(text, /refuted|skipped|\(/);
  assert.equal(text, "1 finding:\n\n1. `src/a.js:1`: Off by one.");
});

// The recovery schema `_s` allows `line: number | string`, and upstream
// interpolates it raw, so both print unchanged (the only place the type is
// observable is 0 — see below) and the continuation indent follows the number.
test("a string line prints as given, and a multi-line summary keeps the number indent", () => {
  const text = formatFindings([row("src/a.js", "12", "Two things:\nthe guard, and the cast.", undefined)]);
  assert.equal(text, "1 finding:\n\n1. `src/a.js:12`: Two things:\n   the guard, and the cast.");
});

// Upstream `qt` tests the line for truthiness (`Y.line ? … : Y.file`), so the
// only observable number/string difference is 0, which drops the location.
test("a zero line prints the file alone, a string zero keeps it", () => {
  assert.equal(formatFindings([row("src/a.js", 0, "Zero.", undefined)]), "1 finding:\n\n1. `src/a.js`: Zero.");
  assert.equal(formatFindings([row("src/a.js", "0", "Zero.", undefined)]), "1 finding:\n\n1. `src/a.js:0`: Zero.");
});

// The continuation indent is the width of the entry's own number, so entries
// past 9 are indented one column wider.
test("two-digit numbering widens the continuation indent", () => {
  const rows = Array.from({ length: 10 }, (unused, i) => row("src/a.js", i + 1, "Line\ncontinued.", undefined));
  const text = formatFindings(rows);
  assert.match(text, /^10 findings, most severe first:\n\n/);
  assert.ok(text.includes("\n10. `src/a.js:10`: Line\n    continued."), "10. is indented four spaces");
  assert.ok(text.includes("\n9. `src/a.js:9`: Line\n   continued."), "9. is indented three spaces");
});
