import assert from "node:assert/strict";
import test from "node:test";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { forkReviewer, reviewerProgress } from "../src/worker.js";
import { runWorkflow } from "../src/workflow.js";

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
