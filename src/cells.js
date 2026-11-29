import { MAX_FINDINGS } from "./schema.js";

// Pi reviews with the session's model, so this port selects a recipe by effort
// alone; upstream also selects by model (`o48-*` = opus-4-8, `o5-*` = opus-5,
// `low-sonnet5`), and those cells plus the `medium`/`high`/`xhigh` fan-out
// aliases are kept for reference only. Only the four values below are
// reachable: assert that in test/cells.test.js before relying on any other.
export const DEFAULT_CELLS = Object.freeze({
  low: "low",
  medium: "o48-high-v1",
  high: "o48-high-v1",
  xhigh: "o48-xhigh-v1",
  max: "max",
});

// Default finding limit for each review recipe.
export const CAPS = Object.freeze({
  low: 4,
  "low-sonnet5": 4,
  medium: 8,
  high: 10,
  xhigh: 15,
  max: 15,
  "o48-low-v1": 8,
  "o48-med-v1": 8,
  "o48-high-v1": 10,
  "o48-xhigh-v1": 15,
  "o5-bmin": 15,
});

export function cellFor(effort) {
  return Object.hasOwn(DEFAULT_CELLS, effort) ? DEFAULT_CELLS[effort] : DEFAULT_CELLS.high;
}

/** The cap a cell states when the caller asks for no explicit limit. */
export function capFor(cell) {
  return CAPS[cell] ?? 10;
}

export function reviewLimit(cell, requested, typed) {
  if (cell === "low-sonnet5") return "all";
  const limit = requested ?? capFor(cell);
  if (!typed && cell !== "o5-bmin") return limit;
  return limit === "all" ? MAX_FINDINGS : Math.min(limit, MAX_FINDINGS);
}
