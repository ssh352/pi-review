// The delegation bridge's result policy. Upstream has no counterpart: it runs
// the finder fan-out inside one context, so it never classifies a child's
// return value. The bridge does, and the distinction it has to make is between
// "this reviewer legitimately found nothing" and "this reviewer's answer never
// arrived" — the first is an empty result the lead can use, the second is a
// failure the run reports through onDelegationError.
import assert from "node:assert/strict";
import test from "node:test";
import { reviewerText } from "../src/delegation.js";

test("a text result is the reviewer's answer, empty or not", () => {
  assert.equal(reviewerText("find", { kind: "text", text: "two findings" }), "two findings");
  // The finder recipes allow an empty findings array or `(none)`, and a child
  // that reports through a tool can end its turn without prose.
  assert.equal(reviewerText("find", { kind: "text", text: "" }), "");
  // A text result with no text field is still an empty answer, not an error.
  assert.equal(reviewerText("find", { kind: "text" }), "");
  assert.equal(reviewerText("find", { kind: "text", text: null }), "");
});

test("a missing or non-text result is a transport error", () => {
  assert.throws(() => reviewerText("find", undefined), /find: native reviewer returned no result\./);
  assert.throws(() => reviewerText("find", null), /no result\./);
  // A manager that returns the answer under another kind must not be read as
  // "the reviewer found nothing": that would discard real findings.
  assert.throws(() => reviewerText("find", { kind: "json", value: [] }), /find: native reviewer returned no text result\./);
  assert.throws(() => reviewerText("find", {}), /no text result\./);
});
