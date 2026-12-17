// The ReportFindings transport contract, kept apart from worker.js so the schema
// can be tested without loading the agent runtime or typebox.
//
//   findings is Array<{
//     file: string
//     line?: number
//     summary: string
//     short_summary?: string   // <= 60 chars
//     failure_scenario: string
//     category?: string
//     verdict?: 'CONFIRMED' | 'PLAUSIBLE'
//     outcome?: 'fixed' | 'skipped' | 'no_change_needed'
//   }>                          // @maxItems 32
//
// `failure_scenario` is required and `line` is an integer, so this is stricter
// than the prose-recovery schema in parse.js (`_s`, which is `.nullish()`).
// There is no `severity`: upstream ranks by category (`le`), never by a
// model-assigned number, and no `evidence`: `failure_scenario` is the field.
// The schema is plain JSON Schema; pi compiles it with pi-schema, which also
// drops a `null` in an optional property (so an optional field behaves like
// upstream's `.nullish()` for a model that emits `null`).

// Upstream `Pe = 32` (chunk-00828.js:2214), applied by `Co`.
export const MAX_FINDINGS = 32;

export const findingRow = {
  type: "object",
  properties: {
    file: { type: "string" },
    line: { type: "integer" },
    summary: { type: "string" },
    short_summary: { type: "string", maxLength: 60 },
    failure_scenario: { type: "string" },
    category: { type: "string", maxLength: 40 },
    verdict: { enum: ["CONFIRMED", "PLAUSIBLE"] },
    outcome: { enum: ["fixed", "skipped", "no_change_needed"] },
  },
  required: ["file", "summary", "failure_scenario"],
};

function reportSchema(constraints) {
  return {
    type: "object",
    properties: {
      level: { enum: ["low", "medium", "high", "xhigh", "max"] },
      findings: { type: "array", items: findingRow, ...constraints },
    },
    required: ["findings"],
  };
}

export const reportParameters = reportSchema({ maxItems: MAX_FINDINGS });
// Private cleanup workers use the same rows without the review tool's cap.
export const cleanupReportParameters = reportSchema({});

export function reportedFindings({ findings, level }) {
  const count = findings.length;
  return {
    content: [{ type: "text", text: count ? count + (count === 1 ? " finding" : " findings") + " reported." : "No findings reported." }],
    details: { count, ...(level === undefined ? {} : { level }), findings },
  };
}
