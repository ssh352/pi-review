import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { parseReview, reviewSettings } from "../src/options.js";
import { reviewDiff } from "../src/diff.js";
import { runWorkflow } from "../src/workflow.js";

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("the two review names can share sticky high/max and finding-limit preferences", async t => {
  const dir = await scratch(t);
  const read = raw => reviewSettings(dir, parseReview(raw));
  assert.deepEqual(await read(""), { effort: "high", limit: 10, target: "", fix: false, comment: false });
  assert.equal((await read("max --fix --max-findings=all 'file with spaces' --comment")).target, "file with spaces");
  assert.equal((await read("")).effort, "max");
  assert.equal((await read("")).limit, "all");
  assert.equal((await read("--max-findings default")).limit, 15);
  assert.equal((await read("high")).limit, 10);
  assert.throws(() => parseReview("--max-findings -1"), /positive integer/);
  assert.throws(() => parseReview("ultra"), /high or max/);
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

const finding = (id, severity = 2) => ({ file: "x.js", line: id, summary: "issue " + id, evidence: "case " + id, severity });

test("max deduplicates before verifying and retains plausible and sweep-only findings", async () => {
  const stages = [];
  const result = await runWorkflow({ operation: "review", effort: "max", limit: "all" }, async (stage, task, valid) => {
    stages.push(stage);
    let value;
    if (stage === "Finder: callers") value = [finding(1), finding(2)];
    else if (stage === "Finder: changed lines") value = [finding(1)];
    else if (stage.startsWith("Finder:")) value = [];
    else if (stage === "Gap sweep") value = [finding(3, 1)];
    else if (stage.startsWith("Verify:")) value = { verdict: stage.endsWith(":1") ? "plausible" : "refuted", reason: "checked callers" };
    else if (stage === "Deduplicate") value = stages.filter(s => s === stage).length === 1 ? [[0,1],[2]] : [[0],[1]];
    assert.ok(valid(value), stage + ": " + task.slice(0,45));
    return value;
  });
  assert.equal(stages.filter(s => s.startsWith("Finder:")).length, 10);
  assert.equal(stages.filter(s => s.startsWith("Verify:")).length, 2);
  assert.deepEqual(result.map(row => row.line), [3,1]);
  assert.equal(result[1].verdict, "plausible");
});

test("high uses one reviewer, simplify starts four independent reviewers", async () => {
  const seen = [];
  const ask = async stage => { seen.push(stage); return []; };
  await runWorkflow({ operation: "review", effort: "high", limit: 10 }, ask);
  assert.deepEqual(seen.splice(0), ["High review"]);
  await runWorkflow({ operation: "simplify" }, ask);
  assert.equal(seen.length, 4);
  assert.ok(seen.every(stage => stage.startsWith("Finder:")));
});
