import { randomUUID } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

// A registered tool called "subagent" can come from any extension. Resolve
// the public APIs from the package that actually registered this tool.
async function loadDelegation(tool) {
  const source = tool?.sourceInfo;
  const expected = /^npm:pi-subagents(?:@|$)/.test(source?.source ?? "");
  if (!isAbsolute(source?.path ?? "")) {
    if (expected) throw new Error("Cannot locate the active pi-subagents package.");
    return;
  }
  const entry = await realpath(source.path);
  let directory = dirname(entry);
  for (;;) {
    let manifest;
    try { manifest = JSON.parse(await readFile(join(directory, "package.json"), "utf8")); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    if (manifest?.name === "pi-subagents") break;
    if (manifest || directory === dirname(directory)) {
      if (expected) throw new Error("Cannot resolve the active pi-subagents package from " + entry);
      return;
    }
    directory = dirname(directory);
  }
  try {
    const resolve = createRequire(entry).resolve;
    const [events, capabilities] = await Promise.all([
      import(pathToFileURL(resolve("pi-subagents/delegation")).href),
      import(pathToFileURL(resolve("pi-subagents/capability-ceiling")).href),
    ]);
    const { SUBAGENT_DELEGATION_REQUEST_EVENT: request, SUBAGENT_DELEGATION_RESPONSE_EVENT: response,
      SUBAGENT_DELEGATION_STARTED_EVENT: started, SUBAGENT_DELEGATION_CANCEL_EVENT: cancel } = events;
    if (![request, response, started, cancel].every(name => typeof name === "string") ||
      typeof capabilities.registerSubagentCapabilityCeiling !== "function") throw new Error("incomplete public API");
    return { request, response, started, cancel, register: capabilities.registerSubagentCapabilityCeiling };
  } catch (error) {
    throw new Error("The active pi-subagents package does not provide compatible foreground delegation and capability ceilings: " + error.message);
  }
}

function addChildUsage(usage, sample) {
  if (!usage || !sample) return;
  const { input, output, cacheRead, cacheWrite } = sample;
  // The delegation API supplies the aggregate monetary cost only.
  usage.add({ input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: sample.cost } });
}

/**
 * The text a completed reviewer call contributes, or the transport error that
 * makes the call fail. Upstream has no equivalent (it runs the fan-out inside
 * one context), so this policy is the bridge's own: a reviewer that found
 * nothing answers with no text and that is an empty result, while a result
 * object that is not a text result is a transport error rather than a silent
 * "found nothing".
 */
export function reviewerText(stage, result) {
  if (!result) throw new Error(stage + ": native reviewer returned no result.");
  if (result.kind !== "text") throw new Error(stage + ": native reviewer returned no text result.");
  return typeof result.text === "string" ? result.text : "";
}

export async function nativeDelegation(pi, tool, ctx, thinking, signal, usage, shutdownSignal) {
  const api = await loadDelegation(tool);
  if (!api) return;
  signal.throwIfAborted();
  shutdownSignal?.throwIfAborted();
  const sessionId = ctx.sessionManager.getSessionId();
  const ownerRunId = "pi-review-" + randomUUID();
  const allowedTools = ctx.tools.map(tool => tool.name).filter(name => ["read", "grep", "find", "ls"].includes(name));
  const pending = new Map();
  const lifetime = new AbortController();
  const { events } = pi;
  function match(payload) {
    const attempt = pending.get(payload?.requestId);
    if (attempt && payload.ownerRunId === ownerRunId && payload.nodeId === attempt.identity.nodeId) return attempt;
  }
  function complete(payload) {
    const attempt = match(payload);
    if (!attempt || attempt.completed) return;
    attempt.completed = true;
    try {
      addChildUsage(usage, payload.usage);
      if (attempt.signal.aborted) throw attempt.signal.reason;
      if (payload.status !== "completed") throw new Error(attempt.stage + ": " + (payload.error || payload.status));
      // A reviewer that legitimately found nothing may answer with no text at
      // all: the finder recipes allow an empty findings array or `(none)`, and a
      // child that reports through a tool can end its turn without prose. Empty
      // text from a completed call is therefore an empty result, not a failure.
      // Only a missing/broken result object is a transport error, and
      // `reviewerText` owns that check so the message exists once.
      attempt.resolve(reviewerText(attempt.stage, payload.result));
    } catch (error) { attempt.reject(error); }
  }
  let offStarted, offResponse;
  try {
    offStarted = events.on(api.started, payload => {
      const attempt = match(payload);
      if (attempt) clearTimeout(attempt.startTimer);
    });
    offResponse = events.on(api.response, complete);
  } catch (error) {
    offStarted?.();
    throw error;
  }
  const onShutdown = () => {
    lifetime.abort(shutdownSignal.reason);
    // The manager discards attempt ownership when this Pi session shuts
    // down. Terminal events may no longer be delivered on the old bus.
    for (const attempt of pending.values()) attempt.reject(shutdownSignal.reason);
  };
  shutdownSignal?.addEventListener("abort", onShutdown, { once: true });
  return {
    async run(stage, task, childSignal) {
      const signals = [lifetime.signal, signal];
      if (childSignal) signals.push(childSignal);
      const activeSignal = AbortSignal.any(signals);
      activeSignal.throwIfAborted();
      if (ctx.sessionManager.getSessionId() !== sessionId) throw new Error(stage + ": the review session changed before delegation.");
      const identity = { ownerRunId, requestId: randomUUID(), nodeId: randomUUID() };
      const { promise, resolve, reject } = Promise.withResolvers();
      const attempt = { identity, stage, signal: activeSignal, promise, resolve, reject };
      pending.set(identity.requestId, attempt);
      let cancelTimer, restriction;
      const cancel = () => {
        if (attempt.completed) return;
        // Pi can take 3s to terminate a starting child, followed by up to 5s
        // for child-extension shutdown. Wait for its real terminal receipt.
        // A bridge that goes silent without a session shutdown is bounded.
        cancelTimer = setTimeout(() => reject(activeSignal.reason), 10_000);
        try { events.emit(api.cancel, identity); } catch (error) { reject(error); }
      };
      activeSignal.addEventListener("abort", cancel, { once: true });
      try {
        // Pi's ceiling is session-scoped. Hold it only while this child is
        // running. Other simultaneous reviewers each hold their own ceiling.
        restriction = api.register({ sessionId, source: ownerRunId + "/" + identity.requestId, ceiling: { allowedTools, denyExtensions: true } });
        attempt.startTimer = setTimeout(() => {
          try { events.emit(api.cancel, identity); } catch (error) { reject(error); return; }
          reject(new Error(stage + ": the active pi-subagents delegation bridge did not acknowledge the request."));
        }, 2000);
        events.emit(api.request, { ...identity, agent: "reviewer", task, cwd: ctx.cwd, context: "fresh",
          model: ctx.model.provider + "/" + ctx.model.id, thinking, intercomBridge: { mode: "off" }, result: { kind: "text" } });
        return await promise;
      } finally {
        pending.delete(identity.requestId);
        clearTimeout(attempt.startTimer);
        clearTimeout(cancelTimer);
        activeSignal.removeEventListener("abort", cancel);
        restriction?.dispose();
      }
    },
    async dispose() {
      lifetime.abort();
      try { await Promise.allSettled(Array.from(pending.values(), attempt => attempt.promise)); }
      finally {
        shutdownSignal?.removeEventListener("abort", onShutdown);
        try { offStarted(); } finally { offResponse(); }
      }
    },
  };
}
