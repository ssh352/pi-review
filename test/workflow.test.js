import assert from "node:assert/strict";
import test from "node:test";
import { findingsFrom, forkReport, groupsFrom, parseJsonLoose, verdictFrom } from "../src/parse.js";
import { foregroundReview, inlineReview, runWorkflow, simplifyReview } from "../src/workflow.js";

test("forked text reports keep narrative and every requested finding", () => {
  const rows = Array.from({ length: 40 }, (_, i) => ({ file: "a", line: i + 1, summary: "Issue " + i }));
  const report = forkReport("Single-pass review.\n```json\n" + JSON.stringify(rows) + "\n```\nFinished.");
  assert.equal(report.findings.length, 40);
  assert.match(report.text, /^Single-pass review\./);
  assert.match(report.text, /40\. `a:40`: Issue 39\nFinished\.$/);
  assert.equal(forkReport("(none)").text, "(none)");
  assert.equal(forkReport("[]").text, "No findings.");
});

test("fork report preserves ranges and leaves a malformed array or fence intact", () => {
  const row = { file: "x", line: "14–19", summary: "Lost range", failure_scenario: null };
  const report = forkReport(JSON.stringify([row]));
  assert.deepEqual(report.findings, [row]);
  assert.equal(report.text, "1 finding:\n\n1. `x:14–19`: Lost range");
  for (const invalid of [[row, { file: "y" }], [row, { ...row, line: true }], [{ ...row, failure_scenario: [] }], { findings: [row] }]) {
    const raw = JSON.stringify(invalid);
    for (const answer of [raw, "Check:\n```json\n" + raw + "\n```"]) {
      assert.deepEqual(forkReport(answer), { text: answer, findings: undefined });
    }
  }
});

test("parseJsonLoose reads a bare array, a fenced block, an upper-case fence, and a trailing array", () => {
  assert.deepEqual(parseJsonLoose('[{"file":"a.ts"}]'), [{ file: "a.ts" }]);
  assert.deepEqual(parseJsonLoose('Here you go:\n```json\n[{"file":"b.ts"}]\n```\n'), [{ file: "b.ts" }]);
  // Upstream Ts carries the `i` flag, so ```JSON is the same fence.
  assert.deepEqual(parseJsonLoose('```JSON\n[{"file":"d.ts"}]\n```'), [{ file: "d.ts" }]);
  assert.deepEqual(parseJsonLoose('Findings:\n[{"file":"c.ts"}]\nDone.'), [{ file: "c.ts" }]);
  assert.equal(parseJsonLoose("I found nothing wrong."), undefined);
});

test("findingsFrom repairs loose rows instead of voiding the batch", () => {
  const rows = [
    { file: "src/a.ts", line: "180-186", summary: "off-by-one", evidence: "e" },
    { file: "src/b.ts", summary: "no line given" },
    { file: "", summary: "no file", failure_scenario: "f" },
    "not a row",
  ];
  assert.deepEqual(findingsFrom(rows), [
    { file: "src/a.ts", line: 180, summary: "off-by-one", failure_scenario: "e" },
    { file: "src/b.ts", line: null, summary: "no line given", failure_scenario: "" },
  ]);
  assert.deepEqual(findingsFrom([]), []);
  assert.deepEqual(findingsFrom({ findings: [{ file: "x.ts", summary: "s", failure_scenario: "f" }] }), [
    { file: "x.ts", line: null, summary: "s", failure_scenario: "f" },
  ]);
  assert.equal(findingsFrom([{ summary: "no file" }]), undefined, "garbage retries instead of reporting clean");
});

test("findingsFrom keeps the report fields the output contract asks for", () => {
  const [finding] = findingsFrom({
    findings: [{
      file: "src/a.ts", line: 12, summary: "s", failure_scenario: "f",
      short_summary: "x".repeat(80), category: "correctness", verdict: "PLAUSIBLE", outcome: "skipped",
    }],
  });
  assert.equal(finding.short_summary.length, 60);
  assert.equal(finding.category, "correctness");
  assert.equal(finding.verdict, "plausible");
  assert.equal(finding.outcome, "skipped");
  assert.equal(finding.severity, undefined);
});

test("verdictFrom reads a refutation as a refutation", () => {
  assert.deepEqual(verdictFrom({ verdict: "CONFIRMED", reason: "r" }), { verdict: "confirmed", reason: "r" });
  assert.deepEqual(verdictFrom("REFUTED"), { verdict: "refuted", reason: "" });
  assert.deepEqual(verdictFrom("REFUTED — could not be confirmed; the caller is unreachable"), { verdict: "refuted", reason: "" });
  assert.deepEqual(verdictFrom({ reason: "not confirmed; no guard is missing here" }), { verdict: "refuted", reason: "not confirmed; no guard is missing here" });
  assert.deepEqual(verdictFrom("PLAUSIBLE: depends on a cold cache"), { verdict: "plausible", reason: "" });
  assert.equal(verdictFrom("no idea"), undefined);
});

test("groupsFrom appends the indices the model forgot", () => {
  assert.deepEqual(groupsFrom([[0, 1], [0, 5], "x"], 3), [[0, 1], [2]]);
});

const CATEGORY = {
  "diff scan": "correctness",
  "removed behavior": "correctness",
  callers: "correctness",
  "language pitfalls": "correctness",
  wrappers: "correctness",
  reuse: "reuse",
  simplification: "simplification",
  efficiency: "efficiency",
  altitude: "altitude",
  conventions: "conventions",
};

const row = (angle, index) => ({
  file: "src/" + angle.replace(/\s+/g, "-") + index + ".ts",
  line: index + 1,
  summary: "defect " + angle,
  failure_scenario: "input -> wrong output",
  category: CATEGORY[angle],
});

function fakeAsk({ fail = [], findings = 1, sweep = 0, prompts = [] } = {}) {
  return async (stage, prompt, accept = () => true) => {
    prompts.push({ stage, prompt });
    if (fail.some(name => stage === name || stage.startsWith(name))) {
      throw Object.assign(new Error(stage + " did not return a valid review result after a retry."), { lastText: "raw prose about " + stage });
    }
    let raw;
    if (stage.startsWith("Finder: ")) raw = Array.from({ length: findings }, (_, i) => row(stage.slice(8), i));
    else if (stage === "Review") raw = Array.from({ length: findings }, (_, i) => row("diff scan", i));
    else if (stage === "Review pass") raw = Array.from({ length: findings }, (_, i) => row("diff scan", i));
    else if (stage === "Gap sweep") raw = Array.from({ length: sweep }, (_, i) => ({ ...row("diff scan", i), file: "src/sweep" + i + ".ts", category: undefined }));
    else if (stage === "Deduplicate") raw = JSON.parse(prompt.slice(prompt.lastIndexOf("\n") + 1)).map((_, i) => [i]);
    else raw = { verdict: "CONFIRMED", reason: "r" };
    const accepted = accept(raw);
    if (accepted === undefined) throw new Error("stage rejected");
    return accepted === true ? raw : accepted;
  };
}

test("one failed finder keeps the other angles' findings", async () => {
  const result = await runWorkflow({ operation: "review", effort: "max", limit: 15 }, fakeAsk({ fail: ["Finder: language pitfalls"] }));
  assert.equal(result.findings.length, 9, "findings survive a failed stage");
  assert.equal(result.coverage.failedStages.length, 1);
  assert.match(result.coverage.failedStages[0], /^Finder: language pitfalls — /);
});

test("a failed verify stage keeps the finding as unverified", async () => {
  const result = await runWorkflow({ operation: "review", effort: "max", limit: 15 }, fakeAsk({ fail: ["Verify:"] }));
  assert.ok(result.findings.every(item => item.verdict === "plausible"));
  // Upstream reports only CONFIRMED | PLAUSIBLE, so there is no pi-only field here.
  assert.ok(result.findings.every(item => item.verification === undefined));
  assert.ok(result.coverage.failedStages.some(entry => entry.startsWith("Verify: ")));
});

test("all finders failing still returns prose instead of nothing", async () => {
  const fail = ["Finder: diff scan", "Finder: removed behavior", "Finder: callers", "Finder: reuse", "Finder: simplification",
    "Finder: efficiency", "Finder: altitude", "Finder: conventions", "Finder: language pitfalls", "Finder: wrappers"];
  const result = await runWorkflow({ operation: "review", effort: "max", limit: 15 }, fakeAsk({ fail }));
  assert.deepEqual(result.findings, []);
  assert.equal(result.coverage.failedStages.length, 10);
  assert.match(result.coverage.narrative, /raw prose/);
});

test("high effort degrades to a narrative when its single stage fails", async () => {
  const result = await runWorkflow({ operation: "review", effort: "high", limit: 10 }, fakeAsk({ fail: ["Review"] }));
  assert.deepEqual(result.findings, []);
  assert.match(result.coverage.narrative, /Review/);
});

test("a clean review is not reported as degraded", async () => {
  const result = await runWorkflow({ operation: "review", effort: "max", limit: 15 }, fakeAsk({ findings: 0 }));
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.coverage.failedStages, []);
  assert.equal(result.coverage.deduplicated, true);
  assert.equal(result.coverage.narrative, "");
});

test("the cap keeps correctness ahead of cleanup", async () => {
  const result = await runWorkflow({ operation: "review", effort: "max", limit: 1 }, fakeAsk());
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].category, "correctness");
});

test("ten empty finders leave the final sweep free to find a defect", async () => {
  const prompts = [];
  const result = await runWorkflow({ operation: "review", effort: "max", limit: 1 }, fakeAsk({ findings: 0, sweep: 1, prompts }));
  assert.equal(prompts.filter(({ stage }) => stage.startsWith("Finder: ")).length, 10);
  assert.equal(prompts.length, 11);
  assert.equal(prompts.at(-1).stage, "Gap sweep");
  assert.deepEqual(result.findings.map(item => item.file), ["src/sweep0.ts"]);
});

test("finder and sweep budgets survive a final limit of one", async () => {
  for (const [cell, budget] of [["max", 8], ["medium", 6]]) {
    const prompts = [];
    const otherwise = fakeAsk({ findings: 0, prompts });
    const ask = (stage, prompt, accept) => {
      if (stage === "Finder: diff scan") {
        prompts.push({ stage, prompt });
        return accept([row("diff scan", 0), row("diff scan", 1)]);
      }
      if (stage === "Verify: src/diff-scan0.ts:1") return accept({ verdict: "REFUTED", reason: "Handled" });
      return otherwise(stage, prompt, accept);
    };
    const result = await runWorkflow({ operation: "review", cell, effort: cell, limit: 1 }, ask);
    assert.deepEqual(result.findings.map(item => item.file), ["src/diff-scan1.ts"]);
    const collectors = prompts.filter(({ stage }) => stage.startsWith("Finder:") || stage === "Gap sweep");
    assert.equal(collectors.length, cell === "max" ? 11 : 8);
    for (const { prompt } of collectors) assert.ok(prompt.includes("at most " + budget + " entries"));
  }
});

test("custom categories keep their source priority through deduplication, verification and sweep", async () => {
  for (const useSweep of [false, true]) {
    const otherwise = fakeAsk({ findings: 0 });
    const bug = { ...row("diff scan", 0), category: "data-loss" };
    const cleanup = { ...row("reuse", 0), category: "duplicate-helper" };
    const ask = (stage, prompt, accept) => {
      if (stage === "Finder: reuse") return accept([cleanup]);
      if (stage === (useSweep ? "Gap sweep" : "Finder: diff scan")) return accept([bug]);
      if (stage === "Deduplicate") {
        const rows = JSON.parse(prompt.slice(prompt.lastIndexOf("\n") + 1));
        const groups = [cleanup, bug].map(item => [rows.findIndex(candidate => candidate.file === item.file)]);
        return accept(useSweep ? { groups, categories: { [groups[1][0]]: "correctness" } } : groups);
      }
      return otherwise(stage, prompt, accept);
    };
    const result = await runWorkflow({ operation: "review", effort: "max", limit: 1 }, ask);
    assert.equal(result.findings[0].category, "data-loss");
    assert.equal(result.findings[0].file, bug.file);
    assert.ok(!("rank" in result.findings[0]));
    assert.deepEqual(result.coverage.failedStages, []);
  }
});

test("an efficiency sweep with a specific slug cannot displace a confirmed correctness finding", async () => {
  const otherwise = fakeAsk({ findings: 0 });
  const ask = (stage, prompt, accept) => {
    if (stage === "Finder: diff scan") return accept([row("diff scan", 0)]);
    if (stage === "Gap sweep") return accept([{ ...row("efficiency", 0), category: "redundant-io" }]);
    if (stage === "Deduplicate") {
      assert.ok(prompt.includes('Classify each of these indices by the actual finding: 1.'));
      assert.equal(accept([[1], [0]]), undefined);
      return accept({ groups: [[1], [0]], categories: { 1: "efficiency" } });
    }
    return otherwise(stage, prompt, accept);
  };
  const result = await runWorkflow({ operation: "review", effort: "max", limit: 1 }, ask);
  assert.equal(result.findings[0].file, row("diff scan", 0).file);
  assert.deepEqual(result.coverage.failedStages, []);
});

test("merging a duplicate sweep description preserves the independent verifier's vote", async () => {
  const otherwise = fakeAsk({ findings: 0 });
  const ask = (stage, prompt, accept) => {
    if (stage === "Finder: diff scan") return accept([row("diff scan", 0)]);
    if (stage === "Gap sweep") return accept([{ ...row("diff scan", 0), summary: "A more precise description" }]);
    if (stage === "Deduplicate") return accept([[1, 0]]);
    return otherwise(stage, prompt, accept);
  };
  const result = await runWorkflow({ operation: "review", effort: "max", limit: 1 }, ask);
  assert.equal(result.findings[0].summary, "A more precise description");
  assert.equal(result.findings[0].verdict, "confirmed");
});

test("inline stages preserve the model's severity order for a specific category", async () => {
  const rows = [{ ...row("diff scan", 0), category: "data-loss" }, row("reuse", 0), row("diff scan", 1)];
  const result = await runWorkflow({ operation: "review", effort: "high", limit: 2 }, (_stage, _prompt, accept) => accept(rows));
  assert.deepEqual(result.findings.map(item => item.category), ["data-loss", "correctness"]);
});

test("a failed finder cannot promote an uncategorized cleanup above a sweep bug", async () => {
  const otherwise = fakeAsk({ fail: ["Finder: diff scan"], findings: 0, sweep: 1 });
  const ask = (stage, prompt, accept) => stage === "Finder: reuse"
    ? accept([{ ...row("reuse", 0), category: undefined }]) : otherwise(stage, prompt, accept);
  const result = await runWorkflow({ operation: "review", effort: "max", limit: 1 }, ask);
  assert.equal(result.coverage.failedStages.length, 1);
  assert.deepEqual(result.findings.map(item => item.file), ["src/sweep0.ts"]);
});

test("simplify returns cleanup findings and honours the limit", async () => {
  const result = await runWorkflow({ operation: "simplify", effort: "high", limit: 2 }, fakeAsk({ findings: 3 }));
  assert.equal(result.findings.length, 2);
  assert.equal(result.coverage.failedStages.length, 0);
});

test("a user cancellation is not reported as a degraded review", async () => {
  let aborted = false;
  const ask = async stage => {
    aborted = true;
    throw new Error(stage + " cancelled");
  };
  await assert.rejects(runWorkflow({ operation: "review", effort: "max", limit: 5 }, ask, () => aborted), /cancelled/);
});

test("the review prompts include Pi's project instructions and report contract", async () => {
  const maxPrompts = [];
  await runWorkflow({ operation: "review", effort: "max", limit: 15 }, fakeAsk({ prompts: maxPrompts }));
  const finder = maxPrompts.find(item => item.stage === "Finder: diff scan").prompt;
  assert.match(finder, /### Angle A/, "the finder gets one upstream angle");
  assert.match(finder, /Correctness bugs always outrank/);
  assert.equal((finder.match(/### Angle /g) || []).length, 1, "a finder carries exactly one angle");
  assert.match(maxPrompts.find(item => item.stage.startsWith("Verify: ")).prompt, /PLAUSIBLE/);
  assert.match(maxPrompts.find(item => item.stage === "Gap sweep").prompt, /up to 8 additional candidates/);
  const conventions = maxPrompts.find(item => item.stage === "Finder: conventions").prompt;
  assert.match(conventions, /Find the AGENTS\.md files that govern the changed code/);
  assert.match(conventions, /AGENTS\.override\.md wins a conflict with AGENTS\.md/);

  const highPrompts = [];
  await runWorkflow({ operation: "review", effort: "high", limit: 10 }, fakeAsk({ prompts: highPrompts }));
  assert.match(highPrompts[0].prompt, /8 independent finder angles/);
  assert.match(highPrompts[0].prompt, /short_summary/);
  assert.doesNotMatch(highPrompts[0].prompt, /## Phase 2 — Verify/);
});

// ---- the cell table picks the topology (Ks) ----

test("low cells run one diff pass and never verify", async () => {
  for (const effort of ["low"]) {
    const prompts = [];
    const result = await runWorkflow({ operation: "review", effort, limit: 4 }, fakeAsk({ prompts, findings: 6 }));
    assert.deepEqual(prompts.map(item => item.stage), ["Review pass"], effort + " is a single pass");
    assert.match(prompts[0].prompt, /1 diff pass/);
    assert.doesNotMatch(prompts[0].prompt, /## Phase 2/);
    assert.equal(result.findings.length, 4, effort + " honours its cap");
  }
  // o5-bmin: the minimal prompt, still one stage.
  const minimal = [];
  await runWorkflow({ operation: "review", effort: "high", limit: 15, cell: "o5-bmin" }, fakeAsk({ prompts: minimal }));
  assert.deepEqual(minimal.map(item => item.stage), ["Review"]);
  assert.match(minimal[0].prompt, /minimal prompt/);
});

test("the eight-angle inline recipe deduplicates without verification", async () => {
  const prompts = [];
  await runWorkflow({ operation: "review", effort: "medium", limit: 8, cell: "o48-med-v1" }, fakeAsk({ prompts }));
  assert.deepEqual(prompts.map(item => item.stage), ["Review"]);
  assert.match(prompts[0].prompt, /8 inline angles/);
  assert.match(prompts[0].prompt, /Dedup only \(no verify\)/);
});

test("the eight-angle fan-out recipes verify findings", async () => {
  const medium = [];
  await runWorkflow({ operation: "review", effort: "medium", limit: 8, cell: "medium" }, fakeAsk({ prompts: medium }));
  assert.equal(medium.filter(item => item.stage.startsWith("Finder: ")).length, 8);
  assert.ok(medium.some(item => item.stage.startsWith("Verify: ")), "medium verifies");
  assert.ok(!medium.some(item => item.stage === "Gap sweep"), "medium does not sweep");
  assert.match(medium.find(item => item.stage.startsWith("Verify: ")).prompt, /\*\*REFUTED\*\*/);
  assert.doesNotMatch(medium.find(item => item.stage.startsWith("Verify: ")).prompt, /PLAUSIBLE by default/);

  const high = [];
  await runWorkflow({ operation: "review", effort: "high", limit: 10, cell: "high" }, fakeAsk({ prompts: high }));
  const verifier = high.find(item => item.stage.startsWith("Verify: ")).prompt;
  assert.match(verifier, /\*\*PLAUSIBLE by default\*\*/, "high uses the recall-biased doctrine");
  assert.match(verifier, /PLAUSIBLE by default/);
});

test("the xhigh cell sweeps, and so does max", async () => {
  const prompts = [];
  await runWorkflow({ operation: "review", effort: "xhigh", limit: 15, cell: "xhigh" }, fakeAsk({ prompts }));
  assert.equal(prompts.filter(item => item.stage.startsWith("Finder: ")).length, 10);
  assert.ok(prompts.some(item => item.stage === "Gap sweep"));
  assert.match(prompts.find(item => item.stage.startsWith("Verify: ")).prompt, /Do NOT drop on uncertainty/);
});

test("an unknown cell falls back to the default high cell", async () => {
  const prompts = [];
  await runWorkflow({ operation: "review", effort: "high", limit: 10, cell: "not-a-cell" }, fakeAsk({ prompts }));
  assert.deepEqual(prompts.map(item => item.stage), ["Review"]);
  assert.match(prompts[0].prompt, /8 inline angles/);
});

// Upstream keeps the "Pass every candidate …" paragraph in no/io and mo, and
// omits it from ro (xhigh/max) and Bs (the inline sweep) — chunk-00828.js:1298,
// :1410, :1440, :1470. The asymmetry is upstream's, so it is pinned here.
test("the candidate-rules paragraph appears exactly where upstream has it", () => {
  const present = /half-believed/;
  for (const [cell, cap] of [["medium", 8], ["high", 10]]) {
    assert.match(foregroundReview(cell, cap, { subagents: true, typed: true }), present, cell);
  }
  for (const [cell, cap] of [["xhigh", 15], ["max", 15]]) {
    assert.doesNotMatch(foregroundReview(cell, cap, { subagents: true, typed: true }), present, cell);
  }
  for (const [cell, cap] of [["o48-med-v1", 8], ["o48-high-v1", 10]]) {
    assert.match(foregroundReview(cell, cap, { subagents: false, typed: false }), present, cell);
  }
  assert.doesNotMatch(foregroundReview("o48-xhigh-v1", 15, { subagents: false, typed: false }), present);
});

// /simplify is upstream `dr` / `cr` (chunk-00828.js:4183, :4213).
test("/simplify carries upstream's recipe in both modes", () => {
  const fanout = simplifyReview("src/app.js", true);
  assert.match(fanout, /^Review target: `src\/app\.js`\n\n`\/simplify → 4 cleanup agents in parallel → apply the fixes`/);
  assert.match(fanout, /You are improving the quality of the changed code, not hunting for bugs\./);
  assert.match(fanout, /Launch \*\*4 independent review agents\*\* via the subagent tool, all in a\nsingle message so they run concurrently\./);
  assert.match(fanout, /Each returns its findings with `file`, `line`, a\none-line `summary`, and the concrete cost \(what is duplicated, wasted, or\nharder to maintain\)\./);
  assert.match(fanout, /Skip any finding whose\nfix would change intended behavior, require changes well outside the reviewed\ndiff, or that you judge to be a false positive — note the skip rather than\narguing with it\./);
  assert.doesNotMatch(fanout, /subagent tool unavailable/);

  const inline = simplifyReview("", false);
  assert.match(inline, /single-pass inline cleanup/);
  assert.match(inline, /do not skip an angle for lack of fan-out/);
  assert.match(inline, /State clearly in your summary that this was a single-pass\nreview done without the subagent tool, not the full 4-agent\nfan-out/);
  assert.doesNotMatch(inline, /Launch \*\*4 independent review agents\*\*/);
});

// An omitted limit falls back to the cell cap (upstream's parameter defaults)
// instead of interpolating NaN into the prompt.
test("an inline review without a limit states a real number", () => {
  for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
    const prompt = inlineReview({ operation: "review", effort });
    assert.doesNotMatch(prompt, /NaN/, effort);
  }
});
