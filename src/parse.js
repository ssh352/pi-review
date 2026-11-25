// Result extraction for reviewer stages.
//
// The transport is the typed report tool (see reportTool in worker.js), and the
// text recovery keeps the recovery schema `_s` — `file`, `summary` required,
// `line` and `failure_scenario` nullable, `line` a number or a string — with the
// fence grammar `Ts`. A row that cannot be salvaged is dropped on its own
// instead of voiding the batch, and every row keeps the report fields the
// output contract `eo` asks for: short_summary, category, verdict, outcome.

// Upstream Ts, verbatim: a ```json fence anchored at line start and line end.
const FENCE = /^```json[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/gim;

// Upstream `qt`: numbered `` `file:line`: summary `` entries, the scenario as a
// "Failure scenario:" paragraph, continuation lines indented by the width of
// the entry's number. Upstream's recovery schema has no verdict field, so no
// verdict label is ever rendered here. One wrapper is omitted: upstream builds
// each entry through `kD` (a shared string normalizer) before its `.replace`,
// and this port applies `.replace` directly — observable only if a summary or a
// failure scenario contains a `\r`.
export function formatFindings(findings) {
  if (!findings.length) return "No findings.";
  const items = findings.map((row, i) => {
    const location = row.line ? row.file + ":" + row.line : row.file;
    const scenario = row.failure_scenario ? "\n\nFailure scenario: " + row.failure_scenario : "";
    const number = (i + 1) + ". ";
    return (number + "`" + location + "`: " + row.summary + scenario).replace(/\n(?=[^\n])/g, "\n" + " ".repeat(number.length));
  });
  const heading = findings.length > 1 ? ", most severe first" : "";
  return findings.length + " " + (findings.length === 1 ? "finding" : "findings") + heading + ":\n\n" + items.join("\n\n");
}

export function forkReport(answer) {
  function rowsFrom(json) {
    const rows = parse(json);
    if (!Array.isArray(rows) || !rows.every(row => row && typeof row.file === "string" &&
      typeof row.summary === "string" && (row.line == null || ["string", "number"].includes(typeof row.line)) &&
      (row.failure_scenario == null || typeof row.failure_scenario === "string"))) return;
    return rows;
  }
  function format(rows) {
    return formatFindings(rows);
  }
  const whole = rowsFrom(answer.trim());
  if (whole) return { text: format(whole), findings: whole };
  const findings = [];
  let formatted = false;
  const text = answer.replace(FENCE, (block, json) => {
    const rows = rowsFrom(json);
    if (!rows) return block;
    formatted = true;
    findings.push(...rows);
    return format(rows);
  });
  return { text, findings: formatted ? findings : undefined };
}

export function parseJsonLoose(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return undefined;
  // Upstream Yt tries the whole reply as an array before looking at fences.
  if (raw.startsWith("[")) {
    const direct = parse(raw);
    if (direct !== undefined) return direct;
  }
  for (const match of raw.matchAll(FENCE)) {
    const block = parse(match[1].trim());
    if (block !== undefined) return block;
  }
  // pi-only superset: a JSON value the model wrapped in prose or an untagged
  // fence still reports instead of costing the stage a retry.
  return scanBalanced(raw);
}

function parse(candidate) {
  try {
    const value = JSON.parse(candidate);
    return value === null ? undefined : value;
  } catch {
    return undefined;
  }
}

// Outermost balanced object or array in the text, widest first. Only
// top-level spans are considered so a nested row cannot win over the envelope
// that contains it ("Findings:\n[{...}]\nDone." must yield the array).
function scanBalanced(text) {
  const spans = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "[" && text[i] !== "{") continue;
    const end = matchEnd(text, i);
    if (end < 0) continue;
    const value = parse(text.slice(i, end + 1));
    if (value !== undefined) spans.push({ start: i, width: end - i, value });
    i = end;
  }
  spans.sort((a, b) => b.width - a.width || a.start - b.start);
  return spans[0]?.value;
}

function matchEnd(text, start) {
  const open = text[start];
  const close = open === "[" ? "]" : "}";
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === open) depth++;
    else if (ch === close && --depth === 0) return i;
  }
  return -1;
}

function firstNumber(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const match = /-?\d+/.exec(value);
    if (match) return Number(match[0]);
  }
  return undefined;
}

function text(value) {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

// The verify verdicts, most specific first: a sentence that says "REFUTED —
// could not be confirmed" is a refutation, and "not confirmed" is a refutation
// too, so a bare `includes` scan over the list would read both as confirmed.
function verdictToken(value) {
  const raw = text(value).toLowerCase();
  if (!raw) return undefined;
  if (/\brefuted\b/.test(raw)) return "refuted";
  if (/\bnot\s+(?:been\s+)?(?:confirmed|plausible)\b/.test(raw)) return "refuted";
  if (/\bplausible\b/.test(raw)) return "plausible";
  if (/\bconfirmed\b/.test(raw)) return "confirmed";
  return undefined;
}

// One row, or undefined when it carries no usable claim. `line` may be absent:
// findings that cannot be anchored to a line are still reported against the file.
export function salvageFinding(row) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return undefined;
  const file = text(row.file) || text(row.path) || text(row.filename);
  const summary = text(row.summary) || text(row.issue) || text(row.title) || text(row.problem);
  if (!file || !summary) return undefined;
  const line = firstNumber(row.line ?? row.line_number ?? row.lineNumber);
  const finding = {
    file,
    line: line !== undefined && line > 0 ? Math.trunc(line) : null,
    summary,
    // `failure_scenario` is the upstream key; `evidence` is the pre-parity name
    // and is still accepted from a model that echoes the old contract.
    failure_scenario:
      text(row.failure_scenario) || text(row.failureScenario) || text(row.evidence) || text(row.cost) || text(row.scenario),
  };
  const short = text(row.short_summary) || text(row.shortSummary);
  if (short) finding.short_summary = short.slice(0, 60);
  const category = text(row.category).toLowerCase();
  if (category) finding.category = category.slice(0, 40);
  const verdict = verdictToken(row.verdict);
  if (verdict) finding.verdict = verdict;
  const outcome = text(row.outcome).toLowerCase();
  if (outcome === "fixed" || outcome === "skipped" || outcome === "no_change_needed") finding.outcome = outcome;
  return finding;
}

// Accepts `[...]`, `{findings: [...]}` and `{findings: {file: {...}}}`-shaped data.
// Returns undefined when rows were present but none survived, so a stage that
// emitted pure garbage retries instead of reporting a clean review.
export function findingsFrom(value, limit = 32) {
  const rows = Array.isArray(value) ? value
    : Array.isArray(value?.findings) ? value.findings
    : value?.findings && typeof value.findings === "object" ? Object.entries(value.findings).map(([file, row]) => ({ file, ...row }))
    : undefined;
  if (!rows) return undefined;
  if (rows.length === 0) return [];
  const findings = rows.map(salvageFinding).filter(Boolean);
  if (findings.length === 0) return undefined;
  return findings.slice(0, limit);
}

// Accepts `{verdict, reason}`, a bare verdict word, or prose that names one.
// Returns undefined when no verdict can be found at all.
export function verdictFrom(value) {
  const source = value && typeof value === "object" && !Array.isArray(value) ? value : { verdict: value };
  let verdict;
  for (const field of ["verdict", "result", "status"]) {
    verdict = verdictToken(source[field]);
    if (verdict) break;
  }
  const reason = text(source.reason) || text(source.evidence) || text(source.explanation);
  if (!verdict) verdict = verdictToken(reason);
  if (!verdict) return undefined;
  return { verdict, reason };
}

// Keeps the groups the model got right and appends every index it forgot as its
// own group, so a near-miss dedup pass loses dedup quality instead of the run.
export function groupsFrom(value, count) {
  const rows = Array.isArray(value) ? value : Array.isArray(value?.groups) ? value.groups : undefined;
  if (!rows) return undefined;
  const seen = new Set();
  const groups = [];
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const group = [];
    for (const entry of row) {
      const index = firstNumber(entry);
      if (index === undefined) continue;
      const id = Math.trunc(index);
      if (id < 0 || id >= count || seen.has(id)) continue;
      seen.add(id);
      group.push(id);
    }
    if (group.length) groups.push(group);
  }
  if (groups.length === 0) return undefined;
  for (let index = 0; index < count; index++) if (!seen.has(index)) groups.push([index]);
  return groups;
}
