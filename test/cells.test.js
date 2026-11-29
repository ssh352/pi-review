import assert from "node:assert/strict";
import test from "node:test";
import { CAPS, DEFAULT_CELLS, cellFor, capFor, reviewLimit } from "../src/cells.js";

const LEVELS = ["low", "medium", "high", "xhigh", "max"];

test("the host report contract determines when to clamp a requested limit", () => {
  assert.equal(reviewLimit("o48-high-v1", undefined, true), 10);
  assert.equal(reviewLimit("o48-high-v1", "all", true), 32);
  assert.equal(reviewLimit("o48-high-v1", 41, false), 41);
  assert.equal(reviewLimit("o48-high-v1", "all", false), "all");
  assert.equal(reviewLimit("o5-bmin", "all", false), 32);
  assert.equal(reviewLimit("low-sonnet5", 1, true), "all");
});

test("only the effort-keyed cells are reachable", () => {
  // Upstream keys cells by model as well; this port keys them by effort, so the
  // model-keyed recipes are reference material. If one becomes reachable, it
  // needs a recipe and a test of its own.
  assert.deepEqual([...new Set(Object.values(DEFAULT_CELLS))].sort(), ["low", "max", "o48-high-v1", "o48-xhigh-v1"]);
  assert.equal(Object.keys(DEFAULT_CELLS).length, LEVELS.length);
});

test("the review effort selects the Pi recipe", () => {
  const expected = { low: "low", medium: "o48-high-v1", high: "o48-high-v1", xhigh: "o48-xhigh-v1", max: "max" };
  for (const [effort, cell] of Object.entries(expected)) assert.equal(cellFor(effort), cell, effort);
  assert.equal(cellFor(undefined), "o48-high-v1");
  assert.equal(cellFor("unknown"), "o48-high-v1");
});

test("every cell states the cap upstream states", () => {
  assert.deepEqual(CAPS, {
    low: 4, "low-sonnet5": 4, medium: 8, high: 10, xhigh: 15, max: 15,
    "o48-low-v1": 8, "o48-med-v1": 8, "o48-high-v1": 10, "o48-xhigh-v1": 15, "o5-bmin": 15,
  });
  // The high and max recipes use different default limits.
  assert.equal(capFor(cellFor("high")), 10);
  assert.equal(capFor(cellFor("max")), 15);
  assert.equal(capFor("nonsense"), 10);
});
