import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { parseReview, reviewSettings } from "../src/options.js";
import { reviewDiff } from "../src/diff.js";
import { inlineReview, runWorkflow, simplifyReview } from "../src/workflow.js";

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("the two review names can share sticky high/max and finding-limit preferences", async t => {
  const dir = await scratch(t);
  const read = raw => reviewSettings(dir, parseReview(raw));
  const defaults = await read("");
  assert.equal(defaults.effort, "medium");
  assert.equal(defaults.limit, undefined);
  // A bare /review reviews: it must not default to fixing or commenting.
  assert.equal(defaults.fix, false);
  assert.equal(defaults.comment, false);
  assert.equal(defaults.target, "");
  const explicit = await read("max --fix --max-findings=all 'file with spaces' --comment");
  assert.equal(explicit.target, "file with spaces");
  assert.equal(explicit.fix, true);
  assert.equal(explicit.comment, true);
  assert.equal((await read("")).effort, "max");
  assert.equal((await read("")).limit, "all");
  assert.equal((await read("--max-findings default")).limit, undefined);
  assert.equal((await read("high")).limit, undefined);
  assert.match(parseReview("--max-findings -1").notices[0], /positive integer/);
  assert.equal((await read("ultra")).effort, "max");
  assert.match(parseReview("ultra").notices[0], /Cloud review is unavailable/);
  assert.equal((await read("")).effort, "high");
});

test("Git targets include committed and working changes and keep path targets literal", async t => {
  const cwd = await scratch(t);
  const git = (...args) => execFileSync("git", ["-c","user.name=Fixture","-c","user.email=fixture@example.invalid","-c","commit.gpgsign=false", ...args], { cwd, stdio: "pipe" });
  git("init","-b","main");
  await writeFile(join(cwd, "a [1]"), "base\n");
  await writeFile(join(cwd, "b"), "untouched\n");
  git("add", ".");
  assert.match((await reviewDiff(cwd)).patch, /base/);
  git("commit","-m","base");
  git("switch","-c","feature");
  await writeFile(join(cwd,"a [1]"),"branch change\n");
  git("commit","-am","feature");
  await writeFile(join(cwd,"b"), "worktree only\n");
  assert.match((await reviewDiff(cwd)).patch, /worktree only/);
  const path = (await reviewDiff(cwd, "a [1]")).patch;
  assert.match(path, /branch change/);
  assert.doesNotMatch(path, /worktree only/);
  assert.match((await reviewDiff(cwd, "main")).patch, /branch change/);
  assert.match((await reviewDiff(cwd, "main...HEAD")).patch, /branch change/);
  await assert.rejects(reviewDiff(cwd, "--bad-ref"), /Unknown/);
});

const finding = id => ({ file: "x.js", line: id, summary: "issue " + id, failure_scenario: "case " + id });

test("max deduplicates before verifying and retains plausible and sweep-only findings", async () => {
  const stages = [];
  const result = await runWorkflow({ operation: "review", effort: "max", limit: "all" }, async (stage, task, accept) => {
    stages.push(stage);
    let value;
    if (stage === "Finder: callers") value = [finding(1), finding(2)];
    else if (stage === "Finder: diff scan") value = [finding(1)];
    else if (stage.startsWith("Finder:")) value = [];
    else if (stage === "Gap sweep") value = [finding(3)];
    else if (stage.startsWith("Verify:")) value = { verdict: stage.endsWith(":1") ? "plausible" : "refuted", reason: "checked callers" };
    else if (stage === "Deduplicate") value = stages.filter(s => s === stage).length === 1 ? [[0,1],[2]] : [[0],[1]];
    const accepted = accept(value);
    assert.ok(accepted, stage + ": " + task.slice(0, 45));
    return accepted;
  });
  assert.equal(stages.filter(s => s.startsWith("Finder:")).length, 10);
  assert.equal(stages.filter(s => s.startsWith("Verify:")).length, 2);
  assert.deepEqual(result.findings.map(row => row.line), [1, 3]);
  assert.equal(result.findings[0].verdict, "plausible");
  assert.deepEqual(result.coverage.failedStages, []);
});

test("high uses one reviewer, simplify starts four independent reviewers", async () => {
  const seen = [];
  const ask = async (stage, prompt) => {
    seen.push({ stage, prompt });
    return [];
  };
  await runWorkflow({ operation: "review", effort: "high", limit: 10 }, ask);
  assert.deepEqual(seen.splice(0).map(item => item.stage), ["Review"]);
  await runWorkflow({ operation: "simplify", limit: 10 }, ask);
  assert.deepEqual(seen.map(item => item.stage), ["Finder: reuse", "Finder: simplification", "Finder: efficiency", "Finder: altitude"]);
  for (const { prompt } of seen) assert.match(prompt, /is in this task as `Patch`/);
  for (const prompt of [inlineReview({ operation: "simplify" }), simplifyReview("", false)]) {
    assert.deepEqual(Array.from(prompt.matchAll(/^### (.+)$/gm), match => match[1]), ["Reuse", "Simplification", "Efficiency", "Altitude"]);
  }
});
