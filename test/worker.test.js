import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { forkReviewer, makeReviewer, reviewerProgress, reviewerReadTools } from "../src/worker.js";
import { runWorkflow } from "../src/workflow.js";

test("reviewers respect native grep permissions and never retry a denied search through bash", async () => {
  const tools = ["read", "edit", "write"].map(name => ({ name }));
  assert.deepEqual(reviewerReadTools({ tools }).map(tool => tool.name), ["read"]);
  assert.deepEqual(reviewerReadTools({ tools: [{ name: "grep" }] }).map(tool => tool.name), ["grep"]);
  const signal = new AbortController().signal;
  const args = { pattern: "a|b", glob: "*.ts" };
  const calls = [];
  const available = reviewerReadTools({
    tools: [...tools, { name: "grep" }, { name: "bash" }],
    async executeTool(...call) {
      calls.push(call);
      return { result: { content: [{ type: "text", text: "Denied" }] }, isError: true };
    },
  });
  assert.deepEqual(available.map(tool => tool.name), ["read", "grep", "read_review_git"]);
  const result = await available.find(tool => tool.name === "grep").execute("id", args, signal);
  assert.equal(result.isError, true);
  const git = available.find(tool => tool.name === "read_review_git");
  await assert.rejects(git.execute("id", { action: "search", path: "index.ts" }), /Use grep/);
  assert.deepEqual(calls, [["grep", args, { signal }]]);
});

for (const engine of ["rg", "grep"]) test(`review search via bash with ${engine}`, async t => {
  const cwd = mkdtempSync(join(tmpdir(), "review-grep-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const bin = join(cwd, "bin");
  mkdirSync(bin);
  for (const name of ["awk", "git", "grep", ...(engine === "rg" ? ["rg"] : [])]) {
    const tool = spawnSync("bash", ["-c", "command -v " + name], { encoding: "utf8" });
    if (tool.status && name === "rg") return t.skip("ripgrep unavailable");
    symlinkSync(tool.stdout.trim(), join(bin, name));
  }
  execFileSync("git", ["init", "-q"], { cwd });
  writeFileSync(join(cwd, ".gitignore"), "node_modules/\n");
  writeFileSync(join(cwd, "index.ts"), "ui_prompt_start\n");
  const dir = "node_modules/sdk's types";
  const file = dir + "/types.d.ts";
  mkdirSync(join(cwd, dir), { recursive: true });
  writeFileSync(join(cwd, file), "isIdle\n-It's $(echo literal)\n");
  const tools = reviewerReadTools({
    tools: [{ name: "bash" }],
    async executeTool(name, { command }) {
      assert.equal(name, "bash");
      const run = spawnSync("/bin/bash", ["-c", command], { cwd, env: { PATH: bin }, encoding: "utf8" });
      return { result: { content: [{ type: "text", text: run.stdout + run.stderr }] }, isError: run.status !== 0 };
    },
  });
  const grep = tools.find(tool => tool.name === "grep");
  const search = async args => {
    const result = await grep.execute("id", args);
    assert.equal(result.isError, false, result.content[0].text);
    return result.content[0].text;
  };
  const pattern = "ui_prompt_start|isIdle";
  const root = await search({ pattern });
  assert.match(root, /index.ts:1:ui_prompt_start/);
  assert.doesNotMatch(root, /isIdle/);
  for (const path of [dir, file]) assert.match(await search({ path, pattern }), /types.d.ts:1:isIdle/);
  assert.match(await search({ path: file, pattern: "-it's $(echo literal)", literal: true, ignoreCase: true }), /:2:-It's/);
  assert.match(await search({ pattern, literal: true }), /No matches found/);
  assert.equal((await grep.execute("id", { pattern: "[", path: file })).isError, true);
  assert.equal((await grep.execute("id", { pattern, path: "does-not-exist" })).isError, true);
  writeFileSync(join(cwd, "large"), ("needle" + "x".repeat(1000) + "\n").repeat(110));
  const output = await search({ pattern: "needle" });
  assert.equal(output.match(/needle/g).length, 100);
  assert.match(output, /truncated/);
  assert.match(output, /100 match limit/);
});

for (const [stopReason, status, expected] of [
  ["error", "Failed", "API Error: provider rejected"],
  ["length", "Failed", "API Error: The review response reached the output token limit after three continuations."],
  ["stop", "Done", "API Error: quoted in a successful report"],
]) {
  test(`lead stop reason ${stopReason} reports ${status} and preserves the answer`, async () => {
    let calls = 0, update, rows;
    const ctx = {
      tools: [], sessionManager: SessionManager.inMemory(),
      model: { provider: "fixture", api: "fixture", id: "review" },
      modelRegistry: {
        async streamSimple() {
          calls++;
          const stream = createAssistantMessageEventStream();
          const content = [{ type: "text", text: stopReason === "stop" ? expected : "partial" }];
          const message = { role: "assistant", content, stopReason };
          stream.push(stopReason === "error"
            ? { type: "error", reason: stopReason, error: { ...message, errorMessage: "provider rejected" } }
            : { type: "done", reason: stopReason, message });
          stream.end();
          return stream;
        },
      },
    };
    const progress = reviewerProgress(value => { update = value; }, frame => { rows = frame; });
    const ask = forkReviewer(ctx, { patch: "+change" }, "high", new AbortController().signal, progress, {});
    assert.equal(await ask("Review", "Inspect the patch."), expected);
    assert.equal(calls, stopReason === "length" ? 4 : 1);
    assert.equal(rows[0].result, expected);
    assert.equal(rows[0].status, status);
    assert.ok(update.content[0].text.includes(" · " + status));
    assert.ok(update.details.expanded.includes(" · " + status));
  });
}

// Use the real Agent tool loop. The fixture lead delegates one batch and
// captures the tool results it receives before returning its report.
async function review(sessionManager, count, work, signal = new AbortController().signal) {
  const errors = [];
  let results;
  const model = { provider: "fixture", api: "fixture", id: "review" };
  const modelRegistry = {
    async streamSimple(_model, { messages }, options) {
      const last = messages.at(-1);
      let content = [{ type: "text", text: "[]" }];
      if (last.role === "toolResult") {
        results = messages.filter(message => message.role === "toolResult");
      } else if (last.content[0].text.startsWith("Delegate")) {
        content = Array.from({ length: count }, (_, i) => ({
          type: "toolCall", name: "subagent", id: "call-" + i,
          arguments: { description: "Check " + i, task: "Inspect the patch." },
        }));
      } else {
        await work?.(options.signal);
      }
      const stopReason = content[0].type === "toolCall" ? "toolUse" : "stop";
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason: stopReason, message: { role: "assistant", content, stopReason } });
      stream.end();
      return stream;
    },
  };
  const ctx = { tools: [], sessionManager, model, modelRegistry };
  const ask = forkReviewer(ctx, { patch: "+change" }, "max", signal, () => {}, {
    subagents: true, onDelegationError: message => errors.push(message),
  });
  await ask("Review", "Delegate the checks.");
  return { errors, results };
}

test("20 simultaneous subagents share a session limit and excess calls fail without waiting", async () => {
  const session = SessionManager.inMemory();
  const sessionId = session.getSessionId();
  const full = Promise.withResolvers();
  const release = Promise.withResolvers();
  let started = 0;
  const batch = review(session, 21, () => {
    if (++started === 20) full.resolve();
    return release.promise;
  });
  await full.promise;
  try {
    const rejected = await review(session, 1, () => { started++; });
    assert.equal(started, 20);
    assert.equal(rejected.errors.length, 1);
    assert.match(rejected.errors[0], /Concurrent subagent limit reached.*20.*Do not retry/);
    assert.equal(rejected.results[0].isError, true);
    assert.equal(rejected.results[0].content[0].text, rejected.errors[0]);
    for (const [operation, stages] of [["simplify", 4], ["review", 11]]) {
      const result = await runWorkflow({ operation, effort: "max", sessionId }, async () => []);
      assert.equal(result.coverage.failedStages.length, stages);
      for (const failure of result.coverage.failedStages) assert.match(failure, /Concurrent subagent limit reached/);
    }
    // An in-memory fork reuses the manager while the outgoing jobs wind down.
    session.newSession();
    assert.notEqual(session.getSessionId(), sessionId);
    assert.deepEqual((await review(session, 20)).errors, []);
  } finally {
    release.resolve();
  }
  const completed = await batch;
  assert.equal(started, 20);
  assert.equal(completed.errors.length, 1);
  assert.equal(completed.results.filter(result => !result.isError).length, 20);
  const original = SessionManager.inMemory(process.cwd(), { id: sessionId });
  assert.deepEqual((await review(original, 20)).errors, []);
});

test("failed and cancelled children release their slots", async () => {
  const session = SessionManager.inMemory();
  const failed = await review(session, 1, () => { throw Error("provider failed"); });
  assert.match(failed.errors[0], /provider failed/);
  const parent = new AbortController();
  await assert.rejects(review(session, 1, () => parent.abort(), parent.signal), { name: "AbortError" });
  assert.deepEqual((await review(session, 20)).errors, []);
});

test("a queued correction replaces the token-limit continuation", async () => {
  let row;
  const prompts = [];
  const ctx = {
    tools: [], sessionManager: SessionManager.inMemory(),
    model: { provider: "fixture", api: "fixture", id: "review" },
    modelRegistry: {
      async streamSimple(_model, request) {
        prompts.push(request.messages.at(-1).content[0].text);
        if (prompts.length === 1) row.send("Check the fallback");
        const stream = createAssistantMessageEventStream();
        const stopReason = prompts.length === 1 ? "length" : "stop";
        const text = ["partial", "corrected report", "stale continuation"][prompts.length - 1];
        stream.push({ type: "done", reason: stopReason, message: {
          role: "assistant", stopReason, content: [{ type: "text", text }],
        } });
        stream.end();
        return stream;
      },
    },
  };
  const progress = reviewerProgress(undefined, rows => { row = rows[0]; });
  const ask = forkReviewer(ctx, { patch: "+change" }, "high", new AbortController().signal, progress, {});
  assert.equal(await ask("Review", "Inspect the patch."), "corrected report");
  assert.deepEqual(prompts.slice(1), ["Check the fallback"]);
  assert.equal(row.queued, 0);
});

test("stopping during a tool leaves queued input undelivered", async () => {
  const controller = new AbortController();
  let row, calls = 0;
  const ctx = {
    tools: [], model: { provider: "fixture", api: "fixture", id: "review" },
    modelRegistry: {
      async streamSimple(_model, _request, options) {
        calls++;
        options.signal.throwIfAborted();
        const stream = createAssistantMessageEventStream();
        const content = [{ type: "toolCall", id: "one", name: "inspect", arguments: {} }];
        stream.push({ type: "done", reason: "toolUse", message: { role: "assistant", content, stopReason: "toolUse" } });
        stream.end();
        return stream;
      },
    },
  };
  const progress = reviewerProgress(undefined, rows => { row = rows[0]; });
  const ask = makeReviewer(ctx, { patch: "+change" }, "high", controller.signal, progress, {
    plainText: true,
    additionalTools: [{
      name: "inspect", description: "Inspect", parameters: { type: "object", properties: {} },
      async execute() {
        row.send("correction");
        controller.abort();
        return { content: [{ type: "text", text: "done" }] };
      },
    }],
  });
  await assert.rejects(ask("Review", "Inspect the patch."), { name: "AbortError" });
  assert.equal(calls, 1);
  assert.equal(row.queued, 1);
  assert.ok(!row.transcript.includes("You: correction"));
});
