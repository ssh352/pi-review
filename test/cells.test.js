import assert from "node:assert/strict";
import test from "node:test";
import { CAPS, cellFor, capFor, reviewLimit } from "../src/cells.js";

test("the host report contract determines when to clamp a requested limit", () => {
  assert.equal(reviewLimit("o48-high-v1", undefined, true), 10);
  assert.equal(reviewLimit("o48-high-v1", "all", true), 32);
  assert.equal(reviewLimit("o48-high-v1", 41, false), 41);
  assert.equal(reviewLimit("o48-high-v1", "all", false), "all");
  assert.equal(reviewLimit("o5-bmin", "all", false), 32);
  assert.equal(reviewLimit("low-sonnet5", 1, true), "all");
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
