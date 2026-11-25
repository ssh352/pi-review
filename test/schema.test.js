import assert from "node:assert/strict";
import test from "node:test";
import { MAX_FINDINGS, findingRow, reportedFindings, reportParameters } from "../src/schema.js";

test("the report tool schema accepts the expected finding fields", () => {
  assert.deepEqual([...findingRow.required].sort(), ["failure_scenario", "file", "summary"]);
  assert.deepEqual(Object.keys(findingRow.properties).sort(), [
    "category", "failure_scenario", "file", "line", "outcome", "short_summary", "summary", "verdict",
  ]);
  assert.equal(findingRow.properties.line.type, "integer");
  assert.equal(findingRow.properties.short_summary.maxLength, 60);
  assert.equal(findingRow.properties.category.maxLength, 40);
  assert.deepEqual(findingRow.properties.verdict.enum, ["CONFIRMED", "PLAUSIBLE"]);
  assert.deepEqual(findingRow.properties.outcome.enum, ["fixed", "skipped", "no_change_needed"]);
  assert.deepEqual(Object.keys(reportParameters.properties).sort(), ["findings", "level"]);
  assert.equal(reportParameters.properties.findings.maxItems, MAX_FINDINGS);
  assert.equal(MAX_FINDINGS, 32);
  // Upstream has neither field; ranking is by category, per `le`.
  assert.equal(findingRow.properties.severity, undefined);
  assert.equal(findingRow.properties.evidence, undefined);
});

test("the model receives a count while the UI receives the findings and optional level", () => {
  for (const [count, text] of [[0, "No findings reported."], [1, "1 finding reported."], [2, "2 findings reported."]]) {
    const findings = Array.from({ length: count }, () => ({ file: "a", summary: "Broken", failure_scenario: "A fails." }));
    assert.deepEqual(reportedFindings({ findings }), { content: [{ type: "text", text }], details: { count, findings } });
    assert.equal(reportedFindings({ findings, level: "medium" }).details.level, "medium");
  }
});
