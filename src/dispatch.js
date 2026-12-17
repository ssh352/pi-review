import { randomUUID } from "node:crypto";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { reviewerStream } from "./worker.js";

// Launch through a Pi turn so tool permissions apply. Local messages return
// either a background acknowledgement or the complete foreground report
// without spending a model call to launch or summarize the review.
export function foregroundDispatch(pi) {
  let active;
  const provider = "pi-review-local-" + randomUUID();
  function stream(model, request, options) {
    const { messages } = request;
    if (active.restricted && (!active.attachments.length || active.readsDispatched)) {
      // Pi still runs the selected tool loadout. Use the review retry policy
      // on the real model request, with that model's own authentication.
      const { apiKey: _, ...reviewOptions } = options ?? {};
      return reviewerStream(active.ctx, active.model, request, reviewOptions, active.restricted.retry, undefined, true);
    }
    const events = createAssistantMessageEventStream();
    const result = messages.findLast(m => m.role === "toolResult" && m.toolCallId === active.id);
    const output = {
      role: "assistant", model: model.id, provider, api: model.api, timestamp: Date.now(), content: [],
      stopReason: result ? "stop" : "toolUse",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    events.push({ type: "start", partial: output });
    if (result) {
      const text = result.content.filter(block => block.type === "text").map(block => block.text).join("\n");
      output.content.push({ type: "text", text });
      events.push({ type: "text_start", contentIndex: 0, partial: output });
      events.push({ type: "text_delta", contentIndex: 0, delta: text, partial: output });
      events.push({ type: "text_end", contentIndex: 0, content: text, partial: output });
      if (result.isError) {
        output.stopReason = "error";
        output.errorMessage = text;
      }
    } else {
      const calls = active.attachments
        ? active.attachments.map(({ name, args }, i) => ({ id: active.id + "_" + i, name, arguments: args }))
        : [{ id: active.id, name: "pi_review_changes", arguments: active.request }];
      for (const [contentIndex, call] of calls.entries()) {
        const toolCall = { type: "toolCall", ...call };
        output.content.push(toolCall);
        events.push({ type: "toolcall_start", contentIndex, partial: output });
        events.push({ type: "toolcall_end", contentIndex, toolCall, partial: output });
      }
      if (active.restricted) active.readsDispatched = true;
    }
    if (output.stopReason === "error") events.push({ type: "error", reason: "error", error: output });
    else events.push({ type: "done", reason: output.stopReason, message: output });
    events.end();
    return events;
  }

  async function restore(ctx) {
    if (!active) return;
    const { model, thinking } = active;
    try {
      if (ctx.model?.provider === provider) {
        await pi.setModel(model);
        pi.setThinkingLevel(thinking);
      }
    } finally {
      active = undefined;
      pi.unregisterProvider(provider);
    }
  }
  // Pi normalizes images after before_agent_start. Take only the launching
  // user message, and keep the image data out of the tool arguments.
  pi.on("message_start", ({ message }) => {
    if (!active?.request || message.role !== "user" || active.actions.images) return;
    const images = Array.isArray(message.content) ? message.content.filter(block => block.type === "image") : [];
    active.actions = { ...active.actions, images };
  });
  // Restore before any queued user input or follow-up reaches a provider.
  pi.on("turn_end", async (event, ctx) => {
    if (!active || active.restricted || event.message.provider !== provider ||
        (!active.attachments && event.message.stopReason === "toolUse")) return;
    await restore(ctx);
  });
  pi.on("agent_end", (_event, ctx) => restore(ctx));
  pi.on("session_shutdown", (_event, ctx) => restore(ctx));
  async function start(ctx, task) {
    const model = ctx.model;
    if (!model) throw new Error("Select a model in Pi before starting a review.");
    active = { ctx, model, thinking: pi.getThinkingLevel(), id: "review_" + randomUUID().replaceAll("-", ""), ...task };
    try {
      pi.registerProvider(provider, {
        api: provider, baseUrl: "local://review", apiKey: "local", streamSimple: stream,
        // Inherit the real model's thinking capability on both branches. The
        // non-restricted stream never reaches a provider, but Pi still clamps the
        // session level against the model it is switching to, so declaring the
        // stub non-reasoning would park the session at "off" for the run.
        models: [{ id: "foreground", name: "Code review", reasoning: model.reasoning,
          thinkingLevelMap: model.thinkingLevelMap, input: model.input, inputLimits: model.inputLimits,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: model.contextWindow, maxTokens: model.maxTokens }],
      });
      if (!await pi.setModel(ctx.modelRegistry.find(provider, "foreground"))) throw new Error("Could not start the foreground review.");
      if (task.restricted) pi.setThinkingLevel(task.restricted.thinking);
    } catch (error) {
      await restore(ctx);
      throw error;
    }
  }
  return {
    get running() { return Boolean(active); },
    start: (ctx, request, actions, notices) => start(ctx, { request, actions, notices }),
    startAttachments: (ctx, attachments) => start(ctx, { attachments }),
    startRestricted: (ctx, attachments, thinking, retry) => start(ctx, { attachments, restricted: { thinking, retry } }),
    reviewerContext(ctx, id) {
      return active?.id === id ? Object.create(ctx, {
        model: { value: active.model }, printRawReport: { value: ctx.mode === "print" },
        reviewNotices: { value: active.notices }, reviewActions: { value: active.actions },
      }) : ctx;
    },
  };
}
