import assert from "node:assert/strict";
import test from "node:test";
import { foregroundDispatch } from "../src/dispatch.js";

// The foreground stub is a local provider Pi switches the session to, so its
// model metadata is what Pi clamps the session thinking level against. A
// non-reasoning stub parked the session at "off" for the whole review run and
// left a thinking_level_change + model_select pair in the transcript.
function harness(model) {
  const providers = [];
  const levels = [];
  let foreground;
  const pi = {
    getThinkingLevel: () => "high",
    setThinkingLevel: level => levels.push(level),
    registerProvider: (id, provider) => providers.push({ id, ...provider }),
    unregisterProvider: () => {},
    setModel: async selected => { foreground = selected; return true; },
    on: () => {},
  };
  const ctx = {
    model, mode: "print", thinkingLevel: "high", hasUI: false,
    modelRegistry: { find: (provider, id) => ({ provider, id, api: "local" }) },
  };
  return { pi, ctx, providers, levels, foreground: () => foreground };
}

const model = {
  provider: "fixture", id: "deepseek", api: "openai-completions", reasoning: true,
  thinkingLevelMap: { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" },
  input: ["text"], contextWindow: 384000, maxTokens: 128000,
};

test("the foreground stub keeps the real model's thinking capability", async () => {
  const { pi, ctx, providers } = harness(model);
  const dispatch = foregroundDispatch(pi);
  await dispatch.start(ctx, { operation: "review", effort: "max", format: "text" }, {}, []);
  const registered = providers.at(-1);
  assert.equal(registered.models[0].reasoning, true);
  assert.deepEqual(registered.models[0].thinkingLevelMap, model.thinkingLevelMap);
  assert.equal(registered.models[0].input, model.input);
});

test("the stub inherits capability for a non-reasoning model too", async () => {
  const plain = { ...model, reasoning: false, thinkingLevelMap: undefined };
  const { pi, ctx, providers } = harness(plain);
  const dispatch = foregroundDispatch(pi);
  await dispatch.start(ctx, { operation: "review", effort: "max", format: "text" }, {}, []);
  assert.equal(providers.at(-1).models[0].reasoning, false);
  assert.equal(providers.at(-1).models[0].thinkingLevelMap, undefined);
});

test("a restricted review still sets its own level after the model swap", async () => {
  const { pi, ctx, providers, levels } = harness(model);
  const dispatch = foregroundDispatch(pi);
  await dispatch.startRestricted(ctx, [], "max", undefined);
  assert.equal(providers.at(-1).models[0].reasoning, true);
  assert.deepEqual(levels, ["max"]);
});